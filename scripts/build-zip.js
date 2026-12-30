'use strict';

/** 把 dist/win-unpacked 压缩为绿色版 ZIP（Windows 自带 Compress-Archive） */

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
const src = path.join(ROOT, 'dist', 'win-unpacked');
const out = path.join(ROOT, 'dist', `XunYue-LargeText-Viewer-${pkg.version}-win-x64.zip`);

if (!fs.existsSync(path.join(src, pkg.productName + '.exe'))) {
  console.error('缺少打包目录 ' + src + '，请先执行 npm run pack');
  process.exit(1);
}
if (fs.existsSync(out)) fs.rmSync(out, { force: true });

const script = [
  '$ProgressPreference = "SilentlyContinue";',
  '$ErrorActionPreference = "Stop";',
  `Compress-Archive -Path '${src}\\*' -DestinationPath '${out}' -CompressionLevel Optimal;`
].join(' ');

const t0 = Date.now();
execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { stdio: 'inherit' });
if (!fs.existsSync(out)) {
  console.error('压缩失败：未生成 ' + out);
  process.exit(1);
}
const mb = (fs.statSync(out).size / 1024 / 1024).toFixed(1);
console.log('  • 绿色版 ZIP 已生成：' + path.relative(ROOT, out) + '（' + mb + ' MB，用时 ' + ((Date.now() - t0) / 1000).toFixed(0) + ' 秒）');
