"""Title-only journal search: word-stem tolerance, relevance tiers and typo correction.

web/title-search.js implements the same rules for the static site; the
parity test in tests/test_title_search.py runs both on the same input.
Subject labels are deliberately not searched here; subject filtering uses the
taxonomy filters or the explicit ``subject`` parameter.
"""
import bisect
from collections import Counter
from functools import lru_cache
from pathlib import Path

from .acronyms import acronym_key, title_acronyms
from .build import norm

STOP_WORDS = frozenset("a an the of and for in on at to by with from".split())
# Ordered longest first; at most two strips, and a stem keeps at least 4 letters.
SUFFIXES = ("izations", "ization", "isations", "isation", "ically", "ations", "ation", "ments", "ment",
            "ities", "ity", "ical", "ings", "ing", "ics", "ial", "ies", "ers", "ous", "ive", "ic", "al",
            "er", "es", "ed", "ly", "s", "y", "e")
MIN_STEM = 4
TYPO_OVER_STEM = 5
RANK_TIER = 10000
TIER_EXACT, TIER_ACRONYM, TIER_PREFIX, TIER_PHRASE, TIER_WORDS = range(5)


@lru_cache(maxsize=200_000)
def stem(word):
    if not word.isalpha():
        return word
    for _ in range(2):
        for suffix in SUFFIXES:
            if word.endswith(suffix) and len(word) - len(suffix) >= MIN_STEM and not (suffix == "s" and word.endswith("ss")):
                word = word[:-len(suffix)]
                break
        else:
            break
    return word


def content_words(words):
    kept = [word for word in words if word not in STOP_WORDS]
    return kept or list(words)


def token_matches(token, word):
    """Same stem, or the typed token is the start of the title word."""
    return word.startswith(token) or stem(word) == stem(token)


def typo_distance(a, b, limit):
    """Optimal-string-alignment distance; returns limit + 1 once it is exceeded."""
    if abs(len(a) - len(b)) > limit:
        return limit + 1
    previous2, previous = None, list(range(len(b) + 1))
    for i in range(1, len(a) + 1):
        current = [i] + [0] * len(b)
        for j in range(1, len(b) + 1):
            cost = 0 if a[i - 1] == b[j - 1] else 1
            current[j] = min(previous[j] + 1, current[j - 1] + 1, previous[j - 1] + cost)
            if i > 1 and j > 1 and a[i - 1] == b[j - 2] and a[i - 2] == b[j - 1]:
                current[j] = min(current[j], previous2[j - 2] + 1)
        if min(current) > limit:
            return limit + 1
        previous2, previous = previous, current
    return previous[-1]


def typo_limit(token):
    return 1 if len(token) <= 7 else 2


class Prepared:
    __slots__ = ("tokens", "phrase", "acronym", "corrections")

    def __init__(self, tokens, phrase, acronym, corrections):
        self.tokens, self.phrase, self.acronym, self.corrections = tokens, phrase, acronym, corrections


class TitleIndex:
    def __init__(self, titles):
        """titles: iterable of (journal_id, title); titles may be raw or normalized."""
        self.titles, self.acronyms, document_words = {}, {}, {}
        for journal_id, title in titles:
            normalized = norm(title)
            if not normalized:
                continue
            self.titles.setdefault(journal_id, set()).add(normalized)
            self.acronyms.setdefault(journal_id, set()).update(title_acronyms(title))
        self.words = {}
        for journal_id, titles_ in self.titles.items():
            self.words[journal_id] = sorted({word for title in titles_ for word in title.split()})
            self.titles[journal_id] = [(title, content_words(title.split())) for title in sorted(titles_)]
        counts = Counter(word for words in self.words.values() for word in words)
        self.vocabulary = sorted(counts)
        self.counts = counts
        self.stem_counts = Counter()
        for word in self.vocabulary:
            self.stem_counts[stem(word)] += counts[word]
        self.all_acronyms = {key for keys in self.acronyms.values() for key in keys}
        self._prepare = lru_cache(maxsize=512)(self._prepare_uncached)

    def literal(self, token):
        """The token is a title word or the start of one."""
        position = bisect.bisect_left(self.vocabulary, token)
        return position < len(self.vocabulary) and self.vocabulary[position].startswith(token)

    def correct(self, token):
        limit = typo_limit(token)
        best = None
        for word in self.vocabulary:
            if word[0] != token[0] or not word.isalpha() or abs(len(word) - len(token)) > limit:
                continue
            distance = typo_distance(token, word, limit)
            if distance > limit:
                continue
            key = (distance, -self.counts[word], word)
            if best is None or key < best:
                best = key
        return best[2] if best else None

    def prepare(self, query):
        return self._prepare(query)

    def _prepare_uncached(self, query):
        words = norm(query).split()
        acronym = acronym_key(query)
        corrections = []
        if not (acronym and acronym in self.all_acronyms):
            for index, word in enumerate(words):
                if word in STOP_WORDS or len(word) < 4 or not word.isalpha() or self.literal(word):
                    continue
                # A stem shared only with rare words (finanical ~ finans) still
                # yields to a far more common near spelling (financial).
                same_stem = self.stem_counts[stem(word)]
                replacement = self.correct(word)
                if replacement and self.counts[replacement] >= TYPO_OVER_STEM * same_stem:
                    corrections.append({"from": word, "to": replacement})
                    words[index] = replacement
        return Prepared(content_words(words), " ".join(words), acronym, corrections)

    def hit(self, journal_id, prepared):
        words = self.words.get(journal_id)
        if not words or not prepared.tokens:
            return False
        return all(any(token_matches(token, word) for word in words) for token in prepared.tokens)

    def rank(self, journal_id, prepared):
        titles = self.titles.get(journal_id, ())
        if any(title == prepared.phrase for title, _ in titles):
            return TIER_EXACT * RANK_TIER
        if prepared.acronym and prepared.acronym in self.acronyms.get(journal_id, ()):
            return TIER_ACRONYM * RANK_TIER
        tokens, best = prepared.tokens, None
        for _, words in titles:
            tier = TIER_WORDS
            n = len(tokens)
            for start in range(len(words) - n + 1):
                if all(token_matches(token, words[start + i]) for i, token in enumerate(tokens)):
                    tier = TIER_PREFIX if start == 0 else TIER_PHRASE
                    break
            # Within a tier: literal word matches (marketing) before stem-only
            # ones (markets), then shorter titles.
            stem_only = sum(not any(word.startswith(token) for word in words) for token in tokens)
            key = tier * RANK_TIER + min(stem_only, 99) * 100 + min(len(words), 99)
            best = key if best is None else min(best, key)
        return TIER_WORDS * RANK_TIER + 9999 if best is None else best


_CACHE = {}


def index_for(path):
    path = Path(path).resolve()
    stamp = path.stat().st_mtime_ns
    cached = _CACHE.get(path)
    if cached and cached[0] == stamp:
        return cached[1]
    import sqlite3
    con = sqlite3.connect(path.as_uri() + "?mode=ro", uri=True)
    try:
        rows = con.execute("SELECT journal_id, title FROM aliases UNION SELECT journal_id, title FROM catalogue").fetchall()
    finally:
        con.close()
    index = TitleIndex(rows)
    _CACHE[path] = (stamp, index)
    return index

