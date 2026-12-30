'use strict';

/* 引擎层自动化测试：编码识别 / 行索引 / 行读取 / 全文检索 / JSON 处理 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { Worker } = require('worker_threads');
const iconv = require('iconv-lite');

const { detectFileEncoding, detectNewline, decoderFor } = require('../src/main/engine/encoding');
const { detectFormat } = require('../src/main/engine/formatDetect');
const { fetchLines } = require('../src/main/engine/docReader');

const TMP = path.join(os.tmpdir(), 'xunyue-engine-test');
fs.rmSync(TMP, { recursive: true, force: true });
fs.mkdirSync(TMP, { recursive: true });

function readHead(fd, size) {
  const len = Math.min(size, 512 * 1024);
  const b = Buffer.allocUnsafe(len);
  let off = 0;
  while (off < len) {
    const n = fs.readSync(fd, b, off, len - off, off);
    if (n <= 0) break;
    off += n;
  }
  return b.subarray(0, off);
}

function openDoc(filePath, forced = null) {
  const fd = fs.openSync(filePath, 'r');
  const size = fs.statSync(filePath).size;
  const { head, det } = detectFileEncoding(fd, size, forced);
  const nl = detectNewline(head, det.encoding, det.dataStart);
  const is16 = det.encoding === 'utf-16le' || det.encoding === 'utf-16be';
  let dataSize = size - det.dataStart;
  if (is16 && dataSize % 2 === 1) dataSize -= 1;
  const doc = {
    id: 't', path: filePath, fd, size, dataStart: det.dataStart, dataSize,
    encoding: det.encoding, confidence: det.confidence, newline: nl.newline, term: nl.term,
    decoder: decoderFor(det.encoding), checkpoints: null, interval: 256, lineCount: 0, indexed: false,
    formatId: null, formatLabel: null, autoBreakMode: null
  };
  try {
    const headEnd = Math.min(head.length, det.dataStart + 512 * 1024);
    const sample = doc.decoder.decode(head.subarray(det.dataStart, headEnd));
    const fi = detectFormat(path.extname(filePath).toLowerCase(), sample, size === head.length);
    doc.formatId = fi.formatId;
    doc.formatLabel = fi.formatLabel;
    doc.autoBreakMode = fi.autoBreakMode;
  } catch (_) { /* ignore */ }
  return new Promise((resolve, reject) => {
    const w = new Worker(path.join(__dirname, '..', 'src/main/engine/indexWorker.js'), {
      workerData: { filePath, dataStart: doc.dataStart, dataSize, encoding: doc.encoding, term: doc.term }
    });
    w.on('message', (m) => {
      if (m.type === 'done') {
        doc.checkpoints = m.checkpoints; doc.interval = m.interval; doc.lineCount = m.lineCount; doc.indexed = true;
        w.terminate();
        resolve(doc);
      } else if (m.type === 'error') reject(new Error(m.message));
    });
    w.on('error', reject);
  });
}

function search(doc, query, options = {}, maxHits = 20000) {
  return new Promise((resolve, reject) => {
    const w = new Worker(path.join(__dirname, '..', 'src/main/engine/searchWorker.js'), {
      workerData: {
        filePath: doc.path, dataStart: doc.dataStart, dataSize: doc.dataSize, encoding: doc.encoding,
        term: doc.term, query, options, maxHits
      }
    });
    w.on('message', (m) => {
      if (m.type === 'done') { w.terminate(); resolve(m); }
      else if (m.type === 'error') { w.terminate(); reject(new Error(m.message)); }
    });
    w.on('error', reject);
  });
}

function runBreak(doc, mode, outPath) {
  return new Promise((resolve, reject) => {
    const w = new Worker(path.join(__dirname, '..', 'src/main/engine/breakWorker.js'), {
      workerData: { filePath: doc.path, encoding: doc.encoding, dataStart: doc.dataStart, mode, outPath, wrapCols: 160 }
    });
    w.on('message', (m) => {
      if (m.type === 'done') { w.terminate(); resolve(m); }
      else if (m.type === 'error') { w.terminate(); reject(new Error(m.message)); }
    });
    w.on('error', reject);
  });
}

function jsonWorker() {
  const w = new Worker(path.join(__dirname, '..', 'src/main/engine/jsonWorker.js'));
  let seq = 0;
  const pending = new Map();
  const replies = [];
  w.on('message', (m) => {
    if (m.type === 'reply') {
      const p = pending.get(m.id);
      if (p) { pending.delete(m.id); p(m); }
    } else replies.push(m);
  });
  return {
    worker: w,
    request(payload) {
      return new Promise((resolve) => {
        const id = ++seq;
        pending.set(id, resolve);
        w.postMessage(Object.assign({ id }, payload));
      });
    },
    close() { w.terminate(); }
  };
}

let passed = 0;
async function test(name, fn) {
  try {
    await fn();
    passed++;
    console.log('  PASS  ' + name);
  } catch (err) {
    console.error('  FAIL  ' + name);
    console.error(err && err.stack ? err.stack : err);
    process.exitCode = 1;
  }
}

(async () => {
  console.log('== 编码识别与解码 ==');

  const sampleLines = [
    '第一行：中文内容不能乱码，标点符号，。！？',
    'Hello World 混合 English 与中文',
    '关键字：迅阅大文本查看器',
    '最后一行 no-newline-end'
  ];
  const textLF = sampleLines.join('\n') + '\n';
  const textCRLF = sampleLines.join('\r\n') + '\r\n';

  const files = {
    utf8: { buf: Buffer.from(textLF, 'utf8'), enc: 'utf-8', newline: 'LF' },
    utf8bom: { buf: Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(textCRLF, 'utf8')]), enc: 'utf-8', newline: 'CRLF' },
    gbk: { buf: iconv.encode(textCRLF, 'gbk'), enc: 'gb18030', newline: 'CRLF' },
    utf16le: { buf: Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(textCRLF, 'utf16le')]), enc: 'utf-16le', newline: 'CRLF' },
    utf16be: { buf: Buffer.from(iconv.encode(textLF, 'utf16be')), enc: 'utf-16be', newline: 'LF' },
    big5: {
      buf: iconv.encode('繁體中文測試，這是一個大文字檢視器。\r\n第二行：搜尋關鍵字與中文標點。\r\nHello 世界\r\n', 'big5'),
      enc: 'big5', newline: 'CRLF'
    }
  };

  for (const [key, item] of Object.entries(files)) {
    await test('识别并读取 ' + key, async () => {
      const p = path.join(TMP, key + '.txt');
      fs.writeFileSync(p, item.buf);
      const doc = await openDoc(p);
      assert.strictEqual(doc.encoding, item.enc, 'encoding mismatch');
      assert.strictEqual(doc.newline, item.newline, 'newline mismatch');
      const lines = fetchLines(doc, 0, 10);
      if (key === 'big5') {
        assert.strictEqual(lines[0].text, '繁體中文測試，這是一個大文字檢視器。');
        assert.strictEqual(lines[1].text, '第二行：搜尋關鍵字與中文標點。');
        assert.strictEqual(lines[2].text, 'Hello 世界');
        assert.strictEqual(lines[3].text, '');
      } else if (key === 'utf16be') {
        sampleLines.forEach((s, i) => assert.strictEqual(lines[i].text, s));
        assert.strictEqual(lines.length, 5);
        assert.strictEqual(lines[4].text, '');
      } else {
        sampleLines.forEach((s, i) => assert.strictEqual(lines[i].text, s));
        assert.strictEqual(lines.length, sampleLines.length + 1);
        assert.strictEqual(lines[lines.length - 1].text, '');
      }
      fs.closeSync(doc.fd);
    });
  }

  // ---------------- 索引与跨检查点读取 ----------------
  console.log('== 行索引与读取 ==');
  const manyLines = [];
  for (let i = 0; i < 5000; i++) {
    manyLines.push(`第 ${i} 行 内容 line-${i} 数值=${i * 7} ` + (i % 10 === 0 ? '关键字 TargetWord' : '普通文本'));
  }
  const bigText = manyLines.join('\n') + '\n';
  const manyPath = path.join(TMP, 'many-utf8.txt');
  fs.writeFileSync(manyPath, manyText(bigText));

  function manyText(s) { return Buffer.from(s, 'utf8'); }

  let manyDoc;
  await test('5000 行 UTF-8 索引与行数（含末尾空行）', async () => {
    manyDoc = await openDoc(manyPath);
    assert.strictEqual(manyDoc.lineCount, 5001);
    const l = fetchLines(manyDoc, 4999, 5);
    assert.strictEqual(l[0].text, manyLines[4999]);
    assert.strictEqual(l[1].text, '');
    assert.strictEqual(l.length, 2);
    const mid = fetchLines(manyDoc, 777, 3);
    assert.deepStrictEqual(mid.map((x) => x.text), [manyLines[777], manyLines[778], manyLines[779]]);
  });

  await test('无结尾换行文件的行数', async () => {
    const p = path.join(TMP, 'noeol.txt');
    fs.writeFileSync(p, 'a\nb\nc');
    const d = await openDoc(p);
    assert.strictEqual(d.lineCount, 3);
    assert.deepStrictEqual(fetchLines(d, 0, 5).map((x) => x.text), ['a', 'b', 'c']);
    fs.closeSync(d.fd);
  });

  await test('CR-only 换行', async () => {
    const p = path.join(TMP, 'cr.txt');
    fs.writeFileSync(p, '甲\r乙\r丙');
    const d = await openDoc(p);
    assert.strictEqual(d.newline, 'CR');
    assert.deepStrictEqual(fetchLines(d, 0, 5).map((x) => x.text), ['甲', '乙', '丙']);
    const res = await search(d, '乙', {});
    assert.strictEqual(res.total, 1);
    assert.strictEqual(res.hits[0].line, 1);
    fs.closeSync(d.fd);
  });

  // ---------------- 搜索 ----------------
  console.log('== 全文检索 ==');
  await test('UTF-8 中文关键字（区分大小写）', async () => {
    const res = await search(manyDoc, '关键字', { caseSensitive: true });
    assert.strictEqual(res.total, 500);
    assert.strictEqual(res.hits.length, 500);
    assert.strictEqual(res.hits[0].line, 0);
    assert.strictEqual(res.hits[0].column, manyLines[0].indexOf('关键字') + 1);
    assert.strictEqual(res.hits[1].line, 10);
    assert.ok(res.hits[0].preview.includes('关键字'));
    assert.strictEqual(res.hits[1].preview.indexOf('关键字'), res.hits[1].previewMatchStart);
  });

  await test('UTF-8 英文忽略大小写', async () => {
    const res = await search(manyDoc, 'targetword', { caseSensitive: false });
    assert.strictEqual(res.total, 500);
    const res2 = await search(manyDoc, 'targetword', { caseSensitive: true });
    assert.strictEqual(res2.total, 0);
  });

  await test('整词匹配', async () => {
    const p = path.join(TMP, 'word.txt');
    fs.writeFileSync(p, 'cat category cat_x cat. 猫cat猫\n');
    const d = await openDoc(p);
    const res = await search(d, 'cat', { wholeWord: true, caseSensitive: true });
    assert.strictEqual(res.total, 3); // cat, cat. , 猫cat猫（中文不是 ASCII 单词字符）
    const res2 = await search(d, 'cat', { wholeWord: true, caseSensitive: true });
    assert.ok(res2.hits.length === 3);
    fs.closeSync(d.fd);
  });

  await test('正则搜索与行号/列号', async () => {
    const res = await search(manyDoc, 'line-(12|99)\\b', { regex: true, caseSensitive: true });
    assert.strictEqual(res.total, 2);
    assert.strictEqual(res.hits[0].line, 12);
    assert.strictEqual(res.hits[1].line, 99);
    const line = fetchLines(manyDoc, 12, 1)[0].text;
    assert.strictEqual(line.slice(res.hits[0].column - 1, res.hits[0].column - 1 + 7), 'line-12');
  });

  await test('无效正则返回错误', async () => {
    let failed = false;
    try { await search(manyDoc, '([a-z', { regex: true }); } catch (e) { failed = /正则表达式无效/.test(e.message); }
    assert.ok(failed);
  });

  await test('命中数量上限与总数统计', async () => {
    const res = await search(manyDoc, '行', {}, 100);
    assert.strictEqual(res.total, 5000);
    assert.strictEqual(res.hits.length, 100);
    assert.strictEqual(res.truncated, true);
  });

  await test('GBK 中文搜索（字节路径）', async () => {
    const p = path.join(TMP, 'gbk-search.txt');
    fs.writeFileSync(p, iconv.encode('苹果 Apple 香蕉\r\n苹果派 apple pie\r\n橘子 orange\r\n', 'gbk'));
    const d = await openDoc(p);
    let r = await search(d, '苹果', {});
    assert.strictEqual(r.total, 2);
    assert.strictEqual(r.hits[0].line, 0);
    assert.strictEqual(r.hits[1].line, 1);
    // 忽略大小写 + ASCII 字母，走解码 + 正则路径
    r = await search(d, 'apple', { caseSensitive: false });
    assert.strictEqual(r.total, 2);
    assert.ok(r.hits[0].preview.includes('Apple'));
    r = await search(d, 'orange', { caseSensitive: true });
    assert.strictEqual(r.total, 1);
    assert.strictEqual(r.hits[0].line, 2);
    const line = fetchLines(d, 1, 1)[0].text;
    assert.strictEqual(line, '苹果派 apple pie');
    fs.closeSync(d.fd);
  });

  await test('UTF-16 LE 搜索（字面量与正则）', async () => {
    const p = path.join(TMP, 'u16-search.txt');
    fs.writeFileSync(p, Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('第一行 Hello 世界\r\n第二行 hello 迅阅\r\n第三行 HELLO 再见\r\n', 'utf16le')]));
    const d = await openDoc(p);
    let r = await search(d, '迅阅', {});
    assert.strictEqual(r.total, 1);
    assert.strictEqual(r.hits[0].line, 1);
    assert.ok(r.hits[0].preview.includes('迅阅'));
    r = await search(d, 'hello', { caseSensitive: false });
    assert.strictEqual(r.total, 3);
    r = await search(d, 'hello', { caseSensitive: true });
    assert.strictEqual(r.total, 1);
    assert.strictEqual(r.hits[0].line, 1);
    r = await search(d, '第[一二三]行', { regex: true });
    assert.strictEqual(r.total, 3);
    assert.strictEqual(r.hits[2].line, 2);
    fs.closeSync(d.fd);
  });

  await test('超长单行：定位窗口返回匹配附近文本', async () => {
    const p = path.join(TMP, 'longline.txt');
    const filler = '这是一段很长的填充文字用于测试超长行定位。';
    const huge = filler.repeat(800) + '【关键命中词】' + filler.repeat(900);
    fs.writeFileSync(p, '短行\n' + huge + '\n结尾行\n');
    const d = await openDoc(p);
    const r = await search(d, '关键命中词', {});
    assert.strictEqual(r.total, 1);
    assert.strictEqual(r.hits[0].line, 1);
    assert.ok(r.hits[0].preview.includes('关键命中词'));
    const hit = r.hits[0];
    const lines = fetchLines(d, 1, 1, { byteOffset: hit.byteOffset, byteLength: hit.byteLength });
    const ln = lines[0];
    assert.ok(ln.truncatedStart && ln.truncatedEnd);
    assert.strictEqual(ln.text.slice(ln.matchStart, ln.matchStart + ln.matchLength), '关键命中词');
    assert.ok(ln.text.length < 4000);
    // 不带 focus 时截断到 12000 字节
    const plain = fetchLines(d, 1, 1)[0];
    assert.strictEqual(plain.truncatedStart, false);
    assert.strictEqual(plain.truncatedEnd, true);
    assert.ok(Buffer.byteLength(plain.text, 'utf8') <= 12000);
    fs.closeSync(d.fd);
  });

  // ---------------- 跨分块边界（8MB）----------------
  await test('跨 8MB 分块边界的命中不漏不重', async () => {
    const p = path.join(TMP, 'chunk-boundary.txt');
    const unit = '0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ中文填充';
    const line = unit.repeat(400); // 每行约 2.4 万字节
    // 构造约 9MB 的文本，并在分块边界附近放关键字
    const target = 'CROSS_BOUNDARY_关键词';
    const lines = [];
    let approx = 0;
    let idx = 0;
    while (approx < 8 * 1024 * 1024 - 3000) {
      const s = line + '#' + idx;
      lines.push(s);
      approx += Buffer.byteLength(s, 'utf8') + 1;
      idx++;
    }
    const boundaryLine = 'A'.repeat(2000) + target + 'B'.repeat(2000);
    lines.push(boundaryLine);
    lines.push('C'.repeat(400) + target + 'D'.repeat(300));
    fs.writeFileSync(p, lines.join('\n') + '\n');
    const d = await openDoc(p);
    const r = await search(d, target, {});
    assert.strictEqual(r.total, 2, 'total');
    assert.strictEqual(r.hits.length, 2);
    for (const h of r.hits) {
      const l = fetchLines(d, h.line, 1)[0];
      assert.strictEqual(l.text.slice(l.matchStart ?? l.text.indexOf(target), (l.matchStart ?? l.text.indexOf(target)) + target.length), target);
    }
    // UTF-16 跨块
    const p16 = path.join(TMP, 'chunk-boundary-u16.txt');
    fs.writeFileSync(p16, Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(lines.join('\r\n') + '\r\n', 'utf16le')]));
    const d16 = await openDoc(p16);
    const r16 = await search(d16, target, {});
    assert.strictEqual(r16.total, 2, 'utf16 total');
    const rg = await search(d16, 'CROSS_BOUNDARY_关[键]词', { regex: true });
    assert.strictEqual(rg.total, 2, 'utf16 regex total');
    fs.closeSync(d.fd); fs.closeSync(d16.fd); fs.rmSync(p); fs.rmSync(p16);
  });

  // ---------------- 精确跨块边界与 Unicode 边界用例 ----------------
  console.log('== 分块边界与 Unicode 边界 ==');
  const CHUNK = 8 * 1024 * 1024;

  await test('UTF-8：字面量 / 忽略大小写 / 正则 恰好跨越 8MB 分块边界', async () => {
    const target = 'CROSS_AbCdEf_中文关键词_END';
    const pre = Buffer.alloc(CHUNK - 7, 0x61); // 'a'
    const mid = Buffer.from('xx ' + target + ' yy\n', 'utf8');
    const body = Buffer.from('zz ' + target + ' zz\n', 'utf8');
    const p = path.join(TMP, 'boundary-utf8.txt');
    fs.writeFileSync(p, Buffer.concat([pre, mid, body]));
    const d = await openDoc(p);
    let r = await search(d, target, { caseSensitive: true });
    assert.strictEqual(r.total, 2);
    assert.strictEqual(r.hits.length, 2);
    assert.strictEqual(r.hits[0].byteOffset, CHUNK - 7 + 3);
    assert.strictEqual(r.hits[0].line, 0);
    assert.strictEqual(r.hits[1].line, 1);
    r = await search(d, 'cross_abcdef_中文关键词_end', { caseSensitive: false });
    assert.strictEqual(r.total, 2, 'fold');
    r = await search(d, 'CROSS_[A-Za-z]+_中文关键词_END', { regex: true, caseSensitive: true });
    assert.strictEqual(r.total, 2, 'regex');
    // 验证定位窗口
    const h = r.hits[0];
    const ln = fetchLines(d, h.line, 1, { byteOffset: h.byteOffset, byteLength: h.byteLength })[0];
    assert.strictEqual(ln.text.slice(ln.matchStart, ln.matchStart + ln.matchLength), target);
    fs.closeSync(d.fd); fs.rmSync(p);
  });

  await test('GBK：字面量 / 忽略大小写 / 正则 恰好跨越 8MB 分块边界', async () => {
    const target = 'CROSS_AbCdEf_中文关键词_END';
    const pre = Buffer.alloc(CHUNK - 9, 0x61);
    const mid = iconv.encode('xx ' + target + ' yy\n', 'gbk');
    const body = iconv.encode('zz ' + target + ' zz\n', 'gbk');
    const p = path.join(TMP, 'boundary-gbk.txt');
    fs.writeFileSync(p, Buffer.concat([pre, mid, body]));
    const d = await openDoc(p);
    assert.strictEqual(d.encoding, 'gb18030');
    let r = await search(d, target, { caseSensitive: true });
    assert.strictEqual(r.total, 2, 'literal');
    assert.strictEqual(r.hits[0].byteOffset, CHUNK - 9 + 3);
    r = await search(d, 'cross_abcdef_中文关键词_end', { caseSensitive: false });
    assert.strictEqual(r.total, 2, 'fold');
    r = await search(d, 'CROSS_[A-Za-z]+_中文关键词_END', { regex: true, caseSensitive: true });
    assert.strictEqual(r.total, 2, 'regex');
    const h = r.hits[0];
    const ln = fetchLines(d, h.line, 1, { byteOffset: h.byteOffset, byteLength: h.byteLength })[0];
    assert.strictEqual(ln.text.slice(ln.matchStart, ln.matchStart + ln.matchLength), target);
    fs.closeSync(d.fd); fs.rmSync(p);
  });

  await test('UTF-16 LE：字面量 / 忽略大小写 / 正则 恰好跨越 8MB 分块边界', async () => {
    const target = 'CROSS_AbCdEf_中文关键词_END';
    const unitCount = CHUNK / 2 - 5;
    const body = 'a'.repeat(unitCount) + 'xx ' + target + ' yy\nzz ' + target + ' zz\n';
    const p = path.join(TMP, 'boundary-u16.txt');
    fs.writeFileSync(p, Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(body, 'utf16le')]));
    const d = await openDoc(p);
    assert.strictEqual(d.encoding, 'utf-16le');
    let r = await search(d, target, { caseSensitive: true });
    assert.strictEqual(r.total, 2, 'literal');
    assert.strictEqual(r.hits[0].line, 0);
    assert.strictEqual(r.hits[0].byteOffset, (unitCount + 3) * 2);
    r = await search(d, 'cross_abcdef_中文关键词_end', { caseSensitive: false });
    assert.strictEqual(r.total, 2, 'fold');
    r = await search(d, 'CROSS_[A-Za-z]+_中文关键词_END', { regex: true, caseSensitive: true });
    assert.strictEqual(r.total, 2, 'regex');
    const h = r.hits[0];
    const ln = fetchLines(d, h.line, 1, { byteOffset: h.byteOffset, byteLength: h.byteLength })[0];
    assert.strictEqual(ln.text.slice(ln.matchStart, ln.matchStart + ln.matchLength), target);
    fs.closeSync(d.fd); fs.rmSync(p);
  });

  await test('Emoji / 增补平面字符的命中与定位', async () => {
    const p = path.join(TMP, 'emoji.txt');
    fs.writeFileSync(p, '第一行 emoji 😀 与 𠀀 测试\n第二行 😀😀 end\n');
    const d = await openDoc(p);
    let r = await search(d, '😀', {});
    assert.strictEqual(r.total, 3);
    assert.strictEqual(r.hits[0].line, 0);
    assert.strictEqual(r.hits[1].line, 1);
    for (const h of r.hits) {
      const ln = fetchLines(d, h.line, 1, { byteOffset: h.byteOffset, byteLength: h.byteLength })[0];
      assert.strictEqual(ln.text.slice(ln.matchStart, ln.matchStart + ln.matchLength), '😀');
    }
    r = await search(d, '𠀀', {});
    assert.strictEqual(r.total, 1);
    const ln = fetchLines(d, 0, 1, { byteOffset: r.hits[0].byteOffset, byteLength: r.hits[0].byteLength })[0];
    assert.strictEqual(ln.text.slice(ln.matchStart, ln.matchStart + ln.matchLength), '𠀀');
    r = await search(d, '😀\\s*与', { regex: true });
    assert.strictEqual(r.total, 1);
    fs.closeSync(d.fd); fs.rmSync(p);
  });

  // ---------------- 格式自动识别与自动分行 ----------------
  console.log('== 格式识别与自动分行 ==');
  await test('格式识别：扩展名 + 内容嗅探', async () => {
    const cases = [
      ['.json', '{"a":1}', true, 'json', 'json', null],
      ['.jsonl', '{"a":1}\n{"a":2}\n', true, 'jsonl', 'jsonl', null],
      ['.txt', '{"名称":"迅阅","列表":[1,2,3]}', true, 'json', 'json', null],
      ['.txt', '{\n  "名称": "迅阅",\n  "版本": 1\n}\n', true, 'json', 'json', null],
      ['.dat', '{"k":"v"}', true, 'json', 'json', null],
      ['.log', '[2026-12-30 08:00:00] [INFO] 启动成功\n[2026-12-30 08:00:01] [ERROR] 失败\n', true, 'log', null, null],
      ['.txt', '2026-12-30 08:00:00.000 [INFO] 订单服务 第0条记录\n2026-12-30 08:00:01.000 [WARN] 订单服务 第1条记录\n', true, 'log', null, null],
      ['.txt', '{"id":1,"name":"甲"}\n{"id":2,"name":"乙"}\n{"id":3,"name":"丙"}\n', true, 'jsonl', 'jsonl', null],
      ['.log', '{"id":1}\n{"id":2}\n', true, 'jsonl', 'jsonl', null],
      ['.xml', '<root><a>1</a></root>', true, 'xml', null, 'xml'],
      ['.html', '<!DOCTYPE html><html><body><div>hi</div></body></html>', true, 'html', null, 'xml'],
      ['.txt', '<?xml version="1.0"?><cfg><k>v</k></cfg>', true, 'xml', null, 'xml'],
      ['.txt', '<div><p>Hello</p></div>', true, 'html', null, 'xml'],
      ['.csv', 'a,b,c\n1,2,3\n4,5,6\n', true, 'csv', null, null],
      ['.tsv', 'a\tb\n1\t2\n3\t4\n', true, 'tsv', null, null],
      ['.dat', 'name,age,city\nAlice,30,Beijing\nBob,25,Shanghai\nCara,28,Shenzhen\n', true, 'csv', null, null],
      ['.yaml', 'name: 迅阅\nversion: 1.0\n', true, 'yaml', null, null],
      ['.ini', '[app]\nname=xunyue\n', true, 'ini', null, null],
      ['.md', '# 标题\n内容\n', true, 'md', null, null],
      ['.sql', 'SELECT * FROM t;\n', true, 'sql', null, null],
      ['.js', 'const a = 1;\n', true, 'code', null, null],
      ['.py', 'print("中文")\n', true, 'code', null, null],
      ['.txt', '第一行\n第二行\n第三行\n', true, 'text', null, null],
      ['.txt', 'x'.repeat(500) + '\n', true, 'text', null, 'wrap'],
      ['.dat', '普通未知格式内容\n第二行\n', true, 'unknown', null, 'wrap'],
      ['.xyz', '1,2,3,4,5,'.repeat(40), true, 'unknown', null, 'wrap'],
      ['', '未知格式无扩展名但每行都不长\n第二行\n', true, 'text', null, null],
      ['', '{"a":1}', true, 'json', 'json', null]
    ];
    for (const [ext, text, full, formatId, jsonKind, autoBreakMode] of cases) {
      const r = detectFormat(ext, text, full);
      assert.strictEqual(r.formatId, formatId, 'formatId for ' + ext + ' / ' + text.slice(0, 20));
      assert.strictEqual(r.jsonKind, jsonKind, 'jsonKind for ' + ext + ' / ' + text.slice(0, 20));
      assert.strictEqual(r.autoBreakMode, autoBreakMode, 'autoBreakMode for ' + ext + ' / ' + text.slice(0, 20));
      assert.ok(r.formatLabel && r.formatLabel.length > 0);
    }
    // 超大日志（仅头部样本、非 fullText）不能被误判为 JSON
    const bigLog = '[2026-12-30 08:00:00.000] [INFO] 启动\n' + 'x'.repeat(100) + '\n';
    assert.strictEqual(detectFormat('.log', bigLog, false).jsonKind, null);
    assert.strictEqual(detectFormat('.log', bigLog, false).formatId, 'log');
    // 超大 JSON（仅头部样本）仍识别为 JSON
    const bigJsonHead = '{"meta":{"title":"x"},"items":[1,2,3';
    assert.strictEqual(detectFormat('.txt', bigJsonHead, false).jsonKind, 'json');
    assert.strictEqual(detectFormat('.dat', bigJsonHead, false).jsonKind, 'json');
  });

  await test('XML / HTML 自动排版（标签逐行、缩进、script 原样）', async () => {
    const p = path.join(TMP, 'sample.xml');
    const src = '<?xml version="1.0" encoding="UTF-8"?><root><a id="1">Hello <b>世界</b>!</a><br/><script>if (a < b) { x(); }</script><!-- c --></root>';
    fs.writeFileSync(p, src);
    const d = await openDoc(p);
    const out = path.join(TMP, 'sample.xml.lines.txt');
    const res = await runBreak(d, 'xml', out);
    assert.ok(res.outBytes > 0);
    const expected = [
      '<?xml version="1.0" encoding="UTF-8"?>',
      '<root>',
      '  <a id="1">',
      '    Hello',
      '    <b>',
      '      世界',
      '    </b>',
      '    !',
      '  </a>',
      '  <br/>',
      '  <script>',
      '    if (a < b) { x(); }',
      '  </script>',
      '  <!-- c -->',
      '</root>'
    ].join('\n') + '\n';
    assert.strictEqual(fs.readFileSync(out, 'utf8'), expected);
    fs.closeSync(d.fd); fs.rmSync(p);
  });

  await test('HTML 空元素（img/br/meta）不破坏缩进', async () => {
    const p = path.join(TMP, 'sample.html');
    fs.writeFileSync(p, '<!DOCTYPE html><html><head><meta charset="utf-8"><title>标题</title></head><body><img src="a.png"><div>内容</div></body></html>');
    const d = await openDoc(p);
    assert.strictEqual(d.formatId, 'html');
    const out = path.join(TMP, 'sample.html.lines.txt');
    await runBreak(d, 'xml', out);
    const expected = [
      '<!DOCTYPE html>',
      '<html>',
      '  <head>',
      '    <meta charset="utf-8">',
      '    <title>',
      '      标题',
      '    </title>',
      '  </head>',
      '  <body>',
      '    <img src="a.png">',
      '    <div>',
      '      内容',
      '    </div>',
      '  </body>',
      '</html>'
    ].join('\n') + '\n';
    assert.strictEqual(fs.readFileSync(out, 'utf8'), expected);
    fs.closeSync(d.fd); fs.rmSync(p);
  });

  await test('自动分行：英文逗号长行优先在分隔符断行且不丢内容', async () => {
    const p = path.join(TMP, 'longline.dat');
    const parts = [];
    for (let i = 0; i < 90; i++) parts.push('field' + String(i).padStart(2, '0') + '=' + '值'.repeat(3));
    const longLine = parts.join(',');
    const text = '第一行很短\n' + longLine + '\n结尾\n';
    fs.writeFileSync(p, text);
    const d = await openDoc(p);
    assert.strictEqual(d.formatId, 'unknown');
    assert.strictEqual(d.autoBreakMode, 'wrap');
    const out = path.join(TMP, 'longline.lines.txt');
    const res = await runBreak(d, 'wrap', out);
    assert.ok(res.wrappedLines >= 1);
    const lines = fs.readFileSync(out, 'utf8').split('\n');
    assert.strictEqual(lines[0], '第一行很短');
    assert.strictEqual(lines[lines.length - 2], '结尾');
    let maxLen = 0;
    for (const l of lines) maxLen = Math.max(maxLen, l.length);
    assert.ok(maxLen <= 160, 'max line length ' + maxLen);
    // 去掉换行后应还原为原始内容（仅在换行点可能去掉空白，本样例无空白）
    const joined = lines.join('');
    assert.strictEqual(joined, text.replace(/\n/g, ''));
    // 大多数断行应落在逗号后
    let commaBreaks = 0;
    let totalBreaks = 0;
    for (let i = 1; i < lines.length - 1; i++) {
      if (!lines[i - 1].startsWith('field')) continue;
      totalBreaks++;
      if (lines[i - 1].endsWith(',')) commaBreaks++;
    }
    assert.ok(totalBreaks >= 2 && commaBreaks / totalBreaks >= 0.8, 'comma breaks ' + commaBreaks + '/' + totalBreaks);
    fs.closeSync(d.fd); fs.rmSync(p);
  });

  await test('自动分行：连续无分隔符长行硬折行；GBK 中文正常解码', async () => {
    const p = path.join(TMP, 'longline-gbk.dat');
    const blob = '春风又绿江南岸明月何时照我还大文本查看器中文编码测试数据'.repeat(16); // 约 450 字
    fs.writeFileSync(p, iconv.encode('前缀\n' + blob + '\n后缀\n', 'gbk'));
    const d = await openDoc(p);
    assert.strictEqual(d.encoding, 'gb18030');
    const out = path.join(TMP, 'longline-gbk.lines.txt');
    const res = await runBreak(d, 'wrap', out);
    const lines = fs.readFileSync(out, 'utf8').split('\n');
    assert.strictEqual(lines[0], '前缀');
    assert.strictEqual(lines[lines.length - 2], '后缀');
    const wrapped = lines.slice(1, lines.length - 2);
    assert.ok(wrapped.length >= 3);
    for (const l of wrapped) assert.ok(l.length <= 160, 'line len ' + l.length);
    assert.strictEqual(wrapped.join(''), blob);
    assert.ok(res.wrappedLines >= 1);
    fs.closeSync(d.fd); fs.rmSync(p);
  });

  // ---------------- JSON ----------------
  console.log('== JSON 处理 ==');
  await test('JSON 校验、格式化与树结构（保留大整数）', async () => {
    const p = path.join(TMP, 'sample.json');
    const raw = '{"name":"迅阅","big":123456789012345678901234567890,"ok":true,"nil":null,"emptyObj":{},"emptyArr":[],"arr":[1,"二",{"k":"v"},[true,false]],"nested":{"a":{"b":{"c":"深层"}},"中文键":"值"}}';
    fs.writeFileSync(p, raw);
    const d = await openDoc(p);
    const jw = jsonWorker();
    const prettyPath = path.join(TMP, 'sample.pretty.json');
    const res = await jw.request({ type: 'open', filePath: p, encoding: d.encoding, dataStart: d.dataStart, kind: 'json', prettyPath });
    assert.strictEqual(res.ok, true, res.error);
    assert.strictEqual(res.result.rootType, 'object');
    assert.strictEqual(res.result.rootCount, 8);
    const prettyText = fs.readFileSync(prettyPath, 'utf8');
    assert.ok(prettyText.includes('"big": 123456789012345678901234567890'), '大整数必须原样保留');
    const parsedBack = JSON.parse(prettyText);
    assert.strictEqual(parsedBack.name, '迅阅');
    assert.strictEqual(parsedBack.nested['中文键'], '值');
    assert.ok(prettyText.split('\n').length > 15);
    const rootChildren = await jw.request({ type: 'children', nodeId: 0, offset: 0, limit: 100 });
    assert.strictEqual(rootChildren.result.total, 8);
    const arrNode = rootChildren.result.items.find((x) => x.key === 'arr');
    assert.strictEqual(arrNode.type, 'array');
    assert.strictEqual(arrNode.childCount, 4);
    const arrKids = await jw.request({ type: 'children', nodeId: arrNode.id, offset: 0, limit: 2 });
    assert.strictEqual(arrKids.result.total, 4);
    assert.strictEqual(arrKids.result.items.length, 2);
    const objNode = rootChildren.result.items.find((x) => x.key === 'nested');
    const val = await jw.request({ type: 'value', nodeId: objNode.id });
    assert.ok(val.result.text.includes('深层'));
    const page2 = await jw.request({ type: 'children', nodeId: 0, offset: 6, limit: 10 });
    assert.strictEqual(page2.result.items.length, 2);
    jw.close(); fs.closeSync(d.fd);
  });

  await test('JSON 格式化缩进严格正确（嵌套结构逐行闭合）', async () => {
    const p = path.join(TMP, 'pretty-shape.json');
    const src = '{"a":1,"b":[1,{"c":2},[]],"d":{"e":{"f":true}}}';
    fs.writeFileSync(p, src);
    const d = await openDoc(p);
    const jw = jsonWorker();
    const out = path.join(TMP, 'pretty-shape.out.json');
    const res = await jw.request({ type: 'open', filePath: p, encoding: d.encoding, dataStart: d.dataStart, kind: 'json', prettyPath: out });
    assert.strictEqual(res.ok, true, res.error);
    const expected = [
      '{',
      '  "a": 1,',
      '  "b": [',
      '    1,',
      '    {',
      '      "c": 2',
      '    },',
      '    []',
      '  ],',
      '  "d": {',
      '    "e": {',
      '      "f": true',
      '    }',
      '  }',
      '}'
    ].join('\n');
    assert.strictEqual(fs.readFileSync(out, 'utf8'), expected);
    jw.close(); fs.closeSync(d.fd);
  });

  await test('JSON 语法错误定位', async () => {
    const p = path.join(TMP, 'bad.json');
    fs.writeFileSync(p, '{\n  "a": 1,\n  "b": }\n}');
    const d = await openDoc(p);
    const jw = jsonWorker();
    const res = await jw.request({ type: 'open', filePath: p, encoding: d.encoding, dataStart: d.dataStart, kind: 'json', prettyPath: path.join(TMP, 'bad.pretty.json') });
    assert.strictEqual(res.ok, false);
    assert.strictEqual(res.valid, false);
    assert.ok(/第 3 行/.test(res.error), res.error);
    jw.close(); fs.closeSync(d.fd);
  });

  await test('JSONL 解析与格式化', async () => {
    const p = path.join(TMP, 'lines.jsonl');
    fs.writeFileSync(p, '{"id":1,"名称":"甲"}\r\n{"id":2,"名称":"乙"}\n\n{"id":3,"名称":"丙"}\n');
    const d = await openDoc(p);
    const jw = jsonWorker();
    const prettyPath = path.join(TMP, 'lines.pretty.json');
    const res = await jw.request({ type: 'open', filePath: p, encoding: d.encoding, dataStart: d.dataStart, kind: 'jsonl', prettyPath });
    assert.strictEqual(res.ok, true, res.error);
    assert.strictEqual(res.result.rootType, 'array');
    assert.strictEqual(res.result.rootCount, 3);
    const out = JSON.parse(fs.readFileSync(prettyPath, 'utf8'));
    assert.strictEqual(out.length, 3);
    assert.strictEqual(out[1]['名称'], '乙');
    const kids = await jw.request({ type: 'children', nodeId: 0, offset: 0, limit: 10 });
    assert.strictEqual(kids.result.items.length, 3);
    jw.close(); fs.closeSync(d.fd);
  });

  await test('GBK 编码的 JSON 文件也能解析', async () => {
    const p = path.join(TMP, 'gbk.json');
    fs.writeFileSync(p, iconv.encode('{"城市":"北京","区":"海淀","备注":"中文正常"}', 'gbk'));
    const d = await openDoc(p);
    assert.strictEqual(d.encoding, 'gb18030');
    const jw = jsonWorker();
    const res = await jw.request({ type: 'open', filePath: p, encoding: d.encoding, dataStart: d.dataStart, kind: 'json', prettyPath: path.join(TMP, 'gbk.pretty.json') });
    assert.strictEqual(res.ok, true, res.error);
    const txt = fs.readFileSync(path.join(TMP, 'gbk.pretty.json'), 'utf8');
    assert.ok(txt.includes('"城市": "北京"'));
    jw.close(); fs.closeSync(d.fd);
  });

  console.log(`\n完成：${passed} 项测试通过` + (process.exitCode ? '，存在失败项' : ''));
  fs.rmSync(TMP, { recursive: true, force: true });
  if (process.exitCode) process.exit(process.exitCode);
})();
