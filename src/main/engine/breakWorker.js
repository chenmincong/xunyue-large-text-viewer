'use strict';

/**
 * 自动分行 Worker（非 JSON 文本）：
 *   mode = 'xml'  —— XML / HTML 标签感知排版（每个标签独占一行并缩进，文本节点单独成行）
 *   mode = 'wrap' —— 通用自动分行：对超过 WRAP_COLS 字符的长行，在分隔符处优先断行，否则按列宽硬折行
 *
 * 结果写入 UTF-8 临时文件，由主进程作为“自动分行只读副本”打开；原文不受影响。
 */

const fs = require('fs');
const { parentPort, workerData } = require('worker_threads');

const WRAP_COLS = Math.max(40, Math.min(400, workerData.wrapCols || 160));
const DELIMS = new Set([',', ';', '|', '，', '；', '。', '、', ')', ']', '}', '>', '：', ':', ' ']);
const VOID_TAGS = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr']);

const { filePath, encoding, dataStart, mode, outPath } = workerData;

/** 把超长行按列宽切分（优先在分隔符后断开） */
function wrapLine(line) {
  if (line.length <= WRAP_COLS) return [line];
  const out = [];
  let rest = line;
  while (rest.length > WRAP_COLS) {
    let cut = 0;
    const lower = Math.max(1, WRAP_COLS - 50);
    for (let i = WRAP_COLS; i >= lower; i--) {
      if (DELIMS.has(rest[i - 1])) { cut = i; break; }
    }
    if (cut <= 0) cut = WRAP_COLS;
    let seg = rest.slice(0, cut);
    let next = rest.slice(cut);
    if (rest[cut - 1] === ' ' || rest[cut - 1] === '\t') {
      seg = seg.replace(/[ \t]+$/, '');
      next = next.replace(/^[ \t]+/, '');
    }
    out.push(seg);
    rest = next;
  }
  if (rest.length || out.length === 0) out.push(rest);
  return out;
}

/** 寻找标签结束的 '>'（跳过引号中的 '>'） */
function readTagEnd(text, start) {
  let quote = '';
  let i = start + 1;
  const n = text.length;
  while (i < n) {
    const c = text[i];
    if (quote) {
      if (c === quote) quote = '';
    } else if (c === '"' || c === "'") {
      quote = c;
    } else if (c === '>') {
      return i + 1;
    }
    i++;
  }
  return n;
}

function formatXml(text) {
  const lines = [];
  const n = text.length;
  let i = 0;
  let depth = 0;
  const indent = (d) => '  '.repeat(Math.min(Math.max(d, 0), 32));

  while (i < n) {
    while (i < n && /\s/.test(text[i])) i++;
    if (i >= n) break;

    if (text[i] !== '<') {
      let j = text.indexOf('<', i);
      if (j < 0) j = n;
      const content = text.slice(i, j).replace(/\s+/g, ' ').trim();
      if (content) {
        for (const seg of wrapLine(content)) lines.push(indent(depth) + seg);
      }
      i = j;
      continue;
    }

    if (text.startsWith('<!--', i)) {
      let j = text.indexOf('-->', i + 4);
      j = j < 0 ? n : j + 3;
      const raw = text.slice(i, j).trim();
      for (const l of raw.split(/\r?\n/)) if (l.trim()) lines.push(indent(depth) + l.trim());
      i = j;
      continue;
    }
    if (text.startsWith('<![CDATA[', i)) {
      let j = text.indexOf(']]>', i + 9);
      j = j < 0 ? n : j + 3;
      lines.push(indent(depth) + text.slice(i, j).trim());
      i = j;
      continue;
    }
    if (text.startsWith('<?', i) || text.startsWith('<!', i)) {
      const j = readTagEnd(text, i);
      lines.push(indent(depth) + text.slice(i, j).trim());
      i = j;
      continue;
    }

    const j = readTagEnd(text, i);
    const raw = text.slice(i, j).trim();
    i = j;
    const m = /^<\s*(\/?)\s*([^\s/>]+)/.exec(raw);
    const closing = !!(m && m[1] === '/');
    const selfClose = /\/\s*>$/.test(raw);
    if (closing) {
      depth = Math.max(0, depth - 1);
      lines.push(indent(depth) + raw);
      continue;
    }
    lines.push(indent(depth) + raw);
    if (selfClose) continue;
    const tagName = m ? m[2].toLowerCase() : '';
    if (VOID_TAGS.has(tagName)) continue; // HTML 空元素不增加缩进层级
    depth++;
    // script / style 的原始内容不能按标签解析，整段输出直到对应闭合标签
    if (tagName === 'script' || tagName === 'style') {
      const lower = text.toLowerCase();
      const idx = lower.indexOf('</' + tagName, i);
      if (idx >= 0) {
        const inner = text.slice(i, idx).trim();
        if (inner) {
          for (const l of inner.split(/\r?\n/)) {
            const s = l.trim();
            if (s) for (const seg of wrapLine(s)) lines.push(indent(depth) + seg);
          }
        }
        const k = readTagEnd(text, idx);
        const closeRaw = text.slice(idx, k).trim();
        depth = Math.max(0, depth - 1);
        lines.push(indent(depth) + closeRaw);
        i = k;
      }
    }
  }
  return lines.join('\n') + (lines.length ? '\n' : '');
}

function run() {
  const t0 = Date.now();
  const fdIn = fs.openSync(filePath, 'r');
  let buf;
  try {
    const size = fs.fstatSync(fdIn).size;
    const dataLen = Math.max(0, size - dataStart);
    buf = Buffer.allocUnsafe(dataLen);
    let off = 0;
    while (off < dataLen) {
      const n = fs.readSync(fdIn, buf, off, dataLen - off, dataStart + off);
      if (n <= 0) break;
      off += n;
    }
    if (off < dataLen) buf = buf.subarray(0, off);
  } finally {
    try { fs.closeSync(fdIn); } catch (_) { /* ignore */ }
  }

  const text = new TextDecoder(encoding || 'utf-8', { fatal: false }).decode(buf).replace(/^\uFEFF/, '');
  buf = null;

  const fdOut = fs.openSync(outPath, 'w');
  let parts = [];
  let partsLen = 0;
  let bytesOut = 0;
  let wrappedLines = 0;
  let lineCount = 0;

  function flush() {
    if (!parts.length) return;
    const out = Buffer.from(parts.join(''), 'utf8');
    let off = 0;
    while (off < out.length) off += fs.writeSync(fdOut, out, off, out.length - off);
    bytesOut += out.length;
    parts = [];
    partsLen = 0;
  }
  function emit(s) {
    parts.push(s);
    partsLen += s.length;
    if (partsLen >= 1024 * 1024) flush();
  }

  try {
    if (mode === 'xml') {
      const formatted = formatXml(text);
      emit(formatted);
      lineCount = formatted ? formatted.split('\n').length - 1 : 0;
    } else {
      const normalized = text.replace(/\r\n?/g, '\n');
      const srcLines = normalized.split('\n');
      const trailingNewline = normalized.endsWith('\n');
      const limit = trailingNewline ? srcLines.length - 1 : srcLines.length;
      for (let i = 0; i < limit; i++) {
        const line = srcLines[i];
        lineCount++;
        if (line.length <= WRAP_COLS) {
          emit(line);
          emit('\n');
        } else {
          wrappedLines++;
          const segs = wrapLine(line);
          for (const seg of segs) {
            emit(seg);
            emit('\n');
          }
          lineCount += segs.length - 1;
        }
      }
    }
    flush();
  } finally {
    try { fs.closeSync(fdOut); } catch (_) { /* ignore */ }
  }

  parentPort.postMessage({
    type: 'done',
    mode,
    outBytes: bytesOut,
    wrappedLines,
    lineCount,
    elapsedMs: Date.now() - t0
  });
}

try {
  run();
} catch (err) {
  parentPort.postMessage({ type: 'error', message: err && err.message ? err.message : String(err) });
}
