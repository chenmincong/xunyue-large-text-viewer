'use strict';

/* 引擎性能基准：512MB 中文大文件 + 24MB 单行 JSON */

const fs = require('fs');
const path = require('path');
const { Worker } = require('worker_threads');
const { detectEncoding, detectNewline, decoderFor } = require('../src/main/engine/encoding');
const { fetchLines } = require('../src/main/engine/docReader');

const DIR = path.join(__dirname, '..', 'test-data');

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

function openDoc(filePath) {
  const fd = fs.openSync(filePath, 'r');
  const size = fs.statSync(filePath).size;
  const head = readHead(fd, size);
  const det = detectEncoding(head, {});
  const nl = detectNewline(head, det.encoding, det.dataStart);
  const is16 = det.encoding === 'utf-16le' || det.encoding === 'utf-16be';
  let dataSize = size - det.dataStart;
  if (is16 && dataSize % 2 === 1) dataSize--;
  const doc = {
    path: filePath, fd, size, dataStart: det.dataStart, dataSize, encoding: det.encoding,
    newline: nl.newline, term: nl.term, decoder: decoderFor(det.encoding), interval: 256, lineCount: 0
  };
  const t0 = Date.now();
  return new Promise((resolve, reject) => {
    const w = new Worker(path.join(__dirname, '..', 'src/main/engine/indexWorker.js'), {
      workerData: { filePath, dataStart: doc.dataStart, dataSize, encoding: doc.encoding, term: doc.term }
    });
    w.on('message', (m) => {
      if (m.type === 'done') {
        doc.checkpoints = m.checkpoints; doc.interval = m.interval; doc.lineCount = m.lineCount; doc.indexed = true;
        doc.wallMs = Date.now() - t0; doc.indexMs = m.elapsedMs; doc.encoding0 = det;
        w.terminate();
        resolve(doc);
      } else if (m.type === 'error') reject(new Error(m.message));
    });
    w.on('error', reject);
  });
}

function search(doc, query, options = {}, maxHits = 20000) {
  return new Promise((resolve, reject) => {
    const t0 = Date.now();
    const w = new Worker(path.join(__dirname, '..', 'src/main/engine/searchWorker.js'), {
      workerData: { filePath: doc.path, dataStart: doc.dataStart, dataSize: doc.dataSize, encoding: doc.encoding, term: doc.term, query, options, maxHits }
    });
    w.on('message', (m) => {
      if (m.type === 'done') { w.terminate(); resolve(Object.assign({ wallMs: Date.now() - t0 }, m)); }
      else if (m.type === 'error') { w.terminate(); reject(new Error(m.message)); }
    });
    w.on('error', reject);
  });
}

function fmt(n) { return n.toLocaleString('en-US'); }

(async () => {
  const big = path.join(DIR, '大文件测试-512MB.txt');
  console.log('文件：' + big);
  const doc = await openDoc(big);
  console.log(`编码识别：${doc.encoding}（${doc.encoding0.reason}），换行：${doc.newline}`);
  console.log(`文件大小：${(doc.size / 1024 / 1024).toFixed(1)} MB，行数：${fmt(doc.lineCount)}，索引耗时：${doc.indexMs} ms（墙钟 ${doc.wallMs} ms）`);
  // 随机行延迟
  let total = 0;
  for (let i = 0; i < 20; i++) {
    const lineNo = Math.floor((i / 20) * doc.lineCount);
    const t = process.hrtime.bigint();
    const lines = fetchLines(doc, lineNo, 60);
    const ms = Number(process.hrtime.bigint() - t) / 1e6;
    total += ms;
    if (i === 0 || i === 10) console.log(`  取样行 ${fmt(lineNo)}：${ms.toFixed(2)} ms，首行：${lines[0].text.slice(0, 70)}`);
  }
  console.log(`随机翻页平均延迟（每次 60 行）：${(total / 20).toFixed(2)} ms`);

  const cases = [
    ['中文词「迅阅」', '迅阅', {}],
    ['中文词「性能测试目标词」', '性能测试目标词', {}],
    ['英文忽略大小写「error」', 'error', { caseSensitive: false }],
    ['英文区分大小写「ERROR」', 'ERROR', { caseSensitive: true }],
    ['整词「INFO」', 'INFO', { wholeWord: true, caseSensitive: true }],
    ['正则「请求编号=1000\\d{4}」', '请求编号=1000\\d{4}', { regex: true }],
    ['中文 + 正则「第\\d+条记录 请求编号=1000000」', '第\\d+条记录 请求编号=1000000', { regex: true }]
  ];
  for (const [name, q, opt] of cases) {
    const r = await search(doc, q, opt);
    console.log(`${name}：${fmt(r.total)} 处，命中返回 ${fmt(r.hits.length)} 条，耗时 ${r.wallMs} ms（引擎 ${r.elapsedMs} ms）` + (r.truncated ? ' [已截断存储]' : ''));
    if (r.hits.length) {
      const h = r.hits[0];
      const l = fetchLines(doc, h.line, 1, { byteOffset: h.byteOffset, byteLength: h.byteLength })[0];
      const seg = l.matchStart != null ? l.text.slice(l.matchStart, l.matchStart + l.matchLength) : '(normal line)';
      console.log(`   首条：第 ${fmt(h.line + 1)} 行 第 ${h.column ?? '?'} 列，段落「${seg}」，预览「${h.preview.slice(0, 64)}」`);
    }
  }
  fs.closeSync(doc.fd);

  // JSON 单行文件
  const jf = path.join(DIR, 'assets-demo.json');
  console.log('\nJSON 文件：' + jf);
  const jd = await openDoc(jf);
  console.log(`大小 ${(jd.size / 1024 / 1024).toFixed(1)} MB，行数 ${fmt(jd.lineCount)}，编码 ${jd.encoding}，索引 ${jd.indexMs} ms`);
  for (const [name, q, opt] of [
    ['中文「迅阅示例」', '迅阅示例', {}],
    ['正则「AST-1000\\d\\d」', 'AST-1000\\d\\d', { regex: true }]
  ]) {
    const r = await search(jd, q, opt);
    console.log(`${name}：${fmt(r.total)} 处，耗时 ${r.wallMs} ms`);
    if (r.hits[0]) {
      const h = r.hits[0];
      const l = fetchLines(jd, h.line, 1, { byteOffset: h.byteOffset, byteLength: h.byteLength })[0];
      console.log(`   首条列 ${h.column ?? '?'}，定位片段含查询词：${l.matchStart != null ? l.text.slice(l.matchStart, l.matchStart + 8) : 'n/a'}`);
    }
  }
  fs.closeSync(jd.fd);
})();
