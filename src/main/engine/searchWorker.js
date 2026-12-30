'use strict';

/**
 * 全文检索 Worker。
 *
 * 三种执行路径：
 *  1. byte-literal：8 位编码 + 字面量，直接在 Buffer 上做原生 indexOf（最快，UTF-8/中文均可直接按字节匹配）
 *  2. string-literal：UTF-16 + 区分大小写的字面量，解码后在字符串上 indexOf
 *  3. string-regex：正则、UTF-16 忽略大小写、GBK/Big5 忽略大小写时，解码窗口后使用 RegExp
 *
 * 采用 8MB 分块 + 64KB 重叠窗口，避免跨块漏匹配；内存占用恒定。
 * 命中结果最多保留 maxHits 条（含预览），总数仍完整统计。
 */

const fs = require('fs');
const iconv = require('iconv-lite');
const { parentPort, workerData } = require('worker_threads');

const CHUNK = 8 * 1024 * 1024;
const OVERLAP = 64 * 1024;

const { filePath, dataStart, dataSize, encoding, term, query, options = {}, maxHits = 20000 } = workerData;

const is16 = encoding === 'utf-16le' || encoding === 'utf-16be';
const is16le = encoding === 'utf-16le';
const width = is16 ? 2 : 1;
const isUtf8 = encoding === 'utf-8';
const decoder = new TextDecoder(encoding, { fatal: false });

function escapeRegExp(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function isWordChar(ch) {
  if (!ch) return false;
  const c = ch.charCodeAt(0);
  return (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95;
}

function isWordByte(b) {
  return (b >= 48 && b <= 57) || (b >= 65 && b <= 90) || (b >= 97 && b <= 122) || b === 95;
}

function run() {
  const t0 = Date.now();
  const caseSensitive = !!options.caseSensitive;
  const wholeWord = !!options.wholeWord;
  const isRegex = !!options.regex;
  const hits = [];
  let total = 0;
  let lastProgressAt = 0;

  const rawBuf = Buffer.allocUnsafe(CHUNK + OVERLAP * 2 + 64);
  let rawLen = 0;

  function postProgress(scanned, force) {
    const now = Date.now();
    if (force || now - lastProgressAt > 80) {
      lastProgressAt = now;
      parentPort.postMessage({ type: 'progress', scanned, total: dataSize, hits: total });
    }
  }

  function finish(note) {
    const msg = {
      type: 'done',
      hits,
      total,
      truncated: total > hits.length,
      elapsedMs: Date.now() - t0
    };
    if (note) msg.note = note;
    parentPort.postMessage(msg);
  }

  if (!query) {
    finish();
    return;
  }

  const hasAsciiLetter = /[A-Za-z]/.test(query);
  const fd = fs.openSync(filePath, 'r');

  try {
    // ---------------- 小工具（依赖当前窗口 rawBuf / rawLen） ----------------

    function unitAt(idx) {
      if (idx < 0 || idx + width > rawLen) return -1;
      if (!is16) return rawBuf[idx];
      return is16le ? rawBuf[idx] | (rawBuf[idx + 1] << 8) : (rawBuf[idx] << 8) | rawBuf[idx + 1];
    }

    function readWindow(winStart, winEnd) {
      rawLen = fs.readSync(fd, rawBuf, 0, winEnd - winStart, dataStart + winStart);
    }

    /**
     * 收集当前窗口内 [fromIdx, toIdx) 的所有换行符位置（升序）。
     * 每个分块只线性扫描一次，命中行号通过二分查找得到，避免对无换行的超长行反复全窗口扫描。
     */
    function collectTerms(fromIdx, toIdx) {
      const arr = [];
      let from = Math.max(0, fromIdx | 0);
      let to = Math.min(rawLen, toIdx | 0);
      if (to <= from) return arr;
      if (!is16) {
        const t = term & 0xff;
        let p = rawBuf.indexOf(t, from);
        while (p !== -1 && p < to) {
          arr.push(p);
          p = rawBuf.indexOf(t, p + 1);
        }
        return arr;
      }
      if (from % 2) from++;
      if (to % 2) to--;
      const lo = term & 0xff;
      const hi = (term >>> 8) & 0xff;
      if (is16le) {
        for (let i = from; i + 1 < to; i += 2) if (rawBuf[i] === lo && rawBuf[i + 1] === hi) arr.push(i);
      } else {
        for (let i = from; i + 1 < to; i += 2) if (rawBuf[i] === hi && rawBuf[i + 1] === lo) arr.push(i);
      }
      return arr;
    }

    /** 升序数组中严格小于 idx 的元素个数 */
    function countBefore(arr, idx) {
      let lo = 0;
      let hi = arr.length;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (arr[mid] < idx) lo = mid + 1;
        else hi = mid;
      }
      return lo;
    }

    /**
     * 提取命中所在的预览片段（约 260 字节前缀 + 340 字节后缀）。
     * 返回 { preview, previewMatchStart, previewMatchLength, column }
     */
    function extractPreview(winStart, absStart, absEnd) {
      const idxM = absStart - winStart;
      const idxEnd = Math.min(rawLen, Math.max(idxM, absEnd - winStart));
      const termVal = term;

      // 向前寻找行首
      const backLimit = Math.max(0, absStart - 260);
      let lowerAbs = backLimit - (backLimit % width);
      let lineStartAbs = -1;
      for (let p = idxM - width; p >= lowerAbs - winStart; p -= width) {
        if (unitAt(p) === termVal) {
          lineStartAbs = winStart + p + width;
          break;
        }
      }
      let prefixTrunc = false;
      if (lineStartAbs < 0) {
        prefixTrunc = lowerAbs > 0;
        if (isUtf8) {
          // 避免切在 UTF-8 多字节字符中间
          let p = lowerAbs;
          while (p < winStart + rawLen && ((rawBuf[p - winStart] & 0xc0) === 0x80)) p++;
          lowerAbs = p;
        }
        lineStartAbs = Math.max(lowerAbs, winStart);
      }

      // 向后寻找行尾
      const fStart = Math.max(idxM, idxEnd);
      const upperAbs = Math.min(dataSize, winStart + rawLen, Math.max(absEnd, absStart + 1) + 340);
      let lineEndAbs = -1;
      let p = fStart;
      if (p % width) p += width - (p % width);
      for (; p + width <= rawLen; p += width) {
        const absHere = winStart + p;
        if (absHere > upperAbs) break;
        if (unitAt(p) === termVal) {
          lineEndAbs = absHere;
          break;
        }
      }
      let suffixTrunc = false;
      if (lineEndAbs < 0) {
        suffixTrunc = true;
        lineEndAbs = Math.min(winStart + rawLen, upperAbs);
        lineEndAbs -= lineEndAbs % width;
        if (lineEndAbs < absEnd) lineEndAbs = Math.min(winStart + rawLen, absEnd);
      }

      let startIdx = lineStartAbs - winStart;
      let endIdx = Math.min(rawLen, lineEndAbs - winStart);
      if (startIdx < 0) startIdx = 0;
      if (endIdx < startIdx) endIdx = startIdx;
      const mIdx = Math.max(startIdx, Math.min(rawLen, idxM));
      const meIdx = Math.max(mIdx, Math.min(rawLen, idxEnd));

      let prefixText = decoder.decode(rawBuf.subarray(startIdx, mIdx));
      let matchText = decoder.decode(rawBuf.subarray(mIdx, meIdx));
      let fullText = decoder.decode(rawBuf.subarray(startIdx, endIdx));

      let leadTrim = 0;
      if (prefixTrunc) {
        while (leadTrim < fullText.length && fullText.charCodeAt(leadTrim) === 0xfffd) leadTrim++;
        if (leadTrim) fullText = fullText.slice(leadTrim);
      }
      if (suffixTrunc) {
        fullText = fullText.replace(/[\uFFFD\r]+$/, '');
      } else {
        fullText = fullText.replace(/\r$/, '');
      }
      fullText = fullText.replace(/[\r\n]/g, ' ');

      let pmStart = Math.max(0, prefixText.length - leadTrim);
      if (pmStart > fullText.length) pmStart = fullText.length;
      let pmLen = Math.min(matchText.length, Math.max(0, fullText.length - pmStart));
      if (pmLen < 0) pmLen = 0;

      const preview = (prefixTrunc ? '…' : '') + fullText + (suffixTrunc ? '…' : '');
      return {
        preview,
        previewMatchStart: pmStart + (prefixTrunc ? 1 : 0),
        previewMatchLength: pmLen,
        column: prefixTrunc ? null : prefixText.length + 1
      };
    }

    function makeHit(line, byteOffset, byteLength, winStart) {
      const pv = extractPreview(winStart, byteOffset, byteOffset + byteLength);
      return {
        line,
        column: pv.column,
        byteOffset,
        byteLength,
        preview: pv.preview,
        previewMatchStart: pv.previewMatchStart,
        previewMatchLength: pv.previewMatchLength
      };
    }

    // ---------------- 路径 1：字节级字面量 ----------------
    function searchByteLiteral() {
      let needle;
      if (isUtf8) {
        needle = Buffer.from(query, 'utf8');
      } else {
        const encName = encoding === 'big5' ? 'big5' : 'gb18030';
        needle = iconv.encode(query, encName);
        if (needle.length === 0 || iconv.decode(needle, encName) !== query) {
          finish('查询内容无法用当前文件的编码表示，未找到匹配');
          return;
        }
      }
      const fold = !caseSensitive && isUtf8 && hasAsciiLetter;
      if (fold) {
        const folded = Buffer.allocUnsafe(needle.length);
        for (let i = 0; i < needle.length; i++) {
          const b = needle[i];
          folded[i] = b >= 65 && b <= 90 ? b + 32 : b;
        }
        needle = folded;
      }
      const nl = needle.length;
      const overlap = Math.max(OVERLAP, nl * 2 + 16);
      const fbuf = fold ? Buffer.allocUnsafe(rawBuf.length) : null;
      let lineBase = 0; // 已统计的换行符数量（coreStart 之前）

      for (let coreStart = 0; coreStart < dataSize; coreStart += CHUNK) {
        const coreEnd = Math.min(dataSize, coreStart + CHUNK);
        const winStart = Math.max(0, coreStart - overlap);
        const winEnd = Math.min(dataSize, coreEnd + overlap);
        readWindow(winStart, winEnd);
        const n = rawLen;
        const baseIdx = coreStart - winStart;
        const limitIdx = Math.min(n, coreEnd - winStart);
        let hay = rawBuf.subarray(0, n);
        if (fold) {
          for (let i = 0; i < n; i++) {
            const b = hay[i];
            fbuf[i] = b >= 65 && b <= 90 ? b + 32 : b;
          }
          hay = fbuf.subarray(0, n);
        }

        const terms = collectTerms(baseIdx, limitIdx);
        let from = baseIdx;
        while (from + nl <= n) {
          const pos = hay.indexOf(needle, from);
          if (pos === -1 || pos >= limitIdx || pos + nl > n) break;

          if (wholeWord) {
            const before = pos > 0 ? rawBuf[pos - 1] : -1;
            const after = pos + nl < n ? rawBuf[pos + nl] : -1;
            if ((before >= 0 && isWordByte(before)) || (after >= 0 && isWordByte(after))) {
              from = pos + 1;
              continue;
            }
          }

          if (hits.length < maxHits) {
            hits.push(makeHit(lineBase + countBefore(terms, pos), winStart + pos, nl, winStart));
          }
          total++;
          from = pos + nl;
        }

        lineBase += terms.length;
        postProgress(coreEnd, false);
      }
      finish();
    }

    // ---------------- 路径 2：字符串字面量（UTF-16，区分大小写） ----------------
    function searchStringLiteral() {
      const needle = query;
      const nl = needle.length;
      const overlap = Math.max(OVERLAP, nl * 2 + 16);
      let lineBase = 0;

      for (let coreStart = 0; coreStart < dataSize; coreStart += CHUNK) {
        const coreEnd = Math.min(dataSize, coreStart + CHUNK);
        const winStart = Math.max(0, coreStart - overlap);
        const winEnd = Math.min(dataSize, coreEnd + overlap);
        readWindow(winStart, winEnd);
        const text = decoder.decode(rawBuf.subarray(0, rawLen));
        const baseIdx = coreStart - winStart;
        const limitIdx = Math.min(rawLen, coreEnd - winStart);
        let pStart, pEnd;
        if (winStart === coreStart) pStart = 0;
        else pStart = decoder.decode(rawBuf.subarray(0, baseIdx)).length;
        if (coreEnd >= winEnd) pEnd = text.length;
        else pEnd = decoder.decode(rawBuf.subarray(0, limitIdx)).length;

        const terms = collectTerms(baseIdx, limitIdx);
        let from = pStart;
        while (from <= pEnd - nl) {
          const idx = text.indexOf(needle, from);
          if (idx === -1 || idx >= pEnd) break;
          if (wholeWord) {
            const before = idx > 0 ? text[idx - 1] : '';
            const after = idx + nl < text.length ? text[idx + nl] : '';
            if (isWordChar(before) || isWordChar(after)) {
              from = idx + 1;
              continue;
            }
          }
          const absStart = winStart + idx * 2;
          const absEnd = absStart + nl * 2;
          if (hits.length < maxHits) {
            const absIdx = absStart - winStart;
            hits.push(makeHit(lineBase + countBefore(terms, absIdx), absStart, Math.max(1, absEnd - absStart), winStart));
          }
          total++;
          from = idx + nl;
        }
        lineBase += terms.length;
        postProgress(coreEnd, false);
      }
      finish();
    }

    // ---------------- 路径 3：解码窗口 + 正则 ----------------
    function searchStringRegex(re) {
      let lineBase = 0;
      const encodeName = encoding === 'big5' ? 'big5' : 'gb18030';

      function byteLenOf(s) {
        if (is16) return s.length * 2;
        if (isUtf8) return Buffer.byteLength(s, 'utf8');
        return iconv.encode(s, encodeName).length;
      }

      for (let coreStart = 0; coreStart < dataSize; coreStart += CHUNK) {
        const coreEnd = Math.min(dataSize, coreStart + CHUNK);
        let winStart = Math.max(0, coreStart - OVERLAP);
        if (isUtf8 && winStart > 0) {
          // 将窗口起点对齐到 UTF-8 字符边界
          let guard = 0;
          while (winStart > 0 && guard < 4) {
            const b = Buffer.allocUnsafe(1);
            fs.readSync(fd, b, 0, 1, dataStart + winStart);
            if ((b[0] & 0xc0) !== 0x80) break;
            winStart--;
            guard++;
          }
        }
        const winEnd = Math.min(dataSize, coreEnd + OVERLAP);
        readWindow(winStart, winEnd);
        const text = decoder.decode(rawBuf.subarray(0, rawLen));
        const baseIdx = coreStart - winStart;
        const limitIdx = Math.min(rawLen, coreEnd - winStart);
        const pStart = baseIdx === 0 ? 0 : decoder.decode(rawBuf.subarray(0, baseIdx)).length;
        const pEnd = coreEnd >= winEnd ? text.length : decoder.decode(rawBuf.subarray(0, limitIdx)).length;

        re.lastIndex = pStart;
        const terms = collectTerms(baseIdx, limitIdx);
        let mappedChar = pStart;
        let mappedAbs = coreStart;

        while (true) {
          const m = re.exec(text);
          if (!m) break;
          if (m[0].length === 0) {
            re.lastIndex = m.index + 1;
            if (re.lastIndex > text.length) break;
            continue;
          }
          const charStart = m.index;
          const charEnd = charStart + m[0].length;
          if (charStart < pStart) {
            re.lastIndex = charStart + 1;
            continue;
          }
          if (charStart >= pEnd) break;

          if (wholeWord) {
            const before = charStart > 0 ? text[charStart - 1] : '';
            const after = charEnd < text.length ? text[charEnd] : '';
            if (isWordChar(before) || isWordChar(after)) {
              re.lastIndex = charStart + 1;
              continue;
            }
          }

          let absStart;
          let absEnd;
          if (is16) {
            absStart = winStart + charStart * 2;
            absEnd = winStart + charEnd * 2;
          } else {
            if (charStart > mappedChar) {
              mappedAbs += byteLenOf(text.slice(mappedChar, charStart));
              mappedChar = charStart;
            }
            absStart = mappedAbs;
            absEnd = absStart + byteLenOf(m[0]);
          }
          if (absStart < coreStart) absStart = coreStart;
          if (absStart > coreEnd) absStart = coreEnd;

          if (hits.length < maxHits) {
            const absIdx = Math.max(baseIdx, Math.min(limitIdx, absStart - winStart));
            hits.push(makeHit(lineBase + countBefore(terms, absIdx), absStart, Math.max(1, absEnd - absStart), winStart));
          }
          total++;
        }

        lineBase += terms.length;
        postProgress(coreEnd, false);
      }
      finish();
    }

    // ---------------- 选择执行路径 ----------------
    if (!isRegex) {
      if (!is16) {
        if (isUtf8) {
          searchByteLiteral();
        } else if (caseSensitive || !hasAsciiLetter) {
          searchByteLiteral();
        } else {
          searchStringRegex(new RegExp(escapeRegExp(query), 'gi'));
        }
      } else if (caseSensitive) {
        searchStringLiteral();
      } else {
        searchStringRegex(new RegExp(escapeRegExp(query), 'gi'));
      }
    } else {
      let re;
      try {
        re = new RegExp(query, caseSensitive ? 'g' : 'gi');
      } catch (err) {
        parentPort.postMessage({ type: 'error', message: '正则表达式无效：' + err.message });
        return;
      }
      searchStringRegex(re);
    }
  } catch (err) {
    parentPort.postMessage({ type: 'error', message: err && err.message ? err.message : String(err) });
  } finally {
    try { fs.closeSync(fd); } catch (_) { /* ignore */ }
  }
}

try {
  run();
} catch (err) {
  parentPort.postMessage({ type: 'error', message: err && err.message ? err.message : String(err) });
}
