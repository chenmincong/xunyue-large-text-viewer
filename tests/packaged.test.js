'use strict';

/* 打包产物验收测试：验证 win-unpacked/迅阅.exe 可直接运行，核心功能正常 */

const { _electron: electron } = require('playwright-core');
const assert = require('assert');
const path = require('path');
const fs = require('fs');

const ROOT = path.join(__dirname, '..');
const EXE = path.join(ROOT, 'dist', 'win-unpacked', '迅阅.exe');
const DATA = path.join(ROOT, 'test-data');
const UD = path.join(ROOT, 'tests', '.userdata-packaged');
fs.mkdirSync(path.join(ROOT, 'screenshots'), { recursive: true });
fs.rmSync(UD, { recursive: true, force: true });

(async () => {
  assert.ok(fs.existsSync(EXE), '缺少打包产物：' + EXE);
  const app = await electron.launch({ executablePath: EXE, args: [], env: Object.assign({}, process.env, { XY_USER_DATA: UD }) });
  const page = await app.firstWindow();
  const errors = [];
  page.on('console', (m) => { if (m.type() === 'error') { errors.push(m.text()); console.log('[console.error]', m.text()); } });
  page.on('pageerror', (e) => { errors.push(e.message); console.log('[pageerror]', e.message); });
  const sleep = (ms) => page.waitForTimeout(ms);
  const sendOpen = async (p) => app.evaluate(({ BrowserWindow }, fp) => {
    BrowserWindow.getAllWindows()[0].webContents.send('app:openFile', { path: fp });
  }, p);

  await sleep(1000);
  console.log('应用标题：', await page.title());
  console.log('版本信息：', JSON.stringify(await page.evaluate(() => window.xy.info().then((i) => ({ appName: i.appName, version: i.version, limits: i.limits })))));
  assert.strictEqual(await page.locator('#welcome:not(.hidden)').count(), 1);
  await page.screenshot({ path: path.join(ROOT, 'screenshots', 'packaged-01-welcome.png') });

  // 512MB 大文件
  await sendOpen(path.join(DATA, '大文件测试-512MB.txt'));
  await page.waitForSelector('#viewer:not(.hidden) .vrow', { timeout: 40000 });
  await page.waitForFunction(() => (document.querySelector('#statusLeft')?.textContent || '').includes('3,675,373'), null, { timeout: 15000 });
  console.log('打包版打开 512MB 成功。状态：', (await page.textContent('#statusLeft')).replace(/\s+/g, ' ').trim());
  await page.fill('#searchInput', '性能测试目标词');
  await page.press('#searchInput', 'Enter');
  await page.waitForFunction(() => /共\s74\s处匹配/.test(document.querySelector('#searchPanel [data-el="title"]')?.textContent || ''), null, { timeout: 20000 });
  await sleep(400);
  assert.strictEqual(await page.locator('.hl-active').first().textContent(), '性能测试目标词');
  console.log('打包版搜索成功：', (await page.textContent('#searchPanel [data-el="title"]')).trim(), '·', (await page.textContent('#searchPanel [data-el="sub"]')).trim());
  await page.screenshot({ path: path.join(ROOT, 'screenshots', 'packaged-02-search.png') });

  // JSON：默认原文视图，点击格式化后才高亮与建树
  await sendOpen(path.join(DATA, 'assets-demo.json'));
  await page.waitForFunction(() => (document.querySelector('#tabstrip .tab.active')?.textContent || '').includes('assets-demo.json') && (document.querySelector('#statusLeft')?.textContent || '').includes('格式 JSON') && !!document.querySelector('#viewerRows .vrow'), null, { timeout: 30000 });
  await sleep(400);
  assert.ok((await page.textContent('#statusLeft')).includes('原文只读'), '默认应为原文视图');
  assert.strictEqual(await page.locator('#viewerRows .tok-key').count(), 0);
  await page.click('#btnViewPretty');
  await page.waitForFunction(() => !!document.querySelector('#viewerRows .tok-key') && document.querySelectorAll('.tree-row').length > 3, null, { timeout: 60000 });
  await sleep(500);
  assert.ok((await page.textContent('#statusLeft')).includes('格式化只读副本'));
  assert.ok((await page.textContent('#jsonPanel [data-el="summary"]')).includes('3 项'));
  console.log('打包版 JSON 按需格式化与结构树成功。');
  await page.screenshot({ path: path.join(ROOT, 'screenshots', 'packaged-03-json.png') });

  // GBK 中文
  await sendOpen(path.join(DATA, '编码样例-GBK.txt'));
  await page.waitForFunction(() => (document.querySelector('#tabstrip .tab.active')?.textContent || '').includes('GBK') && document.querySelectorAll('#viewerRows .vrow').length >= 8, null, { timeout: 15000 });
  await sleep(400);
  assert.ok((await page.locator('#viewerRows .vrow').first().textContent()).includes('迅阅 · 大文本查看器 — 中文编码测试'));
  console.log('打包版 GBK 中文读取成功。');

  assert.deepStrictEqual(errors, []);
  console.log('打包产物验收：全部通过，无控制台错误。');
  await app.close();
  fs.rmSync(UD, { recursive: true, force: true });
})().catch((err) => { console.error(err); process.exit(1); });
