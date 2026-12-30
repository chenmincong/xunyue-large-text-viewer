'use strict';

(function () {
  const XY = window.XY;
  const icon = XY.icon;
  const esc = XY.esc;
  const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
  const fmt = (n) => Number(n || 0).toLocaleString('en-US');

  const ENCODINGS = [
    { id: 'utf-8', short: 'UTF-8', full: 'UTF-8' },
    { id: 'gb18030', short: 'GB18030', full: 'GB18030 / GBK' },
    { id: 'utf-16le', short: 'UTF-16 LE', full: 'UTF-16 LE' },
    { id: 'utf-16be', short: 'UTF-16 BE', full: 'UTF-16 BE' },
    { id: 'big5', short: 'Big5', full: 'Big5' }
  ];
  const ENC_BY_ID = Object.fromEntries(ENCODINGS.map((e) => [e.id, e]));
  const STAGE_LABEL = { read: '正在读取并解码 JSON…', parse: '正在解析 JSON 结构…', format: '正在生成格式化视图…' };

  const el = {};
  const state = {
    docs: [],
    activeId: null,
    home: false,
    restoring: false,
    pendingOpen: [],
    opening: false,
    sidePanel: 'none',
    sideTab: 'search',
    loading: null,
    recent: [],
    options: { caseSensitive: false, wholeWord: false, regex: false },
    limits: { autoJsonBytes: 192 * 1024 * 1024, maxJsonBytes: 192 * 1024 * 1024, autoBreakBytes: 48 * 1024 * 1024, maxBreakBytes: 128 * 1024 * 1024, maxHits: 20000 },
    fontSize: 13,
    searchSeq: 0,
    opCounter: 0,
    lazySeq: 0,
    startedAt: null,
    sessionTimer: null
  };
  let viewer = null;
  let searchPanel = null;
  let jsonPanel = null;
  let dragDepth = 0;

  // ------------------------------------------------------------------ 基础工具
  function collectEls() {
    const names = [
      'app', 'titlebar', 'brandHome', 'tabstrip', 'btnOpenTop', 'winMin', 'winMax', 'winClose',
      'btnOpen', 'viewSeg', 'btnViewRaw', 'btnViewPretty', 'btnExport', 'encPill', 'encSelect', 'jumpInput',
      'searchBox', 'searchInput', 'searchClear', 'optCase', 'optWord', 'optRegex', 'btnSearch', 'btnResults', 'btnJsonTree', 'searchBadge',
      'viewer', 'viewerGutter', 'gutterInner', 'viewerText', 'viewerRows', 'viewerLoading', 'vscroll', 'vthumb', 'hscroll', 'hthumb',
      'welcome', 'welcomeDrop', 'btnWelcomeOpen', 'btnWelcomeHelp', 'recentSection', 'recentGrid', 'recentEmpty', 'btnClearRecent',
      'dropOverlay', 'sidePanel', 'tabSearchBtn', 'tabJsonBtn', 'btnPanelClose', 'searchPanel', 'jsonPanel',
      'statusLeft', 'btnReveal', 'btnFontDown', 'fontLabel', 'btnFontUp', 'btnHelp',
      'loadingOverlay', 'loadingTitle', 'loadingSub', 'loadingBar', 'loadingPct', 'helpOverlay', 'btnHelpClose', 'toasts'
    ];
    for (const n of names) el[n] = document.getElementById(n);
  }

  function formatBytes(n) {
    const v = Number(n || 0);
    if (v < 1024) return v + ' B';
    if (v < 1024 * 1024) return (v / 1024).toFixed(1) + ' KB';
    if (v < 1024 * 1024 * 1024) return (v / 1024 / 1024).toFixed(1) + ' MB';
    return (v / 1024 / 1024 / 1024).toFixed(2) + ' GB';
  }

  function baseName(p) {
    const s = String(p || '');
    const i = Math.max(s.lastIndexOf('\\'), s.lastIndexOf('/'));
    return i >= 0 ? s.slice(i + 1) : s;
  }

  function timeAgo(ts) {
    if (!ts) return '';
    const diff = Math.max(0, Date.now() - ts);
    const m = Math.floor(diff / 60000);
    if (m < 1) return '刚刚';
    if (m < 60) return m + ' 分钟前';
    const h = Math.floor(m / 60);
    if (h < 24) return h + ' 小时前';
    const d = Math.floor(h / 24);
    if (d < 30) return d + ' 天前';
    const dt = new Date(ts);
    return dt.getFullYear() + '-' + String(dt.getMonth() + 1).padStart(2, '0') + '-' + String(dt.getDate()).padStart(2, '0');
  }

  function cleanErr(err) {
    let msg = err && err.message ? err.message : String(err);
    msg = msg.replace(/^Error invoking remote method '[^']+':\s*/, '').replace(/^(Error|TypeError):\s*/, '');
    return msg;
  }

  function activeTab() {
    return state.docs.find((t) => t.docId === state.activeId && !t.lazy) || null;
  }

  function curView(tab) {
    if (!tab) return null;
    if (tab.activeView === 'pretty' && !tab.views.pretty) tab.activeView = 'raw';
    return tab.views[tab.activeView === 'pretty' ? 'pretty' : 'raw'];
  }

  function curSearch(tab) {
    return tab ? tab.searches[tab.activeView] || null : null;
  }

  function canJson(tab) {
    return !!(tab && (tab.info.jsonExplicit || tab.info.jsonCandidate || tab.info.formatId === 'json' || tab.info.formatId === 'jsonl'));
  }

  function canAutoBreak(tab) {
    if (!tab || tab.info.pretty || canJson(tab)) return false;
    return tab.info.size <= (state.limits.maxBreakBytes || 128 * 1024 * 1024);
  }

  /** 当前/将要生成的派生视图类型：'json' 格式化 | 'break' 自动分行 */
  function derivedKindOf(tab) {
    if (!tab) return 'json';
    if (tab.views.pretty && tab.views.pretty.kind) return tab.views.pretty.kind;
    return canJson(tab) ? 'json' : 'break';
  }

  function derivedViewLabel(tab) {
    return derivedKindOf(tab) === 'break' ? '自动分行视图' : '格式化视图';
  }

  function makeSearch(label) {
    return {
      query: '', signature: '', options: Object.assign({}, state.options), status: 'idle',
      hits: [], total: 0, truncated: false, elapsedMs: null, error: null, note: null,
      progress: { scanned: 0, total: 1, hitsSoFar: 0 }, activeHit: -1, searchId: null,
      viewLabel: label || '原文视图', maxHits: state.limits.maxHits
    };
  }

  function makeView(docId, info, syntaxMode, label) {
    return {
      docId, info, syntaxMode: !!syntaxMode, label, kind: syntaxMode ? 'json' : null,
      ui: { topLine: 0, activeLine: -1, focus: null, scrollLeft: 0 }
    };
  }

  function makeJsonState() {
    return { status: 'idle', error: null, invalid: false, retryable: true, stage: null, tree: null, prettyInfo: null, prettyBytes: 0, auto: false, switchOnReady: false, promise: null, autoTriggered: false };
  }

  function makeBreakState() {
    return { status: 'idle', error: null, info: null, auto: false, switchOnReady: false, promise: null, autoTriggered: false };
  }

  function makeTab(info) {
    return {
      docId: info.id, info,
      views: { raw: makeView(info.id, info, false, '原文视图'), pretty: null },
      activeView: 'raw',
      searches: { raw: makeSearch('原文视图'), pretty: null },
      json: makeJsonState(),
      break: makeBreakState(),
      tree: null,
      lastQuery: ''
    };
  }

  /** 会话恢复用的“占位页签”：立即显示在标签栏，点击/激活时才真正打开文件，避免启动时批量索引 */
  function makeLazyTab(filePath) {
    const name = baseName(filePath);
    const ext = (name.match(/\.[^.]+$/) || [''])[0].toLowerCase();
    return {
      lazy: true, loading: false, loadPromise: null, path: filePath,
      docId: 'lazy-' + (++state.lazySeq),
      info: {
        id: '', name, path: filePath, ext, formatLabel: '未打开', encoding: '',
        size: 0, lineCount: 0, jsonExplicit: /\.(json|jsonl|ndjson|geojson|har|ipynb|webmanifest|topojson)$/i.test(name),
        jsonCandidate: false, pretty: false
      },
      views: { raw: null, pretty: null },
      activeView: 'raw',
      searches: { raw: null, pretty: null },
      json: makeJsonState(),
      break: makeBreakState(),
      tree: null,
      lastQuery: ''
    };
  }

  function signature(query, opts) {
    return query + '\u0000' + (opts.caseSensitive ? 'c' : '-') + (opts.wholeWord ? 'w' : '-') + (opts.regex ? 'r' : '-');
  }

  // ------------------------------------------------------------------ Toast
  function toast(message, type = 'info', duration = 3600) {
    const box = el.toasts;
    while (box.children.length >= 4) box.removeChild(box.firstElementChild);
    const node = document.createElement('div');
    node.className = 'toast ' + type;
    const ic = document.createElement('span');
    ic.className = 'toast-ic';
    ic.innerHTML = icon(type === 'success' ? 'check' : type === 'error' ? 'alert' : 'info', 16);
    const tx = document.createElement('div');
    tx.className = 'toast-text';
    tx.textContent = message;
    const close = document.createElement('button');
    close.className = 'toast-close';
    close.title = '关闭';
    close.innerHTML = icon('x', 13);
    node.appendChild(ic);
    node.appendChild(tx);
    node.appendChild(close);
    let timer = null;
    const remove = () => {
      if (timer) clearTimeout(timer);
      node.classList.add('leaving');
      setTimeout(() => { if (node.parentNode) node.parentNode.removeChild(node); }, 180);
    };
    close.addEventListener('click', remove);
    box.appendChild(node);
    timer = setTimeout(remove, duration);
  }

  async function copyToClipboard(text, okMessage) {
    try {
      await window.xy.copyText(text);
      toast(okMessage || '已复制到剪贴板', 'success', 2400);
    } catch (err) {
      toast('复制失败：' + cleanErr(err), 'error');
    }
  }

  // ------------------------------------------------------------------ 加载遮罩
  function setLoading(loading) {
    state.loading = loading;
    if (!loading) {
      el.loadingOverlay.classList.add('hidden');
      return;
    }
    el.loadingTitle.textContent = loading.title || '正在处理…';
    el.loadingSub.textContent = loading.sub || '';
    el.loadingOverlay.classList.remove('hidden');
    setLoadingProgress(loading.progress || 0);
  }

  function setLoadingProgress(progress) {
    const pct = Math.max(0, Math.min(100, Math.round(progress * 100)));
    el.loadingBar.style.width = pct + '%';
    el.loadingPct.textContent = pct + '%';
  }

  // ------------------------------------------------------------------ 欢迎页 / 最近文件
  function renderRecentList() {
    const list = state.recent || [];
    el.recentSection.classList.remove('hidden');
    el.recentEmpty.classList.toggle('hidden', list.length > 0);
    el.btnClearRecent.classList.toggle('hidden', list.length === 0);
    el.recentGrid.innerHTML = '';
    for (const item of list) {
      const isJson = /\.(json|jsonl|ndjson|geojson|har|ipynb)$/i.test(item.name);
      const card = document.createElement('div');
      card.className = 'recent-card';
      card.dataset.path = item.path;
      card.title = item.path;
      card.tabIndex = 0;
      card.setAttribute('role', 'button');

      const ic = document.createElement('div');
      ic.className = 'rc-icon' + (isJson ? ' json' : '');
      ic.innerHTML = icon(isJson ? 'braces' : 'fileText', 18);
      card.appendChild(ic);

      const main = document.createElement('div');
      main.className = 'rc-main';
      const name = document.createElement('div');
      name.className = 'rc-name';
      name.textContent = item.name;
      const dir = document.createElement('div');
      dir.className = 'rc-path';
      dir.textContent = item.path.replace(/[\\/][^\\/]+$/, '');
      const meta = document.createElement('div');
      meta.className = 'rc-meta';
      meta.textContent = formatBytes(item.size) + ' · ' + timeAgo(item.openedAt) + '打开';
      main.appendChild(name);
      main.appendChild(dir);
      main.appendChild(meta);
      card.appendChild(main);

      const rm = document.createElement('span');
      rm.className = 'rc-remove';
      rm.dataset.remove = '1';
      rm.title = '从最近记录中移除';
      rm.innerHTML = icon('x', 12);
      card.appendChild(rm);
      el.recentGrid.appendChild(card);
    }
  }

  async function refreshRecent() {
    try {
      const res = await window.xy.recent();
      state.recent = (res && res.recent) || [];
      renderRecentList();
    } catch (_) { /* ignore */ }
  }

  async function onRecentClick(e) {
    const rm = e.target.closest('[data-remove]');
    const card = e.target.closest('.recent-card');
    if (!card) return;
    if (rm) {
      e.stopPropagation();
      const res = await window.xy.removeRecent(card.dataset.path);
      state.recent = (res && res.recent) || [];
      renderRecentList();
      return;
    }
    openPaths([card.dataset.path]);
  }

  // ------------------------------------------------------------------ 标签栏
  function renderTabs() {
    el.tabstrip.innerHTML = '';
    for (const tab of state.docs) {
      const active = tab.docId === state.activeId && !state.home;
      const isJson = canJson(tab);
      const isCode = !tab.lazy && (tab.info.formatId === 'code' || tab.info.formatId === 'sql');
      const t = document.createElement('div');
      t.className = 'tab' + (active ? ' active' : '') + (tab.activeView === 'pretty' && tab.views.pretty ? ' pretty' : '');
      t.dataset.id = tab.docId;
      t.title = tab.lazy
        ? tab.info.path + '\n点击打开此文件'
        : tab.info.path + '\n格式：' + (tab.info.formatLabel || '未知格式') + ' · 编码：' + String(tab.info.encoding || '').toUpperCase();

      const ic = document.createElement('span');
      ic.className = 'tab-ic' + (isJson ? ' json' : (isCode ? ' code' : ''));
      ic.innerHTML = icon(isJson ? 'braces' : (isCode ? 'code' : 'fileText'), 14);
      t.appendChild(ic);

      const name = document.createElement('span');
      name.className = 'tab-name';
      name.textContent = tab.info.name;
      t.appendChild(name);

      if (tab.activeView === 'pretty' && tab.views.pretty) {
        const badge = document.createElement('span');
        badge.className = 'tab-badge' + (tab.views.pretty.kind === 'break' ? ' break' : '');
        badge.textContent = tab.views.pretty.kind === 'break' ? '自动分行' : '格式化';
        t.appendChild(badge);
      }

      const close = document.createElement('button');
      close.className = 'tab-close';
      close.dataset.close = '1';
      close.title = '关闭 (Ctrl+W)';
      close.innerHTML = icon('x', 12);
      t.appendChild(close);
      el.tabstrip.appendChild(t);
    }
    const cur = el.tabstrip.querySelector('.tab.active');
    if (cur && cur.scrollIntoView) {
      try { cur.scrollIntoView({ inline: 'nearest', block: 'nearest' }); } catch (_) { /* ignore */ }
    }
    const tab = activeTab();
    document.title = tab ? tab.info.name + ' — 迅阅' : '迅阅 · 大文本查看器';
  }

  function onTabStripClick(e) {
    const tabEl = e.target.closest('.tab');
    if (!tabEl) return;
    const tab = state.docs.find((t) => t.docId === tabEl.dataset.id);
    if (!tab) return;
    if (e.target.closest('[data-close]')) {
      e.stopPropagation();
      closeTab(tab.docId);
      return;
    }
    activateTab(tab);
  }

  function onTabStripMouseDown(e) {
    if (e.button !== 1) return;
    const tabEl = e.target.closest('.tab');
    if (!tabEl) return;
    e.preventDefault();
    closeTab(tabEl.dataset.id);
  }

  function cycleTab(dir) {
    if (state.docs.length < 2) return;
    let idx = state.docs.findIndex((t) => t.docId === state.activeId && !state.home);
    if (idx < 0) idx = dir > 0 ? -1 : 0;
    const next = state.docs[(idx + dir + state.docs.length) % state.docs.length];
    if (next) activateTab(next);
  }

  // ------------------------------------------------------------------ 打开 / 关闭 / 激活
  async function openOne(filePath, opts = {}) {
    const opId = 'op' + (++state.opCounter);
    setLoading({ opId, title: opts.title || (opts.encoding ? '正在解码并建立索引…' : '正在打开文件…'), sub: baseName(filePath), progress: 0 });
    let res;
    try {
      res = await window.xy.openDoc(filePath, { encoding: opts.encoding || null, opId });
    } catch (err) {
      setLoading(null);
      if (!opts.silent) toast('打开失败：' + cleanErr(err), 'error', 6000);
      return null;
    }
    setLoading(null);
    if (!res || !res.ok) {
      if (!opts.silent) toast('打开失败：' + ((res && res.error) || '未知错误'), 'error', 6500);
      return null;
    }
    const tab = makeTab(res.doc);
    state.docs.push(tab);
    refreshRecent();
    if (opts.activate !== false) activateTab(tab);
    else saveSessionSoon();
    return tab;
  }

  async function openPaths(paths) {
    const list = (paths || []).filter((p) => typeof p === 'string' && p);
    if (!list.length) return;
    if (state.restoring) {
      state.pendingOpen.push(...list);
      return;
    }
    if (state.opening) {
      toast('正在打开文件，请稍候…', 'info', 1800);
      return;
    }
    state.opening = true;
    try {
      let first = null;
      for (const p of list) {
        const tab = await openOne(p, { activate: false });
        if (tab && !first) first = tab;
      }
      if (first) activateTab(first);
    } finally {
      state.opening = false;
    }
  }

  async function chooseFiles() {
    if (state.opening || state.restoring) return;
    let res;
    try {
      res = await window.xy.openDialog();
    } catch (err) {
      toast('无法打开文件选择框：' + cleanErr(err), 'error');
      return;
    }
    if (res && res.ok && res.path) openPaths([res.path]);
  }

  function cancelSearchObject(s) {
    if (!s || s.status !== 'searching') return;
    const id = s.searchId;
    s.searchId = null;
    s.status = 'cancelled';
    if (id) window.xy.cancelSearch(id);
  }

  function closeTab(docId) {
    const idx = state.docs.findIndex((t) => t.docId === docId);
    if (idx < 0) return;
    const tab = state.docs[idx];
    cancelSearchObject(tab.searches.raw);
    cancelSearchObject(tab.searches.pretty);
    if (!tab.lazy) window.xy.closeDoc(docId).catch(() => {});
    state.docs.splice(idx, 1);
    if (state.activeId === docId) {
      const next = state.docs[idx] || state.docs[idx - 1] || null;
      state.activeId = next && !next.lazy ? next.docId : null;
      if (next) {
        activateTab(next);
      } else {
        state.home = false;
        state.sidePanel = 'none';
        el.sidePanel.classList.add('hidden');
        viewer.unload();
        el.welcome.classList.remove('hidden');
        el.viewer.classList.add('hidden');
        el.app.classList.add('no-doc');
        syncSearchInputValue('');
        el.jumpInput.value = '';
        updateSearchBadge();
        renderTabs();
        syncToolbar();
        renderStatus();
        refreshRecent();
      }
    } else {
      renderTabs();
      if (!state.docs.length) {
        state.home = false;
        syncToolbar();
        renderStatus();
        refreshRecent();
      }
    }
    saveSessionSoon();
  }

  function closeActiveTab() {
    const tab = activeTab();
    if (tab) closeTab(tab.docId);
  }

  /** 点击左上角「迅阅」：回到首页，保留所有已打开的页签 */
  function goHome() {
    const tab = activeTab();
    if (tab) {
      cancelSearchObject(tab.searches.raw);
      cancelSearchObject(tab.searches.pretty);
    }
    state.home = true;
    state.activeId = null;
    state.sidePanel = 'none';
    el.sidePanel.classList.add('hidden');
    viewer.unload();
    el.app.classList.add('no-doc');
    el.viewer.classList.add('hidden');
    el.welcome.classList.remove('hidden');
    syncSearchInputValue('');
    el.jumpInput.value = '';
    updateSearchBadge();
    renderTabs();
    syncToolbar();
    renderStatus();
    refreshRecent();
    saveSessionSoon();
  }

  /** 打开占位页签（仅当它被点击/激活时才读取并建立索引） */
  async function activateLazy(tab) {
    if (!tab || !tab.lazy) return null;
    if (tab.loadPromise) return tab.loadPromise;
    const opId = 'op' + (++state.opCounter);
    setLoading({ opId, title: '正在打开文件…', sub: tab.info.name, progress: 0 });
    mark('xy:open-start');
    const p = (async () => {
      let res;
      try {
        res = await window.xy.openDoc(tab.path, { encoding: null, opId });
        mark('xy:open-end');
      } catch (err) {
        res = { ok: false, error: cleanErr(err) };
      }
      tab.loadPromise = null;
      if (!state.docs.includes(tab)) {
        // 加载期间页签已被关闭
        if (res && res.ok) { try { window.xy.closeDoc(res.doc.id); } catch (_) { /* ignore */ } }
        if (state.loading && state.loading.opId === opId) setLoading(null);
        return null;
      }
      if (!res || !res.ok) {
        const idx = state.docs.indexOf(tab);
        if (idx >= 0) state.docs.splice(idx, 1);
        if (state.loading && state.loading.opId === opId) setLoading(null);
        toast('打开失败：' + ((res && res.error) || '未知错误'), 'error', 6500);
        if (!activeTab()) {
          state.activeId = null;
          state.home = state.docs.length > 0;
          renderTabs();
          syncViewerToActiveView(false);
          syncToolbar();
          updateSearchBadge();
          renderStatus();
        } else {
          renderTabs();
        }
        saveSessionSoon();
        return null;
      }
      const fresh = makeTab(res.doc);
      delete tab.lazy;
      delete tab.path;
      delete tab.loading;
      delete tab.loadPromise;
      Object.assign(tab, fresh);
      if (state.loading && state.loading.opId === opId) setLoading(null);
      refreshRecent();
      activateTab(tab);
      return tab;
    })();
    tab.loadPromise = p;
    return p;
  }

  function activateTab(tab) {
    if (!tab) return;
    if (tab.lazy) { activateLazy(tab); return; }
    state.home = false;
    state.activeId = tab.docId;
    if (tab.activeView === 'pretty' && !tab.views.pretty) tab.activeView = 'raw';
    renderTabs();
    const s = curSearch(tab);
    syncSearchInputValue(s ? s.query || '' : '');
    applyPlainHighlight(tab);
    syncViewerToActiveView(false);
    syncToolbar();
    mark('xy:viewer');
    if (state.sidePanel === 'open') {
      // 非 JSON 文件不显示“JSON 结构”面板，自动切回搜索结果面板
      if (state.sideTab === 'json' && !(canJson(tab) || (tab.views.pretty && tab.views.pretty.kind === 'json'))) {
        state.sideTab = 'search';
      }
      showSide(state.sideTab);
    } else {
      updateSearchBadge();
    }
    renderStatus();
    maybeAutoPrepare(tab);
    saveSessionSoon();
  }

  // ------------------------------------------------------------------ 会话持久化（页签历史 / 上次打开的文件）
  function collectSession() {
    const tabs = state.docs.map((t) => t.info && t.info.path).filter(Boolean);
    const active = (!state.home && activeTab()) ? state.docs.findIndex((t) => t.docId === state.activeId) : -1;
    return { tabs, activeIndex: active, home: !!state.home || (tabs.length > 0 && !activeTab()) };
  }

  function saveSessionNow() {
    try { window.xy.saveSession(collectSession()); } catch (_) { /* ignore */ }
  }

  function saveSessionSoon() {
    if (state.restoring) return;
    // 每次页签/当前文件/首页状态变化立即落盘，异常退出也不会丢失页签历史
    saveSessionNow();
  }


  function applyPlainHighlight(tab) {
    const s = tab ? curSearch(tab) : null;
    if (s && s.status === 'done' && s.query && !s.options.regex) viewer.setPlainHighlight(s.query, s.options);
    else viewer.setPlainHighlight('');
  }

  function syncViewerToActiveView(force) {
    const tab = activeTab();
    if (!tab) {
      el.app.classList.add('no-doc');
      el.viewer.classList.add('hidden');
      el.welcome.classList.remove('hidden');
      viewer.unload();
      return;
    }
    el.app.classList.remove('no-doc');
    el.welcome.classList.add('hidden');
    el.viewer.classList.remove('hidden');
    const view = curView(tab);
    if (!force && viewer.docId === view.docId) {
      renderStatus();
      return;
    }
    viewer.load({
      docId: view.docId,
      totalLines: view.info.lineCount,
      topLine: view.ui.topLine,
      activeLine: view.ui.activeLine,
      focus: view.ui.focus,
      syntaxMode: view.syntaxMode,
      scrollLeft: view.ui.scrollLeft
    }, { showLoading: true });
  }

  function syncSearchInputValue(v) {
    el.searchInput.value = v || '';
    el.searchClear.classList.toggle('hidden', !el.searchInput.value);
  }

  // ------------------------------------------------------------------ 工具栏 / 侧栏 / 状态栏
  function syncToolbar() {
    const tab = activeTab();
    const view = tab ? curView(tab) : null;
    const noDoc = !tab;
    el.app.classList.toggle('no-doc', noDoc);

    // 视图切换：JSON → 格式化；其他格式 → 自动分行
    const isJsonDoc = !!tab && canJson(tab);
    const kind = derivedKindOf(tab);
    el.btnViewRaw.classList.toggle('active', !!tab && tab.activeView === 'raw');
    el.btnViewPretty.classList.toggle('active', !!tab && tab.activeView === 'pretty');
    el.btnViewRaw.disabled = noDoc;
    const prettyLoading = !!tab && (tab.json.status === 'loading' || (tab.break && tab.break.status === 'loading'));
    el.btnViewPretty.textContent = kind === 'break' ? '自动分行' : '格式化';
    el.btnViewPretty.classList.toggle('loading', prettyLoading);
    const deriveAvailable = !!tab && (!!tab.views.pretty || isJsonDoc || canAutoBreak(tab));
    el.btnViewPretty.disabled = noDoc || (!deriveAvailable && !prettyLoading);
    if (prettyLoading) el.btnViewPretty.title = kind === 'break' ? '正在自动分行…' : '正在生成格式化视图…';
    else if (kind === 'break') {
      el.btnViewPretty.title = tab && (canAutoBreak(tab) || tab.views.pretty)
        ? '自动分行：XML/HTML 标签排版；未知格式与超长行自动换行'
        : '自动分行视图仅支持 ' + Math.round((state.limits.maxBreakBytes || 0) / 1048576) + ' MB 以内的文件';
    } else el.btnViewPretty.title = '格式化 JSON 视图';
    el.btnExport.classList.toggle('hidden', !(tab && tab.activeView === 'pretty' && tab.views.pretty && tab.views.pretty.kind !== 'break'));

    // 编码
    el.encSelect.disabled = noDoc || (view && view.info.pretty);
    if (noDoc) {
      el.encSelect.value = 'auto';
      el.encPill.textContent = '—';
      el.encPill.className = 'enc-pill muted';
      el.encPill.title = '打开文件后自动识别编码';
    } else if (view.info.pretty) {
      el.encSelect.value = 'utf-8';
      el.encPill.textContent = 'UTF-8';
      el.encPill.className = 'enc-pill';
      el.encPill.title = '格式化副本固定为 UTF-8';
    } else {
      const enc = view.info.encoding;
      const meta = ENC_BY_ID[enc] || { short: enc, full: enc };
      el.encSelect.value = view.info.forcedEncoding || 'auto';
      el.encPill.textContent = meta.short;
      const low = view.info.confidence === 'low';
      el.encPill.className = 'enc-pill' + (low ? ' warn' : '');
      el.encPill.title = (view.info.forcedEncoding ? '手动指定：' : '自动识别：') + meta.full + ' · ' + (view.info.encodingReason || '') + (low ? '（置信度较低，如遇乱码可手动切换编码）' : '');
    }

    // 跳转与搜索
    el.jumpInput.disabled = noDoc;
    el.searchInput.disabled = noDoc;
    el.btnSearch.disabled = noDoc;
    el.btnResults.disabled = noDoc;
    el.optCase.disabled = noDoc;
    el.optWord.disabled = noDoc;
    el.optRegex.disabled = noDoc;
    el.searchBox.classList.toggle('disabled', noDoc);
    el.btnReveal.disabled = noDoc;
    el.jumpInput.placeholder = '跳转行';
    el.searchInput.placeholder = noDoc ? '打开文件后搜索' : '搜索文本，Enter 查找下一个';

    const sideOpen = state.sidePanel === 'open' && !noDoc;
    el.btnResults.classList.toggle('active', sideOpen && state.sideTab === 'search');
    el.btnJsonTree.classList.toggle('active', sideOpen && state.sideTab === 'json');
    const jsonAvailable = !!tab && (isJsonDoc || tab.json.status === 'loading' || tab.json.status === 'error' || (tab.views.pretty && tab.views.pretty.kind === 'json'));
    el.btnJsonTree.disabled = noDoc || !jsonAvailable;

    el.optCase.classList.toggle('active', state.options.caseSensitive);
    el.optWord.classList.toggle('active', state.options.wholeWord);
    el.optRegex.classList.toggle('active', state.options.regex);
    el.optCase.setAttribute('aria-pressed', String(state.options.caseSensitive));
    el.optWord.setAttribute('aria-pressed', String(state.options.wholeWord));
    el.optRegex.setAttribute('aria-pressed', String(state.options.regex));
    el.searchClear.classList.toggle('hidden', !el.searchInput.value);
  }

  function showSide(tabName) {
    const tab = activeTab();
    if (!tab) return;
    state.sidePanel = 'open';
    state.sideTab = tabName;
    el.sidePanel.classList.remove('hidden');
    el.tabSearchBtn.classList.toggle('active', tabName === 'search');
    el.tabJsonBtn.classList.toggle('active', tabName === 'json');
    el.searchPanel.classList.toggle('hidden', tabName !== 'search');
    el.jsonPanel.classList.toggle('hidden', tabName !== 'json');
    if (tabName === 'search') {
      updateSearchPanel();
    } else {
      jsonPanel.render();
    }
    syncToolbar();
  }

  function hideSide() {
    state.sidePanel = 'none';
    el.sidePanel.classList.add('hidden');
    syncToolbar();
  }

  function updateSearchBadge() {
    const tab = activeTab();
    const s = tab ? curSearch(tab) : null;
    let n = 0;
    if (s) {
      if (s.status === 'done') n = s.total;
      else if (s.status === 'searching') n = (s.progress && s.progress.hitsSoFar) || 0;
    }
    if (n > 0) {
      el.searchBadge.textContent = n > 99999 ? '99999+' : fmt(n);
      el.searchBadge.classList.remove('hidden');
    } else {
      el.searchBadge.classList.add('hidden');
    }
  }

  function updateSearchPanel() {
    const tab = activeTab();
    const s = tab ? curSearch(tab) : null;
    searchPanel.setSearch(s);
    if (s && s.activeHit >= 0 && s.hits && s.hits.length) searchPanel.setActive(s.activeHit, true);
    updateSearchBadge();
  }

  function renderStatus() {
    const tab = activeTab();
    const view = tab ? curView(tab) : null;
    if (!tab || !view) {
      if (state.home && state.docs.length) {
        el.statusLeft.innerHTML = '<span class="sb-item sb-strong">首页</span><span class="sb-item muted">已保留 ' + state.docs.length + ' 个标签页 · 点击页签继续查看</span>';
      } else {
        el.statusLeft.innerHTML = '<span class="sb-item">就绪</span><span class="sb-item muted">只读模式 · 不会修改原文件 · 文件仅在本机处理</span>';
      }
      return;
    }
    const info = view.info;
    const rawInfo = tab.info;
    const active = view.ui.activeLine >= 0 ? view.ui.activeLine : (viewer.docId === view.docId ? viewer.topLine : 0);
    const encFull = ENC_BY_ID[info.encoding] ? ENC_BY_ID[info.encoding].full : info.encoding;
    const parts = [];
    parts.push('<span class="sb-item sb-strong">第 ' + fmt(active + 1) + ' 行</span>');
    parts.push('<span class="sb-item muted">共 ' + fmt(info.lineCount) + ' 行</span>');
    parts.push('<span class="sb-item sb-format"><span class="muted">格式</span> ' + esc(rawInfo.formatLabel || '未知格式') + '</span>');
    parts.push('<span class="sb-item"><span class="muted">编码</span> ' + esc(encFull) + (info.forcedEncoding && !info.pretty ? ' <span class="sb-muted-sm">手动</span>' : '') + '</span>');
    parts.push('<span class="sb-item"><span class="muted">换行</span> ' + (info.newline === 'MIXED' ? '混合' : esc(info.newline)) + '</span>');
    let sizeVal = info.size;
    if (info.pretty) {
      sizeVal = view.kind === 'break' ? ((tab.break.info && tab.break.info.outBytes) || info.size) : (tab.json.prettyBytes || info.size);
    }
    parts.push('<span class="sb-item"><span class="muted">大小</span> ' + formatBytes(sizeVal) + '</span>');
    if (info.indexMs != null) parts.push('<span class="sb-item"><span class="muted">索引</span> ' + info.indexMs + ' ms</span>');
    const derived = info.pretty ? (view.kind === 'break' ? '自动分行只读副本' : '格式化只读副本') : '原文只读';
    parts.push('<span class="sb-item sb-view-badge' + (info.pretty ? ' pretty' : '') + '">' + derived + '</span>');
    el.statusLeft.innerHTML = parts.join('<span class="sb-divider"></span>');
  }

  // ------------------------------------------------------------------ 搜索逻辑
  function isShowing(tab, viewKey) {
    return activeTab() === tab && tab.activeView === viewKey;
  }

  function selectHitInternal(tab, viewKey, idx, fromFinish) {
    const s = tab.searches[viewKey];
    if (!s || !s.hits || !s.hits[idx]) return;
    const hit = s.hits[idx];
    s.activeHit = idx;
    if (!isShowing(tab, viewKey)) return;
    const view = curView(tab);
    view.ui.focus = { line: hit.line, byteOffset: hit.byteOffset, byteLength: hit.byteLength };
    view.ui.activeLine = hit.line;
    if (state.sidePanel === 'open' && state.sideTab === 'search') {
      searchPanel.setActive(idx, true);
    }
    if (viewer.docId === view.docId) {
      viewer.jumpToHit(hit);
    }
    renderStatus();
  }

  async function runSearch() {
    const tab = activeTab();
    if (!tab) return;
    const q = el.searchInput.value;
    if (!q) { el.searchInput.focus(); return; }
    const viewKey = tab.activeView;
    const s = tab.searches[viewKey];
    if (!s) return;
    if (s.status === 'searching') cancelSearchObject(s);
    const opts = Object.assign({}, state.options);
    const sig = signature(q, opts);
    const searchId = 's' + (++state.searchSeq);
    const view = curView(tab);

    Object.assign(s, {
      query: q, signature: sig, options: opts, status: 'searching', hits: [], total: 0,
      truncated: false, elapsedMs: null, error: null, note: null,
      progress: { scanned: 0, total: 1, hitsSoFar: 0 }, activeHit: -1, searchId,
      viewLabel: tab.activeView === 'pretty' ? derivedViewLabel(tab) : '原文视图'
    });
    tab.lastQuery = q;
    viewer.setPlainHighlight('');
    if (state.sidePanel === 'open' && state.sideTab === 'search') updateSearchPanel();
    else showSide('search');

    try {
      const res = await window.xy.search({ searchId, docId: view.docId, query: q, options: opts });
      if (s.searchId !== searchId) return; // 已被新搜索 / 取消 / 视图切换取代
      s.searchId = null;
      if (!state.docs.includes(tab)) return;
      if (res && res.cancelled) {
        s.status = 'cancelled';
        if (isShowing(tab, viewKey) && state.sidePanel === 'open' && state.sideTab === 'search') updateSearchPanel();
        return;
      }
      if (!res || res.error) {
        s.status = 'error';
        s.error = (res && res.error) || '搜索失败';
        if (isShowing(tab, viewKey) && state.sidePanel === 'open' && state.sideTab === 'search') updateSearchPanel();
        updateSearchBadge();
        return;
      }
      s.status = 'done';
      s.hits = Array.isArray(res.hits) ? res.hits : [];
      s.total = res.total || 0;
      s.truncated = !!res.truncated;
      s.elapsedMs = res.elapsedMs;
      s.note = res.note || null;
      s.activeHit = -1;
      if (isShowing(tab, viewKey)) {
        applyPlainHighlight(tab);
        if (state.sidePanel === 'open' && state.sideTab === 'search') updateSearchPanel();
        else updateSearchBadge();
        if (s.hits.length) {
          const curViewInfo = curView(tab);
          const top = viewer.docId === curViewInfo.docId ? viewer.topLine : (curViewInfo.ui.topLine || 0);
          let idx = s.hits.findIndex((h) => h.line >= top);
          if (idx < 0) idx = 0;
          selectHitInternal(tab, viewKey, idx, true);
        } else if (viewer.docId === curViewInfoDocId(tab)) {
          viewer.clearFocus();
        }
        renderStatus();
      }
    } catch (err) {
      if (s.searchId !== searchId) return;
      s.searchId = null;
      s.status = 'error';
      s.error = cleanErr(err);
      if (isShowing(tab, viewKey) && state.sidePanel === 'open' && state.sideTab === 'search') updateSearchPanel();
    }
  }

  function curViewInfoDocId(tab) {
    const v = curView(tab);
    return v ? v.docId : null;
  }

  function stepHit(dir) {
    const tab = activeTab();
    if (!tab) return;
    const s = curSearch(tab);
    if (!s) return;
    if (s.status === 'searching') return;
    const q = el.searchInput.value;
    const opts = Object.assign({}, state.options);
    if (s.status === 'done' && s.signature === signature(q, opts) && s.hits.length) {
      let idx;
      if (s.activeHit < 0 || s.activeHit >= s.hits.length) idx = dir > 0 ? 0 : s.hits.length - 1;
      else idx = (s.activeHit + dir + s.hits.length) % s.hits.length;
      if (!(state.sidePanel === 'open' && state.sideTab === 'search')) showSide('search');
      selectHitInternal(tab, tab.activeView, idx, false);
    } else if (q) {
      runSearch();
    }
  }

  function onSearchEnter(e) {
    if (e.key !== 'Enter') return;
    e.preventDefault();
    const tab = activeTab();
    if (!tab) return;
    const q = el.searchInput.value;
    if (!q) return;
    const opts = Object.assign({}, state.options);
    const s = curSearch(tab);
    const same = s && s.signature === signature(q, opts);
    if (e.shiftKey) {
      if (s && s.status === 'done' && same && s.hits.length) stepHit(-1);
      else if (!(s && s.status === 'searching' && same)) runSearch();
    } else {
      if (s && s.status === 'done' && same && s.hits.length) stepHit(1);
      else if (!(s && s.status === 'searching' && same)) runSearch();
    }
  }

  function clearSearchAll(refocus) {
    const tab = activeTab();
    if (!tab) return;
    const s = curSearch(tab);
    if (s) {
      if (s.status === 'searching') cancelSearchObject(s);
      Object.assign(s, makeSearch(s.viewLabel));
    }
    viewer.setPlainHighlight('');
    if (state.sidePanel === 'open' && state.sideTab === 'search') updateSearchPanel();
    else updateSearchBadge();
    if (refocus) el.searchInput.focus();
  }

  function toggleSearchOption(which) {
    state.options[which] = !state.options[which];
    try { localStorage.setItem('xy.searchOptions', JSON.stringify(state.options)); } catch (_) { /* ignore */ }
    syncToolbar();
    const tab = activeTab();
    if (!tab) return;
    const s = curSearch(tab);
    // 若当前搜索结果与输入框仍是同一查询，自动按新选项重搜
    if (s && s.status === 'done' && s.query && el.searchInput.value === s.query) {
      runSearch();
    }
  }

  // ------------------------------------------------------------------ 派生视图（JSON 格式化 / 自动分行）
  function maybeAutoPrepare(tab) {
    if (!tab || tab.views.pretty) return;
    const isJson = canJson(tab);
    const st = isJson ? tab.json : (tab.break || (tab.break = makeBreakState()));
    if (st.autoTriggered) return;
    st.autoTriggered = true;
    if (isJson) {
      // 只要自动识别为 JSON / JSONL，就自动格式化
      if (tab.info.size <= (state.limits.autoJsonBytes || 192 * 1024 * 1024)) {
        prepareJson(tab, { auto: true, switchOnReady: true });
      }
    } else if (tab.info.autoBreakMode && tab.info.size <= (state.limits.autoBreakBytes || 48 * 1024 * 1024)) {
      // XML/HTML 排版；未知格式、超长行自动分行
      prepareBreak(tab, { auto: true, switchOnReady: true });
    }
  }

  function switchView(tab, target) {
    if (!tab || target === tab.activeView) return;
    if (target === 'pretty' && !tab.views.pretty) return;
    const oldKey = tab.activeView;
    cancelSearchObject(tab.searches[oldKey]);
    tab.activeView = target;
    if (!tab.searches[target]) tab.searches[target] = makeSearch(target === 'pretty' ? derivedViewLabel(tab) : '原文视图');
    const ns = tab.searches[target];
    syncSearchInputValue(ns.query || '');
    if (activeTab() === tab) {
      renderTabs();
      applyPlainHighlight(tab);
      syncViewerToActiveView(true);
      syncToolbar();
      if (state.sidePanel === 'open') {
        if (state.sideTab === 'json') jsonPanel.render();
        else updateSearchPanel();
      } else {
        updateSearchBadge();
      }
      renderStatus();
    } else {
      renderTabs();
    }
  }

  function prepareJson(tab, opts = {}) {
    if (!tab || !state.docs.includes(tab)) return Promise.resolve();
    if (tab.views.pretty) {
      if (opts.switchOnReady) switchView(tab, 'pretty');
      return Promise.resolve();
    }
    if (tab.json.status === 'loading') {
      if (opts.switchOnReady) tab.json.switchOnReady = true;
      return tab.json.promise || Promise.resolve();
    }
    if (!canJson(tab)) {
      if (opts.notify !== false) toast('当前文件不是 JSON 文档', 'info', 2400);
      return Promise.resolve();
    }
    const max = state.limits.maxJsonBytes || 192 * 1024 * 1024;
    if (tab.info.size > max) {
      tab.json = {
        status: 'too_large',
        error: 'JSON 视图面向 ' + Math.round(max / 1048576) + ' MB 以内的文件；当前文件为 ' + formatBytes(tab.info.size) + '，请使用原文视图与全文检索。',
        invalid: false, retryable: false, stage: null, tree: null, prettyInfo: null, prettyBytes: 0,
        auto: false, switchOnReady: false, promise: null, autoTriggered: true
      };
      tab.tree = null;
      if (activeTab() === tab) {
        showSide('json');
        if (opts.auto !== true) toast(tab.json.error, 'error', 6500);
        syncToolbar();
      }
      return Promise.resolve();
    }

    const j = tab.json;
    j.status = 'loading';
    j.error = null;
    j.invalid = false;
    j.retryable = true;
    j.stage = 'read';
    j.auto = !!opts.auto;
    j.switchOnReady = opts.switchOnReady !== false;
    j.autoTriggered = true;
    tab.tree = null;
    if (activeTab() === tab) {
      if (state.sidePanel === 'none') showSide('json');
      else if (state.sideTab === 'json') jsonPanel.render();
      syncToolbar();
    }

    const p = (async () => {
      let res;
      try {
        res = await window.xy.jsonPrepare(tab.docId);
      } catch (err) {
        res = { ok: false, error: cleanErr(err) };
      }
      if (!state.docs.includes(tab)) return;
      if (res && res.ok) {
        const prettyInfo = res.pretty;
        const pv = makeView(prettyInfo.id, prettyInfo, true, '格式化视图');
        pv.kind = 'json';
        tab.views.pretty = pv;
        tab.searches.pretty = makeSearch('格式化视图');
        j.status = 'ready';
        j.tree = res.tree;
        j.prettyInfo = prettyInfo;
        j.prettyBytes = res.prettyBytes || prettyInfo.size;
        j.error = null;
        j.stage = null;
        j.promise = null;
        if (activeTab() === tab) {
          const rawS = tab.searches.raw;
          const busyRaw = rawS.status === 'searching' || (rawS.status === 'done' && rawS.query && rawS.activeHit >= 0);
          const doSwitch = j.switchOnReady && (j.auto ? !busyRaw : true);
          if (doSwitch) {
            switchView(tab, 'pretty');
            if (j.auto) showSide('json');
            else if (state.sidePanel === 'none') showSide('json');
            else if (state.sideTab === 'json') jsonPanel.render();
          } else {
            if (state.sidePanel === 'open' && state.sideTab === 'json') jsonPanel.render();
            toast('JSON 视图已就绪，可点击工具栏的「格式化」或「{ }」查看。', 'success', 3600);
          }
          syncToolbar();
        }
      } else {
        j.status = res && res.code === 'JSON_TOO_LARGE' ? 'too_large' : 'error';
        j.error = (res && res.error) || '生成 JSON 视图失败';
        j.invalid = !!(res && res.valid === false);
        j.retryable = j.status !== 'too_large';
        j.promise = null;
        if (activeTab() === tab) {
          if (state.sidePanel === 'open' && state.sideTab === 'json') jsonPanel.render();
          if (j.invalid) toast('JSON 解析失败，已按普通文本打开：' + j.error, 'error', 7000);
          else toast('生成 JSON 视图失败：' + j.error, 'error', 6500);
          syncToolbar();
        }
      }
    })();
    j.promise = p;
    return p;
  }

  function prepareBreak(tab, opts = {}) {
    if (!tab || !state.docs.includes(tab)) return Promise.resolve();
    if (tab.views.pretty) {
      if (opts.switchOnReady) switchView(tab, 'pretty');
      return Promise.resolve();
    }
    if (canJson(tab)) return Promise.resolve();
    const a = tab.break || (tab.break = makeBreakState());
    if (a.status === 'loading') {
      if (opts.switchOnReady) a.switchOnReady = true;
      return a.promise || Promise.resolve();
    }
    const max = state.limits.maxBreakBytes || 128 * 1024 * 1024;
    if (tab.info.size > max) {
      a.status = 'error';
      a.error = '自动分行视图面向 ' + Math.round(max / 1048576) + ' MB 以内的文件；当前文件为 ' + formatBytes(tab.info.size) + '，请使用原文视图与全文检索。';
      a.promise = null;
      if (activeTab() === tab) {
        if (opts.notify !== false) toast(a.error, 'error', 6000);
        syncToolbar();
      }
      return Promise.resolve();
    }
    a.status = 'loading';
    a.error = null;
    a.auto = !!opts.auto;
    a.switchOnReady = opts.switchOnReady !== false;
    a.autoTriggered = true;
    if (activeTab() === tab) syncToolbar();

    const p = (async () => {
      let res;
      try {
        res = await window.xy.breakPrepare(tab.docId);
      } catch (err) {
        res = { ok: false, error: cleanErr(err) };
      }
      if (!state.docs.includes(tab)) return;
      if (res && res.ok) {
        const di = res.pretty;
        const v = makeView(di.id, di, false, '自动分行视图');
        v.kind = 'break';
        tab.views.pretty = v;
        tab.searches.pretty = makeSearch('自动分行视图');
        a.status = 'ready';
        a.info = res.info || null;
        a.promise = null;
        if (activeTab() === tab) {
          const rawS = tab.searches.raw;
          const busyRaw = rawS.status === 'searching' || (rawS.status === 'done' && rawS.query && rawS.activeHit >= 0);
          const doSwitch = a.switchOnReady && (a.auto ? !busyRaw : true);
          if (doSwitch) switchView(tab, 'pretty');
          else toast('自动分行视图已就绪，可点击工具栏的「自动分行」查看。', 'success', 3200);
          syncToolbar();
        }
      } else {
        a.status = 'error';
        a.error = (res && res.error) || '自动分行失败';
        a.promise = null;
        if (activeTab() === tab) {
          toast('自动分行不可用：' + a.error, 'error', 6000);
          syncToolbar();
        }
      }
    })();
    a.promise = p;
    return p;
  }

  function onPrettyClick() {
    const tab = activeTab();
    if (!tab) return;
    if (tab.views.pretty) {
      if (tab.activeView !== 'pretty') switchView(tab, 'pretty');
      return;
    }
    if (tab.json.status === 'loading') {
      tab.json.switchOnReady = true;
      if (state.sidePanel === 'none') showSide('json');
      return;
    }
    if (tab.break && tab.break.status === 'loading') {
      tab.break.switchOnReady = true;
      return;
    }
    if (!canJson(tab)) {
      prepareBreak(tab, { switchOnReady: true, auto: false });
      return;
    }
    prepareJson(tab, { switchOnReady: true, auto: false });
  }

  function onJsonTreeClick() {
    const tab = activeTab();
    if (!tab) return;
    if (state.sidePanel === 'open' && state.sideTab === 'json') {
      hideSide();
      return;
    }
    showSide('json');
    if (canJson(tab) && !tab.views.pretty && tab.json.status === 'idle') {
      prepareJson(tab, { auto: false, switchOnReady: false });
    }
  }

  async function savePretty() {
    const tab = activeTab();
    if (!tab || !tab.views.pretty) return;
    let res;
    try {
      res = await window.xy.savePretty(tab.docId);
    } catch (err) {
      toast('导出失败：' + cleanErr(err), 'error');
      return;
    }
    if (res && res.ok) toast('已导出到：' + res.path, 'success', 5000);
    else if (res && !res.cancelled) toast('导出失败：' + (res.error || '未知错误'), 'error', 6000);
  }

  // ------------------------------------------------------------------ 编码切换
  async function changeEncoding(encoding) {
    const tab = activeTab();
    if (!tab) return;
    if (tab.activeView === 'pretty') { syncToolbar(); return; }
    const cur = tab.info.forcedEncoding || 'auto';
    if (cur === encoding) { syncToolbar(); return; }
    const label = encoding === 'auto' ? '自动检测' : (ENC_BY_ID[encoding] ? ENC_BY_ID[encoding].full : encoding);
    const opId = 'op' + (++state.opCounter);
    setLoading({ opId, title: '正在切换解码方式…', sub: tab.info.name + ' · ' + label, progress: 0 });
    let res;
    try {
      res = await window.xy.setEncoding(tab.docId, encoding, opId);
    } catch (err) {
      res = { ok: false, error: cleanErr(err) };
    }
    setLoading(null);
    if (!state.docs.includes(tab)) return;
    if (!res || !res.ok) {
      toast('切换编码失败：' + ((res && res.error) || '未知错误'), 'error', 6500);
      syncToolbar();
      return;
    }
    cancelSearchObject(tab.searches.raw);
    cancelSearchObject(tab.searches.pretty);
    tab.info = res.doc;
    tab.views.raw = makeView(res.doc.id, res.doc, false, '原文视图');
    tab.views.pretty = null;
    tab.activeView = 'raw';
    tab.searches.raw = makeSearch('原文视图');
    tab.searches.pretty = null;
    tab.json = makeJsonState();
    tab.break = makeBreakState();
    tab.tree = null;
    viewer.setPlainHighlight('');
    syncSearchInputValue('');
    if (activeTab() === tab) {
      renderTabs();
      applyPlainHighlight(tab);
      syncViewerToActiveView(true);
      syncToolbar();
      if (state.sidePanel === 'open') {
        if (state.sideTab === 'json') jsonPanel.render();
        else updateSearchPanel();
      } else updateSearchBadge();
      renderStatus();
      toast('已按 ' + (ENC_BY_ID[res.doc.encoding] ? ENC_BY_ID[res.doc.encoding].full : res.doc.encoding) + (res.doc.forcedEncoding ? '（手动指定）' : '（自动检测）') + ' 重新解码', 'success', 3000);
      maybeAutoPrepare(tab);
    }
  }

  // ------------------------------------------------------------------ 字号 / 跳转 / 帮助
  function setFontSize(px) {
    const size = clamp(Math.round(px), 11, 22);
    state.fontSize = size;
    try { localStorage.setItem('xy.fontSize', String(size)); } catch (_) { /* ignore */ }
    el.fontLabel.textContent = String(size);
    viewer.setFontSize(size);
  }

  function jumpToLineFromInput() {
    const tab = activeTab();
    if (!tab) return;
    const raw = el.jumpInput.value.replace(/[,\s，]/g, '');
    if (!raw) return;
    const n = Number(raw);
    const view = curView(tab);
    if (!Number.isFinite(n) || n < 1 || n > view.info.lineCount) {
      toast('行号超出范围：请输入 1 ~ ' + fmt(view.info.lineCount), 'error', 2800);
      el.jumpInput.select();
      return;
    }
    if (viewer.docId !== view.docId) return;
    const line = Math.floor(n) - 1;
    view.ui.activeLine = line;
    view.ui.focus = null;
    viewer.jumpToLine(line, { align: 'center', resetH: true });
    el.jumpInput.value = '';
    renderStatus();
  }

  function openHelp() { el.helpOverlay.classList.remove('hidden'); }
  function closeHelp() { el.helpOverlay.classList.add('hidden'); }

  function setMaxIcon(maximized) {
    el.winMax.innerHTML = icon(maximized ? 'restore' : 'square', 13);
    el.winMax.title = maximized ? '还原' : '最大化';
  }

  // ------------------------------------------------------------------ 事件绑定
  function bindEvents() {
    // 标题栏
    el.winMin.addEventListener('click', () => window.xy.winMinimize());
    el.winMax.addEventListener('click', () => window.xy.winToggleMaximize());
    el.winClose.addEventListener('click', () => window.xy.winClose());
    el.btnOpenTop.addEventListener('click', chooseFiles);
    el.brandHome.addEventListener('click', goHome);
    el.tabstrip.addEventListener('click', onTabStripClick);
    el.tabstrip.addEventListener('mousedown', onTabStripMouseDown);
    el.tabstrip.addEventListener('wheel', (e) => {
      if (Math.abs(e.deltaY) > Math.abs(e.deltaX)) {
        el.tabstrip.scrollLeft += e.deltaY;
        e.preventDefault();
      }
    }, { passive: false });

    // 工具栏
    el.btnOpen.addEventListener('click', chooseFiles);
    el.btnViewRaw.addEventListener('click', () => { const tab = activeTab(); if (tab) switchView(tab, 'raw'); });
    el.btnViewPretty.addEventListener('click', onPrettyClick);
    el.btnExport.addEventListener('click', savePretty);
    el.encSelect.addEventListener('change', () => changeEncoding(el.encSelect.value));
    el.jumpInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); jumpToLineFromInput(); }
      else if (e.key === 'Escape') { e.preventDefault(); el.jumpInput.blur(); }
    });
    el.jumpInput.addEventListener('focus', () => el.jumpInput.select());

    // 搜索
    el.searchInput.addEventListener('keydown', onSearchEnter);
    el.searchInput.addEventListener('input', () => {
      el.searchClear.classList.toggle('hidden', !el.searchInput.value);
      if (!el.searchInput.value) {
        const tab = activeTab();
        const s = tab ? curSearch(tab) : null;
        if (s && s.status !== 'idle') clearSearchAll(false);
      }
    });
    el.searchClear.addEventListener('click', () => {
      el.searchInput.value = '';
      clearSearchAll(true);
    });
    el.btnSearch.addEventListener('click', () => { if (activeTab()) runSearch(); });
    el.btnResults.addEventListener('click', () => {
      if (!activeTab()) return;
      if (state.sidePanel === 'open' && state.sideTab === 'search') hideSide();
      else showSide('search');
    });
    el.btnJsonTree.addEventListener('click', onJsonTreeClick);
    el.optCase.addEventListener('click', () => toggleSearchOption('caseSensitive'));
    el.optWord.addEventListener('click', () => toggleSearchOption('wholeWord'));
    el.optRegex.addEventListener('click', () => toggleSearchOption('regex'));

    // 欢迎页
    el.btnWelcomeOpen.addEventListener('click', chooseFiles);
    el.btnWelcomeHelp.addEventListener('click', openHelp);
    el.welcomeDrop.addEventListener('click', chooseFiles);
    el.recentGrid.addEventListener('click', onRecentClick);
    el.recentGrid.addEventListener('keydown', (e) => {
      if (e.key !== 'Enter' && e.key !== ' ') return;
      if (e.target.closest('[data-remove]')) return;
      const card = e.target.closest('.recent-card');
      if (card) { e.preventDefault(); openPaths([card.dataset.path]); }
    });
    el.btnClearRecent.addEventListener('click', async () => {
      try {
        await window.xy.clearRecent();
        state.recent = [];
        renderRecentList();
        toast('已清除最近打开记录', 'info', 2200);
      } catch (_) { /* ignore */ }
    });

    // 侧栏
    el.tabSearchBtn.addEventListener('click', () => showSide('search'));
    el.tabJsonBtn.addEventListener('click', () => showSide('json'));
    el.btnPanelClose.addEventListener('click', hideSide);

    // 状态栏
    el.btnReveal.addEventListener('click', () => {
      const tab = activeTab();
      if (tab) window.xy.reveal(tab.docId).catch(() => {});
    });
    el.btnFontDown.addEventListener('click', () => setFontSize(state.fontSize - 1));
    el.btnFontUp.addEventListener('click', () => setFontSize(state.fontSize + 1));
    el.btnHelp.addEventListener('click', openHelp);
    el.btnHelpClose.addEventListener('click', closeHelp);
    el.helpOverlay.addEventListener('mousedown', (e) => { if (e.target === el.helpOverlay) closeHelp(); });

    // 拖拽打开
    const hasFiles = (e) => {
      const dt = e.dataTransfer;
      if (!dt) return false;
      if (dt.types) {
        for (let i = 0; i < dt.types.length; i++) if (dt.types[i] === 'Files') return true;
      }
      return false;
    };
    window.addEventListener('dragenter', (e) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      dragDepth++;
      el.dropOverlay.classList.remove('hidden');
    });
    window.addEventListener('dragover', (e) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy';
    });
    window.addEventListener('dragleave', (e) => {
      if (!hasFiles(e)) return;
      dragDepth = Math.max(0, dragDepth - 1);
      if (dragDepth === 0) el.dropOverlay.classList.add('hidden');
    });
    window.addEventListener('drop', (e) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      e.stopPropagation();
      dragDepth = 0;
      el.dropOverlay.classList.add('hidden');
      const files = Array.from(e.dataTransfer.files || []);
      const paths = [];
      for (const f of files) {
        const p = window.xy.getPathForFile(f);
        if (p) paths.push(p);
      }
      if (paths.length) openPaths(paths);
    });

    // 全局键盘
    window.addEventListener('keydown', onGlobalKeyDown);

    // 退出前立刻落盘会话（页签历史）
    window.addEventListener('beforeunload', () => {
      if (state.sessionTimer) { clearTimeout(state.sessionTimer); state.sessionTimer = null; }
      saveSessionNow();
    });

    // 主进程事件
    window.xy.onOpenProgress(({ opId, progress }) => {
      if (state.loading && state.loading.opId === opId) {
        state.loading.progress = progress;
        setLoadingProgress(progress);
      }
    });
    window.xy.onSearchProgress((msg) => {
      if (!msg) return;
      for (const tab of state.docs) {
        for (const key of ['raw', 'pretty']) {
          const s = tab.searches[key];
          if (s && s.searchId === msg.searchId && s.status === 'searching') {
            s.progress = { scanned: msg.scanned || 0, total: msg.total || 1, hitsSoFar: msg.hits || 0 };
            if (activeTab() === tab && tab.activeView === key && state.sidePanel === 'open' && state.sideTab === 'search') {
              searchPanel.updateProgress(s);
              updateSearchBadge();
            }
            return;
          }
        }
      }
    });
    window.xy.onJsonStage(({ docId, stage }) => {
      const tab = state.docs.find((t) => t.docId === docId);
      if (!tab || !tab.json || tab.json.status !== 'loading') return;
      tab.json.stage = stage;
      if (activeTab() === tab && state.sidePanel === 'open' && state.sideTab === 'json') {
        jsonPanel.render();
      }
    });
    window.xy.onWinState(({ maximized }) => setMaxIcon(!!maximized));
    window.xy.onOpenFile(({ path: p }) => {
      if (!p) return;
      if (state.restoring) { state.pendingOpen.push(p); return; }
      openPaths([p]);
    });
  }

  function onGlobalKeyDown(e) {
    const key = e.key;
    const ctrl = e.ctrlKey || e.metaKey;
    const target = e.target;
    const tag = target && target.tagName ? target.tagName.toUpperCase() : '';
    const isEditable = tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || (target && target.isContentEditable);

    if (key === 'F1') { e.preventDefault(); openHelp(); return; }
    if (key === 'Escape') {
      if (!el.helpOverlay.classList.contains('hidden')) { e.preventDefault(); closeHelp(); return; }
      if (!el.dropOverlay.classList.contains('hidden')) { e.preventDefault(); dragDepth = 0; el.dropOverlay.classList.add('hidden'); return; }
      if (isEditable) { target.blur(); return; }
      return;
    }
    if (ctrl && (key === 'o' || key === 'O')) { e.preventDefault(); chooseFiles(); return; }
    if (ctrl && (key === 'f' || key === 'F')) {
      e.preventDefault();
      if (activeTab()) { el.searchInput.focus(); el.searchInput.select(); }
      return;
    }
    if (ctrl && (key === 'g' || key === 'G')) {
      e.preventDefault();
      if (activeTab()) { el.jumpInput.focus(); el.jumpInput.select(); }
      return;
    }
    if (ctrl && (key === 'w' || key === 'W')) { e.preventDefault(); closeActiveTab(); return; }
    if (ctrl && key === 'Tab') { e.preventDefault(); cycleTab(e.shiftKey ? -1 : 1); return; }
    if (ctrl && (key === '=' || key === '+' || key === 'Add' || e.code === 'Equal' || e.code === 'NumpadAdd')) {
      e.preventDefault(); setFontSize(state.fontSize + 1); return;
    }
    if (ctrl && (key === '-' || key === '_' || key === 'Subtract' || e.code === 'Minus' || e.code === 'NumpadSubtract')) {
      e.preventDefault(); setFontSize(state.fontSize - 1); return;
    }
    if (ctrl && (key === '0' || e.code === 'Digit0' || e.code === 'Numpad0')) {
      e.preventDefault(); setFontSize(13); return;
    }
    if (key === 'F3') { e.preventDefault(); stepHit(e.shiftKey ? -1 : 1); return; }
    if (ctrl || e.altKey || e.metaKey) return;
    if (isEditable) return;
    if (!activeTab()) return;
    if (key === ' ' && (tag === 'BUTTON' || tag === 'A')) return;
    if (viewer.handleKey(e)) e.preventDefault();
  }

  // ------------------------------------------------------------------ 初始化
  function loadPrefs() {
    let fs = 13;
    try {
      const raw = localStorage.getItem('xy.fontSize');
      const v = raw == null ? 13 : Number(raw);
      if (Number.isFinite(v)) fs = clamp(Math.round(v), 11, 22);
      const o = JSON.parse(localStorage.getItem('xy.searchOptions') || '{}');
      state.options = { caseSensitive: !!o.caseSensitive, wholeWord: !!o.wholeWord, regex: !!o.regex };
    } catch (_) { /* ignore */ }
    state.fontSize = fs;
  }

  /** 启动时恢复上次的页签与当前文件：页签先以占位形式立即出现，只打开上次正在看的文件，其余点击时再加载 */
  async function restoreSession() {
    mark('xy:restore-start');
    let sess = null;
    try {
      sess = await window.xy.getSession();
    } catch (_) { /* ignore */ }
    const savedPaths = sess && Array.isArray(sess.tabs) ? sess.tabs.filter((p) => typeof p === 'string' && p) : [];
    const missing = sess && Number.isFinite(sess.missing) ? sess.missing : 0;
    if (savedPaths.length) {
      state.docs = savedPaths.map(makeLazyTab);
      state.activeId = null;
      renderTabs();
    }
    if (missing > 0) toast(missing + ' 个上次打开的文件已不存在或无法读取，已跳过', 'info', 4200);
    mark('xy:session');
    state.restoring = false;
    const pending = state.pendingOpen.splice(0);

    let target = null;
    if (savedPaths.length && !(sess && sess.home)) {
      const ai = sess && Number.isInteger(sess.activeIndex) && sess.activeIndex >= 0 ? sess.activeIndex : 0;
      target = state.docs[Math.min(Math.max(ai, 0), state.docs.length - 1)] || null;
    }
    if (target) {
      await activateLazy(target);
    } else {
      if (savedPaths.length) {
        state.home = true;
        state.sidePanel = 'none';
        el.sidePanel.classList.add('hidden');
      }
      renderTabs();
      syncViewerToActiveView(false);
      syncToolbar();
      updateSearchBadge();
      renderStatus();
      refreshRecent();
    }

    markBootReady();
    if (pending.length) openPaths(pending);
    saveSessionSoon();
  }

  function mark(name) { try { if (window.performance && performance.mark) performance.mark(name); } catch (_) { /* ignore */ } }

  function markBootReady() {
    document.documentElement.dataset.bootReady = '1';
    const startedAt = state.startedAt || (window.xy && window.xy.startedAt) || 0;
    if (startedAt) {
      try { document.documentElement.dataset.bootMs = String(Date.now() - startedAt); } catch (_) { /* ignore */ }
    }
  }

  async function init() {
    mark('xy:init');
    state.restoring = true;
    collectEls();
    XY.hydrateIcons(document);
    loadPrefs();

    // 编码下拉框
    el.encSelect.innerHTML = '<option value="auto">自动检测</option>' + ENCODINGS.map((e) => '<option value="' + e.id + '">' + e.full + '</option>').join('');

    viewer = new XY.TextViewer({
      onLineClick: (line) => {
        const tab = activeTab();
        if (!tab) return;
        const v = curView(tab);
        v.ui.activeLine = line;
        renderStatus();
      },
      onTopLineChange: (top) => {
        const tab = activeTab();
        if (!tab) return;
        const v = curView(tab);
        if (v) v.ui.topLine = top;
        renderStatus();
      },
      onScroll: () => {
        const tab = activeTab();
        if (!tab) return;
        const v = curView(tab);
        if (v) v.ui.scrollLeft = viewer.textArea.scrollLeft;
      },
      onError: (msg) => toast('读取失败：' + msg, 'error', 5000)
    });
    el.fontLabel.textContent = String(state.fontSize);
    viewer.setFontSize(state.fontSize);

    searchPanel = new XY.SearchPanel(el.searchPanel, {
      onSelectHit: (idx) => {
        const tab = activeTab();
        if (tab) selectHitInternal(tab, tab.activeView, idx, false);
      },
      onCancel: () => {
        const tab = activeTab();
        const s = tab ? curSearch(tab) : null;
        if (s) cancelSearchObject(s);
        if (state.sidePanel === 'open' && state.sideTab === 'search') updateSearchPanel();
      }
    });

    jsonPanel = new XY.JsonTreePanel(el.jsonPanel, {
      getTab: () => activeTab(),
      canJson: (tab) => canJson(tab),
      prepare: (tab) => { if (activeTab() === tab) prepareJson(tab, { auto: false, switchOnReady: false }); },
      requestChildren: (tab, nodeId, offset, limit) => window.xy.jsonChildren(tab.docId, nodeId, offset, limit),
      notify: (msg, type) => toast(msg, type || 'info'),
      copyText: (text, label) => copyToClipboard(text, '已复制 ' + label),
      copyValue: async (tab, node) => {
        const res = await window.xy.jsonValue(tab.docId, node.id);
        if (res && res.ok) copyToClipboard(res.text, res.truncated ? '已复制值（内容过长，已截断到 20 万字符）' : '已复制值');
        else toast('复制失败：' + ((res && res.error) || '未知错误'), 'error');
      }
    });

    bindEvents();
    renderTabs();
    syncToolbar();
    updateSearchBadge();
    renderStatus();
    setMaxIcon(false);

    mark('xy:dom-ready');
    // 最近文件与限制信息不阻塞启动：与恢复页签并行获取
    window.xy.info().then((info) => {
      if (!info) return;
      if (info.startedAt) state.startedAt = info.startedAt;
      if (info.limits) state.limits = info.limits;
      state.recent = info.recent || [];
      renderRecentList();
      mark('xy:info');
    }).catch(() => { /* ignore */ });
    window.xy.isMaximized().then(setMaxIcon).catch(() => {});
    try {
      await restoreSession();
    } catch (_) {
      state.restoring = false;
      renderTabs();
      syncViewerToActiveView(false);
      syncToolbar();
      renderStatus();
      markBootReady();
    }
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
