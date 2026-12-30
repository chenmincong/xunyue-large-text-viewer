'use strict';

/**
 * electron-builder afterPack 钩子：精简与当前应用无关的 Electron 运行时文件。
 * 保留：应用本体、zh-CN / en-US 语言包、渲染所需的基础资源。
 * 移除：其余语言包、WebGPU 着色器编译器 dxcompiler.dll、软件 Vulkan（SwiftShader）等未使用组件。
 * 这些文件约占 80 MB；移除后仍会通过打包产物验收测试。
 */

const fs = require('fs');
const path = require('path');

const UNUSED_FILES = [
  'dxcompiler.dll',
  'vk_swiftshader.dll',
  'vk_swiftshader_icd.json',
  'vulkan-1.dll',
  'LICENSES.chromium.html'
];

const KEEP_LOCALES = new Set(['zh-CN.pak', 'en-US.pak']);

module.exports = async function afterPack(context) {
  const outDir = context.appOutDir;
  let removed = 0;
  let bytes = 0;

  for (const name of UNUSED_FILES) {
    const p = path.join(outDir, name);
    try {
      if (fs.existsSync(p)) {
        bytes += fs.statSync(p).size;
        fs.rmSync(p, { force: true });
        removed++;
      }
    } catch (_) { /* ignore */ }
  }

  const localesDir = path.join(outDir, 'locales');
  try {
    if (fs.existsSync(localesDir)) {
      for (const f of fs.readdirSync(localesDir)) {
        if (KEEP_LOCALES.has(f)) continue;
        const p = path.join(localesDir, f);
        try {
          const st = fs.statSync(p);
          if (st.isFile()) {
            bytes += st.size;
            fs.rmSync(p, { force: true });
            removed++;
          }
        } catch (_) { /* ignore */ }
      }
    }
  } catch (_) { /* ignore */ }

  console.log('  • 迅阅运行时精简：移除 ' + removed + ' 个未使用文件，共节省 ' + (bytes / 1024 / 1024).toFixed(1) + ' MB');
};
