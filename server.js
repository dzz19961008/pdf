/**
 * ============================================================================
 * server.js — 本地文档语音朗读工具后端核心服务
 * ============================================================================
 *
 * 【核心职责一览】
 * 1. 多格式文档解析器：PDF 流式读取 + Word(.docx) / Markdown(.md) / 纯文本(.txt) 服务端解析与分页
 * 2. 持久化数据管理：自动在 EXE/项目同级创建「历史进度」目录，原子写入 history.json / collections.json / bookmarks.json
 * 3. 原生系统对话框：通过 PowerShell STA 调用 Windows 原生选文件/选文件夹窗口，拿到真实本地路径（不复制占空间）
 * 4. 静态资源服务：开发模式读磁盘 public/；打包为单文件 EXE 后自动从 Node SEA 内嵌内存包直接响应
 * 5. 双语音合成引擎：
 *    - Edge 在线神经语音（@andresaya/edge-tts + LRU 内存缓存 + 异步并发 MP3 导出队列）
 *    - Windows 原生离线语音（常驻 PowerShell Worker：优先 WinRT OneCore，老系统兜底 .NET SAPI）
 * 6. 桌面窗口生命周期：通过 SSE (/api/lifecycle) 感知窗口关闭，窗口全关后自动退出后台进程不残留
 */
import express from 'express';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import zlib from 'node:zlib';
import crypto from 'node:crypto';
import { spawn, execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import sea from 'node:sea';
import mammoth from 'mammoth';
import { marked } from 'marked';
import JSZip from 'jszip';
import { EdgeTTS, EdgeTTSError, Constants } from '@andresaya/edge-tts';
import { generateQrSvg } from './lib/qr-svg.mjs';

const SUPPORTED_DOC_EXTS = new Set(['.pdf', '.docx', '.epub', '.html', '.htm', '.md', '.markdown', '.txt']);

function getDocTypeByPath(filePath) {
  const ext = path.extname(String(filePath || '')).toLowerCase();
  if (ext === '.pdf') return 'pdf';
  if (ext === '.docx') return 'docx';
  if (ext === '.epub') return 'epub';
  if (ext === '.html' || ext === '.htm') return 'html';
  if (ext === '.md' || ext === '.markdown') return 'md';
  if (ext === '.txt') return 'txt';
  return '';
}

function isSupportedDocFile(filePath) {
  return SUPPORTED_DOC_EXTS.has(path.extname(String(filePath || '')).toLowerCase());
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

/**
 * 智能文本编码解码器（专门解决 Windows 上中文 TXT 常见的 GBK/GB18030 乱码问题）
 * 解码优先级：UTF-16 BOM -> 严格 UTF-8（遇到非法字节抛错）-> GB18030 兜底
 */
function decodeTextBuffer(buf) {
  // Handle UTF-16LE / UTF-16BE BOM
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) {
    return new TextDecoder('utf-16le').decode(buf.subarray(2));
  }
  if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) {
    return new TextDecoder('utf-16be').decode(buf.subarray(2));
  }
  // Try strict UTF-8 first
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(buf);
    return text.replace(/^\uFEFF/, '');
  } catch {
    // Fallback to GB18030 for legacy Windows Chinese TXT files
    try {
      return new TextDecoder('gb18030').decode(buf);
    } catch {
      return buf.toString('utf8');
    }
  }
}

/**
 * 统一分页器：把 Word / Markdown / TXT 解析出的结构化内容块按目标字数拆分为“页”
 * - 遇到一/二级标题且当前页已达 45% 字数时主动提前换页，让章节排版更自然
 * - 同步生成 outline 目录数组（{ title, page, level }），供前端左侧目录抽屉直达跳转
 */
function paginateBlocks(blocks, targetCharsPerPage = 2400) {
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
    // Prefer starting a new page before major headings when current page is already substantial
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
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1') // image alt
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1') // link text without raw URL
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

function parseMarkdownFile(filePath) {
  const rawBuf = fs.readFileSync(filePath);
  const rawText = decodeTextBuffer(rawBuf);
  const tokens = marked.lexer(rawText);
  const blocks = [];

  for (const tok of tokens) {
    if (tok.type === 'space' || tok.type === 'hr') continue;
    const html = marked.parser([tok]);

    if (tok.type === 'heading') {
      const plain = mdInlineToPlain(tok.text);
      blocks.push({
        html,
        plainText: plain,
        headingTitle: plain,
        headingLevel: tok.depth || 1,
      });
    } else if (tok.type === 'code') {
      blocks.push({
        html,
        plainText: tok.text || '',
        isCode: true,
      });
    } else if (tok.type === 'list') {
      const itemsText = (tok.items || [])
        .map((it) => mdInlineToPlain(it.text))
        .filter(Boolean);
      blocks.push({
        html,
        plainText: itemsText.join('。'),
      });
    } else if (tok.type === 'table') {
      const rows = [];
      if (Array.isArray(tok.header)) {
        rows.push(tok.header.map((c) => mdInlineToPlain(c.text)).join('，'));
      }
      if (Array.isArray(tok.rows)) {
        for (const r of tok.rows) {
          rows.push(r.map((c) => mdInlineToPlain(c.text)).join('，'));
        }
      }
      blocks.push({
        html,
        plainText: rows.filter(Boolean).join('；'),
      });
    } else {
      const plain = mdInlineToPlain(tok.text || tok.raw || '');
      blocks.push({ html, plainText: plain });
    }
  }

  return { docType: 'md', ...paginateBlocks(blocks, 2400) };
}

const TXT_CHAPTER_RE =
  /^(?:第[零一二三四五六七八九十百千万0-9]+[章节回卷篇部讲节集][^\n]{0,40}|(?:Chapter|Section|Part)\s+[0-9IVXivx]+[^\n]{0,50}|[一二三四五六七八九十]+[、.．]\s*[^\n]{1,30})$/i;

function parseTxtFile(filePath) {
  const rawBuf = fs.readFileSync(filePath);
  const rawText = decodeTextBuffer(rawBuf);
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
      blocks.push({
        html: `<p>${escapeHtml(line)}</p>`,
        plainText: line,
      });
    }
  }

  return { docType: 'txt', ...paginateBlocks(blocks, 2400) };
}

/**
 * 结构化 HTML 语音正文提取器（兼容看板卡片 div 布局、表格、列表、折叠块与常规文章，杜绝父子节点重复朗读）
 */
function parseHtmlContentToBlocks(rawHtml) {
  const blocks = [];
  const titleMatch = rawHtml.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i);
  const docTitle = titleMatch
    ? decodeHtmlEntities(titleMatch[1].replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim()
    : '';

  const bodyMatch = rawHtml.match(/<body\b[^>]*>([\s\S]*?)<\/body>/i);
  let body = bodyMatch ? bodyMatch[1] : rawHtml;

  // Strip comments, head, scripts, styles, SVGs, canvases
  body = body
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<(head|script|style|svg|canvas|noscript|template)\b[^>]*>[\s\S]*?<\/\1>/gi, ' ');

  // Convert table rows <tr> into readable joined cells ("列1 · 列2 · 列3") before generic tag splitting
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

  // Annotate headings & code blocks explicitly so outline & code-skip work seamlessly
  body = body.replace(/<h([1-6])\b[^>]*>([\s\S]*?)<\/h\1>/gi, (_m, lvl, inner) => {
    const txt = decodeHtmlEntities(inner.replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
    return txt ? `\n@@BLK_H${lvl}@@${txt}\n@@END@@\n` : ' ';
  });
  body = body.replace(/<pre\b[^>]*>([\s\S]*?)<\/pre>/gi, (_m, inner) => {
    const txt = decodeHtmlEntities(inner.replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
    return txt ? `\n@@BLK_PRE@@${txt}\n@@END@@\n` : ' ';
  });

  // Split remaining block-level containers (div cards, p, li, section, summary, blockquote, br) into leaf chunks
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
      if (plain) {
        blocks.push({ html: `<pre>${escapeHtml(plain)}</pre>`, plainText: plain, isCode: true });
      }
      continue;
    }

    const pCleaned = trimmed.replace(/^@@BLK_P@@/, '');
    const plain = decodeHtmlEntities(pCleaned.replace(/<[^>]+>/g, ' '))
      .replace(/\s+/g, ' ')
      .trim();
    if (!plain) continue;
    blocks.push({
      html: `<p>${escapeHtml(plain)}</p>`,
      plainText: plain,
    });
  }

  if (docTitle && !hasH1) {
    blocks.unshift({
      html: `<h1>${escapeHtml(docTitle)}</h1>`,
      plainText: docTitle,
      headingTitle: docTitle,
      headingLevel: 1,
    });
  }

  return blocks;
}

function parseHtmlFile(filePath) {
  const rawBuf = fs.readFileSync(filePath);
  const rawHtml = decodeTextBuffer(rawBuf);
  const blocks = parseHtmlContentToBlocks(rawHtml);
  return {
    docType: 'html',
    isLiveHtml: true,
    ...paginateBlocks(blocks, 2400),
  };
}

async function parseDocxFile(filePath) {
  const result = await mammoth.convertToHtml({ path: filePath });
  const html = result.value || '';
  const blocks = [];

  // Extract top-level structural HTML blocks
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
      blocks.push({
        html: `<pre>${innerHtml}</pre>`,
        plainText: plain,
        isCode: true,
      });
    } else if (tag === 'li') {
      blocks.push({
        html: `<p class="doc-li">• ${innerHtml}</p>`,
        plainText: plain,
      });
    } else if (tag === 'tr') {
      blocks.push({
        html: `<p class="doc-row">${plain}</p>`,
        plainText: plain,
      });
    } else {
      blocks.push({
        html: `<${tag}>${innerHtml}</${tag}>`,
        plainText: plain,
      });
    }
  }

  if (blocks.length === 0) {
    const fallback = await mammoth.extractRawText({ path: filePath });
    const lines = String(fallback.value || '').split(/\r?\n/);
    for (const l of lines) {
      const t = l.trim();
      if (t) blocks.push({ html: `<p>${escapeHtml(t)}</p>`, plainText: t });
    }
  }

  return { docType: 'docx', ...paginateBlocks(blocks, 2400) };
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

async function parseEpubFile(filePath) {
  const zip = await JSZip.loadAsync(fs.readFileSync(filePath));
  const containerEntry = zip.file('META-INF/container.xml');
  if (!containerEntry) {
    throw new Error('EPUB 缺少 META-INF/container.xml');
  }
  const containerXml = await containerEntry.async('string');
  const rootMatch = containerXml.match(/full-path=["']([^"']+)["']/i);
  if (!rootMatch) throw new Error('EPUB 无法定位 OPF 清单文件');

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

  return { docType: 'epub', ...paginateBlocks(blocks, 2400) };
}

const isWin = process.platform === 'win32';
const isMac = process.platform === 'darwin';
const isSeaApp = typeof sea?.isSea === 'function' && sea.isSea();
const noBrowserArg = process.argv.includes('--no-browser') || process.argv.includes('--server-only');
const isDesktopExeMode = isSeaApp && !noBrowserArg;

const appDir =
  typeof __dirname !== 'undefined'
    ? __dirname
    : path.dirname(fileURLToPath(import.meta.url));

// Folder next to the EXE (in SEA mode) or project root (in dev mode)
const appHomeDir = isSeaApp ? path.dirname(process.execPath) : appDir;

const fallbackDataDir = isMac
  ? path.join(os.homedir(), 'Library', 'Application Support', 'PDFReaderTTS')
  : path.join(process.env.LOCALAPPDATA || os.tmpdir(), 'PDFReaderTTS');

/**
 * 确定「历史进度」文件夹位置：
 * - Windows：优先创建在 EXE 同级的 `历史进度\` 目录，若目录只读则回退到 %LocalAppData%
 * - macOS：打包成 .app 后优先存放在 `~/Documents/文档语音朗读-历史进度`，方便访达直接查看与备份
 */
function resolveHistoryDir() {
  const preferred =
    isMac && isSeaApp
      ? path.join(os.homedir(), 'Documents', '文档语音朗读-历史进度')
      : path.join(appHomeDir, '历史进度');
  try {
    fs.mkdirSync(preferred, { recursive: true });
    const probe = path.join(preferred, '.write-probe');
    fs.writeFileSync(probe, 'ok');
    fs.unlinkSync(probe);
    return preferred;
  } catch {
    const fallback = path.join(fallbackDataDir, '历史进度');
    fs.mkdirSync(fallback, { recursive: true });
    return fallback;
  }
}

const historyDir = resolveHistoryDir();
const cachePdfDir = path.join(historyDir, '缓存文件');
const historyJsonPath = path.join(historyDir, 'history.json');
const bookmarksJsonPath = path.join(historyDir, 'bookmarks.json');
const collectionsJsonPath = path.join(historyDir, 'collections.json');
const pronunciationJsonPath = path.join(historyDir, 'pronunciation.json');

function logToFile(msg) {
  if (!isSeaApp) return;
  try {
    fs.mkdirSync(fallbackDataDir, { recursive: true });
    fs.appendFileSync(
      path.join(fallbackDataDir, 'app.log'),
      `[${new Date().toISOString()}] ${msg}\n`,
      'utf8'
    );
  } catch {
    // ignore logging failure
  }
}

if (isSeaApp) {
  process.on('uncaughtException', (err) => {
    logToFile(`UncaughtException: ${err?.stack || err}`);
  });
  process.on('unhandledRejection', (err) => {
    logToFile(`UnhandledRejection: ${err?.stack || err}`);
  });
}

// ================= Persistent History & Bookmarks Store =================
function readJsonSafe(filePath, defaultValue) {
  try {
    if (!fs.existsSync(filePath)) return defaultValue;
    const raw = fs.readFileSync(filePath, 'utf8');
    return JSON.parse(raw);
  } catch (err) {
    logToFile(`Failed reading ${filePath}: ${err?.message || err}`);
    return defaultValue;
  }
}

/**
 * 原子写入 JSON：先写入同目录 `.tmp` 临时文件再 rename 覆盖目标文件
 * 防止写入瞬间断电或进程被杀导致 history.json / bookmarks.json 损坏变空
 */
function writeJsonAtomic(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2), 'utf8');
  fs.renameSync(tmpPath, filePath);
}

/**
 * 稳定文档 ID 生成器（基于小写文件名 + 文件大小取 SHA-1 前 14 位）
 * 好处：即使用户把原文件挪到了别的盘，只要重新定位该文件，依然匹配到同一个 docId，进度与书签完好保留
 */
function computeDocId(fileName, fileSize) {
  const hash = crypto
    .createHash('sha1')
    .update(`${String(fileName || '').toLowerCase()}|${Number(fileSize) || 0}`)
    .digest('hex')
    .slice(0, 14);
  return `doc_${hash}`;
}

function normalizeWinPath(p) {
  const resolved = path.resolve(String(p || ''));
  return isWin ? resolved.toLowerCase() : resolved;
}

// In-memory whitelist of paths explicitly picked via Windows OpenFileDialog or saved in history
const authorizedPdfPaths = new Set();
const authorizedHtmlDocs = new Map(); // docId -> absolute html filePath

function registerAuthorizedDoc(docId, filePath) {
  if (!filePath) return;
  authorizedPdfPaths.add(normalizeWinPath(filePath));
  if (docId && getDocTypeByPath(filePath) === 'html') {
    authorizedHtmlDocs.set(docId, path.resolve(filePath));
  }
}

function loadHistoryList() {
  const list = readJsonSafe(historyJsonPath, []);
  if (!Array.isArray(list)) return [];
  for (const item of list) {
    if (item?.filePath) {
      registerAuthorizedDoc(item.docId, item.filePath);
    }
  }
  return list;
}

function saveHistoryList(list) {
  writeJsonAtomic(historyJsonPath, list);
}

function loadBookmarksMap() {
  const obj = readJsonSafe(bookmarksJsonPath, {});
  return obj && typeof obj === 'object' && !Array.isArray(obj) ? obj : {};
}

function saveBookmarksMap(mapObj) {
  writeJsonAtomic(bookmarksJsonPath, mapObj);
}

function loadCollectionsList() {
  const list = readJsonSafe(collectionsJsonPath, []);
  return Array.isArray(list) ? list : [];
}

function saveCollectionsList(list) {
  writeJsonAtomic(collectionsJsonPath, list);
}

function ensureCollectionByName(collections, rawName) {
  const name = String(rawName || '').trim() || '未命名合集';
  const existing = collections.find((c) => c.name.toLowerCase() === name.toLowerCase());
  if (existing) return existing;
  const created = {
    id: `col_${crypto.randomBytes(6).toString('hex')}`,
    name,
    createdAt: Date.now(),
  };
  collections.push(created);
  return created;
}

// Seed authorized paths on startup
loadHistoryList();

// ================= Windows Native Open File & Folder Dialogs (Foreground Modal) =================
const NATIVE_DIALOG_CS = `
using System;
using System.Runtime.InteropServices;
using System.Windows.Forms;

public class NativeDialogHelper {
    [DllImport("user32.dll")]
    public static extern IntPtr GetForegroundWindow();

    public class FgOwner : IWin32Window {
        public IntPtr Handle { get; private set; }
        public FgOwner(IntPtr hwnd) { Handle = hwnd; }
    }

    [ComImport, Guid("DC1C5A9C-E88A-4dde-A5A1-60F82A20AEF7")]
    private class FileOpenDialogCom {}

    [ComImport, Guid("42f85136-db7e-439c-85f1-e4075d135fc8"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IFileOpenDialog {
        [PreserveSig] int Show(IntPtr parent);
        void SetFileTypes();
        void SetFileTypeIndex();
        void GetFileTypeIndex();
        void Advise();
        void Unadvise();
        void SetOptions(uint fos);
        void GetOptions(out uint fos);
        void SetDefaultFolder(IShellItem psi);
        void SetFolder(IShellItem psi);
        void GetFolder(out IShellItem psi);
        void GetCurrentSelection(out IShellItem psi);
        void SetFileName([MarshalAs(UnmanagedType.LPWStr)] string pszName);
        void GetFileName([MarshalAs(UnmanagedType.LPWStr)] out string pszName);
        void SetTitle([MarshalAs(UnmanagedType.LPWStr)] string pszTitle);
        void SetOkButtonLabel([MarshalAs(UnmanagedType.LPWStr)] string pszText);
        void SetFileNameLabel([MarshalAs(UnmanagedType.LPWStr)] string pszLabel);
        void GetResult(out IShellItem ppsi);
    }

    [ComImport, Guid("43826D1E-E718-42EE-BC55-A1E261C37BFE"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    private interface IShellItem {
        void BindToHandler();
        void GetParent();
        void GetDisplayName(uint sigdnName, [MarshalAs(UnmanagedType.LPWStr)] out string ppszName);
    }

    public static string PickFolder(string title) {
        IntPtr parent = GetForegroundWindow();
        try {
            var dlg = (IFileOpenDialog)new FileOpenDialogCom();
            uint opts;
            dlg.GetOptions(out opts);
            // FOS_PICKFOLDERS (0x20) | FOS_FORCEFILESYSTEM (0x40) | FOS_PATHMUSTEXIST (0x800)
            dlg.SetOptions(opts | 0x20 | 0x40 | 0x800);
            if (!string.IsNullOrEmpty(title)) dlg.SetTitle(title);
            int hr = dlg.Show(parent);
            if (hr == 0) {
                IShellItem item;
                dlg.GetResult(out item);
                string path;
                item.GetDisplayName(0x80058000, out path);
                return path;
            }
            return "";
        } catch {
            using (var fb = new FolderBrowserDialog()) {
                fb.Description = title;
                fb.ShowNewFolderButton = false;
                if (fb.ShowDialog(new FgOwner(parent)) == DialogResult.OK) {
                    return fb.SelectedPath;
                }
                return "";
            }
        }
    }

    public static string PickFile(string title, string filter) {
        IntPtr parent = GetForegroundWindow();
        using (var dlg = new OpenFileDialog()) {
            dlg.Title = title;
            dlg.Filter = filter;
            dlg.Multiselect = false;
            dlg.RestoreDirectory = true;
            if (dlg.ShowDialog(new FgOwner(parent)) == DialogResult.OK) {
                return dlg.FileName;
            }
        }
        return "";
    }
}
`.trim();

/**
 * 调用 Windows 10/11 现代资源管理器样式文件夹选择框（IFileOpenDialog + FOS_PICKFOLDERS）
 * 通过 GetForegroundWindow() 把当前前台软件窗口设为模态父窗口，确保弹窗 100% 置顶不躲在窗口后面
 */
function openNativeFolderDialog(description = '选择包含文档的文件夹') {
  if (isMac) {
    return new Promise((resolve, reject) => {
      const safeDesc = String(description).replace(/\\/g, '\\\\').replace(/"/g, '\\"');
      const script = `POSIX path of (choose folder with prompt "${safeDesc}")`;
      execFile('osascript', ['-e', script], { timeout: 10 * 60 * 1000 }, (err, stdout, stderr) => {
        if (err) {
          const msg = `${err.message || ''} ${stderr || ''}`;
          if (msg.includes('-128') || /cancel/i.test(msg)) return resolve(null);
          return reject(err);
        }
        const selected = String(stdout || '').trim().replace(/\/+$/, '');
        resolve(selected || null);
      });
    });
  }
  return new Promise((resolve, reject) => {
    const safeDesc = String(description).replace(/'/g, "''");
    const psScript = `
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
Add-Type -ReferencedAssemblies System.Windows.Forms -TypeDefinition @'
${NATIVE_DIALOG_CS}
'@
$res = [NativeDialogHelper]::PickFolder('${safeDesc}')
if ($res) { [Console]::Out.Write($res) }
`.trim();

    const encoded = Buffer.from(psScript, 'utf16le').toString('base64');
    execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-STA', '-WindowStyle', 'Hidden', '-EncodedCommand', encoded],
      { windowsHide: true, maxBuffer: 1024 * 1024, timeout: 10 * 60 * 1000 },
      (err, stdout) => {
        if (err) return reject(err);
        const selectedPath = String(stdout || '').trim();
        resolve(selectedPath || null);
      }
    );
  });
}

const IGNORED_SCAN_DIRS = new Set([
  'node_modules',
  '.git',
  '__macosx',
  '$recycle.bin',
  'system volume information',
]);

function isAuxiliaryScanDir(dirName) {
  const lower = dirName.toLowerCase();
  if (IGNORED_SCAN_DIRS.has(lower)) return true;
  // Skip browser "Save Webpage, Complete" companion asset folders (e.g. Page_files / Page.files)
  if (lower.endsWith('_files') || lower.endsWith('.files')) return true;
  return false;
}

function isBackupOrResourceForkFile(fileName) {
  const lower = fileName.toLowerCase();
  if (lower.startsWith('._')) return true;
  if (/\.backup(?:[-_.]|$)/i.test(lower)) return true;
  return false;
}

function scanFolderForPdfs(rootDir, maxFiles = 2000) {
  const rootName = path.basename(rootDir) || rootDir;
  const files = [];
  const groupCounts = new Map();

  function walk(currentDir, depth) {
    if (files.length >= maxFiles || depth > 8) return;
    let entries;
    try {
      entries = fs.readdirSync(currentDir, { withFileTypes: true });
    } catch {
      return;
    }

    for (const entry of entries) {
      if (files.length >= maxFiles) break;
      const fullPath = path.join(currentDir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name.startsWith('.') || isAuxiliaryScanDir(entry.name)) {
          continue;
        }
        walk(fullPath, depth + 1);
      } else if (entry.isFile() && !isBackupOrResourceForkFile(entry.name) && isSupportedDocFile(entry.name)) {
        try {
          const stat = fs.statSync(fullPath);
          const relDir = path.relative(rootDir, currentDir);
          const groupName = relDir ? path.basename(currentDir) : rootName;
          const docId = computeDocId(entry.name, stat.size);
          registerAuthorizedDoc(docId, fullPath);

          files.push({
            docId,
            fileName: entry.name,
            filePath: fullPath,
            docType: getDocTypeByPath(entry.name),
            fileSize: stat.size,
            mtimeMs: stat.mtimeMs,
            folderGroupName: groupName,
          });
          groupCounts.set(groupName, (groupCounts.get(groupName) || 0) + 1);
        } catch {
          // skip unreadable file
        }
      }
    }
  }

  walk(rootDir, 0);

  const groups = Array.from(groupCounts.entries())
    .map(([name, count]) => ({ name, count }))
    .sort((a, b) => a.name.localeCompare(b.name, 'zh-CN', { numeric: true }));

  return { rootName, files, groups };
}
function openNativePdfDialog(title = '选择要朗读的文档') {
  if (isMac) {
    return new Promise((resolve, reject) => {
      const safeTitle = String(title).replace(/\\/g, '\\\\').replace(/"/g, '\\"');
      const script = `POSIX path of (choose file with prompt "${safeTitle}（支持 PDF / HTML / EPUB / Word / Markdown / TXT）")`;
      execFile('osascript', ['-e', script], { timeout: 10 * 60 * 1000 }, (err, stdout, stderr) => {
        if (err) {
          const msg = `${err.message || ''} ${stderr || ''}`;
          if (msg.includes('-128') || /cancel/i.test(msg)) return resolve(null);
          return reject(err);
        }
        const selected = String(stdout || '').trim();
        resolve(selected || null);
      });
    });
  }
  return new Promise((resolve, reject) => {
    const safeTitle = String(title).replace(/'/g, "''");
    const filter =
      '支持的文档 (*.pdf;*.html;*.htm;*.epub;*.docx;*.md;*.txt)|*.pdf;*.html;*.htm;*.epub;*.docx;*.md;*.markdown;*.txt|HTML 交互网页/看板 (*.html;*.htm)|*.html;*.htm|PDF 文档 (*.pdf)|*.pdf|EPUB 电子书 (*.epub)|*.epub|Word 文档 (*.docx)|*.docx|Markdown / 文本 (*.md;*.txt)|*.md;*.markdown;*.txt|所有文件 (*.*)|*.*';
    const psScript = `
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
Add-Type -ReferencedAssemblies System.Windows.Forms -TypeDefinition @'
${NATIVE_DIALOG_CS}
'@
$res = [NativeDialogHelper]::PickFile('${safeTitle}', '${filter}')
if ($res) { [Console]::Out.Write($res) }
`.trim();

    const encoded = Buffer.from(psScript, 'utf16le').toString('base64');
    execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-STA', '-WindowStyle', 'Hidden', '-EncodedCommand', encoded],
      { windowsHide: true, maxBuffer: 1024 * 1024, timeout: 10 * 60 * 1000 },
      (err, stdout) => {
        if (err) {
          return reject(err);
        }
        const selectedPath = String(stdout || '').trim();
        resolve(selectedPath || null);
      }
    );
  });
}

// ================= Embedded Assets Loader (for SEA EXE) =================
function loadEmbeddedAssets() {
  if (!isSeaApp) return null;
  try {
    const gzRaw = sea.getRawAsset('assets.gz');
    const pack = zlib.gunzipSync(Buffer.from(gzRaw));
    const headerLen = pack.readUInt32BE(0);
    const headerJson = pack.subarray(4, 4 + headerLen).toString('utf8');
    const manifest = JSON.parse(headerJson);
    const bodyStart = 4 + headerLen;

    const map = new Map();
    for (const [routePath, meta] of Object.entries(manifest)) {
      const slice = pack.subarray(bodyStart + meta.offset, bodyStart + meta.offset + meta.length);
      map.set(routePath, { buffer: slice, mime: meta.mime });
    }
    return map;
  } catch (err) {
    logToFile(`Failed to load embedded assets: ${err?.stack || err}`);
    return null;
  }
}

const embeddedAssets = loadEmbeddedAssets();

const app = express();
const DEFAULT_PORT = Number(process.env.PORT) || 3456;

app.use(express.json({ limit: '15mb' }));
app.use(express.text({ type: 'text/plain', limit: '2mb' }));

// Static assets: served from embedded memory pack inside EXE, or from disk in dev mode
if (embeddedAssets) {
  app.use((req, res, next) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') return next();
    const reqPath = req.path === '/' ? '/index.html' : req.path;
    const asset = embeddedAssets.get(reqPath);
    if (!asset) return next();
    res.setHeader('Content-Type', asset.mime);
    res.setHeader('Content-Length', asset.buffer.length);
    if (reqPath.startsWith('/pdfjs/')) {
      res.setHeader('Cache-Control', 'public, max-age=86400');
    } else {
      res.setHeader('Cache-Control', 'no-cache');
    }
    if (req.method === 'HEAD') return res.end();
    return res.send(asset.buffer);
  });
} else {
  app.use(express.static(path.join(appDir, 'public')));
  app.use('/pdfjs/build', express.static(path.join(appDir, 'node_modules/pdfjs-dist/build')));
  app.use('/pdfjs/cmaps', express.static(path.join(appDir, 'node_modules/pdfjs-dist/cmaps')));
  app.use('/pdfjs/standard_fonts', express.static(path.join(appDir, 'node_modules/pdfjs-dist/standard_fonts')));
}

// ================= Live Interactive HTML Sandbox & Relative Asset Server =================
const WEB_ASSET_MIMES = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.cjs': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.ico': 'image/x-icon',
  '.bmp': 'image/bmp',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.eot': 'application/vnd.ms-fontobject',
  '.wasm': 'application/wasm',
  '.xml': 'application/xml; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.csv': 'text/csv; charset=utf-8',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.m4a': 'audio/mp4',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.pdf': 'application/pdf',
};

function getWebAssetMime(filePath) {
  return WEB_ASSET_MIMES[path.extname(filePath).toLowerCase()] || 'application/octet-stream';
}

function resolveAuthorizedHtmlFilePath(docId) {
  if (!docId) return '';
  if (authorizedHtmlDocs.has(docId)) {
    const p = authorizedHtmlDocs.get(docId);
    if (p && fs.existsSync(p)) return p;
  }
  const list = loadHistoryList();
  const entry = list.find((it) => it.docId === docId);
  if (entry?.filePath && getDocTypeByPath(entry.filePath) === 'html' && fs.existsSync(entry.filePath)) {
    authorizedHtmlDocs.set(docId, path.resolve(entry.filePath));
    return path.resolve(entry.filePath);
  }
  return '';
}

function isBroadSystemDirectory(dirPath) {
  const norm = normalizeWinPath(dirPath).replace(/[\\/]+$/, '');
  if (!norm) return true;
  // Drive root like "c:" or "/"
  if (/^[a-z]:$/i.test(norm) || norm === '') return true;
  const home = normalizeWinPath(os.homedir()).replace(/[\\/]+$/, '');
  if (norm === home || norm === normalizeWinPath(path.dirname(os.homedir())).replace(/[\\/]+$/, '')) return true;
  const baseName = path.basename(norm).toLowerCase();
  if (norm === normalizeWinPath(path.join(os.homedir(), 'desktop')).replace(/[\\/]+$/, '') || baseName === 'desktop' || baseName === '桌面' || baseName === 'downloads' || baseName === 'documents') {
    if (normalizeWinPath(path.dirname(norm)).replace(/[\\/]+$/, '') === home || /^[a-z]:$/i.test(normalizeWinPath(path.dirname(norm)).replace(/[\\/]+$/, ''))) {
      return true;
    }
  }
  return false;
}

function getAllowedHtmlRootDirs(htmlFilePath) {
  const htmlDir = path.dirname(path.resolve(htmlFilePath));
  const parentDir = path.dirname(htmlDir);
  // Never expose cache dir's parent
  if (normalizeWinPath(htmlDir) === normalizeWinPath(cachePdfDir)) {
    return { htmlDir, allowedBoundary: htmlDir };
  }
  // Allow 1-level-up sibling assets (../assets, ../html) only when parentDir is a project folder, never Desktop/Home/Drive root
  const allowParent = parentDir && parentDir !== htmlDir && !isBroadSystemDirectory(parentDir);
  return { htmlDir, allowedBoundary: allowParent ? parentDir : htmlDir };
}

function isPathInsideDir(targetPath, dirPath) {
  const normTarget = normalizeWinPath(targetPath);
  const normDir = normalizeWinPath(dirPath).replace(/[\\/]+$/, '');
  return normTarget === normDir || normTarget.startsWith(normDir + path.sep);
}

function sanitizeHtmlForLivePreview(rawHtml) {
  // Strip stale exported <base href="file:///..."> tags that would block relative assets over http://127.0.0.1
  return rawHtml.replace(/<base\b[^>]*\bhref\s*=\s*["']file:\/\/\/[^"']*["'][^>]*>/gi, '');
}

function serveHtmlSandboxAsset(res, targetFile) {
  if (!fs.existsSync(targetFile) || !fs.statSync(targetFile).isFile()) {
    return res.status(404).end();
  }
  const ext = path.extname(targetFile).toLowerCase();
  const mime = getWebAssetMime(targetFile);
  res.setHeader('Content-Type', mime);
  res.setHeader('Cache-Control', 'no-cache');

  if (ext === '.html' || ext === '.htm') {
    const rawHtml = decodeTextBuffer(fs.readFileSync(targetFile));
    return res.send(sanitizeHtmlForLivePreview(rawHtml));
  }
  const stream = fs.createReadStream(targetFile);
  stream.on('error', () => {
    if (!res.headersSent) res.status(500).end();
  });
  return stream.pipe(res);
}

// Mount URL: /api/html-view/:docId/__dir__/<entryFileName>
// - "./foo.html" resolves to /api/html-view/:docId/__dir__/foo.html -> <htmlDir>/foo.html
// - "../assets/a.png" resolves to /api/html-view/:docId/assets/a.png -> <parentDir>/assets/a.png (when parentDir is a safe project folder)
app.get('/api/html-view/:docId/*', (req, res) => {
  const entryHtmlPath = resolveAuthorizedHtmlFilePath(req.params.docId);
  if (!entryHtmlPath) {
    return res.status(403).send('未授权的 HTML 预览路径');
  }
  const { htmlDir, allowedBoundary } = getAllowedHtmlRootDirs(entryHtmlPath);
  const subRaw = decodeURIComponent(req.params[0] || '');

  let candidate;
  if (subRaw === '__dir__' || subRaw === '__dir__/') {
    candidate = entryHtmlPath;
  } else if (subRaw.startsWith('__dir__/')) {
    candidate = path.resolve(htmlDir, subRaw.slice('__dir__/'.length));
  } else {
    candidate = path.resolve(allowedBoundary, subRaw);
  }

  if (!isPathInsideDir(candidate, allowedBoundary)) {
    return res.status(403).send('越界资源访问已拦截');
  }
  return serveHtmlSandboxAsset(res, candidate);
});

// Referer-based fallback for Vite / React / Vue / Axure root-relative assets (e.g. src="/assets/index-xxx.js")
app.use((req, res, next) => {
  if (req.method !== 'GET' && req.method !== 'HEAD') return next();
  if (req.path.startsWith('/api/') || req.path.startsWith('/pdfjs/') || req.path === '/' || req.path === '/index.html' || req.path === '/app.js' || req.path === '/styles.css') {
    return next();
  }
  const referer = String(req.headers.referer || '');
  const m = referer.match(/\/api\/html-view\/([^/?#]+)\//);
  if (!m) return next();
  const docId = decodeURIComponent(m[1]);
  const entryHtmlPath = resolveAuthorizedHtmlFilePath(docId);
  if (!entryHtmlPath) return next();

  const { htmlDir, allowedBoundary } = getAllowedHtmlRootDirs(entryHtmlPath);
  const relReq = decodeURIComponent(req.path).replace(/^\/+/, '');
  const candidateInHtmlDir = path.resolve(htmlDir, relReq);
  if (isPathInsideDir(candidateInHtmlDir, allowedBoundary) && fs.existsSync(candidateInHtmlDir) && fs.statSync(candidateInHtmlDir).isFile()) {
    return serveHtmlSandboxAsset(res, candidateInHtmlDir);
  }
  const candidateInParent = path.resolve(allowedBoundary, relReq);
  if (isPathInsideDir(candidateInParent, allowedBoundary) && fs.existsSync(candidateInParent) && fs.statSync(candidateInParent).isFile()) {
    return serveHtmlSandboxAsset(res, candidateInParent);
  }
  return next();
});

// ================= Desktop Window Lifecycle (SSE) =================
let activeClients = 0;
let hasEverConnected = false;
let shutdownTimer = null;
let serverRef = null;
const sseClients = new Set();

function broadcastSseEvent(eventName, payload) {
  const frame = `event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`;
  for (const res of sseClients) {
    try {
      if (!res.writableEnded) res.write(frame);
    } catch {}
  }
}

function scheduleShutdown(delayMs) {
  if (!isDesktopExeMode) return;
  clearTimeout(shutdownTimer);
  shutdownTimer = setTimeout(() => {
    if (activeClients <= 0) {
      logToFile('No active desktop window clients; shutting down cleanly.');
      if (serverRef) {
        serverRef.close(() => process.exit(0));
        setTimeout(() => process.exit(0), 1000).unref();
      } else {
        process.exit(0);
      }
    }
  }, delayMs);
}

app.get('/api/lifecycle', (req, res) => {
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders?.();
  res.write(': connected\n\n');

  sseClients.add(res);
  activeClients += 1;
  hasEverConnected = true;
  clearTimeout(shutdownTimer);

  const heartbeat = setInterval(() => {
    if (!res.writableEnded) {
      res.write(': ping\n\n');
    }
  }, 15000);

  req.on('close', () => {
    clearInterval(heartbeat);
    sseClients.delete(res);
    activeClients = Math.max(0, activeClients - 1);
    if (activeClients === 0 && hasEverConnected) {
      scheduleShutdown(3500);
    }
  });
});

// ================= History, Native File Dialog & Bookmarks APIs =================
app.post('/api/dialog/open-pdf', async (req, res) => {
  try {
    const title = req.body?.title || '选择要朗读的 PDF 文件';
    const selectedPath = await openNativePdfDialog(title);
    if (!selectedPath) {
      return res.json({ cancelled: true });
    }
    if (!fs.existsSync(selectedPath)) {
      return res.status(404).json({ error: '所选文件不存在' });
    }
    const stat = fs.statSync(selectedPath);
    const fileName = path.basename(selectedPath);
    const docId = computeDocId(fileName, stat.size);

    registerAuthorizedDoc(docId, selectedPath);

    res.json({
      cancelled: false,
      docId,
      fileName,
      filePath: selectedPath,
      docType: getDocTypeByPath(selectedPath),
      fileSize: stat.size,
      mtimeMs: stat.mtimeMs,
    });
  } catch (err) {
    res.status(500).json({
      error: '无法打开系统文件选择框',
      detail: err?.message || String(err),
    });
  }
});

/**
 * 路径白名单安全校验：
 * /api/local-doc 和 /api/local-pdf 只允许读取：
 *   1) 用户通过原生弹窗选过或已登记在 history.json 中的路径
 *   2) 拖拽上传至「历史进度/缓存文件」中的副本
 * 绝不允许任意路径参数直接读取系统敏感文件（未授权返回 403）
 */
function resolveAuthorizedLocalDocPath(req) {
  const { docId, filePath: queryPath } = req.query;
  let targetPath = '';

  if (queryPath && typeof queryPath === 'string') {
    if (authorizedPdfPaths.has(normalizeWinPath(queryPath))) {
      targetPath = queryPath;
    }
  }

  if (!targetPath && docId && typeof docId === 'string') {
    const list = loadHistoryList();
    const entry = list.find((item) => item.docId === docId);
    if (entry?.filePath) {
      targetPath = entry.filePath;
    }
  }
  return targetPath;
}

app.get('/api/local-pdf', (req, res) => {
  const targetPath = resolveAuthorizedLocalDocPath(req);
  if (!targetPath) {
    return res.status(403).json({ error: 'UNAUTHORIZED_PATH', message: '未授权的文件路径' });
  }
  if (!fs.existsSync(targetPath)) {
    return res.status(404).json({
      error: 'FILE_NOT_FOUND',
      filePath: targetPath,
      message: '原文档文件已被移动或删除',
    });
  }

  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Cache-Control', 'no-store');
  const stream = fs.createReadStream(targetPath);
  stream.on('error', () => {
    if (!res.headersSent) {
      res.status(500).json({ error: 'READ_FAILED', message: '读取本地 PDF 失败' });
    }
  });
  stream.pipe(res);
});

app.get('/api/local-doc', async (req, res) => {
  const targetPath = resolveAuthorizedLocalDocPath(req);
  if (!targetPath) {
    return res.status(403).json({ error: 'UNAUTHORIZED_PATH', message: '未授权的文件路径' });
  }
  if (!fs.existsSync(targetPath)) {
    return res.status(404).json({
      error: 'FILE_NOT_FOUND',
      filePath: targetPath,
      message: '原文档文件已被移动或删除',
    });
  }

  const docType = getDocTypeByPath(targetPath);
  if (docType === 'pdf') {
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Cache-Control', 'no-store');
    const stream = fs.createReadStream(targetPath);
    stream.on('error', () => {
      if (!res.headersSent) {
        res.status(500).json({ error: 'READ_FAILED', message: '读取本地 PDF 失败' });
      }
    });
    return stream.pipe(res);
  }

  try {
    let parsed;
    if (docType === 'docx') {
      parsed = await parseDocxFile(targetPath);
    } else if (docType === 'epub') {
      parsed = await parseEpubFile(targetPath);
    } else if (docType === 'html') {
      const resolvedId = String(req.query.docId || '') || computeDocId(path.basename(targetPath), fs.statSync(targetPath).size);
      registerAuthorizedDoc(resolvedId, targetPath);
      parsed = {
        ...parseHtmlFile(targetPath),
        livePreviewUrl: `/api/html-view/${encodeURIComponent(resolvedId)}/__dir__/${encodeURIComponent(path.basename(targetPath))}`,
      };
    } else if (docType === 'md') {
      parsed = parseMarkdownFile(targetPath);
    } else if (docType === 'txt') {
      parsed = parseTxtFile(targetPath);
    } else {
      return res.status(400).json({ error: 'UNSUPPORTED_FORMAT', message: '暂不支持此文件格式（支持 PDF / HTML / EPUB / DOCX / MD / TXT）' });
    }

    res.setHeader('Cache-Control', 'no-store');
    return res.json(parsed);
  } catch (err) {
    return res.status(500).json({
      error: 'PARSE_FAILED',
      message: `解析 ${docType.toUpperCase()} 文档失败`,
      detail: err?.message || String(err),
    });
  }
});

// Fallback cache upload when user drags & drops a document into the window
app.post(
  '/api/history/upload-cache',
  express.raw({ type: '*/*', limit: '250mb' }),
  (req, res) => {
    try {
      const buf = req.body;
      if (!Buffer.isBuffer(buf) || buf.length === 0) {
        return res.status(400).json({ error: '无效的文档数据' });
      }
      const rawName = decodeURIComponent(String(req.headers['x-file-name'] || 'document.pdf'));
      const fileName = path.basename(rawName) || 'document.pdf';
      const ext = path.extname(fileName).toLowerCase() || '.pdf';
      if (!SUPPORTED_DOC_EXTS.has(ext)) {
        return res.status(400).json({ error: '暂不支持此格式，支持 PDF / HTML / EPUB / DOCX / MD / TXT' });
      }
      const docId = computeDocId(fileName, buf.length);

      fs.mkdirSync(cachePdfDir, { recursive: true });
      const cachedPath = path.join(cachePdfDir, `${docId}${ext}`);
      fs.writeFileSync(cachedPath, buf);
      registerAuthorizedDoc(docId, cachedPath);

      res.json({
        docId,
        fileName,
        filePath: cachedPath,
        docType: getDocTypeByPath(fileName),
        fileSize: buf.length,
        isCachedCopy: true,
      });
    } catch (err) {
      res.status(500).json({ error: '缓存拖拽文件失败', detail: err?.message || String(err) });
    }
  }
);

app.post('/api/dialog/open-folder', async (req, res) => {
  try {
    const description = req.body?.description || '选择包含 PDF 文档的文件夹';
    const selectedFolder = await openNativeFolderDialog(description);
    if (!selectedFolder) {
      return res.json({ cancelled: true });
    }
    if (!fs.existsSync(selectedFolder)) {
      return res.status(404).json({ error: '所选文件夹不存在' });
    }
    const scan = scanFolderForPdfs(selectedFolder);
    res.json({
      cancelled: false,
      folderPath: selectedFolder,
      folderName: scan.rootName,
      totalFiles: scan.files.length,
      groups: scan.groups,
      files: scan.files,
    });
  } catch (err) {
    res.status(500).json({
      error: '无法打开文件夹选择框',
      detail: err?.message || String(err),
    });
  }
});

// ================= Collections & Folder Batch Import APIs =================
app.get('/api/collections', (_req, res) => {
  const collections = loadCollectionsList();
  const history = loadHistoryList();
  const counts = new Map();
  for (const item of history) {
    const cid = item.collectionId || '';
    if (cid) counts.set(cid, (counts.get(cid) || 0) + 1);
  }
  const enriched = collections.map((c) => ({
    ...c,
    bookCount: counts.get(c.id) || 0,
  }));
  res.json({ collections: enriched });
});

app.post('/api/collections', (req, res) => {
  try {
    const name = String(req.body?.name || '').trim();
    if (!name) return res.status(400).json({ error: '请输入合集名称' });
    const collections = loadCollectionsList();
    const col = ensureCollectionByName(collections, name);
    saveCollectionsList(collections);
    res.json({ ok: true, collection: col });
  } catch (err) {
    res.status(500).json({ error: '创建合集失败', detail: err?.message || String(err) });
  }
});

app.patch('/api/collections/:id', (req, res) => {
  try {
    const name = String(req.body?.name || '').trim();
    if (!name) return res.status(400).json({ error: '合集名称不能为空' });
    const collections = loadCollectionsList();
    const col = collections.find((c) => c.id === req.params.id);
    if (!col) return res.status(404).json({ error: '合集不存在' });
    col.name = name;
    saveCollectionsList(collections);
    res.json({ ok: true, collection: col });
  } catch (err) {
    res.status(500).json({ error: '重命名合集失败', detail: err?.message || String(err) });
  }
});

app.delete('/api/collections/:id', (req, res) => {
  try {
    const { id } = req.params;
    const collections = loadCollectionsList().filter((c) => c.id !== id);
    saveCollectionsList(collections);

    // Keep all book progress records intact; simply clear their collectionId
    const history = loadHistoryList();
    let changed = false;
    for (const item of history) {
      if (item.collectionId === id) {
        item.collectionId = '';
        changed = true;
      }
    }
    if (changed) saveHistoryList(history);

    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: '删除合集失败', detail: err?.message || String(err) });
  }
});

app.post('/api/history/import-folder', (req, res) => {
  try {
    const {
      mode = 'single', // 'by-folder' | 'single'
      files = [],
      targetCollectionId = '',
      newCollectionName = '',
      folderPath = '',
    } = req.body || {};

    // Allow passing either pre-scanned files or a folderPath directly
    let importFiles = Array.isArray(files) ? files : [];
    if (importFiles.length === 0 && folderPath && fs.existsSync(folderPath)) {
      importFiles = scanFolderForPdfs(folderPath).files;
    }

    if (importFiles.length === 0) {
      return res.status(400).json({ error: '该文件夹中没有找到 PDF 文件' });
    }

    const collections = loadCollectionsList();
    const history = loadHistoryList();
    const historyById = new Map(history.map((item) => [item.docId, item]));
    const now = Date.now();

    let fixedCollectionId = '';
    if (mode === 'single') {
      if (targetCollectionId === '__none__') {
        fixedCollectionId = '';
      } else if (targetCollectionId) {
        const found = collections.find((c) => c.id === targetCollectionId);
        fixedCollectionId = found ? found.id : '';
      } else {
        const col = ensureCollectionByName(collections, newCollectionName || '导入的书架');
        fixedCollectionId = col.id;
      }
    }

    let addedCount = 0;
    let updatedCount = 0;
    const touchedCollections = new Set();

    for (let i = 0; i < importFiles.length; i++) {
      const f = importFiles[i];
      if (!f?.filePath || !f?.fileName) continue;
      const docId = f.docId || computeDocId(f.fileName, f.fileSize || 0);

      let colId = fixedCollectionId;
      if (mode === 'by-folder') {
        const col = ensureCollectionByName(collections, f.folderGroupName || '未命名文件夹');
        colId = col.id;
      }
      if (colId) touchedCollections.add(colId);

      authorizedPdfPaths.add(normalizeWinPath(f.filePath));

      const existing = historyById.get(docId);
      if (existing) {
        existing.filePath = f.filePath;
        existing.fileName = f.fileName;
        existing.isCachedCopy = false;
        existing.fileSize = Number(f.fileSize || existing.fileSize || 0);
        existing.fileMtimeMs = Number(f.mtimeMs || existing.fileMtimeMs || 0);
        existing.collectionId = colId;
        if (!existing.addedAt) existing.addedAt = now - i;
        updatedCount += 1;
      } else {
        const entry = {
          docId,
          fileName: f.fileName,
          filePath: f.filePath,
          isCachedCopy: false,
          fileSize: Number(f.fileSize || 0),
          fileMtimeMs: Number(f.mtimeMs || 0),
          collectionId: colId,
          totalPages: 0,
          currentPage: 1,
          sentenceIndex: 0,
          sentencePreview: '',
          totalCjk: 0,
          totalWords: 0,
          totalSentences: 0,
          remainingCjk: 0,
          remainingWords: 0,
          remainingSentences: 0,
          addedAt: now - i,
          lastOpenedAt: 0,
        };
        history.push(entry);
        historyById.set(docId, entry);
        addedCount += 1;
      }
    }

    saveCollectionsList(collections);
    saveHistoryList(history);

    res.json({
      ok: true,
      addedCount,
      updatedCount,
      totalImported: addedCount + updatedCount,
      collectionCount: touchedCollections.size,
      firstCollectionId: fixedCollectionId || Array.from(touchedCollections)[0] || '',
    });
  } catch (err) {
    res.status(500).json({ error: '导入文件夹失败', detail: err?.message || String(err) });
  }
});

app.patch('/api/history/:docId/collection', (req, res) => {
  try {
    const { docId } = req.params;
    const collectionId = String(req.body?.collectionId || '');
    const history = loadHistoryList();
    const item = history.find((h) => h.docId === docId);
    if (!item) return res.status(404).json({ error: '书籍记录不存在' });
    item.collectionId = collectionId;
    saveHistoryList(history);
    res.json({ ok: true, item });
  } catch (err) {
    res.status(500).json({ error: '移动合集失败', detail: err?.message || String(err) });
  }
});

// 批量移动多本书到指定合集（支持批量管理栏 & 拖拽多本书移动分组）
app.post('/api/history/batch-move', (req, res) => {
  try {
    const { docIds = [], collectionId = '' } = req.body || {};
    if (!Array.isArray(docIds) || docIds.length === 0) {
      return res.status(400).json({ error: '请先选择要移动的书籍' });
    }
    const idSet = new Set(docIds.map(String));
    const history = loadHistoryList();
    let movedCount = 0;
    for (const item of history) {
      if (idSet.has(item.docId)) {
        item.collectionId = String(collectionId || '');
        movedCount += 1;
      }
    }
    if (movedCount > 0) saveHistoryList(history);
    res.json({ ok: true, movedCount });
  } catch (err) {
    res.status(500).json({ error: '批量移动失败', detail: err?.message || String(err) });
  }
});

// 批量清除选中的历史记录（仅清理内部缓存副本，绝不删除用户原文件）
app.post('/api/history/batch-delete', (req, res) => {
  try {
    const { docIds = [] } = req.body || {};
    if (!Array.isArray(docIds) || docIds.length === 0) {
      return res.status(400).json({ error: '请先选择要移除的书籍' });
    }
    const idSet = new Set(docIds.map(String));
    const history = loadHistoryList();
    const kept = [];
    let removedCount = 0;

    for (const item of history) {
      if (idSet.has(item.docId)) {
        removedCount += 1;
        if (
          item.isCachedCopy &&
          item.filePath &&
          normalizeWinPath(item.filePath).startsWith(normalizeWinPath(cachePdfDir))
        ) {
          try {
            if (fs.existsSync(item.filePath)) fs.unlinkSync(item.filePath);
          } catch {}
        }
      } else {
        kept.push(item);
      }
    }

    if (removedCount > 0) saveHistoryList(kept);
    res.json({ ok: true, removedCount });
  } catch (err) {
    res.status(500).json({ error: '批量清除失败', detail: err?.message || String(err) });
  }
});

app.patch('/api/history/:docId/completed', (req, res) => {
  try {
    const { docId } = req.params;
    const completed = Boolean(req.body?.completed);
    const history = loadHistoryList();
    const item = history.find((h) => h.docId === docId);
    if (!item) return res.status(404).json({ error: '书籍记录不存在' });
    item.completed = completed;
    saveHistoryList(history);
    res.json({ ok: true, item });
  } catch (err) {
    res.status(500).json({ error: '更新已读状态失败', detail: err?.message || String(err) });
  }
});

app.get('/api/history', (_req, res) => {
  const list = loadHistoryList();
  const collections = loadCollectionsList();
  const bookmarksMap = loadBookmarksMap();
  const validColIds = new Set(collections.map((c) => c.id));

    const enriched = list.map((item) => {
      const fileExists = Boolean(item.filePath && fs.existsSync(item.filePath));
      const bookmarkCount = Array.isArray(bookmarksMap[item.docId])
        ? bookmarksMap[item.docId].length
        : 0;
      const collectionId = item.collectionId && validColIds.has(item.collectionId) ? item.collectionId : '';
      return {
        ...item,
        docType: item.docType || getDocTypeByPath(item.fileName || item.filePath) || 'pdf',
        collectionId,
        addedAt: item.addedAt || item.lastOpenedAt || 0,
        fileExists,
        bookmarkCount,
      };
    });

  const colCounts = new Map();
  for (const item of enriched) {
    if (item.collectionId) {
      colCounts.set(item.collectionId, (colCounts.get(item.collectionId) || 0) + 1);
    }
  }

  const enrichedCollections = collections.map((c) => ({
    ...c,
    bookCount: colCounts.get(c.id) || 0,
  }));

  res.json({
    historyDir,
    collections: enrichedCollections,
    items: enriched,
  });
});

app.post('/api/history/upsert', (req, res) => {
  try {
    let payload = req.body;
    if (typeof payload === 'string') {
      payload = JSON.parse(payload);
    }
    if (!payload || !payload.docId || !payload.fileName) {
      return res.status(400).json({ error: '缺少 docId 或 fileName' });
    }

    const list = loadHistoryList();
    const idx = list.findIndex((item) => item.docId === payload.docId);
    const existing = idx >= 0 ? list[idx] : {};

    // If user later opened original path for a previously cached drag-drop copy, clean up the old cached copy
    if (
      existing.isCachedCopy &&
      payload.isCachedCopy === false &&
      existing.filePath &&
      payload.filePath &&
      normalizeWinPath(existing.filePath) !== normalizeWinPath(payload.filePath)
    ) {
      try {
        if (fs.existsSync(existing.filePath)) fs.unlinkSync(existing.filePath);
      } catch {
        // ignore
      }
    }

    const updated = {
      docId: payload.docId,
      fileName: payload.fileName,
      filePath: payload.filePath ?? existing.filePath ?? '',
      isCachedCopy:
        typeof payload.isCachedCopy === 'boolean'
          ? payload.isCachedCopy
          : Boolean(existing.isCachedCopy),
      fileSize: Number(payload.fileSize ?? existing.fileSize ?? 0),
      fileMtimeMs: Number(payload.fileMtimeMs ?? existing.fileMtimeMs ?? 0),
      collectionId:
        typeof payload.collectionId === 'string'
          ? payload.collectionId
          : existing.collectionId || '',
      totalPages: Number(payload.totalPages ?? existing.totalPages ?? 0),
      currentPage: Number(payload.currentPage ?? existing.currentPage ?? 1),
      sentenceIndex: Number(payload.sentenceIndex ?? existing.sentenceIndex ?? 0),
      sentencePreview: String(payload.sentencePreview ?? existing.sentencePreview ?? '').slice(0, 120),
      totalCjk: Number(payload.totalCjk ?? existing.totalCjk ?? 0),
      totalWords: Number(payload.totalWords ?? existing.totalWords ?? 0),
      totalSentences: Number(payload.totalSentences ?? existing.totalSentences ?? 0),
      remainingCjk: Number(payload.remainingCjk ?? existing.remainingCjk ?? 0),
      remainingWords: Number(payload.remainingWords ?? existing.remainingWords ?? 0),
      remainingSentences: Number(payload.remainingSentences ?? existing.remainingSentences ?? 0),
      completed:
        typeof payload.completed === 'boolean'
          ? payload.completed
          : Boolean(existing.completed),
      addedAt: Number(existing.addedAt || payload.addedAt || Date.now()),
      lastOpenedAt: Number(payload.lastOpenedAt || Date.now()),
    };

    if (updated.filePath) {
      authorizedPdfPaths.add(normalizeWinPath(updated.filePath));
    }

    if (idx >= 0) {
      list[idx] = updated;
    } else {
      list.unshift(updated);
    }

    saveHistoryList(list);
    res.json({ ok: true, item: updated });
  } catch (err) {
    res.status(500).json({ error: '保存历史进度失败', detail: err?.message || String(err) });
  }
});

app.post('/api/history/:docId/relocate', async (req, res) => {
  try {
    const { docId } = req.params;
    const list = loadHistoryList();
    const idx = list.findIndex((item) => item.docId === docId);
    if (idx < 0) {
      return res.status(404).json({ error: '历史记录不存在' });
    }

    const selectedPath = await openNativePdfDialog(`重新定位文件：${list[idx].fileName}`);
    if (!selectedPath) {
      return res.json({ cancelled: true });
    }
    if (!fs.existsSync(selectedPath)) {
      return res.status(404).json({ error: '所选文件不存在' });
    }

    const stat = fs.statSync(selectedPath);
    list[idx].filePath = selectedPath;
    list[idx].fileName = path.basename(selectedPath);
    list[idx].fileSize = stat.size;
    list[idx].isCachedCopy = false;
    list[idx].lastOpenedAt = Date.now();
    registerAuthorizedDoc(docId, selectedPath);
    saveHistoryList(list);

    res.json({ cancelled: false, item: list[idx] });
  } catch (err) {
    res.status(500).json({ error: '重新定位失败', detail: err?.message || String(err) });
  }
});

app.delete('/api/history/:docId', (req, res) => {
  try {
    const { docId } = req.params;
    const list = loadHistoryList();
    const idx = list.findIndex((item) => item.docId === docId);
    if (idx >= 0) {
      const removed = list[idx];
      // Only delete internal cached copy; NEVER touch user's original file!
      if (
        removed.isCachedCopy &&
        removed.filePath &&
        normalizeWinPath(removed.filePath).startsWith(normalizeWinPath(cachePdfDir))
      ) {
        try {
          if (fs.existsSync(removed.filePath)) fs.unlinkSync(removed.filePath);
        } catch {
          // ignore
        }
      }
      list.splice(idx, 1);
      saveHistoryList(list);
    }
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: '删除历史记录失败', detail: err?.message || String(err) });
  }
});

// Open the 历史进度 folder in Windows Explorer / macOS Finder
app.post('/api/history/open-folder', (_req, res) => {
  try {
    fs.mkdirSync(historyDir, { recursive: true });
    const cmd = isMac ? 'open' : isWin ? 'explorer.exe' : 'xdg-open';
    const child = spawn(cmd, [historyDir], {
      detached: true,
      stdio: 'ignore',
      windowsHide: false,
    });
    child.unref();
    res.json({ ok: true, historyDir });
  } catch (err) {
    res.status(500).json({ error: '无法打开文件夹', detail: err?.message || String(err) });
  }
});

// Bookmarks API
app.get('/api/bookmarks/:docId', (req, res) => {
  const mapObj = loadBookmarksMap();
  const list = Array.isArray(mapObj[req.params.docId]) ? mapObj[req.params.docId] : [];
  res.json({ bookmarks: list });
});

app.post('/api/bookmarks/:docId', (req, res) => {
  try {
    const { docId } = req.params;
    const { page, sentenceIndex, text } = req.body || {};
    if (!Number.isFinite(Number(page)) || !Number.isFinite(Number(sentenceIndex)) || !text) {
      return res.status(400).json({ error: '缺少书签信息' });
    }

    const mapObj = loadBookmarksMap();
    const list = Array.isArray(mapObj[docId]) ? mapObj[docId] : [];
    const existingIdx = list.findIndex(
      (b) => b.page === Number(page) && b.sentenceIndex === Number(sentenceIndex)
    );

    let action = 'added';
    if (existingIdx >= 0) {
      list.splice(existingIdx, 1);
      action = 'removed';
    } else {
      list.push({
        id: crypto.randomUUID(),
        page: Number(page),
        sentenceIndex: Number(sentenceIndex),
        text: String(text).trim(),
        createdAt: Date.now(),
      });
      list.sort((a, b) => a.page - b.page || a.sentenceIndex - b.sentenceIndex);
    }

    mapObj[docId] = list;
    saveBookmarksMap(mapObj);
    res.json({ ok: true, action, bookmarks: list });
  } catch (err) {
    res.status(500).json({ error: '更新书签失败', detail: err?.message || String(err) });
  }
});

app.delete('/api/bookmarks/:docId/:bookmarkId', (req, res) => {
  try {
    const { docId, bookmarkId } = req.params;
    const mapObj = loadBookmarksMap();
    const list = Array.isArray(mapObj[docId]) ? mapObj[docId] : [];
    mapObj[docId] = list.filter((b) => b.id !== bookmarkId);
    saveBookmarksMap(mapObj);
    res.json({ ok: true, bookmarks: mapObj[docId] });
  } catch (err) {
    res.status(500).json({ error: '删除书签失败', detail: err?.message || String(err) });
  }
});

// ================= Edge TTS Service =================
const tts = new EdgeTTS({
  timeout: 30000,
  voicesCacheTtl: 600000,
});

const VOICE_FRIENDLY_LABELS = {
  'zh-CN-XiaoxiaoNeural': '晓晓 · 温暖自然 (女声 / 普通话)',
  'zh-CN-YunxiNeural': '云希 · 阳光清朗 (男声 / 普通话)',
  'zh-CN-YunjianNeural': '云健 · 沉稳大气 (男声 / 普通话)',
  'zh-CN-XiaoyiNeural': '晓伊 · 活泼亲切 (女声 / 普通话)',
  'zh-CN-YunyangNeural': '云扬 · 新闻播报 (男声 / 普通话)',
  'zh-CN-YunxiaNeural': '云夏 · 少年清脆 (男声 / 普通话)',
  'zh-CN-liaoning-XiaobeiNeural': '晓北 · 东北方言 (女声)',
  'zh-CN-shaanxi-XiaoniNeural': '晓妮 · 陕西方言 (女声)',
  'zh-TW-HsiaoChenNeural': '晓臻 · 台湾国语 (女声)',
  'zh-TW-YunJheNeural': '云哲 · 台湾国语 (男声)',
  'zh-TW-HsiaoYuNeural': '晓雨 · 台湾国语 (女声)',
  'zh-HK-HiuGaaiNeural': '晓佳 · 粤语 (女声)',
  'zh-HK-HiuMaanNeural': '晓曼 · 粤语 (女声)',
  'zh-HK-WanLungNeural': '云龙 · 粤语 (男声)',
  'en-US-AriaNeural': 'Aria · 美式英语 (女声)',
  'en-US-AndrewNeural': 'Andrew · 美式英语 (男声)',
  'en-US-AvaNeural': 'Ava · 美式英语 (女声)',
  'en-US-BrianNeural': 'Brian · 美式英语 (男声)',
  'en-US-EmmaNeural': 'Emma · 美式英语 (女声)',
  'en-US-GuyNeural': 'Guy · 美式英语 (男声)',
  'en-US-JennyNeural': 'Jenny · 美式英语 (女声)',
  'en-GB-SoniaNeural': 'Sonia · 英式英语 (女声)',
  'en-GB-RyanNeural': 'Ryan · 英式英语 (男声)',
  'ja-JP-NanamiNeural': 'Nanami · 日语 (女声)',
  'ja-JP-KeitaNeural': 'Keita · 日语 (男声)',
};

const FALLBACK_VOICES = Object.entries(VOICE_FRIENDLY_LABELS).map(([shortName, label]) => {
  const locale = shortName.split('-').slice(0, 2).join('-');
  const gender = label.includes('男声') ? 'Male' : 'Female';
  return { shortName, locale, gender, label, featured: true };
});

const MAX_AUDIO_CACHE = 80;
const audioCache = new Map();

function getCachedAudio(key) {
  if (!audioCache.has(key)) return null;
  const val = audioCache.get(key);
  audioCache.delete(key);
  audioCache.set(key, val);
  return val;
}

function setCachedAudio(key, buffer) {
  if (audioCache.has(key)) {
    audioCache.delete(key);
  } else if (audioCache.size >= MAX_AUDIO_CACHE) {
    const oldestKey = audioCache.keys().next().value;
    audioCache.delete(oldestKey);
  }
  audioCache.set(key, buffer);
}

/**
 * 把前端直观的倍速（0.5x ~ 5.0x）转换为 Edge TTS 协议要求的百分比字符串（如 "-50%", "+200%"）
 * 注：微软 Edge TTS 服务端最高原生支持 +200%（3.0x）；超过 3.0x 的部分由前端 audio.playbackRate 保音高补足
 */
function speedToEdgeRate(speed) {
  const num = Number(speed);
  if (!Number.isFinite(num)) return '+0%';
  // Microsoft Edge TTS protocol supports -50% (0.5x) up to +200% (3.0x) natively
  const clamped = Math.min(3.0, Math.max(0.5, num));
  const pct = Math.round((clamped - 1) * 100);
  return pct >= 0 ? `+${pct}%` : `${pct}%`;
}

function normalizePitch(pitch) {
  const num = Number(pitch);
  if (!Number.isFinite(num)) return '+0Hz';
  const clamped = Math.min(50, Math.max(-50, Math.round(num)));
  return clamped >= 0 ? `+${clamped}Hz` : `${clamped}Hz`;
}

function sanitizeTextForTTS(text) {
  if (typeof text !== 'string') return '';
  return text
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function hasSpeakableContent(text) {
  return /[\p{L}\p{N}]/u.test(text);
}

async function synthesizeChunk(text, { voice, speed, pitch, signal, highQuality = false }) {
  const cleanText = sanitizeTextForTTS(text);
  if (!cleanText || !hasSpeakableContent(cleanText)) {
    return null;
  }

  const targetVoice = voice || 'zh-CN-XiaoxiaoNeural';
  const rate = speedToEdgeRate(speed ?? 1.0);
  const normalizedPitch = normalizePitch(pitch ?? 0);
  const qualityTag = highQuality ? '96k' : '48k';
  const cacheKey = `${targetVoice}|${rate}|${normalizedPitch}|${qualityTag}|${cleanText}`;

  const cached = getCachedAudio(cacheKey);
  if (cached) return cached;

  try {
    const result = await tts.generate(cleanText, targetVoice, {
      rate,
      pitch: normalizedPitch,
      // Real-time playback uses 48kbps (half payload size, much faster response); MP3 export uses 96kbps
      outputFormat: highQuality
        ? Constants.OUTPUT_FORMAT.AUDIO_24KHZ_96KBITRATE_MONO_MP3
        : Constants.OUTPUT_FORMAT.AUDIO_24KHZ_48KBITRATE_MONO_MP3,
      signal,
      timeout: 25000,
    });

    const buf = Buffer.from(result.audio);
    if (buf.length > 0) {
      setCachedAudio(cacheKey, buf);
    }
    return buf;
  } catch (err) {
    if (err instanceof EdgeTTSError && err.code === 'NO_AUDIO') {
      return null;
    }
    throw err;
  }
}

app.get('/api/health', (_req, res) => {
  res.json({ ok: true, mode: isSeaApp ? 'exe' : 'node', historyDir });
});

app.get('/api/voices', async (_req, res) => {
  try {
    const allVoices = await tts.getVoices();
    const featuredOrder = Object.keys(VOICE_FRIENDLY_LABELS);
    // Only expose curated voices with clear Chinese labels so the dropdown stays clean and readable
    const curated = allVoices
      .filter((v) => Boolean(VOICE_FRIENDLY_LABELS[v.ShortName]))
      .map((v) => ({
        shortName: v.ShortName,
        locale: v.Locale,
        gender: v.Gender,
        label: VOICE_FRIENDLY_LABELS[v.ShortName],
        featured: true,
      }))
      .sort((a, b) => featuredOrder.indexOf(a.shortName) - featuredOrder.indexOf(b.shortName));

    res.json({ online: true, voices: curated.length > 0 ? curated : FALLBACK_VOICES });
  } catch (err) {
    res.json({
      online: false,
      voices: FALLBACK_VOICES,
      error: err?.message || '无法连接微软在线语音服务',
    });
  }
});

app.post('/api/tts', async (req, res) => {
  const { text, voice = 'zh-CN-XiaoxiaoNeural', speed = 1.0, pitch = 0 } = req.body || {};
  const cleanText = sanitizeTextForTTS(text);

  if (!cleanText) {
    return res.status(400).json({ error: '缺少要朗读的文本内容' });
  }

  const controller = new AbortController();
  res.on('close', () => {
    if (!res.writableEnded) {
      controller.abort();
    }
  });

  try {
    const audioBuffer = await synthesizeChunk(cleanText, {
      voice,
      speed,
      pitch,
      signal: controller.signal,
    });

    if (!audioBuffer || audioBuffer.length === 0) {
      return res.status(204).end();
    }

    res.setHeader('Content-Type', 'audio/mpeg');
    res.setHeader('Content-Length', audioBuffer.length);
    res.setHeader('Cache-Control', 'no-store');
    res.send(audioBuffer);
  } catch (err) {
    if (err?.name === 'AbortError') {
      return;
    }
    const status = err instanceof EdgeTTSError && err.code === 'INVALID_OPTION' ? 400 : 502;
    res.status(status).json({
      error: 'Edge 在线语音合成失败，请检查网络连接或切换为离线语音',
      detail: err?.message || String(err),
    });
  }
});

// ================= Windows Native Offline TTS Worker (WinRT OneCore + SAPI fallback) =================
const OFFLINE_VOICE_LABELS = {
  'Microsoft Yaoyao': '瑶瑶 · Windows 离线女声 (普通话)',
  'Microsoft Kangkang': '康康 · Windows 离线男声 (普通话)',
  'Microsoft Huihui': '慧慧 · Windows 离线女声 (普通话)',
  'Microsoft Huihui Desktop': '慧慧 · Windows 桌面离线女声 (普通话)',
  'Microsoft Zira Desktop': 'Zira · Windows 离线英语女声 (en-US)',
  'Microsoft David Desktop': 'David · Windows 离线英语男声 (en-US)',
};

const OFFLINE_PS_WORKER_SCRIPT = `
[Console]::InputEncoding = [System.Text.Encoding]::UTF8
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8

$backend = 'none'
$winrtSynth = $null
$sapiSynth = $null
$asTaskGeneric = $null

function AwaitWinRT($op, $resultType) {
  $task = $asTaskGeneric.MakeGenericMethod($resultType).Invoke($null, @($op))
  $task.Wait()
  return $task.Result
}

try {
  Add-Type -AssemblyName System.Runtime.WindowsRuntime
  $asTaskGeneric = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
    $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation\`1'
  })[0]
  [Windows.Media.SpeechSynthesis.SpeechSynthesizer,Windows.Media.SpeechSynthesis,ContentType=WindowsRuntime] | Out-Null
  [Windows.Storage.Streams.DataReader,Windows.Storage.Streams,ContentType=WindowsRuntime] | Out-Null
  $winrtSynth = New-Object Windows.Media.SpeechSynthesis.SpeechSynthesizer
  if ([Windows.Media.SpeechSynthesis.SpeechSynthesizer]::AllVoices.Count -gt 0) {
    $backend = 'winrt'
  }
} catch {
  $backend = 'none'
}

if ($backend -eq 'none') {
  try {
    Add-Type -AssemblyName System.Speech
    $sapiSynth = New-Object System.Speech.Synthesis.SpeechSynthesizer
    if ($sapiSynth.GetInstalledVoices().Count -gt 0) {
      $backend = 'sapi'
    }
  } catch {
    $backend = 'none'
  }
}

while ($true) {
  $line = [Console]::In.ReadLine()
  if ($null -eq $line) { break }
  if ([string]::IsNullOrWhiteSpace($line)) { continue }

  try {
    $req = $line | ConvertFrom-Json
    $id = $req.id
    $cmd = $req.cmd

    if ($cmd -eq 'voices') {
      $list = @()
      if ($backend -eq 'winrt') {
        foreach ($v in [Windows.Media.SpeechSynthesis.SpeechSynthesizer]::AllVoices) {
          $list += [PSCustomObject]@{
            id = $v.DisplayName
            name = $v.DisplayName
            lang = $v.Language
            gender = $v.Gender.ToString()
          }
        }
      } elseif ($backend -eq 'sapi') {
        foreach ($iv in $sapiSynth.GetInstalledVoices()) {
          if (-not $iv.Enabled) { continue }
          $v = $iv.VoiceInfo
          $list += [PSCustomObject]@{
            id = $v.Name
            name = $v.Name
            lang = $v.Culture.Name
            gender = $v.Gender.ToString()
          }
        }
      }
      $resp = [PSCustomObject]@{ id = $id; ok = $true; backend = $backend; voices = $list }
      [Console]::Out.WriteLine(($resp | ConvertTo-Json -Compress -Depth 4))
    } elseif ($cmd -eq 'speak') {
      $text = [string]$req.text
      $voiceName = [string]$req.voice
      $speed = [double]$req.speed
      if ($speed -lt 0.5) { $speed = 0.5 }
      if ($speed -gt 3.0) { $speed = 3.0 }

      if ($backend -eq 'winrt') {
        if ($voiceName) {
          $match = [Windows.Media.SpeechSynthesis.SpeechSynthesizer]::AllVoices | Where-Object { $_.DisplayName -eq $voiceName } | Select-Object -First 1
          if ($match) { $winrtSynth.Voice = $match }
        }
        try { $winrtSynth.Options.SpeakingRate = $speed } catch {}
        $stream = AwaitWinRT ($winrtSynth.SynthesizeTextToStreamAsync($text)) ([Windows.Media.SpeechSynthesis.SpeechSynthesisStream])
        $reader = New-Object Windows.Storage.Streams.DataReader($stream.GetInputStreamAt(0))
        $null = AwaitWinRT ($reader.LoadAsync($stream.Size)) ([uint32])
        $bytes = New-Object byte[] $stream.Size
        $reader.ReadBytes($bytes)
        $reader.Dispose()
        $stream.Dispose()
        $b64 = [Convert]::ToBase64String($bytes)
        $resp = [PSCustomObject]@{ id = $id; ok = $true; audioBase64 = $b64 }
        [Console]::Out.WriteLine(($resp | ConvertTo-Json -Compress))
      } elseif ($backend -eq 'sapi') {
        if ($voiceName) {
          try { $sapiSynth.SelectVoice($voiceName) } catch {}
        }
        # Map 0.5x..3.0x to SAPI rate (-5..+8)
        $sapiRate = [int][Math]::Round(($speed - 1.0) * 5.0)
        if ($sapiRate -lt -6) { $sapiRate = -6 }
        if ($sapiRate -gt 8) { $sapiRate = 8 }
        $sapiSynth.Rate = $sapiRate
        $ms = New-Object System.IO.MemoryStream
        $sapiSynth.SetOutputToWaveStream($ms)
        $sapiSynth.Speak($text)
        $bytes = $ms.ToArray()
        $ms.Dispose()
        $b64 = [Convert]::ToBase64String($bytes)
        $resp = [PSCustomObject]@{ id = $id; ok = $true; audioBase64 = $b64 }
        [Console]::Out.WriteLine(($resp | ConvertTo-Json -Compress))
      } else {
        $resp = [PSCustomObject]@{ id = $id; ok = $false; error = '未检测到可用的 Windows 本地语音包' }
        [Console]::Out.WriteLine(($resp | ConvertTo-Json -Compress))
      }
    }
  } catch {
    $errResp = [PSCustomObject]@{ id = $req.id; ok = $false; error = $_.Exception.Message }
    [Console]::Out.WriteLine(($errResp | ConvertTo-Json -Compress))
  }
}
`.trim();

let offlineWorkerProc = null;
let offlineWorkerBuffer = '';
let offlineReqSeq = 0;
const offlinePending = new Map();

/**
 * 启动/复用常驻的 Windows 原生离线语音 PowerShell Worker（懒加载，首次使用时才拉起）
 * - 为什么常驻？每次临时起 PowerShell 加载 WinRT/SAPI 需要 ~250ms；常驻后每句合成只需 20~40ms
 * - 协议：stdin 每行写入一条 JSON 请求，stdout 每行返回一条含 base64 WAV 的 JSON 响应
 */
function ensureOfflineWorker() {
  if (offlineWorkerProc && !offlineWorkerProc.killed && offlineWorkerProc.exitCode === null) {
    return offlineWorkerProc;
  }

  const encoded = Buffer.from(OFFLINE_PS_WORKER_SCRIPT, 'utf16le').toString('base64');
  const proc = spawn(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-EncodedCommand', encoded],
    { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] }
  );

  offlineWorkerBuffer = '';
  proc.stdout.setEncoding('utf8');
  proc.stdout.on('data', (chunk) => {
    offlineWorkerBuffer += chunk;
    let nlIdx;
    while ((nlIdx = offlineWorkerBuffer.indexOf('\n')) !== -1) {
      const line = offlineWorkerBuffer.slice(0, nlIdx).trim();
      offlineWorkerBuffer = offlineWorkerBuffer.slice(nlIdx + 1);
      if (!line) continue;
      try {
        const msg = JSON.parse(line);
        const pending = offlinePending.get(msg.id);
        if (pending) {
          clearTimeout(pending.timer);
          offlinePending.delete(msg.id);
          pending.resolve(msg);
        }
      } catch {
        // ignore non-JSON diagnostic line
      }
    }
  });

  proc.on('exit', () => {
    offlineWorkerProc = null;
    for (const [, p] of offlinePending.entries()) {
      clearTimeout(p.timer);
      p.reject(new Error('Windows 离线语音进程意外退出'));
    }
    offlinePending.clear();
  });

  offlineWorkerProc = proc;
  return proc;
}

process.on('exit', () => {
  if (offlineWorkerProc && !offlineWorkerProc.killed) {
    try {
      offlineWorkerProc.kill();
    } catch {}
  }
  closeSubtitleWindow();
  stopGlobalHotkeyListener();
  stopLanSyncServer();
});

// ================= Windows Desktop Floating Subtitle Overlay (WPF Kugou-style Transparent Topmost) =================
const SUBTITLE_WPF_SCRIPT = `
Add-Type -AssemblyName PresentationFramework, PresentationCore, WindowsBase
Add-Type @"
using System;
using System.IO;
using System.Text;
using System.Threading;
using System.Collections.Concurrent;
using System.Runtime.InteropServices;

public class Win32Overlay {
    [DllImport("user32.dll")] public static extern int GetWindowLong(IntPtr hWnd, int nIndex);
    [DllImport("user32.dll")] public static extern int SetWindowLong(IntPtr hWnd, int nIndex, int dwNewLong);
    public const int GWL_EXSTYLE = -20;
    public const int WS_EX_TRANSPARENT = 0x20;
    public const int WS_EX_TOOLWINDOW = 0x80;

    private static readonly ConcurrentQueue<string> _queue = new ConcurrentQueue<string>();
    private static readonly StreamWriter _stdout = new StreamWriter(Console.OpenStandardOutput(), new UTF8Encoding(false)) { AutoFlush = true };
    public static volatile bool Eof = false;

    public static void StartStdinReader() {
        var t = new Thread(() => {
            try {
                using (var reader = new StreamReader(Console.OpenStandardInput(), new UTF8Encoding(false))) {
                    string line;
                    while ((line = reader.ReadLine()) != null) {
                        if (!string.IsNullOrWhiteSpace(line)) _queue.Enqueue(line);
                    }
                }
            } catch {
            } finally {
                Eof = true;
            }
        });
        t.IsBackground = true;
        t.Start();
    }

    public static string TryDequeueLine() {
        string line;
        return _queue.TryDequeue(out line) ? line : null;
    }

    public static void WriteStdout(string line) {
        try { _stdout.WriteLine(line); } catch {}
    }
}
"@

[Win32Overlay]::StartStdinReader()

[xml]$xaml = @"
<Window xmlns="http://schemas.microsoft.com/winfx/2006/xaml/presentation"
        xmlns:x="http://schemas.microsoft.com/winfx/2006/xaml"
        Title="文档语音朗读桌面字幕"
        WindowStyle="None"
        AllowsTransparency="True"
        Background="Transparent"
        Topmost="True"
        ShowInTaskbar="False"
        ResizeMode="NoResize"
        SizeToContent="Height"
        Width="860">
  <Border x:Name="Card" CornerRadius="14" Background="#01000000" BorderBrush="Transparent" BorderThickness="1" Padding="22,10,22,12" Margin="8">
    <Grid>
      <Grid.RowDefinitions>
        <RowDefinition Height="Auto"/>
        <RowDefinition Height="Auto"/>
        <RowDefinition Height="Auto"/>
      </Grid.RowDefinitions>

      <DockPanel x:Name="TopBar" Grid.Row="0" Margin="0,0,0,6" Visibility="Hidden">
        <TextBlock x:Name="MetaText" Text="文档语音朗读 · 按住拖动" Foreground="#DDE6F5" FontSize="11.5" VerticalAlignment="Center"/>
        <StackPanel Orientation="Horizontal" HorizontalAlignment="Right">
          <Button x:Name="BtnFontDown" Content="A-" Width="28" Height="22" Margin="2,0" Background="#44000000" Foreground="#FFFFFF" BorderThickness="0" FontSize="11.5" Cursor="Hand"/>
          <Button x:Name="BtnFontUp" Content="A+" Width="28" Height="22" Margin="2,0" Background="#44000000" Foreground="#FFFFFF" BorderThickness="0" FontSize="11.5" Cursor="Hand"/>
          <Button x:Name="BtnColor" Content="色" Width="26" Height="22" Margin="2,0" Background="#44000000" Foreground="#FFFFFF" BorderThickness="0" FontSize="11.5" Cursor="Hand" ToolTip="切换字幕配色"/>
          <Button x:Name="BtnLock" Content="锁" Width="26" Height="22" Margin="2,0" Background="#44000000" Foreground="#FFFFFF" BorderThickness="0" FontSize="11.5" Cursor="Hand" ToolTip="锁定鼠标穿透（再点主界面字幕按钮解锁）"/>
          <Button x:Name="BtnClose" Content="✕" Width="24" Height="22" Margin="4,0,0,0" Background="#44000000" Foreground="#FFFFFF" BorderThickness="0" FontSize="11.5" Cursor="Hand"/>
        </StackPanel>
      </DockPanel>

      <TextBlock x:Name="CurText" Grid.Row="1" Text="准备就绪，开始朗读后将在此同步显示桌面字幕"
                 Foreground="#6CE5FF" FontSize="28" FontWeight="Bold"
                 FontFamily="Microsoft YaHei UI" TextAlignment="Left" TextWrapping="Wrap" LineHeight="38">
        <TextBlock.Effect>
          <DropShadowEffect BlurRadius="6" ShadowDepth="1.5" Direction="315" Opacity="0.98" Color="#000000"/>
        </TextBlock.Effect>
      </TextBlock>

      <TextBlock x:Name="NextText" Grid.Row="2" Text="" Visibility="Collapsed" Margin="40,6,0,0"
                 Foreground="#2AA8FF" FontSize="20" FontWeight="SemiBold"
                 FontFamily="Microsoft YaHei UI" TextAlignment="Right" TextWrapping="Wrap" MaxHeight="58">
        <TextBlock.Effect>
          <DropShadowEffect BlurRadius="5" ShadowDepth="1.2" Direction="315" Opacity="0.95" Color="#000000"/>
        </TextBlock.Effect>
      </TextBlock>
    </Grid>
  </Border>
</Window>
"@

$reader = New-Object System.Xml.XmlNodeReader $xaml
$win = [Windows.Markup.XamlReader]::Load($reader)
$card = $win.FindName('Card')
$topBar = $win.FindName('TopBar')
$metaText = $win.FindName('MetaText')
$curText = $win.FindName('CurText')
$nextText = $win.FindName('NextText')
$btnDown = $win.FindName('BtnFontDown')
$btnUp = $win.FindName('BtnFontUp')
$btnColor = $win.FindName('BtnColor')
$btnLock = $win.FindName('BtnLock')
$btnClose = $win.FindName('BtnClose')

$bc = New-Object System.Windows.Media.BrushConverter
$themes = @(
  @{ name='酷狗冰蓝'; cur='#6CE5FF'; next='#2AA8FF'; bg='#01000000'; hoverBg='#99141820' },
  @{ name='极简纯白'; cur='#FFFFFF'; next='#D4DCE8'; bg='#01000000'; hoverBg='#99141820' },
  @{ name='护眼暖黄'; cur='#FFE58F'; next='#E8C468'; bg='#01000000'; hoverBg='#991C1914' },
  @{ name='暗色底框'; cur='#FFFFFF'; next='#A5B4CC'; bg='#CC161A22'; hoverBg='#E6161A22' }
)
$script:themeIdx = 0
$script:isHover = $false
$script:isLocked = $false

function Apply-Theme {
  $t = $themes[$script:themeIdx]
  $curText.Foreground = $bc.ConvertFromString($t.cur)
  $nextText.Foreground = $bc.ConvertFromString($t.next)
  $card.Background = $bc.ConvertFromString($(if ($script:isHover -and -not $script:isLocked) { $t.hoverBg } else { $t.bg }))
  $card.BorderBrush = $bc.ConvertFromString($(if ($script:isHover -and -not $script:isLocked) { '#44FFFFFF' } else { 'Transparent' }))
}

function Set-ClickThrough([bool]$locked) {
  $script:isLocked = $locked
  $hwnd = (New-Object System.Windows.Interop.WindowInteropHelper($win)).Handle
  if ($hwnd -ne [IntPtr]::Zero) {
    $ex = [Win32Overlay]::GetWindowLong($hwnd, [Win32Overlay]::GWL_EXSTYLE)
    if ($locked) {
      [Win32Overlay]::SetWindowLong($hwnd, [Win32Overlay]::GWL_EXSTYLE, $ex -bor [Win32Overlay]::WS_EX_TRANSPARENT) | Out-Null
      $script:isHover = $false
      $topBar.Visibility = 'Hidden'
      Apply-Theme
    } else {
      [Win32Overlay]::SetWindowLong($hwnd, [Win32Overlay]::GWL_EXSTYLE, $ex -band (-bnot [Win32Overlay]::WS_EX_TRANSPARENT)) | Out-Null
    }
  }
}

$wa = [System.Windows.SystemParameters]::WorkArea
$win.Left = [Math]::Max(20, ($wa.Width - $win.Width) / 2 + $wa.Left)
$win.Top = [Math]::Max(40, $wa.Bottom - 175)

$card.Add_MouseLeftButtonDown({
  if (-not $script:isLocked) {
    try { $win.DragMove() } catch {}
  }
})
$card.Add_MouseEnter({
  if (-not $script:isLocked) {
    $script:isHover = $true
    $topBar.Visibility = 'Visible'
    Apply-Theme
  }
})
$card.Add_MouseLeave({
  $script:isHover = $false
  $topBar.Visibility = 'Hidden'
  Apply-Theme
})

$btnDown.Add_Click({
  if ($curText.FontSize -gt 16) {
    $curText.FontSize -= 2
    $curText.LineHeight = $curText.FontSize * 1.35
    $nextText.FontSize = [Math]::Max(13, $curText.FontSize - 7)
  }
})
$btnUp.Add_Click({
  if ($curText.FontSize -lt 44) {
    $curText.FontSize += 2
    $curText.LineHeight = $curText.FontSize * 1.35
    $nextText.FontSize = [Math]::Max(13, $curText.FontSize - 7)
  }
})
$btnColor.Add_Click({
  $script:themeIdx = ($script:themeIdx + 1) % $themes.Count
  Apply-Theme
})
$btnLock.Add_Click({
  Set-ClickThrough $true
})
$btnClose.Add_Click({
  [Win32Overlay]::WriteStdout('{"event":"closed"}')
  $win.Close()
})

$timer = New-Object System.Windows.Threading.DispatcherTimer
$timer.Interval = [TimeSpan]::FromMilliseconds(35)
$timer.Add_Tick({
  $closed = $false
  while ($true) {
    $line = [Win32Overlay]::TryDequeueLine()
    if ($null -eq $line) { break }
    try {
      $msg = $line | ConvertFrom-Json
      if ($msg.cmd -eq 'close') {
        $closed = $true
        $timer.Stop()
        $win.Close()
        break
      } elseif ($msg.cmd -eq 'unlock') {
        Set-ClickThrough $false
      } elseif ($msg.cmd -eq 'update') {
        if ($null -ne $msg.current -and [string]$msg.current -ne '') {
          $curText.Text = [string]$msg.current
        }
        $nextVal = if ($null -ne $msg.next) { [string]$msg.next } else { '' }
        $nextText.Text = $nextVal
        $nextText.Visibility = if ([string]::IsNullOrWhiteSpace($nextVal)) { 'Collapsed' } else { 'Visible' }
        if ($null -ne $msg.meta -and [string]$msg.meta -ne '') {
          $metaText.Text = [string]$msg.meta
        }
        $ack = @{ event = 'updated'; current = $curText.Text; next = $nextText.Text; meta = $metaText.Text } | ConvertTo-Json -Compress
        [Win32Overlay]::WriteStdout($ack)
      }
    } catch {}
  }
  if (-not $closed -and [Win32Overlay]::Eof) {
    $timer.Stop()
    $win.Close()
  }
})
$timer.Start()

Apply-Theme
[Win32Overlay]::WriteStdout('{"event":"ready"}')
$null = $win.ShowDialog()
`.trim();

let subtitleProc = null;
let subtitleStdoutBuf = '';
let subtitleClosingIntentionally = false;
let subtitleClosedByUser = false;
let subtitleDisplayed = { current: '', next: '', meta: '' };

function resolveMacSubtitleBinary() {
  const candidates = [
    path.join(path.dirname(process.execPath), 'subtitle-overlay'),
    path.join(appDir, 'build', 'subtitle-overlay'),
    path.join(appDir, 'mac', 'subtitle-overlay'),
  ];
  return candidates.find((p) => p && fs.existsSync(p)) || null;
}

function ensureSubtitleWindow() {
  if (subtitleProc && !subtitleProc.killed && subtitleProc.exitCode === null) {
    return subtitleProc;
  }
  subtitleClosingIntentionally = false;
  subtitleClosedByUser = false;
  subtitleStdoutBuf = '';

  let proc;
  if (isMac) {
    const binPath = resolveMacSubtitleBinary();
    if (!binPath) {
      throw new Error('未找到 macOS 悬浮字幕组件 subtitle-overlay');
    }
    proc = spawn(binPath, [], { stdio: ['pipe', 'pipe', 'ignore'] });
  } else if (isWin) {
    const encoded = Buffer.from(SUBTITLE_WPF_SCRIPT, 'utf16le').toString('base64');
    proc = spawn(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-STA', '-WindowStyle', 'Hidden', '-EncodedCommand', encoded],
      { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] }
    );
  } else {
    throw new Error('当前操作系统暂不支持桌面悬浮字幕');
  }
  proc.stdout.setEncoding('utf8');
  proc.stdout.on('data', (chunk) => {
    subtitleStdoutBuf += chunk;
    let idx;
    while ((idx = subtitleStdoutBuf.indexOf('\n')) !== -1) {
      const line = subtitleStdoutBuf.slice(0, idx).trim();
      subtitleStdoutBuf = subtitleStdoutBuf.slice(idx + 1);
      if (!line) continue;
      try {
        const ev = JSON.parse(line);
        if (ev.event === 'updated') {
          subtitleDisplayed = {
            current: String(ev.current || ''),
            next: String(ev.next || ''),
            meta: String(ev.meta || ''),
          };
        } else if (ev.event === 'closed') {
          subtitleClosedByUser = true;
        }
      } catch {}
    }
  });
  proc.on('exit', () => {
    if (!subtitleClosingIntentionally) {
      subtitleClosedByUser = true;
    }
    subtitleProc = null;
  });
  subtitleProc = proc;
  return proc;
}

function closeSubtitleWindow() {
  subtitleClosingIntentionally = true;
  subtitleClosedByUser = false;
  subtitleDisplayed = { current: '', next: '', meta: '' };
  if (subtitleProc && !subtitleProc.killed) {
    try {
      subtitleProc.stdin.write(`${JSON.stringify({ cmd: 'close' })}\n`, 'utf8');
    } catch {}
    setTimeout(() => {
      if (subtitleProc && !subtitleProc.killed) {
        try { subtitleProc.kill(); } catch {}
      }
    }, 300).unref();
  }
  subtitleProc = null;
}

app.get('/api/subtitle/status', (_req, res) => {
  const open = Boolean(subtitleProc && !subtitleProc.killed && subtitleProc.exitCode === null);
  res.json({ open, closedByUser: subtitleClosedByUser, ...subtitleDisplayed });
});

app.post('/api/subtitle/update', (req, res) => {
  try {
    const { enabled = true, forceOpen = false, current = '', next = '', meta = '' } = req.body || {};
    if (!enabled) {
      closeSubtitleWindow();
      return res.json({ ok: true, open: false });
    }
    if (!forceOpen && subtitleClosedByUser && !subtitleProc) {
      return res.json({ ok: true, open: false, closedByUser: true });
    }
    if (forceOpen) {
      subtitleClosedByUser = false;
    }
    const proc = ensureSubtitleWindow();
    proc.stdin.write(`${JSON.stringify({ cmd: 'update', current, next, meta })}\n`, 'utf8');
    res.json({ ok: true, open: true });
  } catch (err) {
    res.status(500).json({ error: '打开桌面字幕失败', detail: err?.message || String(err) });
  }
});

app.post('/api/subtitle/close', (_req, res) => {
  closeSubtitleWindow();
  res.json({ ok: true });
});

// ================= Pronunciation Dictionary Persistence =================
function loadPronunciationDict() {
  const list = readJsonSafe(pronunciationJsonPath, null);
  return Array.isArray(list) ? list : null;
}

function savePronunciationDict(list) {
  if (!Array.isArray(list)) return;
  writeJsonAtomic(pronunciationJsonPath, list);
}

app.get('/api/pronunciation-dict', (_req, res) => {
  res.json({ rules: loadPronunciationDict() });
});

app.post('/api/pronunciation-dict', (req, res) => {
  try {
    const rules = Array.isArray(req.body?.rules) ? req.body.rules : [];
    const cleaned = rules
      .map((r) => ({
        from: String(r?.from || '').trim(),
        to: String(r?.to || '').trim(),
        enabled: r?.enabled !== false,
      }))
      .filter((r) => r.from && r.to)
      .slice(0, 500);
    savePronunciationDict(cleaned);
    res.json({ ok: true, rules: cleaned });
  } catch (err) {
    res.status(500).json({ error: '保存发音词典失败', detail: err?.message || String(err) });
  }
});

// ================= Windows Global Hotkeys (Alt+Space / Alt+Left / Alt+Right) =================
const GLOBAL_HOTKEY_PS_SCRIPT = `
Add-Type -ReferencedAssemblies System.Windows.Forms -TypeDefinition @"
using System;
using System.IO;
using System.Text;
using System.Runtime.InteropServices;
using System.Windows.Forms;

public class GlobalHotkeyForm : Form {
    [DllImport("user32.dll")] public static extern bool RegisterHotKey(IntPtr hWnd, int id, uint fsModifiers, uint vk);
    [DllImport("user32.dll")] public static extern bool UnregisterHotKey(IntPtr hWnd, int id);
    private const int WM_HOTKEY = 0x0312;
    private const uint MOD_ALT = 0x0001;
    private const uint MOD_NOREPEAT = 0x4000;
    private static readonly StreamWriter _out = new StreamWriter(Console.OpenStandardOutput(), new UTF8Encoding(false)) { AutoFlush = true };

    public GlobalHotkeyForm() {
        this.ShowInTaskbar = false;
        this.FormBorderStyle = FormBorderStyle.None;
        this.Opacity = 0;
        this.Width = 0;
        this.Height = 0;
    }

    protected override void OnHandleCreated(EventArgs e) {
        base.OnHandleCreated(e);
        RegisterHotKey(this.Handle, 1, MOD_ALT | MOD_NOREPEAT, 0x20); // Alt + Space
        RegisterHotKey(this.Handle, 2, MOD_ALT | MOD_NOREPEAT, 0x25); // Alt + Left
        RegisterHotKey(this.Handle, 3, MOD_ALT | MOD_NOREPEAT, 0x27); // Alt + Right
        _out.WriteLine("{\\"event\\":\\"ready\\"}");
    }

    protected override void WndProc(ref Message m) {
        if (m.Msg == WM_HOTKEY) {
            int id = m.WParam.ToInt32();
            if (id == 1) _out.WriteLine("{\\"action\\":\\"toggle\\"}");
            else if (id == 2) _out.WriteLine("{\\"action\\":\\"prev\\"}");
            else if (id == 3) _out.WriteLine("{\\"action\\":\\"next\\"}");
        }
        base.WndProc(ref m);
    }

    protected override void OnFormClosing(FormClosingEventArgs e) {
        try {
            UnregisterHotKey(this.Handle, 1);
            UnregisterHotKey(this.Handle, 2);
            UnregisterHotKey(this.Handle, 3);
        } catch {}
        base.OnFormClosing(e);
    }
}
"@
$f = New-Object GlobalHotkeyForm
[System.Windows.Forms.Application]::Run($f)
`.trim();

let hotkeyProc = null;
let hotkeyStdoutBuf = '';

function startGlobalHotkeyListener() {
  if (!isWin) return false;
  if (hotkeyProc && !hotkeyProc.killed && hotkeyProc.exitCode === null) return true;
  const encoded = Buffer.from(GLOBAL_HOTKEY_PS_SCRIPT, 'utf16le').toString('base64');
  const proc = spawn(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-STA', '-WindowStyle', 'Hidden', '-EncodedCommand', encoded],
    { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] }
  );
  hotkeyStdoutBuf = '';
  proc.stdout.setEncoding('utf8');
  proc.stdout.on('data', (chunk) => {
    hotkeyStdoutBuf += chunk;
    let idx;
    while ((idx = hotkeyStdoutBuf.indexOf('\n')) !== -1) {
      const line = hotkeyStdoutBuf.slice(0, idx).trim();
      hotkeyStdoutBuf = hotkeyStdoutBuf.slice(idx + 1);
      if (!line) continue;
      try {
        const msg = JSON.parse(line);
        if (msg.action) {
          broadcastSseEvent('hotkey', { action: msg.action });
        }
      } catch {}
    }
  });
  proc.on('exit', () => {
    hotkeyProc = null;
  });
  hotkeyProc = proc;
  return true;
}

function stopGlobalHotkeyListener() {
  if (hotkeyProc && !hotkeyProc.killed) {
    try { hotkeyProc.kill(); } catch {}
  }
  hotkeyProc = null;
}

app.post('/api/hotkeys/toggle', (req, res) => {
  const enabled = Boolean(req.body?.enabled);
  if (!isWin) {
    return res.json({ ok: true, supported: false, enabled: false });
  }
  if (enabled) {
    startGlobalHotkeyListener();
    return res.json({ ok: true, supported: true, enabled: true });
  }
  stopGlobalHotkeyListener();
  return res.json({ ok: true, supported: true, enabled: false });
});

// ================= LAN Sync & QR Code Transfer Server (PC <-> Android/Tablet) =================
let lanSyncServer = null;
let lanSyncToken = '';
let lanSyncPort = 0;
let lanSyncIdleTimer = null;

function getLanIpv4Candidates() {
  const ifaces = os.networkInterfaces();
  const list = [];
  for (const [name, addrs] of Object.entries(ifaces)) {
    if (!Array.isArray(addrs)) continue;
    const lowerName = name.toLowerCase();
    if (/virtual|vmware|vbox|hyper-v|wsl|docker|loopback|tailscale|clash|mihomo|tun/i.test(lowerName)) continue;
    for (const a of addrs) {
      if (a.family !== 'IPv4' || a.internal) continue;
      let score = 0;
      if (a.address.startsWith('192.168.')) score = 30;
      else if (a.address.startsWith('10.')) score = 20;
      else if (/^172\.(1[6-9]|2\d|3[01])\./.test(a.address)) score = 15;
      if (/wi-?fi|wlan|以太网|ethernet/i.test(lowerName)) score += 10;
      list.push({ address: a.address, name, score });
    }
  }
  // Fallback if all interfaces were filtered
  if (list.length === 0) {
    for (const [name, addrs] of Object.entries(ifaces)) {
      for (const a of addrs || []) {
        if (a.family === 'IPv4' && !a.internal) list.push({ address: a.address, name, score: 1 });
      }
    }
  }
  list.sort((a, b) => b.score - a.score);
  return list;
}

function stopLanSyncServer() {
  clearTimeout(lanSyncIdleTimer);
  lanSyncIdleTimer = null;
  if (lanSyncServer) {
    try { lanSyncServer.close(); } catch {}
    lanSyncServer = null;
  }
  lanSyncPort = 0;
  lanSyncToken = '';
}

function resetLanSyncIdleTimer() {
  clearTimeout(lanSyncIdleTimer);
  lanSyncIdleTimer = setTimeout(() => {
    stopLanSyncServer();
  }, 20 * 60 * 1000).unref();
}

function ensureLanSyncServer() {
  return new Promise((resolve, reject) => {
    if (lanSyncServer && lanSyncPort > 0 && lanSyncToken) {
      resetLanSyncIdleTimer();
      return resolve({ port: lanSyncPort, token: lanSyncToken });
    }

    const token = crypto.randomBytes(4).toString('hex');
    const lanApp = express();
    lanApp.use(express.json({ limit: '20mb' }));
    lanApp.use((req, res, next) => {
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
      if (req.method === 'OPTIONS') return res.status(204).end();
      const qTok = String(req.query.token || '');
      if (qTok !== token) {
        return res.status(403).send('无效的局域网同步口令，请在电脑端重新扫码或刷新口令。');
      }
      resetLanSyncIdleTimer();
      next();
    });

    // Mobile friendly landing page (scan QR with phone camera/WeChat -> tap to open Android App or download books directly!)
    lanApp.get('/sync', (req, res) => {
      const host = req.headers.host || '';
      const deepLink = `docvoicereader://sync?host=${encodeURIComponent(host)}&token=${encodeURIComponent(token)}`;
      const history = loadHistoryList();
      const validBooks = history.filter((item) => item.filePath && fs.existsSync(item.filePath));

      const rowsHtml = validBooks
        .map((b) => {
          const dl = `/lan/file/${encodeURIComponent(b.docId)}?token=${encodeURIComponent(token)}`;
          const sizeMb = b.fileSize > 0 ? `${(b.fileSize / 1024 / 1024).toFixed(1)} MB` : '';
          const prog = b.totalPages > 0 ? `第 ${b.currentPage || 1}/${b.totalPages} 页` : '未读';
          return `<a class="book" href="${dl}"><div class="b-name">${escapeHtml(b.fileName)}</div><div class="b-meta">${escapeHtml(prog)}${sizeMb ? ' · ' + sizeMb : ''} · 点击下载</div></a>`;
        })
        .join('');

      const html = `<!DOCTYPE html><html lang="zh-CN"><head><meta charset="UTF-8"/><meta name="viewport" content="width=device-width,initial-scale=1"/><title>局域网传书与同步</title>
<style>body{font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;background:#f5f6f8;color:#111827;margin:0;padding:18px;max-width:560px;margin-inline:auto}
.card{background:#fff;border-radius:16px;padding:18px;box-shadow:0 4px 16px rgba(0,0,0,.06);margin-bottom:14px}
h1{font-size:19px;margin:0 0 6px}p{font-size:13.5px;color:#4b5563;margin:0 0 14px;line-height:1.5}
.btn{display:block;text-align:center;background:#2563eb;color:#fff;text-decoration:none;padding:13px 16px;border-radius:12px;font-weight:600;font-size:15px}
.code{margin-top:10px;background:#f3f4f6;border-radius:10px;padding:10px 12px;font-family:monospace;font-size:13px;word-break:break-all;color:#1f2937}
.book{display:block;text-decoration:none;color:inherit;padding:12px;border-radius:10px;border:1px solid #e5e7eb;margin-top:8px;background:#fafafa}
.b-name{font-size:14.5px;font-weight:600;color:#111827;margin-bottom:3px}.b-meta{font-size:12px;color:#6b7280}</style></head><body>
<div class="card"><h1>文档语音朗读 · 局域网同步</h1><p>当前电脑书架共有 ${validBooks.length} 本可传文档。点击下方按钮直接在安卓 App 中拉取书架与同步阅读进度：</p>
<a class="btn" href="${deepLink}">在「文档语音朗读 App」中一键同步</a>
<div class="code">或在 App「局域网同步」中粘贴：<br/>${escapeHtml(host)}/${escapeHtml(token)}</div></div>
<div class="card"><h1>直接下载电脑书架文档 (${validBooks.length})</h1>${rowsHtml || '<p>当前电脑书架暂无本地文档</p>'}</div></body></html>`;
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.send(html);
    });

    lanApp.get('/lan/manifest', (req, res) => {
      const history = loadHistoryList();
      const collections = loadCollectionsList();
      const bookmarks = loadBookmarksMap();
      const pronunciationDict = loadPronunciationDict() || [];
      const host = req.headers.host || '';
      const books = history.map((item) => {
        const exists = Boolean(item.filePath && fs.existsSync(item.filePath));
        return {
          docId: item.docId,
          fileName: item.fileName,
          docType: item.docType || getDocTypeByPath(item.fileName || item.filePath) || 'pdf',
          fileSize: item.fileSize || (exists ? fs.statSync(item.filePath).size : 0),
          collectionId: item.collectionId || '',
          totalPages: item.totalPages || 0,
          currentPage: item.currentPage || 1,
          sentenceIndex: item.sentenceIndex || 0,
          sentencePreview: item.sentencePreview || '',
          completed: Boolean(item.completed),
          addedAt: item.addedAt || 0,
          lastOpenedAt: item.lastOpenedAt || 0,
          fileExists: exists,
          downloadUrl: exists ? `http://${host}/lan/file/${encodeURIComponent(item.docId)}?token=${encodeURIComponent(token)}` : '',
        };
      });
      res.json({ ok: true, exportedAt: Date.now(), collections, bookmarks, pronunciationDict, books });
    });

function escapeHtmlAttr(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;');
}

/**
 * 局域网传书至手机端时：将本地 HTML 引用的同目录图片、CSS、JS 及子流程图 <iframe src="./...">
 * 自动递归打包为单文件自包含 HTML，使手机无需拷贝整个文件夹也能离线交互所有流程图与图片！
 */
function bundleHtmlForMobileTransfer(htmlFilePath, depth = 0) {
  const rawHtml = sanitizeHtmlForLivePreview(decodeTextBuffer(fs.readFileSync(htmlFilePath)));
  if (depth > 2) return rawHtml;
  const { htmlDir, allowedBoundary } = getAllowedHtmlRootDirs(htmlFilePath);

  const resolveRelFile = (relUrl) => {
    if (!relUrl || /^(?:https?:|data:|blob:|mailto:|javascript:|#)/i.test(relUrl)) return null;
    const cleanRel = decodeURIComponent(relUrl.split('#')[0].split('?')[0]);
    if (!cleanRel) return null;
    const target = path.resolve(htmlDir, cleanRel);
    if (!isPathInsideDir(target, allowedBoundary)) return null;
    if (!fs.existsSync(target) || !fs.statSync(target).isFile()) return null;
    return target;
  };

  let out = rawHtml;

  // 1. Inline local <link rel="stylesheet" href="./...">
  out = out.replace(/<link\b([^>]*?)>/gi, (full, attrs) => {
    if (!/\brel\s*=\s*["']stylesheet["']/i.test(attrs)) return full;
    const hm = attrs.match(/\bhref\s*=\s*["']([^"']+)["']/i);
    const f = hm ? resolveRelFile(hm[1]) : null;
    if (!f || fs.statSync(f).size > 3 * 1024 * 1024) return full;
    const cssText = decodeTextBuffer(fs.readFileSync(f));
    return `<style>\n${cssText}\n</style>`;
  });

  // 2. Inline local <script src="./..."></script>
  out = out.replace(/<script\b([^>]*?)\bsrc\s*=\s*["']([^"']+)["']([^>]*)>\s*<\/script>/gi, (full, pre, srcVal, post) => {
    const f = resolveRelFile(srcVal);
    if (!f || fs.statSync(f).size > 5 * 1024 * 1024) return full;
    const jsText = decodeTextBuffer(fs.readFileSync(f)).replace(/<\/script>/gi, '<\\/script>');
    const cleanAttrs = `${pre} ${post}`.replace(/\s+/g, ' ').trim();
    return `<script${cleanAttrs ? ' ' + cleanAttrs : ''}>\n${jsText}\n</script>`;
  });

  // 3. Inline local <img src="./..."> as base64 data URI (up to 6MB per image)
  out = out.replace(/(<img\b[^>]*?\bsrc\s*=\s*)(["'])([^"']+)\2/gi, (full, prefix, quote, srcVal) => {
    const f = resolveRelFile(srcVal);
    if (!f || fs.statSync(f).size > 6 * 1024 * 1024) return full;
    const mime = getWebAssetMime(f).split(';')[0];
    const b64 = fs.readFileSync(f).toString('base64');
    return `${prefix}${quote}data:${mime};base64,${b64}${quote}`;
  });

  // 4. Inline local sibling interactive diagrams <iframe src="./global-lifecycle.html"> via srcdoc!
  out = out.replace(/<iframe\b([^>]*?)\bsrc\s*=\s*(["'])([^"']+)\2([^>]*)>/gi, (full, pre, _q, srcVal, post) => {
    const f = resolveRelFile(srcVal);
    if (!f || !/\.html?$/i.test(f) || fs.statSync(f).size > 8 * 1024 * 1024) return full;
    const childBundled = bundleHtmlForMobileTransfer(f, depth + 1);
    return `<iframe${pre} srcdoc="${escapeHtmlAttr(childBundled)}"${post}>`;
  });

  return out;
}

    lanApp.get('/lan/file/:docId', (req, res) => {
      const list = loadHistoryList();
      const entry = list.find((it) => it.docId === req.params.docId);
      if (!entry || !entry.filePath || !fs.existsSync(entry.filePath)) {
        return res.status(404).json({ error: '文档不存在或已被移动' });
      }
      const encodedName = encodeURIComponent(entry.fileName || path.basename(entry.filePath));
      if (getDocTypeByPath(entry.filePath) === 'html') {
        try {
          const bundledBuf = Buffer.from(bundleHtmlForMobileTransfer(entry.filePath), 'utf8');
          res.setHeader('Content-Type', 'text/html; charset=utf-8');
          res.setHeader('Content-Length', bundledBuf.length);
          res.setHeader('Content-Disposition', `attachment; filename="page.html"; filename*=UTF-8''${encodedName}`);
          return res.send(bundledBuf);
        } catch {
          // Fallback to raw file stream if bundling hits unexpected syntax
        }
      }
      const stat = fs.statSync(entry.filePath);
      res.setHeader('Content-Type', 'application/octet-stream');
      res.setHeader('Content-Length', stat.size);
      res.setHeader('Content-Disposition', `attachment; filename="book"; filename*=UTF-8''${encodedName}`);
      fs.createReadStream(entry.filePath, { highWaterMark: 65536 }).pipe(res);
    });

    lanApp.post('/lan/push-progress', (req, res) => {
      try {
        const body = req.body || {};
        const incomingBooks = Array.isArray(body.history) ? body.history : [];
        const incomingCols = Array.isArray(body.collections) ? body.collections : [];
        const incomingBookmarks = body.bookmarks && typeof body.bookmarks === 'object' ? body.bookmarks : {};
        const incomingDict = Array.isArray(body.pronunciationDict) ? body.pronunciationDict : null;

        // Merge collections
        const collections = loadCollectionsList();
        for (const c of incomingCols) {
          if (!c?.id || !c?.name) continue;
          if (!collections.some((x) => x.id === c.id)) {
            collections.push({ id: c.id, name: c.name, createdAt: c.createdAt || Date.now() });
          }
        }
        saveCollectionsList(collections);

        // Merge reading progress by newest lastOpenedAt (never overwrite desktop filePath!)
        const history = loadHistoryList();
        let mergedCount = 0;
        for (const inc of incomingBooks) {
          if (!inc?.docId && !inc?.fileName) continue;
          let idx = history.findIndex((h) => h.docId === inc.docId);
          if (idx < 0 && inc.fileName) {
            const incName = String(inc.fileName).toLowerCase();
            idx = history.findIndex(
              (h) => String(h.fileName || '').toLowerCase() === incName && (!inc.fileSize || !h.fileSize || Number(h.fileSize) === Number(inc.fileSize))
            );
          }
          if (idx >= 0) {
            const cur = history[idx];
            if ((inc.lastOpenedAt || 0) > (cur.lastOpenedAt || 0)) {
              history[idx] = {
                ...cur,
                currentPage: inc.currentPage ?? cur.currentPage,
                sentenceIndex: inc.sentenceIndex ?? cur.sentenceIndex,
                sentencePreview: inc.sentencePreview ?? cur.sentencePreview,
                totalPages: inc.totalPages || cur.totalPages,
                completed: typeof inc.completed === 'boolean' ? inc.completed : cur.completed,
                collectionId: inc.collectionId || cur.collectionId,
                lastOpenedAt: inc.lastOpenedAt,
              };
              mergedCount += 1;
            }
          }
        }
        if (mergedCount > 0) saveHistoryList(history);

        // Merge bookmarks
        const bmMap = loadBookmarksMap();
        for (const [docId, list] of Object.entries(incomingBookmarks)) {
          if (!Array.isArray(list)) continue;
          const curList = Array.isArray(bmMap[docId]) ? bmMap[docId] : [];
          for (const b of list) {
            if (!curList.some((x) => x.page === b.page && x.sentenceIndex === b.sentenceIndex)) {
              curList.push(b);
            }
          }
          curList.sort((a, b) => a.page - b.page || a.sentenceIndex - b.sentenceIndex);
          bmMap[docId] = curList;
        }
        saveBookmarksMap(bmMap);

        // Merge pronunciation dictionary
        if (incomingDict && incomingDict.length > 0) {
          const curDict = loadPronunciationDict() || [];
          const byFrom = new Map(curDict.map((r) => [r.from, r]));
          for (const r of incomingDict) {
            if (r?.from && r?.to && !byFrom.has(r.from)) {
              byFrom.set(r.from, { from: String(r.from).trim(), to: String(r.to).trim(), enabled: r.enabled !== false });
            }
          }
          savePronunciationDict(Array.from(byFrom.values()));
        }

        broadcastSseEvent('sync-updated', { mergedCount, at: Date.now() });
        res.json({ ok: true, mergedCount });
      } catch (err) {
        res.status(500).json({ error: '合并同步进度失败', detail: err?.message || String(err) });
      }
    });

    const srv = lanApp.listen(0, '0.0.0.0', () => {
      lanSyncServer = srv;
      lanSyncToken = token;
      lanSyncPort = srv.address().port;
      resetLanSyncIdleTimer();
      resolve({ port: lanSyncPort, token: lanSyncToken });
    });
    srv.on('error', reject);
  });
}

app.post('/api/lan-sync/start', async (req, res) => {
  try {
    const { port, token } = await ensureLanSyncServer();
    const candidates = getLanIpv4Candidates();
    const preferredIp =
      req.body?.ip && candidates.some((c) => c.address === req.body.ip)
        ? req.body.ip
        : candidates[0]?.address || '127.0.0.1';
    const syncUrl = `http://${preferredIp}:${port}/sync?token=${token}`;
    const shortCode = `${preferredIp}:${port}/${token}`;
    const qrSvg = generateQrSvg(syncUrl, 210);
    res.json({
      ok: true,
      ip: preferredIp,
      ips: candidates,
      port,
      token,
      syncUrl,
      shortCode,
      qrSvg,
    });
  } catch (err) {
    res.status(500).json({ error: '启动局域网同步服务失败', detail: err?.message || String(err) });
  }
});

app.post('/api/lan-sync/stop', (_req, res) => {
  stopLanSyncServer();
  res.json({ ok: true });
});

function callOfflineWorker(payload, timeoutMs = 20000) {
  return new Promise((resolve, reject) => {
    let proc;
    try {
      proc = ensureOfflineWorker();
    } catch (err) {
      return reject(err);
    }

    const id = ++offlineReqSeq;
    const timer = setTimeout(() => {
      offlinePending.delete(id);
      reject(new Error('Windows 离线语音合成超时'));
    }, timeoutMs);

    offlinePending.set(id, { resolve, reject, timer });
    proc.stdin.write(`${JSON.stringify({ id, ...payload })}\n`, 'utf8');
  });
}

let cachedOfflineVoices = null;

const MAC_VOICE_LABELS = {
  Tingting: '婷婷 · macOS 离线女声 (普通话)',
  'Ting-Ting': '婷婷 · macOS 离线女声 (普通话)',
  Meijia: '美嘉 · macOS 离线女声 (中国台湾)',
  'Mei-Jia': '美嘉 · macOS 离线女声 (中国台湾)',
  Sinji: '善怡 · macOS 离线女声 (粤语)',
  'Sin-ji': '善怡 · macOS 离线女声 (粤语)',
  Samantha: 'Samantha · macOS 离线英语女声 (en-US)',
  Alex: 'Alex · macOS 离线英语男声 (en-US)',
  Daniel: 'Daniel · macOS 离线英语男声 (en-GB)',
};

function listMacOfflineVoices() {
  return new Promise((resolve) => {
    execFile('say', ['-v', '?'], { maxBuffer: 2 * 1024 * 1024, timeout: 8000 }, (err, stdout) => {
      if (err) {
        return resolve({ available: false, backend: 'mac-say', voices: [], error: err.message });
      }
      const parsed = [];
      const seen = new Set();
      for (const rawLine of String(stdout || '').split(/\r?\n/)) {
        const m = rawLine.match(/^(.+?)\s+([a-z]{2}_[A-Z]{2})\s+#/);
        if (!m) continue;
        const name = m[1].trim();
        const locale = m[2].replace('_', '-');
        const lowerLoc = locale.toLowerCase();
        if (!lowerLoc.startsWith('zh') && !lowerLoc.startsWith('en-us') && !lowerLoc.startsWith('en-gb')) {
          continue;
        }
        if (seen.has(name)) continue;
        seen.add(name);
        parsed.push({
          shortName: name,
          locale,
          gender: 'Female',
          label: MAC_VOICE_LABELS[name] || `${name} · macOS 离线语音 (${locale})`,
        });
      }
      parsed.sort((a, b) => {
        const prio = ['Tingting', 'Ting-Ting', 'Meijia', 'Mei-Jia', 'Sinji', 'Sin-ji', 'Samantha', 'Alex'];
        const ia = prio.indexOf(a.shortName);
        const ib = prio.indexOf(b.shortName);
        if (ia !== -1 && ib !== -1) return ia - ib;
        if (ia !== -1) return -1;
        if (ib !== -1) return 1;
        const azh = a.locale.toLowerCase().startsWith('zh');
        const bzh = b.locale.toLowerCase().startsWith('zh');
        if (azh && !bzh) return -1;
        if (!azh && bzh) return 1;
        return a.shortName.localeCompare(b.shortName);
      });
      resolve({ available: parsed.length > 0, backend: 'mac-say', voices: parsed });
    });
  });
}

function synthesizeMacOfflineWav(text, voice, speed) {
  return new Promise((resolve, reject) => {
    const tmpBase = path.join(os.tmpdir(), `doc_tts_${process.pid}_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`);
    const txtFile = `${tmpBase}.txt`;
    const wavFile = `${tmpBase}.wav`;
    fs.writeFileSync(txtFile, text, 'utf8');

    const wpm = Math.round(Math.min(540, Math.max(95, 185 * speed)));
    const args = [];
    if (voice) args.push('-v', voice);
    args.push('-r', String(wpm), '-f', txtFile, '-o', wavFile, '--data-format=LEI16@22050');

    execFile('say', args, { timeout: 25000 }, (err) => {
      try { fs.unlinkSync(txtFile); } catch {}
      if (err) {
        try { fs.unlinkSync(wavFile); } catch {}
        return reject(err);
      }
      try {
        const buf = fs.readFileSync(wavFile);
        try { fs.unlinkSync(wavFile); } catch {}
        resolve(buf);
      } catch (readErr) {
        reject(readErr);
      }
    });
  });
}

app.get('/api/offline/voices', async (_req, res) => {
  try {
    if (cachedOfflineVoices) {
      return res.json(cachedOfflineVoices);
    }
    if (isMac) {
      cachedOfflineVoices = await listMacOfflineVoices();
      return res.json(cachedOfflineVoices);
    }
    if (!isWin) {
      return res.json({ available: false, voices: [], error: '当前系统请使用浏览器离线语音' });
    }
    const resp = await callOfflineWorker({ cmd: 'voices' }, 10000);
    if (!resp.ok) {
      return res.json({ available: false, voices: [], error: resp.error });
    }
    const voices = (Array.isArray(resp.voices) ? resp.voices : [])
      .map((v) => ({
        shortName: v.id || v.name,
        locale: v.lang || 'zh-CN',
        gender: v.gender || 'Female',
        label:
          OFFLINE_VOICE_LABELS[v.name] ||
          `${v.name} (${v.gender === 'Male' ? '男声' : '女声'} / ${v.lang})`,
      }))
      .sort((a, b) => {
        const order = ['Microsoft Yaoyao', 'Microsoft Kangkang', 'Microsoft Huihui', 'Microsoft Huihui Desktop'];
        const ia = order.indexOf(a.shortName);
        const ib = order.indexOf(b.shortName);
        if (ia !== -1 && ib !== -1) return ia - ib;
        if (ia !== -1) return -1;
        if (ib !== -1) return 1;
        if (a.locale.toLowerCase().startsWith('zh') && !b.locale.toLowerCase().startsWith('zh')) return -1;
        if (!a.locale.toLowerCase().startsWith('zh') && b.locale.toLowerCase().startsWith('zh')) return 1;
        return a.shortName.localeCompare(b.shortName);
      });

    cachedOfflineVoices = { available: voices.length > 0, backend: resp.backend, voices };
    res.json(cachedOfflineVoices);
  } catch (err) {
    res.json({ available: false, voices: [], error: err?.message || '无法加载本地语音' });
  }
});

app.post('/api/offline/tts', async (req, res) => {
  const { text, voice = '', speed = 1.0 } = req.body || {};
  const cleanText = sanitizeTextForTTS(text);
  if (!cleanText || !hasSpeakableContent(cleanText)) {
    return res.status(204).end();
  }

  const clampedSpeed = Math.min(3.0, Math.max(0.5, Number(speed) || 1.0));
  const cacheKey = `offline|${voice}|${clampedSpeed.toFixed(2)}|${cleanText}`;
  const cached = getCachedAudio(cacheKey);
  if (cached) {
    res.setHeader('Content-Type', 'audio/wav');
    res.setHeader('Content-Length', cached.length);
    res.setHeader('Cache-Control', 'no-store');
    return res.send(cached);
  }

  try {
    let buf;
    if (isMac) {
      buf = await synthesizeMacOfflineWav(cleanText, voice, clampedSpeed);
    } else if (isWin) {
      const resp = await callOfflineWorker(
        { cmd: 'speak', text: cleanText, voice, speed: clampedSpeed },
        25000
      );
      if (!resp.ok || !resp.audioBase64) {
        return res.status(502).json({ error: resp.error || 'Windows 离线语音合成失败' });
      }
      buf = Buffer.from(resp.audioBase64, 'base64');
    } else {
      return res.status(501).json({ error: '当前系统不支持原生离线语音' });
    }
    if (!buf || buf.length === 0) return res.status(204).end();

    setCachedAudio(cacheKey, buf);
    res.setHeader('Content-Type', 'audio/wav');
    res.setHeader('Content-Length', buf.length);
    res.setHeader('Cache-Control', 'no-store');
    return res.send(buf);
  } catch (err) {
    res.status(502).json({
      error: isMac ? 'macOS 离线语音合成失败' : 'Windows 离线语音合成失败',
      detail: err?.message || String(err),
    });
  }
});

// ================= MP3 Export Job Queue =================
const exportJobs = new Map();

setInterval(() => {
  const now = Date.now();
  for (const [id, job] of exportJobs.entries()) {
    if (now - job.updatedAt > 15 * 60 * 1000) {
      exportJobs.delete(id);
    }
  }
}, 60 * 1000).unref();

function buildExportChunks(segments, maxChars = 500) {
  const chunks = [];
  let current = '';

  for (const raw of segments) {
    const s = sanitizeTextForTTS(raw);
    if (!s || !hasSpeakableContent(s)) continue;

    if (s.length > maxChars) {
      if (current) {
        chunks.push(current);
        current = '';
      }
      for (let i = 0; i < s.length; i += maxChars) {
        chunks.push(s.slice(i, i + maxChars));
      }
      continue;
    }

    if (current && current.length + 1 + s.length > maxChars) {
      chunks.push(current);
      current = s;
    } else {
      current = current ? `${current} ${s}` : s;
    }
  }

  if (current) {
    chunks.push(current);
  }
  return chunks;
}

app.post('/api/export/start', (req, res) => {
  const {
    segments = [],
    voice = 'zh-CN-XiaoxiaoNeural',
    speed = 1.0,
    pitch = 0,
    filename = 'pdf-audio.mp3',
  } = req.body || {};

  if (!Array.isArray(segments) || segments.length === 0) {
    return res.status(400).json({ error: '没有可导出的文本内容' });
  }

  const chunks = buildExportChunks(segments);
  if (chunks.length === 0) {
    return res.status(400).json({ error: '所选页面没有可朗读的文字' });
  }

  const id = crypto.randomUUID();
  const safeBaseName =
    String(filename)
      .replace(/\.mp3$/i, '')
      .replace(/[\\/:*?"<>|]/g, '_')
      .trim() || 'pdf-audio';

  const controller = new AbortController();
  const job = {
    id,
    status: 'running',
    completed: 0,
    total: chunks.length,
    filename: `${safeBaseName}.mp3`,
    buffer: null,
    error: null,
    controller,
    updatedAt: Date.now(),
  };

  exportJobs.set(id, job);

  (async () => {
    const results = new Array(chunks.length).fill(null);
    let nextIndex = 0;
    const concurrency = Math.min(3, chunks.length);

    async function worker() {
      while (true) {
        if (controller.signal.aborted) return;
        const idx = nextIndex++;
        if (idx >= chunks.length) return;

        const audioBuf = await synthesizeChunk(chunks[idx], {
          voice,
          speed,
          pitch,
          signal: controller.signal,
          highQuality: true,
        });

        results[idx] = audioBuf;
        job.completed += 1;
        job.updatedAt = Date.now();
      }
    }

    try {
      await Promise.all(Array.from({ length: concurrency }, () => worker()));
      if (controller.signal.aborted) {
        job.status = 'cancelled';
        return;
      }

      const validBuffers = results.filter((b) => b && b.length > 0);
      if (validBuffers.length === 0) {
        job.status = 'error';
        job.error = '合成结果为空，请检查所选语音是否与文档语言匹配';
        return;
      }

      job.buffer = Buffer.concat(validBuffers);
      job.status = 'done';
      job.updatedAt = Date.now();
    } catch (err) {
      if (controller.signal.aborted || err?.name === 'AbortError') {
        job.status = 'cancelled';
      } else {
        job.status = 'error';
        job.error = err?.message || 'MP3 导出失败';
      }
      job.updatedAt = Date.now();
    }
  })();

  res.json({ jobId: id, total: chunks.length });
});

app.get('/api/export/status/:id', (req, res) => {
  const job = exportJobs.get(req.params.id);
  if (!job) {
    return res.status(404).json({ error: '导出任务不存在或已过期' });
  }
  job.updatedAt = Date.now();
  res.json({
    status: job.status,
    completed: job.completed,
    total: job.total,
    percent: job.total > 0 ? Math.round((job.completed / job.total) * 100) : 0,
    error: job.error,
  });
});

app.post('/api/export/cancel/:id', (req, res) => {
  const job = exportJobs.get(req.params.id);
  if (!job) {
    return res.status(404).json({ error: '导出任务不存在' });
  }
  job.controller.abort();
  job.status = 'cancelled';
  job.updatedAt = Date.now();
  res.json({ ok: true });
});

app.get('/api/export/download/:id', (req, res) => {
  const job = exportJobs.get(req.params.id);
  if (!job || job.status !== 'done' || !job.buffer) {
    return res.status(404).json({ error: '音频文件尚未就绪或已过期' });
  }

  const encodedName = encodeURIComponent(job.filename);
  res.setHeader('Content-Type', 'audio/mpeg');
  res.setHeader('Content-Length', job.buffer.length);
  res.setHeader(
    'Content-Disposition',
    `attachment; filename="audio.mp3"; filename*=UTF-8''${encodedName}`
  );
  res.send(job.buffer);
});

// ================= Desktop App Window Launcher =================
function findAppBrowser() {
  if (isMac) {
    const home = os.homedir();
    const macCandidates = [
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
      path.join(home, 'Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge'),
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      path.join(home, 'Applications/Google Chrome.app/Contents/MacOS/Google Chrome'),
      '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
      '/Applications/Chromium.app/Contents/MacOS/Chromium',
    ];
    return macCandidates.find((p) => p && fs.existsSync(p)) || null;
  }
  const candidates = [
    path.join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'Microsoft\\Edge\\Application\\msedge.exe'),
    path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Microsoft\\Edge\\Application\\msedge.exe'),
    path.join(process.env.LOCALAPPDATA || '', 'Microsoft\\Edge\\Application\\msedge.exe'),
    path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Google\\Chrome\\Application\\chrome.exe'),
    path.join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'Google\\Chrome\\Application\\chrome.exe'),
    path.join(process.env.LOCALAPPDATA || '', 'Google\\Chrome\\Application\\chrome.exe'),
  ];
  return candidates.find((p) => p && fs.existsSync(p)) || null;
}

function launchDesktopWindow(url) {
  const browserPath = findAppBrowser();
  if (browserPath) {
    const profileDir = path.join(fallbackDataDir, 'window-profile');
    try {
      fs.mkdirSync(profileDir, { recursive: true });
    } catch {
      // ignore
    }

    const child = spawn(
      browserPath,
      [
        `--app=${url}`,
        '--window-size=1320,860',
        `--user-data-dir=${profileDir}`,
        '--no-first-run',
        '--no-default-browser-check',
      ],
      { detached: true, stdio: 'ignore', windowsHide: false }
    );

    child.on('exit', () => {
      if (activeClients <= 0) {
        scheduleShutdown(2000);
      }
    });
    child.unref();
    logToFile(`Launched desktop window via ${browserPath} at ${url}`);
  } else if (isMac) {
    const child = spawn('open', [url], {
      detached: true,
      stdio: 'ignore',
    });
    child.unref();
    logToFile(`Launched default macOS browser at ${url}`);
  } else {
    const child = spawn('cmd.exe', ['/c', 'start', '', url], {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
    });
    child.unref();
    logToFile(`Launched default browser at ${url}`);
  }

  setTimeout(() => {
    if (!hasEverConnected && activeClients === 0) {
      logToFile('No client connected within startup timeout; exiting.');
      process.exit(0);
    }
  }, 45000).unref();
}

function startServer(port, attemptsLeft = 20) {
  const server = app.listen(port, '127.0.0.1', () => {
    serverRef = server;
    const url = `http://127.0.0.1:${port}`;
    logToFile(`Server listening on ${url} | historyDir=${historyDir}`);

    if (!isSeaApp || noBrowserArg) {
      console.log('');
      console.log('===============================================');
      console.log('  PDF 语音朗读工具已启动！');
      console.log(`  请在浏览器打开: http://localhost:${port}`);
      console.log(`  历史进度目录: ${historyDir}`);
      console.log('  按 Ctrl + C 即可停止服务');
      console.log('===============================================');
      console.log('');
    }

    if (isDesktopExeMode) {
      launchDesktopWindow(url);
    }
  });

  server.on('error', (err) => {
    if (err.code === 'EADDRINUSE' && attemptsLeft > 0) {
      startServer(port + 1, attemptsLeft - 1);
    } else {
      logToFile(`Failed to start server: ${err?.stack || err}`);
      console.error('启动服务失败:', err);
      process.exit(1);
    }
  });
}

startServer(DEFAULT_PORT);
