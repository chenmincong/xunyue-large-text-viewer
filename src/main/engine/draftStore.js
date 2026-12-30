'use strict';

/**
 * 草稿存储：
 *  - 普通文件：编辑未保存的内容写入 drafts/p-<hash>.txt（UTF-8），index.json 记录原路径、编码、换行、BOM 基线；
 *    下次打开同一文件时自动优先读取草稿内容，保存成功或放弃后清除草稿。
 *  - 未命名文档：草稿本身就是磁盘文件 drafts/u-<id>.txt，并登记到 index.json.untitled（显示名称）；
 *    未点击保存前会一直自动暂存，重启后随会话恢复；「保存」时另存到用户指定路径并移除临时草稿。
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

class DraftStore {
  constructor(dir) {
    this.dir = dir;
    this.indexFile = path.join(dir, 'index.json');
    this.index = null;
  }

  _ensureDir() {
    fs.mkdirSync(this.dir, { recursive: true });
  }

  _load() {
    if (this.index) return this.index;
    try {
      const s = JSON.parse(fs.readFileSync(this.indexFile, 'utf8'));
      this.index = {
        byPath: s && typeof s.byPath === 'object' && s.byPath ? s.byPath : {},
        untitled: s && typeof s.untitled === 'object' && s.untitled ? s.untitled : {}
      };
    } catch (_) {
      this.index = { byPath: {}, untitled: {} };
    }
    return this.index;
  }

  _save() {
    try {
      this._ensureDir();
      const tmp = this.indexFile + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify(this.index), 'utf8');
      fs.renameSync(tmp, this.indexFile);
    } catch (_) { /* ignore */ }
  }

  keyForPath(p) {
    return crypto.createHash('sha1').update(String(p).toLowerCase()).digest('hex').slice(0, 20);
  }

  draftContentPath(hash) {
    return path.join(this.dir, 'p-' + hash + '.txt');
  }

  /** 是否为本程序创建的未命名文档底层文件（drafts/u-*.txt） */
  isUntitledPath(p) {
    try {
      if (!p) return false;
      const dir = path.resolve(path.dirname(p));
      if (dir.toLowerCase() !== path.resolve(this.dir).toLowerCase()) return false;
      const base = path.basename(p);
      return /^u-[a-z0-9-]+\.txt$/i.test(base);
    } catch (_) {
      return false;
    }
  }

  getUntitledMeta(p) {
    if (!this.isUntitledPath(p)) return null;
    const uid = path.basename(p).replace(/\.txt$/i, '');
    const idx = this._load();
    const meta = idx.untitled[uid];
    if (!meta) return { uid, name: '未命名' };
    return { uid, name: meta.name || '未命名', createdAt: meta.createdAt || 0, updatedAt: meta.updatedAt || 0 };
  }

  /** 普通文件是否存在未保存草稿 */
  getDraftForPath(p) {
    if (!p || this.isUntitledPath(p)) return null;
    const idx = this._load();
    const hash = this.keyForPath(p);
    const meta = idx.byPath[hash];
    if (!meta) return null;
    const contentPath = this.draftContentPath(hash);
    try {
      if (!fs.statSync(contentPath).isFile()) return null;
    } catch (_) {
      return null;
    }
    return { hash, meta, contentPath };
  }

  /** 保存普通文件草稿（content 为 UTF-8/LF 文本） */
  saveDraft(p, content, base) {
    const idx = this._load();
    const hash = this.keyForPath(p);
    this._ensureDir();
    const contentPath = this.draftContentPath(hash);
    fs.writeFileSync(contentPath, String(content), 'utf8');
    idx.byPath[hash] = {
      path: p,
      name: (base && base.name) || path.basename(p),
      encoding: (base && base.encoding) || 'utf-8',
      newline: (base && base.newline) || 'LF',
      bom: !!(base && base.bom),
      baseMtimeMs: (base && base.baseMtimeMs) || 0,
      baseSize: (base && base.baseSize) || 0,
      updatedAt: Date.now()
    };
    this._save();
    return { ok: true, hash, contentPath };
  }

  removeDraftForPath(p) {
    if (!p || this.isUntitledPath(p)) return;
    const idx = this._load();
    const hash = this.keyForPath(p);
    if (idx.byPath[hash]) {
      delete idx.byPath[hash];
      this._save();
    }
    try { fs.unlinkSync(this.draftContentPath(hash)); } catch (_) { /* ignore */ }
  }

  /** 新建未命名文档，返回底层文件路径与显示名（如「未命名 1」） */
  createUntitled() {
    const idx = this._load();
    this._ensureDir();
    const used = new Set(Object.values(idx.untitled).map((x) => x && x.name));
    let n = 1;
    while (used.has('未命名 ' + n)) n++;
    const uid = 'u-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 6);
    const file = path.join(this.dir, uid + '.txt');
    fs.writeFileSync(file, '', 'utf8');
    idx.untitled[uid] = { name: '未命名 ' + n, createdAt: Date.now(), updatedAt: Date.now() };
    this._save();
    return { uid, file, name: '未命名 ' + n };
  }

  touchUntitled(p) {
    if (!this.isUntitledPath(p)) return;
    const uid = path.basename(p).replace(/\.txt$/i, '');
    const idx = this._load();
    if (idx.untitled[uid]) {
      idx.untitled[uid].updatedAt = Date.now();
      this._save();
    }
  }

  removeUntitled(p) {
    if (!this.isUntitledPath(p)) return;
    const uid = path.basename(p).replace(/\.txt$/i, '');
    const idx = this._load();
    if (idx.untitled[uid]) {
      delete idx.untitled[uid];
      this._save();
    }
    try { fs.unlinkSync(p); } catch (_) { /* ignore */ }
  }
}

module.exports = { DraftStore };
