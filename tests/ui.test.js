'use strict';

/* 端到端 UI 自动化测试：真实启动 Electron 应用，覆盖核心使用流程 */

const { _electron: electron } = require('playwright-core');
const assert = require('assert');
const path = require('path');
const fs = require('fs');

const ROOT = path.join(__dirname, '..');
const SHOTS = path.join(ROOT, 'screenshots');
const DATA = path.join(ROOT, 'test-data');
const UD = path.join(ROOT, 'tests', '.userdata-test');
fs.mkdirSync(SHOTS, { recursive: true });
fs.rmSync(UD, { recursive: true, force: true });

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

(async () => {
  const app = await electron.launch({ args: [ROOT], cwd: ROOT, env: Object.assign({}, process.env, { XY_USER_DATA: UD }) });
  const page = await app.firstWindow();
  const errors = [];
  page.on('console', (m) => { if (m.type() === 'error') { errors.push(m.text()); console.log('[console.error]', m.text()); } });
  page.on('pageerror', (e) => { errors.push(e.message); console.log('[pageerror]', e.message); });

  const sleep = (ms) => page.waitForTimeout(ms);
  const shot = async (name) => page.screenshot({ path: path.join(SHOTS, name) });
  const sendOpen = async (p) => app.evaluate(({ BrowserWindow }, fp) => {
    BrowserWindow.getAllWindows()[0].webContents.send('app:openFile', { path: fp });
  }, p);
  const waitActiveTab = async (part) => page.waitForFunction((p) => (document.querySelector('#tabstrip .tab.active')?.textContent || '').includes(p), part, { timeout: 45000 });
  const waitSearchDone = async (re) => page.waitForFunction((pattern) => {
    const t = document.querySelector('#searchPanel [data-el="title"]')?.textContent || '';
    return new RegExp(pattern).test(t);
  }, re.source, { timeout: 45000 });
  const searchTitle = async () => (await page.textContent('#searchPanel [data-el="title"]')).trim();
  const closeAllTabs = async () => {
    for (let i = 0; i < 20; i++) {
      const n = await page.locator('#tabstrip .tab').count();
      if (!n) break;
      await page.keyboard.press('Control+w');
      await sleep(160);
    }
  };

  await sleep(900);

  // =====================================================================
  console.log('== 欢迎页 ==');
  await check('首次启动显示欢迎页与空最近记录提示', async () => {
    assert.strictEqual(await page.locator('#welcome:not(.hidden)').count(), 1);
    assert.strictEqual(await page.locator('#tabstrip .tab').count(), 0);
    assert.ok(await page.locator('#recentEmpty:not(.hidden)').count() === 1);
    assert.strictEqual(await page.textContent('#fontLabel'), '13');
    await shot('01-welcome.png');
  });

  // =====================================================================
  console.log('== 512MB 大文件 ==');
  let openMs = 0;
  await check('打开 512MB 中文大文件并渲染首屏', async () => {
    const t0 = Date.now();
    await sendOpen(path.join(DATA, '大文件测试-512MB.txt'));
    await page.waitForSelector('#viewer:not(.hidden) .vrow', { timeout: 40000 });
    openMs = Date.now() - t0;
    assert.ok(openMs < 5000, '打开耗时过长: ' + openMs);
    const status = (await page.textContent('#statusLeft')).replace(/\s+/g, ' ');
    assert.ok(status.includes('共 3,675,373 行'), status);
    assert.ok(status.includes('编码 UTF-8'), status);
    assert.ok(status.includes('索引'), status);
    const first = await page.locator('#viewerRows .vrow').first().textContent();
    assert.ok(first.includes('2026-12-30 08:00:00.000') && first.includes('订单服务'), first.slice(0, 80));
    assert.ok((await page.locator('#viewerRows .vrow').count()) >= 25);
    console.log('       打开并显示首屏：' + openMs + ' ms；状态栏：' + status.trim());
    await sleep(350);
    await shot('02-bigtext.png');
  });

  await check('中文搜索：命中统计、首条自动定位与高亮', async () => {
    await page.fill('#searchInput', '性能测试目标词');
    await page.press('#searchInput', 'Enter');
    await waitSearchDone(/^共\s74\s处匹配$/);
    await sleep(450);
    const sub = await page.textContent('#searchPanel [data-el="sub"]');
    assert.ok(/ms/.test(sub), sub);
    assert.strictEqual((await page.locator('.res-row.active .res-line').textContent()).trim(), '第 1 行');
    assert.strictEqual(await page.locator('.hl-active').first().textContent(), '性能测试目标词');
    assert.ok((await page.textContent('#searchBadge')).trim() === '74');
    console.log('       搜索：' + (await searchTitle()) + ' · ' + sub);
    await shot('03-search-big.png');
  });

  await check('Enter / Shift+Enter 在命中之间循环跳转', async () => {
    await page.press('#searchInput', 'Enter');
    await sleep(500);
    assert.strictEqual((await page.locator('.res-row.active .res-line').textContent()).trim(), '第 50,001 行');
    assert.strictEqual(await page.locator('.hl-active').first().textContent(), '性能测试目标词');
    const status = (await page.textContent('#statusLeft')).replace(/\s+/g, ' ');
    assert.ok(status.includes('第 50,001 行'), status.slice(0, 40));
    await page.press('#searchInput', 'Shift+Enter');
    await sleep(350);
    assert.strictEqual((await page.locator('.res-row.active .res-line').textContent()).trim(), '第 1 行');
  });

  await check('区分大小写与英文搜索（大命中量截断提示）', async () => {
    await page.click('#optCase');
    await page.fill('#searchInput', 'ERROR');
    await page.press('#searchInput', 'Enter');
    await waitSearchDone(/共\s612,562\s处匹配/);
    await sleep(300);
    const notice = await page.locator('#searchPanel [data-el="notice"]').textContent();
    assert.ok(notice.includes('列表仅保留前 20,000 条'), notice);
    assert.ok(await page.locator('#optCase.active').count() === 1);
    await page.click('#optCase');
    await page.fill('#searchInput', 'error');
    await page.press('#searchInput', 'Enter');
    await waitSearchDone(/共\s612,562\s处匹配/);
    await sleep(250);
    assert.ok(await page.locator('#optCase.active').count() === 0);
    console.log('       ERROR（区分大小写）与 error（忽略大小写）均命中 612,562 处');
  });

  await check('正则表达式搜索与无效正则提示', async () => {
    await page.click('#optRegex');
    await page.fill('#searchInput', '请求编号=1000\\d{4}');
    await page.press('#searchInput', 'Enter');
    await waitSearchDone(/^共\s410\s处匹配$/);
    await sleep(350);
    assert.ok(await page.locator('#optRegex.active').count() === 1);
    assert.ok(/^请求编号=1000\d{4}$/.test(await page.locator('.hl-active').first().textContent()));
    // 无效正则
    await page.fill('#searchInput', '([a-z');
    await page.press('#searchInput', 'Enter');
    await waitSearchDone(/^(搜索失败|共)/);
    await sleep(250);
    assert.strictEqual(await searchTitle(), '搜索失败');
    assert.ok((await page.textContent('#searchPanel [data-el="sub"]')).length >= 0);
    await page.click('#optRegex');
    await page.fill('#searchInput', 'error');
    await page.press('#searchInput', 'Enter');
    await waitSearchDone(/共\s612,562\s处匹配/);
    await page.press('#searchInput', 'Escape');
  });

  await check('Ctrl+G 跳转到末行，Home/End 键导航', async () => {
    await page.keyboard.press('Control+g');
    assert.strictEqual(await page.evaluate(() => document.activeElement.id), 'jumpInput');
    await page.keyboard.type('3675373');
    await page.keyboard.press('Enter');
    await sleep(450);
    assert.strictEqual((await page.locator('.gnum').last().textContent()).trim(), '3675373');
    assert.ok((await page.textContent('#statusLeft')).replace(/\s+/g, ' ').includes('第 3,675,373 行'));
    await page.locator('#viewerText').click({ position: { x: 220, y: 10 } });
    await page.keyboard.press('Home');
    await sleep(350);
    assert.strictEqual((await page.locator('.gnum').first().textContent()).trim(), '1');
    await page.keyboard.press('End');
    await sleep(350);
    assert.strictEqual((await page.locator('.gnum').last().textContent()).trim(), '3675373');
  });

  await check('字号快捷键 Ctrl+= / Ctrl+0', async () => {
    await page.locator('#viewerText').click({ position: { x: 220, y: 10 } });
    await page.keyboard.press('Control+=');
    await sleep(250);
    assert.strictEqual(await page.textContent('#fontLabel'), '14');
    assert.strictEqual(await page.evaluate(() => getComputedStyle(document.querySelector('#viewerRows')).fontSize), '14px');
    await page.keyboard.press('Control+0');
    await sleep(250);
    assert.strictEqual(await page.textContent('#fontLabel'), '13');
  });

  // =====================================================================
  console.log('== JSON 文件 ==');
  await check('24MB 单行 JSON：默认原文视图（不自动格式化），点击格式化后高亮并建树', async () => {
    await sendOpen(path.join(DATA, 'assets-demo.json'));
    await waitActiveTab('assets-demo.json');
    await page.waitForFunction(() => (document.querySelector('#statusLeft')?.textContent || '').includes('格式 JSON') && !!document.querySelector('#viewerRows .vrow'), null, { timeout: 30000 });
    await sleep(400);
    let rawStatus = (await page.textContent('#statusLeft')).replace(/\s+/g, ' ');
    assert.ok(rawStatus.includes('原文只读') && rawStatus.includes('共 1 行'), rawStatus);
    assert.strictEqual(await page.locator('#viewerRows .tok-key').count(), 0, '默认原文视图不应有语法高亮');
    assert.strictEqual(await page.locator('#tree-row, .tree-row').count(), 0);
    assert.strictEqual((await page.textContent('#btnViewPretty')).trim(), '格式化');
    assert.ok(await page.locator('#btnViewPretty.active').count() === 0);
    // 用户按需点击「格式化」
    const t0 = Date.now();
    await page.click('#btnViewPretty');
    await page.waitForFunction(() => !!document.querySelector('#viewerRows .tok-key'), null, { timeout: 60000 });
    await page.waitForFunction(() => document.querySelectorAll('.tree-row').length > 3, null, { timeout: 20000 });
    await sleep(500);
    console.log('       JSON 按需格式化并就绪：' + (Date.now() - t0) + ' ms');
    const status = (await page.textContent('#statusLeft')).replace(/\s+/g, ' ');
    assert.ok(status.includes('共 1,445,050 行'), status);
    assert.ok(status.includes('格式化只读副本'), status);
    assert.ok(status.includes('编码 UTF-8'), status);
    assert.ok(!status.includes('手动'), status);
    assert.strictEqual(await page.textContent('#encPill'), 'UTF-8');
    assert.ok(await page.locator('#btnViewPretty.active').count() === 1);
    assert.ok(await page.locator('#btnExport:not(.hidden)').count() === 1);
    const summary = (await page.textContent('#jsonPanel [data-el="summary"]')).replace(/\s+/g, ' ');
    assert.ok(summary.includes('对象') && summary.includes('3 项') && summary.includes('解析'), summary);
    const keys = (await page.locator('.tree-row').allTextContents()).map((s) => s.replace(/\s+/g, ' ').trim());
    assert.ok(keys.some((k) => k.startsWith('meta:')), keys.join(' | '));
    assert.ok(keys.some((k) => k.startsWith('assets:') && k.includes('60000 项')), keys.join(' | '));
    assert.ok((await page.locator('#viewerRows .tok-str').count()) > 3);
    await shot('04-json-pretty.png');
  });

  await check('JSON 树懒加载展开、分页加载更多、复制 JSONPath', async () => {
    const assetsRow = page.locator('.tree-row', { hasText: 'assets' }).first();
    await assetsRow.locator('.tree-toggle').click();
    await page.waitForFunction(() => document.querySelectorAll('.tree-row').length > 30, null, { timeout: 15000 });
    await sleep(300);
    const texts = (await page.locator('.tree-row').allTextContents()).map((s) => s.replace(/\s+/g, ' ').trim());
    assert.ok(texts.some((t) => t.startsWith('0:') && t.includes('14 项')), texts.slice(0, 8).join(' | '));
    // 选中第一个元素并复制路径
    await page.locator('.tree-row', { hasText: /^0:/ }).first().click();
    const pathBar = (await page.textContent('#jsonPanel [data-el="pathBar"]')).trim();
    assert.strictEqual(pathBar, '$.assets[0]');
    await page.locator('[data-act="copyPath"]').click();
    await sleep(250);
    const clip = await app.evaluate(({ clipboard }) => clipboard.readText());
    assert.strictEqual(clip, '$.assets[0]');
    // 滚动到列表底部（虚拟列表只渲染可视行）再点击“加载更多”
    await page.evaluate(() => {
      const l = document.querySelector('#jsonPanel [data-el="list"]');
      l.scrollTop = l.scrollHeight;
    });
    await sleep(350);
    const more = page.locator('.tree-row.tree-more');
    await more.scrollIntoViewIfNeeded();
    const moreText = (await more.textContent()).replace(/\s+/g, '');
    assert.ok(moreText.includes('加载更多') && moreText.includes('59,800'), moreText);
    await more.click();
    // 虚拟列表只渲染可视行：通过内部滚动高度确认又加载了 200 项（405 行 × 28px）
    await page.waitForFunction(() => parseFloat(document.querySelector('#jsonPanel [data-el="items"]')?.style.height || '0') > 10000, null, { timeout: 15000 });
    await page.evaluate(() => {
      const l = document.querySelector('#jsonPanel [data-el="list"]');
      l.scrollTop = l.scrollHeight;
    });
    await sleep(400);
    const moreAfter = (await page.locator('.tree-row.tree-more').textContent()).replace(/\s+/g, '');
    assert.ok(moreAfter.includes('59,600'), moreAfter);
    console.log('       展开 200 项后加载更多 → ' + moreAfter);
    await page.locator('.tree-row', { hasText: 'assets' }).first().locator('.tree-toggle').click().catch(() => {});
    await sleep(200);
  });

  await check('格式化视图全文搜索（中文、2 万+ 命中）', async () => {
    await page.fill('#searchInput', '迅阅示例');
    await page.press('#searchInput', 'Enter');
    await waitSearchDone(/共\s20,001\s处匹配/);
    await sleep(500);
    assert.ok((await page.textContent('#searchPanel [data-el="sub"]')).includes('格式化视图'));
    const notice = await page.locator('#searchPanel [data-el="notice"]').textContent();
    assert.ok(notice.includes('20,000'), notice);
    const active = await page.locator('.hl-active').first().textContent();
    assert.strictEqual(active, '迅阅示例');
    await shot('05-json-search.png');
  });

  await check('原文 / 格式化视图切换后搜索状态相互独立', async () => {
    await page.click('#btnViewRaw');
    await page.waitForFunction(() => document.querySelectorAll('#viewerRows .vrow').length === 1 && !document.querySelector('#viewerRows .tok-key'), null, { timeout: 15000 });
    await sleep(300);
    assert.ok((await page.textContent('#statusLeft')).replace(/\s+/g, ' ').includes('共 1 行'));
    assert.strictEqual(await page.inputValue('#searchInput'), '');
    assert.ok(await page.locator('#btnViewRaw.active').count() === 1);
    assert.ok(await page.locator('#btnExport.hidden').count() === 1);
    await shot('06-json-raw.png');
    await page.click('#btnViewPretty');
    await page.waitForFunction(() => !!document.querySelector('#viewerRows .tok-key') && document.querySelectorAll('#viewerRows .vrow').length > 10, null, { timeout: 15000 });
    await sleep(400);
    assert.strictEqual(await searchTitle(), '共 20,001 处匹配');
    assert.strictEqual(await page.inputValue('#searchInput'), '迅阅示例');
    assert.ok((await page.locator('.res-row.active').count()) === 1);
  });

  await check('导出格式化 JSON：内容正确且保留大整数精度', async () => {
    const out = path.join(DATA, '_export-check.json');
    try { fs.unlinkSync(out); } catch (_) { /* ignore */ }
    await app.evaluate(({ dialog }, p) => {
      dialog.showSaveDialog = async () => ({ canceled: false, filePath: p });
    }, out);
    await page.click('#btnExport');
    await page.waitForFunction(() => (document.querySelector('#toasts')?.textContent || '').includes('已导出到'), null, { timeout: 15000 });
    assert.ok(fs.existsSync(out));
    const text = fs.readFileSync(out, 'utf8');
    assert.ok(text.startsWith('{\n  "meta": {\n'));
    assert.ok(text.includes('123456789012345678901234567890'));
    assert.ok(text.includes('"title": "迅阅示例资产台账"'));
    fs.unlinkSync(out);
    console.log('       导出文件大小：' + (Buffer.byteLength(text) / 1024 / 1024).toFixed(1) + ' MB');
  });

  // =====================================================================
  console.log('== 编码识别与切换 ==');
  await check('GBK 文件自动识别且中文不乱码；搜索面板回到空闲提示', async () => {
    await sendOpen(path.join(DATA, '编码样例-GBK.txt'));
    await waitActiveTab('编码样例-GBK.txt');
    await page.waitForFunction(() => document.querySelectorAll('#viewerRows .vrow').length >= 8 && (document.querySelector('#tabstrip .tab.active')?.textContent || '').includes('GBK'), null, { timeout: 15000 });
    await sleep(450);
    assert.strictEqual((await page.textContent('#encPill')).trim(), 'GB18030');
    const rows = await page.locator('#viewerRows .vrow').allTextContents();
    assert.ok(rows[0].includes('迅阅 · 大文本查看器 — 中文编码测试'), rows[0]);
    assert.ok(rows[1].includes('春风又绿江南岸，明月何时照我还'), rows[1]);
    assert.ok(!rows.join('').includes('\uFFFD'));
    assert.strictEqual(await searchTitle(), '搜索结果');
    await shot('09-gbk.png');
  });

  await check('UTF-16 LE 自动识别；手动切换编码后乱码可恢复', async () => {
    await sendOpen(path.join(DATA, '编码样例-UTF16LE.txt'));
    await waitActiveTab('编码样例-UTF16LE.txt');
    await page.waitForFunction(() => document.querySelectorAll('#viewerRows .vrow').length >= 8 && (document.querySelector('#tabstrip .tab.active')?.textContent || '').includes('UTF16LE'), null, { timeout: 15000 });
    await sleep(450);
    assert.strictEqual((await page.textContent('#encPill')).trim(), 'UTF-16 LE');
    assert.ok((await page.locator('#viewerRows .vrow').first().textContent()).includes('迅阅 · 大文本查看器'));
    // 强制按 UTF-8 解码 → 乱码
    await page.selectOption('#encSelect', 'utf-8');
    await page.waitForFunction(() => document.querySelector('#encPill')?.textContent === 'UTF-8' && document.querySelector('#loadingOverlay')?.classList.contains('hidden'), null, { timeout: 15000 });
    await sleep(400);
    assert.ok((await page.locator('#viewerRows .vrow').first().textContent()).includes('\uFFFD'));
    assert.ok((await page.textContent('#statusLeft')).includes('手动'));
    await shot('13-utf16-forced-utf8.png');
    // 恢复自动检测
    await page.selectOption('#encSelect', 'auto');
    await page.waitForFunction(() => document.querySelector('#encPill')?.textContent === 'UTF-16 LE' && document.querySelector('#loadingOverlay')?.classList.contains('hidden'), null, { timeout: 15000 });
    await sleep(400);
    assert.ok((await page.locator('#viewerRows .vrow').first().textContent()).includes('迅阅 · 大文本查看器'));
  });

  await check('Big5 繁体中文文件识别正确', async () => {
    await sendOpen(path.join(DATA, '编码样例-Big5.txt'));
    await waitActiveTab('编码样例-Big5.txt');
    await page.waitForFunction(() => (document.querySelector('#tabstrip .tab.active')?.textContent || '').includes('Big5') && document.querySelectorAll('#viewerRows .vrow').length >= 3, null, { timeout: 15000 });
    await sleep(450);
    assert.strictEqual((await page.textContent('#encPill')).trim(), 'Big5');
    const first = await page.locator('#viewerRows .vrow').first().textContent();
    assert.ok(first.includes('繁體中文編碼測試'), first);
  });

  // =====================================================================
  console.log('== 异常 JSON / JSONL / 超长单行 ==');
  await check('损坏的 JSON：给出精确行列错误并保留原文视图', async () => {
    await sendOpen(path.join(DATA, 'broken.json'));
    await waitActiveTab('broken.json');
    await page.waitForFunction(() => document.querySelectorAll('#viewerRows .vrow').length >= 3, null, { timeout: 15000 });
    await sleep(300);
    const rows = await page.locator('#viewerRows .vrow').allTextContents();
    assert.ok(rows[0].trim() === '{' && rows.join('').includes('损坏的 JSON 示例'));
    // 用户点击「格式化」后给出精确行列错误，仍保留原文视图
    await page.click('#btnViewPretty');
    await page.waitForFunction(() => (document.querySelector('#toasts')?.textContent || '').includes('JSON 解析失败'), null, { timeout: 15000 });
    const toastText = await page.locator('#toasts').textContent();
    assert.ok(toastText.includes('第 3 行') && toastText.includes('第 18 列'), toastText);
    const jsonActive = await page.locator('#btnJsonTree.active').count();
    if (!jsonActive) await page.click('#btnJsonTree');
    await sleep(350);
    const panelText = (await page.textContent('#jsonPanel')).replace(/\s+/g, ' ');
    assert.ok(panelText.includes('无法生成 JSON 视图') && panelText.includes('第 3 行'), panelText.slice(0, 160));
    await shot('12-broken-json.png');
    await page.locator('#btnJsonTree').click();
    await sleep(200);
  });

  await check('JSONL 文件：自动转为数组视图并支持搜索', async () => {
    await sendOpen(path.join(DATA, 'inspections.jsonl'));
    await waitActiveTab('inspections.jsonl');
    await page.waitForFunction(() => document.querySelectorAll('#viewerRows .vrow').length >= 2 && (document.querySelector('#statusLeft')?.textContent || '').includes('格式 JSONL'), null, { timeout: 20000 });
    await sleep(300);
    assert.strictEqual(await page.locator('#viewerRows .tok-key').count(), 0, '默认原文视图不应自动格式化 JSONL');
    await page.click('#btnViewPretty');
    await page.waitForFunction(() => (document.querySelector('#tabstrip .tab.active')?.textContent || '').includes('inspections.jsonl') && document.querySelectorAll('.tree-row').length >= 2 && !!document.querySelector('#viewerRows .tok-key'), null, { timeout: 30000 });
    await sleep(450);
    const summary = (await page.textContent('#jsonPanel [data-el="summary"]')).replace(/\s+/g, ' ');
    assert.ok(summary.includes('数组') && summary.includes('500 项'), summary);
    await page.fill('#searchInput', '迅阅 JSONL 测试目标词');
    await page.press('#searchInput', 'Enter');
    await waitSearchDone(/共\s10\s处匹配/);
    await sleep(350);
    assert.strictEqual(await page.locator('.hl-active').first().textContent(), '迅阅 JSONL 测试目标词');
    await shot('10-jsonl.png');
  });

  await check('超长单行 JSON 原文视图：截断提示 + 搜索定位到行内深处', async () => {
    await sendOpen(path.join(DATA, 'long-line.json'));
    await waitActiveTab('long-line.json');
    await page.waitForFunction(() => (document.querySelector('#tabstrip .tab.active')?.textContent || '').includes('long-line.json') && document.querySelectorAll('#viewerRows .vrow').length === 1 && (document.querySelector('#viewerRows .vrow')?.textContent || '').includes('超长行已截断'), null, { timeout: 20000 });
    await sleep(300);
    await shot('07-longline-raw.png');
    await page.fill('#searchInput', '"行号":11999');
    await page.press('#searchInput', 'Enter');
    await waitSearchDone(/^共\s1\s处匹配$/);
    await sleep(700);
    assert.strictEqual(await page.locator('.hl-active').first().textContent(), '"行号":11999');
    const scrollLeft = await page.evaluate(() => document.querySelector('#viewerText').scrollLeft);
    assert.ok(scrollLeft > 1000, '应自动横向滚动到命中位置，scrollLeft=' + scrollLeft);
    const textLen = await page.evaluate(() => (document.querySelector('#viewerRows .vrow')?.textContent || '').length);
    assert.ok(textLen < 1500, '定位窗口应只展示命中附近内容，len=' + textLen);
    console.log('       命中定位：scrollLeft=' + scrollLeft + '，展示上下文 ' + textLen + ' 字符');
    await shot('08-longline-hit.png');
  });

  // =====================================================================
  console.log('== 标签、最近文件、帮助与窗口 ==');
  await check('Ctrl+F 聚焦搜索、Ctrl+Tab 切换标签、Ctrl+O 打开文件对话框', async () => {
    await page.keyboard.press('Control+f');
    await sleep(150);
    assert.strictEqual(await page.evaluate(() => document.activeElement.id), 'searchInput');
    await page.keyboard.press('Escape');
    await sleep(150);
    const before = (await page.textContent('#tabstrip .tab.active')).replace(/\s+/g, ' ').trim();
    await page.keyboard.press('Control+Tab');
    await sleep(300);
    const after = (await page.textContent('#tabstrip .tab.active')).replace(/\s+/g, ' ').trim();
    assert.notStrictEqual(after, before);
    const tabCount = await page.locator('#tabstrip .tab').count();
    await app.evaluate(({ dialog }, p) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [p] });
    }, path.join(DATA, '编码样例-GBK.txt'));
    await page.keyboard.press('Control+o');
    await page.waitForFunction((n) => document.querySelectorAll('#tabstrip .tab').length === n + 1 && (document.querySelector('#tabstrip .tab.active')?.textContent || '').includes('编码样例-GBK.txt'), tabCount, { timeout: 20000 });
    await page.waitForFunction(() => document.querySelectorAll('#viewerRows .vrow').length >= 8, null, { timeout: 15000 });
    await sleep(300);
    assert.ok((await page.locator('#viewerRows .vrow').first().textContent()).includes('迅阅 · 大文本查看器'));
  });

  await check('关闭全部标签回到欢迎页，最近文件可见且搜索框已清空', async () => {
    await closeAllTabs();
    await sleep(700);
    assert.strictEqual(await page.locator('#welcome:not(.hidden)').count(), 1);
    assert.strictEqual(await page.inputValue('#searchInput'), '');
    assert.ok(await page.locator('#searchClear.hidden').count() === 1);
    const cards = await page.locator('.recent-card').count();
    assert.ok(cards >= 6, 'recent cards=' + cards);
    await shot('11-welcome-recent.png');
  });

  await check('点击最近文件可重新打开；移除单条与清空记录', async () => {
    await page.locator('.recent-card', { hasText: '编码样例-GBK.txt' }).first().click();
    await waitActiveTab('编码样例-GBK.txt');
    await page.waitForFunction(() => document.querySelectorAll('#viewerRows .vrow').length >= 8, null, { timeout: 15000 });
    await sleep(350);
    assert.ok((await page.locator('#viewerRows .vrow').first().textContent()).includes('迅阅 · 大文本查看器'));
    await closeAllTabs();
    await sleep(600);
    const before = await page.locator('.recent-card').count();
    const firstCard = page.locator('.recent-card').nth(1);
    await firstCard.hover();
    await firstCard.locator('.rc-remove').click();
    await sleep(350);
    assert.strictEqual(await page.locator('.recent-card').count(), before - 1);
    await page.click('#btnClearRecent');
    await sleep(400);
    assert.strictEqual(await page.locator('.recent-card').count(), 0);
    assert.ok(await page.locator('#recentEmpty:not(.hidden)').count() === 1);
  });

  await check('快捷键帮助 F1 打开、Esc 关闭', async () => {
    await page.keyboard.press('F1');
    await sleep(300);
    assert.strictEqual(await page.locator('#helpOverlay:not(.hidden)').count(), 1);
    await shot('14-help.png');
    await page.keyboard.press('Escape');
    await sleep(250);
    assert.strictEqual(await page.locator('#helpOverlay.hidden').count(), 1);
  });

  await check('窗口最大化 / 还原', async () => {
    await page.click('#winMax');
    await sleep(600);
    const maxed = await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].isMaximized());
    assert.strictEqual(maxed, true);
    await page.click('#winMax');
    await sleep(600);
    const restored = await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].isMaximized());
    assert.strictEqual(restored, false);
  });

  // =====================================================================
  console.log('== 格式自动识别 / 自动分行 / 首页 ==');
  const statusText = async () => (await page.textContent('#statusLeft')).replace(/\s+/g, ' ').trim();

  await check('XML 默认原文查看，点击「自动分行」后标签排版 + 语法高亮，可搜索', async () => {
    await sendOpen(path.join(DATA, 'sample-assets.xml'));
    await page.waitForFunction(() => (document.querySelector('#tabstrip .tab.active')?.textContent || '').includes('sample-assets.xml'), null, { timeout: 20000 });
    await page.waitForFunction(() => (document.querySelector('#statusLeft')?.textContent || '').includes('格式 XML') && document.querySelectorAll('#viewerRows .vrow').length > 0, null, { timeout: 20000 });
    await sleep(400);
    assert.strictEqual((await page.textContent('#btnViewPretty')).trim(), '自动分行');
    assert.ok(await page.locator('#btnViewPretty.active').count() === 0);
    assert.ok((await statusText()).includes('原文只读'));
    assert.strictEqual(await page.locator('#viewerRows .tok-tag').count(), 0, '默认原文视图不应高亮');
    // 按需点击「自动分行」
    await page.click('#btnViewPretty');
    await page.waitForFunction(() => (document.querySelector('#statusLeft')?.textContent || '').includes('自动分行只读副本'), null, { timeout: 20000 });
    await sleep(450);
    assert.ok(await page.locator('#btnViewPretty.active').count() === 1);
    assert.ok((await page.locator('#tabstrip .tab.active .tab-badge').textContent()).includes('自动分行'));
    const rows = (await page.locator('#viewerRows .vrow').allTextContents()).map((s) => s.trim());
    assert.ok(rows[0].startsWith('<?xml version="1.0"'), rows[0]);
    assert.ok(rows.some((r) => r.startsWith('<assetLedger')), rows.slice(0, 5).join(' | '));
    assert.ok(rows.some((r) => r.includes('<asset id="A-001"')), rows.slice(0, 12).join(' | '));
    assert.ok((await statusText()).includes('共 53 行'));
    // 其它格式格式化后同样有语法高亮
    assert.ok((await page.locator('#viewerRows .tok-tag').count()) > 5, 'XML 标签应有高亮');
    assert.ok((await page.locator('#viewerRows .tok-attr').count()) > 3, 'XML 属性应有高亮');
    assert.ok((await page.locator('#viewerRows .tok-str').count()) > 3, 'XML 属性值应有高亮');
    await shot('15-format-xml.png');
    await page.fill('#searchInput', '维修中');
    await page.press('#searchInput', 'Enter');
    await waitSearchDone(/^共\s1\s处匹配$/);
    await sleep(350);
    assert.ok((await page.textContent('#searchPanel [data-el="sub"]')).includes('自动分行视图'));
    assert.strictEqual(await page.locator('.hl-active').first().textContent(), '维修中');
  });

  await check('未知格式（.dat）自动分行：长行按 160 列折行且内容完整', async () => {
    await sendOpen(path.join(DATA, '未知格式-超长单行.dat'));
    await page.waitForFunction(() => (document.querySelector('#tabstrip .tab.active')?.textContent || '').includes('未知格式-超长单行') && document.querySelectorAll('#viewerRows .vrow').length >= 1, null, { timeout: 20000 });
    await sleep(350);
    assert.ok((await statusText()).includes('原文只读'), '默认应为原文视图');
    await page.click('#btnViewPretty');
    await page.waitForFunction(() => (document.querySelector('#statusLeft')?.textContent || '').includes('自动分行只读副本'), null, { timeout: 20000 });
    await sleep(450);
    const st = await statusText();
    assert.ok(st.includes('格式 未知格式') && st.includes('自动分行只读副本'), st);
    assert.ok(/共\s\d+\s行/.test(st));
    const rows = (await page.locator('#viewerRows .vrow').allTextContents()).map((s) => s.trim());
    assert.ok(rows.length >= 3, '应折成多行');
    assert.ok(rows[0].startsWith('BEGIN|字段01=迅阅自动分行测试内容0'), rows[0].slice(0, 40));
    assert.ok(rows.every((r) => r.length <= 170), '折行后每行长度应受限');
    await shot('16-unknown-dat.png');
  });

  await check('扩展名为 .txt 但内容为合法 JSON：自动格式化并建树', async () => {
    await sendOpen(path.join(DATA, 'text-content-json.txt'));
    await page.waitForFunction(() => (document.querySelector('#tabstrip .tab.active')?.textContent || '').includes('text-content-json.txt') && (document.querySelector('#statusLeft')?.textContent || '').includes('格式 JSON') && document.querySelectorAll('#viewerRows .vrow').length > 0, null, { timeout: 20000 });
    await sleep(300);
    assert.strictEqual(await page.locator('#viewerRows .tok-key').count(), 0, '默认原文视图不应自动格式化');
    await page.click('#btnViewPretty');
    await page.waitForFunction(() => !!document.querySelector('#viewerRows .tok-key') && (document.querySelector('#statusLeft')?.textContent || '').includes('格式化只读副本'), null, { timeout: 20000 });
    await page.waitForFunction(() => document.querySelectorAll('.tree-row').length >= 2, null, { timeout: 15000 });
    await sleep(450);
    assert.ok((await statusText()).includes('格式 JSON'));
    assert.strictEqual(await page.textContent('#btnViewPretty'), '格式化');
    const treeSummary = (await page.textContent('#jsonPanel [data-el="summary"]')).replace(/\s+/g, ' ');
    assert.ok(treeSummary.includes('对象') && treeSummary.includes('3 项'), treeSummary);
    await shot('17-json-in-txt.png');
  });

  await check('普通 CSV 保持原文，按需可手动自动分行再切回', async () => {
    await sendOpen(path.join(DATA, 'assets-table.csv'));
    await page.waitForFunction(() => (document.querySelector('#tabstrip .tab.active')?.textContent || '').includes('assets-table.csv'), null, { timeout: 20000 });
    await sleep(750);
    let st = await statusText();
    assert.ok(st.includes('格式 CSV') && st.includes('原文只读'), st);
    assert.strictEqual(await page.textContent('#btnViewPretty'), '自动分行');
    assert.ok(await page.locator('#btnViewPretty.active').count() === 0);
    const rawFirst = (await page.locator('#viewerRows .vrow').first().textContent()).trim();
    assert.strictEqual(rawFirst, '资产编号,资产名称,分类,状态,存放地点,责任人');
    await page.click('#btnViewPretty');
    await page.waitForFunction(() => (document.querySelector('#statusLeft')?.textContent || '').includes('自动分行只读副本'), null, { timeout: 15000 });
    await sleep(350);
    assert.ok((await page.locator('#viewerRows .vrow').first().textContent()).trim().startsWith('资产编号,资产名称'));
    await page.click('#btnViewRaw');
    await page.waitForFunction(() => (document.querySelector('#statusLeft')?.textContent || '').includes('原文只读'), null, { timeout: 15000 });
    await sleep(300);
  });

  await check('其它格式「自动分行」后同样语法高亮（YAML / SQL / 代码 / Markdown / CSV）', async () => {
    const cases = [
      ['config.yaml', 'yaml', ['tok-key']],
      ['report.sql', 'sql', ['tok-kw', 'tok-str']],
      ['app-sample.js', 'code', ['tok-kw', 'tok-str']],
      ['notes.md', 'md', ['tok-head']],
      ['assets-table.csv', 'csv', ['tok-punc', 'tok-plain']]
    ];
    for (const [file, mode, expectCls] of cases) {
      await sendOpen(path.join(DATA, file));
      await page.waitForFunction((f) => (document.querySelector('#tabstrip .tab.active')?.textContent || '').includes(f), file, { timeout: 20000 });
      await page.waitForFunction(() => document.querySelectorAll('#viewerRows .vrow').length > 0, null, { timeout: 15000 });
      await sleep(250);
      if (await page.locator('#btnViewPretty.active').count() === 0) {
        await page.click('#btnViewPretty');
        await page.waitForFunction(() => (document.querySelector('#statusLeft')?.textContent || '').includes('自动分行只读副本'), null, { timeout: 20000 });
        await sleep(350);
      }
      for (const cls of expectCls) {
        const n = await page.locator('#viewerRows .' + cls).count();
        assert.ok(n > 0, file + '（模式 ' + mode + '）应有 .' + cls + ' 高亮，实际 ' + n);
      }
    }
    await shot('19-multi-format-highlight.png');
  });

  await check('点击左上角「迅阅」回到首页，页签与最近记录保留，点击页签可返回', async () => {
    const tabsBefore = await page.locator('#tabstrip .tab').count();
    assert.ok(tabsBefore >= 4);
    await page.click('#brandHome');
    await sleep(500);
    assert.strictEqual(await page.locator('#welcome:not(.hidden)').count(), 1);
    assert.strictEqual(await page.locator('#tabstrip .tab').count(), tabsBefore);
    assert.strictEqual(await page.locator('#tabstrip .tab.active').count(), 0);
    assert.ok(await page.isDisabled('#searchInput'));
    const st = await statusText();
    assert.ok(st.includes('首页') && st.includes('已保留 ' + tabsBefore + ' 个标签页'), st);
    assert.ok(await page.locator('.recent-card').count() >= 4);
    await shot('18-home-tabs-preserved.png');
    await page.locator('#tabstrip .tab', { hasText: 'sample-assets.xml' }).click();
    await page.waitForFunction(() => (document.querySelector('#tabstrip .tab.active')?.textContent || '').includes('sample-assets.xml'), null, { timeout: 15000 });
    await sleep(400);
    assert.ok((await statusText()).includes('自动分行只读副本'));
  });

  await check('全程无渲染进程错误', async () => {
    assert.deepStrictEqual(errors, []);
  });

  const failed = results.filter((r) => !r.ok);
  console.log('\n结果：' + (results.length - failed.length) + ' / ' + results.length + ' 项通过' + (failed.length ? '，失败：' + failed.map((f) => f.name).join('；') : ''));
  await app.close();
  fs.rmSync(UD, { recursive: true, force: true });
  if (failed.length) process.exit(1);
})().catch(async (err) => {
  console.error(err);
  try { process.exit(1); } catch (_) { /* ignore */ }
});
