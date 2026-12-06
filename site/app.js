/* Shared UI for the local API and the static GitHub Pages catalogue. */
(() => {
  'use strict';
  const $ = selector => document.querySelector(selector);
  const tr = (en, zh) => window.JournalI18n?.locale === 'zh' ? zh : en;
  const display = value => value === null || value === undefined || value === '' ? '—' : String(value);
  const journalTitle = value => window.JournalTitle.format(value);
  const node = (tag, text, attrs = {}) => {
    const result = document.createElement(tag);
    if (text !== undefined && text !== null) result.textContent = String(text);
    for (const [key, value] of Object.entries(attrs)) result.setAttribute(key, value);
    return result;
  };
  const state = {
    offset: 0, limit: 50, sort: 'title', order: 'asc', total: 0,
    request: 0, controller: null, status: 'loading', lastData: null,
    applied: {}, metadata: null, error: '', errorLocale: '',
    detailId: null, detailData: null, detailRequest: 0, details: new Map(),
    detailView: {tab: 'overview', groups: new Set(), observations: new Set(), raw: new Set(), paths: new Set(), legacy: false, method: false, aliases: false, scrollTop: 0}
  };
  const params = () => {
    const values = {limit: state.limit, offset: state.offset, sort: state.sort, order: state.order};
    document.querySelectorAll('[data-param]').forEach(control => {
      if (control.multiple) {
        const selected = [...control.selectedOptions].map(option => option.value.trim()).filter(Boolean);
        if (selected.length) values[control.dataset.param] = selected;
        return;
      }
      const value = control.type === 'checkbox' ? (control.checked ? '1' : '') : control.value.trim();
      if (value) values[control.dataset.param] = value;
    });
    const compareIds = window.JournalCompare?.filterIds();
    if (compareIds) values.id = compareIds;
    return values;
  };
  const queryString = values => {
    const search = new URLSearchParams();
    Object.entries(values).forEach(([key, value]) => {
      if (Array.isArray(value)) value.forEach(item => search.append(key, item));
      else search.append(key, value);
    });
    return search.toString();
  };
  const badge = value => node('span', display(value), {class: value == null || value === '' ? 'na' : 'badge'});
  const explain = (element, type, value, edition) => {
    if (value == null || value === '' || value === '—') return element;
    element.dataset.metric = type;
    element.dataset.metricValue = String(value);
    if (edition) element.dataset.metricEdition = edition;
    element.tabIndex = 0;
    element.setAttribute('role', 'button');
    element.setAttribute('aria-haspopup', 'dialog');
    element.setAttribute('aria-expanded', 'false');
    const title = window.JournalMetricInfo?.get(type, value, edition)?.title || type;
    element.setAttribute('aria-label', tr('Explain ', '说明：') + title + ' · ' + value);
    return element;
  };
  const docsEdition = record => `${record.total_docs_3y ?? ''}|${record.citable_docs_3y ?? ''}`;
  const cell = content => {
    const td = node('td');
    td.append(content instanceof Node ? content : document.createTextNode(display(content)));
    return td;
  };
  const taxonomy = () => state.metadata?.taxonomy || {nodes: [], sources: []};
  const taxonomyNodes = () => new Map((taxonomy().nodes || []).map(item => [item.id, item]));
  const taxonomyLabel = id => {
    const item = taxonomyNodes().get(id);
    if (!item) return display(id);
    return window.JournalI18n?.locale === 'zh' ? item.label_zh || item.label_en : item.label_en || item.label_zh;
  };
  const taxonomyPathText = path => path.subcategory_id
    ? `${taxonomyLabel(path.broad_id)} › ${taxonomyLabel(path.subcategory_id)}`
    : taxonomyLabel(path.broad_id);
  const taxonomyShortLabel = id => id === 'area-1400' ? tr('Business & Management', '商科与管理') : taxonomyLabel(id);
  const taxonomySummary = record => {
    const paths = (record.taxonomy_paths || []).filter(path => path.subcategory_id);
    if (!paths.length) return node('span', '—', {class: 'na', title: tr('No subcategory supplied', '本地来源未提供细分类')});
    // Show the active filter's match first, without declaring a primary discipline.
    const selectedSubcategories = Array.isArray(state.applied.subcategory) ? state.applied.subcategory : [state.applied.subcategory].filter(Boolean);
    const selectedBroadAreas = Array.isArray(state.applied.broad_area) ? state.applied.broad_area : [state.applied.broad_area].filter(Boolean);
    const selected = paths.find(path => selectedSubcategories.includes(path.subcategory_id))
      || paths.find(path => selectedBroadAreas.includes(path.broad_id)) || paths[0];
    const name = taxonomyLabel(selected.subcategory_id);
    const button = node('button', undefined, {type: 'button', class: 'taxonomy-summary',
      title: paths.map(path => taxonomyLabel(path.subcategory_id)).join('\n'),
      'aria-label': tr(`View ${paths.length} classifications: ${name}`, `查看 ${paths.length} 项分类：${name}`)});
    const primary = node('span', undefined, {class: 'taxonomy-primary'});
    primary.append(node('span', name, {class: 'taxonomy-name'}));
    if (paths.length > 1) primary.append(node('span', `+${paths.length - 1}`, {class: 'taxonomy-count'}));
    button.append(primary);
    button.addEventListener('click', () => openDetail(record.journal_id, 'classification'));
    return button;
  };
  function populateTaxonomyControls() {
    const broad = $('#broad_area'), leaf = $('#subcategory');
    if (!broad || !leaf || !state.metadata?.taxonomy) return;
    const currentBroad = [...broad.selectedOptions].map(option => option.value).filter(Boolean);
    const currentLeaf = [...leaf.selectedOptions].map(option => option.value).filter(Boolean);
    const nodes = taxonomy().nodes || [];
    const roots = nodes.filter(item => !item.parent_id);
    broad.replaceChildren(node('option', tr('All broad areas', '全部大类'), {value: ''}), ...roots.map(item => node('option', taxonomyShortLabel(item.id), {value: item.id, title: taxonomyLabel(item.id)})));
    [...broad.options].forEach(option => { option.selected = currentBroad.includes(option.value); });
    const selectedRoots = currentBroad.filter(value => roots.some(item => item.id === value));
    const children = nodes.filter(item => selectedRoots.includes(item.parent_id));
    leaf.replaceChildren(node('option', tr('All subcategories', '全部子类'), {value: ''}), ...children.map(item => node('option', taxonomyLabel(item.id), {value: item.id})));
    leaf.disabled = !selectedRoots.length || !children.length;
    [...leaf.options].forEach(option => { option.selected = currentLeaf.includes(option.value); });
    broad.title = selectedRoots.length ? selectedRoots.map(taxonomyLabel).join(', ') : tr('All broad areas', '全部大类');
    leaf.title = currentLeaf.length ? currentLeaf.map(taxonomyLabel).join(', ') : tr('All subcategories', '全部子类');
    window.JournalMultiSelect?.refresh(broad); window.JournalMultiSelect?.refresh(leaf);
    $('#classification-heading').textContent = tr('Unified classification', '统一分类');
  }
  function sortIndicators() {
    document.querySelectorAll('th [data-sort]').forEach(button => {
      const active = button.dataset.sort === state.sort;
      button.closest('th').setAttribute('aria-sort', active ? (state.order === 'asc' ? 'ascending' : 'descending') : 'none');
    });
  }
  function controls(available) {
    $('#prev').disabled = !available || state.offset === 0;
    $('#next').disabled = !available || state.offset + state.limit >= state.total;
    const link = $('#export-link');
    link.setAttribute('aria-disabled', String(!available));
    if (available) link.href = '/api/export.csv?' + queryString(state.applied);
    else link.removeAttribute('href');
  }
  function messageRow(message) {
    const row = node('tr');
    row.append(node('td', message, {colspan: '11', class: 'empty'}));
    $('#rows').replaceChildren(row);
  }
  function render(data) {
    state.total = data.total;
    const body = $('#rows');
    body.replaceChildren();
    const headings = [...document.querySelectorAll('.results-table thead th')].map(th => th.textContent.trim());
    for (const record of data.results) {
      const row = node('tr');
      const button = node('button', journalTitle(record.title), {class: 'journal-btn', type: 'button'});
      button.addEventListener('click', () => openDetail(record.journal_id));
      const titleText = node('div', undefined, {class: 'title-cell__text'});
      titleText.append(button);
      if (record.issns?.length) titleText.append(node('span', record.issns.join(' · '), {class: 'issn'}));
      const titleWrap = node('div', undefined, {class: 'title-cell'});
      if (window.JournalCompare) titleWrap.append(window.JournalCompare.rowControl(record));
      titleWrap.append(titleText);
      const title = cell(titleWrap);
      const lists = node('div', undefined, {class: 'badges'});
      if (record.ft50) lists.append(explain(badge('FT50'), 'ft50', 'FT50'));
      if (record.utd24) lists.append(explain(badge('UTD24'), 'utd24', 'UTD24'));
      if (!lists.childNodes.length) lists.append(node('span', '—', {class: 'na'}));
      const indexes = node('div', undefined, {class: 'badges'});
      (record.wos_indexes || []).forEach(index => indexes.append(explain(badge(index), index, index)));
      if (!indexes.childNodes.length) indexes.append(node('span', '—', {class: 'na'}));
      const zone = record.cas_zone == null ? '—' : `Q${record.cas_zone}` + (record.cas_top ? ' · Top' : '');
      const sjr = display(record.sjr) + (record.sjr_quartile ? ' · ' + record.sjr_quartile : '');
      row.append(title, cell(explain(badge(record.abdc), 'abdc', record.abdc)), cell(explain(badge(record.ajg), 'ajg', record.ajg)), cell(lists), cell(indexes),
        cell(explain(node('span', display(record.impact_factor), {class: 'num'}), 'jif', record.impact_factor)), cell(explain(badge(record.jcr_quartile), 'jcr', record.jcr_quartile)),
        cell(explain(node('span', sjr, {class: 'num'}), 'sjr', sjr)),
        cell(explain(node('span', display(record.total_docs), {class: 'num'}), 'docs', record.total_docs, docsEdition(record))),
        cell(explain(node('span', zone), 'cas', record.cas_zone == null ? null : `Q${record.cas_zone}`)), cell(taxonomySummary(record)));
      // Phone card layout reads data-label and hides empty metrics.
      [...row.cells].forEach((td, index) => {
        if (!index) return;
        td.dataset.label = headings[index] || '';
        if (td.textContent.trim() === '—') td.classList.add('is-empty');
      });
      body.append(row);
    }
    if (!data.results.length) messageRow(tr('No records match these filters.', '没有符合条件的记录。'));
    const start = state.total ? data.offset + 1 : 0;
    const end = Math.min(data.offset + data.limit, state.total);
    const corrected = (data.corrections || []).map(c => `${c.from} → ${c.to}`).join(', ');
    const correction = corrected ? tr(` · spelling corrected: ${corrected}`, ` · 已纠正拼写：${corrected}`) : '';
    $('#result-summary').textContent = tr(`Showing ${start}–${end} of ${state.total.toLocaleString()}`, `显示 ${start}–${end} 条，共 ${state.total.toLocaleString()} 条`) + correction;
    $('#page-label').textContent = state.total ? tr(`Page ${Math.floor(data.offset / data.limit) + 1} of ${Math.ceil(state.total / data.limit)}`, `第 ${Math.floor(data.offset / data.limit) + 1} 页 / 共 ${Math.ceil(state.total / data.limit)} 页`) : '—';
    sortIndicators();
    controls(true);
  }
  function renderError() {
    const sameLanguage = state.errorLocale === window.JournalI18n?.locale;
    messageRow(sameLanguage ? state.error : tr('Unable to show results. Check your filters and try again.', '无法显示结果，请检查筛选条件后重试。'));
    $('#result-summary').textContent = tr('Query failed', '查询失败');
    $('#page-label').textContent = '—';
    controls(false);
  }
  async function load(reset = false) {
    clearTimeout(state.debounce);
    if (reset) state.offset = 0;
    state.controller?.abort();
    state.controller = new AbortController();
    const request = ++state.request;
    const applied = params();
    state.status = 'loading';
    messageRow(tr('Loading results…', '正在加载结果…'));
    controls(false);
    try {
      const response = await fetch('/api/journals?' + queryString(applied), {signal: state.controller.signal});
      const data = await response.json();
      if (request !== state.request) return;
      if (!response.ok) throw new Error(data.error || tr(`Request failed (${response.status}).`, `请求失败（${response.status}）。`));
      state.applied = applied;
      state.lastData = data;
      state.status = 'ready';
      render(data);
    } catch (error) {
      if (error.name === 'AbortError' || request !== state.request) return;
      state.status = 'error';
      state.error = error.message || tr('Could not load results.', '无法加载结果。');
      state.errorLocale = window.JournalI18n?.locale;
      renderError();
    }
  }
  const metricNames = {
    impact_factor: ['JIF', '影响因子'], rating: ['Rating', '评级'], field: ['Field', '领域'],
    publisher: ['Publisher', '出版商'], country: ['Country / region', '国家 / 地区'],
    categories: ['Categories', '学科'], category: ['Category', '学科'], quartile: ['Quartile', '分区'], rank: ['Rank', '排名'],
    zone: ['Zone', '分区'], top: ['Top', 'Top'], open_access: ['Open access', '开放获取'],
    index: ['WoS index', 'WoS 索引'], languages: ['Languages', '出版语言'], publisher_address: ['Publisher address', '出版商地址'],
    h_index: ['H-index', 'H 指数'], source_type: ['Publication type', '出版物类型'], areas: ['Areas', '领域'],
    sourceid: ['SJR source ID', 'SJR 来源 ID'], start_year: ['Start year', '创刊年'],
    member: ['List inclusion', '名单收录'], web_of_science: ['Web of Science index', 'Web of Science 索引'],
    sjr: ['SJR', 'SJR'], sjr_quartile: ['SJR best quartile', 'SJR 最佳分区'],
    total_docs: ['Documents (2025)', '2025 年文献数'], total_docs_3y: ['Documents (last 3 years)', '近三年文献数'], citable_docs_3y: ['Citable documents (last 3 years)', '近三年可引文献数']
  };
  const metricName = key => metricNames[key] ? tr(...metricNames[key]) : key;
  const metricValue = value => {
    if (typeof value === 'boolean') return value ? tr('Yes', '是') : tr('No', '否');
    if (Array.isArray(value)) return value.map(metricValue).join(tr('; ', '；'));
    if (value && typeof value === 'object') return Object.entries(value).filter(([, item]) => item != null && item !== '').map(([key, item]) => `${metricName(key)}: ${metricValue(item)}`).join(tr('; ', '；'));
    return display(value);
  };
  const freshDetailView = tab => ({tab: tab || 'overview', groups: new Set(), observations: new Set(), raw: new Set(), paths: new Set(), legacy: false, method: false, aliases: false, scrollTop: 0});
  const captureDetailView = () => {
    const selected = document.querySelector('[data-detail-tab][aria-selected="true"]')?.dataset.detailTab;
    return {
      tab: selected || state.detailView.tab || 'overview',
      groups: new Set([...document.querySelectorAll('.source-group[open]')].map(item => item.dataset.system)),
      observations: new Set([...document.querySelectorAll('.observation[open]')].map(item => item.dataset.observationKey)),
      raw: new Set([...document.querySelectorAll('.raw[open]')].map(item => item.dataset.observationKey)),
      paths: new Set([...document.querySelectorAll('.taxonomy-path-card[open]')].map(item => item.dataset.pathKey)),
      legacy: Boolean($('#legacy-subjects')?.open),
      method: Boolean($('.taxonomy-method')?.open),
      aliases: Boolean($('.source-aliases')?.open),
      scrollTop: $('#detail-body').scrollTop
    };
  };
  const updateDetailDisclosure = () => { if ($('#detail').open) state.detailView = captureDetailView(); };
  function selectDetailTab(tab, focus = false, resetScroll = false) {
    const selected = ['overview', 'classification', 'sources'].includes(tab) ? tab : 'overview';
    state.detailView.tab = selected;
    document.querySelectorAll('[data-detail-tab]').forEach(button => {
      const active = button.dataset.detailTab === selected;
      button.setAttribute('aria-selected', String(active));
      button.tabIndex = active ? 0 : -1;
      if (active && focus) button.focus();
    });
    document.querySelectorAll('#detail-body [role="tabpanel"]').forEach(panel => { panel.hidden = panel.id !== `detail-${selected}`; });
    if (resetScroll) $('#detail-body').scrollTop = 0;
  }
  const detailKey = (observation, index) => [observation.system, observation.edition, observation.source_file, observation.source_sheet, observation.source_row, index].map(display).join('|');
  const editionLabel = edition => edition === 'undated' ? tr('Undated snapshot', '未标年份快照') : display(edition);
  function detailMetric(observation, key, value) {
    const shown = observation.system === 'CAS' && key === 'zone' ? `Q${value}` : metricValue(value);
    const metric = node('span', shown, {class: 'detail-metric-value'});
    let kind = null, helpValue = value;
    if (key === 'rating' && observation.system === 'ABDC') kind = 'abdc';
    if (key === 'rating' && observation.system === 'AJG') kind = 'ajg';
    if (observation.system === 'JCR' && key === 'impact_factor') kind = 'jif';
    if (observation.system === 'JCR' && key === 'categories' && value?.quartile) { kind = 'jcr'; helpValue = value.quartile; }
    if (observation.system === 'SJR' && ['sjr', 'sjr_quartile'].includes(key)) kind = 'sjr';
    if (observation.system === 'CAS' && key === 'zone') { kind = 'cas'; helpValue = shown; }
    if (['SCIE', 'SSCI', 'AHCI', 'ESCI'].includes(observation.system) && key === 'index') kind = observation.system;
    if (['FT50', 'UTD24'].includes(observation.system) && key === 'member') { kind = observation.system.toLowerCase(); helpValue = observation.system; }
    return kind ? explain(metric, kind, helpValue, observation.edition) : metric;
  }
  const profileCard = (label, value, metric, edition) => {
    const card = node('div', undefined, {class: 'rating-card'});
    const content = node('span', display(value), {class: 'rating-card__value'});
    card.append(node('b', label), metric ? explain(content, metric, value, edition) : content);
    return card;
  };
  const definition = (label, value) => [node('dt', label), node('dd', display(value))];
  function renderDetail(data, preserveCurrentView = false) {
    if (preserveCurrentView && $('#detail').open && $('#detail-body').childElementCount) state.detailView = captureDetailView();
    const journal = data.journal;
    $('#detail-title').textContent = journalTitle(journal.title);
    $('#detail-compare')?.replaceChildren(...(window.JournalCompare ? [window.JournalCompare.detailControl(journal)] : []));
    const body = $('#detail-body');
    const shell = node('div', undefined, {class: 'detail-shell'});
    const tabs = node('div', undefined, {class: 'detail-tabs', role: 'tablist', 'aria-label': tr('Journal detail sections', '期刊详情分区')});
    const tabSpecs = [
      ['overview', tr('Overview', '概览')], ['classification', tr('Classification', '分类')], ['sources', tr('Sources & history', '来源与历史')]
    ];
    for (const [name, label] of tabSpecs) {
      const tab = node('button', label, {type: 'button', role: 'tab', 'data-detail-tab': name, 'aria-controls': `detail-${name}`, id: `detail-tab-${name}`});
      tab.addEventListener('click', () => selectDetailTab(name, false, true));
      tabs.append(tab);
    }
    tabs.addEventListener('keydown', event => {
      const keys = ['ArrowLeft', 'ArrowRight', 'Home', 'End'];
      if (!keys.includes(event.key)) return;
      event.preventDefault();
      const buttons = [...tabs.querySelectorAll('[data-detail-tab]')];
      const current = Math.max(0, buttons.indexOf(document.activeElement));
      const next = event.key === 'Home' ? 0 : event.key === 'End' ? buttons.length - 1
        : (current + (event.key === 'ArrowRight' ? 1 : -1) + buttons.length) % buttons.length;
      selectDetailTab(buttons[next].dataset.detailTab, true, true);
    });
    shell.append(tabs);
    const overview = node('section', undefined, {class: 'detail-panel', id: 'detail-overview', role: 'tabpanel', 'aria-labelledby': 'detail-tab-overview'});
    overview.append(node('p', tr('Current indicators at a glance. Editions are shown where supplied.', '当前指标一览；有版本信息时会一并标示。'), {class: 'detail-intro'}));
    const profile = node('div', undefined, {class: 'profile'});
    const sjrValue = journal.sjr == null ? null : `${journal.sjr}${journal.sjr_quartile ? ` · ${journal.sjr_quartile}` : ''}`;
    profile.append(
      profileCard('ABDC', journal.abdc, 'abdc', '2025'), profileCard('AJG', journal.ajg, 'ajg', '2024'),
      profileCard('JIF', journal.impact_factor, 'jif'), profileCard(tr('JCR best quartile', 'JCR 最佳分区'), journal.jcr_quartile, 'jcr'),
      profileCard('SJR', sjrValue, 'sjr'), profileCard(tr('Articles / yr', '年发文量'), journal.total_docs, 'docs', docsEdition(journal)),
      profileCard(tr('Citable, last 3 yrs', '近三年可引文献'), journal.citable_docs_3y == null ? null : `${journal.citable_docs_3y}${journal.total_docs_3y == null ? '' : ' / ' + journal.total_docs_3y}`),
      profileCard('CAS', journal.cas_zone == null ? null : `Q${journal.cas_zone}${journal.cas_top ? ' · Top' : ''}`, 'cas')
    );
    overview.append(profile);
    const coverage = node('section', undefined, {class: 'detail-coverage', 'aria-label': tr('Indexes and list coverage', '索引与名单收录')});
    const coverageItem = (label, value, metric) => {
      const item = node('div', undefined, {class: 'coverage-item'});
      const content = node('span', display(value));
      item.append(node('b', label), metric && value ? explain(content, metric, value) : content);
      coverage.append(item);
    };
    coverageItem(tr('WoS indexes', 'WoS 索引'), journal.wos_indexes?.join(' · ') || null, 'wos');
    coverageItem('FT50', journal.ft50 ? 'FT50' : null, 'ft50');
    coverageItem('UTD24', journal.utd24 ? 'UTD24' : null, 'utd24');
    overview.append(coverage);
    const information = node('section', undefined, {class: 'detail-information'});
    information.append(node('h3', tr('Journal information', '期刊信息')));
    const infoList = node('dl');
    infoList.append(...definition('ISSN', journal.issns?.join(' · ')), ...definition(tr('Publisher', '出版商'), journal.publisher),
      ...definition(tr('Country / region', '国家 / 地区'), journal.country), ...definition(tr('Languages', '出版语言'), journal.languages?.join(' · ')));
    information.append(infoList);
    overview.append(information);
    shell.append(overview);
    const classificationPanel = node('section', undefined, {class: 'detail-panel', id: 'detail-classification', role: 'tabpanel', 'aria-labelledby': 'detail-tab-classification'});
    const classification = node('section', undefined, {class: 'taxonomy-evidence', id: 'classification-evidence'});
    classification.append(node('h3', tr('Unified classification', '统一分类')),
      node('p', tr('Unified from source classifications; finer compatible categories are retained.', '由来源分类归并；可兼容的细分类会保留。')));
    if (journal.taxonomy_paths?.length) {
      journal.taxonomy_paths.forEach((path, index) => {
        const pathKey = `${path.broad_id || ''}|${path.subcategory_id || ''}|${index}`;
        const item = node('details', undefined, {class: 'taxonomy-path-card classification-proof', 'data-path-key': pathKey});
        if (state.detailView.paths.has(pathKey)) item.open = true;
        const evidenceCount = (path.evidence || []).length;
        item.append(node('summary', `${taxonomyPathText(path)} · ${evidenceCount} ${evidenceCount === 1 ? tr('source record', '条来源依据') : tr('source records', '条来源依据')}`));
        const table = node('table', undefined, {class: 'taxonomy-evidence-table'});
        const head = node('thead');
        const header = node('tr');
        const evidenceLabels = [tr('System', '体系'), tr('Edition', '版本'), tr('Original label', '原始标签'), tr('Basis', '依据')];
        evidenceLabels.forEach(label => header.append(node('th', label, {scope: 'col'})));
        head.append(header); table.append(head);
        const rows = node('tbody');
        for (const entry of path.evidence || []) {
          const relation = entry.relation === 'broader' ? tr('broader category', '上级分类依据') : tr('direct category', '直接分类依据');
          const row = node('tr');
          [entry.system, entry.edition || '—', entry.value || entry.field || '—', relation].forEach((value, fieldIndex) => {
            const evidenceCell = cell(value);
            evidenceCell.dataset.label = evidenceLabels[fieldIndex];
            row.append(evidenceCell);
          });
          rows.append(row);
        }
        table.append(rows); item.append(table);
        classification.append(item);
      });
    } else classification.append(node('p', tr('No classification supplied by the local sources.', '本地来源未提供分类。')));
    const method = node('details', undefined, {class: 'taxonomy-method'});
    method.open = state.detailView.method;
    method.append(node('summary', tr('Classification method and references', '归并方法与参考依据')),
      node('p', tr('Project-maintained crosswalk using ASJC as the backbone, with compatible finer source categories. Broader evidence does not imply a finer classification. This is not an official crosswalk between rating systems.', '本项目以 ASJC 为层级骨架，融合来源中相容的细分类。上级分类依据不代表来源也给出了细分类；这不是评级机构发布的官方跨体系对照表。')));
    const references = node('ul');
    (taxonomy().sources || []).forEach(source => {
      const item = node('li');
      item.append(node('a', source.name, {href: source.url, target: '_blank', rel: 'noreferrer'}));
      references.append(item);
    });
    method.append(references);
    classification.append(method);
    classificationPanel.append(classification);
    const legacy = [...new Map((journal.subjects || []).map(value => [String(value).toLocaleLowerCase(), value])).values()];
    if (legacy.length) {
      const auxiliary = node('details', undefined, {class: 'taxonomy-legacy', id: 'legacy-subjects'});
      auxiliary.append(node('summary', tr('Legacy mixed source labels', '旧版混合来源标签（辅助）')), node('p', legacy.join(tr('; ', '；'))));
      auxiliary.open = state.detailView.legacy;
      classificationPanel.append(auxiliary);
    }
    shell.append(classificationPanel);
    const sourcesPanel = node('section', undefined, {class: 'detail-panel', id: 'detail-sources', role: 'tabpanel', 'aria-labelledby': 'detail-tab-sources'});
    sourcesPanel.append(node('p', tr('Every imported observation is retained below, grouped by source system.', '下方保留每条导入记录，并按来源体系归组。'), {class: 'detail-intro'}));
    if (data.aliases.length) {
      const aliases = node('details', undefined, {class: 'source-aliases'});
      aliases.open = state.detailView.aliases;
      aliases.append(node('summary', tr(`Source title variants (${data.aliases.length})`, `来源刊名变体（${data.aliases.length}）`)),
        node('p', data.aliases.join(tr('; ', '；'))));
      sourcesPanel.append(aliases);
    }
    const history = node('section', undefined, {class: 'history'});
    const grouped = new Map();
    data.observations.forEach((observation, index) => {
      if (!grouped.has(observation.system)) grouped.set(observation.system, []);
      grouped.get(observation.system).push({observation, index});
    });
    for (const [system, entries] of grouped) {
      const latest = entries[0].observation;
      const group = node('details', undefined, {class: 'source-group', 'data-system': system});
      group.open = state.detailView.groups.has(system);
      const recordCount = entries.length === 1 ? tr('record', '条记录') : tr('records', '条记录');
      group.append(node('summary', `${system} · ${editionLabel(latest.edition)} · ${entries.length} ${recordCount}`));
      const records = node('div', undefined, {class: 'source-group__records'});
      for (const {observation, index} of entries) {
        const observationKey = detailKey(observation, index);
        const item = node('details', undefined, {class: 'observation', 'data-observation-key': observationKey,
          'data-system': observation.system, 'data-edition': observation.edition || ''});
        item.open = state.detailView.observations.has(observationKey);
        const primaryMetric = Object.entries(observation.metrics || {}).find(([, value]) => value != null && value !== '');
        item.append(node('summary', `${editionLabel(observation.edition)} · ${primaryMetric ? `${metricName(primaryMetric[0])}: ${metricValue(primaryMetric[1])}` : '—'}`));
        const recordBody = node('div', undefined, {class: 'observation__body'});
        const location = [observation.source_file, observation.source_sheet,
          tr(`Row ${observation.source_row}`, `第 ${observation.source_row} 行`)].filter(Boolean).join(' / ');
        const provenance = node('dl', undefined, {class: 'observation__provenance'});
        provenance.append(...definition(tr('Source title', '原刊名'), observation.title), ...definition(tr('Matched by', '匹配方式'), observation.match_method), ...definition(tr('Location', '来源位置'), location));
        recordBody.append(provenance);
        const metrics = node('dl', undefined, {class: 'detail-metrics'});
        for (const [key, value] of Object.entries(observation.metrics)) {
          if (value == null || value === '') continue;
          const appendMetric = entry => {
            const definitionTerm = node('dt', metricName(key));
            const definitionValue = node('dd');
            definitionValue.append(detailMetric(observation, key, entry));
            metrics.append(definitionTerm, definitionValue);
          };
          if (Array.isArray(value)) value.forEach(appendMetric);
          else appendMetric(value);
        }
        recordBody.append(metrics);
        if (observation.quality_flags.length) recordBody.append(node('p', tr('Data flags: ', '数据标记：') + observation.quality_flags.join('; '), {class: 'source-note'}));
      const raw = node('details', undefined, {class: 'raw', 'data-observation-key': observationKey});
      raw.open = state.detailView.raw.has(observationKey);
      raw.append(node('summary', tr('View original fields', '查看原始字段')), node('pre', JSON.stringify(observation.raw, null, 2)));
        recordBody.append(raw); item.append(recordBody); records.append(item);
      }
      group.append(records); history.append(group);
    }
    sourcesPanel.append(history); shell.append(sourcesPanel);
    body.replaceChildren(shell);
    selectDetailTab(state.detailView.tab);
    if (preserveCurrentView) body.scrollTop = state.detailView.scrollTop;
    body.querySelectorAll('details').forEach(item => item.addEventListener('toggle', updateDetailDisclosure));
  }
  async function openDetail(id, requestedTab) {
    const request = ++state.detailRequest;
    const isNewJournal = state.detailId !== id;
    state.detailId = id;
    if (isNewJournal) state.detailView = freshDetailView(requestedTab);
    else if (requestedTab) state.detailView.tab = requestedTab;
    state.detailData = state.details.get(id) || null;
    if (!$('#detail').open) $('#detail').showModal();
    if (state.detailData) {
      renderDetail(state.detailData);
      if (requestedTab === 'classification') $('#classification-evidence')?.scrollIntoView({block: 'start'});
      return;
    }
    $('#detail-title').textContent = tr('Journal details', '期刊详情');
    $('#detail-compare')?.replaceChildren();
    $('#detail-body').replaceChildren(node('p', tr('Loading sources and history…', '正在加载来源与历史…'), {class: 'loading'}));
    try {
      const response = await fetch('/api/journals/' + encodeURIComponent(id));
      const data = await response.json();
      if (request !== state.detailRequest || !$('#detail').open) return;
      if (!response.ok) throw new Error(data.error || tr('Could not load details.', '无法加载详情。'));
      state.details.set(id, data);
      state.detailData = data;
      renderDetail(data);
      if (requestedTab === 'classification') $('#classification-evidence')?.scrollIntoView({block: 'start'});
    } catch (error) {
      if (request === state.detailRequest) $('#detail-body').replaceChildren(node('p', tr('Could not load details: ', '无法加载详情：') + error.message, {class: 'empty'}));
    }
  }
  function renderMetadata() {
    const data = state.metadata;
    if (!data) return;
    const stats = data.stats;
    $('#statline').textContent = tr(`${stats.journals.toLocaleString()} publications · ${stats.records.toLocaleString()} source records`, `${stats.journals.toLocaleString()} 个刊物 · ${stats.records.toLocaleString()} 条来源记录`);
    const notes = tr(window.JournalI18n.notesEn, data.notes);
    const items = node('ul');
    notes.forEach(note => items.append(node('li', note)));
    $('#notes').replaceChildren(items);
    $('#source-list').replaceChildren(...data.sources.filter(source => !source.duplicate_of).map(source =>
      node('li', `${source.system} ${source.edition} · ${source.filename} · ` + tr(`${source.row_count.toLocaleString()} records`, `${source.row_count.toLocaleString()} 条`))));
    populateTaxonomyControls();
    if (state.status === 'ready' && state.lastData) render(state.lastData);
  }
  async function metadata() {
    try {
      const response = await fetch('/api/meta');
      if (!response.ok) throw new Error();
      state.metadata = await response.json();
      renderMetadata();
    } catch (_) { $('#statline').textContent = tr('Journal catalogue', '期刊数据库'); }
  }
  // Put the primary action before optional filters in both visual and keyboard order.
  $('.workbench').prepend($('#searchform'));
  $('#searchform').addEventListener('submit', event => { event.preventDefault(); load(true); });
  document.querySelectorAll('[data-param]:not(#sort):not(#broad_area):not(#subcategory)').forEach(control => {
    if (control.matches('select,input[type="checkbox"]')) {
      control.addEventListener('change', () => load(true));
    } else {
      control.addEventListener('input', event => {
        clearTimeout(state.debounce);
        if (!event.isComposing) state.debounce = setTimeout(() => load(true), 250);
      });
      control.addEventListener('compositionend', () => {
        clearTimeout(state.debounce);
        state.debounce = setTimeout(() => load(true), 250);
      });
    }
  });
  $('#broad_area').addEventListener('change', () => {
    populateTaxonomyControls();
    load(true);
  });
  $('#subcategory').addEventListener('change', () => { populateTaxonomyControls(); load(true); });
  $('#clear').addEventListener('click', () => {
    document.querySelectorAll('[data-param]').forEach(control => {
      if (control.type === 'checkbox') control.checked = false;
      else if (control.multiple) [...control.options].forEach(option => { option.selected = false; });
      else control.value = control.id === 'sort' ? 'title' : '';
    });
    populateTaxonomyControls();
    window.JournalMultiSelect?.refresh();
    state.sort = 'title'; state.order = 'asc'; load(true);
  });
  document.querySelectorAll('th [data-sort]').forEach(button => button.addEventListener('click', () => {
    state.order = state.sort === button.dataset.sort && state.order === 'asc' ? 'desc' : 'asc';
    state.sort = button.dataset.sort; $('#sort').value = state.sort; load(true);
  }));
  $('#sort').addEventListener('change', event => { state.sort = event.target.value; state.order = 'asc'; load(true); });
  $('#prev').addEventListener('click', () => { state.offset = Math.max(0, state.offset - state.limit); load(); });
  $('#next').addEventListener('click', () => { state.offset += state.limit; load(); });
  $('#close-detail').addEventListener('click', () => $('#detail').close());
  $('#detail').addEventListener('click', event => { if (event.target === $('#detail')) $('#detail').close(); });
  $('#detail').addEventListener('close', () => { state.detailId = null; state.detailData = null; ++state.detailRequest; });
  window.addEventListener('journal-static-progress', event => {
    if (state.status === 'loading') $('#result-summary').textContent = event.detail.message;
  });
  window.addEventListener('journal-locale-change', () => {
    if (state.status === 'ready' && state.lastData) render(state.lastData);
    else if (state.status === 'error') renderError();
    else messageRow(tr('Loading results…', '正在加载结果…'));
    renderMetadata();
    populateTaxonomyControls();
    if ($('#detail').open && state.detailData) renderDetail(state.detailData, true);
  });
  window.addEventListener('journal-compare-change', event => { if (event.detail?.filterChanged) load(true); });
  window.JournalApp = { openDetail, taxonomy: () => taxonomy().nodes || [] };
  metadata();
  load();
})();
