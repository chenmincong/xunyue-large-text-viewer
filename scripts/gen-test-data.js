'use strict';

/**
 * 生成测试数据（不属于发布产物）：
 *   大文件测试（默认 512MB 中文日志文本）、GBK/UTF-16 编码样例、JSON / JSONL / 错误 JSON 样例。
 * 用法：node scripts/gen-test-data.js [--big-mb 512]
 */

const fs = require('fs');
const path = require('path');
const iconv = require('iconv-lite');

const args = process.argv.slice(2);
function argOf(name, def) {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] ? args[i + 1] : def;
}
const BIG_MB = Number(argOf('--big-mb', '512'));

const DIR = path.join(__dirname, '..', 'test-data');
fs.mkdirSync(DIR, { recursive: true });

// ---------------------------------------------------------------------------
// 1. 大文件（中文日志风格，512MB）
// ---------------------------------------------------------------------------
async function genBig() {
  const file = path.join(DIR, `大文件测试-${BIG_MB}MB.txt`);
  if (fs.existsSync(file) && fs.statSync(file).size > BIG_MB * 1024 * 1024 * 0.98) {
    console.log('已存在：', file, (fs.statSync(file).size / 1024 / 1024).toFixed(1) + ' MB');
    return;
  }
  const targetBytes = BIG_MB * 1024 * 1024;
  const ws = fs.createWriteStream(file, { highWaterMark: 4 * 1024 * 1024 });
  const services = ['订单服务', '资产服务', '工单调度', '用户中心', '报表引擎', '消息网关'];
  const actions = ['接收请求', '校验参数', '查询数据库', '写入缓存', '完成处理', '触发回调', '释放资源'];
  const levels = ['INFO', 'INFO', 'INFO', 'WARN', 'DEBUG', 'ERROR'];
  const words = ['资产管理', '设备巡检', '性能优化', '数据同步', '中文检索', '大文本查看器'];
  let written = 0;
  let lineNo = 0;
  let batch = [];
  let batchBytes = 0;

  function makeLine(n) {
    const d = new Date(Date.UTC(2026, 11, 30, 8, 0, 0) + n * 137);
    const ts = d.toISOString().replace('T', ' ').replace('Z', '');
    const lv = levels[n % levels.length];
    const svc = services[n % services.length];
    const act = actions[(n * 3 + 1) % actions.length];
    const id = String(10000000 + ((n * 7919) % 89999999));
    let msg = `${ts} [${lv}] [${svc}] 第${n}条记录 请求编号=${id} ${act}，耗时 ${(n % 97) + 1}ms，关键词=${words[n % words.length]}`;
    if (lv === 'ERROR') msg += ` 错误码=E${500 + (n % 9)} 重试失败`;
    if (n % 500 === 0) msg += ' 性能优化专项';
    if (n % 5000 === 0) msg += ' 迅阅大文本查看器';
    if (n % 50000 === 0) msg += ' 性能测试目标词';
    return msg + '\n';
  }

  for (;;) {
    batch = [];
    batchBytes = 0;
    while (batchBytes < 2 * 1024 * 1024) {
      const line = makeLine(lineNo++);
      batch.push(line);
      batchBytes += Buffer.byteLength(line, 'utf8');
    }
    const chunk = batch.join('');
    if (written + batchBytes > targetBytes) {
      // 写入到刚好略超目标大小为止
      ws.write(chunk);
      written += batchBytes;
      break;
    }
    if (!ws.write(chunk)) await new Promise((r) => ws.once('drain', r));
    written += batchBytes;
    if (written % (64 * 1024 * 1024) < 4 * 1024 * 1024) {
      process.stdout.write(`\r生成大文件：${(written / 1024 / 1024).toFixed(0)} MB / ${BIG_MB} MB  行数 ${lineNo}`);
    }
  }
  await new Promise((r) => ws.end(r));
  console.log(`\n大文件已生成：${file}  ${(fs.statSync(file).size / 1024 / 1024).toFixed(1)} MB  ${lineNo} 行`);
}

// ---------------------------------------------------------------------------
// 2. 编码样例
// ---------------------------------------------------------------------------
function genEncodings() {
  const lines = [
    '迅阅 · 大文本查看器 — 中文编码测试',
    '简体中文：春风又绿江南岸，明月何时照我还。',
    '标点符号：，。！？；：“”‘’（）【】《》',
    '中英混合：Hello World，这是一段包含 English 与中文的文本。',
    'JSON 片段：{"名称":"迅阅","版本":"1.0.0","描述":"高性能大文本查看器"}',
    '生僻字测试：龘靐齉爩 鱻麤龗灪',
    '第二段：性能的关键在于只读取可见区域，而不是把整个文件载入内存。',
    '第三段：搜索支持中文、英文大小写、整词匹配与正则表达式。',
    '结束行：如果你能正常看到以上全部中文，说明编码识别正确。'
  ];
  const text = lines.join('\r\n') + '\r\n';
  fs.writeFileSync(path.join(DIR, '编码样例-GBK.txt'), iconv.encode(text, 'gbk'));
  fs.writeFileSync(path.join(DIR, '编码样例-UTF16LE.txt'), Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, 'utf16le')]));
  fs.writeFileSync(path.join(DIR, '编码样例-Big5.txt'), iconv.encode('繁體中文編碼測試\r\n迅閱大文字檢視器，支援中文搜尋與 JSON 檢視。\r\n第二行：春風又綠江南岸，明月何時照我還。\r\n', 'big5'));
  console.log('编码样例已生成（GBK / UTF-16LE / Big5）');
}

// ---------------------------------------------------------------------------
// 3. JSON 样例（压缩为单行，约 10MB+）
// ---------------------------------------------------------------------------
function genJson() {
  const assets = [];
  const categories = ['生产设备', '检测仪器', '运输车辆', '办公设备', '网络设备', '备品备件'];
  const locations = ['北京总部', '上海张江', '深圳南山', '成都高新区', '武汉光谷', '西安雁塔', '杭州滨江', '广州天河'];
  const statuses = ['运行中', '闲置', '维修中', '已报废', '待验收'];
  let seed = 20261230;
  const rnd = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 4294967296;
  };
  for (let i = 0; i < 60000; i++) {
    const cat = categories[Math.floor(rnd() * categories.length)];
    const loc = locations[Math.floor(rnd() * locations.length)];
    const item = {
      id: 'AST-' + String(100000 + i),
      name: `${cat}·${['高精度', '工业级', '便携式', '全自动', '智能'][i % 5]}${['一号', '二号', '三号', '四号'][i % 4]}设备`,
      分类: cat,
      存放地点: loc,
      状态: statuses[Math.floor(rnd() * statuses.length)],
      原值: Math.round((5000 + rnd() * 2000000) * 100) / 100,
      购入日期: `20${10 + (i % 16)}-${String(1 + (i % 12)).padStart(2, '0')}-${String(1 + (i % 27)).padStart(2, '0')}`,
      责任人: ['张伟', '王芳', '李娜', '刘洋', '陈静', '杨磊', '赵敏', '黄强'][i % 8],
      序列号: `SN-${(i * 7919).toString(36).toUpperCase()}-${i}`,
      备注: i % 7 === 0 ? '包含特殊字符："引号"、\\反斜杠\\、换行\n以及制表符\t。' : null,
      tags: i % 3 === 0 ? ['重点资产', '巡检周期:30天', '迅阅示例'] : [],
      metrics: {
        运行小时: Math.round(rnd() * 50000),
        故障次数: i % 13,
        综合效率: Math.round(rnd() * 10000) / 100,
        最近巡检: null
      },
      history: i % 4 === 0 ? [{ 日期: '2026-01-15', 动作: '入库验收', 操作人: '李娜' }, { 日期: '2026-06-08', 动作: '例行保养', 操作人: '王芳' }] : []
    };
    if (i === 0) item.bigNumber = 'BIG_INT_PLACEHOLDER';
    assets.push(item);
  }
  // 放入一个超大整数（手工拼接以保留原始字面量），验证格式化不会丢失精度
  const raw = JSON.stringify({
    meta: {
      title: '迅阅示例资产台账',
      version: '1.0.0',
      生成时间: '2026-12-30 20:30:00',
      说明: '用于测试 JSON 格式化、语法高亮、树形浏览与全文检索，包含中文键值、转义字符与深层嵌套。',
      bigNumber: '__BIG__',
      emptyObject: {},
      emptyArray: [],
      nested: { a: { b: { c: { d: { e: '深层嵌套值：迅阅性能测试目标词', deepArray: [[1, 2], [3, 4], { 终点: true }] } } } } }
    },
    summary: { 总数: assets.length, 分类统计: Object.fromEntries(categories.map((c) => [c, assets.filter((a) => a.分类 === c).length])), 迅阅标记: true },
    assets
  }).replace('"__BIG__"', '123456789012345678901234567890');
  const out = path.join(DIR, 'assets-demo.json');
  fs.writeFileSync(out, raw);
  console.log(`JSON 样例已生成：${out}  ${(Buffer.byteLength(raw) / 1024 / 1024).toFixed(1)} MB（单行压缩）`);

  // 格式化版本（作为可读样例）
  fs.writeFileSync(path.join(DIR, 'assets-demo.pretty.json'), JSON.stringify(JSON.parse(raw.replace('123456789012345678901234567890', '"__BIG__"')), null, 2).replace('"__BIG__"', '123456789012345678901234567890'));

  // JSONL
  const jsonl = [];
  for (let i = 0; i < 500; i++) {
    jsonl.push(JSON.stringify({ 序号: i + 1, 名称: `巡检记录-${i + 1}`, 结果: i % 5 === 0 ? '异常' : '正常', 备注: i % 50 === 0 ? '迅阅 JSONL 测试目标词' : null, 时间: `2026-12-${String((i % 28) + 1).padStart(2, '0')} 09:${String(i % 60).padStart(2, '0')}:00` }));
  }
  fs.writeFileSync(path.join(DIR, 'inspections.jsonl'), jsonl.join('\n') + '\n');

  // 非法 JSON
  fs.writeFileSync(path.join(DIR, 'broken.json'), '{\n  "名称": "损坏的 JSON 示例",\n  "列表": [1, 2, 3,],\n  "结束": true\n}\n');

  // 单个超长 JSON 行（约 1.2MB 的单行数组）
  const longArr = [];
  for (let i = 0; i < 12000; i++) longArr.push({ 行号: i, 文本: '超长单行JSON片段-用于测试原文视图中的长行截断与命中定位-' + '甲乙丙丁'.repeat(3) });
  fs.writeFileSync(path.join(DIR, 'long-line.json'), JSON.stringify(longArr));
  console.log('JSONL / 非法 JSON / 超长单行 JSON 样例已生成');
}

// ---------------------------------------------------------------------------
// 4. 多格式与自动分行样例
// ---------------------------------------------------------------------------
function genFormatSamples() {
  const xml = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<assetLedger version="1.0" generated="2026-12-30">',
    '  <summary total="3" location="北京总部"><note><![CDATA[设备台账 <2026> 年度盘点]]></note></summary>',
    '  <assets>',
    '    <asset id="A-001" category="生产设备"><name>高精度数控机床</name><status>运行中</status><owner>张伟</owner><remark>包含 &lt;特殊字符&gt; 与中文</remark></asset>',
    '    <asset id="A-002" category="检测仪器"><name>便携式光谱仪</name><status>闲置</status><owner>王芳</owner><remark><![CDATA[2026 年度校验合格]]></remark></asset>',
    '    <asset id="A-003" category="运输车辆"><name>电动叉车</name><status>维修中</status><owner>李娜</owner><remark>更换电池组</remark></asset>',
    '  </assets>',
    '</assetLedger>'
  ].join('');
  fs.writeFileSync(path.join(DIR, 'sample-assets.xml'), xml);

  const html = '<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>迅阅示例页面</title><style>body{font-family:sans-serif;background:#0b0f14;color:#e7eef5}.card{padding:16px;border-radius:12px}</style></head><body><div class="card"><h1>设备台账</h1><p>这是一段用于测试 HTML 自动排版的中文内容。</p><img src="asset.png" alt="设备图片"><ul><li>高精度数控机床</li><li>便携式光谱仪</li><li>电动叉车</li></ul></div><script>const list=[1,2,3];if(list.length<5){console.log("ok");}</script></body></html>';
  fs.writeFileSync(path.join(DIR, 'sample-page.html'), html);

  // 未知格式：单行超长内容
  const parts = [];
  for (let i = 0; i < 80; i++) parts.push('字段' + String(i + 1).padStart(2, '0') + '=迅阅自动分行测试内容' + String(i * 7));
  fs.writeFileSync(path.join(DIR, '未知格式-超长单行.dat'), 'BEGIN|' + parts.join(';') + '|END');

  // CSV：单行超宽（自动分行）与常规多行（不自动分行）
  const cols = [];
  for (let i = 0; i < 110; i++) cols.push('列标题' + String(i + 1).padStart(3, '0'));
  const row = [];
  for (let i = 0; i < 110; i++) row.push('值' + String(i * 13).padStart(4, '0'));
  fs.writeFileSync(path.join(DIR, 'single-line-wide.csv'), cols.join(',') + ',' + row.join(','));
  const rows = ['资产编号,资产名称,分类,状态,存放地点,责任人'];
  for (let i = 0; i < 30; i++) rows.push('AST-' + String(1000 + i) + ',设备' + (i + 1) + ',' + ['生产设备', '检测仪器', '运输车辆'][i % 3] + ',' + ['运行中', '闲置', '维修中'][i % 3] + ',北京总部,' + ['张伟', '王芳', '李娜'][i % 3]);
  fs.writeFileSync(path.join(DIR, 'assets-table.csv'), rows.join('\n') + '\n');

  fs.writeFileSync(path.join(DIR, 'config.yaml'), 'app:\n  name: 迅阅\n  version: 1.1.0\n  features:\n    - 大文本查看\n    - JSON 自动格式化\n    - 自动分行\n');
  fs.writeFileSync(path.join(DIR, 'settings.ini'), '[viewer]\nfont_size=13\nencoding=auto\nwrap_unknown=true\n\n[search]\ncase_sensitive=false\nmax_hits=20000\n');
  fs.writeFileSync(path.join(DIR, 'notes.md'), '# 迅阅使用笔记\n\n- 点击左上角“迅阅”可以回到首页，已打开的页签会保留。\n- 关闭软件后再次打开，会自动恢复上次没有关闭的文件。\n- 未知格式的文件会自动分行显示。\n');
  fs.writeFileSync(path.join(DIR, 'report.sql'), 'SELECT category, COUNT(*) AS total\nFROM assets\nWHERE status = \'运行中\'\nGROUP BY category\nORDER BY total DESC;\n');
  fs.writeFileSync(path.join(DIR, 'app-sample.js'), '// 迅阅示例脚本\nfunction greet(name) {\n  const message = `你好，${name}！`;\n  return message;\n}\nconsole.log(greet("迅阅"));\n');
  fs.writeFileSync(path.join(DIR, 'text-content-json.txt'), '{"说明":"扩展名是 txt，但内容是合法 JSON，应自动格式化","列表":[1,2,3],"嵌套":{"中文键":"值"}}');
  fs.writeFileSync(path.join(DIR, 'mini-log.txt'), '2026-12-30 21:00:00.000 [INFO] [订单服务] 第1条记录 启动成功\n2026-12-30 21:00:01.000 [WARN] [订单服务] 第2条记录 响应较慢 耗时 320ms\n2026-12-30 21:00:02.000 [ERROR] [消息网关] 第3条记录 连接超时\n');
  console.log('多格式样例已生成（XML / HTML / 未知格式 / CSV / YAML / INI / MD / SQL / JS / JSON-in-TXT / 日志）');
}

(async () => {
  genEncodings();
  genJson();
  genFormatSamples();
  if (!args.includes('--no-big')) await genBig();
})();
