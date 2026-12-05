/* Compare tray: journals picked for side-by-side comparison or a "selected only" filter.
   The list lives in this browser's localStorage only; the share link carries it to another device. */
(() => {
  'use strict';
  const STORAGE_KEY = 'journal-compare-v1';
  const MAX_ITEMS = 10;
  const LINK_PARAM = 'compare';
  const $ = selector => document.querySelector(selector);
  const tr = (en, zh) => window.JournalI18n?.locale === 'zh' ? zh : en;
  const display = value => value === null || value === undefined || value === '' ? '—' : String(value);
  const title = value => window.JournalTitle ? window.JournalTitle.format(value) : String(value || '');
  const node = (tag, text, attrs = {}) => {
    const result = document.createElement(tag);
    if (text !== undefined && text !== null) result.textContent = String(text);
    for (const [key, value] of Object.entries(attrs)) result.setAttribute(key, value);
    return result;
  };
  const state = { items: [], onlySelected: false, open: false, notice: '', noticeTimer: null, compareRequest: 0 };

  // ---- storage -------------------------------------------------------------
  const clean = item => item && typeof item.id === 'string' && item.id
    ? { id: item.id, title: String(item.title || ''), issns: Array.isArray(item.issns) ? item.issns.map(String) : [] }
    : null;
  function read() {
    try {
      const parsed = JSON.parse(localStorage.getItem(STORAGE_KEY) || '{}');
      state.items = (Array.isArray(parsed.items) ? parsed.items : []).map(clean).filter(Boolean).slice(0, MAX_ITEMS);
      state.onlySelected = Boolean(parsed.onlySelected) && state.items.length > 0;
    } catch (_) { state.items = []; state.onlySelected = false; }
  }
  function write() {
    try { localStorage.setItem(STORAGE_KEY, JSON.stringify({ items: state.items, onlySelected: state.onlySelected })); } catch (_) { /* private mode: keep in memory */ }
  }
  const has = id => state.items.some(item => item.id === id);

  // ---- changes -------------------------------------------------------------
  function changed(filterChanged) {
    if (!state.items.length) state.onlySelected = false;
    write();
    syncButtons();
    renderTray();
    window.dispatchEvent(new CustomEvent('journal-compare-change', { detail: { filterChanged: Boolean(filterChanged) } }));
  }
  function notify(message) {
    state.notice = message;
    clearTimeout(state.noticeTimer);
    state.noticeTimer = setTimeout(() => { state.notice = ''; renderTray(); }, 4000);
    renderTray();
  }
  function add(record) {
    if (has(record.journal_id)) return true;
    if (state.items.length >= MAX_ITEMS) {
      notify(tr(`You can compare up to ${MAX_ITEMS} journals. Remove one first.`, `最多对比 ${MAX_ITEMS} 本期刊，请先移除一本。`));
      state.open = true; renderTray();
      return false;
    }
    state.items.push({ id: record.journal_id, title: record.title || '', issns: record.issns || [] });
    changed(state.onlySelected);
    return true;
  }
  function remove(id) {
    state.items = state.items.filter(item => item.id !== id);
    changed(state.onlySelected);
  }
  function toggle(record) { has(record.journal_id) ? remove(record.journal_id) : add(record); }
  function clearAll() {
    const wasFiltering = state.onlySelected;
    state.items = []; state.onlySelected = false;
    changed(wasFiltering);
  }
  function setOnlySelected(value) {
    const next = Boolean(value) && state.items.length > 0;
    if (next === state.onlySelected) return;
    state.onlySelected = next;
    changed(true);
  }

  // ---- buttons in the table and the detail dialog ---------------------------
  function paintButton(button) {
    const active = has(button.dataset.compareId);
    button.classList.toggle('is-active', active);
    button.setAttribute('aria-pressed', String(active));
    const name = button.dataset.compareTitle || '';
    button.textContent = button.classList.contains('compare-toggle--wide')
      ? (active ? tr('✓ In comparison', '✓ 已加入对比') : tr('+ Compare', '+ 对比'))
      : (active ? '✓' : '+');
    button.title = active ? tr('Remove from comparison', '移出对比') : tr('Add to comparison', '加入对比');
    button.setAttribute('aria-label', (active ? tr('Remove from comparison: ', '移出对比：') : tr('Add to comparison: ', '加入对比：')) + name);
  }
  function makeButton(record, wide) {
    const button = node('button', undefined, { type: 'button', class: 'compare-toggle' + (wide ? ' compare-toggle--wide' : ''),
      'data-compare-id': record.journal_id, 'data-compare-title': title(record.title) });
    button.addEventListener('click', event => { event.stopPropagation(); toggle(record); });
    paintButton(button);
    return button;
  }
  const syncButtons = () => document.querySelectorAll('.compare-toggle[data-compare-id]').forEach(paintButton);

  // ---- floating tray --------------------------------------------------------
  function shareURL() {
    const url = new URL(window.location.href);
    url.hash = '';
    url.search = `?${LINK_PARAM}=` + state.items.map(item => encodeURIComponent(item.id)).join(',');
    return url.toString();
  }
  async function copyLink() {
    const link = shareURL();
    try {
      await navigator.clipboard.writeText(link);
      notify(tr('Link copied. Open it on another device to load this list.', '链接已复制，在其他设备打开即可载入这份清单。'));
    } catch (_) {
      window.prompt(tr('Copy this link:', '请复制以下链接：'), link);
    }
  }
  function renderTray() {
    const root = $('#compare-tray');
    if (!root) return;
    root.hidden = !state.items.length && !state.notice;
    document.body.classList.toggle('has-compare-tray', !root.hidden);
    root.classList.toggle('is-open', state.open);
    const count = state.items.length;
    const head = node('div', undefined, { class: 'compare-tray__head' });
    const toggleButton = node('button', undefined, { type: 'button', class: 'compare-tray__toggle', 'aria-expanded': String(state.open), 'aria-controls': 'compare-tray-body' });
    toggleButton.append(node('span', tr('Compare', '对比'), { class: 'compare-tray__label' }), node('span', `${count}/${MAX_ITEMS}`, { class: 'compare-tray__count' }));
    toggleButton.addEventListener('click', () => { state.open = !state.open; renderTray(); });
    head.append(toggleButton);
    if (state.onlySelected) head.append(node('span', tr('Filtering', '筛选中'), { class: 'compare-tray__flag' }));
    const body = node('div', undefined, { class: 'compare-tray__body', id: 'compare-tray-body' });
    body.hidden = !state.open;
    if (count) {
      const list = node('ol', undefined, { class: 'compare-tray__list' });
      state.items.forEach(item => {
        const row = node('li');
        const name = node('button', title(item.title) || item.id, { type: 'button', class: 'compare-tray__name', title: tr('Open details', '查看详情') });
        name.addEventListener('click', () => window.JournalApp?.openDetail(item.id));
        const removeButton = node('button', '×', { type: 'button', class: 'compare-tray__remove', 'aria-label': tr('Remove ', '移除 ') + title(item.title), title: tr('Remove', '移除') });
        removeButton.addEventListener('click', () => remove(item.id));
        row.append(name, removeButton);
        list.append(row);
      });
      body.append(list);
      const actions = node('div', undefined, { class: 'compare-tray__actions' });
      const compareButton = node('button', tr('Compare side by side', '对比视图'), { type: 'button', class: 'button' });
      compareButton.disabled = count < 2;
      compareButton.title = count < 2 ? tr('Add at least two journals', '至少加入两本期刊') : '';
      compareButton.addEventListener('click', openCompare);
      const filterLabel = node('label', undefined, { class: 'compare-tray__only' });
      const filterBox = node('input', undefined, { type: 'checkbox', id: 'compare-only' });
      filterBox.checked = state.onlySelected;
      filterBox.addEventListener('change', () => setOnlySelected(filterBox.checked));
      filterLabel.append(filterBox, document.createTextNode(tr('Show selected only', '只看已选')));
      const linkButton = node('button', tr('Copy link', '复制链接'), { type: 'button', class: 'button alt' });
      linkButton.addEventListener('click', copyLink);
      const clearButton = node('button', tr('Clear', '清空'), { type: 'button', class: 'button alt' });
      clearButton.addEventListener('click', clearAll);
      actions.append(compareButton, filterLabel, linkButton, clearButton);
      body.append(actions);
      body.append(node('p', tr('Saved in this browser only. Use “Copy link” to open the list elsewhere.', '清单只保存在当前浏览器；用“复制链接”在其他设备打开。'), { class: 'compare-tray__hint' }));
    }
    const filterNote = $('#compare-filter-note');
    if (filterNote) {
      filterNote.hidden = !state.onlySelected;
      if (state.onlySelected) {
        const showAll = node('button', tr('Show all journals', '显示全部期刊'), { type: 'button', class: 'compare-link-button' });
        showAll.addEventListener('click', () => setOnlySelected(false));
        filterNote.replaceChildren(node('span', tr(`Showing only the ${count} journals in your comparison list; other filters still apply.`, `只显示对比清单中的 ${count} 本期刊（其他筛选条件仍然生效）。`)), showAll);
      }
    }
    const notice = node('p', state.notice, { class: 'compare-tray__notice', role: 'status' });
    notice.hidden = !state.notice;
    root.replaceChildren(head, notice, body);
  }

  // ---- comparison dialog ----------------------------------------------------
  const idQuery = ids => {
    const search = new URLSearchParams({ limit: String(MAX_ITEMS * 5), sort: 'title', order: 'asc' });
    ids.forEach(id => search.append('id', id));
    return '/api/journals?' + search.toString();
  };
  async function fetchRecords(ids) {
    if (!ids.length) return [];
    const response = await fetch(idQuery(ids));
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || tr('Could not load journals.', '无法加载期刊。'));
    return data.results || [];
  }
  const rank = {
    abdc: { 'A*': 1, A: 2, B: 3, C: 4 }, ajg: { '4*': 1, '4': 2, '3': 3, '2': 4, '1': 5 },
    jcr_quartile: { Q1: 1, Q2: 2, Q3: 3, Q4: 4 }, sjr_quartile: { Q1: 1, Q2: 2, Q3: 3, Q4: 4 }, cas_zone: { '1': 1, '2': 2, '3': 3, '4': 4 }
  };
  const taxonomyLabel = id => {
    const nodeInfo = (window.JournalApp?.taxonomy?.() || []).find(item => item.id === id);
    if (!nodeInfo) return id;
    return window.JournalI18n?.locale === 'zh' ? nodeInfo.label_zh || nodeInfo.label_en : nodeInfo.label_en || nodeInfo.label_zh;
  };
  const metricRows = () => [
    { label: 'ISSN', value: r => (r.issns || []).join(' · ') },
    { label: 'ABDC 2025', value: r => r.abdc, best: r => rank.abdc[r.abdc], metric: 'abdc' },
    { label: 'AJG 2024', value: r => r.ajg, best: r => rank.ajg[r.ajg], metric: 'ajg' },
    { label: 'FT50', value: r => r.ft50 ? 'FT50' : null, best: r => r.ft50 ? 1 : null },
    { label: 'UTD24', value: r => r.utd24 ? 'UTD24' : null, best: r => r.utd24 ? 1 : null },
    { label: 'JIF', value: r => r.impact_factor, best: r => r.impact_factor == null ? null : -Number(r.impact_factor), metric: 'jif' },
    { label: tr('JCR best quartile', 'JCR 最佳分区'), value: r => r.jcr_quartile, best: r => rank.jcr_quartile[r.jcr_quartile], metric: 'jcr' },
    { label: 'SJR', value: r => r.sjr, best: r => r.sjr == null ? null : -Number(r.sjr), metric: 'sjr' },
    { label: tr('SJR best quartile', 'SJR 最佳分区'), value: r => r.sjr_quartile, best: r => rank.sjr_quartile[r.sjr_quartile] },
    { label: tr('Articles / yr (SJR 2025)', '年发文量（SJR 2025）'), value: r => r.total_docs },
    { label: tr('Last 3 yrs: citable / all', '近三年：可引 / 全部'), value: r => r.total_docs_3y == null ? null : `${display(r.citable_docs_3y)} / ${r.total_docs_3y}` },
    { label: tr('CAS', '中科院分区'), value: r => r.cas_zone == null ? null : `Q${r.cas_zone}${r.cas_top ? ' · Top' : ''}`, best: r => rank.cas_zone[String(r.cas_zone)], metric: 'cas' },
    { label: tr('WoS index', 'WoS 索引'), value: r => (r.wos_indexes || []).join(' · ') },
    { label: tr('Subcategories', '细分类'), value: r => [...new Set((r.taxonomy_paths || []).map(path => path.subcategory_id).filter(Boolean))].map(taxonomyLabel).join('；') },
    { label: tr('Publisher', '出版商'), value: r => r.publisher },
    { label: tr('Country / region', '国家 / 地区'), value: r => r.country }
  ];
  function renderCompare(records, missing) {
    const body = $('#compare-body');
    const ordered = state.items.map(item => records.find(record => record.journal_id === item.id)).filter(Boolean);
    const content = [];
    if (missing.length) {
      const warning = node('div', undefined, { class: 'compare-missing', role: 'note' });
      warning.append(node('p', tr('Not found in the current data (the catalogue may have been rebuilt):', '在当前数据中未找到（数据库可能已更新）：')));
      const list = node('ul');
      missing.forEach(item => {
        const row = node('li', `${title(item.title) || item.id}${item.issns.length ? ' · ' + item.issns.join(' · ') : ''} `);
        const removeButton = node('button', tr('Remove', '移除'), { type: 'button', class: 'compare-link-button' });
        removeButton.addEventListener('click', () => { remove(item.id); openCompare(); });
        row.append(removeButton);
        list.append(row);
      });
      warning.append(list);
      content.push(warning);
    }
    if (!ordered.length) {
      content.push(node('p', tr('No journals to compare.', '没有可对比的期刊。'), { class: 'empty' }));
      body.replaceChildren(...content);
      return;
    }
    const wrap = node('div', undefined, { class: 'compare-table-wrap' });
    const table = node('table', undefined, { class: 'compare-table' });
    const head = node('thead');
    const headRow = node('tr');
    headRow.append(node('th', tr('Indicator', '指标'), { scope: 'col', class: 'compare-table__corner' }));
    ordered.forEach(record => {
      const th = node('th', undefined, { scope: 'col' });
      const name = node('button', title(record.title), { type: 'button', class: 'compare-table__journal' });
      name.addEventListener('click', () => window.JournalApp?.openDetail(record.journal_id));
      const removeButton = node('button', '×', { type: 'button', class: 'compare-tray__remove', title: tr('Remove', '移除'), 'aria-label': tr('Remove ', '移除 ') + title(record.title) });
      removeButton.addEventListener('click', () => { remove(record.journal_id); if (state.items.length) openCompare(); else $('#compare-dialog').close(); });
      th.append(name, removeButton);
      headRow.append(th);
    });
    head.append(headRow);
    const rows = node('tbody');
    metricRows().forEach(spec => {
      const row = node('tr');
      row.append(node('th', spec.label, { scope: 'row' }));
      const scores = spec.best ? ordered.map(record => spec.best(record)).filter(score => score !== null && score !== undefined) : [];
      const top = scores.length ? Math.min(...scores) : null;
      const highlight = top !== null && scores.length > 1 && new Set(scores).size > 1;
      ordered.forEach(record => {
        const value = spec.value(record);
        const td = node('td', display(value), { class: value == null || value === '' ? 'na' : '' });
        if (highlight && spec.best(record) === top) td.classList.add('is-best');
        row.append(td);
      });
      rows.append(row);
    });
    table.append(head, rows);
    wrap.append(table);
    content.push(wrap, node('p', tr('Bold marks the best value in a row among the journals shown. Blank means no local value, not zero.', '加粗为同一行中所列期刊的最优值；空白表示本地无数据，不代表为零。'), { class: 'compare-note' }));
    body.replaceChildren(...content);
  }
  async function openCompare() {
    const dialog = $('#compare-dialog');
    if (!dialog) return;
    $('#compare-title').textContent = tr(`Compare journals (${state.items.length})`, `期刊对比（${state.items.length}）`);
    if (!dialog.open) dialog.showModal();
    const request = ++state.compareRequest;
    $('#compare-body').replaceChildren(node('p', tr('Loading…', '正在加载…'), { class: 'loading' }));
    try {
      const records = await fetchRecords(state.items.map(item => item.id));
      if (request !== state.compareRequest) return;
      const found = new Set(records.map(record => record.journal_id));
      renderCompare(records, state.items.filter(item => !found.has(item.id)));
    } catch (error) {
      if (request === state.compareRequest) $('#compare-body').replaceChildren(node('p', error.message, { class: 'empty' }));
    }
  }

  // ---- stale ids after a rebuild: re-find a journal by a unique ISSN --------
  async function repairMissing() {
    if (!state.items.length) return;
    let records;
    try { records = await fetchRecords(state.items.map(item => item.id)); } catch (_) { return; }
    const found = new Set(records.map(record => record.journal_id));
    let repaired = false;
    for (const item of state.items.filter(entry => !found.has(entry.id))) {
      for (const issn of item.issns) {
        try {
          const response = await fetch('/api/journals?' + new URLSearchParams({ q: issn, limit: '2' }));
          const data = await response.json();
          if (response.ok && data.total === 1 && !has(data.results[0].journal_id)) {
            item.id = data.results[0].journal_id;
            item.title = data.results[0].title || item.title;
            repaired = true;
            break;
          }
        } catch (_) { /* leave the entry; the comparison view reports it */ }
      }
    }
    if (repaired) changed(state.onlySelected);
  }

  // ---- shared links: ?compare=id1,id2 ----------------------------------------
  async function importFromLink() {
    const url = new URL(window.location.href);
    const raw = url.searchParams.get(LINK_PARAM);
    if (raw === null) return false;
    url.searchParams.delete(LINK_PARAM);
    history.replaceState(history.state, '', url.pathname + (url.search || '') + url.hash);
    const ids = [...new Set(raw.split(',').map(value => value.trim()).filter(Boolean))].slice(0, MAX_ITEMS * 2);
    if (!ids.length) return false;
    let records = [];
    try { records = await fetchRecords(ids); } catch (_) { /* reported below */ }
    let added = 0, skipped = 0;
    ids.forEach(id => {
      const record = records.find(entry => entry.journal_id === id);
      if (!record || has(id)) return;
      if (state.items.length >= MAX_ITEMS) { skipped += 1; return; }
      state.items.push({ id, title: record.title || '', issns: record.issns || [] });
      added += 1;
    });
    const unknown = ids.filter(id => !records.some(record => record.journal_id === id)).length;
    state.open = true;
    changed(state.onlySelected);
    const parts = [tr(`Added ${added} journal${added === 1 ? '' : 's'} from the link.`, `已从链接加入 ${added} 本期刊。`)];
    if (skipped) parts.push(tr(`${skipped} skipped (limit ${MAX_ITEMS}).`, `${skipped} 本因已满 ${MAX_ITEMS} 本未加入。`));
    if (unknown) parts.push(tr(`${unknown} not found in the current data.`, `${unknown} 本在当前数据中未找到。`));
    notify(parts.join(' '));
    return true;
  }

  // ---- setup ----------------------------------------------------------------
  function mount() {
    if (!$('#compare-tray')) document.body.append(node('aside', undefined, { id: 'compare-tray', class: 'compare-tray', 'aria-label': 'Compare', hidden: '' }));
    if (!$('#compare-dialog')) {
      const dialog = node('dialog', undefined, { id: 'compare-dialog', class: 'compare-dialog', 'aria-labelledby': 'compare-title' });
      const head = node('div', undefined, { class: 'drawer-head' });
      const close = node('button', '×', { type: 'button', class: 'drawer-close', 'aria-label': 'Close' });
      close.addEventListener('click', () => dialog.close());
      head.append(node('h2', '', { id: 'compare-title' }), close);
      dialog.append(head, node('div', undefined, { class: 'drawer-body compare-body', id: 'compare-body' }));
      dialog.addEventListener('click', event => { if (event.target === dialog) dialog.close(); });
      document.body.append(dialog);
    }
  }
  read();
  window.JournalCompare = {
    rowControl: record => makeButton(record, false),
    detailControl: record => makeButton(record, true),
    filterIds: () => state.onlySelected && state.items.length ? state.items.map(item => item.id) : null,
    open: openCompare
  };
  window.addEventListener('storage', event => {
    if (event.key !== STORAGE_KEY) return;
    const before = JSON.stringify([state.onlySelected, state.onlySelected ? state.items.map(item => item.id) : []]);
    read(); syncButtons(); renderTray();
    const after = JSON.stringify([state.onlySelected, state.onlySelected ? state.items.map(item => item.id) : []]);
    window.dispatchEvent(new CustomEvent('journal-compare-change', { detail: { filterChanged: before !== after } }));
  });
  window.addEventListener('journal-locale-change', () => {
    syncButtons(); renderTray();
    if ($('#compare-dialog')?.open) openCompare();
  });
  document.addEventListener('keydown', event => {
    if (event.key === 'Escape' && state.open && !document.querySelector('dialog[open]')) { state.open = false; renderTray(); }
  });
  const start = async () => {
    mount(); renderTray();
    const imported = await importFromLink();
    if (!imported) repairMissing();
  };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start);
  else start();
})();
