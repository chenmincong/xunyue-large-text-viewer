'use strict';

/**
 * 文档读取器：基于稀疏检查点定位任意行，按需读取并解码可见区域的若干行。
 * 任意时刻内存中只保留少量行数据，因此可以浏览远超内存大小的文件。
 */

const fs = require('fs');

const SCAN_CHUNK = 1024 * 1024;
const MAX_LINE_BYTES = 12000; // 普通超长行最多解码的字节数（约 4000 个汉字）
const FOCUS_BEFORE = 1400; // 命中定位时，匹配点之前保留的字节数
const FOCUS_AFTER = 5600; // 命中定位时，匹配点之后保留的字节数

class LineScanner {
  constructor(doc, startRel) {
    this.doc = doc;
    this.fd = doc.fd;
    this.base = doc.dataStart;
    this.size = doc.dataSize;
    this.term = doc.term;
    this.encoding = doc.encoding;
    this.is16 = doc.encoding === 'utf-16le' || doc.encoding === 'utf-16be';
    this.le = doc.encoding === 'utf-16le';
    this.buf = Buffer.allocUnsafe(SCAN_CHUNK);
    this.bufStart = -1;
    this.bufEnd = -1;
    this.pos = startRel;
  }

  _load(rel) {
    const want = Math.min(SCAN_CHUNK, this.size - rel);
    if (want <= 0) {
      this.bufStart = rel;
      this.bufEnd = rel;
      return 0;
    }
    const n = fs.readSync(this.fd, this.buf, 0, want, this.base + rel);
    this.bufStart = rel;
    this.bufEnd = rel + n;
    return n;
  }

  _findTerm(fromRel) {
    if (fromRel >= this.bufEnd || fromRel < this.bufStart) this._load(fromRel);
    if (fromRel >= this.bufEnd) return -1;
    const startIdx = fromRel - this.bufStart;
    const n = this.bufEnd - this.bufStart;
    if (!this.is16) {
      const idx = this.buf.indexOf(this.term & 0xff, startIdx);
      return idx >= 0 && idx < n ? this.bufStart + idx : -1;
    }
    const tLo = this.term & 0xff;
    const tHi = (this.term >>> 8) & 0xff;
    const b = this.buf;
    if (this.le) {
      for (let i = startIdx; i + 1 < n; i += 2) {
        if (b[i] === tLo && b[i + 1] === tHi) return this.bufStart + i;
      }
    } else {
      for (let i = startIdx; i + 1 < n; i += 2) {
        if (b[i] === tHi && b[i + 1] === tLo) return this.bufStart + i;
      }
    }
    return -1;
  }

  /**
   * 返回下一行的字节区间（相对 dataStart），不包含行结束符。
   * @returns {{start:number,end:number,nextStart:number}|null}
   */
  next() {
    if (this.pos >= this.size) return null;
    const start = this.pos;
    const width = this.is16 ? 2 : 1;
    let scan = start;
    while (scan < this.size) {
      if (scan >= this.bufEnd || scan < this.bufStart) this._load(scan);
      if (scan >= this.bufEnd) break;
      const found = this._findTerm(scan);
      if (found >= 0) {
        let end = found;
        // 去掉 CRLF 中的 CR
        if ((this.term & 0xff) === 0x0a) {
          if (this.is16) {
            if (found - 2 >= start) {
              const a = found - 2 - this.bufStart;
              const u = this.le ? this.buf[a] | (this.buf[a + 1] << 8) : (this.buf[a] << 8) | this.buf[a + 1];
              if (u === 0x0d) end = found - 2;
            }
          } else if (found - 1 >= start) {
            if (this.buf[found - 1 - this.bufStart] === 0x0d) end = found - 1;
          }
        }
        this.pos = found + width;
        return { start, end: Math.max(start, end), nextStart: this.pos };
      }
      scan = this.bufEnd;
    }
    this.pos = this.size;
    return { start, end: this.size, nextStart: this.size };
  }
}

function decodeRange(doc, relStart, relEnd) {
  if (relEnd <= relStart) return '';
  const len = relEnd - relStart;
  const buf = Buffer.allocUnsafe(len);
  let off = 0;
  while (off < len) {
    const n = fs.readSync(doc.fd, buf, off, len - off, doc.dataStart + relStart + off);
    if (n <= 0) break;
    off += n;
  }
  return doc.decoder.decode(off === len ? buf : buf.subarray(0, off));
}

function alignStart(doc, sliceStart, lineStart) {
  if (sliceStart <= lineStart) return lineStart;
  if (doc.encoding === 'utf-8') {
    let s = sliceStart;
    let guard = 0;
    while (s > lineStart && guard < 3) {
      const b = Buffer.allocUnsafe(1);
      fs.readSync(doc.fd, b, 0, 1, doc.dataStart + s);
      if (b[0] >= 0x80 && b[0] <= 0xbf) { s--; guard++; } else break;
    }
    return s;
  }
  if (doc.encoding === 'utf-16le' || doc.encoding === 'utf-16be') {
    return sliceStart - (sliceStart % 2);
  }
  // GB18030 / Big5：多回退 1 字节以降低切在双字节字符中间的概率
  return Math.max(lineStart, sliceStart - 1);
}

function alignEnd(doc, sliceEnd, lineStart, lineEnd) {
  let e = Math.min(sliceEnd, lineEnd);
  if (doc.encoding === 'utf-8') {
    let guard = 0;
    while (e > lineStart && e < lineEnd && guard < 4) {
      const b = Buffer.allocUnsafe(1);
      fs.readSync(doc.fd, b, 0, 1, doc.dataStart + e);
      if (b[0] >= 0x80 && b[0] <= 0xbf) { e--; guard++; } else break;
    }
    return e;
  }
  if (doc.encoding === 'utf-16le' || doc.encoding === 'utf-16be') {
    return e - (e % 2);
  }
  return e;
}

function renderLine(doc, lineIndex, range, focus) {
  const s = range.start;
  const e = range.end;
  const lineBytes = e - s;
  let sliceStart = s;
  let sliceEnd = e;
  let truncatedStart = false;
  let truncatedEnd = false;
  let focusInfo = null;

  if (focus && Number.isFinite(focus.byteOffset) && focus.byteOffset >= s && focus.byteOffset < e) {
    const rawStart = Math.max(s, focus.byteOffset - FOCUS_BEFORE);
    const rawEnd = Math.min(e, focus.byteOffset + (focus.byteLength || 0) + FOCUS_AFTER);
    sliceStart = alignStart(doc, rawStart, s);
    sliceEnd = alignEnd(doc, rawEnd, s, e);
    truncatedStart = sliceStart > s;
    truncatedEnd = sliceEnd < e;
    focusInfo = focus;
  } else if (lineBytes > MAX_LINE_BYTES) {
    sliceEnd = alignEnd(doc, s + MAX_LINE_BYTES, s, e);
    truncatedEnd = sliceEnd < e;
  }

  let text = decodeRange(doc, sliceStart, sliceEnd);
  if (truncatedEnd && text.endsWith('\uFFFD')) text = text.slice(0, -1);
  if (truncatedStart && text.startsWith('\uFFFD')) text = text.slice(1);

  let matchStart = null;
  let matchLength = null;
  if (focusInfo && focusInfo.byteOffset >= sliceStart && focusInfo.byteOffset < sliceEnd) {
    matchStart = decodeRange(doc, sliceStart, focusInfo.byteOffset).length;
    const me = Math.min(e, focusInfo.byteOffset + (focusInfo.byteLength || 0));
    matchLength = decodeRange(doc, focusInfo.byteOffset, Math.max(focusInfo.byteOffset, me)).length;
    if (matchStart + matchLength > text.length) {
      matchLength = Math.max(0, text.length - matchStart);
    }
  }

  return {
    index: lineIndex,
    text,
    lineBytes,
    truncatedStart,
    truncatedEnd,
    matchStart,
    matchLength
  };
}

/**
 * 读取若干可见行。
 * @param {object} doc 已索引文档
 * @param {number} startLine
 * @param {number} count
 * @param {{byteOffset:number, byteLength:number}|null} [focus] 命中定位窗口
 */
function fetchLines(doc, startLine, count, focus) {
  if (!doc || !doc.indexed) throw new Error('文档尚未完成索引');
  const total = doc.lineCount;
  let start = Math.floor(Number(startLine) || 0);
  if (start < 0) start = 0;
  if (start >= total) return [];
  const n = Math.max(1, Math.min(2000, Math.floor(Number(count) || 1)));
  const interval = doc.interval;
  const cpIndex = Math.min(Math.floor(start / interval), doc.checkpoints.length - 1);
  const cpLine = cpIndex * interval;
  const cpRel = doc.checkpoints[cpIndex];
  const scanner = new LineScanner(doc, cpRel);

  for (let li = cpLine; li < start; li++) {
    if (!scanner.next()) break;
  }

  const lines = [];
  for (let li = start; li < start + n && li < total; li++) {
    let range;
    if (li === total - 1 && scanner.pos >= doc.dataSize) {
      range = { start: doc.dataSize, end: doc.dataSize, nextStart: doc.dataSize };
    } else {
      range = scanner.next();
      if (!range) range = { start: doc.dataSize, end: doc.dataSize, nextStart: doc.dataSize };
    }
    lines.push(renderLine(doc, li, range, focus || null));
  }
  return lines;
}

module.exports = { fetchLines, decodeRange, LineScanner, MAX_LINE_BYTES };
