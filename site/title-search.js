/* Title-only journal search for the static site: word-stem tolerance,
   relevance tiers and typo correction. journaldb/title_search.py implements
   the same rules for the local server; tests/test_title_search.py checks that
   both return the same matches, order and corrections. */
(root => {
  'use strict';
  const STOP_WORDS = new Set('a an the of and for in on at to by with from'.split(' '));
  const SUFFIXES = ['izations', 'ization', 'isations', 'isation', 'ically', 'ations', 'ation', 'ments', 'ment',
    'ities', 'ity', 'ical', 'ings', 'ing', 'ics', 'ial', 'ies', 'ers', 'ous', 'ive', 'ic', 'al',
    'er', 'es', 'ed', 'ly', 's', 'y', 'e'];
  const MIN_STEM = 4, TYPO_OVER_STEM = 5;
  const RANK_TIER = 10000;
  const TIER_EXACT = 0, TIER_ACRONYM = 1, TIER_PREFIX = 2, TIER_PHRASE = 3, TIER_WORDS = 4;
  const isAlpha = word => /^\p{L}+$/u.test(word);
  const normalize = value => String(value ?? '').normalize('NFKD').toLowerCase().replace(/\p{M}/gu, '')
    .replace(/&/g, ' and ').replace(/[^\p{L}\p{N}]+/gu, ' ').trim().replace(/\s+/g, ' ').replace(/^the\s+/, '');
  const acronymKey = value => {
    const text = String(value ?? '').trim().toLowerCase();
    if (!/^[a-z][a-z.\s-]*$/.test(text)) return '';
    const key = text.replace(/[.\s-]/g, '');
    return key.length >= 2 && key.length <= 12 ? key : '';
  };
  const stemCache = new Map();
  function stem(word) {
    if (stemCache.has(word)) return stemCache.get(word);
    let result = word;
    if (isAlpha(word)) {
      for (let pass = 0; pass < 2; pass += 1) {
        const suffix = SUFFIXES.find(s => result.endsWith(s) && result.length - s.length >= MIN_STEM && !(s === 's' && result.endsWith('ss')));
        if (!suffix) break;
        result = result.slice(0, -suffix.length);
      }
    }
    stemCache.set(word, result);
    return result;
  }
  const contentWords = words => { const kept = words.filter(word => !STOP_WORDS.has(word)); return kept.length ? kept : words.slice(); };
  const tokenMatches = (token, word) => word.startsWith(token) || stem(word) === stem(token);
  const compareText = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
  function typoDistance(a, b, limit) {
    if (Math.abs(a.length - b.length) > limit) return limit + 1;
    let previous2 = null, previous = Array.from({ length: b.length + 1 }, (_, j) => j);
    for (let i = 1; i <= a.length; i += 1) {
      const current = [i];
      for (let j = 1; j <= b.length; j += 1) {
        const cost = a[i - 1] === b[j - 1] ? 0 : 1;
        current[j] = Math.min(previous[j] + 1, current[j - 1] + 1, previous[j - 1] + cost);
        if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) current[j] = Math.min(current[j], previous2[j - 2] + 1);
      }
      if (Math.min(...current) > limit) return limit + 1;
      previous2 = previous; previous = current;
    }
    return previous[b.length];
  }
  const typoLimit = token => (token.length <= 7 ? 1 : 2);

  /* records: [{journal_id, title, normalized_aliases, search_acronyms}] */
  function build(records) {
    const titles = new Map(), words = new Map(), acronyms = new Map(), counts = new Map();
    for (const record of records) {
      const set = new Set([record.title, ...(record.normalized_aliases || [])].map(normalize).filter(Boolean));
      if (!set.size) continue;
      const sorted = [...set].sort(compareText);
      titles.set(record.journal_id, sorted.map(title => [title, contentWords(title.split(' '))]));
      const wordSet = [...new Set(sorted.flatMap(title => title.split(' ')))];
      words.set(record.journal_id, wordSet);
      wordSet.forEach(word => counts.set(word, (counts.get(word) || 0) + 1));
      acronyms.set(record.journal_id, new Set(record.search_acronyms || []));
    }
    const vocabulary = [...counts.keys()].sort(compareText);
    const stemCounts = new Map();
    vocabulary.forEach(word => { const key = stem(word); stemCounts.set(key, (stemCounts.get(key) || 0) + counts.get(word)); });
    const allAcronyms = new Set([...acronyms.values()].flatMap(set => [...set]));
    const prepared = new Map();

    function literal(token) {
      let lo = 0, hi = vocabulary.length;
      while (lo < hi) { const mid = (lo + hi) >> 1; if (vocabulary[mid] < token) lo = mid + 1; else hi = mid; }
      return lo < vocabulary.length && vocabulary[lo].startsWith(token);
    }
    function correct(token) {
      const limit = typoLimit(token);
      let best = null;
      for (const word of vocabulary) {
        if (word[0] !== token[0] || !isAlpha(word) || Math.abs(word.length - token.length) > limit) continue;
        const distance = typoDistance(token, word, limit);
        if (distance > limit) continue;
        const key = [distance, -counts.get(word), word];
        if (!best || key[0] < best[0] || (key[0] === best[0] && (key[1] < best[1] || (key[1] === best[1] && key[2] < best[2])))) best = key;
      }
      return best ? best[2] : null;
    }
    function prepare(query) {
      if (prepared.has(query)) return prepared.get(query);
      const list = normalize(query).split(' ').filter(Boolean);
      const acronym = acronymKey(query);
      const corrections = [];
      if (!(acronym && allAcronyms.has(acronym))) {
        list.forEach((word, index) => {
          if (STOP_WORDS.has(word) || word.length < 4 || !isAlpha(word) || literal(word)) return;
          // A stem shared only with rare words (finanical ~ finans) still
          // yields to a far more common near spelling (financial).
          const sameStem = stemCounts.get(stem(word)) || 0;
          const replacement = correct(word);
          if (replacement && counts.get(replacement) >= TYPO_OVER_STEM * sameStem) {
            corrections.push({ from: word, to: replacement });
            list[index] = replacement;
          }
        });
      }
      const result = { tokens: contentWords(list), phrase: list.join(' '), acronym, corrections };
      prepared.set(query, result);
      return result;
    }
    function hit(journalId, query) {
      const list = words.get(journalId);
      return !!list && query.tokens.length > 0 && query.tokens.every(token => list.some(word => tokenMatches(token, word)));
    }
    function rank(journalId, query) {
      const list = titles.get(journalId) || [];
      if (list.some(([title]) => title === query.phrase)) return TIER_EXACT * RANK_TIER;
      if (query.acronym && acronyms.get(journalId)?.has(query.acronym)) return TIER_ACRONYM * RANK_TIER;
      const tokens = query.tokens;
      let best = null;
      for (const [, titleWords] of list) {
        let tier = TIER_WORDS;
        for (let start = 0; start + tokens.length <= titleWords.length; start += 1) {
          if (tokens.every((token, i) => tokenMatches(token, titleWords[start + i]))) { tier = start === 0 ? TIER_PREFIX : TIER_PHRASE; break; }
        }
        // Within a tier: literal word matches (marketing) before stem-only
        // ones (markets), then shorter titles.
        const stemOnly = tokens.filter(token => !titleWords.some(word => word.startsWith(token))).length;
        const key = tier * RANK_TIER + Math.min(stemOnly, 99) * 100 + Math.min(titleWords.length, 99);
        best = best === null ? key : Math.min(best, key);
      }
      return best === null ? TIER_WORDS * RANK_TIER + 9999 : best;
    }
    return { prepare, hit, rank };
  }
  const api = { build, normalize, stem };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.JournalTitleSearch = api;
})(typeof window !== 'undefined' ? window : globalThis);
