'use strict';

/* 编辑 / 草稿 / 手动保存 / 批量替换 / 新建空白文档 专项测试 */

const { _electron: electron } = require('playwright-core');
const iconv = require('iconv-lite');
const assert = require('assert');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');

const ROOT = path.join(__dirname, '..');
const DATA = path.join(ROOT, 'test-data');
const UD = path.join(ROOT, 'tests', '.userdata-editing');
const FILES = path.join(ROOT, 'tests', '.edit-files-test');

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
  await page.waitForFunction(() => document.documentElement.dataset.bootReady === '1', null, { timeout: 30000 });
  await page.waitForTimeout(350);
  return { app, page, errors };
}

const sendOpen = (app, p) => app.evaluate(({ BrowserWindow }, fp) => BrowserWindow.getAllWindows()[0].webContents.send('app:openFile', { path: fp }), p);
const sleep = (page, ms) => page.waitForTimeout(ms);
const statusText = async (page) => (await page.textContent('#statusLeft')).replace(/\s+/g, ' ').trim();
const draftIndex = () => JSON.parse(fs.readFileSync(path.join(UD, 'drafts', 'index.json'), 'utf8'));
const draftPathFor = (p) => path.join(UD, 'drafts', 'p-' + crypto.createHash('sha1').update(p.toLowerCase()).digest('hex').slice(0, 20) + '.txt');

(async () => {
  fs.rmSync(UD, { recursive: true, force: true });
  fs.rmSync(FILES, { recursive: true, force: true });
  fs.mkdirSync(FILES, { recursive: true });
  const f1 = path.join(FILES, 'edit-utf8.txt');
  const ORIGINAL = '第一行：原始内容\n第二行：Hello World\n第三行：END\n';
  fs.writeFileSync(f1, ORIGINAL, 'utf8');
  const f2 = path.join(FILES, 'second.txt');
  fs.writeFileSync(f2, '第二个文件原始内容\nline2\n', 'utf8');
  const gbk = path.join(FILES, 'gbk-crlf.txt');
  fs.writeFileSync(gbk, iconv.encode('第一行：GBK 中文\r\n第二行：保留编码\r\n', 'gb18030'));
  const utf16 = path.join(FILES, 'u16le.txt');
  fs.writeFileSync(utf16, Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('第一行：UTF16\r\n第二行：测试\r\n', 'utf16le')]));

  let { app, page, errors } = await launch();

  // =====================================================================
  console.log('== 编辑普通文件、自动暂存草稿与批量替换 ==');
  await check('打开文件默认原文视图，编辑按钮可用；点击「编辑」进入编辑器', async () => {
    await sendOpen(app, f1);
    await page.waitForFunction(() => (document.querySelector('#tabstrip .tab.active')?.textContent || '').includes('edit-utf8.txt'), null, { timeout: 15000 });
    await page.waitForFunction(() => document.querySelectorAll('#viewerRows .vrow').length >= 3, null, { timeout: 15000 });
    await sleep(page, 350);
    assert.ok((await statusText(page)).includes('原文只读'));
    assert.ok(await page.isEnabled('#btnEdit'));
    assert.ok(await page.locator('#btnSave.hidden').count() === 1, '非编辑状态不显示保存按钮');
    await page.click('#btnEdit');
    await page.waitForFunction(() => !document.querySelector('#editor').classList.contains('hidden'), null, { timeout: 15000 });
    await sleep(page, 250);
    assert.strictEqual(await page.inputValue('#editorArea'), ORIGINAL);
    assert.strictEqual((await page.textContent('#editState')).trim(), '未修改');
    assert.ok((await page.getAttribute('#editBar', 'class')).includes('edit-bar'));
    assert.ok(await page.locator('#btnSave:not(.hidden)').count() === 1);
    assert.ok(await page.locator('#editorGutter .egnum').count() >= 3, '应显示行号');
    assert.strictEqual((await page.textContent('#editPos')).trim(), '第 1 行，第 1 列');
  });

  let modifiedText = '';
  await check('修改内容后自动暂存草稿（不写原文件），草稿元数据保留编码与换行', async () => {
    const orig = await page.inputValue('#editorArea');
    modifiedText = orig.replace('Hello World', 'Hello 迅阅 编辑测试');
    await page.fill('#editorArea', modifiedText);
    await sleep(page, 650);
    assert.strictEqual((await page.textContent('#editState')).trim(), '已修改 · 自动暂存草稿');
    assert.strictEqual(fs.readFileSync(f1, 'utf8'), ORIGINAL, '未点击保存时原文件不应被修改');
    const dp = draftPathFor(f1);
    assert.ok(fs.existsSync(dp), '应写入草稿文件');
    assert.strictEqual(fs.readFileSync(dp, 'utf8'), modifiedText);
    const meta = draftIndex().byPath[crypto.createHash('sha1').update(f1.toLowerCase()).digest('hex').slice(0, 20)];
    assert.ok(meta && meta.encoding === 'utf-8' && meta.newline === 'LF' && meta.name === 'edit-utf8.txt', JSON.stringify(meta));
    // 行号 / 行列位置更新
    assert.ok((await page.locator('#editorGutter .egnum').count()) >= 3);
  });

  await check('编辑器内查找（Enter 定位选择）与全部替换（普通 / 正则捕获组）', async () => {
    await page.fill('#searchInput', 'END');
    await page.press('#searchInput', 'Enter');
    await sleep(page, 200);
    const sel = await page.evaluate(() => {
      const ta = document.getElementById('editorArea');
      return { text: ta.value.slice(ta.selectionStart, ta.selectionEnd), focused: document.activeElement.id };
    });
    assert.strictEqual(sel.text, 'END');
    assert.strictEqual(sel.focused, 'editorArea');
    // 普通全部替换（替换文本含 $ 应按字面量处理）
    await page.fill('#replaceInput', 'FINISHED$1');
    await page.click('#btnReplaceAll');
    await sleep(page, 350);
    let val = await page.inputValue('#editorArea');
    assert.ok(val.includes('第三行：FINISHED$1'), '普通替换应把 $ 当字面量：' + val);
    assert.ok((await page.locator('.toast-text').allTextContents()).some((t) => t.includes('已替换 1 处')));
    // 正则捕获组替换
    await page.click('#optRegex');
    await page.fill('#searchInput', '第(\\S)行');
    await page.fill('#replaceInput', '【$1】');
    await page.click('#btnReplaceAll');
    await sleep(page, 350);
    val = await page.inputValue('#editorArea');
    assert.ok(val.includes('【一】：原始内容') && val.includes('【二】：Hello 迅阅 编辑测试') && val.includes('【三】：FINISHED$1'), val);
    assert.ok((await page.locator('.toast-text').allTextContents()).some((t) => t.includes('已替换 3 处')));
    await page.click('#optRegex'); // 关闭正则，避免影响后续
    await sleep(page, 650);
    const dp = draftPathFor(f1);
    assert.strictEqual(fs.readFileSync(dp, 'utf8'), val, '替换后草稿应自动更新');
    modifiedText = val;
  });

  await check('编辑内容不点击保存直接关闭软件：原文件不变，草稿保留', async () => {
    await app.close();
    await new Promise((r) => setTimeout(r, 800));
    assert.strictEqual(fs.readFileSync(f1, 'utf8'), ORIGINAL, '直接关闭不应修改原文件');
    assert.strictEqual(fs.readFileSync(draftPathFor(f1), 'utf8'), modifiedText);
  });

  // =====================================================================
  console.log('== 重新打开：恢复未保存的编辑内容 ==');
  ({ app, page, errors } = await launch());
  await check('重新启动后打开同一文件，看到上次未保存的编辑内容并标记「草稿未保存」', async () => {
    await page.waitForFunction(() => document.querySelectorAll('#viewerRows .vrow').length >= 3 && (document.querySelector('#tabstrip .tab.active')?.textContent || '').includes('edit-utf8.txt'), null, { timeout: 20000 });
    await sleep(page, 450);
    const rows = (await page.locator('#viewerRows .vrow').allTextContents()).map((s) => s.trim());
    assert.ok(rows.some((r) => r.includes('【一】：原始内容')), rows.join(' | '));
    assert.ok(rows.some((r) => r.includes('FINISHED$1')), rows.join(' | '));
    const st = await statusText(page);
    assert.ok(st.includes('草稿未保存') && st.includes('编码 UTF-8'), st);
    const badge = (await page.locator('#tabstrip .tab.active .tab-badge').allTextContents()).join('');
    assert.ok(badge.includes('草稿'), badge);
    assert.strictEqual(await page.locator('#editor.hidden').count(), 1);
  });

  await check('再次编辑并用「保存」手动写入原文件：草稿清除，恢复为原文只读', async () => {
    await page.click('#btnEdit');
    await page.waitForFunction(() => !document.querySelector('#editor').classList.contains('hidden'), null, { timeout: 15000 });
    await sleep(page, 250);
    assert.strictEqual((await page.textContent('#editState')).trim(), '草稿未保存（尚未写入原文件）');
    assert.ok(!(await page.getAttribute('#btnEditDiscard', 'class')).includes('hidden'), '有草稿时应显示放弃草稿');
    const cur = await page.inputValue('#editorArea');
    assert.strictEqual(cur, modifiedText);
    const nextText = cur + '第四行：保存后内容\n';
    await page.fill('#editorArea', nextText);
    await page.click('#btnSave');
    await page.waitForFunction(() => document.querySelector('#editor').classList.contains('hidden'), null, { timeout: 15000 });
    await sleep(page, 600);
    assert.strictEqual(fs.readFileSync(f1, 'utf8'), nextText, '保存后原文件应为最新内容');
    assert.ok(!fs.existsSync(draftPathFor(f1)), '保存后草稿文件应被清除');
    assert.deepStrictEqual(draftIndex().byPath, {});
    const st = await statusText(page);
    assert.ok(st.includes('原文只读') && !st.includes('草稿未保存'), st);
    assert.strictEqual(await page.locator('#tabstrip .tab.active .tab-badge').count(), 0);
    assert.ok((await page.locator('.toast-text').allTextContents()).some((t) => t.includes('已保存到原文件')));
    assert.ok((await page.locator('#viewerRows .vrow').allTextContents()).some((r) => r.includes('第四行：保存后内容')));
  });

  await check('输入后立刻关闭窗口：退出时同步落盘草稿，下次打开仍在', async () => {
    await page.click('#btnEdit');
    await page.waitForFunction(() => !document.querySelector('#editor').classList.contains('hidden'), null, { timeout: 15000 });
    await sleep(page, 200);
    const cur = await page.inputValue('#editorArea');
    await page.fill('#editorArea', cur + 'IMMEDIATE_SYNC_LINE\n');
    // 不等防抖定时器，立即点关闭窗口
    await page.click('#winClose').catch(() => {});
    await new Promise((r) => setTimeout(r, 1600));
    await app.close().catch(() => {});
    const dp = draftPathFor(f1);
    assert.ok(fs.existsSync(dp), '退出时应同步写入草稿');
    assert.ok(fs.readFileSync(dp, 'utf8').includes('IMMEDIATE_SYNC_LINE'));
    assert.ok(!fs.readFileSync(f1, 'utf8').includes('IMMEDIATE_SYNC_LINE'), '草稿不应写入原文件');
    ({ app, page, errors } = await launch());
    await page.waitForFunction(() => document.querySelectorAll('#viewerRows .vrow').length >= 4, null, { timeout: 20000 });
    await sleep(page, 450);
    assert.ok((await page.locator('#viewerRows .vrow').allTextContents()).some((r) => r.includes('IMMEDIATE_SYNC_LINE')));
    assert.ok((await statusText(page)).includes('草稿未保存'));
  });

  await check('放弃草稿：恢复为磁盘原文并删除草稿', async () => {
    await page.click('#btnEdit');
    await page.waitForFunction(() => !document.querySelector('#editor').classList.contains('hidden'), null, { timeout: 15000 });
    await sleep(page, 250);
    assert.ok(!(await page.getAttribute('#btnEditDiscard', 'class')).includes('hidden'));
    await page.evaluate(() => { window.confirm = () => true; });
    await page.click('#btnEditDiscard');
    await page.waitForFunction(() => document.querySelector('#editor').classList.contains('hidden'), null, { timeout: 15000 });
    await sleep(page, 650);
    const rows = (await page.locator('#viewerRows .vrow').allTextContents()).join('\n');
    assert.ok(rows.includes('第四行：保存后内容') && !rows.includes('IMMEDIATE_SYNC_LINE'), rows);
    assert.ok(!fs.existsSync(draftPathFor(f1)));
    assert.deepStrictEqual(draftIndex().byPath, {});
    assert.ok((await statusText(page)).includes('原文只读'));
  });

  // =====================================================================
  console.log('== 编码 / 换行保留与页签切换 ==');
  await check('GBK + CRLF 文件编辑保存后仍为 GB18030 + CRLF；UTF-16 LE 保留 BOM', async () => {
    await sendOpen(app, gbk);
    await page.waitForFunction(() => (document.querySelector('#tabstrip .tab.active')?.textContent || '').includes('gbk-crlf.txt') && document.querySelectorAll('#viewerRows .vrow').length >= 2, null, { timeout: 15000 });
    await sleep(page, 350);
    let st = await statusText(page);
    assert.ok(st.includes('编码 GB18030 / GBK') && st.includes('换行 CRLF'), st);
    await page.click('#btnEdit');
    await page.waitForFunction(() => !document.querySelector('#editor').classList.contains('hidden'), null, { timeout: 15000 });
    await sleep(page, 250);
    const cur = await page.inputValue('#editorArea');
    assert.strictEqual(cur, '第一行：GBK 中文\n第二行：保留编码\n', '编辑器内统一为 LF 换行');
    await page.fill('#editorArea', cur + '第三行：新增内容\n');
    await sleep(page, 600);
    // 使用 Ctrl+S 快捷键保存
    await page.keyboard.press('Control+s');
    await page.waitForFunction(() => document.querySelector('#editor').classList.contains('hidden'), null, { timeout: 15000 });
    await sleep(page, 650);
    const saved = fs.readFileSync(gbk);
    const decoded = iconv.decode(saved, 'gb18030');
    assert.ok(decoded.includes('第三行：新增内容') && decoded.includes('第一行：GBK 中文'), decoded);
    assert.ok(saved.includes(Buffer.from('\r\n')) && !/[^\r]\n/.test(decoded), '应保留 CRLF 换行');
    st = await statusText(page);
    assert.ok(st.includes('编码 GB18030 / GBK') && st.includes('换行 CRLF'), st);

    await sendOpen(app, utf16);
    await page.waitForFunction(() => (document.querySelector('#tabstrip .tab.active')?.textContent || '').includes('u16le.txt') && document.querySelectorAll('#viewerRows .vrow').length >= 2, null, { timeout: 15000 });
    await sleep(page, 350);
    await page.click('#btnEdit');
    await page.waitForFunction(() => !document.querySelector('#editor').classList.contains('hidden'), null, { timeout: 15000 });
    await sleep(page, 250);
    const ucur = await page.inputValue('#editorArea');
    await page.fill('#editorArea', ucur + '第三行：UTF16新增\n');
    await sleep(page, 500);
    await page.keyboard.press('Control+s');
    await page.waitForFunction(() => document.querySelector('#editor').classList.contains('hidden'), null, { timeout: 15000 });
    await sleep(page, 650);
    const u16 = fs.readFileSync(utf16);
    assert.strictEqual(u16.subarray(0, 2).toString('hex'), 'fffe', '应保留 UTF-16 LE BOM');
    assert.ok(u16.subarray(2).toString('utf16le').includes('第三行：UTF16新增'));
  });

  await check('编辑中切换页签：草稿自动保留，切回后显示草稿内容', async () => {
    await sendOpen(app, f2);
    await page.waitForFunction(() => (document.querySelector('#tabstrip .tab.active')?.textContent || '').includes('second.txt') && document.querySelectorAll('#viewerRows .vrow').length >= 2, null, { timeout: 15000 });
    await sleep(page, 300);
    await page.click('#btnEdit');
    await page.waitForFunction(() => !document.querySelector('#editor').classList.contains('hidden'), null, { timeout: 15000 });
    await sleep(page, 200);
    await page.fill('#editorArea', '第二个文件被编辑但未保存 SWITCH_TEST\n');
    await sleep(page, 120);
    await page.locator('#tabstrip .tab', { hasText: 'u16le.txt' }).click();
    await page.waitForFunction(() => (document.querySelector('#tabstrip .tab.active')?.textContent || '').includes('u16le.txt'), null, { timeout: 15000 });
    await sleep(page, 600);
    assert.ok((await page.getAttribute('#editor', 'class')).includes('hidden'), '切换页签后应退出编辑');
    const tabTexts = (await page.locator('#tabstrip .tab').allTextContents()).map((s) => s.replace(/\s+/g, ' ').trim());
    assert.ok(tabTexts.some((t) => t.includes('second.txt') && t.includes('草稿')), tabTexts.join(' | '));
    assert.ok(!fs.readFileSync(f2, 'utf8').includes('SWITCH_TEST'), '切换页签不应写入原文件');
    await page.locator('#tabstrip .tab', { hasText: 'second.txt' }).click();
    await page.waitForFunction(() => (document.querySelector('#tabstrip .tab.active')?.textContent || '').includes('second.txt'), null, { timeout: 15000 });
    await sleep(page, 500);
    assert.ok((await page.locator('#viewerRows .vrow').first().textContent()).includes('SWITCH_TEST'));
    assert.ok((await statusText(page)).includes('草稿未保存'));
  });

  // =====================================================================
  console.log('== 新建空白文档、自动保存与命名 ==');
  await check('新建空白文档自动进入编辑并立即暂存为未命名草稿；重启后仍能看到内容', async () => {
    await page.click('#btnNewTop');
    await page.waitForFunction(() => !document.querySelector('#editor').classList.contains('hidden') && (document.querySelector('#tabstrip .tab.active')?.textContent || '').includes('未命名 1'), null, { timeout: 15000 });
    await sleep(page, 300);
    assert.strictEqual((await page.textContent('#editState')).trim(), '未命名文档 · 自动暂存');
    await page.fill('#editorArea', '未命名草稿内容\n第二行 XYZ\n');
    await sleep(page, 650);
    assert.strictEqual((await page.textContent('#editState')).trim(), '已修改 · 自动暂存草稿');
    const idx = draftIndex();
    const names = Object.values(idx.untitled).map((x) => x.name);
    assert.ok(names.includes('未命名 1'), JSON.stringify(idx.untitled));
    const uid = Object.keys(idx.untitled).find((k) => idx.untitled[k].name === '未命名 1');
    const backing = path.join(UD, 'drafts', uid + '.txt');
    assert.strictEqual(fs.readFileSync(backing, 'utf8'), '未命名草稿内容\n第二行 XYZ\n');
    // 立即关闭窗口（同步落盘）并重启
    await page.fill('#editorArea', '未命名草稿内容\n第二行 XYZ\n第三行 退出前追加\n');
    await page.click('#winClose').catch(() => {});
    await new Promise((r) => setTimeout(r, 1600));
    await app.close().catch(() => {});
    ({ app, page, errors } = await launch());
    await page.waitForFunction(() => (document.querySelector('#tabstrip .tab.active')?.textContent || '').includes('未命名 1') && document.querySelectorAll('#viewerRows .vrow').length >= 2, null, { timeout: 20000 });
    await sleep(page, 450);
    const rows = (await page.locator('#viewerRows .vrow').allTextContents()).map((s) => s.trim());
    assert.ok(rows.some((r) => r.includes('未命名草稿内容')) && rows.some((r) => r.includes('第三行 退出前追加')), rows.join(' | '));
    const st = await statusText(page);
    assert.ok(st.includes('未命名草稿（自动暂存）'), st);
    assert.ok((await page.locator('#tabstrip .tab.active .tab-badge').allTextContents()).join('').includes('未保存'));
  });

  await check('未命名文档点击「保存」弹出命名（另存为）：落盘、页签改名、草稿清理', async () => {
    await page.click('#btnEdit');
    await page.waitForFunction(() => !document.querySelector('#editor').classList.contains('hidden'), null, { timeout: 15000 });
    await sleep(page, 250);
    assert.strictEqual(await page.inputValue('#editorArea'), '未命名草稿内容\n第二行 XYZ\n第三行 退出前追加\n');
    const target = path.join(FILES, '我的新文件.txt');
    await app.evaluate(({ dialog }, fp) => {
      dialog.showSaveDialog = async () => ({ canceled: false, filePath: fp });
    }, target);
    await page.click('#btnSave');
    await page.waitForFunction(() => document.querySelector('#editor').classList.contains('hidden'), null, { timeout: 15000 });
    await sleep(page, 750);
    assert.ok(fs.existsSync(target), '应写入用户命名的文件');
    assert.strictEqual(fs.readFileSync(target, 'utf8'), '未命名草稿内容\n第二行 XYZ\n第三行 退出前追加\n');
    assert.deepStrictEqual(draftIndex().untitled, {}, '保存后应移除未命名草稿登记');
    const tabs = (await page.locator('#tabstrip .tab').allTextContents()).map((s) => s.replace(/\s+/g, ' ').trim());
    assert.ok(tabs.some((t) => t.includes('我的新文件.txt')), tabs.join(' | '));
    assert.ok(!tabs.some((t) => t.includes('未命名 1')), tabs.join(' | '));
    assert.ok((await statusText(page)).includes('原文只读'));
    assert.ok((await page.locator('.toast-text').allTextContents()).some((t) => t.includes('已保存为')));
  });

  await check('超过 16 MB 的大文件：提示不可编辑，仍可查看与搜索', async () => {
    await sendOpen(app, path.join(DATA, '大文件测试-512MB.txt'));
    await page.waitForFunction(() => (document.querySelector('#tabstrip .tab.active')?.textContent || '').includes('512MB') && document.querySelectorAll('#viewerRows .vrow').length > 3, null, { timeout: 30000 });
    await sleep(page, 350);
    await page.click('#btnEdit');
    await sleep(page, 500);
    const toastText = (await page.locator('.toast-text').allTextContents()).join(' | ');
    assert.ok(toastText.includes('超过可直接编辑的上限'), toastText);
    assert.ok((await page.getAttribute('#editor', 'class')).includes('hidden'), '大文件不应进入编辑模式');
    assert.ok((await statusText(page)).includes('原文只读'));
  });

  await check('全程无渲染进程错误', async () => {
    assert.deepStrictEqual(errors, []);
  });

  const failed = results.filter((r) => !r.ok);
  console.log('\n结果：' + (results.length - failed.length) + ' / ' + results.length + ' 项通过' + (failed.length ? '，失败：' + failed.map((f) => f.name).join('；') : ''));
  await app.close().catch(() => {});
  fs.rmSync(UD, { recursive: true, force: true });
  fs.rmSync(FILES, { recursive: true, force: true });
  if (failed.length) process.exit(1);
})().catch((err) => {
  console.error(err);
  try { fs.rmSync(UD, { recursive: true, force: true }); fs.rmSync(FILES, { recursive: true, force: true }); } catch (_) { /* ignore */ }
  process.exit(1);
});
