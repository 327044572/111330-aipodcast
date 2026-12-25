'use strict';

/**
 * Multi-Source Document Ingestion Engine for com.111330.aipodcast.
 * Zero Python / Zero Docker: pure Node.js extraction for:
 *  - .txt / .md (Markdown with frontmatter & heading awareness)
 *  - .srt / .vtt (Video/Audio subtitle transcript cleanup)
 *  - .html / .htm & web URLs (Readable HTML content extractor + redirect & charset support)
 *  - .pdf (Pure-JS PDF stream + FlateDecode + BT/ET Tj/TJ/UTF-16BE text extractor)
 */

const fs = require('fs');
const http = require('http');
const https = require('https');
const path = require('path');
const zlib = require('zlib');
const { URL } = require('url');

const SUPPORTED_EXTENSIONS = new Set(['.txt', '.md', '.markdown', '.srt', '.vtt', '.html', '.htm', '.pdf']);
const DEFAULT_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

const NAMED_ENTITIES = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  mdash: '—',
  ndash: '–',
  hellip: '…',
  copy: '©',
  reg: '®',
  trade: '™',
  lsquo: '‘',
  rsquo: '’',
  ldquo: '“',
  rdquo: '”',
  bull: '•',
  middot: '·'
};

function decodeHtmlEntities(str) {
  return String(str || '').replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, code) => {
    const low = code.toLowerCase();
    if (low.startsWith('#x')) {
      const cp = parseInt(low.slice(2), 16);
      return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : m;
    }
    if (low.startsWith('#')) {
      const cp = parseInt(low.slice(1), 10);
      return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : m;
    }
    return Object.prototype.hasOwnProperty.call(NAMED_ENTITIES, low) ? NAMED_ENTITIES[low] : m;
  });
}

function normalizeWhitespace(text) {
  return String(text || '')
    .replace(/\r\n?/g, '\n')
    .replace(/\u00a0/g, ' ')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n[ \t]+/g, '\n')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function countStats(text) {
  const clean = String(text || '').trim();
  const cjk = (clean.match(/[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]/g) || []).length;
  const latinWords = (clean.replace(/[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]/g, ' ').match(/[A-Za-z0-9]+(?:['’-][A-Za-z0-9]+)*/g) || []).length;
  return {
    chars: clean.length,
    cjkCount: cjk,
    wordCount: cjk + latinWords
  };
}

/** Extract clean text and title from Markdown */
function extractMarkdownText(raw, fallbackTitle = 'Markdown 文档') {
  let text = String(raw || '').replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  let title = '';

  // YAML frontmatter
  const fm = /^---\n([\s\S]*?)\n---\n/.exec(text);
  if (fm) {
    const titleMatch = /^title\s*:\s*['"]?(.+?)['"]?\s*$/im.exec(fm[1]);
    if (titleMatch) title = titleMatch[1].trim();
    text = text.slice(fm[0].length);
  }

  // First H1 heading as title
  if (!title) {
    const h1 = /^#\s+(.+)$/m.exec(text);
    if (h1) title = h1[1].replace(/[*_`#]/g, '').trim();
  }

  // Clean markdown syntax while preserving structure and readability
  const cleaned = text
    .replace(/```[a-z0-9_-]*\n([\s\S]*?)```/gi, (_, code) => `\n[代码片段]\n${code.trim().slice(0, 600)}\n`)
    .replace(/!\[([^\]]*)\]\([^)]+\)/g, (_, alt) => (alt ? `[图：${alt}]` : ''))
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/^#{1,6}\s+/gm, '【章节】')
    .replace(/^\s*>\s?/gm, '')
    .replace(/(\*\*|__)(.*?)\1/g, '$2')
    .replace(/(\*|_)(.*?)\1/g, '$2')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/^\s*[-*_]{3,}\s*$/gm, '');

  const finalText = normalizeWhitespace(cleaned);
  return {
    title: title || fallbackTitle,
    text: finalText,
    type: 'markdown',
    stats: countStats(finalText)
  };
}

/** Extract clean conversational/narrative text from SRT or WebVTT subtitles */
function extractSubtitleText(raw, fallbackTitle = '字幕文件') {
  const input = String(raw || '').replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  const lines = input.split('\n');
  const cues = [];
  let current = [];

  const flush = () => {
    if (!current.length) return;
    const joined = current
      .join(' ')
      .replace(/<[^>]+>/g, '')
      .replace(/\{\\[^}]+\}/g, '')
      .replace(/\s+/g, ' ')
      .trim();
    if (joined && (cues.length === 0 || cues[cues.length - 1] !== joined)) {
      cues.push(joined);
    }
    current = [];
  };

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) {
      flush();
      continue;
    }
    if (/^WEBVTT\b/i.test(line) || /^NOTE\b/i.test(line) || /^STYLE\b/i.test(line)) {
      flush();
      continue;
    }
    if (/^\d+$/.test(line)) continue;
    if (/^\d{1,2}:\d{2}(?::\d{2})?[.,]\d{3}\s*-->\s*\d{1,2}:\d{2}(?::\d{2})?[.,]\d{3}/.test(line)) {
      continue;
    }
    current.push(line);
  }
  flush();

  // Group every ~6 cues into paragraphs for better LLM reading comprehension
  const paragraphs = [];
  for (let i = 0; i < cues.length; i += 6) {
    paragraphs.push(cues.slice(i, i + 6).join(' '));
  }
  const finalText = normalizeWhitespace(paragraphs.join('\n\n'));
  return {
    title: fallbackTitle,
    text: finalText,
    cueCount: cues.length,
    type: 'subtitle',
    stats: countStats(finalText)
  };
}

/** Extract readable article text and metadata from HTML */
function extractReadableHtml(html, options = {}) {
  const raw = String(html || '');
  const titleMatch = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(raw);
  const ogTitle = /<meta[^>]+(?:property|name)=["'](?:og:title|twitter:title)["'][^>]+content=["']([^"']+)["']/i.exec(raw)
    || /<meta[^>]+content=["']([^"']+)["'][^>]+(?:property|name)=["'](?:og:title|twitter:title)["']/i.exec(raw);
  const metaDesc = /<meta[^>]+name=["']description["'][^>]+content=["']([^"']+)["']/i.exec(raw)
    || /<meta[^>]+content=["']([^"']+)["'][^>]+name=["']description["']/i.exec(raw);

  const title = decodeHtmlEntities((ogTitle && ogTitle[1]) || (titleMatch && titleMatch[1]) || options.fallbackTitle || '网页文章').replace(/\s+/g, ' ').trim();
  const description = metaDesc ? decodeHtmlEntities(metaDesc[1]).trim() : '';

  // Remove non-content blocks before picking main container
  let cleaned = raw
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<(script|style|noscript|svg|canvas|iframe|template|head)[^>]*>[\s\S]*?<\/\1>/gi, ' ');

  // Prefer <article>, then <main>, then <body>
  const articleMatch = /<article\b[^>]*>([\s\S]*?)<\/article>/i.exec(cleaned);
  const mainMatch = /<main\b[^>]*>([\s\S]*?)<\/main>/i.exec(cleaned);
  const bodyMatch = /<body\b[^>]*>([\s\S]*?)<\/body>/i.exec(cleaned);

  let region = cleaned;
  if (articleMatch && articleMatch[1].replace(/<[^>]+>/g, '').trim().length >= 80) {
    region = articleMatch[1];
  } else if (mainMatch && mainMatch[1].replace(/<[^>]+>/g, '').trim().length >= 80) {
    region = mainMatch[1];
  } else if (bodyMatch) {
    region = bodyMatch[1];
  }

  // Strip navigation / footer / sidebar chrome
  region = region.replace(/<(nav|footer|aside|header|form|button)[^>]*>[\s\S]*?<\/\1>/gi, ' ');

  // Convert structural tags to newlines
  region = region
    .replace(/<(h[1-6])\b[^>]*>([\s\S]*?)<\/\1>/gi, (_, __, inner) => `\n\n${inner.replace(/<[^>]+>/g, '')}\n`)
    .replace(/<(?:p|div|section|blockquote|li|tr|br|hr)\b[^>]*\/?>/gi, '\n')
    .replace(/<\/(?:p|div|section|blockquote|li|tr)>/gi, '\n')
    .replace(/<[^>]+>/g, ' ');

  const text = normalizeWhitespace(decodeHtmlEntities(region));
  return {
    title,
    description,
    text: text || description,
    type: 'html',
    stats: countStats(text || description)
  };
}

// ---------------- Pure-JS PDF Text Extractor (Zero Python/Docker) ----------------

function decodePdfLiteralString(raw) {
  let out = '';
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (ch !== '\\') {
      out += ch;
      continue;
    }
    const next = raw[++i];
    if (next === undefined) break;
    if (next === 'n') out += '\n';
    else if (next === 'r') out += '\r';
    else if (next === 't') out += '\t';
    else if (next === 'b') out += '\b';
    else if (next === 'f') out += '\f';
    else if (next === '(' || next === ')' || next === '\\') out += next;
    else if (next === '\r' || next === '\n') {
      if (next === '\r' && raw[i + 1] === '\n') i++;
    } else if (/[0-7]/.test(next)) {
      let oct = next;
      if (/[0-7]/.test(raw[i + 1] || '')) oct += raw[++i];
      if (/[0-7]/.test(raw[i + 1] || '')) oct += raw[++i];
      out += String.fromCharCode(parseInt(oct, 8));
    } else {
      out += next;
    }
  }
  // Handle UTF-16BE BOM inside literal string
  if (out.length >= 2 && out.charCodeAt(0) === 0xfe && out.charCodeAt(1) === 0xff) {
    const buf = Buffer.from(out, 'latin1');
    let u = '';
    for (let j = 2; j + 1 < buf.length; j += 2) {
      u += String.fromCharCode(buf.readUInt16BE(j));
    }
    return u;
  }
  return out;
}

function decodePdfHexString(hex) {
  const clean = String(hex || '').replace(/\s+/g, '');
  if (!clean) return '';
  const padded = clean.length % 2 === 1 ? `${clean}0` : clean;
  const buf = Buffer.from(padded, 'hex');
  if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) {
    let out = '';
    for (let i = 2; i + 1 < buf.length; i += 2) {
      out += String.fromCharCode(buf.readUInt16BE(i));
    }
    return out;
  }
  // Heuristic: if mostly null high-bytes or 2-byte CJK range
  if (buf.length >= 2 && buf.length % 2 === 0) {
    let zeroHigh = 0;
    let cjkPairs = 0;
    for (let i = 0; i < buf.length; i += 2) {
      const code = buf.readUInt16BE(i);
      if (buf[i] === 0 && buf[i + 1] >= 0x20 && buf[i + 1] <= 0x7e) zeroHigh++;
      if (code >= 0x4e00 && code <= 0x9fff) cjkPairs++;
    }
    if (zeroHigh + cjkPairs >= Math.ceil(buf.length / 4)) {
      let out = '';
      for (let i = 0; i < buf.length; i += 2) {
        const code = buf.readUInt16BE(i);
        if (code >= 0x20 || code === 0x0a || code === 0x09 || code === 0x0d) out += String.fromCharCode(code);
        else if (code > 0) out += '\uFFFD';
      }
      return out;
    }
  }
  return buf.toString('latin1');
}

function extractTextFromPdfContentStream(contentStr) {
  const chunks = [];
  // Scan BT ... ET text blocks
  const btRegex = /BT\b([\s\S]*?)ET\b/g;
  let m;
  while ((m = btRegex.exec(contentStr)) !== null) {
    const block = m[1];
    const lineParts = [];
    // Parse (...) Tj, <...> Tj, [...] TJ, (...) '
    let i = 0;
    while (i < block.length) {
      const ch = block[i];
      if (ch === '(') {
        let depth = 1;
        let j = i + 1;
        let raw = '';
        while (j < block.length && depth > 0) {
          if (block[j] === '\\' && j + 1 < block.length) {
            raw += block[j] + block[j + 1];
            j += 2;
            continue;
          }
          if (block[j] === '(') depth++;
          else if (block[j] === ')') {
            depth--;
            if (depth === 0) break;
          }
          raw += block[j];
          j++;
        }
        const after = block.slice(j + 1, j + 16);
        if (/^\s*(?:Tj|'|")/.test(after)) {
          lineParts.push(decodePdfLiteralString(raw));
        }
        i = j + 1;
        continue;
      }
      if (ch === '<' && block[i + 1] !== '<') {
        const end = block.indexOf('>', i + 1);
        if (end > i) {
          const hex = block.slice(i + 1, end);
          const after = block.slice(end + 1, end + 16);
          if (/^\s*(?:Tj|'|")/.test(after)) {
            lineParts.push(decodePdfHexString(hex));
          }
          i = end + 1;
          continue;
        }
      }
      if (ch === '[') {
        // Array followed by TJ
        let j = i + 1;
        const arrParts = [];
        while (j < block.length && block[j] !== ']') {
          if (block[j] === '(') {
            let depth = 1;
            let k = j + 1;
            let raw = '';
            while (k < block.length && depth > 0) {
              if (block[k] === '\\' && k + 1 < block.length) {
                raw += block[k] + block[k + 1];
                k += 2;
                continue;
              }
              if (block[k] === '(') depth++;
              else if (block[k] === ')') {
                depth--;
                if (depth === 0) break;
              }
              raw += block[k];
              k++;
            }
            arrParts.push(decodePdfLiteralString(raw));
            j = k + 1;
          } else if (block[j] === '<' && block[j + 1] !== '<') {
            const end = block.indexOf('>', j + 1);
            if (end > j) {
              arrParts.push(decodePdfHexString(block.slice(j + 1, end)));
              j = end + 1;
            } else {
              j++;
            }
          } else {
            // Check large negative kerning number -> word space
            const numMatch = /^-?\d+(?:\.\d+)?/.exec(block.slice(j));
            if (numMatch) {
              const val = Number(numMatch[0]);
              if (val <= -140) arrParts.push(' ');
              j += numMatch[0].length;
            } else {
              j++;
            }
          }
        }
        const after = block.slice(j + 1, j + 16);
        if (/^\s*TJ\b/.test(after) && arrParts.length) {
          lineParts.push(arrParts.join(''));
        }
        i = j + 1;
        continue;
      }
      i++;
    }
    const line = lineParts.join('').replace(/[\x00-\x08\x0b\x0c\x0e-\x1f]/g, '').trim();
    if (line) chunks.push(line);
  }
  return chunks.join('\n');
}

function assessPdfTextReadability(text) {
  const compact = String(text || '').replace(/\s+/g, '');
  if (!compact) return { total: 0, readableRatio: 1, wordRatio: 1, unreadableRatio: 0 };
  let readable = 0;
  let wordChars = 0;
  let unreadable = 0;
  const chars = Array.from(compact);
  for (const ch of chars) {
    const cp = ch.codePointAt(0);
    const isCjk =
      (cp >= 0x4e00 && cp <= 0x9fff) ||
      (cp >= 0x3400 && cp <= 0x4dbf) ||
      (cp >= 0x3040 && cp <= 0x30ff) ||
      (cp >= 0xac00 && cp <= 0xd7af);
    const isAsciiAlnum =
      (cp >= 0x30 && cp <= 0x39) ||
      (cp >= 0x41 && cp <= 0x5a) ||
      (cp >= 0x61 && cp <= 0x7a);
    const isCommonPunct =
      (cp >= 0x20 && cp <= 0x7e && !isAsciiAlnum) ||
      (cp >= 0x3000 && cp <= 0x303f) ||
      (cp >= 0xff01 && cp <= 0xff5e) ||
      '—–…·“”‘’•©®™§°±×÷€£¥'.includes(ch);
    if (isCjk || isAsciiAlnum) {
      wordChars++;
      readable++;
    } else if (isCommonPunct) {
      readable++;
    } else {
      unreadable++;
    }
  }
  const total = chars.length;
  return {
    total,
    readableRatio: readable / total,
    wordRatio: wordChars / total,
    unreadableRatio: unreadable / total
  };
}

function extractPdfText(buffer, fallbackTitle = 'PDF 文档') {
  if (!Buffer.isBuffer(buffer) || !buffer.length) {
    throw new Error('PDF 文件为空');
  }
  const latin = buffer.toString('latin1');
  if (!latin.includes('%PDF')) {
    throw new Error('不是有效的 PDF 文件格式');
  }

  // Extract metadata /Title if present
  let title = '';
  const metaTitle = /\/Title\s*\(([^)]{1,200})\)/.exec(latin);
  if (metaTitle) {
    title = decodePdfLiteralString(metaTitle[1]).replace(/[\x00-\x1f]/g, '').trim();
  }

  const extractedSegments = [];
  let cursor = 0;
  while (cursor < buffer.length) {
    const streamIdx = buffer.indexOf('stream', cursor, 'latin1');
    if (streamIdx === -1) break;
    const endIdx = buffer.indexOf('endstream', streamIdx + 6, 'latin1');
    if (endIdx === -1) break;

    const dictLookback = buffer.subarray(Math.max(0, streamIdx - 320), streamIdx).toString('latin1');
    let dataStart = streamIdx + 6;
    if (buffer[dataStart] === 0x0d && buffer[dataStart + 1] === 0x0a) dataStart += 2;
    else if (buffer[dataStart] === 0x0a || buffer[dataStart] === 0x0d) dataStart += 1;

    let dataEnd = endIdx;
    while (dataEnd > dataStart && (buffer[dataEnd - 1] === 0x0a || buffer[dataEnd - 1] === 0x0d)) {
      dataEnd--;
    }

    const rawStream = buffer.subarray(dataStart, dataEnd);
    let contentStr = '';
    const isFlate = /\/FlateDecode\b/.test(dictLookback);
    if (isFlate) {
      try {
        contentStr = zlib.inflateSync(rawStream).toString('latin1');
      } catch (_) {
        try {
          contentStr = zlib.inflateRawSync(rawStream).toString('latin1');
        } catch (__) {
          contentStr = '';
        }
      }
    } else if (!/\/DCTDecode|\/JPXDecode|\/CCITTFaxDecode/.test(dictLookback)) {
      contentStr = rawStream.toString('latin1');
    }

    if (contentStr && contentStr.includes('BT')) {
      const seg = extractTextFromPdfContentStream(contentStr);
      if (seg) extractedSegments.push(seg);
    }

    cursor = endIdx + 9;
  }

  // Direct top-level fallback if PDF has inline BT/ET outside stream markers
  if (!extractedSegments.length && latin.includes('BT')) {
    const direct = extractTextFromPdfContentStream(latin);
    if (direct) extractedSegments.push(direct);
  }

  const finalText = normalizeWhitespace(extractedSegments.join('\n\n'));
  const readability = assessPdfTextReadability(finalText);
  if (
    readability.total >= 4 && (
      readability.readableRatio < 0.72 ||
      readability.unreadableRatio > 0.25 ||
      (readability.total >= 12 && readability.wordRatio < 0.45)
    )
  ) {
    throw new Error('该 PDF 采用了自定义字体或 CID 编码（缺少 /ToUnicode 映射），直接解析结果为乱码；建议复制原文直接粘贴，或先导出为 Markdown / TXT 后再导入');
  }
  return {
    title: title || fallbackTitle,
    text: finalText,
    type: 'pdf',
    stats: countStats(finalText)
  };
}

/** Ingest a local file (.txt / .md / .srt / .vtt / .html / .pdf) */
function ingestFile(filePath) {
  const abs = path.resolve(String(filePath || ''));
  if (!abs || !fs.existsSync(abs)) {
    throw new Error(`文件不存在：${filePath}`);
  }
  const st = fs.statSync(abs);
  if (!st.isFile()) throw new Error(`不是有效文件：${abs}`);
  if (st.size > 30 * 1024 * 1024) throw new Error('单个文档超过 30MB 限制，请拆分后导入');

  const ext = path.extname(abs).toLowerCase();
  const baseName = path.basename(abs, ext);
  if (!SUPPORTED_EXTENSIONS.has(ext)) {
    throw new Error(`暂不支持该文件格式 (${ext || '无扩展名'})，支持 .txt / .md / .srt / .vtt / .html / .pdf`);
  }

  let parsed;
  if (ext === '.pdf') {
    parsed = extractPdfText(fs.readFileSync(abs), baseName);
    if (!parsed.text) {
      throw new Error('未能从该 PDF 提取到可选中文本（可能是扫描图片型 PDF，请先 OCR 转为 Markdown/TXT）');
    }
  } else {
    const content = fs.readFileSync(abs, 'utf8');
    if (ext === '.md' || ext === '.markdown') {
      parsed = extractMarkdownText(content, baseName);
    } else if (ext === '.srt' || ext === '.vtt') {
      parsed = extractSubtitleText(content, baseName);
    } else if (ext === '.html' || ext === '.htm') {
      parsed = extractReadableHtml(content, { fallbackTitle: baseName });
    } else {
      const text = normalizeWhitespace(content.replace(/^\uFEFF/, ''));
      parsed = { title: baseName, text, type: 'text', stats: countStats(text) };
    }
  }

  return {
    id: `src_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`,
    kind: 'file',
    fileType: parsed.type,
    title: parsed.title || baseName,
    origin: abs,
    text: parsed.text,
    stats: parsed.stats,
    addedAt: Date.now()
  };
}

/** Fetch a web URL (HTTP/HTTPS with redirects) and extract readable text */
function fetchUrlSource(urlStr, options = {}) {
  const maxRedirects = Number(options.maxRedirects || 5);
  const timeoutMs = Number(options.timeoutMs || 25000);

  function requestOnce(targetUrl, redirectsLeft) {
    return new Promise((resolve, reject) => {
      let parsed;
      try {
        parsed = new URL(String(targetUrl || '').trim());
      } catch (_) {
        return reject(new Error(`网址格式无效：${targetUrl}`));
      }
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        return reject(new Error('仅支持 http:// 或 https:// 网页链接'));
      }
      const client = parsed.protocol === 'https:' ? https : http;
      const req = client.request({
        protocol: parsed.protocol,
        hostname: parsed.hostname,
        port: parsed.port || (parsed.protocol === 'https:' ? 443 : 80),
        path: `${parsed.pathname}${parsed.search}`,
        method: 'GET',
        headers: {
          'User-Agent': options.userAgent || DEFAULT_UA,
          Accept: 'text/html,application/xhtml+xml,text/plain,text/markdown,*/*;q=0.8',
          'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
          'Accept-Encoding': 'gzip, deflate, br'
        }
      }, (res) => {
        const status = res.statusCode || 0;
        if (status >= 300 && status < 400 && res.headers.location) {
          res.resume();
          if (redirectsLeft <= 0) return reject(new Error('网页重定向次数过多'));
          let nextUrl;
          try {
            nextUrl = new URL(res.headers.location, parsed).href;
          } catch (_) {
            return reject(new Error('重定向地址无效'));
          }
          return requestOnce(nextUrl, redirectsLeft - 1).then(resolve, reject);
        }
        if (status < 200 || status >= 300) {
          res.resume();
          return reject(new Error(`抓取网页失败 (HTTP ${status})`));
        }

        const chunks = [];
        let total = 0;
        const limit = 8 * 1024 * 1024;
        res.on('data', (c) => {
          total += c.length;
          if (total <= limit) chunks.push(c);
        });
        res.on('end', () => {
          let buf = Buffer.concat(chunks);
          const enc = String(res.headers['content-encoding'] || '').toLowerCase();
          try {
            if (enc.includes('gzip')) buf = zlib.gunzipSync(buf);
            else if (enc.includes('deflate')) buf = zlib.inflateSync(buf);
            else if (enc.includes('br')) buf = zlib.brotliDecompressSync(buf);
          } catch (_) { /* fallback to raw */ }

          const contentType = String(res.headers['content-type'] || '').toLowerCase();
          let decoded = buf.toString('utf8');
          if (/gbk|gb2312|gb18030/i.test(contentType) || /charset=["']?(?:gbk|gb2312|gb18030)/i.test(decoded.slice(0, 2048))) {
            try {
              decoded = new TextDecoder('gb18030').decode(buf);
            } catch (_) { /* keep utf8 */ }
          }
          resolve({ finalUrl: parsed.href, contentType, body: decoded });
        });
        res.on('error', reject);
      });

      const timer = setTimeout(() => {
        try { req.destroy(); } catch (_) {}
        reject(new Error('抓取网页超时，请检查网络连接'));
      }, timeoutMs);

      req.on('close', () => clearTimeout(timer));
      req.on('error', (e) => {
        clearTimeout(timer);
        reject(new Error(`无法访问网页：${e.message}`));
      });
      req.end();
    });
  }

  return requestOnce(urlStr, maxRedirects).then(({ finalUrl, contentType, body }) => {
    let parsed;
    if (contentType.includes('text/markdown') || /\.md(?:$|\?)/i.test(finalUrl)) {
      parsed = extractMarkdownText(body, finalUrl);
    } else if (contentType.includes('text/plain') && !/<html\b|<body\b/i.test(body.slice(0, 1024))) {
      const text = normalizeWhitespace(body);
      parsed = { title: new URL(finalUrl).hostname, text, type: 'text', stats: countStats(text) };
    } else {
      parsed = extractReadableHtml(body, { fallbackTitle: new URL(finalUrl).hostname });
    }
    if (!parsed.text || parsed.text.length < 15) {
      throw new Error('未能从该网页提取到有效正文内容（页面可能需要登录或纯前端渲染，可复制正文后直接粘贴）');
    }
    return {
      id: `src_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`,
      kind: 'url',
      fileType: parsed.type,
      title: parsed.title,
      origin: finalUrl,
      text: parsed.text,
      stats: parsed.stats,
      addedAt: Date.now()
    };
  });
}

function createTextSource(title, rawText) {
  const clean = normalizeWhitespace(rawText);
  if (!clean) throw new Error('粘贴的文本内容不能为空');
  const looksSrt = /\d{1,2}:\d{2}:\d{2}[.,]\d{3}\s*-->\s*\d{1,2}:\d{2}:\d{2}[.,]\d{3}/.test(clean);
  const parsed = looksSrt
    ? extractSubtitleText(clean, title || '粘贴的字幕')
    : { title: String(title || '').trim() || clean.split('\n')[0].slice(0, 32) || '粘贴素材', text: clean, type: 'text', stats: countStats(clean) };
  return {
    id: `src_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`,
    kind: 'text',
    fileType: parsed.type,
    title: parsed.title,
    origin: '手动输入',
    text: parsed.text,
    stats: parsed.stats,
    addedAt: Date.now()
  };
}

/** Combine multiple ingested sources into a structured prompt context with token/char budget */
function combineSources(sources, maxChars = 28000) {
  const list = (Array.isArray(sources) ? sources : []).filter((s) => s && String(s.text || '').trim());
  if (!list.length) throw new Error('请先导入至少一份文章、网址、PDF、Markdown 或字幕素材');

  const budget = Math.max(2000, Number(maxChars) || 28000);
  const perSourceBudget = Math.max(1200, Math.floor(budget / list.length));
  const blocks = [];
  let totalWords = 0;
  let totalChars = 0;

  for (let i = 0; i < list.length; i++) {
    const src = list[i];
    const stats = src.stats || countStats(src.text);
    totalWords += stats.wordCount;
    totalChars += stats.chars;
    let body = String(src.text).trim();
    if (body.length > perSourceBudget) {
      const head = Math.floor(perSourceBudget * 0.72);
      const tail = Math.max(200, perSourceBudget - head - 40);
      body = `${body.slice(0, head)}\n...[中间部分因长度已省略]...\n${body.slice(-tail)}`;
    }
    blocks.push(`=== 素材 ${i + 1}：${src.title || '未命名素材'} (${src.fileType || src.kind || 'text'}) ===\n${body}`);
  }

  return {
    combinedText: blocks.join('\n\n'),
    sourceCount: list.length,
    totalWords,
    totalChars,
    titles: list.map((s) => s.title || '未命名素材')
  };
}

module.exports = {
  SUPPORTED_EXTENSIONS,
  decodeHtmlEntities,
  normalizeWhitespace,
  countStats,
  extractMarkdownText,
  extractSubtitleText,
  extractReadableHtml,
  assessPdfTextReadability,
  extractPdfText,
  ingestFile,
  fetchUrlSource,
  createTextSource,
  combineSources
};
