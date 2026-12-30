'use strict';

/**
 * 高性能虚拟文本视图：
 *  - 仅渲染视口内的行（固定行高），支持数百万行级别文件
 *  - 自绘纵横滚动条，绕过浏览器约 3300 万像素的滚动高度上限
 *  - 超长行截断显示；命中定位时展示匹配附近上下文并自动横向滚动到命中位置
 *  - 支持纯文本高亮与 JSON 语法着色
 */
(function () {
  const XY = (window.XY = window.XY || {});
  const clamp = (v, a, b) => Math.max(a, Math.min(b, v));

  function isWordCharAt(text, idx) {
    if (idx < 0 || idx >= text.length) return false;
    const c = text.charCodeAt(idx);
    return (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95;
  }

  function findPlainRanges(text, query, opts, limit) {
    const ranges = [];
    if (!query) return ranges;
    const ci = !opts.caseSensitive;
    const hay = ci ? text.toLowerCase() : text;
    const needle = ci ? query.toLowerCase() : query;
    if (!needle) return ranges;
    let from = 0;
    while (ranges.length < limit) {
      const idx = hay.indexOf(needle, from);
      if (idx === -1) break;
      if (opts.wholeWord) {
        if (isWordCharAt(text, idx - 1) || isWordCharAt(text, idx + needle.length)) {
          from = idx + 1;
          continue;
        }
      }
      ranges.push({ start: idx, end: Math.min(text.length, idx + needle.length), active: false });
      from = idx + Math.max(1, needle.length);
    }
    return ranges;
  }

  function tokenizeJsonLine(text) {
    const tokens = [];
    const n = text.length;
    let i = 0;
    while (i < n) {
      const c = text.charCodeAt(i);
      if (c === 34) { // string
        let j = i + 1;
        while (j < n) {
          const q = text.indexOf('"', j);
          if (q === -1) { j = n; break; }
          let bs = 0;
          let k = q - 1;
          while (k >= i && text.charCodeAt(k) === 92) { bs++; k--; }
          j = q + 1;
          if ((bs & 1) === 0) break;
        }
        let k2 = j;
        while (k2 < n) {
          const ch = text.charCodeAt(k2);
          if (ch === 32 || ch === 9) k2++;
          else break;
        }
        tokens.push({ start: i, end: j, cls: text.charCodeAt(k2) === 58 ? 'tok-key' : 'tok-str' });
        i = j;
      } else if (c === 123 || c === 125 || c === 91 || c === 93 || c === 58 || c === 44) {
        tokens.push({ start: i, end: i + 1, cls: 'tok-punc' });
        i++;
      } else if (c === 32 || c === 9) {
        i++;
      } else if (c === 45 || (c >= 48 && c <= 57)) {
        let j = i + 1;
        while (j < n) {
          const ch = text.charCodeAt(j);
          if ((ch >= 48 && ch <= 57) || ch === 46 || ch === 101 || ch === 69 || ch === 43 || ch === 45) j++;
          else break;
        }
        tokens.push({ start: i, end: j, cls: 'tok-num' });
        i = j;
      } else {
        let j = i + 1;
        while (j < n) {
          const ch = text.charCodeAt(j);
          if (ch === 44 || ch === 32 || ch === 125 || ch === 93 || ch === 123 || ch === 91 || ch === 58) break;
          j++;
        }
        const word = text.slice(i, j);
        tokens.push({ start: i, end: j, cls: word === 'true' || word === 'false' || word === 'null' ? 'tok-bool' : 'tok-plain' });
        i = j;
      }
    }
    return tokens;
  }

  function composeSegments(text, tokens, ranges) {
    const cuts = [0, text.length];
    for (const t of tokens) { cuts.push(t.start, t.end); }
    for (const r of ranges) { cuts.push(r.start, r.end); }
    cuts.sort((a, b) => a - b);
    const segs = [];
    let ti = 0;
    let ri = 0;
    for (let k = 0; k + 1 < cuts.length; k++) {
      const a = cuts[k];
      const b = cuts[k + 1];
      if (b <= a) continue;
      while (ti < tokens.length && tokens[ti].end <= a) ti++;
      while (ri < ranges.length && ranges[ri].end <= a) ri++;
      let cls = '';
      const tk = tokens[ti];
      if (tk && tk.start <= a && tk.end >= b) cls = tk.cls;
      const rg = ranges[ri];
      if (rg && rg.start <= a && rg.end >= b) cls += rg.active ? ' hl hl-active' : ' hl';
      segs.push({ text: text.slice(a, b), cls: cls.trim() });
    }
    return segs;
  }

  class TextViewer {
    constructor(opts) {
      this.onLineClick = opts.onLineClick || (() => {});
      this.onTopLineChange = opts.onTopLineChange || (() => {});
      this.onError = opts.onError || (() => {});
      this.onScroll = opts.onScroll || (() => {});

      this.viewer = document.getElementById('viewer');
      this.gutter = document.getElementById('viewerGutter');
      this.gutterInner = document.getElementById('gutterInner');
      this.textArea = document.getElementById('viewerText');
      this.rows = document.getElementById('viewerRows');
      this.loadingEl = document.getElementById('viewerLoading');
      this.vscroll = document.getElementById('vscroll');
      this.vthumb = document.getElementById('vthumb');
      this.hscroll = document.getElementById('hscroll');
      this.hthumb = document.getElementById('hthumb');

      this.docId = null;
      this.totalLines = 0;
      this.topLine = 0;
      this.activeLine = -1;
      this.focus = null;
      this.syntaxMode = false;
      this.fontSize = 13;
      this.lineH = 22;
      this.plain = { query: '', caseSensitive: false, wholeWord: false };
      this.renderToken = 0;
      this.rafPending = false;
      this.wheelAccum = 0;
      this.pendingScrollToHit = false;
      this.firstLoad = false;
      this.maxScrollX = 0;
      this.lastLines = null;

      this._bindEvents();
      this._resizeObserver = new ResizeObserver(() => {
        if (!this.docId) return;
        if (this.textArea.clientHeight < 10) return;
        this._clampTop();
        this._updateVScroll();
        this._updateHScroll();
        this.scheduleRender();
      });
      this._resizeObserver.observe(this.viewer);
    }

    // ------------------------------------------------------------------ 基础
    visibleCount() {
      const h = this.textArea.clientHeight || 0;
      return Math.max(1, Math.floor(h / this.lineH));
    }

    maxTop() {
      return Math.max(0, this.totalLines - this.visibleCount());
    }

    _clampTop() {
      this.topLine = clamp(this.topLine, 0, this.maxTop());
    }

    _setGutterWidth() {
      const digits = String(Math.max(1, this.totalLines)).length;
      const w = Math.max(58, Math.ceil(digits * this.fontSize * 0.62 + 34));
      this.viewer.style.setProperty('--gutter-w', w + 'px');
    }

    setFontSize(px) {
      this.fontSize = px;
      this.lineH = Math.round(px * 1.72);
      document.documentElement.style.setProperty('--font-size', px + 'px');
      document.documentElement.style.setProperty('--line-h', this.lineH + 'px');
      if (this.docId) {
        this._setGutterWidth();
        this._clampTop();
        this._updateVScroll();
        this.scheduleRender();
      }
    }

    /** 载入一个视图 */
    load(view, extra = {}) {
      this.docId = view.docId;
      this.totalLines = Math.max(1, view.totalLines || 1);
      this.syntaxMode = !!view.syntaxMode;
      this.activeLine = view.activeLine != null ? view.activeLine : -1;
      this.focus = view.focus || null;
      this.topLine = clamp(view.topLine || 0, 0, this.maxTop());
      this.wheelAccum = 0;
      this.lastLines = null;
      this.renderToken++;
      this.rows.innerHTML = '';
      this.gutterInner.innerHTML = '';
      this.pendingScrollLeft = view.scrollLeft || 0;
      const vis = this.visibleCount();
      const focusVisible = !!this.focus && this.focus.line >= this.topLine && this.focus.line < this.topLine + vis;
      this.pendingScrollToHit = focusVisible;
      this._setGutterWidth();
      this._showLoading(!!extra.showLoading);
      this._updateVScroll();
      this._updateHScroll();
      this.render();
    }

    unload() {
      this.docId = null;
      this.renderToken++;
      this.lastLines = null;
      this.rows.innerHTML = '';
      this.gutterInner.innerHTML = '';
      this._showLoading(false);
    }

    _showLoading(show, text) {
      this.loadingEl.classList.toggle('hidden', !show);
      if (text) this.loadingEl.lastElementChild.textContent = text;
    }

    // ------------------------------------------------------------------ 滚动
    setTopLine(n) {
      const next = clamp(Math.round(n), 0, this.maxTop());
      if (next === this.topLine) return;
      this.topLine = next;
      this._updateVScroll();
      this.onTopLineChange(this.topLine);
      this.scheduleRender();
    }

    scrollHorizontal(dx) {
      if (!this.docId) return;
      this.textArea.scrollLeft = clamp(this.textArea.scrollLeft + dx, 0, this.maxScrollX);
      this._updateHScroll();
      this.onScroll();
    }

    /** 跳转到某一行（居中显示），可附带命中定位信息 */
    jumpToLine(line, opts = {}) {
      if (!this.docId) return;
      const ln = clamp(Math.floor(line), 0, this.totalLines - 1);
      const vis = this.visibleCount();
      const align = opts.align || 'center';
      let newTop = this.topLine;
      if (align === 'center') newTop = ln - Math.floor(vis * 0.42);
      else if (ln < this.topLine) newTop = ln;
      else if (ln >= this.topLine + vis) newTop = ln - vis + 1;
      this.topLine = clamp(newTop, 0, this.maxTop());
      this.activeLine = ln;
      this.focus = opts.focus || null;
      this.pendingScrollToHit = !!opts.focus || !!opts.scrollToHighlight;
      if (!opts.focus && opts.resetH !== false) {
        this.textArea.scrollLeft = 0;
      }
      this._updateVScroll();
      this._updateHScroll();
      this.onScroll();
      this.onTopLineChange(this.topLine);
      this.render();
    }

    jumpToHit(hit) {
      this.jumpToLine(hit.line, {
        focus: { line: hit.line, byteOffset: hit.byteOffset, byteLength: hit.byteLength },
        align: 'center',
        resetH: false
      });
    }

    clearFocus() {
      if (!this.focus) return;
      this.focus = null;
      this.scheduleRender();
    }

    /** 设置可见区域内全部命中的柔和高亮（仅普通文本字面量搜索） */
    setPlainHighlight(query, options) {
      this.plain = {
        query: query || '',
        caseSensitive: !!(options && options.caseSensitive),
        wholeWord: !!(options && options.wholeWord)
      };
      if (this.docId) this.scheduleRender();
    }

    // ------------------------------------------------------------------ 渲染调度
    scheduleRender() {
      if (this.rafPending || !this.docId) return;
      this.rafPending = true;
      requestAnimationFrame(() => {
        this.rafPending = false;
        this.render();
      });
    }

    async render() {
      if (!this.docId) return;
      const token = ++this.renderToken;
      const docId = this.docId;
      const vis = this.visibleCount();
      this._clampTop();
      const count = Math.max(1, Math.min(vis, this.totalLines - this.topLine));

      let focusArg = null;
      if (this.focus && this.focus.line >= this.topLine && this.focus.line < this.topLine + count) {
        focusArg = { byteOffset: this.focus.byteOffset, byteLength: this.focus.byteLength };
      }
      let data;
      try {
        data = await window.xy.lines(docId, this.topLine, count, focusArg);
      } catch (err) {
        if (token === this.renderToken) {
          this._showLoading(false);
          this.onError(err && err.message ? err.message.replace(/^Error invoking remote method '[^']+':\s*(Error:\s*)?/, '') : String(err));
        }
        return;
      }
      if (token !== this.renderToken || this.docId !== docId) return;
      this._draw(data);
      if (!window.__xyRowsMarked) { window.__xyRowsMarked = true; try { performance.mark('xy:rows'); } catch (_) {} }
    }

    _draw(lines) {
      const docId = this.docId;
      const topLine = this.topLine;
      const lineH = this.lineH;
      const activeLine = this.activeLine;
      const plain = this.plain;
      const showPlain = !!plain.query;
      const rowFrag = document.createDocumentFragment();
      const gutterFrag = document.createDocumentFragment();
      const rowEls = [];

      for (let i = 0; i < lines.length; i++) {
        const ln = lines[i];
        const row = document.createElement('div');
        row.className = 'vrow' + (ln.index === activeLine ? ' active-line' : '');
        row.dataset.line = String(ln.index);
        row.style.top = (i * lineH) + 'px';
        row.style.height = lineH + 'px';

        const prefix = ln.truncatedStart ? '… ' : '';
        const suffix = ln.truncatedEnd ? ' …' : '';
        if (prefix) {
          const s = document.createElement('span');
          s.className = 'tok-ellipsis';
          s.textContent = prefix;
          row.appendChild(s);
        }

        const text = ln.text || '';
        const tokens = this.syntaxMode ? tokenizeJsonLine(text) : [];
        const ranges = [];
        const activeRanges = [];
        if (ln.matchStart != null && ln.matchLength > 0 && ln.matchStart < text.length) {
          activeRanges.push({ start: ln.matchStart, end: Math.min(text.length, ln.matchStart + ln.matchLength), active: true });
        }
        if (showPlain) {
          const found = findPlainRanges(text, plain.query, plain, 120);
          for (const r of found) {
            let overlap = false;
            for (const a of activeRanges) {
              if (r.start < a.end && r.end > a.start) { overlap = true; break; }
            }
            if (!overlap) ranges.push(r);
          }
        }
        const allRanges = activeRanges.concat(ranges).sort((a, b) => a.start - b.start);

        if (tokens.length || allRanges.length) {
          const segs = composeSegments(text, tokens, allRanges);
          for (const seg of segs) {
            if (!seg.text) continue;
            if (!seg.cls) {
              row.appendChild(document.createTextNode(seg.text));
            } else {
              const sp = document.createElement('span');
              sp.className = seg.cls;
              sp.textContent = seg.text;
              row.appendChild(sp);
            }
          }
          if (!text) row.appendChild(document.createTextNode('\u200b'));
        } else if (text) {
          row.appendChild(document.createTextNode(text));
        } else {
          row.appendChild(document.createTextNode('\u200b'));
        }

        if (suffix) {
          const s = document.createElement('span');
          s.className = 'tok-ellipsis';
          s.textContent = suffix;
          if (!focusArgOnLine(ln) && ln.truncatedEnd) {
            const chip = document.createElement('span');
            chip.className = 'trunc-chip';
            chip.textContent = '超长行已截断';
            chip.title = '该行超过 12 KB，仅显示前部内容；用搜索定位可查看行内任意位置的上下文';
            row.appendChild(s);
            row.appendChild(chip);
          } else {
            row.appendChild(s);
          }
        }

        rowEls.push(row);
        rowFrag.appendChild(row);

        const g = document.createElement('div');
        g.className = 'gnum' + (ln.index === activeLine ? ' active' : '');
        g.dataset.line = String(ln.index);
        g.style.top = (i * lineH) + 'px';
        g.style.height = lineH + 'px';
        g.textContent = String(ln.index + 1);
        gutterFrag.appendChild(g);
      }

      function focusArgOnLine(ln) {
        return ln.matchStart != null && ln.matchLength != null;
      }

      const keepScrollLeft = this.pendingScrollLeft != null ? this.pendingScrollLeft : this.textArea.scrollLeft;
      this.pendingScrollLeft = null;
      this.rows.innerHTML = '';
      this.gutterInner.innerHTML = '';
      this.rows.style.width = '100%';
      this.rows.appendChild(rowFrag);
      this.gutterInner.appendChild(gutterFrag);

      // 计算内容宽度以驱动横向滚动
      let maxW = this.textArea.clientWidth;
      for (let i = 0; i < rowEls.length; i++) {
        const w = rowEls[i].offsetWidth;
        if (w > maxW) maxW = w;
      }
      this.rows.style.width = maxW + 'px';
      this.rows.style.height = Math.max(1, lines.length) * lineH + 'px';
      this._showLoading(false);
      this._updateVScroll();

      const maxScroll = Math.max(0, maxW - this.textArea.clientWidth);
      this.maxScrollX = maxScroll;
      this.textArea.scrollLeft = clamp(keepScrollLeft, 0, maxScroll);

      if (this.pendingScrollToHit) {
        this.pendingScrollToHit = false;
        const el = this.rows.querySelector('.hl-active');
        if (el) {
          const baseLeft = el.offsetLeft;
          const visW = this.textArea.clientWidth;
          const target = Math.max(0, baseLeft - Math.round(visW * 0.22));
          this.textArea.scrollLeft = clamp(target, 0, this.maxScrollX);
        }
      }
      this._updateHScroll();
      this.onScroll();
      this.lastLines = { docId, top: topLine };
    }

    // ------------------------------------------------------------------ 滚动条
    _updateVScroll() {
      const vis = this.visibleCount();
      const total = this.totalLines;
      const trackH = this.vscroll.clientHeight;
      if (total <= vis || trackH <= 0) {
        this.vthumb.style.display = 'none';
        return;
      }
      this.vthumb.style.display = 'block';
      const thumbH = Math.max(30, Math.round(trackH * (vis / total)));
      const top = Math.round((trackH - thumbH) * (this.topLine / Math.max(1, total - vis)));
      this.vthumb.style.height = thumbH + 'px';
      this.vthumb.style.top = top + 'px';
    }

    _updateHScroll() {
      const visW = this.textArea.clientWidth;
      const contentW = Math.max(this.textArea.clientWidth, parseFloat(this.rows.style.width) || visW);
      const maxScroll = Math.max(0, contentW - visW);
      this.maxScrollX = maxScroll;
      const trackW = this.hscroll.clientWidth;
      if (maxScroll <= 0 || trackW <= 0) {
        this.hthumb.style.display = 'none';
        return;
      }
      this.hthumb.style.display = 'block';
      const thumbW = Math.max(28, Math.round(trackW * (visW / contentW)));
      const left = Math.round((trackW - thumbW) * (this.textArea.scrollLeft / maxScroll));
      this.hthumb.style.width = thumbW + 'px';
      this.hthumb.style.left = left + 'px';
    }

    // ------------------------------------------------------------------ 事件
    _bindEvents() {
      // 点击行 / 行号
      this.rows.addEventListener('mousedown', (e) => {
        const row = e.target.closest('.vrow');
        if (!row) return;
        const line = Number(row.dataset.line);
        if (Number.isFinite(line)) this._setActiveLine(line);
      });
      this.gutterInner.addEventListener('mousedown', (e) => {
        const g = e.target.closest('.gnum');
        if (!g) return;
        const line = Number(g.dataset.line);
        if (Number.isFinite(line)) this._setActiveLine(line);
      });

      // 滚轮
      this.viewer.addEventListener('wheel', (e) => {
        if (!this.docId) return;
        e.preventDefault();
        if (e.shiftKey || Math.abs(e.deltaX) > Math.abs(e.deltaY)) {
          const mult = e.deltaMode === 1 ? this.lineH : (e.deltaMode === 2 ? this.textArea.clientWidth : 1);
          const d = e.shiftKey ? e.deltaY : e.deltaX;
          this.scrollHorizontal(d * mult);
          return;
        }
        let dy = e.deltaY;
        if (e.deltaMode === 1) dy *= this.lineH;
        else if (e.deltaMode === 2) dy *= this.textArea.clientHeight;
        if (this.wheelAccum !== 0 && Math.sign(dy) !== Math.sign(this.wheelAccum)) this.wheelAccum = 0;
        this.wheelAccum += dy;
        const step = Math.max(8, this.lineH * 1.25);
        const lines = Math.trunc(this.wheelAccum / step);
        if (lines !== 0) {
          this.wheelAccum -= lines * step;
          this.setTopLine(this.topLine + lines);
        }
      }, { passive: false });

      // 纵向滚动条拖动
      this.vthumb.addEventListener('mousedown', (e) => {
        e.preventDefault();
        e.stopPropagation();
        const trackH = this.vscroll.clientHeight;
        const thumbH = this.vthumb.offsetHeight;
        const range = Math.max(1, trackH - thumbH);
        const startY = e.clientY;
        const startTop = this.topLine;
        const maxTop = this.maxTop();
        document.body.classList.add('dragging-v');
        const move = (ev) => {
          const ratio = (ev.clientY - startY) / range;
          this.setTopLine(startTop + ratio * maxTop);
        };
        const up = () => {
          window.removeEventListener('mousemove', move);
          window.removeEventListener('mouseup', up);
          document.body.classList.remove('dragging-v');
        };
        window.addEventListener('mousemove', move);
        window.addEventListener('mouseup', up);
      });
      this.vscroll.addEventListener('mousedown', (e) => {
        if (e.target === this.vthumb) return;
        const rect = this.vscroll.getBoundingClientRect();
        const trackH = rect.height;
        const thumbH = this.vthumb.offsetHeight || 30;
        const range = Math.max(1, trackH - thumbH);
        const y = e.clientY - rect.top - thumbH / 2;
        const ratio = clamp(y / range, 0, 1);
        this.setTopLine(ratio * this.maxTop());
      });

      // 横向滚动条拖动
      this.hthumb.addEventListener('mousedown', (e) => {
        e.preventDefault();
        e.stopPropagation();
        const trackW = this.hscroll.clientWidth;
        const thumbW = this.hthumb.offsetWidth;
        const range = Math.max(1, trackW - thumbW);
        const startX = e.clientX;
        const startLeft = this.textArea.scrollLeft;
        const maxScroll = this.maxScrollX;
        document.body.classList.add('dragging-h');
        const move = (ev) => {
          const ratio = (ev.clientX - startX) / range;
          this.textArea.scrollLeft = clamp(startLeft + ratio * maxScroll, 0, maxScroll);
          this._updateHScroll();
          this.onScroll();
        };
        const up = () => {
          window.removeEventListener('mousemove', move);
          window.removeEventListener('mouseup', up);
          document.body.classList.remove('dragging-h');
        };
        window.addEventListener('mousemove', move);
        window.addEventListener('mouseup', up);
      });
      this.hscroll.addEventListener('mousedown', (e) => {
        if (e.target === this.hthumb) return;
        const rect = this.hscroll.getBoundingClientRect();
        const trackW = rect.width;
        const thumbW = this.hthumb.offsetWidth || 30;
        const range = Math.max(1, trackW - thumbW);
        const x = e.clientX - rect.left - thumbW / 2;
        const ratio = clamp(x / range, 0, 1);
        this.textArea.scrollLeft = ratio * this.maxScrollX;
        this._updateHScroll();
        this.onScroll();
      });
    }

    _setActiveLine(line) {
      if (line === this.activeLine) return;
      const prev = this.activeLine;
      this.activeLine = line;
      // 局部更新 active 样式，避免整页重绘
      this.rows.querySelectorAll('.vrow.active-line').forEach((el) => el.classList.remove('active-line'));
      this.gutterInner.querySelectorAll('.gnum.active').forEach((el) => el.classList.remove('active'));
      const row = this.rows.querySelector('.vrow[data-line="' + line + '"]');
      if (row) row.classList.add('active-line');
      const g = this.gutterInner.querySelector('.gnum[data-line="' + line + '"]');
      if (g) g.classList.add('active');
      this.onLineClick(line, prev);
    }

    /** 键盘导航；返回 true 表示已处理 */
    handleKey(e) {
      if (!this.docId) return false;
      const vis = this.visibleCount();
      const page = Math.max(1, vis - 1);
      switch (e.key) {
        case 'PageDown': this.setTopLine(this.topLine + page); return true;
        case 'PageUp': this.setTopLine(this.topLine - page); return true;
        case 'ArrowDown': this.setTopLine(this.topLine + 1); return true;
        case 'ArrowUp': this.setTopLine(this.topLine - 1); return true;
        case 'Home': this.setTopLine(0); return true;
        case 'End': this.setTopLine(this.maxTop()); return true;
        case 'ArrowLeft': this.scrollHorizontal(-72); return true;
        case 'ArrowRight': this.scrollHorizontal(72); return true;
        case ' ':
          this.setTopLine(this.topLine + (e.shiftKey ? -page : page));
          return true;
        default:
          return false;
      }
    }
  }

  XY.TextViewer = TextViewer;
})();
