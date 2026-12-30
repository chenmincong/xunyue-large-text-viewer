'use strict';

/* 缓存式单文件便携版验收：首次解压到缓存（仅一次），之后直接启动；命令行带文件与空格路径可正确打开 */

const { chromium } = require('playwright-core');
const { spawn, execFileSync } = require('child_process');
const assert = require('assert');
const path = require('path');
const fs = require('fs');

const ROOT = path.join(__dirname, '..');
const EXE = path.join(ROOT, 'dist', 'XunYue-LargeText-Viewer-1.2.0-portable.exe');
const DATA = path.join(ROOT, 'test-data');
const CACHE = path.join(ROOT, 'tests', '.portable-cache');
const UD = path.join(ROOT, 'tests', '.userdata-portable');
const FILES = path.join(ROOT, 'tests', '.portable-files');
const PORT = 9360;

function cleanEnv() {
  const env = Object.assign({}, process.env, {
    XY_USER_DATA: UD,
    XUNYUE_CACHE_DIR: CACHE
  });
  // 当前构建环境（WorkBuddy）可能注入 ELECTRON_RUN_AS_NODE=1，必须移除
  delete env.ELECTRON_RUN_AS_NODE;
  return env;
}

function killAll() {
  try { execFileSync('taskkill', ['/IM', '迅阅.exe', '/F'], { stdio: 'ignore' }); } catch (_) { /* ignore */ }
  try { execFileSync('taskkill', ['/IM', 'XunYue-LargeText-Viewer-1.2.0-portable.exe', '/F'], { stdio: 'ignore' }); } catch (_) { /* ignore */ }
}

async function launchAndRead(label, filePath, port) {
  const t0 = Date.now();
  const child = spawn(EXE, ['--remote-debugging-port=' + port, filePath], {
    env: cleanEnv(),
    stdio: 'ignore',
    windowsHide: false
  });
  let browser = null;
  try {
    let version = null;
    for (let i = 0; i < 120; i++) {
      await new Promise((r) => setTimeout(r, 250));
      try {
        const res = await fetch('http://127.0.0.1:' + port + '/json/list');
        if (res.ok) {
          const list = await res.json();
          const target = list.find((t) => t.type === 'page' && t.url && t.url.includes('index.html'));
          if (target) {
            version = await (await fetch('http://127.0.0.1:' + port + '/json/version')).json();
            break;
          }
        }
      } catch (_) { /* not ready */ }
    }
    assert.ok(version, label + '：便携版未能在 30 秒内启动');
    browser = await chromium.connectOverCDP('http://127.0.0.1:' + port);
    const ctx = browser.contexts()[0];
    const page = ctx.pages().find((p) => p.url().includes('index.html')) || ctx.pages()[0];
    await page.waitForFunction(() => (document.querySelector('#tabstrip .tab.active')?.textContent || '').includes('中文 空格 测试.txt'), null, { timeout: 25000 });
    await page.waitForFunction(() => document.querySelectorAll('#viewerRows .vrow').length >= 3, null, { timeout: 15000 });
    await page.waitForTimeout(400);
    const first = await page.locator('#viewerRows .vrow').first().textContent();
    const enc = (await page.textContent('#encPill')).trim();
    const title = await page.title();
    const elapsed = Date.now() - t0;
    console.log(label + '：' + elapsed + ' ms，编码 ' + enc + '，标题 ' + title);
    return { elapsed, first, enc, page, child, browser };
  } catch (err) {
    try { execFileSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' }); } catch (_) { /* ignore */ }
    if (browser) await browser.close().catch(() => {});
    throw err;
  }
}

(async () => {
  assert.ok(fs.existsSync(EXE), '缺少便携版 exe：' + EXE);
  killAll();
  for (const d of [CACHE, UD, FILES]) fs.rmSync(d, { recursive: true, force: true });
  fs.mkdirSync(CACHE, { recursive: true });
  fs.mkdirSync(FILES, { recursive: true });
  // 带空格与中文的文件名，验证参数原样传递
  const testFile = path.join(FILES, '中文 空格 测试.txt');
  fs.copyFileSync(path.join(DATA, '编码样例-GBK.txt'), testFile);
  // 伪造旧版本缓存目录，验证首次解压后会被清理
  const oldDir = path.join(CACHE, 'app-0.0.1');
  fs.mkdirSync(oldDir, { recursive: true });
  fs.writeFileSync(path.join(oldDir, 'old.txt'), 'old');
  const cacheRoot = path.join(CACHE, 'app-1.2.0');
  const marker = path.join(CACHE, 'app-1.2.0.ok');

  console.log('== 首次运行：解压到本地缓存 ==');
  const first = await launchAndRead('首次启动（含解压）', testFile, PORT);
  assert.ok(first.first.includes('迅阅 · 大文本查看器 — 中文编码测试'), first.first);
  assert.strictEqual(first.enc, 'GB18030');
  assert.ok(fs.existsSync(path.join(cacheRoot, '迅阅.exe')), '缓存中应有 迅阅.exe');
  assert.ok(fs.existsSync(marker), '应写入完成标记');
  assert.ok(!fs.existsSync(oldDir), '旧版本缓存目录应被清理');
  assert.ok(first.elapsed < 30000, '首次启动过慢：' + first.elapsed);
  const markerStat = fs.statSync(marker);
  await first.page.screenshot({ path: path.join(ROOT, 'screenshots', 'packaged-portable.png') }).catch(() => {});
  await new Promise((r) => setTimeout(r, 200));
  await first.browser.close().catch(() => {});
  killAll();
  await new Promise((r) => setTimeout(r, 1500));

  console.log('== 再次运行：直接复用缓存，不再解压 ==');
  const second = await launchAndRead('二次启动（复用缓存）', testFile, PORT + 1);
  assert.ok(second.first.includes('迅阅 · 大文本查看器 — 中文编码测试'), second.first);
  assert.strictEqual(second.enc, 'GB18030');
  assert.strictEqual(fs.statSync(marker).mtimeMs, markerStat.mtimeMs, '二次启动不应重新解压（标记文件不应变化）');
  assert.ok(second.elapsed < Math.max(2500, first.elapsed * 0.7), '二次启动应明显快于首次：' + second.elapsed + ' vs ' + first.elapsed);
  console.log('首次 ' + first.elapsed + ' ms → 二次 ' + second.elapsed + ' ms');
  await new Promise((r) => setTimeout(r, 200));
  await second.browser.close().catch(() => {});
  killAll();
  await new Promise((r) => setTimeout(r, 1200));

  for (const d of [CACHE, UD, FILES]) fs.rmSync(d, { recursive: true, force: true });
  console.log('便携版验收通过。');
  process.exit(0);
})().catch((err) => {
  console.error(err);
  killAll();
  for (const d of [CACHE, UD, FILES]) fs.rmSync(d, { recursive: true, force: true });
  process.exit(1);
});
