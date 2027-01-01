/**
 * 纯端上多格式文档解析模块（运行在手机/平板本地，完全离线零后端依赖）
 * 支持：Word (.docx)、Markdown (.md/.markdown)、纯文本 (.txt，自动识别 UTF-8 / GB18030)
 */
import mammoth from 'mammoth/mammoth.browser.js';
import { marked } from 'marked';
import JSZip from 'jszip';

export const SUPPORTED_EXTS = new Set(['.pdf', '.html', '.htm', '.epub', '.docx', '.md', '.markdown', '.txt']);

export function getDocTypeByName(fileName) {
  const lower = String(fileName || '').toLowerCase();
  if (lower.endsWith('.pdf')) return 'pdf';
  if (lower.endsWith('.html') || lower.endsWith('.htm')) return 'html';
  if (lower.endsWith('.epub')) return 'epub';
  if (lower.endsWith('.docx')) return 'docx';
  if (lower.endsWith('.md') || lower.endsWith('.markdown')) return 'md';
  if (lower.endsWith('.txt')) return 'txt';
  return '';
}

export function stripDocExt(name) {
  return String(name || '').replace(/\.(?:pdf|html|htm|epub|docx|md|markdown|txt)$/i, '');
}

function escapeHtml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function decodeHtmlEntities(str) {
  return String(str || '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/&#(\d+);/g, (_m, n) => String.fromCharCode(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_m, h) => String.fromCharCode(parseInt(h, 16)));
}

export function decodeTextBytes(uint8) {
  if (uint8.length >= 2 && uint8[0] === 0xff && uint8[1] === 0xfe) {
    return new TextDecoder('utf-16le').decode(uint8.subarray(2));
  }
  if (uint8.length >= 2 && uint8[0] === 0xfe && uint8[1] === 0xff) {
    return new TextDecoder('utf-16be').decode(uint8.subarray(2));
  }
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(uint8).replace(/^\uFEFF/, '');
  } catch {
    try {
      return new TextDecoder('gb18030').decode(uint8);
    } catch {
      return new TextDecoder('utf-8').decode(uint8);
    }
  }
}

function paginateBlocks(blocks, targetCharsPerPage = 2000) {
  const pages = [];
  const outline = [];
  let curHtml = [];
  let curParas = [];
  let curChars = 0;

  function flushPage() {
    if (curHtml.length === 0 && curParas.length === 0) return;
    pages.push({
      pageNum: pages.length + 1,
      html: curHtml.join('\n'),
      paragraphs: curParas,
    });
    curHtml = [];
    curParas = [];
    curChars = 0;
  }

  for (const blk of blocks) {
    const blkLen = (blk.plainText || '').length;
    if (
      curParas.length > 0 &&
      ((blk.headingLevel && blk.headingLevel <= 2 && curChars >= targetCharsPerPage * 0.45) ||
        curChars + blkLen > targetCharsPerPage)
    ) {
      flushPage();
    }

    const pageNum = pages.length + 1;
    if (blk.headingTitle) {
      outline.push({
        title: blk.headingTitle,
        page: pageNum,
        level: Math.max(0, Math.min(3, (blk.headingLevel || 1) - 1)),
      });
    }

    if (blk.html) curHtml.push(blk.html);
    if (blk.plainText && blk.plainText.trim()) {
      curParas.push({
        text: blk.plainText.trim(),
        isCode: Boolean(blk.isCode),
      });
      curChars += blkLen;
    }
  }

  flushPage();
  if (pages.length === 0) {
    pages.push({ pageNum: 1, html: '<p>（文档内容为空）</p>', paragraphs: [] });
  }
  return { pages, outline };
}

function mdInlineToPlain(str) {
  return String(str || '')
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/__([^_]+)__/g, '$1')
    .replace(/\*([^*]+)\*/g, '$1')
    .replace(/_([^_]+)_/g, '$1')
    .replace(/~~([^~]+)~~/g, '$1')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function parseMarkdownBytes(arrayBuffer) {
  const rawText = decodeTextBytes(new Uint8Array(arrayBuffer));
  const tokens = marked.lexer(rawText);
  const blocks = [];

  for (const tok of tokens) {
    if (tok.type === 'space' || tok.type === 'hr') continue;
    const html = marked.parser([tok]);

    if (tok.type === 'heading') {
      const plain = mdInlineToPlain(tok.text);
      blocks.push({ html, plainText: plain, headingTitle: plain, headingLevel: tok.depth || 1 });
    } else if (tok.type === 'code') {
      blocks.push({ html, plainText: tok.text || '', isCode: true });
    } else if (tok.type === 'list') {
      const itemsText = (tok.items || []).map((it) => mdInlineToPlain(it.text)).filter(Boolean);
      blocks.push({ html, plainText: itemsText.join('。') });
    } else if (tok.type === 'table') {
      const rows = [];
      if (Array.isArray(tok.header)) rows.push(tok.header.map((c) => mdInlineToPlain(c.text)).join('，'));
      if (Array.isArray(tok.rows)) {
        for (const r of tok.rows) rows.push(r.map((c) => mdInlineToPlain(c.text)).join('，'));
      }
      blocks.push({ html, plainText: rows.filter(Boolean).join('；') });
    } else {
      blocks.push({ html, plainText: mdInlineToPlain(tok.text || tok.raw || '') });
    }
  }

  return { docType: 'md', ...paginateBlocks(blocks) };
}

const TXT_CHAPTER_RE =
  /^(?:第[零一二三四五六七八九十百千万0-9]+[章节回卷篇部讲节集][^\n]{0,40}|(?:Chapter|Section|Part)\s+[0-9IVXivx]+[^\n]{0,50}|[一二三四五六七八九十]+[、.．]\s*[^\n]{1,30})$/i;

export function parseTxtBytes(arrayBuffer) {
  const rawText = decodeTextBytes(new Uint8Array(arrayBuffer));
  const lines = rawText.split(/\r?\n/);
  const blocks = [];

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    const isChapter = line.length <= 55 && TXT_CHAPTER_RE.test(line);
    if (isChapter) {
      blocks.push({
        html: `<h2>${escapeHtml(line)}</h2>`,
        plainText: line,
        headingTitle: line,
        headingLevel: 1,
      });
    } else {
      blocks.push({ html: `<p>${escapeHtml(line)}</p>`, plainText: line });
    }
  }

  return { docType: 'txt', ...paginateBlocks(blocks) };
}

export async function parseDocxBytes(arrayBuffer) {
  const result = await mammoth.convertToHtml({ arrayBuffer });
  const html = result.value || '';
  const blocks = [];

  const blockRe = /<(h[1-6]|p|li|pre|blockquote|tr)\b[^>]*>([\s\S]*?)<\/\1>/gi;
  let match;
  while ((match = blockRe.exec(html)) !== null) {
    const tag = match[1].toLowerCase();
    const innerHtml = match[2];
    const plain = decodeHtmlEntities(innerHtml.replace(/<[^>]+>/g, ' '))
      .replace(/\s+/g, ' ')
      .trim();
    if (!plain) continue;

    if (tag.startsWith('h')) {
      const level = Number(tag.slice(1)) || 1;
      blocks.push({
        html: `<${tag}>${innerHtml}</${tag}>`,
        plainText: plain,
        headingTitle: plain,
        headingLevel: level,
      });
    } else if (tag === 'pre') {
      blocks.push({ html: `<pre>${innerHtml}</pre>`, plainText: plain, isCode: true });
    } else if (tag === 'li') {
      blocks.push({ html: `<p class="doc-li">• ${innerHtml}</p>`, plainText: plain });
    } else if (tag === 'tr') {
      blocks.push({ html: `<p class="doc-row">${plain}</p>`, plainText: plain });
    } else {
      blocks.push({ html: `<${tag}>${innerHtml}</${tag}>`, plainText: plain });
    }
  }

  if (blocks.length === 0) {
    const fallback = await mammoth.extractRawText({ arrayBuffer });
    for (const l of String(fallback.value || '').split(/\r?\n/)) {
      const t = l.trim();
      if (t) blocks.push({ html: `<p>${escapeHtml(t)}</p>`, plainText: t });
    }
  }

  return { docType: 'docx', ...paginateBlocks(blocks) };
}

function resolveZipRelativePath(baseDir, href) {
  const cleanHref = decodeURIComponent(String(href || '').split('#')[0].split('?')[0]);
  const combined = baseDir ? `${baseDir}/${cleanHref}` : cleanHref;
  const parts = combined.split('/');
  const out = [];
  for (const part of parts) {
    if (!part || part === '.') continue;
    if (part === '..') out.pop();
    else out.push(part);
  }
  return out.join('/');
}

export async function parseEpubBytes(arrayBuffer) {
  const zip = await JSZip.loadAsync(arrayBuffer);
  const containerEntry = zip.file('META-INF/container.xml');
  if (!containerEntry) throw new Error('EPUB 缺少 container.xml');
  const containerXml = await containerEntry.async('string');
  const rootMatch = containerXml.match(/full-path=["']([^"']+)["']/i);
  if (!rootMatch) throw new Error('EPUB 无法定位 OPF 清单');

  const opfPath = rootMatch[1];
  const opfDir = opfPath.includes('/') ? opfPath.slice(0, opfPath.lastIndexOf('/')) : '';
  const opfEntry = zip.file(opfPath);
  if (!opfEntry) throw new Error('EPUB OPF 文件不存在');
  const opfXml = await opfEntry.async('string');

  const manifest = new Map();
  const itemRe = /<item\b([^>]+?)\/?\s*>/gi;
  let im;
  while ((im = itemRe.exec(opfXml)) !== null) {
    const attrs = im[1];
    const idM = attrs.match(/\bid=["']([^"']+)["']/i);
    const hrefM = attrs.match(/\bhref=["']([^"']+)["']/i);
    const typeM = attrs.match(/\bmedia-type=["']([^"']+)["']/i);
    if (idM && hrefM) {
      manifest.set(idM[1], {
        href: hrefM[1],
        mediaType: (typeM ? typeM[1] : '').toLowerCase(),
      });
    }
  }

  const spineHrefs = [];
  const spineRe = /<itemref\b([^>]+?)\/?\s*>/gi;
  let sm;
  while ((sm = spineRe.exec(opfXml)) !== null) {
    const idrefM = sm[1].match(/\bidref=["']([^"']+)["']/i);
    if (!idrefM) continue;
    const item = manifest.get(idrefM[1]);
    if (item && (!item.mediaType || item.mediaType.includes('html') || item.mediaType.includes('xml'))) {
      spineHrefs.push(item.href);
    }
  }

  const blocks = [];
  for (const href of spineHrefs) {
    const fullZipPath = resolveZipRelativePath(opfDir, href);
    const entry = zip.file(fullZipPath) || zip.file(decodeURIComponent(fullZipPath));
    if (!entry) continue;
    let rawHtml = await entry.async('string');
    const bodyMatch = rawHtml.match(/<body\b[^>]*>([\s\S]*?)<\/body>/i);
    let body = bodyMatch ? bodyMatch[1] : rawHtml;
    body = body
      .replace(/<!--[\s\S]*?-->/g, '')
      .replace(/<(script|style|svg|noscript)\b[^>]*>[\s\S]*?<\/\1>/gi, '');

    const blockRe = /<(h[1-6]|p|li|pre|blockquote)\b[^>]*>([\s\S]*?)<\/\1>/gi;
    let bm;
    let chapterHasBlock = false;
    while ((bm = blockRe.exec(body)) !== null) {
      const tag = bm[1].toLowerCase();
      const inner = bm[2].replace(/<img\b[^>]*>/gi, '');
      const plain = decodeHtmlEntities(inner.replace(/<[^>]+>/g, ' '))
        .replace(/\s+/g, ' ')
        .trim();
      if (!plain) continue;
      chapterHasBlock = true;
      if (tag.startsWith('h')) {
        const level = Number(tag.slice(1)) || 1;
        blocks.push({
          html: `<${tag}>${escapeHtml(plain)}</${tag}>`,
          plainText: plain,
          headingTitle: plain,
          headingLevel: level,
        });
      } else if (tag === 'pre') {
        blocks.push({ html: `<pre>${escapeHtml(plain)}</pre>`, plainText: plain, isCode: true });
      } else if (tag === 'li') {
        blocks.push({ html: `<p class="doc-li">• ${escapeHtml(plain)}</p>`, plainText: plain });
      } else {
        blocks.push({ html: `<p>${escapeHtml(plain)}</p>`, plainText: plain });
      }
    }

    if (!chapterHasBlock) {
      const fallbackLines = decodeHtmlEntities(body.replace(/<br\s*\/?>/gi, '\n').replace(/<\/div>/gi, '\n').replace(/<[^>]+>/g, ' '))
        .split(/\r?\n/)
        .map((s) => s.replace(/\s+/g, ' ').trim())
        .filter(Boolean);
      for (const l of fallbackLines) {
        blocks.push({ html: `<p>${escapeHtml(l)}</p>`, plainText: l });
      }
    }
  }

  return { docType: 'epub', ...paginateBlocks(blocks) };
}

export function parseHtmlBytes(arrayBuffer) {
  const rawHtml = decodeTextBytes(new Uint8Array(arrayBuffer));
  const blocks = [];
  const titleMatch = rawHtml.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i);
  const docTitle = titleMatch
    ? decodeHtmlEntities(titleMatch[1].replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim()
    : '';

  const bodyMatch = rawHtml.match(/<body\b[^>]*>([\s\S]*?)<\/body>/i);
  let body = bodyMatch ? bodyMatch[1] : rawHtml;

  body = body
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<(head|script|style|svg|canvas|noscript|template)\b[^>]*>[\s\S]*?<\/\1>/gi, ' ');

  body = body.replace(/<tr\b[^>]*>([\s\S]*?)<\/tr>/gi, (_m, rowInner) => {
    const cells = [];
    const cellRe = /<t[hd]\b[^>]*>([\s\S]*?)<\/t[hd]>/gi;
    let cm;
    while ((cm = cellRe.exec(rowInner)) !== null) {
      const txt = decodeHtmlEntities(cm[1].replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
      if (txt) cells.push(txt);
    }
    return cells.length > 0 ? `\n@@BLK_P@@${cells.join(' · ')}\n@@END@@\n` : ' ';
  });

  body = body.replace(/<h([1-6])\b[^>]*>([\s\S]*?)<\/h\1>/gi, (_m, lvl, inner) => {
    const txt = decodeHtmlEntities(inner.replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
    return txt ? `\n@@BLK_H${lvl}@@${txt}\n@@END@@\n` : ' ';
  });
  body = body.replace(/<pre\b[^>]*>([\s\S]*?)<\/pre>/gi, (_m, inner) => {
    const txt = decodeHtmlEntities(inner.replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
    return txt ? `\n@@BLK_PRE@@${txt}\n@@END@@\n` : ' ';
  });

  body = body
    .replace(/<br\s*\/?>/gi, '\n@@END@@\n')
    .replace(/<\/?(?:p|li|div|section|article|header|footer|aside|nav|blockquote|dl|dt|dd|figcaption|summary|details|ul|ol|table|thead|tbody|main)\b[^>]*>/gi, '\n@@END@@\n');

  const rawChunks = body.split(/\n@@END@@\n/);
  let hasH1 = false;
  for (const rawChunk of rawChunks) {
    const trimmed = rawChunk.trim();
    if (!trimmed) continue;

    const hMatch = trimmed.match(/^@@BLK_H([1-6])@@([\s\S]+)$/);
    if (hMatch) {
      const level = Number(hMatch[1]) || 1;
      if (level === 1) hasH1 = true;
      const plain = hMatch[2].trim();
      if (plain) {
        blocks.push({
          html: `<h${level}>${escapeHtml(plain)}</h${level}>`,
          plainText: plain,
          headingTitle: plain,
          headingLevel: level,
        });
      }
      continue;
    }

    const preMatch = trimmed.match(/^@@BLK_PRE@@([\s\S]+)$/);
    if (preMatch) {
      const plain = preMatch[1].trim();
      if (plain) blocks.push({ html: `<pre>${escapeHtml(plain)}</pre>`, plainText: plain, isCode: true });
      continue;
    }

    const pCleaned = trimmed.replace(/^@@BLK_P@@/, '');
    const plain = decodeHtmlEntities(pCleaned.replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
    if (plain) blocks.push({ html: `<p>${escapeHtml(plain)}</p>`, plainText: plain });
  }

  if (docTitle && !hasH1) {
    blocks.unshift({
      html: `<h1>${escapeHtml(docTitle)}</h1>`,
      plainText: docTitle,
      headingTitle: docTitle,
      headingLevel: 1,
    });
  }

  return { docType: 'html', ...paginateBlocks(blocks) };
}
