'use strict';

(function () {
  const XY = (window.XY = window.XY || {});
  const icon = (n, s) => XY.icon(n, s || 16);
  const fmt = (n) => Number(n || 0).toLocaleString('en-US');
  const PAGE = 200;

  // =========================================================================
  // 通用虚拟列表（固定行高）
  // =========================================================================
  class VList {
    constructor(scrollEl, innerEl, opts = {}) {
      this.scrollEl = scrollEl;
      this.innerEl = innerEl;
      this.rowH = opts.rowHeight || 32;
      this.overscan = opts.overscan != null ? opts.overscan : 6;
      this.onScroll = opts.onScroll || null;
      this.count = 0;
      this.renderFn = null;
      this._raf = false;
      this.scrollEl.addEventListener('scroll', () => {
        if (this.onScroll) this.onScroll(this.scrollEl.scrollTop);
        this._schedule();
      }, { passive: true });
      this._ro = new ResizeObserver(() => this.refresh());
      this._ro.observe(scrollEl);
    }

    clear() {
      this.count = 0;
      this.renderFn = null;
      this.innerEl.style.height = '0px';
      this.innerEl.innerHTML = '';
    }

    set(count, renderFn) {
      this.count = count;
      this.renderFn = renderFn;
      this.innerEl.style.height = (count * this.rowH) + 'px';
      this.refresh();
    }

    _schedule() {
      if (this._raf) return;
      this._raf = true;
      requestAnimationFrame(() => {
        this._raf = false;
        this.refresh();
      });
    }

    refresh() {
      if (!this.renderFn) { this.innerEl.innerHTML = ''; return; }
      const st = this.scrollEl.scrollTop;
      const h = this.scrollEl.clientHeight || 400;
      const first = Math.max(0, Math.floor(st / this.rowH) - this.overscan);
      const last = Math.min(this.count, Math.ceil((st + h) / this.rowH) + this.overscan);
      const frag = document.createDocumentFragment();
      for (let i = first; i < last; i++) {
        const el = this.renderFn(i);
        if (!el) continue;
        el.style.position = 'absolute';
        el.style.top = (i * this.rowH) + 'px';
        el.style.left = '0';
        el.style.right = '0';
        el.style.height = this.rowH + 'px';
        frag.appendChild(el);
      }
      this.innerEl.innerHTML = '';
      this.innerEl.appendChild(frag);
      this.range = [first, last];
    }

    scrollToIndex(idx, align) {
      const h = this.scrollEl.clientHeight || 400;
      const top = idx * this.rowH;
      const bottom = top + this.rowH;
      const st = this.scrollEl.scrollTop;
      if (align === 'center') {
        this.scrollEl.scrollTop = Math.max(0, top - h / 2 + this.rowH / 2);
      } else if (top < st) {
        this.scrollEl.scrollTop = top;
      } else if (bottom > st + h) {
        this.scrollEl.scrollTop = bottom - h;
      } else {
        return;
      }
    }
  }

  // =========================================================================
  // 搜索结果面板
  // =========================================================================
  class SearchPanel {
    constructor(rootEl, handlers = {}) {
      this.root = rootEl;
      this.handlers = handlers;
      this.search = null;
      rootEl.innerHTML =
        '<div class="panel-head">' +
          '<div class="ph-main">' +
            '<div class="ph-title" data-el="title">搜索结果</div>' +
            '<div class="ph-sub" data-el="sub"></div>' +
          '</div>' +
          '<button class="icon-btn ph-action hidden" data-el="cancel" title="停止搜索">' + icon('x', 14) + '</button>' +
        '</div>' +
        '<div class="ph-progress hidden" data-el="progressWrap"><div class="ph-progress-bar" data-el="progressBar"></div></div>' +
        '<div class="ph-notice hidden" data-el="notice"></div>' +
        '<div class="vlist hidden" data-el="list"><div class="vlist-items" data-el="items"></div></div>' +
        '<div class="panel-empty" data-el="empty"></div>';
      const q = (n) => rootEl.querySelector('[data-el="' + n + '"]');
      this.el = {
        title: q('title'), sub: q('sub'), cancel: q('cancel'), progressWrap: q('progressWrap'),
        progressBar: q('progressBar'), notice: q('notice'), list: q('list'), items: q('items'), empty: q('empty')
      };
      this.vlist = new VList(this.el.list, this.el.items, { rowHeight: 56, overscan: 8 });
      this.el.items.addEventListener('click', (e) => {
        const row = e.target.closest('.res-row');
        if (!row) return;
        const idx = Number(row.dataset.idx);
        if (Number.isFinite(idx) && this.handlers.onSelectHit) this.handlers.onSelectHit(idx);
      });
      this.el.cancel.addEventListener('click', () => {
        if (this.handlers.onCancel) this.handlers.onCancel();
      });
    }

    _emptyHtml(iconName, title, desc, cls) {
      return '<div class="empty-inner ' + (cls || '') + '">' +
        '<div class="empty-ic">' + icon(iconName, 26) + '</div>' +
        '<div class="empty-title">' + title + '</div>' +
        '<div class="empty-desc">' + desc + '</div>' +
        '</div>';
    }

    _showIdle() {
      const el = this.el;
      el.title.textContent = '搜索结果';
      el.sub.textContent = '';
      el.cancel.classList.add('hidden');
      el.progressWrap.classList.add('hidden');
      el.notice.classList.add('hidden');
      el.notice.textContent = '';
      el.list.classList.add('hidden');
      el.empty.classList.remove('hidden');
      el.empty.innerHTML = this._emptyHtml('search', '输入关键词开始搜索', '支持中文、英文大小写、整词与正则表达式。<br>搜索在独立线程中分块执行，不会卡住界面。');
    }

    setSearch(search) {
      this.search = search;
      const el = this.el;
      this.vlist.clear();
      if (!search) {
        this._showIdle();
        return;
      }
      el.cancel.classList.toggle('hidden', search.status !== 'searching');
      el.progressWrap.classList.toggle('hidden', search.status !== 'searching');
      el.notice.classList.add('hidden');
      el.notice.textContent = '';

      if (search.status === 'idle') {
        this._showIdle();
        return;
      }
      if (search.status === 'searching') {
        el.title.textContent = '正在搜索…';
        el.list.classList.add('hidden');
        el.empty.classList.remove('hidden');
        el.empty.innerHTML = this._emptyHtml('scan', '正在逐块扫描文件', '已扫描 <b>' + this._pct(search) + '%</b>，发现 <b>' + fmt(search.progress ? search.progress.hitsSoFar : 0) + '</b> 处匹配');
        this.updateProgress(search);
        return;
      }
      if (search.status === 'error') {
        el.title.textContent = '搜索失败';
        el.sub.textContent = search.viewLabel || '';
        el.list.classList.add('hidden');
        el.empty.classList.remove('hidden');
        el.empty.innerHTML = this._emptyHtml('alert', '无法完成搜索', XY.esc(search.error || '未知错误'), 'is-error');
        return;
      }
      if (search.status === 'cancelled') {
        el.title.textContent = '搜索已取消';
        el.sub.textContent = '';
        el.list.classList.add('hidden');
        el.empty.classList.remove('hidden');
        el.empty.innerHTML = this._emptyHtml('search', '搜索已取消', '按下 Enter 或点击「搜索」可重新开始。');
        return;
      }
      // done
      const qEsc = XY.esc(search.query || '');
      el.title.textContent = search.total > 0 ? '共 ' + fmt(search.total) + ' 处匹配' : '未找到匹配';
      const parts = [];
      if (search.elapsedMs != null) parts.push(search.elapsedMs + ' ms');
      if (search.viewLabel) parts.push(search.viewLabel);
      el.sub.textContent = parts.join(' · ');

      if (!search.total || !search.hits.length) {
        el.list.classList.add('hidden');
        el.empty.classList.remove('hidden');
        if (search.note) {
          el.empty.innerHTML = this._emptyHtml('info', '未找到匹配', XY.esc(search.note));
        } else {
          el.empty.innerHTML = this._emptyHtml('search', '未找到「' + qEsc + '」', '可以尝试：关闭区分大小写或整词匹配、<br>更换关键词，或检查当前文件编码是否正确。');
        }
        return;
      }

      el.empty.classList.add('hidden');
      el.list.classList.remove('hidden');
      this.el.list.scrollTop = 0;
      if (search.truncated) {
        el.notice.textContent = '命中 ' + fmt(search.total) + ' 处，列表仅保留前 ' + fmt(search.hits.length) + ' 条；可用 Enter / F3 逐条定位，或缩小关键词范围。';
        el.notice.classList.remove('hidden');
      } else if (search.note) {
        el.notice.textContent = search.note;
        el.notice.classList.remove('hidden');
      }
      const self = this;
      this.vlist.set(search.hits.length, (i) => self._makeRow(i));
    }

    _pct(search) {
      const p = search.progress;
      if (!p || !p.total) return 0;
      return Math.max(0, Math.min(100, Math.round((p.scanned / p.total) * 100)));
    }

    updateProgress(search) {
      if (!search || search.status !== 'searching' || this.search !== search) return;
      const pct = this._pct(search);
      const hits = search.progress ? search.progress.hitsSoFar : 0;
      this.el.progressWrap.classList.remove('hidden');
      this.el.progressBar.style.width = pct + '%';
      this.el.sub.textContent = '已扫描 ' + pct + '% · 发现 ' + fmt(hits) + ' 处';
      this.el.title.textContent = '正在搜索…';
      const desc = this.el.empty.querySelector('.empty-desc');
      if (desc) desc.innerHTML = '已扫描 <b>' + pct + '%</b>，发现 <b>' + fmt(hits) + '</b> 处匹配';
    }

    _makeRow(i) {
      const search = this.search;
      const hit = search && search.hits ? search.hits[i] : null;
      if (!hit) {
        const blank = document.createElement('div');
        blank.className = 'res-row';
        return blank;
      }
      const row = document.createElement('div');
      row.className = 'res-row' + (search.activeHit === i ? ' active' : '');
      row.dataset.idx = String(i);
      const meta = document.createElement('div');
      meta.className = 'res-meta';
      const line = document.createElement('span');
      line.className = 'res-line';
      line.textContent = '第 ' + fmt(hit.line + 1) + ' 行';
      meta.appendChild(line);
      if (hit.column != null) {
        const col = document.createElement('span');
        col.className = 'res-col';
        col.textContent = '第 ' + fmt(hit.column) + ' 列';
        meta.appendChild(col);
      }
      const idx = document.createElement('span');
      idx.className = 'res-idx';
      idx.textContent = '#' + (i + 1);
      meta.appendChild(idx);
      row.appendChild(meta);

      const pv = document.createElement('div');
      pv.className = 'res-preview';
      const text = hit.preview || '';
      const ms = Math.max(0, Math.min(text.length, hit.previewMatchStart || 0));
      const ml = Math.max(0, Math.min(text.length - ms, hit.previewMatchLength || 0));
      if (text) {
        if (ms > 0) pv.appendChild(document.createTextNode(text.slice(0, ms)));
        if (ml > 0) {
          const m = document.createElement('mark');
          m.textContent = text.slice(ms, ms + ml);
          pv.appendChild(m);
        }
        const restStart = ms + ml;
        if (restStart < text.length) pv.appendChild(document.createTextNode(text.slice(restStart)));
        if (!text.trim()) pv.textContent = '（空白行）';
      } else {
        pv.textContent = '（空白行）';
      }
      row.appendChild(pv);
      return row;
    }

    setActive(index, scroll = true) {
      if (!this.search) return;
      this.search.activeHit = index;
      this.el.items.querySelectorAll('.res-row').forEach((el) => {
        el.classList.toggle('active', Number(el.dataset.idx) === index);
      });
      if (scroll && index >= 0) this.vlist.scrollToIndex(index, 'nearest');
    }
  }

  // =========================================================================
  // JSON 结构树面板
  // =========================================================================
  class JsonTreePanel {
    constructor(rootEl, handlers = {}) {
      this.root = rootEl;
      this.handlers = handlers;
      this.tab = null;
      this.vlist = null;
      this.root.addEventListener('click', (e) => this._onClick(e));
      this.root.addEventListener('dblclick', (e) => {
        if (e.target.closest('.tree-toggle') || e.target.closest('.tree-more')) return;
        const row = e.target.closest('.tree-row[data-id]');
        if (!row) return;
        const tab = this.tab;
        if (tab) this._toggle(tab, Number(row.dataset.id));
      });
    }

    _empty(iconName, title, desc, actionsHtml) {
      return '<div class="panel-empty"><div class="empty-inner">' +
        '<div class="empty-ic">' + icon(iconName, 26) + '</div>' +
        '<div class="empty-title">' + title + '</div>' +
        '<div class="empty-desc">' + desc + '</div>' +
        (actionsHtml || '') +
        '</div></div>';
    }

    _findNode(tab, id) {
      const map = tab.tree && tab.tree.nodeMap;
      return map ? map.get(id) : null;
    }

    _makeNode(item, parent) {
      let path;
      if (parent.type === 'array') path = parent.path + '[' + item.key + ']';
      else if (/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(item.key)) path = parent.path + '.' + item.key;
      else path = parent.path + '[' + JSON.stringify(item.key) + ']';
      return {
        id: item.id, key: item.key, type: item.type, preview: item.preview,
        childCount: item.childCount, isPrimitive: !!item.isPrimitive,
        isIndex: parent.type === 'array',
        expanded: false, loaded: false, loading: false, loadingMore: false,
        children: [], total: item.childCount, path
      };
    }

    ensureRoot(tab) {
      if (tab.tree && tab.tree.root) return tab.tree.root;
      const info = tab.json.tree;
      const isPrimitive = info.rootType !== 'object' && info.rootType !== 'array';
      let preview = '';
      if (info.rootType === 'array') preview = '[ ' + fmt(info.rootCount) + ' 项 ]';
      else if (info.rootType === 'object') preview = '{ ' + fmt(info.rootCount) + ' 项 }';
      else preview = '（根值）';
      const root = {
        id: 0, key: '$', type: info.rootType, preview,
        childCount: info.rootCount, isPrimitive,
        expanded: false, loaded: false, loading: false, loadingMore: false,
        children: [], total: info.rootCount, path: '$'
      };
      tab.tree = { root, selectedId: 0, rows: [], nodeMap: new Map(), scrollTop: 0 };
      return root;
    }

    async _loadChildren(tab, node, offset) {
      try {
        const res = await this.handlers.requestChildren(tab, node.id, offset, PAGE);
        if (!res || !res.ok) {
          this.handlers.notify((res && res.error) || '加载 JSON 子节点失败', 'error');
          if (offset === 0) node.expanded = false;
          return;
        }
        node.total = res.total;
        node.loaded = true;
        const kids = res.items.map((it) => this._makeNode(it, node));
        if (offset === 0) node.children = kids;
        else node.children.push(...kids);
      } catch (err) {
        this.handlers.notify('加载 JSON 子节点失败：' + (err && err.message ? err.message : String(err)), 'error');
        if (offset === 0) node.expanded = false;
      } finally {
        node.loading = false;
        node.loadingMore = false;
      }
    }

    /** 刷新面板 */
    render() {
      const tab = this.handlers.getTab();
      this.tab = tab;
      this.vlist = null;
      const rootEl = this.root;
      if (!tab) {
        rootEl.innerHTML = this._empty('braces', 'JSON 结构树', '打开 JSON / JSONL 文件后，可在此按层级浏览键值结构，支持懒加载大数组、复制路径与值。');
        return;
      }
      const j = tab.json || { status: 'idle' };
      if (j.status === 'ready' && j.tree) {
        this._renderTree(tab);
        return;
      }
      if (j.status === 'loading') {
        const labels = { read: '正在读取并解码 JSON…', parse: '正在解析 JSON 结构…', format: '正在生成格式化视图…' };
        rootEl.innerHTML = this._empty('sparkle', labels[j.stage] || '正在生成 JSON 视图…',
          '解析、格式化与树构建都在独立线程中完成，<br>原文视图仍可继续浏览。', '<div class="empty-spinner"><span class="spinner"></span></div>');
        return;
      }
      if (j.status === 'error') {
        const actions = j.retryable === false ? '' : '<button class="panel-btn" data-act="prepare">重试</button>';
        rootEl.innerHTML = this._empty('alert',
          '无法生成 JSON 视图',
          XY.esc(j.error || '未知错误') + (j.invalid ? '<br><span class="muted">已保留原文视图，可继续阅读与全文搜索。</span>' : ''),
          actions);
        return;
      }
      if (j.status === 'too_large') {
        rootEl.innerHTML = this._empty('alert', '文件超出 JSON 视图上限', XY.esc(j.error || '请使用原文视图与全文搜索。'));
        return;
      }
      // idle
      const can = this.handlers.canJson(tab);
      if (can) {
        rootEl.innerHTML = this._empty('braces', 'JSON 结构视图尚未生成',
          '生成后可在此展开浏览对象与数组，支持按需加载大数组、复制 JSONPath 与节点值；<br>同时会得到格式化排版与语法高亮视图。',
          '<button class="panel-btn primary" data-act="prepare">' + icon('sparkle', 14) + '生成 JSON 视图</button>');
      } else {
        rootEl.innerHTML = this._empty('braces', '当前文件不是 JSON 文档', '迅阅支持 .json / .jsonl / .ndjson 等 JSON 文件，<br>也可尝试打开以 { 或 [ 开头的文本文件。');
      }
    }

    _renderTree(tab) {
      const root = this.ensureRoot(tab);
      this.root.innerHTML =
        '<div class="tree-top">' +
          '<div class="tree-summary" data-el="summary"></div>' +
          '<div class="tree-actions">' +
            '<button class="tree-btn" data-act="collapse" title="折叠全部节点">折叠</button>' +
            '<button class="tree-btn" data-act="copyPath" title="复制选中节点的 JSONPath">' + icon('copy', 13) + '路径</button>' +
            '<button class="tree-btn" data-act="copyValue" title="复制选中节点的值">' + icon('copy', 13) + '值</button>' +
          '</div>' +
        '</div>' +
        '<div class="tree-path" data-el="pathBar" title="当前选中节点的 JSONPath"></div>' +
        '<div class="vlist tree-list" data-el="list"><div class="vlist-items" data-el="items"></div></div>';
      const listEl = this.root.querySelector('[data-el="list"]');
      const itemsEl = this.root.querySelector('[data-el="items"]');
      const summary = this.root.querySelector('[data-el="summary"]');
      const typeLabel = { object: '对象', array: '数组', string: '字符串', number: '数字', boolean: '布尔', null: 'null' };
      const t = tab.json.tree;
      summary.innerHTML = '<span class="ts-type">' + (typeLabel[t.rootType] || t.rootType) + '</span><span class="ts-count">' + fmt(t.rootCount) + ' 项</span>' +
        '<span class="ts-meta">解析 ' + t.parseMs + ' ms · 格式化 ' + t.formatMs + ' ms</span>';

      const self = this;
      this.vlist = new VList(listEl, itemsEl, {
        rowHeight: 28, overscan: 10,
        onScroll: (st) => { if (tab.tree) tab.tree.scrollTop = st; }
      });

      this._paintRows(tab, false);

      if (!root.loaded && !root.loading && !root.isPrimitive) {
        root.expanded = true;
        root.loading = true;
        this._paintRows(tab, false);
        this._loadChildren(tab, root, 0).then(() => {
          if (this.tab === tab) this._paintRows(tab, false);
        });
      }
      this._updatePathBar(tab);
    }

    _paintRows(tab, preserveScroll) {
      if (!this.vlist || !tab.tree) return;
      const root = tab.tree.root;
      const rows = [];
      const nodeMap = new Map();
      const walk = (node, depth) => {
        nodeMap.set(node.id, node);
        rows.push({ node, depth });
        if (node.expanded && node.loaded) {
          for (const ch of node.children) walk(ch, depth + 1);
          if (node.children.length < node.total) {
            rows.push({ more: true, node, depth: depth + 1, remaining: node.total - node.children.length });
          }
        }
      };
      walk(root, 0);
      tab.tree.rows = rows;
      tab.tree.nodeMap = nodeMap;
      const st = tab.tree.scrollTop || 0;
      const self = this;
      this.vlist.set(rows.length, (i) => self._makeRow(tab, rows[i]));
      if (preserveScroll !== false) {
        const listEl = this.vlist.scrollEl;
        listEl.scrollTop = st;
        this.vlist.refresh();
      }
      this._updatePathBar(tab);
    }

    _makeRow(tab, item) {
      if (item.more) {
        const node = item.node;
        const row = document.createElement('div');
        row.className = 'tree-row tree-more' + (node.loadingMore ? ' loading' : '');
        row.style.paddingLeft = (10 + item.depth * 14) + 'px';
        if (node.loadingMore) {
          row.innerHTML = '<span class="more-spinner"><span class="spinner sm"></span></span><span class="more-text">正在加载…</span>';
        } else {
          row.innerHTML = '<span class="more-spinner">' + icon('chevronDown', 13) + '</span><span class="more-text">加载更多（剩余 ' + fmt(item.remaining) + ' 项）</span>';
          row.dataset.more = '1';
          row.dataset.id = String(node.id);
        }
        return row;
      }
      const node = item.node;
      const row = document.createElement('div');
      row.className = 'tree-row' + (tab.tree.selectedId === node.id ? ' selected' : '');
      row.dataset.id = String(node.id);
      row.style.paddingLeft = (8 + item.depth * 14) + 'px';
      row.title = node.path;

      const tog = document.createElement('span');
      tog.className = 'tree-toggle' + (node.isPrimitive ? ' leaf' : '') + ((node.loading || node.loadingMore) ? ' spinning' : '');
      if (!node.isPrimitive) {
        if (node.loading) {
          tog.innerHTML = '<span class="spinner xs"></span>';
        } else {
          tog.innerHTML = icon(node.expanded ? 'chevronDown' : 'chevronRight', 13);
        }
      }
      row.appendChild(tog);

      const key = document.createElement('span');
      key.className = 'tree-key ' + (node.key === '$' ? 'jt-root' : (node.isIndex ? 'jt-index' : 'jt-key'));
      key.textContent = node.key === '$' ? '$' : node.key;
      row.appendChild(key);

      const colon = document.createElement('span');
      colon.className = 'tree-colon';
      colon.textContent = ':';
      row.appendChild(colon);

      const val = document.createElement('span');
      const typeCls = { string: 'jt-str', number: 'jt-num', boolean: 'jt-bool', null: 'jt-null', object: 'jt-obj', array: 'jt-obj' }[node.type] || 'jt-obj';
      val.className = 'tree-val ' + typeCls;
      val.textContent = node.preview;
      row.appendChild(val);
      return row;
    }

    _updatePathBar(tab) {
      const bar = this.root.querySelector('[data-el="pathBar"]');
      if (!bar || !tab || !tab.tree) return;
      const node = this._findNode(tab, tab.tree.selectedId) || tab.tree.root;
      bar.textContent = node.path;
      bar.title = node.path;
    }

    _paintNow(tab, preserveScroll) {
      if (this.tab !== tab) return;
      if (!this.root.querySelector('[data-el="list"]')) {
        this._renderTree(tab);
        return;
      }
      this._paintRows(tab, preserveScroll !== false);
    }

    _onClick(e) {
      const tab = this.tab;
      if (!tab) return;
      const actEl = e.target.closest('[data-act]');
      if (actEl) {
        const act = actEl.dataset.act;
        if (act === 'prepare') {
          if (this.handlers.prepare) this.handlers.prepare(tab);
        } else if (act === 'collapse') {
          if (tab.tree) {
            tab.tree.root.expanded = false;
            this._paintNow(tab, false);
          }
        } else if (act === 'copyPath') {
          const node = this._findNode(tab, tab.tree.selectedId) || tab.tree.root;
          if (this.handlers.copyText) this.handlers.copyText(node.path, 'JSONPath');
        } else if (act === 'copyValue') {
          const node = this._findNode(tab, tab.tree.selectedId) || tab.tree.root;
          if (this.handlers.copyValue) this.handlers.copyValue(tab, node);
        }
        return;
      }
      const more = e.target.closest('.tree-more');
      if (more) {
        if (more.dataset.id === undefined || more.classList.contains('loading')) return;
        const node = this._findNode(tab, Number(more.dataset.id));
        if (!node || node.loadingMore) return;
        node.loadingMore = true;
        this._paintNow(tab, true);
        const stBefore = tab.tree.scrollTop;
        this._loadChildren(tab, node, node.children.length).then(() => {
          if (this.tab === tab) {
            tab.tree.scrollTop = stBefore;
            this._paintNow(tab, true);
          }
        });
        return;
      }
      const row = e.target.closest('.tree-row[data-id]');
      if (row) {
        const id = Number(row.dataset.id);
        if (e.target.closest('.tree-toggle') && !e.target.closest('.tree-toggle.leaf')) {
          this._toggle(tab, id);
          return;
        }
        tab.tree.selectedId = id;
        this.root.querySelectorAll('.tree-row.selected').forEach((el) => el.classList.remove('selected'));
        row.classList.add('selected');
        this._updatePathBar(tab);
      }
    }

    _toggle(tab, id) {
      const node = this._findNode(tab, id);
      if (!node || node.isPrimitive || node.loading) return;
      if (node.expanded) {
        node.expanded = false;
        this._paintNow(tab, true);
        return;
      }
      node.expanded = true;
      if (!node.loaded) {
        node.loading = true;
        this._paintNow(tab, true);
        this._loadChildren(tab, node, 0).then(() => {
          if (this.tab === tab) this._paintNow(tab, true);
        });
      } else {
        this._paintNow(tab, true);
      }
    }
  }

  XY.VList = VList;
  XY.SearchPanel = SearchPanel;
  XY.JsonTreePanel = JsonTreePanel;
})();
