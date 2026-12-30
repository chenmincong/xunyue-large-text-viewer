'use strict';

/**
 * 构建“缓存式单文件便携版” exe。
 *
 * 与 electron-builder 自带 portable 每次启动都解压到临时目录不同：
 *   - 首次运行：把内置的应用解压到 %LOCALAPPDATA%\XunYue\app-<版本>（约 2~3 秒，仅一次）
 *   - 之后运行：检测到缓存完整，直接启动缓存里的 迅阅.exe（约 0.4~0.6 秒）
 *   - 版本升级：自动解压新版本目录，并清理旧版本缓存
 * 命令行参数（含带空格的路径）会原样传给应用，例如：
 *   XunYue-LargeText-Viewer-1.2.0-portable.exe "D:\logs\app.log"
 *
 * 使用本机 electron-builder 缓存中的 NSIS 3 与插件编译，不依赖额外安装。
 */

const fs = require('fs');
const path = require('path');
const os = require('os');
const { execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
const version = pkg.version;
const productName = pkg.productName || '迅阅';
const exeName = productName + '.exe';
const unpacksDir = path.join(ROOT, 'dist', 'win-unpacked');
const appExe = path.join(unpacksDir, exeName);
const icon = path.join(ROOT, 'assets', 'icon.ico');
const outFile = path.join(ROOT, 'dist', `XunYue-LargeText-Viewer-${version}-portable.exe`);

function findCache() {
  const bases = [
    process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'electron-builder', 'Cache') : null,
    process.env.ELECTRON_BUILDER_CACHE || null,
    path.join(os.homedir(), '.cache', 'electron-builder')
  ].filter(Boolean);
  let makensis = null;
  let pluginDir = null;
  for (const base of bases) {
    if (!fs.existsSync(base)) continue;
    if (!makensis) {
      const nsisRoot = fs.readdirSync(base).find((n) => /^nsis-3\./.test(n));
      if (nsisRoot) {
        const dir = path.join(base, nsisRoot);
        const subs = fs.readdirSync(dir).map((n) => path.join(dir, n)).filter((p) => fs.statSync(p).isDirectory());
        for (const sub of subs) {
          const exe = path.join(sub, 'Bin', 'makensis.exe');
          if (fs.existsSync(exe)) { makensis = exe; break; }
        }
      }
    }
    if (!pluginDir) {
      const resRoot = fs.readdirSync(base).find((n) => /^nsis-resources-/.test(n));
      if (resRoot) {
        const dir = path.join(base, resRoot);
        const subs = fs.readdirSync(dir).map((n) => path.join(dir, n)).filter((p) => fs.statSync(p).isDirectory());
        for (const sub of subs) {
          const cand = path.join(sub, 'plugins', 'x86-unicode');
          if (fs.existsSync(path.join(cand, 'StdUtils.dll'))) { pluginDir = cand; break; }
        }
      }
    }
  }
  if (!makensis) throw new Error('未找到 makensis.exe（请先执行一次 electron-builder 打包以准备 NSIS 缓存）');
  if (!pluginDir) throw new Error('未找到 NSIS 插件目录（缺少 StdUtils.dll）');
  return { makensis, pluginDir };
}

function buildNsi(pluginDir) {
  const ver4 = version.replace(/[^0-9.]/g, '').split('.').concat(['0', '0', '0']).slice(0, 4).join('.');
  const tpl = fs.readFileSync(path.join(__dirname, 'portable.nsi.tpl'), 'utf8');
  const map = {
    __APP_NAME__: productName,
    __APP_EXE__: exeName,
    __OUT_FILE__: outFile,
    __ICON__: icon,
    __VER4__: ver4,
    __VERSION__: version,
    __PLUGIN_DIR__: pluginDir,
    __INCLUDE_DIR__: path.join(ROOT, 'node_modules', 'app-builder-lib', 'templates', 'nsis', 'include'),
    __UNPACKS_DIR__: unpacksDir
  };
  let out = tpl;
  for (const k of Object.keys(map)) out = out.split(k).join(map[k]);
  return out;
}

function main() {
  if (!fs.existsSync(appExe)) {
    throw new Error('缺少打包目录 ' + unpacksDir + '，请先执行 electron-builder --win dir');
  }
  if (!fs.existsSync(icon)) throw new Error('缺少图标 ' + icon);
  const { makensis, pluginDir } = findCache();
  const buildDir = path.join(ROOT, '.build', 'portable');
  fs.mkdirSync(buildDir, { recursive: true });
  const nsiPath = path.join(buildDir, 'portable.nsi');
  fs.writeFileSync(nsiPath, buildNsi(pluginDir), 'utf8');
  if (fs.existsSync(outFile)) fs.rmSync(outFile, { force: true });
  const t0 = Date.now();
  console.log('  • 编译缓存式便携版（NSIS zlib 压缩，约 30 秒）…');
  try {
    execFileSync(makensis, ['/V2', '/INPUTCHARSET', 'UTF8', nsiPath], { stdio: 'inherit', cwd: ROOT });
  } catch (err) {
    throw new Error('makensis 编译失败：' + (err.message || err));
  }
  if (!fs.existsSync(outFile)) throw new Error('编译结束但未生成 ' + outFile);
  const mb = (fs.statSync(outFile).size / 1024 / 1024).toFixed(1);
  console.log('  • 便携版已生成：' + path.relative(ROOT, outFile) + '（' + mb + ' MB，用时 ' + ((Date.now() - t0) / 1000).toFixed(0) + ' 秒）');
}

main();
