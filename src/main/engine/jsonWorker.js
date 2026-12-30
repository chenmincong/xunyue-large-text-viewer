'use strict';

/**
 * JSON Worker：常驻于单个文档。
 *  1. open      —— 解码、校验（JSON / JSONL）、流式写出格式化后的临时文件，并保留根对象用于树视图
 *  2. children  —— 按需返回某个节点的子节点（懒加载，支持大数组/大对象分页）
 *  3. value     —— 复制节点值（对象/数组截断到 20 万字符）
 *  4. close     —— 释放内存
 */

const fs = require('fs');
const { parentPort } = require('worker_threads');

let root = null;
const nodes = new Map();
let nextNodeId = 1;

const WS = new Set([32, 10, 13, 9]);

function lineColAt(text, pos) {
  let line = 1;
  let last = -1;
  const end = Math.min(pos, text.length);
  for (let i = 0; i < end; i++) {
    if (text.charCodeAt(i) === 10) {
      line++;
      last = i;
    }
  }
  return { line, column: end - last };
}

/** 在 JSON.parse 失败后定位第一个语法错误的位置（仅用于生成友好的行/列提示） */
function locateJsonError(input) {
  const s = input;
  const n = s.length;
  let i = 0;
  let detail = '';
  let failed = false;
  let failPos = 0;
  function ws() {
    while (i < n) {
      const c = s.charCodeAt(i);
      if (c === 32 || c === 10 || c === 13 || c === 9) i++;
      else break;
    }
  }
  function fail(msg) {
    failed = true;
    detail = msg;
    failPos = Math.min(i, n);
    throw new Error('__json_fail__');
  }
  function parseString() {
    i++; // opening quote
    while (i < n) {
      const ch = s.charCodeAt(i);
      if (ch === 34) { i++; return; }
      if (ch === 92) {
        i += 2;
        if (i > n) fail('字符串中的转义序列不完整');
        continue;
      }
      if (ch < 0x20) fail('字符串中包含未转义的控制字符');
      i++;
    }
    fail('字符串未闭合');
  }
  function isDigit(ch) { return ch >= '0' && ch <= '9'; }
  function parseNumber() {
    if (s[i] === '-') i++;
    if (s[i] === '0') i++;
    else if (s[i] >= '1' && s[i] <= '9') { while (i < n && isDigit(s[i])) i++; }
    else fail('数字格式错误');
    if (s[i] === '.') {
      i++;
      if (!isDigit(s[i])) fail('小数点后缺少数字');
      while (i < n && isDigit(s[i])) i++;
    }
    if (s[i] === 'e' || s[i] === 'E') {
      i++;
      if (s[i] === '+' || s[i] === '-') i++;
      if (!isDigit(s[i])) fail('指数部分缺少数字');
      while (i < n && isDigit(s[i])) i++;
    }
  }
  function parseLiteral(word) {
    let k = 0;
    while (k < word.length && i + k < n && s[i + k] === word[k]) k++;
    i += k;
    if (k < word.length) fail('无效的字面量，此处应为 ' + word);
  }
  const MAX_DEPTH = 400;
  function parseValue(depth) {
    ws();
    if (i >= n) fail('意外的文件结尾，缺少值');
    const c = s[i];
    if (c === '{') {
      if (depth + 1 > MAX_DEPTH) fail('嵌套层级过深，无法定位具体错误位置');
      i++;
      parseObject(depth + 1);
    } else if (c === '[') {
      if (depth + 1 > MAX_DEPTH) fail('嵌套层级过深，无法定位具体错误位置');
      i++;
      parseArray(depth + 1);
    } else if (c === '"') {
      parseString();
    } else if (c === '-' || isDigit(c)) {
      parseNumber();
    } else if (c === 't') {
      parseLiteral('true');
    } else if (c === 'f') {
      parseLiteral('false');
    } else if (c === 'n') {
      parseLiteral('null');
    } else {
      fail("此处不应出现 '" + c + "'");
    }
  }
  function parseObject(depth) {
    ws();
    if (s[i] === '}') { i++; return; }
    for (;;) {
      ws();
      if (i >= n) fail('对象未闭合，缺少 }');
      if (s[i] !== '"') fail('对象的键必须是双引号字符串');
      parseString();
      ws();
      if (s[i] !== ':') fail('键后缺少冒号 :');
      i++;
      parseValue(depth);
      ws();
      if (i >= n) fail('对象未闭合，缺少 }');
      if (s[i] === ',') { i++; continue; }
      if (s[i] === '}') { i++; return; }
      fail("对象成员之间缺少逗号，或缺少 '}'");
    }
  }
  function parseArray(depth) {
    ws();
    if (s[i] === ']') { i++; return; }
    for (;;) {
      parseValue(depth);
      ws();
      if (i >= n) fail('数组未闭合，缺少 ]');
      if (s[i] === ',') { i++; continue; }
      if (s[i] === ']') { i++; return; }
      fail("数组元素之间缺少逗号，或缺少 ']'");
    }
  }
  try {
    parseValue(0);
    ws();
    if (i < n) fail('JSON 值之后存在多余内容');
    return null;
  } catch (_) {
    if (failed) return { pos: failPos, detail };
    return null;
  }
}

function jsonError(text, err) {
  const raw = err && err.message ? err.message : String(err);
  const m = /position (\d+)/.exec(raw);
  if (m) {
    const p = Number(m[1]);
    const lc = lineColAt(text, p);
    return `JSON 语法错误（第 ${lc.line} 行，第 ${lc.column} 列）：${raw}`;
  }
  const loc = locateJsonError(text);
  if (loc) {
    const lc = lineColAt(text, loc.pos);
    return `JSON 语法错误（第 ${lc.line} 行，第 ${lc.column} 列）：${loc.detail}`;
  }
  return 'JSON 语法错误：' + raw;
}

/**
 * 保留原始字面量的迭代式格式化器：不重新序列化数字，避免大整数精度丢失。
 */
function formatJsonText(text, outPath) {
  const fd = fs.openSync(outPath, 'w');
  let parts = [];
  let partsLen = 0;
  const indentCache = [''];
  function indent(depth) {
    const d = Math.min(depth, 64);
    while (indentCache.length <= d) indentCache.push(indentCache[indentCache.length - 1] + '  ');
    return indentCache[d];
  }
  function flush() {
    if (!parts.length) return;
    const buf = Buffer.from(parts.join(''), 'utf8');
    let off = 0;
    while (off < buf.length) off += fs.writeSync(fd, buf, off, buf.length - off);
    parts = [];
    partsLen = 0;
  }
  function emit(s) {
    parts.push(s);
    partsLen += s.length;
    if (partsLen >= 1024 * 1024) flush();
  }

  const n = text.length;
  let i = 0;
  let depth = 0;
  let atLineStart = true;

  try {
    while (i < n) {
      let c = text.charCodeAt(i);
      if (WS.has(c)) { i++; continue; }
      if (c === 123 || c === 91) { // { [
        if (atLineStart) emit(indent(depth));
        const closeCode = c === 123 ? 125 : 93;
        const closeCh = c === 123 ? '}' : ']';
        let j = i + 1;
        while (j < n && WS.has(text.charCodeAt(j))) j++;
        if (j < n && text.charCodeAt(j) === closeCode) {
          emit(text[i] + closeCh);
          i = j + 1;
          atLineStart = false;
        } else {
          emit(text[i] + '\n');
          depth++;
          i++;
          atLineStart = true;
        }
      } else if (c === 125 || c === 93) { // } ]
        depth = Math.max(0, depth - 1);
        emit((atLineStart ? '' : '\n') + indent(depth) + text[i]);
        i++;
        atLineStart = false;
      } else if (c === 44) { // ,
        emit(',\n');
        i++;
        atLineStart = true;
      } else if (c === 58) { // :
        emit(': ');
        i++;
        atLineStart = false;
      } else if (c === 34) { // string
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
        if (atLineStart) emit(indent(depth));
        emit(text.slice(i, j));
        i = j;
        atLineStart = false;
      } else { // number / true / false / null
        let j = i + 1;
        while (j < n) {
          const ch = text.charCodeAt(j);
          if (ch === 44 || ch === 58 || ch === 125 || ch === 93 || ch === 32 || ch === 10 || ch === 13 || ch === 9) break;
          j++;
        }
        if (atLineStart) emit(indent(depth));
        emit(text.slice(i, j));
        i = j;
        atLineStart = false;
      }
    }
    flush();
  } finally {
    fs.closeSync(fd);
  }
}

function childCountOf(v) {
  if (Array.isArray(v)) return v.length;
  if (v && typeof v === 'object') return Object.keys(v).length;
  return 0;
}

function typeOf(v) {
  if (v === null) return 'null';
  if (Array.isArray(v)) return 'array';
  return typeof v; // string | number | boolean | object
}

function truncate(str, max) {
  if (str.length <= max) return str;
  return str.slice(0, max) + '…';
}

function describe(id, key, v) {
  const type = typeOf(v);
  const base = { id, key: truncate(String(key), 400), type };
  if (type === 'array') {
    const n = v.length;
    return { ...base, childCount: n, isPrimitive: false, preview: '[ ' + n + ' 项 ]' };
  }
  if (type === 'object') {
    const n = Object.keys(v).length;
    return { ...base, childCount: n, isPrimitive: false, preview: '{ ' + n + ' 项 }' };
  }
  return { ...base, childCount: 0, isPrimitive: true, preview: truncate(JSON.stringify(v), 400) };
}

function handleOpen(msg) {
  const { filePath, encoding, dataStart, kind, prettyPath } = msg;
  try {
    const t0 = Date.now();
    parentPort.postMessage({ type: 'stage', id: msg.id, stage: 'read' });
    let buf = fs.readFileSync(filePath);
    if (dataStart > 0) buf = buf.subarray(dataStart);
    const text = new TextDecoder(encoding || 'utf-8', { fatal: false }).decode(buf);
    buf = null;
    parentPort.postMessage({ type: 'stage', id: msg.id, stage: 'parse' });

    let parsed;
    let formatSource = text;
    if (kind === 'jsonl') {
      const values = [];
      const lines = text.split(/\r?\n/);
      const rawLines = [];
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i].trim();
        if (!line) continue;
        try {
          values.push(JSON.parse(line));
        } catch (e) {
          parentPort.postMessage({
            type: 'reply',
            id: msg.id,
            ok: false,
            valid: false,
            error: `JSONL 第 ${i + 1} 行不是合法 JSON：${e.message}`
          });
          return;
        }
        rawLines.push(line);
      }
      parsed = values;
      formatSource = '[' + rawLines.join(',\n') + ']';
    } else {
      try {
        parsed = JSON.parse(text);
      } catch (e) {
        parentPort.postMessage({ type: 'reply', id: msg.id, ok: false, valid: false, error: jsonError(text, e) });
        return;
      }
    }
    const tParse = Date.now();
    parentPort.postMessage({ type: 'stage', id: msg.id, stage: 'format' });

    formatJsonText(formatSource, prettyPath);
    const tFormat = Date.now();

    // 重新读取格式化文件以确认写盘成功（快速 stat 即可）
    const st = fs.statSync(prettyPath);

    root = parsed;
    nodes.clear();
    nextNodeId = 1;
    nodes.set(0, root);

    parentPort.postMessage({
      type: 'reply',
      id: msg.id,
      ok: true,
      valid: true,
      result: {
        rootType: typeOf(root),
        rootCount: childCountOf(root),
        parseMs: tParse - t0,
        formatMs: tFormat - tParse,
        totalMs: tFormat - t0,
        prettyPath,
        prettyBytes: st.size
      }
    });
  } catch (err) {
    parentPort.postMessage({
      type: 'reply',
      id: msg.id,
      ok: false,
      valid: false,
      error: err && err.message ? err.message : String(err)
    });
  }
}

function handleChildren(msg) {
  const v = nodes.get(msg.nodeId);
  if (v === undefined || v === null || typeof v !== 'object') {
    parentPort.postMessage({ type: 'reply', id: msg.id, ok: true, result: { total: 0, offset: 0, items: [] } });
    return;
  }
  const limit = Math.max(1, Math.min(500, msg.limit || 200));
  const offset = Math.max(0, msg.offset || 0);
  let total = 0;
  const items = [];
  try {
    if (Array.isArray(v)) {
      total = v.length;
      const end = Math.min(total, offset + limit);
      for (let i = offset; i < end; i++) {
        const child = v[i];
        const id = nextNodeId++;
        nodes.set(id, child);
        items.push(describe(id, i, child));
      }
    } else {
      const keys = Object.keys(v);
      total = keys.length;
      const end = Math.min(total, offset + limit);
      for (let i = offset; i < end; i++) {
        const k = keys[i];
        const child = v[k];
        const id = nextNodeId++;
        nodes.set(id, child);
        items.push(describe(id, k, child));
      }
    }
    parentPort.postMessage({ type: 'reply', id: msg.id, ok: true, result: { total, offset, items } });
  } catch (err) {
    parentPort.postMessage({ type: 'reply', id: msg.id, ok: false, error: err.message || String(err) });
  }
}

function handleValue(msg) {
  const v = nodes.get(msg.nodeId);
  if (v === undefined && !nodes.has(msg.nodeId)) {
    parentPort.postMessage({ type: 'reply', id: msg.id, ok: false, error: '节点已失效' });
    return;
  }
  try {
    let text;
    if (v === null || typeof v !== 'object') text = JSON.stringify(v);
    else text = JSON.stringify(v, null, 2);
    let truncated = false;
    if (text.length > 200000) {
      text = text.slice(0, 200000) + '\n…（内容过长，已截断）';
      truncated = true;
    }
    parentPort.postMessage({ type: 'reply', id: msg.id, ok: true, result: { text, truncated } });
  } catch (err) {
    parentPort.postMessage({ type: 'reply', id: msg.id, ok: false, error: err.message || String(err) });
  }
}

parentPort.on('message', (msg) => {
  if (!msg || !msg.type) return;
  if (msg.type === 'open') handleOpen(msg);
  else if (msg.type === 'children') handleChildren(msg);
  else if (msg.type === 'value') handleValue(msg);
  else if (msg.type === 'close') process.exit(0);
});
