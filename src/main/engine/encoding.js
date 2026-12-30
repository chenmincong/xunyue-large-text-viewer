'use strict';

/**
 * 文本编码识别与解码工具。
 * 支持：UTF-8（含/不含 BOM）、UTF-16 LE/BE、GB18030（兼容 GBK/GB2312）、Big5。
 * 识别顺序：BOM -> 无 BOM UTF-16 启发式 -> 严格 UTF-8 -> GB18030 / Big5 启发式评分。
 */

const fs = require('fs');

const ENCODINGS = [
  { id: 'utf-8', label: 'UTF-8', hint: '通用 Unicode 编码' },
  { id: 'gb18030', label: 'GB18030 / GBK', hint: '简体中文 Windows 常用编码' },
  { id: 'utf-16le', label: 'UTF-16 LE', hint: 'Windows 宽字符（小端）' },
  { id: 'utf-16be', label: 'UTF-16 BE', hint: 'Unicode 宽字符（大端）' },
  { id: 'big5', label: 'Big5', hint: '繁体中文常用编码' }
];

const ENCODING_IDS = ENCODINGS.map((e) => e.id);

// 高频汉字样本，用于在 GB18030 与 Big5 之间做可读性评分
const COMMON_HANS = '的一是在不了有和人这中大为上个国我以要他时来用们生到作地于出就分对成会可主发年动同工也能下过子说产种面而方后多定行学法所民得经十三之进着等部度家电力里如水化高自二理起小物现实加量都两体制机当使点从业本去把性好应开它合还因由其些然前外天政四日那社义事平形相全表间样与关各重新线内数正心反你明看原又么利比或但质气第向道命此变条只没结解问意建月公无系军很情者最立代想已通并提直题党程展五果料象员革位入常文总次品式活设及管特件长求老头基资边流路级少图山统接知较将组见计别她手角期根论运农指几九区强放决西被干做必战先回则任取据处队南给色光门即保治北造百规热领七海口东导器压志世金增争济阶油思术极交受联什认六共权收证改清己美再采转更单风切打白教速花带安场身车例真务具万每目至达走积示议声报斗完类八离华名确才科张信马节话米整空元况今集温传土许步群广石记需段研界拉林律叫且究观越织装影算低持音众书布复容儿须际商非验连断深难近矿千周委素技备半办青省列习响约支般史感劳便团往酸历市克何除消构府称太准精值号率族维划选标写存候毛亲快效斯院查江型眼王按格养易置派层片始却专状育厂京识适属圆包火住调满县局照参红细引听该铁价严龙飞';
const COMMON_HANT = '的一是在不了有和人這中大為上個國我以要他時來用們生到作地於出就分對成會可主發年動同工也能下過子說產種面而方後多定行學法所民得經十三之進著等部度家電力裡如水化高自二理起小物現實加量都兩體製機當使點從業本去把性好應開它合還因由其些然前外天政四日那社義事平形相全表間樣與關各重新線內數正心反你明看原又麼利比或但質氣第向道命此變條隻沒結解問意建月公無係軍很情者最立代想已通並提直題黨程展五果料象員革位入常文總次品式活設及管特件長求老頭基資邊流路級少圖山統接知較將組見計別她手角期根論運農指幾九區強放決西被幹做必戰先回則任取據處隊南給色光門即保治北造百規熱領七海口東導器壓志世金增爭濟階油思術極交受聯什認六共權收證改清己美再採轉更單風切打白教速花帶安場身車例真務具萬每目至達走積示議聲報鬥完類八離華名確才科張信馬節話米整空元況今集溫傳土許步群廣石記需段研界拉林律叫且究觀越織裝影算低持音眾書布復容兒須際商非驗連斷深難近礦千周委素技備半辦青省列習響約支般史感勞便團往酸歷市克何除消構府稱太準精值號率族維劃選標寫存候毛親快效斯院查江型眼王按格養易置派層片始卻專狀育廠京識適屬圓包火住調滿縣局照參紅細引聽該鐵價嚴龍飛';
const COMMON_SET = new Set((COMMON_HANS + COMMON_HANT).split(''));

function normalizeEncodingId(id) {
  const key = String(id || '').trim().toLowerCase().replace(/[\s_]+/g, '-');
  if (key === 'utf8' || key === 'utf-8') return 'utf-8';
  if (key === 'gbk' || key === 'gb2312' || key === 'gb-18030' || key === 'gb18030') return 'gb18030';
  if (key === 'utf-16' || key === 'utf16' || key === 'utf-16le' || key === 'utf16le') return 'utf-16le';
  if (key === 'utf-16be' || key === 'utf16be') return 'utf-16be';
  if (key === 'big5' || key === 'big-5') return 'big5';
  return null;
}

function encodingMeta(id) {
  return ENCODINGS.find((e) => e.id === id) || ENCODINGS[0];
}

/**
 * 根据编码 id 与文件头，计算数据区起点（跳过对应 BOM）。
 */
function dataStartFor(encoding, buf) {
  if (encoding === 'utf-8' && buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) return 3;
  if (encoding === 'utf-16le' && buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) return 2;
  if (encoding === 'utf-16be' && buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) return 2;
  return 0;
}

function tryStrictDecode(buf, label) {
  try {
    const dec = new TextDecoder(label, { fatal: true });
    return dec.decode(buf, { stream: true });
  } catch (_) {
    return null;
  }
}

function scoreText(text) {
  if (!text) return 0;
  let total = 0;
  let common = 0;
  let bad = 0;
  const limit = Math.min(text.length, 6000);
  for (let i = 0; i < limit; i++) {
    const code = text.charCodeAt(i);
    if (code === 0xfffd) { bad++; continue; }
    if (code === 9 || code === 10 || code === 13) continue;
    if (code < 0x20 && code !== 9) { bad++; continue; }
    if (code === 0x20) continue;
    total++;
    if (COMMON_SET.has(text[i])) common++;
  }
  if (!total) return 0;
  return common / total - (bad / limit) * 1.5;
}

function utf16Heuristic(buf) {
  const n = Math.min(buf.length - (buf.length % 2), 16384);
  if (n < 8) return null;
  let zeroEven = 0;
  let zeroOdd = 0;
  for (let i = 0; i < n; i += 2) {
    if (buf[i] === 0) zeroEven++;
    if (buf[i + 1] === 0) zeroOdd++;
  }
  const pairs = n / 2;
  const evenRatio = zeroEven / pairs;
  const oddRatio = zeroOdd / pairs;
  if (oddRatio > 0.15 && evenRatio < oddRatio * 0.4) return 'utf-16le';
  if (evenRatio > 0.15 && oddRatio < evenRatio * 0.4) return 'utf-16be';
  return null;
}

/**
 * 检测编码。
 * @param {Buffer} buf 文件头部样本（建议 ≥ 64KB，最大 1MB）
 * @param {object} [opts]
 * @returns {{encoding:string, dataStart:number, confidence:string, reason:string}}
 */
function detectEncoding(buf, opts = {}) {
  const forced = opts.forced ? normalizeEncodingId(opts.forced) : null;
  if (opts.forced && !forced) throw new Error('不支持的编码：' + opts.forced);

  const len = buf.length;
  const hasUtf32LE = len >= 4 && buf[0] === 0xff && buf[1] === 0xfe && buf[2] === 0x00 && buf[3] === 0x00;
  const hasUtf32BE = len >= 4 && buf[0] === 0x00 && buf[1] === 0x00 && buf[2] === 0xfe && buf[3] === 0xff;
  if (!forced && (hasUtf32LE || hasUtf32BE)) {
    const err = new Error('暂不支持 UTF-32 编码，请先转换为 UTF-8 或 UTF-16 后再打开。');
    err.code = 'UNSUPPORTED_UTF32';
    throw err;
  }

  if (forced) {
    const dataStart = dataStartFor(forced, buf);
    return { encoding: forced, dataStart, confidence: 'forced', reason: '用户指定编码' };
  }

  // 1) BOM
  if (len >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) {
    return { encoding: 'utf-8', dataStart: 3, confidence: 'high', reason: 'UTF-8 BOM' };
  }
  if (len >= 2 && buf[0] === 0xff && buf[1] === 0xfe) {
    return { encoding: 'utf-16le', dataStart: 2, confidence: 'high', reason: 'UTF-16 LE BOM' };
  }
  if (len >= 2 && buf[0] === 0xfe && buf[1] === 0xff) {
    return { encoding: 'utf-16be', dataStart: 2, confidence: 'high', reason: 'UTF-16 BE BOM' };
  }
  if (len === 0) {
    return { encoding: 'utf-8', dataStart: 0, confidence: 'high', reason: '空文件' };
  }

  // 2) 无 BOM 的 UTF-16
  const u16 = utf16Heuristic(buf);
  if (u16) {
    return { encoding: u16, dataStart: 0, confidence: 'medium', reason: '无 BOM 的 UTF-16 特征' };
  }

  // 3) 严格 UTF-8（stream:true 允许样本末尾截断的多字节字符）
  const utf8 = tryStrictDecode(buf, 'utf-8');
  if (utf8 !== null) {
    return { encoding: 'utf-8', dataStart: 0, confidence: 'high', reason: '合法 UTF-8 字节序列' };
  }

  // 4) GB18030 / Big5：分别严格解码并评分
  const gb = tryStrictDecode(buf, 'gb18030');
  const big5 = tryStrictDecode(buf, 'big5');
  if (gb !== null && big5 !== null) {
    const gs = scoreText(gb);
    const bs = scoreText(big5);
    if (bs > gs + 0.02) {
      return { encoding: 'big5', dataStart: 0, confidence: 'medium', reason: 'Big5 可读性评分更高' };
    }
    return { encoding: 'gb18030', dataStart: 0, confidence: 'medium', reason: 'GB18030 可读性评分更高' };
  }
  if (gb !== null) {
    return { encoding: 'gb18030', dataStart: 0, confidence: 'medium', reason: '合法 GB18030 字节序列' };
  }
  if (big5 !== null) {
    return { encoding: 'big5', dataStart: 0, confidence: 'medium', reason: '合法 Big5 字节序列' };
  }

  // 5) 兜底：按 GB18030 宽松解码
  return { encoding: 'gb18030', dataStart: 0, confidence: 'low', reason: '未能确定编码，按 GB18030 兜底' };
}

/**
 * 推断换行风格与行结束符。
 * @returns {{newline:'LF'|'CRLF'|'CR', term:number, mixed:boolean}}
 */
function detectNewline(buf, encoding, dataStart = 0) {
  const is16 = encoding === 'utf-16le' || encoding === 'utf-16be';
  let lf = 0;
  let cr = 0;
  let crlf = 0;
  if (is16) {
    const le = encoding === 'utf-16le';
    let prevCR = false;
    for (let i = dataStart; i + 1 < buf.length; i += 2) {
      const u = le ? buf[i] | (buf[i + 1] << 8) : (buf[i] << 8) | buf[i + 1];
      if (u === 0x0a) { lf++; if (prevCR) crlf++; prevCR = false; }
      else if (u === 0x0d) { cr++; prevCR = true; }
      else prevCR = false;
    }
  } else {
    let prevCR = false;
    for (let i = dataStart; i < buf.length; i++) {
      const b = buf[i];
      if (b === 0x0a) { lf++; if (prevCR) crlf++; prevCR = false; }
      else if (b === 0x0d) { cr++; prevCR = true; }
      else prevCR = false;
    }
  }
  if (lf > 0) {
    return { newline: crlf > 0 && crlf >= lf * 0.5 ? 'CRLF' : (crlf > 0 ? 'MIXED' : 'LF'), term: 0x0a, mixed: crlf > 0 && crlf < lf };
  }
  if (cr > 0) return { newline: 'CR', term: 0x0d, mixed: false };
  return { newline: 'LF', term: 0x0a, mixed: false };
}

function decoderFor(encoding) {
  return new TextDecoder(encoding, { fatal: false });
}

function readAt(fd, offset, len) {
  const buf = Buffer.allocUnsafe(Math.max(0, len));
  let off = 0;
  while (off < len) {
    const n = fs.readSync(fd, buf, off, len - off, offset + off);
    if (n <= 0) break;
    off += n;
  }
  return off === len ? buf : buf.subarray(0, off);
}

/**
 * 读取文件样本并识别编码。
 * 如果文件开头 256KB 全是 ASCII（此时 UTF-8 与 GBK 字节完全一致，无法区分），
 * 会继续对文件中后段的若干区域抽样，找到第一段含非 ASCII 字节的内容再判定编码，
 * 避免“前面大段英文、后面才是 GBK 中文”的文件被误判为 UTF-8。
 * @returns {{head: Buffer, det: object}}
 */
function detectFileEncoding(fd, size, forcedEncoding) {
  const head = readAt(fd, 0, Math.min(size, 512 * 1024));
  const det = detectEncoding(head, { forced: forcedEncoding || null });
  if (forcedEncoding) return { head, det };
  if (det.encoding === 'utf-16le' || det.encoding === 'utf-16be') return { head, det };

  let pureAscii = true;
  for (let i = 0; i < head.length; i++) {
    const b = head[i];
    if (b >= 0x80 || b === 0) { pureAscii = false; break; }
  }
  if (det.encoding !== 'utf-8' || !pureAscii) return { head, det };

  const HEAD = head.length;
  const offsets = [
    HEAD,
    1024 * 1024,
    4 * 1024 * 1024,
    8 * 1024 * 1024,
    16 * 1024 * 1024,
    32 * 1024 * 1024,
    64 * 1024 * 1024,
    128 * 1024 * 1024,
    Math.floor(size * 0.25),
    Math.floor(size * 0.5),
    Math.floor(size * 0.75),
    Math.max(0, size - 256 * 1024),
    Math.max(0, size - 32 * 1024)
  ];
  const seen = new Set();
  for (const off of offsets) {
    if (!Number.isFinite(off) || off < HEAD || off >= size) continue;
    const bucket = Math.floor(off / 32768);
    if (seen.has(bucket)) continue;
    seen.add(bucket);
    let region = readAt(fd, off, Math.min(96 * 1024, size - off));
    const nl = region.indexOf(0x0a);
    if (nl >= 0 && nl < region.length - 8) {
      // 从行首开始，避免切在多字节字符中间
      region = region.subarray(nl + 1);
    } else {
      // 超长无换行区域：跳过开头可能被截断的 UTF-8 续字节
      let drop = 0;
      while (drop < 3 && drop < region.length && (region[drop] & 0xc0) === 0x80) drop++;
      if (drop) region = region.subarray(drop);
    }
    if (region.length < 4) continue;
    let hasHigh = false;
    let hasNul = false;
    for (let i = 0; i < region.length; i++) {
      const b = region[i];
      if (b === 0) { hasNul = true; break; }
      if (b >= 0x80) hasHigh = true;
    }
    if (hasNul || !hasHigh) continue;
    const d2 = detectEncoding(region, {});
    return { head, det: d2, sampled: true };
  }
  return { head, det };
}

module.exports = {
  ENCODINGS,
  ENCODING_IDS,
  normalizeEncodingId,
  encodingMeta,
  detectEncoding,
  detectFileEncoding,
  detectNewline,
  dataStartFor,
  decoderFor
};
