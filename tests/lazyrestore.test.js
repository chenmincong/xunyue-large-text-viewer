'use strict';

/* 启动懒恢复专项测试：占位页签、点击加载、关闭页签、缺失文件回退、首页状态 */

const { _electron: electron } = require('playwright-core');
const assert = require('assert');
const path = require('path');
const fs = require('fs');

const ROOT = path.join(__dirname, '..');
const DATA = path.join(ROOT, 'test-data');
const UD = path.join(ROOT, 'tests', '.userdata-lazy');
const FILES = path.join(ROOT, 'tests', '.lazy-files');

const results = [];
async function check(name, fn) {
  try {
    await fn();
    results.push({ name, ok: true });
    console.log('  PASS  ' + name);
  } catch (err) {
    results.push({ name, ok: false, err });
    console.log('  FAIL  ' + name + ' — ' + (err && err.message ? err.message : err));
  }
}

async function launchWithSession(session) {
  fs.rmSync(UD, { recursive: true, force: true });
  fs.mkdirSync(UD, { recursive: true });
  if (session) fs.writeFileSync(path.join(UD, 'session.json'), JSON.stringify(session));
  const app = await electron.launch({ args: [ROOT], cwd: ROOT, env: Object.assign({}, process.env, { XY_USER_DATA: UD }) });
  const page = await app.firstWindow();
  const errors = [];
  page.on('console', (m) => { if (m.type() === 'error') { errors.push(m.text()); console.log('[console.error]', m.text()); } });
  page.on('pageerror', (e) => { errors.push(e.message); console.log('[pageerror]', e.message); });
  page._errors = errors;
  await page.waitForFunction(() => document.documentElement.dataset.bootReady === '1', null, { timeout: 30000 });
  return { app, page };
}

const sleep = (page, ms) => page.waitForTimeout(ms);
const activeName = async (page) => (await page.textContent('#tabstrip .tab.active')).replace(/\s+/g, ' ').trim();
const statusText = async (page) => (await page.textContent('#statusLeft')).replace(/\s+/g, ' ').trim();

(async () => {
  fs.rmSync(UD, { recursive: true, force: true });
  fs.rmSync(FILES, { recursive: true, force: true });
  fs.mkdirSync(FILES, { recursive: true });
  const fXml = path.join(FILES, 'sample-assets.xml');
  const fGbk = path.join(FILES, '编码样例-GBK.txt');
  const fMd = path.join(FILES, 'notes.md');
  const fGone = path.join(FILES, 'gone.txt');
  fs.copyFileSync(path.join(DATA, 'sample-assets.xml'), fXml);
  fs.copyFileSync(path.join(DATA, '编码样例-GBK.txt'), fGbk);
  fs.copyFileSync(path.join(DATA, 'notes.md'), fMd);

  // =====================================================================
  console.log('== 启动：3 个页签，当前为 XML；其余页签保持懒加载 ==');
  let ctx = await launchWithSession({ tabs: [fXml, fGbk, fMd], activeIndex: 0, home: false });
  let page = ctx.page;
  await check('当前页签自动打开（默认原文视图，不自动格式化），其余页签为占位（点击打开）', async () => {
    await page.waitForFunction(() => document.querySelectorAll('#viewerRows .vrow').length > 0 && (document.querySelector('#statusLeft')?.textContent || '').includes('格式 XML'), null, { timeout: 20000 });
    await sleep(page, 300);
    assert.ok((await statusText(page)).includes('原文只读'));
    assert.strictEqual(await page.locator('#viewerRows .tok-tag').count(), 0, '默认原文视图不应有语法高亮');
    assert.strictEqual(await page.locator('#tabstrip .tab').count(), 3);
    assert.ok((await activeName(page)).includes('sample-assets.xml'));
    const titles = await page.locator('#tabstrip .tab').evaluateAll((els) => els.map((el) => el.title));
    assert.ok(titles[0].includes('格式：'), titles[0]);
    assert.ok(titles[1].includes('点击打开此文件') && titles[2].includes('点击打开此文件'), JSON.stringify(titles));
    // 当前文件首屏可见
    await page.waitForFunction(() => document.querySelectorAll('#viewerRows .vrow').length > 0, null, { timeout: 15000 });
  });

  await check('点击占位页签才加载：GBK 文件正确显示并识别编码', async () => {
    await page.locator('#tabstrip .tab', { hasText: '编码样例-GBK.txt' }).click();
    await page.waitForFunction(() => (document.querySelector('#tabstrip .tab.active')?.textContent || '').includes('编码样例-GBK.txt'), null, { timeout: 20000 });
    await page.waitForFunction(() => document.querySelectorAll('#viewerRows .vrow').length > 3, null, { timeout: 15000 });
    await sleep(page, 400);
    assert.strictEqual((await page.textContent('#encPill')).trim(), 'GB18030');
    const first = await page.locator('#viewerRows .vrow').first().textContent();
    assert.ok(first.includes('迅阅 · 大文本查看器'), first);
    assert.ok((await statusText(page)).includes('原文只读'));
    assert.strictEqual(await page.locator('#tabstrip .tab').count(), 3);
    const titles = await page.locator('#tabstrip .tab').evaluateAll((els) => els.map((el) => el.title));
    assert.ok(titles[1].includes('格式：'), '加载后应显示格式信息：' + titles[1]);
    assert.ok(titles[2].includes('点击打开此文件'));
  });

  await check('关闭非当前占位页签：直接移除，不产生错误', async () => {
    const before = await page.locator('#tabstrip .tab').count();
    const tab = page.locator('#tabstrip .tab', { hasText: 'notes.md' });
    await tab.hover();
    await tab.locator('.tab-close').click();
    await page.waitForFunction((n) => document.querySelectorAll('#tabstrip .tab').length === n - 1, before, { timeout: 10000 });
    const names = await page.locator('#tabstrip .tab').allTextContents();
    assert.ok(names.some((t) => t.includes('sample-assets.xml')) && names.some((t) => t.includes('编码样例-GBK.txt')));
  });

  await check('关闭当前页签后自动打开相邻的占位页签', async () => {
    await page.locator('#tabstrip .tab', { hasText: '编码样例-GBK.txt' }).locator('.tab-close').click();
    await page.waitForFunction(() => (document.querySelector('#tabstrip .tab.active')?.textContent || '').includes('sample-assets.xml'), null, { timeout: 20000 });
    await page.waitForFunction(() => (document.querySelector('#statusLeft')?.textContent || '').includes('格式 XML') && document.querySelectorAll('#viewerRows .vrow').length > 0, null, { timeout: 20000 });
    await sleep(page, 250);
    assert.ok((await statusText(page)).includes('原文只读'));
    assert.strictEqual(await page.locator('#tabstrip .tab').count(), 1);
  });
  assert.deepStrictEqual(page._errors, []);
  await ctx.app.close();
  await sleep(page, 200).catch(() => {});

  // =====================================================================
  console.log('== 启动：上次停留在首页，全部页签为占位 ==');
  ctx = await launchWithSession({ tabs: [fXml, fGbk, fMd], activeIndex: -1, home: true });
  page = ctx.page;
  await check('直接显示首页与 3 个占位页签，没有自动加载文件', async () => {
    assert.strictEqual(await page.locator('#welcome:not(.hidden)').count(), 1);
    assert.strictEqual(await page.locator('#tabstrip .tab').count(), 3);
    assert.strictEqual(await page.locator('#tabstrip .tab.active').count(), 0);
    assert.ok(await page.isDisabled('#searchInput'));
    const titles = await page.locator('#tabstrip .tab').evaluateAll((els) => els.map((el) => el.title));
    assert.ok(titles.every((t) => t.includes('点击打开此文件')), JSON.stringify(titles));
    assert.ok((await statusText(page)).includes('已保留 3 个标签页'));
  });

  await check('首页点击 JSON-in-TXT 占位页签：加载为原文视图，按需点击格式化', async () => {
    const fJson = path.join(FILES, 'text-content-json.txt');
    fs.copyFileSync(path.join(DATA, 'text-content-json.txt'), fJson);
    // 关闭当前进程，换成带 JSON 的会话
    await ctx.app.close();
    ctx = await launchWithSession({ tabs: [fXml, fJson, fMd], activeIndex: -1, home: true });
    page = ctx.page;
    await page.locator('#tabstrip .tab', { hasText: 'text-content-json.txt' }).click();
    await page.waitForFunction(() => document.querySelectorAll('#viewerRows .vrow').length > 0 && (document.querySelector('#statusLeft')?.textContent || '').includes('格式 JSON'), null, { timeout: 20000 });
    await sleep(page, 350);
    assert.ok((await statusText(page)).includes('原文只读'));
    assert.strictEqual(await page.locator('#viewerRows .tok-key').count(), 0, '默认原文视图不应自动格式化');
    await page.click('#btnViewPretty');
    await page.waitForFunction(() => !!document.querySelector('#viewerRows .tok-key') && (document.querySelector('#statusLeft')?.textContent || '').includes('格式化只读副本'), null, { timeout: 20000 });
    await sleep(page, 350);
    assert.ok((await statusText(page)).includes('格式 JSON'));
    assert.strictEqual(await page.locator('#tabstrip .tab').count(), 3);
  });
  assert.deepStrictEqual(page._errors, []);
  await ctx.app.close();

  // =====================================================================
  console.log('== 启动：上次当前文件已被删除 ==');
  ctx = await launchWithSession({ tabs: [fGone, fXml, fGbk], activeIndex: 0, home: false });
  page = ctx.page;
  await check('跳过缺失文件并提示，自动回到最近的可用页签', async () => {
    await page.waitForFunction(() => (document.querySelector('#tabstrip .tab.active')?.textContent || '').includes('sample-assets.xml'), null, { timeout: 20000 });
    await page.waitForFunction(() => (document.querySelector('#statusLeft')?.textContent || '').includes('格式 XML') && document.querySelectorAll('#viewerRows .vrow').length > 0, null, { timeout: 20000 });
    await sleep(page, 250);
    assert.ok((await statusText(page)).includes('原文只读'));
    assert.strictEqual(await page.locator('#tabstrip .tab').count(), 2);
    const toastText = await page.locator('#toasts').textContent();
    assert.ok(toastText.includes('1 个上次打开的文件已不存在'), toastText);
  });
  assert.deepStrictEqual(page._errors, []);
  await ctx.app.close();

  const failed = results.filter((r) => !r.ok);
  console.log('\n结果：' + (results.length - failed.length) + ' / ' + results.length + ' 项通过' + (failed.length ? '，失败：' + failed.map((f) => f.name).join('；') : ''));
  fs.rmSync(UD, { recursive: true, force: true });
  fs.rmSync(FILES, { recursive: true, force: true });
  if (failed.length) process.exit(1);
})().catch((err) => { console.error(err); process.exit(1); });
