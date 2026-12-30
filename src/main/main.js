'use strict';

const { app, BrowserWindow, ipcMain, dialog, shell, Menu, clipboard, screen } = require('electron');
const path = require('path');
const fs = require('fs');
const os = require('os');
const { Worker } = require('worker_threads');

const { detectFileEncoding, detectNewline, decoderFor, normalizeEncodingId } = require('./engine/encoding');
const { detectFormat } = require('./engine/formatDetect');
const { fetchLines } = require('./engine/docReader');
const { DraftStore } = require('./engine/draftStore');
const iconv = require('iconv-lite');

const PROCESS_START_AT = Date.now();
const APP_NAME = '迅阅';
const MAX_HITS = 20000;
const JSON_MAX_BYTES = 192 * 1024 * 1024;
const JSON_AUTO_BYTES = JSON_MAX_BYTES; // 只要识别为 JSON / JSONL，就自动格式化（上限同 JSON 视图上限）
const AUTO_BREAK_AUTO_BYTES = 48 * 1024 * 1024; // 自动分行视图自动触发上限
const AUTO_BREAK_MAX_BYTES = 128 * 1024 * 1024; // 自动分行视图手动触发上限
const INDEX_INTERVAL = 256;
const EDIT_MAX_BYTES = 16 * 1024 * 1024; // 可编辑文件大小上限（16 MB）
const EDIT_CONTENT_MAX_BYTES = 64 * 1024 * 1024; // 编辑缓冲 UTF-8 字节上限（兼容 GBK 等编码转换后的膨胀）

let mainWindow = null;
let tempDir = '';
let initialFilePath = null;

const docs = new Map(); // id -> engine doc（原文 / 格式化或自动分行临时文档）
const jsonSessions = new Map(); // 原文 docId -> { worker, pending, prettyDocId, prettyPath, summary, openPromise }
const breakSessions = new Map(); // 原文 docId -> { worker, pending, outPath, docId, summary, openPromise }
const activeSearches = new Map(); // searchId -> { worker, docId, cancel }
let docSeq = 0;
let drafts = null;

function draftStore() {
  if (!drafts) drafts = new DraftStore(path.join(app.getPath('userData'), 'drafts'));
  return drafts;
}

// ---------------------------------------------------------------------------
// 工具函数
// ---------------------------------------------------------------------------

function friendlyError(err, filePath) {
  if (!err) return '未知错误';
  const code = err.code;
  if (code === 'ENOENT') return '文件不存在或已被移动' + (filePath ? '：' + filePath : '');
  if (code === 'EACCES' || code === 'EPERM') return '没有权限读取该文件' + (filePath ? '：' + filePath : '');
  if (code === 'EBUSY') return '文件正被其他程序占用，请稍后重试';
  if (code === 'EISDIR') return '无法打开文件夹，请选择具体文件';
  return err.message || String(err);
}

function cleanInvokeError(err) {
  let msg = err && err.message ? err.message : String(err);
  msg = msg.replace(/^Error invoking remote method '[^']+':\s*/, '');
  msg = msg.replace(/^(Error|TypeError):\s*/, '');
  return msg;
}

/** 读取用于格式嗅探的头部文本（最多 512KB） */
function decodeHeadText(head, doc) {
  const end = Math.min(head.length, doc.dataStart + 512 * 1024);
  if (end <= doc.dataStart) return '';
  try {
    return doc.decoder.decode(head.subarray(doc.dataStart, end));
  } catch (_) {
    return '';
  }
}

function docInfo(doc) {
  const displayPath = doc.sourcePath || doc.path;
  return {
    id: doc.id,
    name: doc.name,
    path: displayPath,
    dir: path.dirname(displayPath),
    size: doc.size,
    encoding: doc.encoding,
    confidence: doc.confidence,
    encodingReason: doc.encodingReason,
    forcedEncoding: doc.forcedEncoding,
    newline: doc.newline,
    mixedNewlines: doc.mixedNewlines,
    lineCount: doc.lineCount,
    interval: doc.interval,
    indexMs: doc.indexMs,
    openMs: doc.openMs,
    jsonExplicit: doc.jsonExplicit,
    jsonCandidate: doc.jsonCandidate,
    formatId: doc.formatId || null,
    formatLabel: doc.formatLabel || null,
    autoBreakMode: doc.autoBreakMode || null,
    pretty: !!doc.pretty,
    derivedKind: doc.derivedKind || null,
    ownerId: doc.ownerId || null,
    ext: doc.ext,
    indexed: doc.indexed,
    untitled: !!doc.untitled,
    hasDraft: !!doc.hasDraft
  };
}

// ---------------------------------------------------------------------------
// 文档构建（编码识别 + 行索引）
// ---------------------------------------------------------------------------

function runIndexWorker(doc, sender, opId) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(path.join(__dirname, 'engine', 'indexWorker.js'), {
      workerData: {
        filePath: doc.readPath || doc.path,
        dataStart: doc.dataStart,
        dataSize: doc.dataSize,
        encoding: doc.encoding,
        term: doc.term
      }
    });
    let settled = false;
    let lastSent = 0;
    const done = (fn, arg) => {
      if (settled) return;
      settled = true;
      fn(arg);
    };
    worker.on('message', (msg) => {
      if (msg.type === 'progress') {
        const now = Date.now();
        if (sender && !sender.isDestroyed() && opId && now - lastSent > 60) {
          lastSent = now;
          sender.send('open:progress', { opId, progress: Math.max(0, Math.min(1, msg.progress || 0)) });
        }
      } else if (msg.type === 'done') {
        try { worker.terminate(); } catch (_) { /* ignore */ }
        doc.checkpoints = msg.checkpoints;
        doc.interval = msg.interval;
        doc.lineCount = msg.lineCount;
        doc.indexMs = msg.elapsedMs;
        doc.indexed = true;
        done(resolve, msg);
      } else if (msg.type === 'error') {
        try { worker.terminate(); } catch (_) { /* ignore */ }
        done(reject, new Error('建立行索引失败：' + msg.message));
      }
    });
    worker.on('error', (err) => done(reject, new Error('建立行索引失败：' + (err.message || String(err)))));
    worker.on('exit', (code) => {
      if (!settled) done(reject, new Error('索引进程异常退出（' + code + '）'));
    });
  });
}

async function buildDocObject({ docId, filePath, forcedEncoding = null, sender = null, opId = null, meta = null, ignoreDraft = false }) {
  const t0 = Date.now();
  const pretty = !!(meta && meta.pretty);
  const store = draftStore();
  const untitled = !pretty && store.isUntitledPath(filePath);
  let draftEntry = null;
  if (!pretty && !untitled && !forcedEncoding && !ignoreDraft) draftEntry = store.getDraftForPath(filePath);
  const readPath = draftEntry ? draftEntry.contentPath : filePath;
  const untitledMeta = untitled ? store.getUntitledMeta(filePath) : null;

  let stat;
  try {
    stat = fs.statSync(readPath);
  } catch (err) {
    throw new Error(friendlyError(err, filePath));
  }
  if (!stat.isFile()) throw new Error('只能打开文件，不能打开文件夹。');

  let fd;
  try {
    fd = fs.openSync(readPath, 'r');
  } catch (err) {
    throw new Error(friendlyError(err, filePath));
  }

  try {
    const id = docId || 'd' + ++docSeq;
    const size = stat.size;
    let head;
    let det;
    try {
      const found = detectFileEncoding(fd, size, forcedEncoding || null);
      head = found.head;
      det = found.det;
    } catch (err) {
      throw new Error(err.message || String(err));
    }
    const encoding = det.encoding;
    const dataStart = Math.min(det.dataStart, size);
    const is16 = encoding === 'utf-16le' || encoding === 'utf-16be';
    const hasBom = !pretty && !draftEntry && !untitled && (
      (encoding === 'utf-8' && dataStart >= 3) ||
      ((encoding === 'utf-16le' || encoding === 'utf-16be') && dataStart >= 2)
    );

    // 二进制文件检查（UTF-16 除外；用户手动指定编码时不做拦截，便于排查乱码）
    if (!is16 && !forcedEncoding && head.length > 0) {
      const lim = Math.min(head.length, 65536);
      let zeros = 0;
      let controls = 0;
      for (let i = 0; i < lim; i++) {
        const b = head[i];
        if (b === 0) zeros++;
        else if (b < 0x09 || (b > 0x0d && b < 0x20)) controls++;
      }
      if (zeros / lim > 0.03 || controls / lim > 0.08) {
        const e = new Error('这看起来是二进制文件，无法作为文本打开。');
        e.code = 'BINARY';
        throw e;
      }
    }
    // UTF-32 兜底（手动指定编码时不会进入）
    if (!is16 && head.length >= 4 && ((head[0] === 0xff && head[1] === 0xfe && head[2] === 0 && head[3] === 0) || (head[0] === 0 && head[1] === 0 && head[2] === 0xfe && head[3] === 0xff))) {
      const e = new Error('暂不支持 UTF-32 编码，请先转换为 UTF-8 或 UTF-16 后再打开。');
      e.code = 'UNSUPPORTED_UTF32';
      throw e;
    }

    const nl = detectNewline(head, encoding, dataStart);
    let dataSize = size - dataStart;
    if (is16 && dataSize % 2 === 1) dataSize -= 1;

    const ext = path.extname(filePath).toLowerCase();
    const fileName = path.basename(filePath);
    const derivedKind = pretty ? ((meta && meta.derivedKind) || 'json') : null;
    const decoder = decoderFor(encoding);
    let fmt;
    if (pretty) {
      fmt = derivedKind === 'break'
        ? { formatId: 'text', formatLabel: '自动分行', jsonKind: null, autoBreakMode: null }
        : { formatId: 'json', formatLabel: 'JSON', jsonKind: 'json', autoBreakMode: null };
    } else {
      const sampleText = decodeHeadText(head, { dataStart, decoder });
      fmt = detectFormat(ext, sampleText, size === head.length);
    }
    const jsonExplicit = pretty ? (derivedKind === 'json' ? 'json' : null) : (fmt.jsonKind || null);

    const doc = {
      id,
      path: filePath,
      readPath,
      name: pretty ? meta.sourceName : (untitledMeta ? untitledMeta.name : fileName),
      sourcePath: pretty ? meta.sourcePath : null,
      dir: pretty ? path.dirname(meta.sourcePath) : (untitled ? store.dir : path.dirname(filePath)),
      size,
      ext,
      mtimeMs: stat.mtimeMs,
      dataStart,
      dataSize,
      encoding,
      confidence: det.confidence,
      encodingReason: det.reason,
      forcedEncoding: forcedEncoding || null,
      mode: is16 ? 'utf16' : 'bytes',
      newline: nl.newline,
      mixedNewlines: !!nl.mixed,
      term: nl.term,
      decoder,
      fd,
      checkpoints: null,
      interval: INDEX_INTERVAL,
      lineCount: 0,
      indexed: false,
      indexMs: 0,
      openMs: 0,
      jsonExplicit,
      jsonCandidate: false,
      formatId: fmt.formatId,
      formatLabel: fmt.formatLabel,
      autoBreakMode: fmt.autoBreakMode || null,
      pretty,
      derivedKind,
      ownerId: (meta && meta.ownerId) || null,
      createdAt: Date.now(),
      untitled: !!untitledMeta,
      untitledId: untitledMeta ? untitledMeta.uid : null,
      hasDraft: !!draftEntry,
      draftHash: draftEntry ? draftEntry.hash : null,
      originalEncoding: draftEntry ? (draftEntry.meta.encoding || 'utf-8') : (untitled ? 'utf-8' : encoding),
      originalNewline: draftEntry ? (draftEntry.meta.newline || 'LF') : (untitled ? 'LF' : nl.newline),
      originalBom: draftEntry ? !!draftEntry.meta.bom : hasBom,
      originalMtimeMs: draftEntry ? (draftEntry.meta.baseMtimeMs || 0) : stat.mtimeMs,
      originalSize: draftEntry ? (draftEntry.meta.baseSize || 0) : size
    };

    await runIndexWorker(doc, sender, opId);
    doc.openMs = Date.now() - t0;
    if (sender && !sender.isDestroyed() && opId) {
      sender.send('open:progress', { opId, progress: 1 });
    }
    return doc;
  } catch (err) {
    try { fs.closeSync(fd); } catch (_) { /* ignore */ }
    throw err;
  }
}

// ---------------------------------------------------------------------------
// JSON 会话管理
// ---------------------------------------------------------------------------

function ensureJsonSession(rawDocId) {
  let sess = jsonSessions.get(rawDocId);
  if (sess) return sess;
  const worker = new Worker(path.join(__dirname, 'engine', 'jsonWorker.js'));
  sess = {
    rawDocId,
    worker,
    pending: new Map(),
    seq: 0,
    prettyDocId: null,
    prettyPath: path.join(tempDir, 'pretty-' + rawDocId.replace(/[^\w-]/g, '_') + '.json'),
    summary: null,
    openPromise: null
  };
  worker.on('message', (msg) => {
    if (!msg || !msg.type) return;
    if (msg.type === 'reply') {
      const p = sess.pending.get(msg.id);
      if (!p) return;
      sess.pending.delete(msg.id);
      if (msg.ok) p.resolve(msg.result !== undefined ? msg.result : msg);
      else {
        const e = new Error(msg.error || 'JSON 处理失败');
        if (msg.valid === false) e.jsonInvalid = true;
        p.reject(e);
      }
    } else if (msg.type === 'stage') {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('json:stage', { docId: rawDocId, stage: msg.stage });
      }
    }
  });
  const failAll = (err) => {
    for (const p of sess.pending.values()) p.reject(err);
    sess.pending.clear();
  };
  worker.on('error', (err) => failAll(err));
  worker.on('exit', (code) => {
    if (jsonSessions.get(rawDocId) === sess) {
      failAll(new Error('JSON 解析进程已退出（' + code + '）'));
      jsonSessions.delete(rawDocId);
    }
  });
  jsonSessions.set(rawDocId, sess);
  return sess;
}

function jsonRequest(sess, payload) {
  return new Promise((resolve, reject) => {
    const id = ++sess.seq;
    sess.pending.set(id, { resolve, reject });
    sess.worker.postMessage(Object.assign({ id }, payload));
  });
}

function closeJsonSession(rawDocId) {
  const sess = jsonSessions.get(rawDocId);
  if (!sess) return;
  jsonSessions.delete(rawDocId);
  for (const p of sess.pending.values()) p.reject(new Error('文档已关闭'));
  sess.pending.clear();
  try { sess.worker.terminate(); } catch (_) { /* ignore */ }
  const prettyDoc = docs.get('pretty:' + rawDocId);
  if (prettyDoc) {
    try { fs.closeSync(prettyDoc.fd); } catch (_) { /* ignore */ }
    docs.delete('pretty:' + rawDocId);
  }
  try { fs.unlinkSync(sess.prettyPath); } catch (_) { /* ignore */ }
}

function closeBreakSession(rawDocId) {
  const sess = breakSessions.get(rawDocId);
  if (!sess) return;
  breakSessions.delete(rawDocId);
  try { sess.worker.terminate(); } catch (_) { /* ignore */ }
  const derivedDoc = docs.get('pretty:' + rawDocId);
  if (derivedDoc) {
    try { fs.closeSync(derivedDoc.fd); } catch (_) { /* ignore */ }
    docs.delete('pretty:' + rawDocId);
  }
  try { fs.unlinkSync(sess.outPath); } catch (_) { /* ignore */ }
}

// ---------------------------------------------------------------------------
// 搜索
// ---------------------------------------------------------------------------

function startSearch(event, payload) {
  const { searchId, docId, query, options } = payload;
  return new Promise((resolve) => {
    const doc = docs.get(docId);
    if (!doc || !doc.indexed) {
      resolve({ searchId, hits: [], total: 0, truncated: false, error: '文档不可用或尚未完成索引' });
      return;
    }
    const worker = new Worker(path.join(__dirname, 'engine', 'searchWorker.js'), {
      workerData: {
        filePath: doc.readPath || doc.path,
        dataStart: doc.dataStart,
        dataSize: doc.dataSize,
        encoding: doc.encoding,
        term: doc.term,
        query: String(query || ''),
        options: {
          caseSensitive: !!(options && options.caseSensitive),
          wholeWord: !!(options && options.wholeWord),
          regex: !!(options && options.regex)
        },
        maxHits: MAX_HITS
      }
    });
    const sender = event.sender;
    let settled = false;
    let idleTimer = null;
    const finish = (res) => {
      if (settled) return;
      settled = true;
      if (idleTimer) clearTimeout(idleTimer);
      activeSearches.delete(searchId);
      try { worker.terminate(); } catch (_) { /* ignore */ }
      resolve(Object.assign({ searchId, hits: [], total: 0, truncated: false }, res));
    };
    const resetIdle = () => {
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = setTimeout(() => {
        finish({ error: '搜索超时：正则表达式可能过于复杂或发生了灾难性回溯，已自动中止。' });
      }, 15000);
    };
    resetIdle();
    activeSearches.set(searchId, {
      worker,
      docId,
      cancel: () => finish({ cancelled: true, hits: [], total: 0, truncated: false })
    });
    worker.on('message', (msg) => {
      if (settled || !msg) return;
      resetIdle();
      if (msg.type === 'progress') {
        if (sender && !sender.isDestroyed()) {
          sender.send('search:progress', { searchId, scanned: msg.scanned, total: msg.total, hits: msg.hits });
        }
      } else if (msg.type === 'done') {
        finish({ hits: msg.hits, total: msg.total, truncated: msg.truncated, elapsedMs: msg.elapsedMs, note: msg.note || null });
      } else if (msg.type === 'error') {
        finish({ error: msg.message || '搜索失败' });
      }
    });
    worker.on('error', (err) => finish({ error: err.message || String(err) }));
    worker.on('exit', (code) => {
      if (!settled) finish({ error: code ? '搜索进程异常退出（' + code + '）' : '搜索已中止', cancelled: code === 0 });
    });
  });
}

function cancelSearchesForDocs(docIds) {
  for (const [, s] of Array.from(activeSearches)) {
    if (docIds.includes(s.docId)) s.cancel();
  }
}

function cleanupDoc(docId) {
  const doc = docs.get(docId);
  if (!doc) return;
  if (!doc.pretty) {
    closeJsonSession(docId);
    closeBreakSession(docId);
    cancelSearchesForDocs([docId, 'pretty:' + docId]);
  } else {
    cancelSearchesForDocs([docId]);
  }
  try { fs.closeSync(doc.fd); } catch (_) { /* ignore */ }
  docs.delete(docId);
  // 未命名文档在关闭页签时移除临时草稿；普通文件的未保存草稿保留，便于下次打开恢复
  if (doc.untitled) draftStore().removeUntitled(doc.path);
}

// ---------------------------------------------------------------------------
// 会话持久化（页签历史 / 上次打开的文件）
// ---------------------------------------------------------------------------

const MAX_SESSION_TABS = 40;

function sessionFile() {
  return path.join(app.getPath('userData'), 'session.json');
}

function normalizeTabEntry(x) {
  if (typeof x === 'string' && x) return { path: x };
  if (x && typeof x === 'object' && typeof x.path === 'string' && x.path) {
    return {
      path: x.path,
      name: typeof x.name === 'string' && x.name ? x.name : undefined,
      untitled: !!x.untitled
    };
  }
  return null;
}

function readSession() {
  try {
    const s = JSON.parse(fs.readFileSync(sessionFile(), 'utf8'));
    if (!s || typeof s !== 'object') return { tabs: [], activeIndex: -1, home: false };
    const rawTabs = Array.isArray(s.tabs) ? s.tabs : [];
    const tabs = [];
    for (const t of rawTabs) {
      const e = normalizeTabEntry(t);
      if (e) tabs.push(e);
      if (tabs.length >= MAX_SESSION_TABS) break;
    }
    return {
      tabs,
      activeIndex: Number.isInteger(s.activeIndex) ? s.activeIndex : -1,
      home: !!s.home
    };
  } catch (_) {
    return { tabs: [], activeIndex: -1, home: false };
  }
}

/** 启动恢复用：过滤掉已不存在的文件，并把 activeIndex 映射到过滤后的下标 */
function readSessionForRestore() {
  const s = readSession();
  const kept = [];
  let missing = 0;
  for (let i = 0; i < s.tabs.length; i++) {
    const entry = s.tabs[i];
    let exists = false;
    try { exists = fs.statSync(entry.path).isFile(); } catch (_) { exists = false; }
    if (exists) kept.push({ entry, oldIndex: i });
    else missing++;
  }
  let activeIndex = -1;
  if (s.activeIndex >= 0 && kept.length) {
    const exact = kept.findIndex((k) => k.oldIndex === s.activeIndex);
    if (exact >= 0) activeIndex = exact;
    else {
      // 上次的当前文件已被删除：选距离最近的可用页签
      let best = 0;
      let bestDist = Infinity;
      for (let i = 0; i < kept.length; i++) {
        const d = Math.abs(kept[i].oldIndex - s.activeIndex);
        if (d < bestDist) { bestDist = d; best = i; }
      }
      activeIndex = best;
    }
  }
  return { tabs: kept.map((k) => k.entry), activeIndex, home: s.home, missing };
}

function writeSession(payload) {
  const rawTabs = Array.isArray(payload && payload.tabs) ? payload.tabs : [];
  const tabs = [];
  for (const t of rawTabs) {
    const e = normalizeTabEntry(t);
    if (e) tabs.push(e);
    if (tabs.length >= MAX_SESSION_TABS) break;
  }
  const data = {
    version: 2,
    tabs,
    activeIndex: Number.isInteger(payload && payload.activeIndex) ? payload.activeIndex : -1,
    home: !!(payload && payload.home),
    savedAt: Date.now()
  };
  const file = sessionFile();
  const tmp = file + '.tmp';
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(tmp, JSON.stringify(data), 'utf8');
    fs.renameSync(tmp, file);
  } catch (_) { /* ignore */ }
}

// ---------------------------------------------------------------------------
// 最近文件
// ---------------------------------------------------------------------------

const MAX_RECENT = 8;

function recentFile() {
  return path.join(app.getPath('userData'), 'recent.json');
}

function readRecentStored() {
  try {
    const arr = JSON.parse(fs.readFileSync(recentFile(), 'utf8'));
    return Array.isArray(arr) ? arr : [];
  } catch (_) {
    return [];
  }
}

function listRecent() {
  const stored = readRecentStored();
  const out = [];
  for (const item of stored) {
    if (!item || typeof item.path !== 'string') continue;
    try {
      const st = fs.statSync(item.path);
      if (!st.isFile()) continue;
      out.push({
        path: item.path,
        name: path.basename(item.path),
        size: st.size,
        openedAt: item.openedAt || 0,
        ext: path.extname(item.path).toLowerCase()
      });
    } catch (_) { /* 文件已不存在，自动忽略 */ }
  }
  return out.slice(0, MAX_RECENT);
}

function addRecent(filePath) {
  const stored = readRecentStored().filter((x) => x && x.path !== filePath);
  stored.unshift({ path: filePath, openedAt: Date.now() });
  try {
    fs.mkdirSync(path.dirname(recentFile()), { recursive: true });
    fs.writeFileSync(recentFile(), JSON.stringify(stored.slice(0, MAX_RECENT), null, 2), 'utf8');
  } catch (_) { /* ignore */ }
}

// ---------------------------------------------------------------------------
// 编辑、保存与草稿
// ---------------------------------------------------------------------------

function clampDocText(text) {
  return String(text == null ? '' : text).replace(/\r\n?/g, '\n');
}

function readDocFullText(doc) {
  const buf = fs.readFileSync(doc.readPath || doc.path);
  const start = Math.min(doc.dataStart || 0, buf.length);
  let text;
  try {
    text = doc.decoder.decode(buf.subarray(start));
  } catch (_) {
    text = buf.subarray(start).toString('utf8');
  }
  return clampDocText(text.replace(/^\uFEFF/, ''));
}

function encodeTextForWrite(text, opts) {
  const normalized = clampDocText(text);
  const eol = opts.newline === 'CRLF' ? '\r\n' : opts.newline === 'CR' ? '\r' : '\n';
  const withEol = eol === '\n' ? normalized : normalized.replace(/\n/g, eol);
  const encoding = opts.encoding || 'utf-8';
  let buf;
  if (encoding === 'utf-8') {
    buf = Buffer.from(withEol, 'utf8');
  } else {
    try {
      buf = iconv.encode(withEol, encoding);
    } catch (_) {
      buf = Buffer.from(withEol, 'utf8');
    }
  }
  if (opts.bom) {
    if (encoding === 'utf-8') buf = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), buf]);
    else if (encoding === 'utf-16le') buf = Buffer.concat([Buffer.from([0xff, 0xfe]), buf]);
    else if (encoding === 'utf-16be') buf = Buffer.concat([Buffer.from([0xfe, 0xff]), buf]);
  }
  return buf;
}

function writeFileAtomic(target, buf) {
  const dir = path.dirname(target);
  const tmp = path.join(dir, '.' + path.basename(target) + '.xy-' + process.pid + '-' + Date.now() + '.tmp');
  let tmpWritten = false;
  try {
    fs.writeFileSync(tmp, buf);
    tmpWritten = true;
    fs.renameSync(tmp, target);
    return;
  } catch (err) {
    if (tmpWritten) { try { fs.unlinkSync(tmp); } catch (_) { /* ignore */ } }
    // 跨盘 / 权限 / 占用等场景：退回直接覆盖
    if (err && (err.code === 'EXDEV' || err.code === 'EPERM' || err.code === 'EACCES' || err.code === 'EBUSY')) {
      fs.writeFileSync(target, buf);
      return;
    }
    throw err;
  }
}

function swapDoc(oldDoc, fresh) {
  if (!oldDoc || oldDoc.pretty) return;
  cancelSearchesForDocs([oldDoc.id, 'pretty:' + oldDoc.id]);
  closeJsonSession(oldDoc.id);
  closeBreakSession(oldDoc.id);
  try { fs.closeSync(oldDoc.fd); } catch (_) { /* ignore */ }
  docs.set(oldDoc.id, fresh);
}

function draftBaseOf(doc) {
  return {
    name: doc.name,
    encoding: doc.originalEncoding || doc.encoding || 'utf-8',
    newline: doc.originalNewline || doc.newline || 'LF',
    bom: !!doc.originalBom,
    baseMtimeMs: doc.originalMtimeMs || doc.mtimeMs || 0,
    baseSize: doc.originalSize != null ? doc.originalSize : (doc.size || 0)
  };
}

function checkEditContentSize(doc, content) {
  const bytes = Buffer.byteLength(String(content == null ? '' : content), 'utf8');
  const limit = doc.untitled ? EDIT_MAX_BYTES : EDIT_CONTENT_MAX_BYTES;
  if (bytes > limit) {
    return { ok: false, code: 'EDIT_TOO_LARGE', error: '内容过大，超过编辑上限（' + Math.round(limit / 1024 / 1024) + ' MB）' };
  }
  return { ok: true, bytes };
}

function doDraftSave(docId, content) {
  const doc = docs.get(docId);
  if (!doc || doc.pretty) return { ok: false, error: '文档不存在或不可编辑' };
  const chk = checkEditContentSize(doc, content);
  if (!chk.ok) return chk;
  try {
    const text = clampDocText(content);
    if (doc.untitled) {
      // 未命名文档：底层草稿文件即持久化内容
      fs.mkdirSync(path.dirname(doc.path), { recursive: true });
      fs.writeFileSync(doc.path, text, 'utf8');
      draftStore().touchUntitled(doc.path);
    } else {
      draftStore().saveDraft(doc.path, text, draftBaseOf(doc));
    }
    return { ok: true, bytes: chk.bytes };
  } catch (err) {
    return { ok: false, error: friendlyError(err, doc.path) };
  }
}

function doReloadDoc(docId) {
  const old = docs.get(docId);
  if (!old || old.pretty) return Promise.resolve({ ok: false, error: '文档不存在或不可恢复' });
  return buildDocObject({ docId: old.id, filePath: old.path, forcedEncoding: null, sender: null, opId: null })
    .then((fresh) => {
      swapDoc(old, fresh);
      return { ok: true, doc: docInfo(fresh) };
    })
    .catch((err) => ({ ok: false, error: friendlyError(err, old.path) }));
}

function doSaveDoc(docId, content) {
  const old = docs.get(docId);
  if (!old || old.pretty) return Promise.resolve({ ok: false, error: '文档不存在或不可保存' });
  if (old.untitled) return Promise.resolve({ ok: false, code: 'SAVE_AS_REQUIRED', error: '未命名文档请使用「另存为」指定文件名' });
  const chk = checkEditContentSize(old, content);
  if (!chk.ok) return Promise.resolve(chk);
  try {
    const buf = encodeTextForWrite(content, {
      encoding: old.originalEncoding || old.encoding || 'utf-8',
      newline: old.originalNewline || old.newline || 'LF',
      bom: !!old.originalBom
    });
    writeFileAtomic(old.path, buf);
    return buildDocObject({ docId: old.id, filePath: old.path, forcedEncoding: null, sender: null, opId: null, ignoreDraft: true })
      .then((fresh) => {
        swapDoc(old, fresh);
        draftStore().removeDraftForPath(old.path);
        return { ok: true, doc: docInfo(fresh), savedBytes: buf.length };
      })
      .catch((err) => ({ ok: false, error: friendlyError(err, old.path) }));
  } catch (err) {
    return Promise.resolve({ ok: false, error: friendlyError(err, old.path) });
  }
}

// ---------------------------------------------------------------------------
// IPC
// ---------------------------------------------------------------------------

function registerIpc() {
  ipcMain.handle('app:info', () => ({
    appName: APP_NAME,
    startedAt: PROCESS_START_AT,
    version: app.getVersion(),
    recent: listRecent(),
    limits: {
      autoJsonBytes: JSON_AUTO_BYTES,
      maxJsonBytes: JSON_MAX_BYTES,
      autoBreakBytes: AUTO_BREAK_AUTO_BYTES,
      maxBreakBytes: AUTO_BREAK_MAX_BYTES,
      maxHits: MAX_HITS,
      editMaxBytes: EDIT_MAX_BYTES
    },
    platform: process.platform
  }));

  ipcMain.handle('dialog:open', async () => {
    const res = await dialog.showOpenDialog(mainWindow, {
      title: '打开文本、数据或代码文件',
      properties: ['openFile'],
      filters: [
        { name: '全部支持的格式', extensions: ['txt', 'text', 'log', 'out', 'trace', 'json', 'jsonl', 'ndjson', 'geojson', 'ipynb', 'har', 'xml', 'xsd', 'xsl', 'svg', 'html', 'htm', 'xhtml', 'csv', 'tsv', 'yaml', 'yml', 'ini', 'cfg', 'conf', 'properties', 'toml', 'md', 'markdown', 'sql', 'js', 'mjs', 'ts', 'jsx', 'tsx', 'py', 'java', 'c', 'h', 'cpp', 'hpp', 'cs', 'go', 'rs', 'php', 'rb', 'swift', 'sh', 'bat', 'ps1', 'css', 'scss', 'vue', 'lua', 'r', 'dart', 'dat', 'srt', 'vtt', 'diff', 'patch'] },
        { name: 'JSON / JSONL', extensions: ['json', 'jsonl', 'ndjson', 'geojson', 'har', 'ipynb'] },
        { name: '文本 / 日志 / 配置', extensions: ['txt', 'text', 'log', 'out', 'trace', 'ini', 'cfg', 'conf', 'properties', 'toml', 'env', 'yaml', 'yml', 'md', 'markdown'] },
        { name: '网页 / XML / 表格', extensions: ['xml', 'xsd', 'xsl', 'svg', 'html', 'htm', 'xhtml', 'csv', 'tsv'] },
        { name: '源代码', extensions: ['js', 'mjs', 'ts', 'jsx', 'tsx', 'py', 'java', 'c', 'h', 'cpp', 'hpp', 'cs', 'go', 'rs', 'php', 'rb', 'swift', 'sh', 'bat', 'ps1', 'css', 'scss', 'vue', 'sql'] },
        { name: '所有文件', extensions: ['*'] }
      ]
    });
    if (res.canceled || !res.filePaths.length) return { ok: false, cancelled: true };
    return { ok: true, path: res.filePaths[0] };
  });

  ipcMain.handle('session:get', () => readSessionForRestore());
  ipcMain.on('session:save', (_event, payload) => { writeSession(payload || {}); });

  ipcMain.handle('doc:open', async (event, { path: filePath, encoding, opId }) => {
    try {
      if (!filePath || typeof filePath !== 'string') return { ok: false, error: '无效的文件路径' };
      let forced = null;
      if (encoding && encoding !== 'auto') {
        forced = normalizeEncodingId(encoding);
        if (!forced) return { ok: false, error: '不支持的编码：' + encoding };
      }
      const doc = await buildDocObject({ filePath, forcedEncoding: forced, sender: event.sender, opId });
      docs.set(doc.id, doc);
      if (!doc.untitled) addRecent(filePath);
      return { ok: true, doc: docInfo(doc) };
    } catch (err) {
      return { ok: false, error: friendlyError(err), code: err && err.code ? err.code : undefined };
    }
  });

  ipcMain.handle('doc:close', (_event, docId) => {
    try {
      const doc = docs.get(docId);
      if (doc && !doc.pretty) cleanupDoc(docId);
      return { ok: true };
    } catch (err) {
      return { ok: false, error: friendlyError(err) };
    }
  });

  ipcMain.handle('doc:lines', (_event, { id, start, count, focus }) => {
    const doc = docs.get(id);
    if (!doc) throw new Error('文档不存在或已关闭');
    return fetchLines(doc, start, count, focus || null);
  });

  ipcMain.handle('doc:setEncoding', async (event, { id, encoding, opId }) => {
    const old = docs.get(id);
    if (!old) return { ok: false, error: '文档不存在或已关闭' };
    if (old.pretty) return { ok: false, error: '格式化视图固定为 UTF-8，无需调整编码' };
    if (old.untitled) return { ok: false, error: '未命名文档固定使用 UTF-8 编码' };
    if (old.hasDraft) return { ok: false, error: '当前文件有未保存草稿，请先保存或放弃草稿后再切换编码' };
    let forced = null;
    if (encoding && encoding !== 'auto') {
      forced = normalizeEncodingId(encoding);
      if (!forced) return { ok: false, error: '不支持的编码：' + encoding };
    }
    try {
      // 先构建新索引，失败时不影响旧文档
      const fresh = await buildDocObject({ docId: id, filePath: old.path, forcedEncoding: forced, sender: event.sender, opId });
      cancelSearchesForDocs([id, 'pretty:' + id]);
      closeJsonSession(id);
      closeBreakSession(id);
      try { fs.closeSync(old.fd); } catch (_) { /* ignore */ }
      docs.set(id, fresh);
      return { ok: true, doc: docInfo(fresh) };
    } catch (err) {
      return { ok: false, error: friendlyError(err) };
    }
  });

  // ---------------- 编辑 / 保存 / 草稿 ----------------
  ipcMain.handle('doc:editBegin', (_event, docId) => {
    try {
      const doc = docs.get(docId);
      if (!doc || doc.pretty) return { ok: false, error: '当前视图不可编辑，请切回原文视图' };
      if (doc.size > EDIT_MAX_BYTES) {
        return {
          ok: false,
          code: 'EDIT_TOO_LARGE',
          error: '当前文件为 ' + (doc.size / 1048576).toFixed(1) + ' MB，超过可直接编辑的上限（' + Math.round(EDIT_MAX_BYTES / 1048576) + ' MB）；仍可查看、搜索与格式化。'
        };
      }
      const text = readDocFullText(doc);
      return { ok: true, text, doc: docInfo(doc), maxBytes: EDIT_MAX_BYTES };
    } catch (err) {
      return { ok: false, error: friendlyError(err) };
    }
  });

  ipcMain.handle('doc:draftSave', (_event, { docId, content }) => doDraftSave(docId, content));
  ipcMain.on('doc:draftSaveSync', (event, payload) => {
    try {
      event.returnValue = doDraftSave(payload && payload.docId, payload && payload.content);
    } catch (err) {
      event.returnValue = { ok: false, error: friendlyError(err) };
    }
  });

  ipcMain.handle('doc:reload', (_event, docId) => doReloadDoc(docId));
  ipcMain.handle('doc:save', (_event, { docId, content }) => doSaveDoc(docId, content));

  ipcMain.handle('doc:saveAs', async (_event, { docId, content }) => {
    const old = docs.get(docId);
    if (!old || old.pretty) return { ok: false, error: '文档不存在或不可保存' };
    const chk = checkEditContentSize(old, content);
    if (!chk.ok) return chk;
    let defaultPath;
    try {
      if (old.untitled) defaultPath = path.join(app.getPath('documents') || app.getPath('home'), old.name + '.txt');
      else defaultPath = old.path;
    } catch (_) {
      defaultPath = old.name;
    }
    const res = await dialog.showSaveDialog(mainWindow, {
      title: old.untitled ? '保存未命名文档' : '另存为',
      defaultPath,
      filters: [
        { name: '文本文件', extensions: ['txt'] },
        { name: 'JSON 文件', extensions: ['json'] },
        { name: '所有文件', extensions: ['*'] }
      ]
    });
    if (res.canceled || !res.filePath) return { ok: false, cancelled: true };
    const target = res.filePath;
    try {
      const useUtf8 = old.untitled;
      const buf = encodeTextForWrite(content, {
        encoding: useUtf8 ? 'utf-8' : (old.originalEncoding || old.encoding || 'utf-8'),
        newline: useUtf8 ? 'LF' : (old.originalNewline || old.newline || 'LF'),
        bom: useUtf8 ? false : !!old.originalBom
      });
      writeFileAtomic(target, buf);
      const fresh = await buildDocObject({ docId: old.id, filePath: target, forcedEncoding: null, sender: null, opId: null, ignoreDraft: true });
      swapDoc(old, fresh);
      if (old.untitled) draftStore().removeUntitled(old.path);
      else draftStore().removeDraftForPath(old.path);
      if (target && target !== old.path && !old.untitled) draftStore().removeDraftForPath(target);
      addRecent(target);
      return { ok: true, doc: docInfo(fresh), path: target, savedBytes: buf.length };
    } catch (err) {
      return { ok: false, error: friendlyError(err, target) };
    }
  });

  ipcMain.handle('doc:discardDraft', async (_event, docId) => {
    const old = docs.get(docId);
    if (!old || old.pretty) return { ok: false, error: '文档不存在' };
    if (old.untitled) return { ok: false, error: '未命名文档没有可放弃的草稿' };
    try {
      const fresh = await buildDocObject({ docId: old.id, filePath: old.path, forcedEncoding: null, sender: null, opId: null, ignoreDraft: true });
      swapDoc(old, fresh);
      draftStore().removeDraftForPath(old.path);
      return { ok: true, doc: docInfo(fresh) };
    } catch (err) {
      return { ok: false, error: friendlyError(err, old.path) };
    }
  });

  ipcMain.handle('doc:newUntitled', async (_event) => {
    try {
      const created = draftStore().createUntitled();
      const doc = await buildDocObject({ filePath: created.file, sender: null, opId: null });
      docs.set(doc.id, doc);
      return { ok: true, doc: docInfo(doc) };
    } catch (err) {
      return { ok: false, error: friendlyError(err) };
    }
  });

  ipcMain.handle('doc:search', async (event, payload) => {
    try {
      return await startSearch(event, payload || {});
    } catch (err) {
      return { searchId: payload && payload.searchId, hits: [], total: 0, truncated: false, error: cleanInvokeError(err) };
    }
  });

  ipcMain.handle('search:cancel', (_event, searchId) => {
    const s = activeSearches.get(searchId);
    if (s) s.cancel();
    return { ok: true };
  });

  ipcMain.handle('doc:breakPrepare', async (_event, docId) => {
    const raw = docs.get(docId);
    if (!raw || raw.pretty) return { ok: false, error: '文档不存在或已关闭' };
    if (raw.jsonExplicit) return { ok: false, error: 'JSON 文档请使用格式化视图' };
    if (raw.size > AUTO_BREAK_MAX_BYTES) {
      return {
        ok: false,
        code: 'BREAK_TOO_LARGE',
        error: '自动分行视图面向 ' + Math.round(AUTO_BREAK_MAX_BYTES / 1048576) + ' MB 以内的文件；当前文件为 ' + (raw.size / 1048576).toFixed(1) + ' MB，请使用原文视图与全文检索。'
      };
    }
    let sess = breakSessions.get(docId);
    if (sess && sess.summary && sess.docId && docs.has(sess.docId)) {
      return { ok: true, pretty: docInfo(docs.get(sess.docId)), info: sess.summary, cached: true };
    }
    if (sess && sess.openPromise) return sess.openPromise;
    if (!sess) {
      const outPath = path.join(tempDir, 'break-' + docId.replace(/[^\w-]/g, '_') + '.txt');
      const mode = raw.autoBreakMode === 'xml' ? 'xml' : 'wrap';
      const worker = new Worker(path.join(__dirname, 'engine', 'breakWorker.js'), {
        workerData: {
          filePath: raw.readPath || raw.path,
          encoding: raw.encoding,
          dataStart: raw.dataStart,
          mode,
          outPath,
          wrapCols: 160
        }
      });
      sess = { rawDocId: docId, worker, outPath, docId: null, summary: null, openPromise: null, resolveOnce: null, rejectOnce: null };
      worker.on('message', (msg) => {
        if (!msg) return;
        if (msg.type === 'done') {
          const cb = sess.resolveOnce;
          sess.resolveOnce = null;
          sess.rejectOnce = null;
          if (cb) cb(msg);
        } else if (msg.type === 'error') {
          const cb = sess.rejectOnce;
          sess.rejectOnce = null;
          sess.resolveOnce = null;
          if (cb) cb(new Error(msg.message || '自动分行失败'));
        }
      });
      const fail = (err) => {
        const cb = sess.rejectOnce;
        sess.resolveOnce = null;
        sess.rejectOnce = null;
        if (cb) cb(err);
      };
      worker.on('error', fail);
      worker.on('exit', (code) => fail(new Error('自动分行进程异常退出（' + code + '）')));
      breakSessions.set(docId, sess);
    }
    sess.openPromise = (async () => {
      try {
        const res = await new Promise((resolve, reject) => {
          sess.resolveOnce = resolve;
          sess.rejectOnce = reject;
        });
        const derivedId = 'pretty:' + docId;
        const stale = docs.get(derivedId);
        if (stale) {
          try { fs.closeSync(stale.fd); } catch (_) { /* ignore */ }
          docs.delete(derivedId);
        }
        const derivedDoc = await buildDocObject({
          docId: derivedId,
          filePath: sess.outPath,
          forcedEncoding: 'utf-8',
          sender: null,
          opId: null,
          meta: { pretty: true, derivedKind: 'break', ownerId: docId, sourceName: raw.name, sourcePath: raw.path }
        });
        docs.set(derivedId, derivedDoc);
        sess.docId = derivedId;
        sess.summary = { mode: res.mode, wrappedLines: res.wrappedLines, lineCount: res.lineCount, ms: res.elapsedMs, outBytes: res.outBytes };
        return { ok: true, pretty: docInfo(derivedDoc), info: sess.summary };
      } catch (err) {
        try { fs.unlinkSync(sess.outPath); } catch (_) { /* ignore */ }
        if (breakSessions.get(docId) === sess) {
          breakSessions.delete(docId);
          try { sess.worker.terminate(); } catch (_) { /* ignore */ }
        }
        return { ok: false, error: cleanInvokeError(err) };
      } finally {
        sess.openPromise = null;
      }
    })();
    return sess.openPromise;
  });

  ipcMain.handle('doc:jsonPrepare', async (_event, docId) => {
    const raw = docs.get(docId);
    if (!raw || raw.pretty) return { ok: false, error: '文档不存在或已关闭' };
    const kind = raw.jsonExplicit || (raw.jsonCandidate ? 'json' : null);
    if (!kind) return { ok: false, error: '当前文件不是 JSON / JSONL 文档' };
    if (raw.size > JSON_MAX_BYTES) {
      return {
        ok: false,
        code: 'JSON_TOO_LARGE',
        error: `JSON 视图面向 ${Math.round(JSON_MAX_BYTES / 1024 / 1024)} MB 以内的文件；当前文件为 ${(raw.size / 1024 / 1024).toFixed(1)} MB，请使用原文视图与全文检索。`
      };
    }
    const sess = ensureJsonSession(docId);
    if (sess.summary && sess.prettyDocId && docs.has(sess.prettyDocId)) {
      return { ok: true, tree: sess.summary.tree, pretty: docInfo(docs.get(sess.prettyDocId)), prettyBytes: sess.summary.prettyBytes, cached: true };
    }
    if (sess.openPromise) return sess.openPromise;
    sess.openPromise = (async () => {
      try {
        const res = await jsonRequest(sess, {
          type: 'open',
          filePath: raw.readPath || raw.path,
          encoding: raw.encoding,
          dataStart: raw.dataStart,
          kind,
          prettyPath: sess.prettyPath
        });
        const prettyId = 'pretty:' + docId;
        const stale = docs.get(prettyId);
        if (stale) {
          try { fs.closeSync(stale.fd); } catch (_) { /* ignore */ }
          docs.delete(prettyId);
        }
        const prettyDoc = await buildDocObject({
          docId: prettyId,
          filePath: res.prettyPath,
          forcedEncoding: 'utf-8',
          sender: null,
          opId: null,
          meta: { pretty: true, ownerId: docId, sourceName: raw.name, sourcePath: raw.path }
        });
        docs.set(prettyId, prettyDoc);
        sess.prettyDocId = prettyId;
        sess.summary = {
          tree: { rootType: res.rootType, rootCount: res.rootCount, parseMs: res.parseMs, formatMs: res.formatMs, totalMs: res.totalMs },
          prettyBytes: res.prettyBytes
        };
        return { ok: true, tree: sess.summary.tree, pretty: docInfo(prettyDoc), prettyBytes: res.prettyBytes };
      } catch (err) {
        try { fs.unlinkSync(sess.prettyPath); } catch (_) { /* ignore */ }
        return {
          ok: false,
          valid: err && err.jsonInvalid ? false : undefined,
          code: err && err.code ? err.code : undefined,
          error: cleanInvokeError(err)
        };
      } finally {
        sess.openPromise = null;
      }
    })();
    return sess.openPromise;
  });

  ipcMain.handle('doc:jsonChildren', async (_event, { docId, nodeId, offset, limit }) => {
    const sess = jsonSessions.get(docId);
    if (!sess || !sess.summary) return { ok: false, error: 'JSON 结构尚未加载' };
    try {
      const res = await jsonRequest(sess, { type: 'children', nodeId, offset, limit });
      return { ok: true, total: res.total, offset: res.offset, items: res.items };
    } catch (err) {
      return { ok: false, error: cleanInvokeError(err) };
    }
  });

  ipcMain.handle('doc:jsonValue', async (_event, { docId, nodeId }) => {
    const sess = jsonSessions.get(docId);
    if (!sess || !sess.summary) return { ok: false, error: 'JSON 结构尚未加载' };
    try {
      const res = await jsonRequest(sess, { type: 'value', nodeId });
      return { ok: true, text: res.text, truncated: res.truncated };
    } catch (err) {
      return { ok: false, error: cleanInvokeError(err) };
    }
  });

  ipcMain.handle('doc:savePretty', async (_event, docId) => {
    const raw = docs.get(docId);
    const sess = jsonSessions.get(docId);
    if (!raw || !sess || !sess.summary) return { ok: false, error: '尚未生成格式化视图' };
    const base = raw.name.replace(/\.(json|jsonl|ndjson|geojson|har|ipynb|topojson|webmanifest)$/i, '');
    const res = await dialog.showSaveDialog(mainWindow, {
      title: '导出格式化 JSON',
      defaultPath: path.join(raw.dir, base + '.formatted.json'),
      filters: [{ name: 'JSON 文件', extensions: ['json'] }]
    });
    if (res.canceled || !res.filePath) return { ok: false, cancelled: true };
    try {
      fs.copyFileSync(sess.prettyPath, res.filePath);
      return { ok: true, path: res.filePath };
    } catch (err) {
      return { ok: false, error: friendlyError(err, res.filePath) };
    }
  });

  ipcMain.handle('doc:reveal', (_event, docId) => {
    const doc = docs.get(docId);
    if (!doc) return { ok: false, error: '文档不存在' };
    if (doc.untitled) return { ok: false, error: '未命名文档尚未保存到磁盘' };
    try {
      shell.showItemInFolder(doc.sourcePath || doc.path);
      return { ok: true };
    } catch (err) {
      return { ok: false, error: cleanInvokeError(err) };
    }
  });

  ipcMain.handle('recent:list', () => ({ recent: listRecent() }));

  ipcMain.handle('recent:clear', () => {
    try { fs.unlinkSync(recentFile()); } catch (_) { /* ignore */ }
    return { ok: true, recent: [] };
  });

  ipcMain.handle('recent:remove', (_event, p) => {
    const stored = readRecentStored().filter((x) => x && x.path !== p);
    try { fs.writeFileSync(recentFile(), JSON.stringify(stored, null, 2), 'utf8'); } catch (_) { /* ignore */ }
    return { ok: true, recent: listRecent() };
  });

  ipcMain.handle('clipboard:write', (_event, text) => {
    clipboard.writeText(String(text == null ? '' : text));
    return { ok: true };
  });

  ipcMain.handle('win:isMaximized', () => (mainWindow ? mainWindow.isMaximized() : false));

  ipcMain.on('win:minimize', () => { if (mainWindow) mainWindow.minimize(); });
  ipcMain.on('win:toggleMaximize', () => {
    if (!mainWindow) return;
    if (mainWindow.isMaximized()) mainWindow.unmaximize();
    else mainWindow.maximize();
  });
  ipcMain.on('win:close', () => { if (mainWindow) mainWindow.close(); });
}

// ---------------------------------------------------------------------------
// 窗口
// ---------------------------------------------------------------------------

function windowStateFile() {
  return path.join(app.getPath('userData'), 'window.json');
}

function loadWindowState() {
  try {
    const s = JSON.parse(fs.readFileSync(windowStateFile(), 'utf8'));
    if (s && s.width >= 1000 && s.height >= 640) return s;
  } catch (_) { /* ignore */ }
  return null;
}

function saveWindowState() {
  if (!mainWindow) return;
  try {
    const b = mainWindow.getNormalBounds();
    const maximized = mainWindow.isMaximized();
    fs.mkdirSync(path.dirname(windowStateFile()), { recursive: true });
    fs.writeFileSync(windowStateFile(), JSON.stringify({ x: b.x, y: b.y, width: b.width, height: b.height, maximized }), 'utf8');
  } catch (_) { /* ignore */ }
}

function createWindow() {
  const st = loadWindowState();
  let wx;
  let wy;
  let ww = 1440;
  let wh = 900;
  let startMaximized = false;
  try {
    const wa = screen.getPrimaryDisplay().workArea;
    const targetW = st ? st.width : 1440;
    const targetH = st ? st.height : 900;
    // 首次启动也要适配屏幕（高分屏缩放后逻辑分辨率可能只有 1280×720 等）
    ww = Math.min(targetW, wa.width);
    wh = Math.min(targetH, wa.height);
    if (wa.width >= 900) ww = Math.max(900, ww);
    if (wa.height >= 600) wh = Math.max(600, wh);
    if (st) {
      startMaximized = !!st.maximized;
      if (Number.isFinite(st.x)) wx = Math.max(wa.x, Math.min(st.x, wa.x + wa.width - ww));
      if (Number.isFinite(st.y)) wy = Math.max(wa.y, Math.min(st.y, wa.y + wa.height - wh));
    }
  } catch (_) {
    if (st) startMaximized = !!st.maximized;
  }
  const win = new BrowserWindow({
    width: ww,
    height: wh,
    x: wx,
    y: wy,
    minWidth: 900,
    minHeight: 600,
    frame: false,
    show: false,
    resizable: true,
    maximizable: true,
    backgroundColor: '#0b0f14',
    title: APP_NAME + ' · 大文本查看器',
    icon: path.join(__dirname, '..', '..', 'assets', 'icon.png'),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      spellcheck: false,
      backgroundThrottling: false,
      additionalArguments: ['--xy-start=' + PROCESS_START_AT]
    }
  });
  mainWindow = win;

  win.once('ready-to-show', () => {
    if (startMaximized) win.maximize();
    win.show();
  });

  const onState = () => {
    if (!win.isDestroyed()) win.webContents.send('win:state', { maximized: win.isMaximized() });
  };
  win.on('maximize', onState);
  win.on('unmaximize', onState);
  win.on('enter-full-screen', onState);
  win.on('leave-full-screen', onState);
  win.on('close', saveWindowState);
  win.on('closed', () => {
    if (mainWindow === win) mainWindow = null;
  });

  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', (e) => e.preventDefault());

  win.webContents.once('did-finish-load', () => {
    if (initialFilePath) {
      const p = initialFilePath;
      initialFilePath = null;
      win.webContents.send('app:openFile', { path: p });
    }
  });

  win.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));
  win.on('closed', () => { /* resources cleaned in before-quit */ });
}

function fileFromArgv(argv) {
  const start = app.isPackaged ? 1 : 2;
  for (let i = start; i < argv.length; i++) {
    const a = argv[i];
    if (!a || a.startsWith('-')) continue;
    try {
      if (fs.statSync(a).isFile()) return a;
    } catch (_) { /* ignore */ }
  }
  return null;
}

// 资源占用优化：关闭硬件加速并把 GPU 进程合并进主进程（本应用为纯文本/自绘界面，软件渲染足够流畅），
// 实测空闲工作集约 375 MB -> 305 MB、私有内存约 240 MB -> 137 MB，进程数 4 -> 3。
app.disableHardwareAcceleration();
app.commandLine.appendSwitch('in-process-gpu');

// 测试 / 多环境隔离：允许通过环境变量指定独立的用户数据目录
if (process.env.XY_USER_DATA) {
  try {
    fs.mkdirSync(process.env.XY_USER_DATA, { recursive: true });
    app.setPath('userData', process.env.XY_USER_DATA);
  } catch (_) { /* ignore */ }
}

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', (_event, argv) => {
    const f = fileFromArgv(argv);
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.show();
      mainWindow.focus();
      if (f) mainWindow.webContents.send('app:openFile', { path: f });
    }
  });

  app.whenReady().then(() => {
    app.setAppUserModelId('com.xunyue.largetext');
    tempDir = path.join(os.tmpdir(), 'xunyue-viewer', String(process.pid));
    try { fs.mkdirSync(tempDir, { recursive: true }); } catch (_) { /* ignore */ }
    initialFilePath = fileFromArgv(process.argv);
    Menu.setApplicationMenu(null);
    registerIpc();
    createWindow();
  });

  app.on('window-all-closed', () => {
    app.quit();
  });

  app.on('before-quit', () => {
    for (const [, s] of Array.from(activeSearches)) {
      try { s.cancel(); } catch (_) { /* ignore */ }
    }
    for (const id of Array.from(jsonSessions.keys())) closeJsonSession(id);
    for (const id of Array.from(breakSessions.keys())) closeBreakSession(id);
    for (const [, d] of Array.from(docs)) {
      try { fs.closeSync(d.fd); } catch (_) { /* ignore */ }
    }
    docs.clear();
    if (tempDir) {
      try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch (_) { /* ignore */ }
    }
  });
}
