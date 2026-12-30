'use strict';

/**
 * 文件格式自动识别（扩展名 + 内容嗅探）。
 *
 * 识别结果：
 *   formatId      json / jsonl / xml / html / csv / tsv / yaml / ini / md / sql / log / code / text / unknown
 *   jsonKind      'json' | 'jsonl' | null —— 非空表示应走 JSON 格式化 / 结构树管线
 *   autoBreakMode 'xml'（标签排版）| 'wrap'（自动分行）| null（不需要自动派生视图）
 *
 * 规则摘要：
 *   - .json 一律按 JSON 处理（即使内容有语法错误，由 JSON 解析器给出精确报错）
 *   - .jsonl / .ndjson 按 JSONL 处理
 *   - 其他扩展名会嗅探内容：合法 JSON / JSONL 会走 JSON 管线；XML/HTML、日志、分隔符文本会被识别
 *   - 未知格式一律 autoBreakMode='wrap'；已知文本格式仅在出现超长行（>300 字符）时自动分行
 */

const FORMAT_LABELS = {
  json: 'JSON',
  jsonl: 'JSONL',
  xml: 'XML',
  html: 'HTML',
  csv: 'CSV',
  tsv: 'TSV',
  yaml: 'YAML',
  ini: 'INI / 配置',
  md: 'Markdown',
  sql: 'SQL',
  log: '日志',
  code: '源代码',
  text: '纯文本',
  unknown: '未知格式'
};

const JSON_EXTS = new Set(['.json']);
const JSONL_EXTS = new Set(['.jsonl', '.ndjson']);

const EXT_FORMAT = {
  '.xml': 'xml', '.xsd': 'xml', '.xsl': 'xml', '.xslt': 'xml', '.svg': 'xml',
  '.rss': 'xml', '.atom': 'xml', '.plist': 'xml', '.wsdl': 'xml', '.xaml': 'xml',
  '.html': 'html', '.htm': 'html', '.xhtml': 'html', '.shtml': 'html',
  '.csv': 'csv', '.tsv': 'tsv', '.tab': 'tsv',
  '.yaml': 'yaml', '.yml': 'yaml',
  '.ini': 'ini', '.cfg': 'ini', '.conf': 'ini', '.properties': 'ini', '.toml': 'ini', '.env': 'ini',
  '.md': 'md', '.markdown': 'md', '.mdx': 'md',
  '.sql': 'sql',
  '.log': 'log', '.out': 'log', '.trace': 'log',
  '.js': 'code', '.mjs': 'code', '.cjs': 'code', '.ts': 'code', '.tsx': 'code', '.jsx': 'code',
  '.py': 'code', '.java': 'code', '.kt': 'code', '.kts': 'code', '.c': 'code', '.h': 'code',
  '.cpp': 'code', '.cc': 'code', '.cxx': 'code', '.hpp': 'code', '.cs': 'code', '.go': 'code',
  '.rs': 'code', '.rb': 'code', '.php': 'code', '.swift': 'code', '.scala': 'code',
  '.sh': 'code', '.bash': 'code', '.zsh': 'code', '.bat': 'code', '.cmd': 'code', '.ps1': 'code',
  '.css': 'code', '.scss': 'code', '.sass': 'code', '.less': 'code', '.vue': 'code', '.svelte': 'code',
  '.lua': 'code', '.r': 'code', '.pl': 'code', '.dart': 'code', '.groovy': 'code'
};

const KNOWN_TEXT_EXTS = new Set([
  '.txt', '.text', '.nfo', '.me', '.asc', '.srt', '.vtt', '.lrc', '.diff', '.patch',
  '.gitignore', '.gitattributes', '.editorconfig', '.dockerignore', '.makefile'
]);

const AUTO_BREAK_TRIGGER = 300;

function firstNonEmptyLine(text) {
  const lines = text.split(/\r?\n/);
  for (const l of lines) {
    if (l.trim()) return l.trim();
  }
  return '';
}

function maxLineLength(text) {
  let max = 0;
  let start = 0;
  const n = text.length;
  for (let i = 0; i < n; i++) {
    const c = text.charCodeAt(i);
    if (c === 10 || c === 13) {
      if (i - start > max) max = i - start;
      start = i + 1;
    }
  }
  if (n - start > max) max = n - start;
  return max;
}

function isLogLike(text) {
  const line = firstNonEmptyLine(text);
  if (!line) return false;
  if (/^\[?\d{4}[-/]\d{1,2}[-/]\d{1,2}[ T]\d{1,2}:\d{2}(?::\d{2}(?:[.,]\d+)?)?[\],\s]/.test(line)) return true;
  if (/^\[(?:INFO|WARN|WARNING|ERROR|DEBUG|TRACE|FATAL)\]/i.test(line)) return true;
  if (/^\d{2}:\d{2}:\d{2}[,.]\d{1,6}\s/.test(line)) return true;
  return false;
}

function emptyJsonText(text) {
  return text.replace(/[,\s]/g, '');
}

function sniffJson(text, fullText) {
  const trimmed = text.trim();
  if (!trimmed) return null;
  const first = trimmed[0];
  if (first !== '{' && first !== '[') return null;

  if (fullText) {
    try {
      JSON.parse(trimmed);
      return 'json';
    } catch (_) { /* 继续尝试 JSONL */ }
  }

  // 典型的日志行以 "[" 开头，但不是 JSON
  if (first === '[') {
    if (/^\[\s*\d{4}[-/]\d{1,2}[-/]\d{1,2}/.test(trimmed)) return null;
    if (/^\[\s*(?:INFO|WARN|WARNING|ERROR|DEBUG|TRACE|FATAL)\b/i.test(trimmed)) return null;
  }

  // JSONL：前若干非空行均是合法的 JSON 对象 / 数组
  const nonEmpty = trimmed.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).slice(0, 8);
  if (nonEmpty.length >= 2) {
    let ok = true;
    for (const line of nonEmpty) {
      if (line[0] !== '{' && line[0] !== '[') { ok = false; break; }
      try {
        const v = JSON.parse(line);
        if (!v || typeof v !== 'object') { ok = false; break; }
      } catch (_) { ok = false; break; }
    }
    if (ok) return 'jsonl';
  }

  if (fullText) {
    // 完整文件但 JSON.parse 失败，且不是 JSONL：非显式扩展名不强行当作 JSON
    return null;
  }

  // 超大文件只抽样了头部：使用更保守的 JSON 结构特征
  const head = trimmed.slice(0, 8192);
  if (first === '{') {
    if (/^\{\s*"/.test(head) || /"\s*:\s*/.test(head)) return 'json';
    return null;
  }
  if (/^\[\s*-?\d[\d.eE+,\-\s]*$/.test(head)) return 'json';
  if (/^\[\s*[\[{"\-0-9tfn]/.test(head) && (/"\s*:/.test(head) || /,\s*[\[{"]/.test(head))) return 'json';
  return null;
}

function sniffXmlOrHtml(text) {
  const t = text.trimStart();
  if (!t.startsWith('<')) return null;
  if (/^<\?xml\b/i.test(t)) return 'xml';
  if (/^<!doctype\s+html/i.test(t) || /^<html[\s>]/i.test(t)) return 'html';
  if (/^<([a-zA-Z][\w:.-]*)(\s|>|\/)/.test(t) && /<\/[a-zA-Z]/.test(text)) {
    const m = /^<([a-zA-Z][\w:.-]*)/.exec(t);
    const root = m ? m[1].toLowerCase() : '';
    const htmlRoots = new Set(['html', 'head', 'body', 'div', 'span', 'p', 'a', 'script', 'style', 'meta', 'link', 'table', 'ul', 'ol', 'section', 'article', 'main', 'form', 'img', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6']);
    return htmlRoots.has(root) ? 'html' : 'xml';
  }
  return null;
}

function countDelimiter(line, delim) {
  let count = 0;
  let inQuote = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') inQuote = !inQuote;
    else if (!inQuote && ch === delim) count++;
  }
  return count;
}

function sniffDelimited(text) {
  const lines = text.split(/\r?\n/).filter((l) => l.trim() !== '').slice(0, 20);
  if (lines.length < 3) return null;
  if (lines.some((l) => /^\s*[{[<]/.test(l))) return null;
  for (const [delim, id] of [['\t', 'tsv'], [',', 'csv'], [';', 'csv']]) {
    const counts = lines.map((l) => countDelimiter(l, delim));
    if (counts[0] >= 1 && counts.every((c) => c === counts[0])) return id;
  }
  return null;
}

/**
 * @param {string} ext 小写扩展名（含点，如 ".json"；无扩展名传 ""）
 * @param {string} text 解码后的文件头部文本（建议 ≥ 16KB；小文件为全文）
 * @param {boolean} fullText text 是否为完整文件内容
 * @returns {{formatId:string, formatLabel:string, jsonKind:string|null, autoBreakMode:string|null}}
 */
function detectFormat(ext, text, fullText) {
  const e = (ext || '').toLowerCase();
  const raw = String(text || '').replace(/^\uFEFF/, '');
  const t = raw.trimStart();

  if (JSON_EXTS.has(e)) {
    return { formatId: 'json', formatLabel: FORMAT_LABELS.json, jsonKind: 'json', autoBreakMode: null };
  }
  if (JSONL_EXTS.has(e)) {
    return { formatId: 'jsonl', formatLabel: FORMAT_LABELS.jsonl, jsonKind: 'jsonl', autoBreakMode: null };
  }

  let fmt = EXT_FORMAT[e] || null;

  // 日志 / 文本 / 未知类型：优先嗅探 JSON、JSONL（例如 .log 里实际存的是 JSONL）
  if (!fmt || fmt === 'log') {
    const jk = sniffJson(raw, !!fullText);
    if (jk) {
      return { formatId: jk, formatLabel: FORMAT_LABELS[jk], jsonKind: jk, autoBreakMode: null };
    }
  }

  if (!fmt) {
    const web = sniffXmlOrHtml(raw);
    if (web) fmt = web;
    else if (isLogLike(raw)) fmt = 'log';
    else {
      const del = sniffDelimited(raw);
      if (del) fmt = del;
    }
  }

  if (!fmt) {
    fmt = (e === '' || KNOWN_TEXT_EXTS.has(e)) ? 'text' : 'unknown';
  }

  let autoBreakMode = null;
  if (fmt === 'xml' || fmt === 'html') {
    autoBreakMode = 'xml';
  } else if (fmt === 'unknown') {
    autoBreakMode = 'wrap';
  } else if (maxLineLength(raw) > AUTO_BREAK_TRIGGER) {
    autoBreakMode = 'wrap';
  }

  return {
    formatId: fmt,
    formatLabel: FORMAT_LABELS[fmt] || fmt,
    jsonKind: null,
    autoBreakMode
  };
}

module.exports = {
  FORMAT_LABELS,
  EXT_FORMAT,
  KNOWN_TEXT_EXTS,
  AUTO_BREAK_TRIGGER,
  detectFormat,
  maxLineLength,
  sniffJson
};
