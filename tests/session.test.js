'use strict';

/* 页签历史 / 上次文件恢复 / 点击左上角回首页 的专项测试 */

const { _electron: electron } = require('playwright-core');
const assert = require('assert');
const path = require('path');
const fs = require('fs');

const ROOT = path.join(__dirname, '..');
const DATA = path.join(ROOT, 'test-data');
const UD = path.join(ROOT, 'tests', '.userdata-session');
const FILES = path.join(ROOT, 'tests', '.session-files');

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

async function launch() {
  const app = await electron.launch({ args: [ROOT], cwd: ROOT, env: Object.assign({}, process.env, { XY_USER_DATA: UD }) });
  const page = await app.firstWindow();
  const errors = [];
  page.on('console', (m) => { if (m.type() === 'error') { errors.push(m.text()); console.log('[console.error]', m.text()); } });
  page.on('pageerror', (e) => { errors.push(e.message); console.log('[pageerror]', e.message); });
  page._errors = errors;
  await page.waitForTimeout(500);
  return { app, page };
}

async function sendOpen(app, p) {
  await app.evaluate(({ BrowserWindow }, fp) => {
    BrowserWindow.getAllWindows()[0].webContents.send('app:openFile', { path: fp });
  }, p);
}

(async () => {
  fs.rmSync(UD, { recursive: true, force: true });
  fs.rmSync(FILES, { recursive: true, force: true });
  fs.mkdirSync(FILES, { recursive: true });
  const fXml = path.join(FILES, 'sample-assets.xml');
  const fMd = path.join(FILES, 'notes.md');
  const fJsonTxt = path.join(FILES, 'text-content-json.txt');
  fs.copyFileSync(path.join(DATA, 'sample-assets.xml'), fXml);
  fs.copyFileSync(path.join(DATA, 'notes.md'), fMd);
  fs.copyFileSync(path.join(DATA, 'text-content-json.txt'), fJsonTxt);

  // =====================================================================
  console.log('== 第一次启动：打开 3 个文件后关闭 ==');
  let ctx = await launch();
  let page = ctx.page;
  await check('首次启动（无会话）显示欢迎页并保持 0 个页签', async () => {
    assert.strictEqual(await page.locator('#tabstrip .tab').count(), 0);
    assert.strictEqual(await page.locator('#welcome:not(.hidden)').count(), 1);
  });

  await check('依次打开 XML / MD / JSON-in-TXT，最后一个成为当前页签（均默认原文视图）', async () => {
    await sendOpen(ctx.app, fXml);
    await page.waitForFunction(() => (document.querySelector('#tabstrip .tab.active')?.textContent || '').includes('sample-assets.xml'), null, { timeout: 20000 });
    await page.waitForFunction(() => document.querySelectorAll('#viewerRows .vrow').length > 0 && (document.querySelector('#statusLeft')?.textContent || '').includes('格式 XML'), null, { timeout: 20000 });
    assert.ok((await page.textContent('#statusLeft')).includes('原文只读'));
    await sendOpen(ctx.app, fMd);
    await page.waitForFunction(() => (document.querySelector('#tabstrip .tab.active')?.textContent || '').includes('notes.md'), null, { timeout: 20000 });
    await page.waitForFunction(() => document.querySelectorAll('#viewerRows .vrow').length > 0, null, { timeout: 20000 });
    await sendOpen(ctx.app, fJsonTxt);
    await page.waitForFunction(() => (document.querySelector('#tabstrip .tab.active')?.textContent || '').includes('text-content-json.txt'), null, { timeout: 20000 });
    await page.waitForFunction(() => document.querySelectorAll('#viewerRows .vrow').length > 0 && (document.querySelector('#statusLeft')?.textContent || '').includes('格式 JSON'), null, { timeout: 20000 });
    await page.waitForTimeout(400);
    assert.strictEqual(await page.locator('#viewerRows .tok-key').count(), 0, '默认不应自动格式化 JSON');
    const tabs = await page.locator('#tabstrip .tab').allTextContents();
    assert.strictEqual(tabs.length, 3);
    assert.ok(tabs[0].includes('sample-assets.xml') && tabs[1].includes('notes.md') && tabs[2].includes('text-content-json.txt'));
    assert.ok((await page.textContent('#statusLeft')).includes('格式 JSON'));
  });
  assert.deepStrictEqual(ctx.page._errors, []);
  await ctx.app.close();

  // =====================================================================
  console.log('== 第二次启动：自动恢复页签；缺失文件跳过 ==');
  fs.unlinkSync(fMd); // 模拟上次打开的文件已被删除
  ctx = await launch();
  page = ctx.page;
  await check('启动自动恢复上次的页签并直接显示上次当前文件（默认原文视图，不自动格式化）', async () => {
    await page.waitForFunction(() => document.querySelectorAll('#tabstrip .tab').length === 2, null, { timeout: 30000 });
    await page.waitForFunction(() => (document.querySelector('#tabstrip .tab.active')?.textContent || '').includes('text-content-json.txt'), null, { timeout: 20000 });
    await page.waitForFunction(() => document.querySelectorAll('#viewerRows .vrow').length > 0 && (document.querySelector('#statusLeft')?.textContent || '').includes('格式 JSON'), null, { timeout: 20000 });
    await page.waitForTimeout(400);
    assert.ok((await page.textContent('#statusLeft')).includes('原文只读'));
    assert.strictEqual(await page.locator('#viewerRows .tok-key').count(), 0, '恢复后默认原文视图不应自动格式化');
    const tabs = await page.locator('#tabstrip .tab').allTextContents();
    assert.ok(tabs.length === 2 && tabs[0].includes('sample-assets.xml') && tabs[1].includes('text-content-json.txt'), tabs.join(' | '));
    assert.ok((await page.locator('#welcome.hidden').count()) === 1);
    // 缺失文件提示
    const toastText = await page.locator('#toasts').textContent();
    assert.ok(toastText.includes('1 个上次打开的文件已不存在'), toastText);
    console.log('       已恢复 2 个页签，缺失的 notes.md 已跳过并提示');
  });

  // 点击“非激活”的页签，默认仍是原文视图；点击「自动分行」后才排版
  await check('点击已恢复的非当前页签：默认原文视图，按需点击「自动分行」进入排版视图', async () => {
    await page.locator('#tabstrip .tab', { hasText: 'sample-assets.xml' }).click();
    await page.waitForFunction(() => (document.querySelector('#tabstrip .tab.active')?.textContent || '').includes('sample-assets.xml'), null, { timeout: 15000 });
    await page.waitForFunction(() => document.querySelectorAll('#viewerRows .vrow').length > 0 && (document.querySelector('#statusLeft')?.textContent || '').includes('格式 XML'), null, { timeout: 20000 });
    await page.waitForTimeout(350);
    assert.ok((await page.textContent('#statusLeft')).includes('原文只读'));
    assert.strictEqual(await page.locator('#viewerRows .tok-tag').count(), 0);
    await page.click('#btnViewPretty');
    await page.waitForFunction(() => (document.querySelector('#statusLeft')?.textContent || '').includes('自动分行只读副本') && (document.querySelector('#statusLeft')?.textContent || '').includes('格式 XML'), null, { timeout: 20000 });
    await page.waitForTimeout(300);
    assert.ok((await page.locator('#viewerRows .tok-tag').count()) > 0, '排版后应有 XML 语法高亮');
  });

  await check('点击左上角「迅阅」回首页：保留全部页签且不选中任何页签', async () => {
    const before = await page.locator('#tabstrip .tab').count();
    await page.click('#brandHome');
    await page.waitForTimeout(500);
    assert.strictEqual(await page.locator('#welcome:not(.hidden)').count(), 1);
    assert.strictEqual(await page.locator('#tabstrip .tab').count(), before);
    assert.strictEqual(await page.locator('#tabstrip .tab.active').count(), 0);
    assert.ok(await page.isDisabled('#searchInput'));
    const status = (await page.textContent('#statusLeft')).replace(/\s+/g, ' ').trim();
    assert.ok(status.includes('首页') && status.includes('已保留 2 个标签页'), status);
    // 首页状态下仍保留最近记录与打开入口
    assert.ok(await page.locator('.recent-card').count() >= 2);
    assert.ok(await page.locator('#btnWelcomeOpen').isEnabled());
    await page.waitForTimeout(450); // 等会话落盘
  });
  assert.deepStrictEqual(page._errors, []);
  await ctx.app.close();

  // =====================================================================
  console.log('== 第三次启动：上次停留在首页 ==');
  ctx = await launch();
  page = ctx.page;
  await check('上次关闭时停在首页：启动显示首页且页签仍全部保留', async () => {
    await page.waitForFunction(() => document.querySelectorAll('#tabstrip .tab').length === 2, null, { timeout: 30000 });
    await page.waitForTimeout(500);
    assert.strictEqual(await page.locator('#welcome:not(.hidden)').count(), 1);
    assert.strictEqual(await page.locator('#tabstrip .tab.active').count(), 0);
    const tabs = await page.locator('#tabstrip .tab').allTextContents();
    assert.ok(tabs[0].includes('sample-assets.xml') && tabs[1].includes('text-content-json.txt'));
  });

  await check('从首页点击页签即可继续查看（默认原文，可手动格式化）', async () => {
    await page.locator('#tabstrip .tab', { hasText: 'text-content-json.txt' }).click();
    await page.waitForFunction(() => (document.querySelector('#tabstrip .tab.active')?.textContent || '').includes('text-content-json.txt'), null, { timeout: 15000 });
    await page.waitForFunction(() => document.querySelectorAll('#viewerRows .vrow').length > 0 && (document.querySelector('#statusLeft')?.textContent || '').includes('格式 JSON'), null, { timeout: 20000 });
    await page.waitForTimeout(400);
    assert.ok((await page.textContent('#statusLeft')).includes('原文只读'));
    assert.strictEqual(await page.locator('#viewerRows .tok-key').count(), 0);
    await page.click('#btnViewPretty');
    await page.waitForFunction(() => !!document.querySelector('#viewerRows .tok-key') && (document.querySelector('#statusLeft')?.textContent || '').includes('格式化只读副本'), null, { timeout: 20000 });
    await page.waitForTimeout(400);
  });

  await check('关闭一个页签后会话同步更新', async () => {
    const tab = page.locator('#tabstrip .tab', { hasText: 'sample-assets.xml' });
    await tab.locator('.tab-close').click();
    await page.waitForFunction(() => document.querySelectorAll('#tabstrip .tab').length === 1, null, { timeout: 10000 });
    await page.waitForTimeout(450);
  });
  assert.deepStrictEqual(page._errors, []);
  await ctx.app.close();

  // =====================================================================
  console.log('== 第四次启动：只剩 1 个页签，自动显示该文件 ==');
  ctx = await launch();
  page = ctx.page;
  await check('再次启动自动恢复剩余的唯一页签并直接显示（原文视图），可手动格式化', async () => {
    await page.waitForFunction(() => document.querySelectorAll('#tabstrip .tab').length === 1, null, { timeout: 30000 });
    await page.waitForFunction(() => (document.querySelector('#tabstrip .tab.active')?.textContent || '').includes('text-content-json.txt'), null, { timeout: 20000 });
    await page.waitForFunction(() => document.querySelectorAll('#viewerRows .vrow').length > 0 && (document.querySelector('#statusLeft')?.textContent || '').includes('格式 JSON'), null, { timeout: 20000 });
    await page.waitForTimeout(300);
    assert.ok((await page.textContent('#statusLeft')).includes('格式 JSON'));
    assert.ok((await page.textContent('#statusLeft')).includes('原文只读'));
    assert.strictEqual(await page.locator('#viewerRows .tok-key').count(), 0, '恢复后默认不自动格式化');
    await page.click('#btnViewPretty');
    await page.waitForFunction(() => !!document.querySelector('#viewerRows .tok-key') && (document.querySelector('#statusLeft')?.textContent || '').includes('格式化只读副本'), null, { timeout: 20000 });
    await page.waitForTimeout(300);
  });
  assert.deepStrictEqual(page._errors, []);
  await ctx.app.close();

  const failed = results.filter((r) => !r.ok);
  console.log('\n结果：' + (results.length - failed.length) + ' / ' + results.length + ' 项通过' + (failed.length ? '，失败：' + failed.map((f) => f.name).join('；') : ''));
  fs.rmSync(UD, { recursive: true, force: true });
  fs.rmSync(FILES, { recursive: true, force: true });
  if (failed.length) process.exit(1);
})().catch((err) => { console.error(err); process.exit(1); });
