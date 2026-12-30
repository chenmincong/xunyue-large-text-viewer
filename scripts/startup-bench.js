'use strict';
const { chromium } = require('playwright-core');
const { spawn, execFileSync } = require('child_process');
const path = require('path'); const fs = require('fs');
const ROOT = path.join(__dirname, '..');
const DEV = !!process.env.BENCH_DEV;
const EXE = DEV ? path.join(ROOT, 'node_modules', 'electron', 'dist', 'electron.exe') : (process.env.BENCH_EXE || path.join(ROOT, 'dist', 'win-unpacked', '迅阅.exe'));
const DATA = path.join(ROOT, 'test-data');
let portSeq = 9350;
function cleanEnv(ud) { const env = Object.assign({}, process.env, { XY_USER_DATA: ud }); delete env.ELECTRON_RUN_AS_NODE; return env; }

async function bench(label, { session = null, args = [], home = false } = {}) {
  const ud = path.join(ROOT, 'tests', '.userdata-bench');
  fs.rmSync(ud, { recursive: true, force: true }); fs.mkdirSync(ud, { recursive: true });
  if (session) fs.writeFileSync(path.join(ud, 'session.json'), JSON.stringify(session));
  const port = ++portSeq;
  const t0 = Date.now();
  const child = spawn(EXE, [...(DEV ? [ROOT] : []), '--remote-debugging-port=' + port, ...args], { env: cleanEnv(ud), stdio: 'ignore' });
  let browser = null; let page = null;
  try {
    let target = null;
    for (let i = 0; i < 200; i++) {
      await new Promise(r => setTimeout(r, 50));
      try {
        const res = await fetch('http://127.0.0.1:' + port + '/json/list');
        if (res.ok) { const list = await res.json(); target = list.find(t => t.type === 'page' && t.url && t.url.includes('index.html')); if (target) break; }
      } catch (_) {}
    }
    if (!target) throw new Error('CDP not ready');
    const tTarget = Date.now() - t0;
    browser = await chromium.connectOverCDP('http://127.0.0.1:' + port);
    const ctx = browser.contexts()[0];
    page = ctx.pages().find(p => p.url().includes('index.html')) || ctx.pages()[0];
    await page.waitForFunction(() => document.documentElement.dataset.bootReady === '1', null, { timeout: 60000 });
    const tReady = Date.now() - t0;
    const withFile = !!(session && session.tabs && session.tabs.length && !session.home);
    let tRows = null;
    if (withFile) {
      await page.waitForFunction(() => document.querySelectorAll('#viewerRows .vrow').length > 3, null, { timeout: 60000 });
      tRows = Date.now() - t0;
    }
    const marks = await page.evaluate(() => performance.getEntriesByType('mark').map(m => m.name.replace('xy:', '') + '=' + Math.round(m.startTime)).join(' '));
    const info = await page.evaluate(() => ({ bootMs: document.documentElement.dataset.bootMs, tabs: document.querySelectorAll('#tabstrip .tab').length, active: (document.querySelector('#tabstrip .tab.active')?.textContent || '').replace(/\s+/g, ' ').trim(), rows: document.querySelectorAll('#viewerRows .vrow').length }));
    console.log(label + ': connect=' + tTarget + 'ms bootReady=' + tReady + 'ms' + (tRows ? ' rows=' + tRows + 'ms' : '') + ' appBoot=' + info.bootMs + 'ms | tabs=' + info.tabs + ' active="' + info.active + '" | ' + marks);
  } catch (e) { console.log(label + ': ERROR ' + e.message); }
  finally {
    try { if (browser) await browser.close().catch(() => {}); } catch (_) {}
    try { execFileSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' }); } catch (_) {}
    try { execFileSync('taskkill', ['/IM', DEV ? 'electron.exe' : '迅阅.exe', '/F'], { stdio: 'ignore' }); } catch (_) {}
    await new Promise(r => setTimeout(r, 400));
    fs.rmSync(ud, { recursive: true, force: true });
  }
}

(async () => {
  console.log('EXE:', EXE);
  const F = n => path.join(DATA, n);
  console.log('--- 启动耗时基准（主进程启动 → 首页/当前文件就绪，单位 ms） ---');
  await bench('1 clean start', {});
  await bench('2 6 tabs, active=GBK', { session: { tabs: ['大文件测试-512MB.txt','assets-demo.json','sample-assets.xml','long-line.json','assets-table.csv','编码样例-GBK.txt'].map(F), activeIndex: 5, home: false } });
  await bench('3 3 tabs, active=512MB', { session: { tabs: ['大文件测试-512MB.txt','assets-demo.json','sample-assets.xml'].map(F), activeIndex: 0, home: false } });
  await bench('4 3 tabs, home=true', { session: { tabs: ['大文件测试-512MB.txt','assets-demo.json','sample-assets.xml'].map(F), activeIndex: -1, home: true } });
  await bench('5 cli arg GBK', { args: [F('编码样例-GBK.txt')] });
  process.exit(0);
})();
