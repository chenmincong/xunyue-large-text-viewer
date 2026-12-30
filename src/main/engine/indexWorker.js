'use strict';

/**
 * 行索引 Worker：顺序扫描文件字节，每 INTERVAL 行记录一个检查点。
 * 内存占用与文件大小无关（只保留稀疏检查点），可支撑数十 GB 文件与数千万行。
 */

const fs = require('fs');
const { parentPort, workerData } = require('worker_threads');

const INTERVAL = 256;
const CHUNK = 8 * 1024 * 1024;

const { filePath, dataStart, dataSize, encoding, term } = workerData;
const is16 = encoding === 'utf-16le' || encoding === 'utf-16be';
const le = encoding === 'utf-16le';

function run() {
  const fd = fs.openSync(filePath, 'r');
  const buf = Buffer.allocUnsafe(CHUNK);
  const checkpoints = [0];
  let finishedLines = 0; // 已遇到的换行符数量
  let rel = 0;
  let lastProgress = 0;
  const t0 = Date.now();

  try {
    if (is16) {
      const tLo = term & 0xff;
      const tHi = (term >>> 8) & 0xff;
      while (rel < dataSize) {
        const want = Math.min(CHUNK, dataSize - rel);
        const n = fs.readSync(fd, buf, 0, want, dataStart + rel);
        if (n <= 0) break;
        if (le) {
          for (let i = 0; i + 1 < n; i += 2) {
            if (buf[i] === tLo && buf[i + 1] === tHi) {
              finishedLines++;
              if (finishedLines % INTERVAL === 0) checkpoints.push(rel + i + 2);
            }
          }
        } else {
          for (let i = 0; i + 1 < n; i += 2) {
            if (buf[i] === tHi && buf[i + 1] === tLo) {
              finishedLines++;
              if (finishedLines % INTERVAL === 0) checkpoints.push(rel + i + 2);
            }
          }
        }
        rel += n;
        const now = Date.now();
        if (now - lastProgress > 80) {
          lastProgress = now;
          parentPort.postMessage({ type: 'progress', progress: rel / dataSize });
        }
        if (n < want) break;
      }
    } else {
      const t = term & 0xff;
      while (rel < dataSize) {
        const want = Math.min(CHUNK, dataSize - rel);
        const n = fs.readSync(fd, buf, 0, want, dataStart + rel);
        if (n <= 0) break;
        let pos = 0;
        let idx;
        while ((idx = buf.indexOf(t, pos)) !== -1) {
          if (idx >= n) break;
          finishedLines++;
          if (finishedLines % INTERVAL === 0) checkpoints.push(rel + idx + 1);
          pos = idx + 1;
        }
        rel += n;
        const now = Date.now();
        if (now - lastProgress > 80) {
          lastProgress = now;
          parentPort.postMessage({ type: 'progress', progress: rel / dataSize });
        }
        if (n < want) break;
      }
    }
  } finally {
    try { fs.closeSync(fd); } catch (_) { /* ignore */ }
  }

  const cp = Float64Array.from(checkpoints);
  parentPort.postMessage(
    {
      type: 'done',
      checkpoints: cp,
      interval: INTERVAL,
      finishedLines,
      lineCount: finishedLines + 1,
      dataSize,
      elapsedMs: Date.now() - t0
    },
    [cp.buffer]
  );
}

try {
  run();
} catch (err) {
  parentPort.postMessage({ type: 'error', message: err && err.message ? err.message : String(err) });
}
