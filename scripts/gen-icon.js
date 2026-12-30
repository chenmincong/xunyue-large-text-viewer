'use strict';

/* 从 assets/icon.svg 生成 icon.png 与多尺寸 icon.ico */

const fs = require('fs');
const path = require('path');
const sharp = require('sharp');
const pngToIcoMod = require('png-to-ico');
const pngToIco = pngToIcoMod.default || pngToIcoMod.imagesToIco || pngToIcoMod;

(async () => {
  const dir = path.join(__dirname, '..', 'assets');
  const svg = fs.readFileSync(path.join(dir, 'icon.svg'));
  const sizes = [16, 24, 32, 48, 64, 128, 256];
  const buffers = [];
  for (const s of sizes) {
    const buf = await sharp(svg, { density: 384 }).resize(s, s).png().toBuffer();
    buffers.push(buf);
  }
  fs.writeFileSync(path.join(dir, 'icon.png'), buffers[buffers.length - 1]);
  let ico;
  try {
    ico = await pngToIco(buffers);
  } catch (e) {
    // 某些版本要求文件路径而非 Buffer
    const tmp = [];
    for (let i = 0; i < buffers.length; i++) {
      const p = path.join(dir, `_tmp_${sizes[i]}.png`);
      fs.writeFileSync(p, buffers[i]);
      tmp.push(p);
    }
    ico = await pngToIco(tmp);
    tmp.forEach((p) => fs.unlinkSync(p));
  }
  fs.writeFileSync(path.join(dir, 'icon.ico'), ico);
  console.log('已生成 icon.png / icon.ico：', fs.statSync(path.join(dir, 'icon.ico')).size, 'bytes');
})();
