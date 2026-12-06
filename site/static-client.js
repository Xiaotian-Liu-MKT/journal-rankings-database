/* Static data adapter for the GitHub Pages build. It deliberately does nothing
   unless the generated site declares window.JOURNAL_STATIC before this file. */
(() => {
  'use strict';
  if (!window.JOURNAL_STATIC) return;

  const assetsURL = new URL('./assets/', window.location.href);
  const nativeFetch = window.fetch.bind(window);
  const cache = { manifest: null, catalogue: null, specialIssues: null, details: new Map() };
  const msg = (en, zh) => window.JournalI18n?.locale === 'zh' ? zh : en;
  const progress = message => window.dispatchEvent(new CustomEvent('journal-static-progress', { detail: { message } }));
  const abortError = () => new DOMException(msg('Request cancelled.', '请求已取消'), 'AbortError');
  const ensureNotAborted = signal => { if (signal?.aborted) throw abortError(); };
  const jsonResponse = (value, status = 200) => new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json; charset=utf-8' } });
  const errorResponse = (message, status = 400) => jsonResponse({ error: message }, status);

  async function gzipJSON(url) {
    if (!('DecompressionStream' in window)) throw new Error(msg('Your browser cannot decompress the data. Please use an up-to-date Chrome, Edge, Firefox or Safari.', '当前浏览器不支持 gzip 数据解压。请使用新版 Chrome、Edge、Firefox 或 Safari。'));
    const response = await nativeFetch(url);
    if (!response.ok) throw new Error(msg(`Could not load the data (${response.status}).`, `无法读取静态数据（${response.status}）`));
    const bytes = await response.arrayBuffer(); const view = new Uint8Array(bytes);
    const text = view[0] === 0x1f && view[1] === 0x8b
      ? await new Response(new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'))).text()
      : new TextDecoder().decode(bytes);
    return JSON.parse(text);
  }
  function manifest() {
    if (!cache.manifest) {
      progress(msg('Reading data manifest…', '正在读取静态数据目录…'));
      cache.manifest = nativeFetch(new URL('manifest.json', assetsURL), { cache: 'no-cache' }).then(async r => {
        if (!r.ok) throw new Error(msg(`Could not load the data manifest (${r.status}).`, `无法读取数据目录（${r.status}）`));
        return r.json();
      });
    }
    return cache.manifest;
  }
  async function catalogue() {
    if (!cache.catalogue) {
      cache.catalogue = (async () => {
        const m = await manifest(); progress(msg('Loading journals…', '正在加载期刊目录…'));
        const catalogueURL = new URL(m.catalogue, assetsURL);
        if (m.catalogue_sha256) catalogueURL.searchParams.set('v', m.catalogue_sha256);
        const rows = await gzipJSON(catalogueURL);
        if (!Array.isArray(m.columns) || !Array.isArray(rows)) throw new Error(msg('Invalid data format.', '静态目录格式无效。'));
        const records = rows.map(row => Object.fromEntries(m.columns.map((column, i) => [column, row[i] ?? null])));
        progress(msg(`Loaded ${records.length.toLocaleString()} records.`, `已载入 ${records.length.toLocaleString()} 条本地记录`));
        return records;
      })();
    }
    return cache.catalogue;
  }
  async function specialIssues() {
    if (!cache.specialIssues) {
      cache.specialIssues = (async () => {
        const m = await manifest();
        const url = new URL(m.special_issues || 'special-issues.json', assetsURL);
        if (m.special_issues_sha256) url.searchParams.set('v', m.special_issues_sha256);
        const response = await nativeFetch(url);
        if (!response.ok) throw new Error(msg(`Could not load special issues (${response.status}).`, `无法读取特刊数据（${response.status}）`));
        return response.json();
      })();
    }
    return cache.specialIssues;
  }
  async function journalDetail(id) {
    const shard = String(id).slice(2, 4).toLowerCase();
    if (!/^[0-9a-f]{2}$/.test(shard)) return null;
    if (!cache.details.has(shard)) {
      cache.details.set(shard, (async () => {
        const m = await manifest(); progress(msg('Loading sources and history…', '正在读取来源与历史记录…'));
        const detailURL = new URL(`${m.detail_base}${shard}.json.gz`, assetsURL);
        if (m.built_at) detailURL.searchParams.set('v', m.built_at);
        return gzipJSON(detailURL);
      })());
    }
    return (await cache.details.get(shard))[id] || null;
  }
  const asText = value => String(value ?? '').toLocaleLowerCase();
  const normalize = value => asText(value).normalize('NFKD').replace(/[\u0300-\u036f]/g, '').replace(/&/g, ' and ').replace(/[^\p{L}\p{N}]+/gu, ' ').trim().replace(/^the\s+/, '');
  const acronymKey = value => {
    const text = String(value ?? '').trim().toLowerCase();
    if (!/^[a-z][a-z.\s-]*$/.test(text)) return '';
    const key = text.replace(/[.\s-]/g, '');
    return key.length >= 2 && key.length <= 12 ? key : '';
  };
  const normalizedISSN = value => String(value ?? '').replace(/[^0-9x]/gi, '').toUpperCase();
  const nullableNumber = (value, name) => {
    if (value === null || value === '') return null;
    const number = Number(value);
    if (!Number.isFinite(number) || number < 0) throw new Error(msg(`${name} must be a finite number greater than or equal to 0.`, `${name} 必须是大于或等于 0 的数字。`));
    return number;
  };
  const sortFields = ['title', 'abdc', 'ajg', 'wos_indexes', 'lists', 'impact_factor', 'jcr_quartile', 'sjr', 'total_docs', 'cas_zone', 'subcategory'];
  const sortRanks = {
    abdc: { 'A*': 1, A: 2, B: 3, C: 4 },
    ajg: { '4*': 1, '4': 2, '3': 3, '2': 4, '1': 5 },
    jcr_quartile: { Q1: 1, Q2: 2, Q3: 3, Q4: 4 },
    cas_zone: { '1': 1, '2': 2, '3': 3, '4': 4 }
  };
  // SQLite NOCASE is a simple case-insensitive byte/codepoint ordering for
  // these English source labels; avoid locale punctuation tailoring here.
  const compositeCompare = (a, b) => {
    const aa = String(a).toLowerCase(), bb = String(b).toLowerCase();
    return aa < bb ? -1 : aa > bb ? 1 : 0;
  };
  function sortValue(record, key, nodes) {
    if (key === 'title') return record.title ? normalize(record.title) : null;
    if (key === 'lists') return Number(Boolean(record.ft50)) + Number(Boolean(record.utd24));
    if (key === 'wos_indexes') {
      const indexes = (record.wos_indexes || []).filter(Boolean).map(String).sort(compositeCompare);
      return indexes.length ? indexes.join('\u001f') : null;
    }
    if (key === 'subcategory') {
      const labels = [...new Set((record.taxonomy_paths || []).map(path => nodes.get(path.subcategory_id)?.label_en).filter(Boolean))]
        .sort(compositeCompare);
      return labels.length ? labels.join('\u001f') : null;
    }
    if (sortRanks[key]) return sortRanks[key][String(record[key])] ?? null;
    const value = record[key];
    return value === null || value === undefined || value === '' ? null : Number(value);
  }
  const titleIndexes = new WeakMap();
  function titleIndex(records) {
    if (!titleIndexes.has(records)) titleIndexes.set(records, window.JournalTitleSearch.build(records));
    return titleIndexes.get(records);
  }
  function compare(a, b, key, order, ranks, nodes) {
    if (key === 'title' && ranks) {
      const difference = ranks.get(a.journal_id) - ranks.get(b.journal_id);
      if (difference) return difference;
    }
    const av = sortValue(a, key, nodes), bv = sortValue(b, key, nodes);
    const missingA = av === null || av === undefined || av === '';
    const missingB = bv === null || bv === undefined || bv === '';
    if (missingA || missingB) return missingA === missingB ? 0 : (missingA ? 1 : -1);
    let result;
    if (key === 'title') result = String(av).localeCompare(String(bv), 'en');
    else if (key === 'wos_indexes' || key === 'subcategory') result = compositeCompare(av, bv);
    else result = Number(av) - Number(bv);
    return order === 'desc' ? -result : result;
  }
  function booleanParameter(search, name) {
    const value = search.get(name);
    if (value === null || value === '') return null;
    if (value !== '0' && value !== '1') throw new Error(msg(`${name} must be 1 or 0.`, `${name} 只能是 1 或 0。`));
    return value === '1';
  }
  function multiParameter(search, name) {
    const values = [];
    search.getAll(name).forEach(raw => String(raw).split(',').forEach(value => {
      value = value.trim();
      if (value && !values.includes(value)) values.push(value);
    }));
    return values;
  }
  function filterAndSort(records, search, taxonomy) {
    if (String(search.get('q') || '').trim().length > 500) throw new Error(msg('Search is limited to 500 characters.', '查询词最多 500 字符'));
    const acronym = acronymKey(search.get('q'));
    const rawQuery = String(search.get('q') || '').trim();
    const query = /^(?:[a-z][.\s-]+)+[a-z]\.?$/i.test(rawQuery) && acronym ? acronym : rawQuery;
    const compactQuery = query.replace(/[\s-]/g, '').toUpperCase();
    const issnQuery = /^\d{7}[\dX]$/.test(compactQuery) ? compactQuery : '';
    const index = query && !issnQuery ? titleIndex(records) : null;
    const prepared = index ? index.prepare(query) : null;
    const exact = [['abdc', 'abdc', new Set(['A*', 'A', 'B', 'C'])], ['ajg', 'ajg', new Set(['4*', '4', '3', '2', '1'])], ['cas', 'cas_zone', new Set(['1', '2', '3', '4'])], ['jcr_quartile', 'jcr_quartile', new Set(['Q1', 'Q2', 'Q3', 'Q4'])], ['sjr_quartile', 'sjr_quartile', new Set(['Q1', 'Q2', 'Q3', 'Q4'])], ['source_type', 'source_type', new Set(['journal', 'book series', 'conference and proceedings', 'trade journal'])]];
    const selections = new Map(exact.map(([parameter, , allowed]) => [parameter, multiParameter(search, parameter)]));
    const minIF = nullableNumber(search.get('min_if'), msg('Minimum JIF', '最低 JIF'));
    const minDocs = nullableNumber(search.get('min_docs'), msg('Minimum articles per year', '最少年发文量'));
    const maxDocs = nullableNumber(search.get('max_docs'), msg('Maximum articles per year', '最多年发文量'));
    const sort = search.get('sort') || 'title'; const order = String(search.get('order') || 'asc').toLowerCase();
    const ft50 = booleanParameter(search, 'ft50'), utd24 = booleanParameter(search, 'utd24');
    const wosIndexes = multiParameter(search, 'wos_index');
    const broads = multiParameter(search, 'broad_area'), subcategories = multiParameter(search, 'subcategory');
    const nodes = new Map((taxonomy?.nodes || []).map(node => [node.id, node]));
    if (broads.some(broad => !nodes.has(broad) || nodes.get(broad).parent_id)) throw new Error(msg('Invalid broad area.', '学科大类参数无效。'));
    if (subcategories.some(subcategory => !nodes.has(subcategory) || !nodes.get(subcategory).parent_id)) throw new Error(msg('Invalid subcategory.', '细分类参数无效。'));
    if (broads.length && subcategories.some(subcategory => !broads.includes(nodes.get(subcategory).parent_id))) throw new Error(msg('Subcategory does not belong to a selected broad area.', '细分类不属于所选大类。'));
    if (wosIndexes.some(index => !['SCIE', 'SSCI', 'AHCI', 'ESCI'].includes(index))) throw new Error(msg('Invalid WoS index.', 'WoS 索引参数无效。'));
    if (!sortFields.includes(sort)) throw new Error(msg('Unsupported sort field.', '不支持的排序字段。'));
    if (!['asc', 'desc'].includes(order)) throw new Error(msg('Sort order must be asc or desc.', '排序方向必须为 asc 或 desc。'));
    exact.forEach(([parameter, , allowed]) => { if (selections.get(parameter).some(value => !allowed.has(value))) throw new Error(msg(`Invalid ${parameter} parameter.`, `${parameter} 参数无效。`)); });
    const ids = new Set(multiParameter(search, 'id'));
    if (ids.size > 100) throw new Error(msg('At most 100 id values.', 'id 最多 100 个。'));
    let matched = records.filter(record => {
      if (ids.size && !ids.has(record.journal_id)) return false;
      // Titles and aliases only (title-search.js); subjects use their own filters.
      if (issnQuery && !(record.issns || []).some(issn => normalizedISSN(issn) === issnQuery)) return false;
      if (prepared && !(acronym && (record.search_acronyms || []).includes(acronym)) && !index.hit(record.journal_id, prepared)) return false;
      if (exact.some(([parameter, field]) => selections.get(parameter).length && !selections.get(parameter).includes(String(record[field] ?? '')))) return false;
      if (ft50 !== null && record.ft50 !== ft50) return false;
      if (utd24 !== null && record.utd24 !== utd24) return false;
      if (wosIndexes.length && !(record.wos_indexes || []).some(index => wosIndexes.includes(index))) return false;
      if ((broads.length || subcategories.length) && !(record.taxonomy_paths || []).some(path => (!broads.length || broads.includes(path.broad_id)) && (!subcategories.length || subcategories.includes(path.subcategory_id)))) return false;
      const docs = record.total_docs === null || record.total_docs === undefined ? null : Number(record.total_docs);
      if ((minDocs !== null || maxDocs !== null) && docs === null) return false;
      if (minDocs !== null && docs < minDocs) return false;
      if (maxDocs !== null && docs > maxDocs) return false;
      if (search.get('subject') && !normalize(record.subjects?.join(' ')).includes(normalize(search.get('subject')))) return false;
      return minIF === null || (record.impact_factor !== null && record.impact_factor !== undefined && Number(record.impact_factor) >= minIF);
    });
    const ranks = prepared && sort === 'title' ? new Map(matched.map(record => [record.journal_id, index.rank(record.journal_id, prepared)])) : null;
    matched = matched.slice().sort((a, b) => compare(a, b, sort, order, ranks, nodes)
      || (sort === 'title' ? 0 : normalize(a.title).localeCompare(normalize(b.title), 'en'))
      || String(a.journal_id).localeCompare(String(b.journal_id), 'en'));
    if (prepared?.corrections.length) matched.corrections = prepared.corrections;
    return matched;
  }
  async function api(url, signal) {
    ensureNotAborted(signal);
    const path = url.pathname.replace(/\/+$/, '');
    if (path.endsWith('/api/meta')) {
      const m = await manifest();
      return jsonResponse({ stats: m.stats || {}, sources: m.sources || [], notes: m.notes || [], taxonomy: m.taxonomy });
    }
    if (path.endsWith('/api/special-issues')) {
      const data = await specialIssues(); ensureNotAborted(signal);
      return jsonResponse(data);
    }
    const detail = path.match(/\/api\/journals\/([^/]+)$/);
    if (detail) {
      const found = await journalDetail(decodeURIComponent(detail[1])); ensureNotAborted(signal);
      return found ? jsonResponse(found) : errorResponse(msg('Publication not found.', '未找到该刊物。'), 404);
    }
    if (path.endsWith('/api/journals')) {
      try {
        const records = await catalogue(); ensureNotAborted(signal);
        const all = filterAndSort(records, url.searchParams, (await manifest()).taxonomy); const limit = Number(url.searchParams.get('limit') || 50); const offset = Number(url.searchParams.get('offset') || 0);
        if (!Number.isInteger(limit) || limit < 1 || limit > 500 || !Number.isInteger(offset) || offset < 0) throw new Error(msg('Invalid pagination parameters.', '分页参数无效。'));
        const body = { results: all.slice(offset, offset + limit), total: all.length, limit, offset };
        if (all.corrections) body.corrections = all.corrections;
        return jsonResponse(body);
      } catch (error) { return errorResponse(error.message); }
    }
    return null;
  }
  window.fetch = async (input, init = {}) => {
    const request = input instanceof Request ? input : null;
    const url = new URL(request ? request.url : input, window.location.href);
    const signal = init.signal || request?.signal;
    if (!/\/api\/(?:meta|journals|special-issues)(?:\/|$)/.test(url.pathname)) return nativeFetch(input, init);
    try { return await api(url, signal); }
    catch (error) {
      if (error.name === 'AbortError') throw error;
      return errorResponse(error.message || msg('Could not read the data.', '静态数据读取失败。'), 500);
    }
  };
  function csvCell(value) {
    let text = Array.isArray(value) ? value.join('; ') : value == null ? '' : String(value);
    if (/^[=+\-@]/.test(text)) text = `'${text}`;
    return `"${text.replace(/"/g, '""')}"`;
  }
  document.addEventListener('click', async event => {
    const link = event.target.closest('#export-link');
    if (!link || link.getAttribute('aria-disabled') === 'true') return;
    event.preventDefault();
    try {
      const url = new URL(link.href, window.location.href); const m = await manifest();
      const all = filterAndSort(await catalogue(), url.searchParams, m.taxonomy);
      const nodes = new Map((m.taxonomy?.nodes || []).map(node => [node.id, node]));
      const pathText = path => [nodes.get(path.broad_id)?.label_en, nodes.get(path.subcategory_id)?.label_en].filter(Boolean).join(' > ');
      const columns = (m.columns || []).filter(column => !['search_text', 'normalized_aliases', 'search_acronyms', 'taxonomy_paths'].includes(column)).concat('classification');
      const output = [columns.join(','), ...all.map(row => columns.map(column => csvCell(column === 'classification' ? (row.taxonomy_paths || []).map(pathText).join('; ') : row[column])).join(','))].join('\r\n');
      const blob = new Blob(['\ufeff', output], { type: 'text/csv;charset=utf-8' }); const download = document.createElement('a');
      download.href = URL.createObjectURL(blob); download.download = 'journal-index.csv'; document.body.append(download); download.click(); download.remove(); setTimeout(() => URL.revokeObjectURL(download.href), 1000);
    } catch (error) { progress(msg(`Export failed: ${error.message || 'Could not read the data.'}`, `导出失败：${error.message || '静态数据读取失败'}`)); }
  });
})();
