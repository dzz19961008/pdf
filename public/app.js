/**
 * ============================================================================
 * public/app.js — 文档语音朗读工具前端核心控制器（原生 ES Module，零框架构建）
 * ============================================================================
 *
 * 【模块划分导读】
 * 1. State & DOM 缓存        集中管理文档状态、朗读设置、书架合集、书签、目录与睡眠定时器状态
 * 2. 降噪过滤引擎            analyzeSentence() 依次执行：页眉/页码 -> 网址链接 -> 元信息行 -> 代码与符号堆过滤
 * 3. 阅读时长估算            countSpeakableStats() + scanDocumentDurationInBackground() 后台分批统计（大文档不卡顿）
 * 4. PDF 行重建与分句        extractPageText() 利用 X/Y 坐标与字高还原视觉行，智能合并中文/英文断行再按标点分句
 * 5. 书架合集与排序          loadHistoryBookshelf() / getFilteredSortedBooks() / 文件夹批量导入与合集连播播放列表
 * 6. 导航抽屉三合一          PDF/Word/MD/TXT 章节目录 + 全文异步搜索 + 句级书签与 Markdown 笔记导出
 * 7. 双引擎无缝音频播放      playFromSentence() + 预加载队列(prefetchUpcoming) + 3.0x~5.0x 保音高倍速衔接
 * 8. 桌面窗口生命周期        EventSource('/api/lifecycle') + beforeunload(sendBeacon) 确保关窗保存进度并干净退出
 */
import * as pdfjsLib from '/pdfjs/build/pdf.min.mjs';

pdfjsLib.GlobalWorkerOptions.workerSrc = '/pdfjs/build/pdf.worker.min.mjs';

// ================= State =================
const STORAGE_KEY = 'pdf_reader_tts_prefs_v2';

const state = {
  mode: 'empty', // 'empty' | 'pdf' | 'demo'
  docType: '', // 'pdf' | 'html' | 'epub' | 'docx' | 'md' | 'txt'
  livePreviewUrl: '',
  fullPreviewMode: false,
  pdfDoc: null,
  richPages: [], // [{ pageNum, html, paragraphs: [{ text, isCode }] }]
  docId: '',
  fileName: '',
  filePath: '',
  fileSize: 0,
  fileMtimeMs: 0,
  collectionId: '',
  completed: false,
  isCachedCopy: false,
  totalPages: 0,
  currentPage: 1,
  zoom: 1.0,
  fitWidth: true,

  // Reading & denoising preferences
  smartJoin: true,
  skipUrls: true,
  skipHeaderFooter: true,
  skipMeta: true,
  skipCode: true,
  autoScroll: true,
  autoNextPage: true,
  autoNextBook: true,
  desktopSubtitle: false,
  globalHotkeys: true,
  readerFontSize: 15,
  readerLineHeight: 1.72,
  pronunciationDict: [
    { from: 'k8s', to: 'Kubernetes', enabled: true },
    { from: 'RAG', to: 'R A G', enabled: true },
    { from: 'SQL', to: 'S Q L', enabled: true },
    { from: 'Nginx', to: 'engine x', enabled: true },
  ],
  loopMode: 'off', // 'off' | 'single' | 'ab'
  loopA: -1,
  loopB: -1,
  loopTargetCount: 0, // 0 = infinite
  loopDoneCount: 0,

  // Page text cache: key -> { paragraphs, flat }
  pageTextCache: new Map(),

  // Document-wide reading duration statistics
  docStats: {
    scanToken: 0,
    scanning: false,
    scannedPages: 0,
    // Map<pageNum, { rawCjk, rawWords, cleanCjk, cleanWords, sentences }>
    pages: new Map(),
  },

  // History bookshelf, collections, bookmarks, outline & search
  historyItems: [],
  collections: [],
  activeCollectionId: '__all__', // '__all__' | '__ungrouped__' | collectionId
  shelfSort: 'recent', // 'recent' | 'name-asc' | 'name-desc' | 'added-desc' | 'mtime-desc'
  shelfSearch: '',
  unreadOnly: false,
  batchMode: false,
  selectedDocIds: new Set(),
  lastClickedDocId: '',
  draggingDocIds: [],
  historyDir: '',
  pendingFolderScan: null,
  collectionModalCtx: { mode: 'create', colId: '' },
  bookmarks: [], // [{ id, page, sentenceIndex, text, createdAt }]
  outlineItems: [], // [{ title, page, level }]
  drawerOpen: false,
  drawerTab: 'outline', // 'outline' | 'search' | 'bookmarks'
  searchToken: 0,

  // Sleep timer
  sleepMode: 'off', // 'off' | 'minutes' | 'page'
  sleepEndAt: 0,
  sleepInterval: null,

  // Demo content
  demoPages: [
    [
      '欢迎使用本地 PDF 语音朗读工具！现在你正在收听示例文本，可以直接体验语速调节、音色切换、句级书签收藏以及点击任意句子跳转朗读。',
      'source: https://example.com/demo/very-long-random-id-6963289eb0fc2e001bb052eb',
      'fetched: 2026-09-10',
      '本工具同时支持微软 Edge 在线神经语音和浏览器内置离线语音。在联网状态下，Edge 神经语音拥有非常自然的人声语调，并支持将选定页面或整本 PDF 一键导出为 MP3 音频文件。',
      '你可以拖动底部的语速滑块，或者点击 0.75x、1.0x、1.25x、1.5x、2.0x 快捷按钮实时改变朗读速度；也可以使用键盘方括号键 [ 和 ] 快速微调语速。',
      '点击左上角「书架」可返回首页查看最近阅读历史，或点击右上角「打开 PDF」选择电脑里的 PDF 文件自动记录进度、随时断点续听。'
    ],
    [
      '这是示例文本的第二页。当开启「连播下页」时，第一页读完后会自动无缝翻页并继续朗读。',
      'const demoCode = arr.filter(x => x.id !== 0).map(x => x.value);',
      '针对中文与英文混排的技术文档，工具内置了网址、页眉页码、元信息行与代码段智能降噪，让你专注于真正有价值的正文内容。',
      'Enjoy listening to your documents at your own pace, whether you are reviewing technical papers, reading e-books, or proofreading drafts.'
    ]
  ],

  // Speech settings
  engine: 'edge', // 'edge' | 'browser'
  speed: 1.0,
  volume: 1.0,
  edgeVoices: [],
  edgeOnline: true,
  selectedEdgeVoice: 'zh-CN-XiaoxiaoNeural',
  offlineNativeAvailable: false,
  offlineVoices: [],
  selectedOfflineVoice: '',
  browserVoices: [],
  selectedBrowserVoiceURI: '',

  // Playback state
  isPlaying: false,
  isPaused: false,
  isLoadingAudio: false,
  activeSentenceIndex: -1,
  playToken: 0,

  // Audio playback handles
  audioEl: new Audio(),
  audioBaseSpeed: 1.0,
  audioBlobCache: new Map(),
  prefetchInFlight: new Map(),
  activeFetchController: null,
  currentUtterance: null,

  // Export job
  exportJobId: null,
  exportPollTimer: null,
};

// ================= DOM Elements =================
const els = {
  backHomeBtn: document.getElementById('backHomeBtn'),
  brandBlock: document.getElementById('brandBlock'),
  fileInput: document.getElementById('fileInput'),
  openFileBtn: document.getElementById('openFileBtn'),
  dropSelectBtn: document.getElementById('dropSelectBtn'),
  importFolderBtn: document.getElementById('importFolderBtn'),
  loadDemoBtn: document.getElementById('loadDemoBtn'),
  exportBtn: document.getElementById('exportBtn'),
  bookSwitchGroup: document.getElementById('bookSwitchGroup'),
  prevBookBtn: document.getElementById('prevBookBtn'),
  nextBookBtn: document.getElementById('nextBookBtn'),
  fileBadge: document.getElementById('fileBadge'),
  durationBadge: document.getElementById('durationBadge'),
  toggleDrawerBtn: document.getElementById('toggleDrawerBtn'),
  drawerBookmarkCount: document.getElementById('drawerBookmarkCount'),
  themeBtn: document.getElementById('themeBtn'),
  themeIconSun: document.getElementById('themeIconSun'),
  themeIconSepia: document.getElementById('themeIconSepia'),
  themeIconMoon: document.getElementById('themeIconMoon'),
  shortcutsBtn: document.getElementById('shortcutsBtn'),
  lanSyncBtn: document.getElementById('lanSyncBtn'),

  emptyState: document.getElementById('emptyState'),
  dropzone: document.getElementById('dropzone'),
  collectionTabs: document.getElementById('collectionTabs'),
  collectionActions: document.getElementById('collectionActions'),
  renameCollectionBtn: document.getElementById('renameCollectionBtn'),
  deleteCollectionBtn: document.getElementById('deleteCollectionBtn'),
  shelfSearchInput: document.getElementById('shelfSearchInput'),
  unreadOnlyToggle: document.getElementById('unreadOnlyToggle'),
  shelfSortSelect: document.getElementById('shelfSortSelect'),
  batchModeBtn: document.getElementById('batchModeBtn'),
  batchActionBar: document.getElementById('batchActionBar'),
  batchSelectAllBtn: document.getElementById('batchSelectAllBtn'),
  batchSelectedCount: document.getElementById('batchSelectedCount'),
  batchMoveBtn: document.getElementById('batchMoveBtn'),
  batchDeleteBtn: document.getElementById('batchDeleteBtn'),
  batchExitBtn: document.getElementById('batchExitBtn'),
  historyGrid: document.getElementById('historyGrid'),
  historyEmptyHint: document.getElementById('historyEmptyHint'),
  openHistoryFolderBtn: document.getElementById('openHistoryFolderBtn'),

  workspace: document.getElementById('workspace'),
  sideDrawer: document.getElementById('sideDrawer'),
  closeDrawerBtn: document.getElementById('closeDrawerBtn'),
  drawerTabs: document.querySelectorAll('.drawer-tab'),
  tabBookmarkCount: document.getElementById('tabBookmarkCount'),
  drawerTabOutline: document.getElementById('drawerTabOutline'),
  drawerTabSearch: document.getElementById('drawerTabSearch'),
  drawerTabBookmarks: document.getElementById('drawerTabBookmarks'),
  outlineList: document.getElementById('outlineList'),
  searchInput: document.getElementById('searchInput'),
  searchRunBtn: document.getElementById('searchRunBtn'),
  searchMeta: document.getElementById('searchMeta'),
  searchResults: document.getElementById('searchResults'),
  bookmarksSummary: document.getElementById('bookmarksSummary'),
  exportBookmarksBtn: document.getElementById('exportBookmarksBtn'),
  bookmarksList: document.getElementById('bookmarksList'),

  pdfPane: document.getElementById('pdfPane'),
  paneResizer: document.getElementById('paneResizer'),
  prevPageBtn: document.getElementById('prevPageBtn'),
  nextPageBtn: document.getElementById('nextPageBtn'),
  pageInput: document.getElementById('pageInput'),
  pageCount: document.getElementById('pageCount'),
  zoomOutBtn: document.getElementById('zoomOutBtn'),
  zoomInBtn: document.getElementById('zoomInBtn'),
  zoomFitBtn: document.getElementById('zoomFitBtn'),
  zoomLabel: document.getElementById('zoomLabel'),
  fullPreviewBtn: document.getElementById('fullPreviewBtn'),
  pdfCanvasWrap: document.getElementById('pdfCanvasWrap'),
  pdfCanvas: document.getElementById('pdfCanvas'),
  htmlLiveFrame: document.getElementById('htmlLiveFrame'),
  docHtmlView: document.getElementById('docHtmlView'),
  demoPreviewNotice: document.getElementById('demoPreviewNotice'),

  textPaneTitle: document.getElementById('textPaneTitle'),
  sentenceCountBadge: document.getElementById('sentenceCountBadge'),
  pageDurationBadge: document.getElementById('pageDurationBadge'),
  filterMenuBtn: document.getElementById('filterMenuBtn'),
  filterMenuLabel: document.getElementById('filterMenuLabel'),
  filterPopover: document.getElementById('filterPopover'),
  skipUrlsToggle: document.getElementById('skipUrlsToggle'),
  skipHeaderFooterToggle: document.getElementById('skipHeaderFooterToggle'),
  skipMetaToggle: document.getElementById('skipMetaToggle'),
  skipCodeToggle: document.getElementById('skipCodeToggle'),
  smartJoinToggle: document.getElementById('smartJoinToggle'),
  globalHotkeyToggle: document.getElementById('globalHotkeyToggle'),
  textFontDownBtn: document.getElementById('textFontDownBtn'),
  textFontUpBtn: document.getElementById('textFontUpBtn'),
  textFontSizeLabel: document.getElementById('textFontSizeLabel'),
  lineHeightGroup: document.getElementById('lineHeightGroup'),
  openPronDictBtn: document.getElementById('openPronDictBtn'),
  pronDictCount: document.getElementById('pronDictCount'),
  autoScrollToggle: document.getElementById('autoScrollToggle'),
  copyTextBtn: document.getElementById('copyTextBtn'),
  textContainer: document.getElementById('textContainer'),
  sentenceList: document.getElementById('sentenceList'),

  prevSentBtn: document.getElementById('prevSentBtn'),
  playPauseBtn: document.getElementById('playPauseBtn'),
  playIcon: document.getElementById('playIcon'),
  pauseIcon: document.getElementById('pauseIcon'),
  loadingSpinner: document.getElementById('loadingSpinner'),
  stopBtn: document.getElementById('stopBtn'),
  nextSentBtn: document.getElementById('nextSentBtn'),

  progressStatus: document.getElementById('progressStatus'),
  progressCounter: document.getElementById('progressCounter'),
  progressBar: document.getElementById('progressBar'),

  speedSlider: document.getElementById('speedSlider'),
  speedValueBadge: document.getElementById('speedValueBadge'),
  speedPresets: document.getElementById('speedPresets'),

  engineEdgeBtn: document.getElementById('engineEdgeBtn'),
  engineBrowserBtn: document.getElementById('engineBrowserBtn'),
  edgeOnlineDot: document.getElementById('edgeOnlineDot'),
  voiceSelect: document.getElementById('voiceSelect'),
  volumeSlider: document.getElementById('volumeSlider'),
  volumeLabel: document.getElementById('volumeLabel'),
  autoNextPageToggle: document.getElementById('autoNextPageToggle'),
  autoNextBookToggle: document.getElementById('autoNextBookToggle'),

  importFolderModal: document.getElementById('importFolderModal'),
  closeImportModalBtn: document.getElementById('closeImportModalBtn'),
  importFolderSummary: document.getElementById('importFolderSummary'),
  importGroupsPreview: document.getElementById('importGroupsPreview'),
  singleTargetBox: document.getElementById('singleTargetBox'),
  importNewColName: document.getElementById('importNewColName'),
  importExistingColRow: document.getElementById('importExistingColRow'),
  importExistingColSelect: document.getElementById('importExistingColSelect'),
  cancelImportBtn: document.getElementById('cancelImportBtn'),
  confirmImportBtn: document.getElementById('confirmImportBtn'),

  collectionModal: document.getElementById('collectionModal'),
  collectionModalTitle: document.getElementById('collectionModalTitle'),
  closeColModalBtn: document.getElementById('closeColModalBtn'),
  collectionNameInput: document.getElementById('collectionNameInput'),
  cancelColModalBtn: document.getElementById('cancelColModalBtn'),
  confirmColModalBtn: document.getElementById('confirmColModalBtn'),

  moveCollectionModal: document.getElementById('moveCollectionModal'),
  closeMoveColBtn: document.getElementById('closeMoveColBtn'),
  moveColBookName: document.getElementById('moveColBookName'),
  moveColOptions: document.getElementById('moveColOptions'),

  sleepTimerBtn: document.getElementById('sleepTimerBtn'),
  sleepTimerLabel: document.getElementById('sleepTimerLabel'),
  sleepPopover: document.getElementById('sleepPopover'),
  desktopSubtitleBtn: document.getElementById('desktopSubtitleBtn'),
  loopBtn: document.getElementById('loopBtn'),
  loopBtnLabel: document.getElementById('loopBtnLabel'),
  loopPopover: document.getElementById('loopPopover'),

  pronDictModal: document.getElementById('pronDictModal'),
  closePronDictBtn: document.getElementById('closePronDictBtn'),
  pronFromInput: document.getElementById('pronFromInput'),
  pronToInput: document.getElementById('pronToInput'),
  pronAddBtn: document.getElementById('pronAddBtn'),
  pronDictList: document.getElementById('pronDictList'),
  pronResetBtn: document.getElementById('pronResetBtn'),
  pronDoneBtn: document.getElementById('pronDoneBtn'),

  lanSyncModal: document.getElementById('lanSyncModal'),
  closeLanSyncBtn: document.getElementById('closeLanSyncBtn'),
  lanQrBox: document.getElementById('lanQrBox'),
  lanIpSwitchRow: document.getElementById('lanIpSwitchRow'),
  lanIpSelect: document.getElementById('lanIpSelect'),
  lanShortCode: document.getElementById('lanShortCode'),
  copyLanCodeBtn: document.getElementById('copyLanCodeBtn'),
  lanSyncStatus: document.getElementById('lanSyncStatus'),

  exportModal: document.getElementById('exportModal'),
  closeExportModalBtn: document.getElementById('closeExportModalBtn'),
  exportCurPageNum: document.getElementById('exportCurPageNum'),
  exportTotalPageNum: document.getElementById('exportTotalPageNum'),
  exportStartPage: document.getElementById('exportStartPage'),
  exportEndPage: document.getElementById('exportEndPage'),
  exportVoiceLabel: document.getElementById('exportVoiceLabel'),
  exportSpeedLabel: document.getElementById('exportSpeedLabel'),
  exportProgressBox: document.getElementById('exportProgressBox'),
  exportProgressText: document.getElementById('exportProgressText'),
  exportProgressPct: document.getElementById('exportProgressPct'),
  exportProgressFill: document.getElementById('exportProgressFill'),
  cancelExportBtn: document.getElementById('cancelExportBtn'),
  startExportBtn: document.getElementById('startExportBtn'),

  shortcutsModal: document.getElementById('shortcutsModal'),
  closeShortcutsBtn: document.getElementById('closeShortcutsBtn'),
  dragOverlay: document.getElementById('dragOverlay'),
  toast: document.getElementById('toast'),
};

// ================= Helpers & Preferences =================
let toastTimer = null;
function showToast(message, duration = 2800) {
  els.toast.textContent = message;
  els.toast.classList.remove('hidden');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    els.toast.classList.add('hidden');
  }, duration);
}

function loadPrefs() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY) || localStorage.getItem('pdf_reader_tts_prefs_v1');
    if (!raw) return;
    const prefs = JSON.parse(raw);
    if (typeof prefs.speed === 'number' && prefs.speed >= 0.5 && prefs.speed <= 5.0) state.speed = prefs.speed;
    if (typeof prefs.volume === 'number' && prefs.volume >= 0 && prefs.volume <= 1) state.volume = prefs.volume;
    if (prefs.engine === 'edge' || prefs.engine === 'browser') state.engine = prefs.engine;
    if (prefs.selectedEdgeVoice) state.selectedEdgeVoice = prefs.selectedEdgeVoice;
    if (prefs.selectedOfflineVoice) state.selectedOfflineVoice = prefs.selectedOfflineVoice;
    if (prefs.selectedBrowserVoiceURI) state.selectedBrowserVoiceURI = prefs.selectedBrowserVoiceURI;
    if (prefs.theme === 'dark' || prefs.theme === 'sepia' || prefs.theme === 'light') {
      applyTheme(prefs.theme, false);
    }
    if (typeof prefs.skipUrls === 'boolean') state.skipUrls = prefs.skipUrls;
    if (typeof prefs.skipHeaderFooter === 'boolean') state.skipHeaderFooter = prefs.skipHeaderFooter;
    if (typeof prefs.skipMeta === 'boolean') state.skipMeta = prefs.skipMeta;
    if (typeof prefs.skipCode === 'boolean') state.skipCode = prefs.skipCode;
    if (typeof prefs.smartJoin === 'boolean') state.smartJoin = prefs.smartJoin;
    if (typeof prefs.autoNextBook === 'boolean') state.autoNextBook = prefs.autoNextBook;
    if (typeof prefs.globalHotkeys === 'boolean') state.globalHotkeys = prefs.globalHotkeys;
    if (typeof prefs.readerFontSize === 'number' && prefs.readerFontSize >= 12 && prefs.readerFontSize <= 26) {
      state.readerFontSize = prefs.readerFontSize;
    }
    if (typeof prefs.readerLineHeight === 'number' && prefs.readerLineHeight >= 1.3 && prefs.readerLineHeight <= 2.4) {
      state.readerLineHeight = prefs.readerLineHeight;
    }
    if (Array.isArray(prefs.pronunciationDict)) {
      state.pronunciationDict = prefs.pronunciationDict;
    }
    if (typeof prefs.shelfSort === 'string') state.shelfSort = prefs.shelfSort;
  } catch {
    // ignore storage errors
  }
}

function savePrefs() {
  try {
    localStorage.setItem(
      STORAGE_KEY,
      JSON.stringify({
        speed: state.speed,
        volume: state.volume,
        engine: state.engine,
        selectedEdgeVoice: state.selectedEdgeVoice,
        selectedOfflineVoice: state.selectedOfflineVoice,
        selectedBrowserVoiceURI: state.selectedBrowserVoiceURI,
        theme: document.documentElement.dataset.theme || 'light',
        skipUrls: state.skipUrls,
        skipHeaderFooter: state.skipHeaderFooter,
        skipMeta: state.skipMeta,
        skipCode: state.skipCode,
        smartJoin: state.smartJoin,
        autoNextBook: state.autoNextBook,
        globalHotkeys: state.globalHotkeys,
        readerFontSize: state.readerFontSize,
        readerLineHeight: state.readerLineHeight,
        pronunciationDict: state.pronunciationDict,
        shelfSort: state.shelfSort,
      })
    );
  } catch {
    // ignore storage errors
  }
}

function applyTheme(theme, persist = true) {
  const valid = theme === 'dark' || theme === 'sepia' ? theme : 'light';
  document.documentElement.dataset.theme = valid;
  els.themeIconSun.classList.toggle('hidden', valid !== 'light');
  els.themeIconSepia.classList.toggle('hidden', valid !== 'sepia');
  els.themeIconMoon.classList.toggle('hidden', valid !== 'dark');
  const label = valid === 'light' ? '浅色' : valid === 'sepia' ? '护眼暖黄' : '深色';
  els.themeBtn.title = `当前：${label}（点击切换浅色 / 护眼暖黄 / 深色）`;
  if (persist) savePrefs();
}

function applyReaderTypography(persist = true) {
  els.sentenceList.style.setProperty('--reader-font-size', `${state.readerFontSize}px`);
  els.sentenceList.style.setProperty('--reader-line-height', String(state.readerLineHeight));
  els.textFontSizeLabel.textContent = `${state.readerFontSize}px`;
  els.lineHeightGroup.querySelectorAll('.lh-opt').forEach((btn) => {
    btn.classList.toggle('active', Math.abs(Number(btn.dataset.lh) - state.readerLineHeight) < 0.05);
  });
  if (persist) savePrefs();
}

function updateFilterLabel() {
  const count = [state.skipUrls, state.skipHeaderFooter, state.skipMeta, state.skipCode].filter(Boolean).length;
  els.filterMenuLabel.textContent = count > 0 ? `过滤 (${count})` : '过滤';
  els.filterMenuBtn.classList.toggle('active-toggle', count > 0);
}

function formatRelativeTime(ts) {
  if (!ts) return '';
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 60) return '刚刚';
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)} 分钟前`;
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)} 小时前`;
  const d = new Date(ts);
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  return `${mm}-${dd}`;
}

function shortenPath(p) {
  if (!p) return '';
  const normalized = String(p).replace(/\//g, '\\');
  if (normalized.length <= 36) return normalized;
  const parts = normalized.split('\\');
  if (parts.length <= 2) return normalized;
  return `${parts[0]}\\…\\${parts[parts.length - 2]}`;
}

// ================= Text Extraction & Denoising =================
const CJK_CHAR_RE = /[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af\u3000-\u303f\uff00-\uffef]/;

const URL_PATTERN =
  /(?:https?:\/\/|ftp:\/\/)[^\s\u4e00-\u9fff\u3000-\u303f\uff00-\uffef<>()\[\]（）【】"'`]+|www\.[a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)+(?:\/[^\s\u4e00-\u9fff\u3000-\u303f\uff00-\uffef<>()\[\]（）【】"'`]*)?|(?:[a-zA-Z0-9-]+\.)+(?:com|cn|org|net|io|dev|ai|gov|edu|co|app|me|xyz|top|cc|tv|info|biz)\/[^\s\u4e00-\u9fff\u3000-\u303f\uff00-\uffef<>()\[\]（）【】"'`]+/gi;

const URL_ONLY_LABEL_RE =
  /^(?:source|url|link|href|ref|reference|website|site|from|来源|原文|原文链接|原文地址|链接|网址|地址|参考|参考链接|参考资料|出处)\s*[:：\-—]?\s*$/i;

const PAGE_NUMBER_LINE_RE =
  /^(?:[-—–·•\s]*\d{1,5}[-—–·•\s]*|第\s*\d{1,5}\s*页(?:\s*[/／共]\s*\d{1,5}\s*页?)?|\d{1,5}\s*[/／]\s*\d{1,5}|page\s*\d{1,5}(?:\s*(?:of|\/)\s*\d{1,5})?|p\.\s*\d{1,5}|[ivxlcdm]{1,6})$/i;

const META_LINE_RE =
  /^(?:fetched|title|author|date|created|updated|modified|published|tags?|category|categories|slug|permalink|id|uid|uuid|doc_?id|version|copyright|isbn|issn|doi)\s*[:：]\s*.+$/i;

const CODE_START_RE =
  /^(?:import\s+|from\s+\S+\s+import\s+|export\s+(?:default\s+)?|const\s+|let\s+|var\s+|function\s+|async\s+function|def\s+|class\s+\w+|return\s+|if\s*\(|else\s*\{|for\s*\(|while\s*\(|switch\s*\(|try\s*\{|catch\s*\(|#include\b|public\s+|private\s+|protected\s+|SELECT\s+.+\s+FROM\b|CREATE\s+TABLE\b|INSERT\s+INTO\b|curl\s+-|npm\s+(?:install|run|i)\b|pip\s+install\b|git\s+(?:clone|commit|push|pull|checkout)\b|docker\s+(?:run|build|compose)\b|\/\/|\/\*|\*\/|```)/i;

const CODE_OPERATOR_RE = /=>|===|!==|::|\+\+|--|&&|\|\||->|\b0x[0-9a-f]{4,}\b/i;

function isCodeLikeText(text) {
  const s = text.trim();
  if (s.length < 6) return false;
  const nonWs = s.replace(/\s+/g, '');
  if (!nonWs) return false;

  const cjkCount = (nonWs.match(/[\u4e00-\u9fff]/g) || []).length;
  const cjkRatio = cjkCount / nonWs.length;

  // Preserve normal Chinese prose even when it mentions English identifiers or terms
  if (cjkRatio >= 0.25) return false;

  if (CODE_START_RE.test(s) && cjkRatio < 0.15) return true;
  if (CODE_OPERATOR_RE.test(s) && cjkRatio < 0.18) return true;

  // Long hexadecimal / hash / base64-like tokens
  if (/[0-9a-f]{20,}/i.test(s) && cjkCount === 0 && s.split(/\s+/).length <= 3) return true;

  // Very high code-symbol density (JSON, braces, brackets, assignments, slashes)
  const symCount = (nonWs.match(/[{}[\]();=<>\\|$@#^*_+~`]/g) || []).length;
  if (nonWs.length >= 10 && symCount / nonWs.length >= 0.28 && cjkRatio < 0.1) return true;

  // Classic JSON key-value line like `"model": "gpt-4",`
  if (/^"[^"]+"\s*:\s*/.test(s) && cjkRatio < 0.15) return true;

  return false;
}

/**
 * 综合判断一条句子在当前“过滤”开关下的朗读文本与跳过原因
 * - 返回 spoken === '' 时，朗读器和 MP3 导出器会自动跳过该句，界面上展示淡灰样式与跳过标签
 * - 即使跳过网址，仍保留句中网址前后的正常正文（例如 "参考 https://... 配置" -> "参考 配置"）
 */
function analyzeSentence(item) {
  const rawText = typeof item === 'string' ? item : item?.text || '';
  const isMarginItem = typeof item === 'object' && Boolean(item?.isHeaderFooter);
  const isExplicitCode = typeof item === 'object' && Boolean(item?.isCode);
  const trimmed = rawText.trim();
  if (!trimmed) return { spoken: '', skipReason: '' };

  if (state.skipHeaderFooter && (isMarginItem || PAGE_NUMBER_LINE_RE.test(trimmed))) {
    return { spoken: '', skipReason: 'headerFooter' };
  }

  if (state.skipCode && isExplicitCode) {
    return { spoken: '', skipReason: 'code' };
  }

  let working = trimmed;
  let hadUrl = false;
  if (state.skipUrls) {
    URL_PATTERN.lastIndex = 0;
    if (URL_PATTERN.test(working)) {
      hadUrl = true;
      URL_PATTERN.lastIndex = 0;
      working = working
        .replace(URL_PATTERN, ' ')
        .replace(/\(\s*\)|（\s*）|\[\s*\]|【\s*】|<\s*>/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
    }
    if (hadUrl && (!working || URL_ONLY_LABEL_RE.test(working) || !/[\p{L}\p{N}]/u.test(working))) {
      return { spoken: '', skipReason: 'url' };
    }
  }

  if (state.skipMeta && META_LINE_RE.test(working) && working.length <= 140) {
    return { spoken: '', skipReason: 'meta' };
  }

  if (state.skipCode && isCodeLikeText(working)) {
    return { spoken: '', skipReason: 'code' };
  }

  if (!/[\p{L}\p{N}]/u.test(working)) {
    return { spoken: '', skipReason: '' };
  }

  return { spoken: working, skipReason: '' };
}

const DEFAULT_PRON_DICT = [
  { from: 'k8s', to: 'Kubernetes', enabled: true },
  { from: 'RAG', to: 'R A G', enabled: true },
  { from: 'SQL', to: 'S Q L', enabled: true },
  { from: 'Nginx', to: 'engine x', enabled: true },
  { from: 'GitHub', to: 'Git Hub', enabled: true },
];

function escapeRegExp(str) {
  return String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function applyPronunciationDict(text) {
  if (!text || !Array.isArray(state.pronunciationDict) || state.pronunciationDict.length === 0) {
    return text;
  }
  let out = text;
  for (const rule of state.pronunciationDict) {
    if (!rule || rule.enabled === false || !rule.from || !rule.to) continue;
    const isAsciiWord = /^[A-Za-z0-9_.-]+$/.test(rule.from);
    const re = new RegExp(
      isAsciiWord ? `(?<![A-Za-z0-9])${escapeRegExp(rule.from)}(?![A-Za-z0-9])` : escapeRegExp(rule.from),
      isAsciiWord ? 'gi' : 'g'
    );
    out = out.replace(re, rule.to);
  }
  return out;
}

function getSpokenText(item) {
  const base = analyzeSentence(item).spoken;
  return base ? applyPronunciationDict(base) : '';
}

const SKIP_REASON_LABELS = {
  url: '跳过网址',
  headerFooter: '跳过页眉/页码',
  meta: '跳过元信息',
  code: '跳过代码',
};

function appendHighlightedSentenceContent(container, text) {
  if (!state.skipUrls) {
    container.appendChild(document.createTextNode(text));
    return;
  }

  URL_PATTERN.lastIndex = 0;
  let lastIndex = 0;
  let match;
  while ((match = URL_PATTERN.exec(text)) !== null) {
    if (match.index > lastIndex) {
      container.appendChild(document.createTextNode(text.slice(lastIndex, match.index)));
    }
    const urlSpan = document.createElement('span');
    urlSpan.className = 'url-skipped';
    urlSpan.title = '朗读时已自动跳过此网址';
    urlSpan.textContent = match[0];
    container.appendChild(urlSpan);
    lastIndex = match.index + match[0].length;
  }
  if (lastIndex < text.length) {
    container.appendChild(document.createTextNode(text.slice(lastIndex)));
  }
}

// ================= Reading Duration Estimation =================
function countSpeakableStats(text) {
  if (!text) return { cjk: 0, words: 0 };
  const cjkMatches = text.match(/[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]/g);
  const cjk = cjkMatches ? cjkMatches.length : 0;
  const nonCjk = text.replace(/[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]/g, ' ');
  const wordMatches = nonCjk.match(/[a-zA-Z0-9]+(?:['’-][a-zA-Z0-9]+)*/g);
  const words = wordMatches ? wordMatches.length : 0;
  return { cjk, words };
}

function estimateSecondsFromStats(cjk, words, sentenceCount = 0, speed = state.speed) {
  if (cjk <= 0 && words <= 0) return 0;
  const baseSec = (cjk / 250) * 60 + (words / 165) * 60 + sentenceCount * 0.3;
  return baseSec / Math.max(0.5, speed || 1.0);
}

function formatDuration(seconds, { short = false } = {}) {
  if (!Number.isFinite(seconds) || seconds <= 0) return short ? '0 秒' : '不足 1 分钟';
  const totalSec = Math.round(seconds);
  if (totalSec < 60) {
    return short ? `${Math.max(1, totalSec)} 秒` : `约 ${Math.max(1, totalSec)} 秒`;
  }
  const totalMin = Math.round(totalSec / 60);
  if (totalMin < 60) {
    return short ? `${totalMin} 分钟` : `约 ${totalMin} 分钟`;
  }
  const hours = Math.floor(totalMin / 60);
  const mins = totalMin % 60;
  if (short) {
    return mins > 0 ? `${hours} 小时 ${mins} 分` : `${hours} 小时`;
  }
  return mins > 0 ? `约 ${hours} 小时 ${mins} 分钟` : `约 ${hours} 小时`;
}

function computePageStatsFromText(rawText, sentenceCountHint = 0) {
  const rawStats = countSpeakableStats(rawText);
  const cleanedLines = rawText
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => {
      if (!line) return false;
      if (PAGE_NUMBER_LINE_RE.test(line)) return false;
      if (META_LINE_RE.test(line) && line.length <= 140) return false;
      if (isCodeLikeText(line)) return false;
      return true;
    })
    .join('\n')
    .replace(URL_PATTERN, ' ')
    .replace(/\(\s*\)|（\s*）|\[\s*\]|【\s*】|<\s*>/g, ' ');

  const cleanStats = countSpeakableStats(cleanedTextOrFallback(cleanedLines));
  const sentences =
    sentenceCountHint || Math.max(1, (cleanedLines.match(/[。！？!?；;\n]/g) || []).length);
  return {
    rawCjk: rawStats.cjk,
    rawWords: rawStats.words,
    cleanCjk: cleanStats.cjk,
    cleanWords: cleanStats.words,
    sentences,
  };
}

function cleanedTextOrFallback(s) {
  return s || '';
}

function getCurrentPageEstimatedStats(fromSentenceIndex = 0) {
  const pageData = getCurrentPageData();
  let cjk = 0;
  let words = 0;
  let count = 0;
  const start = Math.max(0, fromSentenceIndex);
  for (let i = start; i < pageData.flat.length; i++) {
    const spoken = getSpokenText(pageData.flat[i]);
    if (!spoken) continue;
    const st = countSpeakableStats(spoken);
    cjk += st.cjk;
    words += st.words;
    count += 1;
  }
  return { cjk, words, count };
}

function getDocTotalsAndRemaining() {
  const useClean = state.skipUrls || state.skipMeta || state.skipCode || state.skipHeaderFooter;
  let totalCjk = 0;
  let totalWords = 0;
  let totalSentences = 0;
  let remCjk = 0;
  let remWords = 0;
  let remSentences = 0;

  for (let p = 1; p <= state.totalPages; p++) {
    const info = state.docStats.pages.get(p);
    if (!info) continue;
    const cjk = useClean ? info.cleanCjk : info.rawCjk;
    const words = useClean ? info.cleanWords : info.rawWords;
    totalCjk += cjk;
    totalWords += words;
    totalSentences += info.sentences;
    if (p > state.currentPage) {
      remCjk += cjk;
      remWords += words;
      remSentences += info.sentences;
    }
  }

  const curRem = getCurrentPageEstimatedStats(
    state.activeSentenceIndex >= 0 ? state.activeSentenceIndex : 0
  );
  remCjk += curRem.cjk;
  remWords += curRem.words;
  remSentences += curRem.count;

  return { totalCjk, totalWords, totalSentences, remCjk, remWords, remSentences };
}

function updateDurationUI() {
  if (state.mode === 'empty') {
    els.durationBadge.classList.add('hidden');
    els.pageDurationBadge.classList.add('hidden');
    return;
  }

  const pageStats = getCurrentPageEstimatedStats(0);
  const pageSec = estimateSecondsFromStats(pageStats.cjk, pageStats.words, pageStats.count, state.speed);
  els.pageDurationBadge.classList.remove('hidden');
  els.pageDurationBadge.textContent = pageSec > 0 ? `本页${formatDuration(pageSec)}` : '本页无文字';

  els.durationBadge.classList.remove('hidden');

  if (state.docStats.scanning && state.docStats.scannedPages < state.totalPages) {
    els.durationBadge.textContent = `统计时长 (${state.docStats.scannedPages}/${state.totalPages})`;
    els.durationBadge.title = '正在后台统计全篇字数以估算朗读时长';
    return;
  }

  const { totalCjk, totalWords, totalSentences, remCjk, remWords, remSentences } =
    getDocTotalsAndRemaining();

  const totalSec = estimateSecondsFromStats(totalCjk, totalWords, totalSentences, state.speed);
  const remainingSec = estimateSecondsFromStats(remCjk, remWords, remSentences, state.speed);

  const totalLabel = totalSec > 0 ? `全篇${formatDuration(totalSec)}` : '全篇无可读文字';
  const showRemaining = totalSec > 0 && (state.currentPage > 1 || state.activeSentenceIndex > 0);

  els.durationBadge.textContent = showRemaining
    ? `${totalLabel} · 剩余${formatDuration(remainingSec)}`
    : totalLabel;

  const totalCharsDisplay = totalCjk + totalWords;
  const charSummary =
    totalCharsDisplay >= 10000
      ? `${(totalCharsDisplay / 10000).toFixed(1)} 万字/词`
      : `${totalCharsDisplay} 字/词`;
  els.durationBadge.title = `当前语速 ${state.speed.toFixed(2)}x · 共约 ${charSummary} · ${totalLabel} · 剩余${formatDuration(remainingSec)}`;
}

/**
 * 后台分批扫描全书所有页面字数，计算“全篇预计时长”与“剩余预计时长”
 * 【防卡顿关键设计】
 * - 每处理 10 页用 `setTimeout(..., 0)` 主动让出浏览器主线程，566 页大 PDF 也能秒开且交互不卡
 * - 非当前页提取完文字后立刻调用 `page.cleanup()` 释放 PDF.js 页面缓存，避免内存暴涨
 * - 通过 `scanToken` 实现可中断机制：切换文档或返回书架时，旧扫描循环自动安全终止
 */
async function scanDocumentDurationInBackground() {
  const token = ++state.docStats.scanToken;
  state.docStats.pages.clear();
  state.docStats.scannedPages = 0;
  state.docStats.scanning = true;
  updateDurationUI();

  if (state.mode === 'demo') {
    for (let p = 1; p <= state.demoPages.length; p++) {
      const rawText = (state.demoPages[p - 1] || []).join('\n');
      state.docStats.pages.set(p, computePageStatsFromText(rawText));
      state.docStats.scannedPages = p;
    }
    state.docStats.scanning = false;
    updateDurationUI();
    return;
  }

  if (state.docType && state.docType !== 'pdf' && state.richPages.length > 0) {
    for (let p = 1; p <= state.richPages.length; p++) {
      const paras = state.richPages[p - 1]?.paragraphs || [];
      const rawText = paras.map((item) => item.text || '').join('\n');
      const cleanText = paras
        .filter((item) => !item.isCode)
        .map((item) => item.text || '')
        .join('\n');
      const rawStats = countSpeakableStats(rawText);
      const cleanStats = computePageStatsFromText(cleanText);
      state.docStats.pages.set(p, {
        rawCjk: rawStats.cjk,
        rawWords: rawStats.words,
        cleanCjk: cleanStats.cleanCjk,
        cleanWords: cleanStats.cleanWords,
        sentences: cleanStats.sentences,
      });
      state.docStats.scannedPages = p;
    }
    state.docStats.scanning = false;
    updateDurationUI();
    saveProgressNow();
    return;
  }

  if (!state.pdfDoc) {
    state.docStats.scanning = false;
    return;
  }

  const total = state.totalPages;
  const BATCH_SIZE = 10;

  for (let p = 1; p <= total; p++) {
    if (token !== state.docStats.scanToken || !state.pdfDoc) return;

    try {
      const page = await state.pdfDoc.getPage(p);
      const tc = await page.getTextContent();
      let rawText = '';
      for (const item of tc.items || []) {
        if (typeof item.str === 'string') {
          rawText += item.str;
          if (item.hasEOL) rawText += '\n';
        }
      }
      state.docStats.pages.set(p, computePageStatsFromText(rawText));
      if (p !== state.currentPage && typeof page.cleanup === 'function') {
        page.cleanup();
      }
    } catch {
      state.docStats.pages.set(p, {
        rawCjk: 0,
        rawWords: 0,
        cleanCjk: 0,
        cleanWords: 0,
        sentences: 0,
      });
    }

    state.docStats.scannedPages = p;

    if (p % BATCH_SIZE === 0 || p === total) {
      updateDurationUI();
      await new Promise((r) => setTimeout(r, 0));
    }
  }

  if (token !== state.docStats.scanToken) return;
  state.docStats.scanning = false;
  updateDurationUI();
  saveProgressNow();
}

// ================= Line Joining & Sentence Splitting =================
function joinLineTexts(prev, next) {
  if (!prev) return next;
  if (!next) return prev;
  const lastChar = prev[prev.length - 1];
  const firstChar = next[0];

  if (/(?:https?:\/\/|ftp:\/\/|www\.)\S+$/i.test(prev) && /^[a-zA-Z0-9/_?&=%#.-]+/.test(next)) {
    return prev + next;
  }
  if (/[a-zA-Z]-$/.test(prev) && /^[a-zA-Z]/.test(next)) {
    return prev.slice(0, -1) + next;
  }
  if (CJK_CHAR_RE.test(lastChar) && CJK_CHAR_RE.test(firstChar)) {
    return prev + next;
  }
  return `${prev} ${next}`;
}

function splitIntoSentences(paragraphText) {
  const clean = paragraphText.replace(/\s+/g, ' ').trim();
  if (!clean) return [];

  const rawParts = clean.match(/[^。！？!?；;]+[。！？!?；;]*[”’"'）》】)]*/g) || [clean];
  const result = [];

  for (const part of rawParts) {
    const trimmed = part.trim();
    if (!trimmed) continue;

    if (
      result.length > 0 &&
      /^[a-z0-9]/.test(trimmed) &&
      /[0-9a-zA-Z]\.$/.test(result[result.length - 1])
    ) {
      result[result.length - 1] = `${result[result.length - 1]}${trimmed}`;
      continue;
    }

    if (trimmed.length > 180) {
      const subParts = trimmed.match(/[^，,、]+[，,、]*/g) || [trimmed];
      let buf = '';
      for (const sp of subParts) {
        if (buf && buf.length + sp.length > 140) {
          result.push(buf.trim());
          buf = sp;
        } else {
          buf += sp;
        }
      }
      if (buf.trim()) result.push(buf.trim());
    } else {
      result.push(trimmed);
    }
  }

  // Merge tiny standalone punctuation or ultra-short fragments (<=12 chars) into adjacent sentences
  // to avoid excessive per-sentence TTS handshakes and choppy pauses
  const merged = [];
  for (const s of result) {
    if (!/[\p{L}\p{N}]/u.test(s) && merged.length > 0) {
      merged[merged.length - 1] += s;
    } else if (/[\p{L}\p{N}]/u.test(s)) {
      if (merged.length > 0 && merged[merged.length - 1].length <= 12 && merged[merged.length - 1].length + s.length <= 130) {
        merged[merged.length - 1] = `${merged[merged.length - 1]} ${s}`;
      } else {
        merged.push(s);
      }
    }
  }
  return merged;
}

function buildStructuredPage(paragraphEntries) {
  const paragraphs = [];
  const flat = [];

  for (const entry of paragraphEntries) {
    const textVal = typeof entry === 'string' ? entry : entry.text;
    const isHeaderFooter = typeof entry === 'object' ? Boolean(entry.isHeaderFooter) : false;
    const isCode = typeof entry === 'object' ? Boolean(entry.isCode) : false;
    const sentences =
      isHeaderFooter || isCode ? [textVal.trim()].filter(Boolean) : splitIntoSentences(textVal);
    if (sentences.length === 0) continue;

    const paraObjs = [];
    for (const text of sentences) {
      const item = { id: flat.length, text, isHeaderFooter, isCode };
      flat.push(item);
      paraObjs.push(item);
    }
    paragraphs.push(paraObjs);
  }

  return { paragraphs, flat };
}

async function extractPageText(pageNum) {
  const cacheKey = `${pageNum}|${state.smartJoin ? 'smart' : 'raw'}`;
  if (state.pageTextCache.has(cacheKey)) {
    return state.pageTextCache.get(cacheKey);
  }

  if (state.mode === 'demo') {
    const rawParas = state.demoPages[pageNum - 1] || [];
    const structured = buildStructuredPage(rawParas);
    state.pageTextCache.set(cacheKey, structured);
    return structured;
  }

  if (state.docType && state.docType !== 'pdf' && state.richPages.length > 0) {
    const pageObj = state.richPages[pageNum - 1];
    const structured = buildStructuredPage(pageObj?.paragraphs || []);
    state.pageTextCache.set(cacheKey, structured);
    return structured;
  }

  if (!state.pdfDoc) {
    return { paragraphs: [], flat: [] };
  }

  const page = await state.pdfDoc.getPage(pageNum);
  const viewport = page.getViewport({ scale: 1.0 });
  const pageHeight = viewport.height || 800;
  const textContent = await page.getTextContent();
  const items = textContent.items || [];

  const lines = [];
  let currentLineText = '';
  let lastY = null;
  let lastEndX = null;
  let lastHeight = 12;

  for (const item of items) {
    if (typeof item.str !== 'string') continue;
    const str = item.str;
    const x = item.transform ? item.transform[4] : null;
    const y = item.transform ? item.transform[5] : lastY;
    const height = item.height && item.height > 0 ? item.height : lastHeight;
    const width = typeof item.width === 'number' ? item.width : 0;

    const yChanged = lastY !== null && y !== null && Math.abs(y - lastY) > Math.max(4, height * 0.55);

    if (yChanged && currentLineText.trim()) {
      lines.push({ text: currentLineText.trim(), y: lastY, height: lastHeight });
      currentLineText = '';
      lastEndX = null;
    }

    if (str.length > 0) {
      const xGap = lastEndX !== null && x !== null ? x - lastEndX : 0;
      const needsSpace =
        currentLineText.length > 0 &&
        !currentLineText.endsWith(' ') &&
        !str.startsWith(' ') &&
        xGap > Math.max(2, height * 0.25) &&
        !(CJK_CHAR_RE.test(currentLineText[currentLineText.length - 1]) && CJK_CHAR_RE.test(str[0]));

      currentLineText += needsSpace ? ` ${str}` : str;
    }

    if (item.hasEOL && currentLineText.trim()) {
      lines.push({ text: currentLineText.trim(), y, height });
      currentLineText = '';
      lastEndX = null;
    } else if (x !== null) {
      lastEndX = x + width;
    }

    lastY = y;
    if (height > 0) lastHeight = height;
  }

  if (currentLineText.trim()) {
    lines.push({ text: currentLineText.trim(), y: lastY, height: lastHeight });
  }

  // Flag short lines in extreme top 7.5% or bottom 7.5% margin as header/footer candidates
  const taggedLines = lines.map((line) => {
    const inMargin =
      line.y !== null && (line.y < pageHeight * 0.075 || line.y > pageHeight * 0.925);
    const isShortMargin = inMargin && line.text.length <= 42 && !/[。！？!?]$/.test(line.text);
    const isHeaderFooter = isShortMargin || PAGE_NUMBER_LINE_RE.test(line.text);
    return { ...line, isHeaderFooter };
  });

  let paragraphEntries = [];
  if (!state.smartJoin) {
    paragraphEntries = taggedLines.map((l) => ({ text: l.text, isHeaderFooter: l.isHeaderFooter }));
  } else {
    let curPara = '';
    let curIsHF = false;
    for (let i = 0; i < taggedLines.length; i++) {
      const line = taggedLines[i];
      if (!curPara) {
        curPara = line.text;
        curIsHF = line.isHeaderFooter;
        continue;
      }

      const prevLine = taggedLines[i - 1];
      const yGap = prevLine.y !== null && line.y !== null ? Math.abs(prevLine.y - line.y) : 0;
      const lineH = Math.max(prevLine.height || 12, line.height || 12);

      const endsWithPeriod = /[。！？!?:：]$/.test(prevLine.text);
      const isParagraphGap = yGap > lineH * 1.65;
      const isHeadingBreak = endsWithPeriod && prevLine.text.length < 28 && yGap > lineH * 1.25;
      const metaOrCodeBoundary =
        curIsHF !== line.isHeaderFooter ||
        META_LINE_RE.test(prevLine.text) ||
        META_LINE_RE.test(line.text) ||
        isCodeLikeText(prevLine.text) ||
        isCodeLikeText(line.text);

      if (isParagraphGap || isHeadingBreak || metaOrCodeBoundary) {
        paragraphEntries.push({ text: curPara, isHeaderFooter: curIsHF });
        curPara = line.text;
        curIsHF = line.isHeaderFooter;
      } else {
        curPara = joinLineTexts(curPara, line.text);
      }
    }
    if (curPara) paragraphEntries.push({ text: curPara, isHeaderFooter: curIsHF });
  }

  const structured = buildStructuredPage(paragraphEntries);
  state.pageTextCache.set(cacheKey, structured);
  return structured;
}

// ================= Persistent History & Progress Sync =================
let progressSaveTimer = null;

function buildHistoryPayload() {
  if (state.mode !== 'pdf' || !state.docId || !state.fileName) return null;
  const pageData = getCurrentPageData();
  const sIdx = state.activeSentenceIndex >= 0 ? state.activeSentenceIndex : 0;
  const previewItem = pageData.flat[sIdx] || pageData.flat[0];
  const { totalCjk, totalWords, totalSentences, remCjk, remWords, remSentences } =
    getDocTotalsAndRemaining();

  return {
    docId: state.docId,
    fileName: state.fileName,
    filePath: state.filePath,
    isCachedCopy: state.isCachedCopy,
    fileSize: state.fileSize,
    fileMtimeMs: state.fileMtimeMs,
    collectionId: state.collectionId,
    completed: state.completed,
    totalPages: state.totalPages,
    currentPage: state.currentPage,
    sentenceIndex: sIdx,
    sentencePreview: previewItem ? previewItem.text.slice(0, 120) : '',
    totalCjk,
    totalWords,
    totalSentences,
    remainingCjk: remCjk,
    remainingWords: remWords,
    remainingSentences: remSentences,
    lastOpenedAt: Date.now(),
  };
}

async function saveProgressNow({ useBeacon = false } = {}) {
  clearTimeout(progressSaveTimer);
  const payload = buildHistoryPayload();
  if (!payload) return;

  if (useBeacon && navigator.sendBeacon) {
    try {
      const blob = new Blob([JSON.stringify(payload)], { type: 'text/plain;charset=utf-8' });
      navigator.sendBeacon('/api/history/upsert', blob);
      return;
    } catch {
      // fallback to fetch
    }
  }

  try {
    await fetch('/api/history/upsert', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
  } catch {
    // ignore network error during close
  }
}

function scheduleProgressSave() {
  clearTimeout(progressSaveTimer);
  progressSaveTimer = setTimeout(() => {
    saveProgressNow();
  }, 500);
}

async function loadHistoryBookshelf() {
  try {
    const res = await fetch('/api/history');
    const data = await res.json();
    state.historyItems = data.items || [];
    state.collections = data.collections || [];
    state.historyDir = data.historyDir || '';
    if (state.historyDir) {
      els.openHistoryFolderBtn.title = `保存在：${state.historyDir}`;
    }
    if (
      state.activeCollectionId !== '__all__' &&
      state.activeCollectionId !== '__ungrouped__' &&
      !state.collections.some((c) => c.id === state.activeCollectionId)
    ) {
      state.activeCollectionId = '__all__';
    }
    renderCollectionTabs();
    renderHistoryBookshelf();
    updateBookSwitchButtons();
  } catch {
    // ignore
  }
}

function getCollectionNameById(colId) {
  if (!colId) return '';
  return state.collections.find((c) => c.id === colId)?.name || '';
}

/**
 * 统一书架排序函数
 * - 名称排序使用 `localeCompare('zh-CN', { numeric: true })` 实现中文拼音 + 自然数字排序
 *   （例如：第2章 会排在 第10章 前面，避免普通字典序 "10" 排在 "2" 前面的反直觉问题）
 */
function sortBooksList(list, sortMode = state.shelfSort) {
  const arr = [...list];
  if (sortMode === 'name-asc') {
    arr.sort((a, b) =>
      String(a.fileName || '').localeCompare(String(b.fileName || ''), 'zh-CN', {
        numeric: true,
        sensitivity: 'base',
      })
    );
  } else if (sortMode === 'name-desc') {
    arr.sort((a, b) =>
      String(b.fileName || '').localeCompare(String(a.fileName || ''), 'zh-CN', {
        numeric: true,
        sensitivity: 'base',
      })
    );
  } else if (sortMode === 'added-desc') {
    arr.sort((a, b) => (b.addedAt || 0) - (a.addedAt || 0));
  } else if (sortMode === 'mtime-desc') {
    arr.sort((a, b) => (b.fileMtimeMs || 0) - (a.fileMtimeMs || 0));
  } else {
    // recent reading first, then added time
    arr.sort(
      (a, b) => (b.lastOpenedAt || 0) - (a.lastOpenedAt || 0) || (b.addedAt || 0) - (a.addedAt || 0)
    );
  }
  return arr;
}

function getFilteredSortedBooks(collectionScope = state.activeCollectionId, { ignoreUiFilters = false } = {}) {
  let list = state.historyItems;

  if (collectionScope === '__ungrouped__') {
    list = list.filter((item) => !item.collectionId);
  } else if (collectionScope && collectionScope !== '__all__') {
    list = list.filter((item) => item.collectionId === collectionScope);
  }

  if (!ignoreUiFilters) {
    if (state.unreadOnly) {
      list = list.filter((item) => !item.completed);
    }
    const q = state.shelfSearch.trim().toLowerCase();
    if (q) {
      list = list.filter((item) => String(item.fileName || '').toLowerCase().includes(q));
    }
  }

  return sortBooksList(list, state.shelfSort);
}

const BOOK_DRAG_MIME = 'application/x-pdf-reader-books';

function setBatchMode(enabled) {
  state.batchMode = Boolean(enabled);
  if (!state.batchMode) {
    state.selectedDocIds.clear();
    state.lastClickedDocId = '';
  }
  els.batchModeBtn.classList.toggle('active-toggle', state.batchMode);
  els.batchModeBtn.textContent = state.batchMode ? '退出管理' : '批量管理';
  els.batchActionBar.classList.toggle('hidden', !state.batchMode);
  els.historyGrid.classList.toggle('batch-mode', state.batchMode);
  updateBatchActionBarUI();
  renderHistoryBookshelf();
}

function updateBatchActionBarUI() {
  const visibleItems = getFilteredSortedBooks();
  const visibleIds = new Set(visibleItems.map((i) => i.docId));
  // Prune any selected IDs that no longer exist
  const existingIds = new Set(state.historyItems.map((i) => i.docId));
  for (const id of Array.from(state.selectedDocIds)) {
    if (!existingIds.has(id)) state.selectedDocIds.delete(id);
  }

  const totalSelected = state.selectedDocIds.size;
  const visibleSelected = visibleItems.filter((i) => state.selectedDocIds.has(i.docId)).length;
  const allVisibleSelected = visibleItems.length > 0 && visibleSelected === visibleItems.length;

  els.batchSelectAllBtn.textContent = allVisibleSelected ? '取消全选' : '全选当前';
  els.batchSelectAllBtn.disabled = visibleItems.length === 0;
  els.batchSelectedCount.textContent =
    totalSelected > 0
      ? `已选 ${totalSelected} 本（可直接拖动卡片到上方合集，或点右侧批量操作）`
      : '点击书籍卡片单选 / 多选，支持 Shift 连选';

  els.batchMoveBtn.disabled = totalSelected === 0;
  els.batchDeleteBtn.disabled = totalSelected === 0;

  // Keep visible selection count tidy even if user switches collection tabs
  void visibleIds;
}

function toggleSelectDoc(docId, { shiftKey = false } = {}) {
  if (!state.batchMode) {
    state.batchMode = true;
    els.batchModeBtn.classList.add('active-toggle');
    els.batchModeBtn.textContent = '退出管理';
    els.batchActionBar.classList.remove('hidden');
    els.historyGrid.classList.add('batch-mode');
  }

  const visibleItems = getFilteredSortedBooks();
  if (shiftKey && state.lastClickedDocId) {
    const startIdx = visibleItems.findIndex((i) => i.docId === state.lastClickedDocId);
    const endIdx = visibleItems.findIndex((i) => i.docId === docId);
    if (startIdx >= 0 && endIdx >= 0) {
      const [lo, hi] = startIdx < endIdx ? [startIdx, endIdx] : [endIdx, startIdx];
      for (let i = lo; i <= hi; i++) {
        state.selectedDocIds.add(visibleItems[i].docId);
      }
      state.lastClickedDocId = docId;
      updateBatchActionBarUI();
      renderHistoryBookshelf();
      return;
    }
  }

  if (state.selectedDocIds.has(docId)) {
    state.selectedDocIds.delete(docId);
  } else {
    state.selectedDocIds.add(docId);
  }
  state.lastClickedDocId = docId;
  updateBatchActionBarUI();
  renderHistoryBookshelf();
}

function toggleSelectAllVisible() {
  const visibleItems = getFilteredSortedBooks();
  if (visibleItems.length === 0) return;
  const allSelected = visibleItems.every((i) => state.selectedDocIds.has(i.docId));
  if (allSelected) {
    for (const item of visibleItems) state.selectedDocIds.delete(item.docId);
  } else {
    for (const item of visibleItems) state.selectedDocIds.add(item.docId);
  }
  updateBatchActionBarUI();
  renderHistoryBookshelf();
}

async function batchDeleteSelectedBooks() {
  const ids = Array.from(state.selectedDocIds);
  if (ids.length === 0) return;
  try {
    const res = await fetch('/api/history/batch-delete', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ docIds: ids }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || '批量清除失败');
    state.selectedDocIds.clear();
    await loadHistoryBookshelf();
    updateBatchActionBarUI();
    showToast(`已清除 ${data.removedCount} 条书架记录（原文件不受影响）`);
    if (state.historyItems.length === 0) {
      setBatchMode(false);
    }
  } catch (err) {
    showToast(err?.message || '批量清除失败');
  }
}

async function batchMoveBooksToCollection(docIds, collectionId, targetLabel = '') {
  if (!Array.isArray(docIds) || docIds.length === 0) return;
  try {
    const res = await fetch('/api/history/batch-move', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ docIds, collectionId }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || '移动分组失败');

    if (state.batchMode) {
      for (const id of docIds) state.selectedDocIds.delete(id);
    }
    await loadHistoryBookshelf();
    updateBatchActionBarUI();

    const destText = collectionId
      ? `「${targetLabel || getCollectionNameById(collectionId)}」`
      : '「未分组」';
    showToast(
      data.movedCount > 1
        ? `已将 ${data.movedCount} 本书移至${destText}`
        : `已移至${destText}`
    );
  } catch (err) {
    showToast(err?.message || '移动分组失败');
  }
}

function attachCollectionDropHandlers(btn, targetCollectionId, targetName) {
  btn.addEventListener('dragover', (e) => {
    if (!state.draggingDocIds.length && !e.dataTransfer?.types?.includes(BOOK_DRAG_MIME)) return;
    e.preventDefault();
    if (e.dataTransfer) e.dataTransfer.dropEffect = 'move';
    btn.classList.add('drop-target');
  });

  btn.addEventListener('dragleave', () => {
    btn.classList.remove('drop-target');
  });

  btn.addEventListener('drop', async (e) => {
    e.preventDefault();
    btn.classList.remove('drop-target');
    let ids = state.draggingDocIds;
    if (!ids.length) {
      try {
        ids = JSON.parse(e.dataTransfer?.getData(BOOK_DRAG_MIME) || '[]');
      } catch {
        ids = [];
      }
    }
    state.draggingDocIds = [];
    renderCollectionTabs();
    if (ids.length > 0) {
      await batchMoveBooksToCollection(ids, targetCollectionId, targetName);
    }
  });
}

function renderCollectionTabs() {
  els.collectionTabs.innerHTML = '';

  const isDragging = state.draggingDocIds.length > 0;
  const ungroupedCount = state.historyItems.filter((i) => !i.collectionId).length;
  const pills = [{ id: '__all__', name: '全部', count: state.historyItems.length, droppable: false }];

  for (const col of state.collections) {
    pills.push({
      id: col.id,
      name: col.name,
      count: col.bookCount || 0,
      droppable: true,
      targetColId: col.id,
    });
  }

  // Always show "未分组" while dragging books so user can drag any book out of a collection
  if ((state.collections.length > 0 && ungroupedCount > 0) || (isDragging && state.collections.length > 0)) {
    pills.push({
      id: '__ungrouped__',
      name: isDragging && ungroupedCount === 0 ? '移出合集' : '未分组',
      count: ungroupedCount,
      droppable: true,
      targetColId: '',
    });
  }

  for (const p of pills) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = p.id === state.activeCollectionId ? 'col-pill active' : 'col-pill';
    if (isDragging && p.droppable) btn.classList.add('drop-ready');
    btn.setAttribute('role', 'tab');

    const nameSpan = document.createElement('span');
    nameSpan.textContent = p.name;
    const cntSpan = document.createElement('span');
    cntSpan.className = 'col-pill-count';
    cntSpan.textContent = String(p.count);

    btn.appendChild(nameSpan);
    btn.appendChild(cntSpan);
    btn.addEventListener('click', () => {
      state.activeCollectionId = p.id;
      renderCollectionTabs();
      renderHistoryBookshelf();
      if (state.batchMode) updateBatchActionBarUI();
    });

    if (p.droppable) {
      attachCollectionDropHandlers(btn, p.targetColId, p.name);
    }

    els.collectionTabs.appendChild(btn);
  }

  // Minimal "+ 新建合集" pill
  const addBtn = document.createElement('button');
  addBtn.type = 'button';
  addBtn.className = 'col-pill col-pill-add';
  addBtn.textContent = '+ 新建合集';
  addBtn.addEventListener('click', () => openCollectionModal('create'));
  els.collectionTabs.appendChild(addBtn);

  const isCustomCol =
    state.activeCollectionId !== '__all__' && state.activeCollectionId !== '__ungrouped__';
  els.collectionActions.classList.toggle('hidden', !isCustomCol);
}

function renderHistoryBookshelf() {
  els.historyGrid.innerHTML = '';
  const visibleItems = getFilteredSortedBooks();

  if (visibleItems.length === 0) {
    els.historyEmptyHint.classList.remove('hidden');
    if (state.historyItems.length === 0) {
      els.historyEmptyHint.textContent =
        '还没有阅读记录。选择 PDF 或导入文件夹后，进度与合集会自动保存在程序同级的「历史进度」文件夹中。';
    } else if (state.shelfSearch.trim() || state.unreadOnly) {
      els.historyEmptyHint.textContent = '当前筛选条件下没有匹配的文档。';
    } else {
      els.historyEmptyHint.textContent = '这个合集里还没有文档，可点击上方「导入文件夹」或将已有书籍移入。';
    }
    return;
  }

  els.historyEmptyHint.classList.add('hidden');
  const frag = document.createDocumentFragment();

  for (const item of visibleItems) {
    const isSelected = state.selectedDocIds.has(item.docId);
    const card = document.createElement('div');
    card.className = isSelected ? 'history-card selected' : 'history-card';
    card.draggable = true;

    card.addEventListener('dragstart', (e) => {
      const dragIds =
        state.selectedDocIds.has(item.docId) && state.selectedDocIds.size > 1
          ? Array.from(state.selectedDocIds)
          : [item.docId];
      state.draggingDocIds = dragIds;
      card.classList.add('dragging');
      if (e.dataTransfer) {
        e.dataTransfer.effectAllowed = 'move';
        e.dataTransfer.setData(BOOK_DRAG_MIME, JSON.stringify(dragIds));
        e.dataTransfer.setData('text/plain', item.fileName);
      }
      // Show drop-ready highlights on collection tabs
      setTimeout(() => renderCollectionTabs(), 0);
    });

    card.addEventListener('dragend', () => {
      card.classList.remove('dragging');
      state.draggingDocIds = [];
      renderCollectionTabs();
    });

    const pct =
      item.completed
        ? 100
        : item.totalPages > 0
          ? Math.min(100, Math.max(1, Math.round((item.currentPage / item.totalPages) * 100)))
          : 0;

    const remSec = estimateSecondsFromStats(
      item.remainingCjk || 0,
      item.remainingWords || 0,
      item.remainingSentences || 0,
      state.speed
    );
    const remText = item.completed
      ? '已读完'
      : remSec > 0
        ? `剩余${formatDuration(remSec, { short: true })}`
        : item.totalPages === 0
          ? '未开始'
          : '';

    const top = document.createElement('div');
    top.className = 'history-card-top';

    const selectWrap = document.createElement('div');
    selectWrap.className = 'card-select-wrap';

    const checkBox = document.createElement('span');
    checkBox.className = isSelected ? 'card-check checked' : 'card-check';
    checkBox.textContent = isSelected ? '✓' : '';
    checkBox.title = isSelected ? '取消选中' : '选中此书（多选/批量管理）';
    checkBox.addEventListener('click', (e) => {
      e.stopPropagation();
      toggleSelectDoc(item.docId, { shiftKey: e.shiftKey });
    });

    const title = document.createElement('div');
    title.className = 'history-title';
    const docType = String(item.docType || '').toLowerCase();
    if (docType && docType !== 'pdf') {
      const fmtBadge = document.createElement('span');
      fmtBadge.className = 'doc-type-badge';
      fmtBadge.textContent = docType.toUpperCase();
      title.appendChild(fmtBadge);
    }
    title.appendChild(
      document.createTextNode(item.fileName.replace(/\.(?:pdf|docx|md|markdown|txt)$/i, ''))
    );
    title.title = item.fileName;

    selectWrap.appendChild(checkBox);
    selectWrap.appendChild(title);

    const actions = document.createElement('div');
    actions.className = 'history-card-actions';

    // Toggle completed
    const doneBtn = document.createElement('button');
    doneBtn.className = item.completed
      ? 'history-mini-btn done-active always-show'
      : 'history-mini-btn';
    doneBtn.type = 'button';
    doneBtn.title = item.completed ? '标记为未读' : '标记为已读';
    doneBtn.textContent = '✓';
    doneBtn.addEventListener('click', async (e) => {
      e.stopPropagation();
      try {
        await fetch(`/api/history/${encodeURIComponent(item.docId)}/completed`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ completed: !item.completed }),
        });
        await loadHistoryBookshelf();
      } catch {
        showToast('更新状态失败');
      }
    });

    // Move to collection
    const moveBtn = document.createElement('button');
    moveBtn.className = 'history-mini-btn';
    moveBtn.type = 'button';
    moveBtn.title = '移动到其他合集';
    moveBtn.textContent = '▤';
    moveBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      openMoveCollectionModal(item);
    });

    // Remove record
    const removeBtn = document.createElement('button');
    removeBtn.className = 'history-mini-btn danger';
    removeBtn.type = 'button';
    removeBtn.title = '移除记录（不删除原文件）';
    removeBtn.textContent = '✕';
    removeBtn.addEventListener('click', async (e) => {
      e.stopPropagation();
      try {
        await fetch(`/api/history/${encodeURIComponent(item.docId)}`, { method: 'DELETE' });
        await loadHistoryBookshelf();
        showToast('已移除阅读记录');
      } catch {
        showToast('移除失败');
      }
    });

    actions.appendChild(doneBtn);
    actions.appendChild(moveBtn);
    actions.appendChild(removeBtn);

    top.appendChild(selectWrap);
    top.appendChild(actions);

    const preview = document.createElement('div');
    preview.className = 'history-preview';
    preview.textContent =
      item.sentencePreview || (item.totalPages === 0 ? '点击开始首次朗读' : '点击继续上次阅读进度');

    const progWrap = document.createElement('div');
    progWrap.className = 'history-progress-wrap';

    const progBar = document.createElement('div');
    progBar.className = 'history-progress-bar';
    const progFill = document.createElement('div');
    progFill.className = 'history-progress-fill';
    progFill.style.width = `${pct}%`;
    progBar.appendChild(progFill);

    const meta = document.createElement('div');
    meta.className = 'history-meta';
    const leftMeta = document.createElement('span');
    leftMeta.textContent =
      item.totalPages > 0
        ? `第 ${item.currentPage || 1} / ${item.totalPages} 页 (${pct}%)`
        : '待打开阅读';

    const rightMeta = document.createElement('span');
    if (item.completed) {
      rightMeta.className = 'history-done-tag';
      rightMeta.textContent = '✓ 已读';
    } else {
      rightMeta.textContent = remText || formatRelativeTime(item.lastOpenedAt || item.addedAt);
    }

    meta.appendChild(leftMeta);
    meta.appendChild(rightMeta);

    progWrap.appendChild(progBar);
    progWrap.appendChild(meta);

    const foot = document.createElement('div');
    foot.className = 'history-foot';

    if (!item.fileExists) {
      const missing = document.createElement('span');
      missing.className = 'history-missing';
      missing.textContent = '原文件已移动 · 点击重新定位';
      foot.appendChild(missing);
    } else if (state.activeCollectionId === '__all__' && item.collectionId) {
      const colTag = document.createElement('span');
      colTag.className = 'history-col-tag';
      colTag.textContent = getCollectionNameById(item.collectionId);
      colTag.title = item.filePath || '';
      foot.appendChild(colTag);
    } else {
      const pathSpan = document.createElement('span');
      pathSpan.className = 'history-path';
      pathSpan.textContent = item.isCachedCopy ? '本地缓存副本' : shortenPath(item.filePath);
      pathSpan.title = item.filePath || '';
      foot.appendChild(pathSpan);
    }

    const timeSpan = document.createElement('span');
    const bmNote = item.bookmarkCount > 0 ? `★${item.bookmarkCount} · ` : '';
    const refTs =
      state.shelfSort === 'mtime-desc'
        ? item.fileMtimeMs
        : state.shelfSort === 'added-desc'
          ? item.addedAt
          : item.lastOpenedAt || item.addedAt;
    timeSpan.textContent = `${bmNote}${formatRelativeTime(refTs)}`;
    foot.appendChild(timeSpan);

    card.appendChild(top);
    card.appendChild(preview);
    card.appendChild(progWrap);
    card.appendChild(foot);

    card.addEventListener('click', (e) => {
      if (state.batchMode) {
        toggleSelectDoc(item.docId, { shiftKey: e.shiftKey });
        return;
      }
      openFromHistoryItem(item);
    });

    frag.appendChild(card);
  }

  els.historyGrid.appendChild(frag);
}

// ================= Collection Modals & Folder Import =================
function openCollectionModal(mode, colId = '') {
  state.collectionModalCtx = { mode, colId };
  if (mode === 'rename') {
    els.collectionModalTitle.textContent = '重命名书架合集';
    els.collectionNameInput.value = getCollectionNameById(colId);
  } else {
    els.collectionModalTitle.textContent = '新建书架合集';
    els.collectionNameInput.value = '';
  }
  els.collectionModal.classList.remove('hidden');
  setTimeout(() => els.collectionNameInput.focus(), 40);
}

async function submitCollectionModal() {
  const name = els.collectionNameInput.value.trim();
  if (!name) {
    showToast('请输入合集名称');
    return;
  }
  const { mode, colId } = state.collectionModalCtx;
  try {
    if (mode === 'rename' && colId) {
      const res = await fetch(`/api/collections/${encodeURIComponent(colId)}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name }),
      });
      if (!res.ok) throw new Error();
      showToast(`已重命名为「${name}」`);
    } else {
      const res = await fetch('/api/collections', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error();
      if (data.collection?.id) {
        state.activeCollectionId = data.collection.id;
      }
      showToast(`已创建合集「${name}」`);
    }
    els.collectionModal.classList.add('hidden');
    await loadHistoryBookshelf();
  } catch {
    showToast('操作失败，请重试');
  }
}

async function deleteActiveCollection() {
  const colId = state.activeCollectionId;
  if (colId === '__all__' || colId === '__ungrouped__') return;
  const name = getCollectionNameById(colId);
  try {
    const res = await fetch(`/api/collections/${encodeURIComponent(colId)}`, { method: 'DELETE' });
    if (!res.ok) throw new Error();
    state.activeCollectionId = '__all__';
    await loadHistoryBookshelf();
    showToast(`已解散合集「${name}」（书籍进度已完整保留）`);
  } catch {
    showToast('解散合集失败');
  }
}

function openMoveCollectionModal(targetBookOrIds) {
  const isBatch = Array.isArray(targetBookOrIds);
  const docIds = isBatch ? targetBookOrIds : [targetBookOrIds.docId];
  const currentColId = isBatch ? null : targetBookOrIds.collectionId || '';

  els.moveColBookName.textContent = isBatch
    ? `将已选的 ${docIds.length} 本书批量移至哪个书架合集：`
    : `选择「${stripDocExt(targetBookOrIds.fileName)}」要归入的书架合集：`;
  els.moveColOptions.innerHTML = '';

  const options = [
    { id: '', name: '未分组（仅显示在全部书架）' },
    ...state.collections.map((c) => ({ id: c.id, name: c.name })),
  ];

  for (const opt of options) {
    const btn = document.createElement('button');
    btn.type = 'button';
    const isCurrent = !isBatch && currentColId === opt.id;
    btn.className = isCurrent ? 'move-col-item active' : 'move-col-item';
    const left = document.createElement('span');
    left.textContent = opt.name;
    const right = document.createElement('span');
    right.textContent = isCurrent ? '当前' : '';
    btn.appendChild(left);
    btn.appendChild(right);

    btn.addEventListener('click', async () => {
      els.moveCollectionModal.classList.add('hidden');
      await batchMoveBooksToCollection(docIds, opt.id, opt.name);
    });

    els.moveColOptions.appendChild(btn);
  }

  els.moveCollectionModal.classList.remove('hidden');
}

async function openImportFolderFlow() {
  try {
    showToast('请在弹出的窗口中选择文件夹...', 2000);
    const res = await fetch('/api/dialog/open-folder', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ description: '选择包含 PDF 文档的文件夹' }),
    });
    const data = await res.json();
    if (!res.ok) {
      showToast(data.error || '无法打开文件夹选择框');
      return;
    }
    if (data.cancelled) return;
    if (!data.totalFiles || data.totalFiles === 0) {
      showToast('所选文件夹（含子文件夹）中未找到 PDF 文件', 3500);
      return;
    }

    state.pendingFolderScan = data;

    // Populate modal
    els.importFolderSummary.textContent = `在「${data.folderName}」中共找到 ${data.totalFiles} 本 PDF（分布在 ${data.groups.length} 个文件夹中）。`;

    els.importGroupsPreview.innerHTML = '';
    for (const g of data.groups.slice(0, 12)) {
      const chip = document.createElement('span');
      chip.textContent = `${g.name} (${g.count})`;
      els.importGroupsPreview.appendChild(chip);
    }
    if (data.groups.length > 12) {
      const more = document.createElement('span');
      more.textContent = `等共 ${data.groups.length} 个目录`;
      els.importGroupsPreview.appendChild(more);
    }

    els.importNewColName.value = data.folderName;
    els.importExistingColSelect.innerHTML = '';
    if (state.collections.length > 0) {
      els.importExistingColRow.classList.remove('hidden');
      for (const c of state.collections) {
        const opt = document.createElement('option');
        opt.value = c.id;
        opt.textContent = `${c.name} (${c.bookCount || 0}本)`;
        els.importExistingColSelect.appendChild(opt);
      }
      if (state.activeCollectionId && state.collections.some((c) => c.id === state.activeCollectionId)) {
        els.importExistingColSelect.value = state.activeCollectionId;
      }
    } else {
      els.importExistingColRow.classList.add('hidden');
    }

    // Default choice: by-folder if multiple subfolders, single if only 1 folder
    const defaultMode = data.groups.length > 1 ? 'by-folder' : 'single';
    document.querySelectorAll('input[name="importMode"]').forEach((r) => {
      r.checked = r.value === defaultMode;
    });
    document.querySelectorAll('input[name="singleTargetType"]').forEach((r) => {
      r.checked = r.value === 'new';
    });
    updateImportModalVisibility();

    els.importFolderModal.classList.remove('hidden');
  } catch {
    showToast('扫描文件夹失败');
  }
}

function updateImportModalVisibility() {
  const mode = document.querySelector('input[name="importMode"]:checked')?.value || 'by-folder';
  els.importGroupsPreview.classList.toggle('hidden', mode !== 'by-folder');
  els.singleTargetBox.classList.toggle('hidden', mode !== 'single');
}

async function confirmFolderImport() {
  const scan = state.pendingFolderScan;
  if (!scan) return;

  const mode = document.querySelector('input[name="importMode"]:checked')?.value || 'by-folder';
  let targetCollectionId = '';
  let newCollectionName = '';

  if (mode === 'single') {
    const targetType =
      document.querySelector('input[name="singleTargetType"]:checked')?.value || 'new';
    if (targetType === 'existing' && els.importExistingColSelect.value) {
      targetCollectionId = els.importExistingColSelect.value;
    } else {
      newCollectionName = els.importNewColName.value.trim() || scan.folderName;
    }
  }

  els.confirmImportBtn.disabled = true;
  try {
    const res = await fetch('/api/history/import-folder', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        mode,
        files: scan.files,
        targetCollectionId,
        newCollectionName,
      }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || '导入失败');

    els.importFolderModal.classList.add('hidden');
    state.pendingFolderScan = null;

    if (mode === 'single' && data.firstCollectionId) {
      state.activeCollectionId = data.firstCollectionId;
    } else if (mode === 'by-folder' && data.firstCollectionId && data.collectionCount === 1) {
      state.activeCollectionId = data.firstCollectionId;
    } else {
      state.activeCollectionId = '__all__';
    }

    await loadHistoryBookshelf();
    showToast(`已导入 ${data.totalImported} 本 PDF 到 ${data.collectionCount} 个书架目录`, 3500);
  } catch (err) {
    showToast(err?.message || '导入失败');
  } finally {
    els.confirmImportBtn.disabled = false;
  }
}

// ================= Collection Playlist & Next/Prev Book =================
function getCurrentBookPlaylist() {
  if (state.mode !== 'pdf' || !state.docId) return [];
  const scope = state.collectionId || state.activeCollectionId || '__all__';
  const list = getFilteredSortedBooks(scope, { ignoreUiFilters: true });
  if (list.some((b) => b.docId === state.docId)) {
    return list;
  }
  return sortBooksList(state.historyItems, state.shelfSort);
}

function updateBookSwitchButtons() {
  if (state.mode !== 'pdf') {
    els.prevBookBtn.classList.add('hidden');
    els.nextBookBtn.classList.add('hidden');
    return;
  }
  const playlist = getCurrentBookPlaylist();
  const idx = playlist.findIndex((b) => b.docId === state.docId);
  const showSwitch = playlist.length > 1 && idx >= 0;

  els.prevBookBtn.classList.toggle('hidden', !showSwitch);
  els.nextBookBtn.classList.toggle('hidden', !showSwitch);

  if (!showSwitch) return;

  const prevBook = idx > 0 ? playlist[idx - 1] : null;
  const nextBook = idx < playlist.length - 1 ? playlist[idx + 1] : null;

  els.prevBookBtn.disabled = !prevBook;
  els.prevBookBtn.title = prevBook
    ? `上一本：${prevBook.fileName.replace(/\.pdf$/i, '')}`
    : '已是第一本';

  els.nextBookBtn.disabled = !nextBook;
  els.nextBookBtn.title = nextBook
    ? `下一本：${nextBook.fileName.replace(/\.pdf$/i, '')}`
    : '已是最后一本';
}

async function switchAdjacentBook(delta, { autoPlay = false } = {}) {
  const playlist = getCurrentBookPlaylist();
  const idx = playlist.findIndex((b) => b.docId === state.docId);
  const target = playlist[idx + delta];
  if (!target) return false;

  await saveProgressNow();
  if (!target.fileExists) {
    showToast(`「${target.fileName}」原文件已移动，已停止切书`);
    return false;
  }

  await openLocalPdfByMeta(target, target, { autoPlay });
  return true;
}

// ================= Outline, Search & Bookmarks (Side Drawer) =================
function setDrawerOpen(open, tab = null) {
  state.drawerOpen = open;
  els.sideDrawer.classList.toggle('hidden', !open);
  els.toggleDrawerBtn.classList.toggle('active-toggle', open);
  if (tab) switchDrawerTab(tab);
  if (state.fitWidth && state.mode === 'pdf') {
    setTimeout(() => renderPdfPage(state.currentPage), 50);
  }
}

function switchDrawerTab(tab) {
  state.drawerTab = tab;
  els.drawerTabs.forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.tab === tab);
  });
  els.drawerTabOutline.classList.toggle('hidden', tab !== 'outline');
  els.drawerTabSearch.classList.toggle('hidden', tab !== 'search');
  els.drawerTabBookmarks.classList.toggle('hidden', tab !== 'bookmarks');

  if (tab === 'search') {
    setTimeout(() => els.searchInput.focus(), 40);
  }
}

async function resolveOutlineDestPage(dest) {
  if (!state.pdfDoc || !dest) return null;
  try {
    let explicitDest = dest;
    if (typeof dest === 'string') {
      explicitDest = await state.pdfDoc.getDestination(dest);
    }
    if (!Array.isArray(explicitDest) || explicitDest.length === 0) return null;
    const ref = explicitDest[0];
    if (typeof ref === 'number') return ref + 1;
    if (ref && typeof ref === 'object') {
      const pageIndex = await state.pdfDoc.getPageIndex(ref);
      return pageIndex + 1;
    }
  } catch {
    return null;
  }
  return null;
}

async function loadPdfOutline() {
  state.outlineItems = [];
  els.outlineList.innerHTML = '<div class="drawer-empty">正在读取目录...</div>';

  if (state.mode !== 'pdf' || !state.pdfDoc) {
    els.outlineList.innerHTML = '<div class="drawer-empty">当前文档暂无自带章节目录</div>';
    return;
  }

  try {
    const rawOutline = await state.pdfDoc.getOutline();
    if (!rawOutline || rawOutline.length === 0) {
      els.outlineList.innerHTML =
        '<div class="drawer-empty">此 PDF 未嵌入章节书签目录。<br/>你可以使用「搜索」快速定位内容。</div>';
      return;
    }

    const flat = [];
    async function walk(nodes, level) {
      for (const node of nodes) {
        const pageNum = await resolveOutlineDestPage(node.dest);
        flat.push({
          title: (node.title || '未命名章节').trim(),
          page: pageNum,
          level,
        });
        if (Array.isArray(node.items) && node.items.length > 0 && flat.length < 1500) {
          await walk(node.items, Math.min(level + 1, 4));
        }
      }
    }
    await walk(rawOutline, 0);
    state.outlineItems = flat;
    renderOutlineList();
  } catch {
    els.outlineList.innerHTML = '<div class="drawer-empty">读取目录失败</div>';
  }
}

function renderOutlineList() {
  els.outlineList.innerHTML = '';
  if (state.outlineItems.length === 0) {
    els.outlineList.innerHTML = '<div class="drawer-empty">此 PDF 未嵌入章节目录</div>';
    return;
  }

  const frag = document.createDocumentFragment();
  for (const item of state.outlineItems) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'outline-item';
    btn.style.paddingLeft = `${10 + item.level * 14}px`;
    if (item.page) btn.dataset.page = String(item.page);

    const titleSpan = document.createElement('span');
    titleSpan.className = 'outline-title';
    titleSpan.textContent = item.title;
    titleSpan.title = item.title;

    const pageSpan = document.createElement('span');
    pageSpan.className = 'outline-page';
    pageSpan.textContent = item.page ? `${item.page}` : '';

    btn.appendChild(titleSpan);
    btn.appendChild(pageSpan);

    btn.addEventListener('click', () => {
      if (item.page) {
        stopPlayback(true);
        openPage(item.page, { resetSentence: true, autoPlay: false });
      }
    });

    frag.appendChild(btn);
  }
  els.outlineList.appendChild(frag);
  highlightActiveOutlineItem();
}

function highlightActiveOutlineItem() {
  if (state.outlineItems.length === 0) return;
  let activeIdx = -1;
  for (let i = 0; i < state.outlineItems.length; i++) {
    const p = state.outlineItems[i].page;
    if (p && p <= state.currentPage) {
      activeIdx = i;
    }
  }
  const nodes = els.outlineList.querySelectorAll('.outline-item');
  nodes.forEach((el, idx) => {
    el.classList.toggle('active', idx === activeIdx);
  });
}

// Full-Text Search
async function runFullTextSearch() {
  const query = els.searchInput.value.trim();
  const token = ++state.searchToken;
  els.searchResults.innerHTML = '';

  if (!query) {
    els.searchMeta.textContent = '输入关键词检索全部页面';
    return;
  }
  if (state.mode === 'empty') return;

  const qLower = query.toLowerCase();
  const total = state.totalPages;
  let hitCount = 0;
  const MAX_HITS = 200;

  els.searchMeta.textContent = `正在搜索 (0/${total} 页)...`;

  for (let p = 1; p <= total; p++) {
    if (token !== state.searchToken) return;

    let pageText = '';
    if (state.mode === 'demo') {
      pageText = (state.demoPages[p - 1] || []).join(' ');
    } else if (state.docType && state.docType !== 'pdf' && state.richPages.length > 0) {
      pageText = (state.richPages[p - 1]?.paragraphs || []).map((it) => it.text || '').join(' ');
    } else if (state.pdfDoc) {
      try {
        const page = await state.pdfDoc.getPage(p);
        const tc = await page.getTextContent();
        pageText = (tc.items || []).map((it) => it.str || '').join('');
        if (p !== state.currentPage && typeof page.cleanup === 'function') {
          page.cleanup();
        }
      } catch {
        pageText = '';
      }
    }

    const lower = pageText.toLowerCase();
    let from = 0;
    let pageHits = 0;
    while (pageHits < 3 && hitCount < MAX_HITS) {
      const pos = lower.indexOf(qLower, from);
      if (pos === -1) break;

      const start = Math.max(0, pos - 24);
      const end = Math.min(pageText.length, pos + query.length + 42);
      const snippet = pageText.slice(start, end);
      const matchOffset = pos - start;

      appendSearchHitElement(p, snippet, matchOffset, query.length, query);

      hitCount += 1;
      pageHits += 1;
      from = pos + query.length;
    }

    if (p % 10 === 0 || p === total || hitCount >= MAX_HITS) {
      els.searchMeta.textContent =
        hitCount >= MAX_HITS
          ? `已达上限 ${MAX_HITS} 条结果（搜至第 ${p} 页）`
          : p < total
            ? `搜索中 (${p}/${total} 页) · 找到 ${hitCount} 处`
            : `搜索完成 · 共找到 ${hitCount} 处匹配`;
      await new Promise((r) => setTimeout(r, 0));
    }

    if (hitCount >= MAX_HITS) break;
  }

  if (token === state.searchToken && hitCount === 0) {
    els.searchResults.innerHTML = `<div class="drawer-empty">未找到包含「${query}」的内容</div>`;
  }
}

function appendSearchHitElement(pageNum, snippet, matchOffset, matchLen, rawQuery) {
  const hitEl = document.createElement('div');
  hitEl.className = 'search-hit';

  const head = document.createElement('div');
  head.className = 'search-hit-head';
  head.textContent = `第 ${pageNum} 页`;

  const body = document.createElement('div');
  body.className = 'search-hit-text';
  body.appendChild(document.createTextNode(snippet.slice(0, matchOffset)));
  const mark = document.createElement('mark');
  mark.textContent = snippet.slice(matchOffset, matchOffset + matchLen);
  body.appendChild(mark);
  body.appendChild(document.createTextNode(snippet.slice(matchOffset + matchLen)));

  hitEl.appendChild(head);
  hitEl.appendChild(body);

  hitEl.addEventListener('click', async () => {
    stopPlayback(false);
    await openPage(pageNum, { resetSentence: true, autoPlay: false });
    const pageData = getCurrentPageData();
    const qLower = rawQuery.toLowerCase();
    const found = pageData.flat.find((s) => s.text.toLowerCase().includes(qLower));
    if (found) {
      state.activeSentenceIndex = found.id;
      highlightActiveSentence(true);
      const el = els.sentenceList.querySelector(`.sentence-item[data-index="${found.id}"]`);
      if (el) {
        el.classList.add('search-focus');
        setTimeout(() => el.classList.remove('search-focus'), 2200);
      }
      updatePlaybackControlsUI();
    }
  });

  els.searchResults.appendChild(hitEl);
}

// Bookmarks
async function loadDocumentBookmarks() {
  state.bookmarks = [];
  if (!state.docId) {
    renderBookmarksList();
    return;
  }
  try {
    const res = await fetch(`/api/bookmarks/${encodeURIComponent(state.docId)}`);
    const data = await res.json();
    state.bookmarks = data.bookmarks || [];
  } catch {
    state.bookmarks = [];
  }
  renderBookmarksList();
}

function isSentenceBookmarked(pageNum, sentenceIndex) {
  return state.bookmarks.some((b) => b.page === pageNum && b.sentenceIndex === sentenceIndex);
}

async function toggleBookmarkForSentence(pageNum, sentenceIndex, text) {
  if (!state.docId || !text) {
    showToast('示例模式不支持持久化书签，请打开本地 PDF');
    return;
  }
  try {
    const res = await fetch(`/api/bookmarks/${encodeURIComponent(state.docId)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ page: pageNum, sentenceIndex, text }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error);
    state.bookmarks = data.bookmarks || [];
    renderBookmarksList();
    refreshSentenceBookmarkStars();
    showToast(data.action === 'added' ? '已收藏到书签' : '已取消收藏', 1600);
  } catch {
    showToast('书签操作失败');
  }
}

function refreshSentenceBookmarkStars() {
  els.sentenceList.querySelectorAll('.sentence-item').forEach((el) => {
    const idx = Number(el.dataset.index);
    const btn = el.querySelector('.bookmark-star-btn');
    if (!btn) return;
    const marked = isSentenceBookmarked(state.currentPage, idx);
    btn.classList.toggle('bookmarked', marked);
    btn.textContent = marked ? '★' : '☆';
    btn.title = marked ? '取消收藏 (B)' : '收藏此句书签 (B)';
  });
}

function renderBookmarksList() {
  const count = state.bookmarks.length;
  els.bookmarksSummary.textContent = `${count} 条摘录`;
  els.exportBookmarksBtn.disabled = count === 0;

  els.tabBookmarkCount.textContent = String(count);
  els.tabBookmarkCount.classList.toggle('hidden', count === 0);
  els.drawerBookmarkCount.textContent = String(count);
  els.drawerBookmarkCount.classList.toggle('hidden', count === 0);

  els.bookmarksList.innerHTML = '';
  if (count === 0) {
    els.bookmarksList.innerHTML =
      '<div class="drawer-empty">还没有书签摘录。<br/>悬停句子点击右侧 ☆ 或按键盘 <kbd>B</kbd> 收藏当前句。</div>';
    return;
  }

  const frag = document.createDocumentFragment();
  for (const bm of state.bookmarks) {
    const card = document.createElement('div');
    card.className = 'bookmark-card';

    const head = document.createElement('div');
    head.className = 'bookmark-card-head';
    const loc = document.createElement('span');
    loc.textContent = `第 ${bm.page} 页 · 第 ${bm.sentenceIndex + 1} 句`;

    const del = document.createElement('button');
    del.type = 'button';
    del.className = 'bookmark-del';
    del.textContent = '✕';
    del.title = '删除这条书签';
    del.addEventListener('click', async (e) => {
      e.stopPropagation();
      try {
        const res = await fetch(
          `/api/bookmarks/${encodeURIComponent(state.docId)}/${encodeURIComponent(bm.id)}`,
          { method: 'DELETE' }
        );
        const data = await res.json();
        state.bookmarks = data.bookmarks || [];
        renderBookmarksList();
        refreshSentenceBookmarkStars();
      } catch {
        showToast('删除书签失败');
      }
    });

    head.appendChild(loc);
    head.appendChild(del);

    const text = document.createElement('div');
    text.className = 'bookmark-card-text';
    text.textContent = bm.text;

    card.appendChild(head);
    card.appendChild(text);

    card.addEventListener('click', async () => {
      stopPlayback(false);
      await openPage(bm.page, { resetSentence: false, autoPlay: false });
      state.activeSentenceIndex = bm.sentenceIndex;
      highlightActiveSentence(true);
      updatePlaybackControlsUI();
    });

    frag.appendChild(card);
  }
  els.bookmarksList.appendChild(frag);
}

function exportBookmarksToMarkdown() {
  if (state.bookmarks.length === 0) return;
  const bookTitle = stripDocExt(state.fileName) || '文档摘录笔记';
  const lines = [
    `# ${bookTitle} — 听书摘录笔记`,
    '',
    `> 导出时间：${new Date().toLocaleString('zh-CN')} · 共 ${state.bookmarks.length} 条摘录`,
    '',
  ];

  let lastPage = -1;
  for (const bm of state.bookmarks) {
    if (bm.page !== lastPage) {
      lines.push(`## 第 ${bm.page} 页`, '');
      lastPage = bm.page;
    }
    lines.push(`- ${bm.text}`);
  }
  lines.push('');

  const blob = new Blob([lines.join('\n')], { type: 'text/markdown;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `${bookTitle}_摘录笔记.md`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  showToast('已导出 Markdown 摘录笔记');
}

function syncDesktopSubtitle(forceOpen = false) {
  if (!state.desktopSubtitle && !forceOpen) return;
  const pageData = getCurrentPageData();
  const idx = state.activeSentenceIndex >= 0 ? state.activeSentenceIndex : 0;
  const curItem = pageData.flat[idx];
  let nextText = '';
  for (let i = idx + 1; i < pageData.flat.length; i++) {
    const rawSp = analyzeSentence(pageData.flat[i]).spoken;
    if (rawSp) {
      nextText = rawSp;
      break;
    }
  }
  const currentText = curItem ? (analyzeSentence(curItem).spoken || curItem.text) : '请打开文档并开始朗读';
  const bookLabel = state.fileName ? stripDocExt(state.fileName) : '文档语音朗读';
  const meta =
    state.mode !== 'empty'
      ? `${bookLabel} · 第 ${state.currentPage}/${state.totalPages} 页 · ${state.speed.toFixed(2)}x`
      : '文档语音朗读 · 桌面字幕（可拖动）';

  fetch('/api/subtitle/update', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ enabled: true, forceOpen, current: currentText, next: nextText, meta }),
  })
    .then((r) => r.json())
    .then((data) => {
      if (data && data.closedByUser && state.desktopSubtitle && !forceOpen) {
        state.desktopSubtitle = false;
        els.desktopSubtitleBtn.classList.remove('active');
      }
    })
    .catch(() => {});
}

function toggleDesktopSubtitle() {
  state.desktopSubtitle = !state.desktopSubtitle;
  els.desktopSubtitleBtn.classList.toggle('active', state.desktopSubtitle);
  if (state.desktopSubtitle) {
    syncDesktopSubtitle(true);
    showToast('已开启桌面悬浮字幕（可按住拖动，最小化窗口也能看）', 2600);
  } else {
    fetch('/api/subtitle/close', { method: 'POST' }).catch(() => {});
    showToast('已关闭桌面字幕', 1500);
  }
}
// ================= Pronunciation Dict, A-B Loop & LAN Sync =================
function updatePronDictBadge() {
  const enabledCount = (state.pronunciationDict || []).filter((r) => r.enabled !== false && r.from && r.to).length;
  els.pronDictCount.textContent = String(enabledCount);
}

async function syncPronDictToServer() {
  savePrefs();
  updatePronDictBadge();
  try {
    await fetch('/api/pronunciation-dict', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ rules: state.pronunciationDict }),
    });
  } catch {}
}

async function loadPronDictFromServer() {
  try {
    const res = await fetch('/api/pronunciation-dict');
    const data = await res.json();
    if (Array.isArray(data?.rules)) {
      state.pronunciationDict = data.rules;
      savePrefs();
    } else {
      await syncPronDictToServer();
    }
  } catch {}
  updatePronDictBadge();
}

function renderPronDictList() {
  els.pronDictList.innerHTML = '';
  if (!state.pronunciationDict.length) {
    els.pronDictList.innerHTML = '<div class="drawer-empty">暂无替读规则，在上方输入原文词与替读发音即可添加。</div>';
    return;
  }
  const frag = document.createDocumentFragment();
  state.pronunciationDict.forEach((rule, idx) => {
    const row = document.createElement('div');
    row.className = 'dict-row';
    const main = document.createElement('label');
    main.className = 'dict-row-main';
    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.checked = rule.enabled !== false;
    cb.addEventListener('change', () => {
      state.pronunciationDict[idx].enabled = cb.checked;
      syncPronDictToServer();
    });
    const fromSp = document.createElement('span');
    fromSp.className = 'dict-from';
    fromSp.textContent = rule.from;
    const arr = document.createElement('span');
    arr.className = 'dict-arrow';
    arr.textContent = '→';
    const toSp = document.createElement('span');
    toSp.className = 'dict-to';
    toSp.textContent = rule.to;
    main.append(cb, fromSp, arr, toSp);

    const del = document.createElement('button');
    del.type = 'button';
    del.className = 'btn btn-sm btn-ghost';
    del.textContent = '删除';
    del.addEventListener('click', () => {
      state.pronunciationDict.splice(idx, 1);
      syncPronDictToServer();
      renderPronDictList();
    });

    row.append(main, del);
    frag.appendChild(row);
  });
  els.pronDictList.appendChild(frag);
}

function updateLoopUI() {
  if (state.loopMode === 'off') {
    els.loopBtn.classList.remove('active');
    els.loopBtnLabel.textContent = '复读';
  } else if (state.loopMode === 'single') {
    els.loopBtn.classList.add('active');
    els.loopBtnLabel.textContent = state.loopTargetCount > 0 ? `单句×${state.loopTargetCount}` : '单句∞';
  } else if (state.loopMode === 'ab') {
    els.loopBtn.classList.add('active');
    const tag = state.loopB >= state.loopA ? `A-B${state.loopTargetCount > 0 ? `×${state.loopTargetCount}` : '∞'}` : '待设B';
    els.loopBtnLabel.textContent = tag;
  }
  highlightActiveSentence(false);
}

function resetLoopOnPageChange() {
  if (state.loopMode === 'ab') {
    state.loopMode = 'off';
    state.loopA = -1;
    state.loopB = -1;
    state.loopDoneCount = 0;
    updateLoopUI();
  } else {
    state.loopDoneCount = 0;
  }
}

function handleLoopAction(action) {
  const curIdx = state.activeSentenceIndex >= 0 ? state.activeSentenceIndex : 0;
  if (action === 'off') {
    state.loopMode = 'off';
    state.loopA = -1;
    state.loopB = -1;
    state.loopTargetCount = 0;
    state.loopDoneCount = 0;
    showToast('已关闭循环复读', 1400);
  } else if (action === 'single-0' || action === 'single-3') {
    state.loopMode = 'single';
    state.loopA = -1;
    state.loopB = -1;
    state.loopTargetCount = action === 'single-3' ? 3 : 0;
    state.loopDoneCount = 0;
    showToast(action === 'single-3' ? '已开启单句循环 3 遍' : '已开启单句无限循环', 1800);
  } else if (action === 'set-a') {
    state.loopMode = 'ab';
    state.loopA = curIdx;
    state.loopB = -1;
    state.loopDoneCount = 0;
    showToast(`已设第 ${curIdx + 1} 句为 A 点，请点到结尾句再设 B 点`, 2400);
  } else if (action === 'set-b-0' || action === 'set-b-3') {
    const a = state.loopA >= 0 ? state.loopA : curIdx;
    state.loopMode = 'ab';
    state.loopA = Math.min(a, curIdx);
    state.loopB = Math.max(a, curIdx);
    state.loopTargetCount = action === 'set-b-3' ? 3 : 0;
    state.loopDoneCount = 0;
    showToast(`已开启 A-B 复读：第 ${state.loopA + 1}–${state.loopB + 1} 句`, 2200);
    if (state.isPlaying) playFromSentence(state.loopA);
  }
  updateLoopUI();
}

async function openLanSyncModal(preferredIp = '') {
  els.lanSyncModal.classList.remove('hidden');
  els.lanQrBox.textContent = '正在启动局域网同步服务...';
  els.lanShortCode.textContent = '--';
  try {
    const res = await fetch('/api/lan-sync/start', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ip: preferredIp }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || '启动失败');
    els.lanQrBox.innerHTML = data.qrSvg;
    els.lanShortCode.textContent = data.shortCode;
    els.lanSyncStatus.textContent = `监听端口 ${data.port} · 关闭弹窗后自动停止共享`;

    if (Array.isArray(data.ips) && data.ips.length > 1) {
      els.lanIpSwitchRow.classList.remove('hidden');
      els.lanIpSelect.innerHTML = '';
      for (const item of data.ips) {
        const opt = document.createElement('option');
        opt.value = item.address;
        opt.textContent = `${item.address} (${item.name})`;
        if (item.address === data.ip) opt.selected = true;
        els.lanIpSelect.appendChild(opt);
      }
    } else {
      els.lanIpSwitchRow.classList.add('hidden');
    }
  } catch (err) {
    els.lanQrBox.textContent = '启动失败：' + (err?.message || '未知错误');
  }
}

async function closeLanSyncModal() {
  els.lanSyncModal.classList.add('hidden');
  try { await fetch('/api/lan-sync/stop', { method: 'POST' }); } catch {}
}

// ================= Sleep Timer =================
function setSleepTimer(option) {
  clearInterval(state.sleepInterval);
  state.sleepInterval = null;
  state.sleepMode = 'off';
  state.sleepEndAt = 0;

  if (option === 'page') {
    state.sleepMode = 'page';
    showToast('已设置：读完当前页后自动停止');
  } else if (option !== 'off') {
    const mins = Number(option);
    if (Number.isFinite(mins) && mins > 0) {
      state.sleepMode = 'minutes';
      state.sleepEndAt = Date.now() + mins * 60 * 1000;
      state.sleepInterval = setInterval(tickSleepTimer, 1000);
      showToast(`已开启定时停止：${mins} 分钟后停止朗读`);
    }
  } else {
    showToast('已关闭定时停止', 1500);
  }

  updateSleepTimerUI();
}

function tickSleepTimer() {
  if (state.sleepMode !== 'minutes') return;
  const remainMs = state.sleepEndAt - Date.now();
  if (remainMs <= 0) {
    clearInterval(state.sleepInterval);
    state.sleepInterval = null;
    state.sleepMode = 'off';
    state.sleepEndAt = 0;
    stopPlayback(false);
    saveProgressNow();
    updateSleepTimerUI();
    showToast('定时时间已到，已自动停止朗读并保存进度', 4000);
    return;
  }
  updateSleepTimerUI();
}

function updateSleepTimerUI() {
  els.sleepPopover.querySelectorAll('.popover-action').forEach((btn) => {
    const val = btn.dataset.sleep;
    const isActive =
      (state.sleepMode === 'off' && val === 'off') ||
      (state.sleepMode === 'page' && val === 'page');
    btn.classList.toggle('active', isActive);
  });

  if (state.sleepMode === 'off') {
    els.sleepTimerBtn.classList.remove('active');
    els.sleepTimerLabel.textContent = '定时';
  } else if (state.sleepMode === 'page') {
    els.sleepTimerBtn.classList.add('active');
    els.sleepTimerLabel.textContent = '本页停';
  } else if (state.sleepMode === 'minutes') {
    const remainSec = Math.max(0, Math.ceil((state.sleepEndAt - Date.now()) / 1000));
    const mm = String(Math.floor(remainSec / 60)).padStart(2, '0');
    const ss = String(remainSec % 60).padStart(2, '0');
    els.sleepTimerBtn.classList.add('active');
    els.sleepTimerLabel.textContent = `${mm}:${ss}`;
  }
}

// ================= PDF Rendering =================
let renderTask = null;

function resetHtmlLiveFrame() {
  if (!els.htmlLiveFrame) return;
  els.htmlLiveFrame.onload = null;
  if (els.htmlLiveFrame.dataset.docId) {
    els.htmlLiveFrame.src = 'about:blank';
    els.htmlLiveFrame.dataset.docId = '';
  }
  els.htmlLiveFrame.classList.add('hidden');
  els.pdfCanvasWrap.classList.remove('html-frame-mode');
}

function setFullPreviewMode(full) {
  state.fullPreviewMode = Boolean(full);
  els.workspace.classList.toggle('full-preview-mode', state.fullPreviewMode);
  if (els.fullPreviewBtn) {
    els.fullPreviewBtn.classList.toggle('active-toggle', state.fullPreviewMode);
    els.fullPreviewBtn.textContent = state.fullPreviewMode ? '还原分栏' : '全宽交互';
  }
  if (state.fitWidth && state.mode === 'pdf' && state.docType === 'pdf') {
    setTimeout(() => renderPdfPage(state.currentPage), 40);
  }
}

/**
 * 若打开的 HTML 是纯前端 JS 动态渲染页面（如 Vue/React/SPA 静态源里只有 <div id="app"></div>），
 * 待同源 iframe 脚本执行完毕后，自动从真实渲染后的 DOM 补抓可见文字供右侧语音朗读。
 */
function syncDynamicHtmlDomTextIfSparse(expectedDocId) {
  setTimeout(() => {
    if (state.docId !== expectedDocId || state.docType !== 'html') return;
    const staticCharCount = state.richPages.reduce(
      (sum, p) => sum + (p.paragraphs || []).reduce((s, it) => s + (it.text || '').length, 0),
      0
    );
    if (staticCharCount >= 80) return;

    try {
      const doc = els.htmlLiveFrame.contentDocument;
      if (!doc || !doc.body) return;
      const liveText = (doc.body.innerText || '').trim();
      if (liveText.length <= staticCharCount + 30) return;

      const lines = liveText
        .split(/\r?\n/)
        .map((l) => l.replace(/\s+/g, ' ').trim())
        .filter(Boolean);
      if (!lines.length) return;

      const pages = [];
      let curParas = [];
      let curChars = 0;
      for (const line of lines) {
        if (curParas.length > 0 && curChars + line.length > 2400) {
          pages.push({ pageNum: pages.length + 1, html: '', paragraphs: curParas });
          curParas = [];
          curChars = 0;
        }
        curParas.push({ text: line, isCode: false });
        curChars += line.length;
      }
      if (curParas.length > 0) {
        pages.push({ pageNum: pages.length + 1, html: '', paragraphs: curParas });
      }
      if (pages.length > 0) {
        state.richPages = pages;
        state.totalPages = pages.length;
        state.pageTextCache.clear();
        openPage(1, { resetSentence: true, autoPlay: false });
        scanDocumentDurationInBackground();
      }
    } catch {
      // ignore cross-origin or disposed frame
    }
  }, 450);
}

async function renderPdfPage(pageNum) {
  if (state.mode === 'demo') {
    resetHtmlLiveFrame();
    els.pdfCanvas.classList.add('hidden');
    els.docHtmlView.classList.add('hidden');
    els.demoPreviewNotice.classList.remove('hidden');
    return;
  }

  // Live Interactive HTML Mode (preserves full CSS, JS, interactive flowcharts, modals & sub-iframes!)
  if (state.docType === 'html' && state.livePreviewUrl) {
    els.pdfCanvas.classList.add('hidden');
    els.docHtmlView.classList.add('hidden');
    els.demoPreviewNotice.classList.add('hidden');
    els.pdfCanvasWrap.classList.add('html-frame-mode');
    els.htmlLiveFrame.classList.remove('hidden');

    if (els.htmlLiveFrame.dataset.docId !== state.docId) {
      const targetDocId = state.docId;
      els.htmlLiveFrame.dataset.docId = targetDocId;
      els.htmlLiveFrame.onload = () => syncDynamicHtmlDomTextIfSparse(targetDocId);
      els.htmlLiveFrame.src = state.livePreviewUrl;
    }

    const scale = state.fitWidth ? 1.0 : state.zoom;
    els.htmlLiveFrame.style.zoom = String(scale);
    els.zoomLabel.textContent = `${Math.round(scale * 100)}%`;
    return;
  }

  resetHtmlLiveFrame();

  // Word / EPUB / Markdown / TXT structured HTML preview
  if (state.docType && state.docType !== 'pdf') {
    els.pdfCanvas.classList.add('hidden');
    els.demoPreviewNotice.classList.add('hidden');
    els.docHtmlView.classList.remove('hidden');

    const pageObj = state.richPages[pageNum - 1];
    els.docHtmlView.innerHTML = pageObj?.html || '<p>（本页无内容）</p>';
    const scale = state.fitWidth ? 1.0 : state.zoom;
    els.docHtmlView.style.fontSize = `${Math.round(15 * scale * 10) / 10}px`;
    els.zoomLabel.textContent = `${Math.round(scale * 100)}%`;
    els.pdfCanvasWrap.scrollTop = 0;
    return;
  }

  els.pdfCanvas.classList.remove('hidden');
  els.docHtmlView.classList.add('hidden');
  els.demoPreviewNotice.classList.add('hidden');

  if (!state.pdfDoc) return;

  if (renderTask) {
    try {
      renderTask.cancel();
    } catch {
      // ignore
    }
    renderTask = null;
  }

  const page = await state.pdfDoc.getPage(pageNum);
  const baseViewport = page.getViewport({ scale: 1.0 });

  if (state.fitWidth) {
    const availableWidth = Math.max(240, els.pdfCanvasWrap.clientWidth - 40);
    state.zoom = Math.max(0.4, Math.min(2.5, availableWidth / baseViewport.width));
  }

  els.zoomLabel.textContent = `${Math.round(state.zoom * 100)}%`;

  const dpr = window.devicePixelRatio || 1;
  const viewport = page.getViewport({ scale: state.zoom });

  els.pdfCanvas.width = Math.floor(viewport.width * dpr);
  els.pdfCanvas.height = Math.floor(viewport.height * dpr);
  els.pdfCanvas.style.width = `${Math.floor(viewport.width)}px`;
  els.pdfCanvas.style.height = `${Math.floor(viewport.height)}px`;

  const ctx = els.pdfCanvas.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

  renderTask = page.render({ canvasContext: ctx, viewport });
  try {
    await renderTask.promise;
  } catch (err) {
    if (err?.name !== 'RenderingCancelledException') {
      console.error('PDF render error:', err);
    }
  } finally {
    renderTask = null;
  }
}

// ================= Page & Sentence UI =================
function getCurrentPageData() {
  const cacheKey = `${state.currentPage}|${state.smartJoin ? 'smart' : 'raw'}`;
  return state.pageTextCache.get(cacheKey) || { paragraphs: [], flat: [] };
}

async function openPage(
  pageNum,
  { resetSentence = true, initialSentenceIndex = -1, autoPlay = false } = {}
) {
  const clamped = Math.max(1, Math.min(state.totalPages, pageNum));
  state.currentPage = clamped;

  els.pageInput.value = clamped;
  els.pageCount.textContent = state.totalPages;
  els.prevPageBtn.disabled = clamped <= 1;
  els.nextPageBtn.disabled = clamped >= state.totalPages;
  els.textPaneTitle.textContent = `第 ${clamped} 页`;

  if (resetSentence) {
    state.activeSentenceIndex = -1;
  }
  resetLoopOnPageChange();

  const [, structured] = await Promise.all([
    renderPdfPage(clamped),
    extractPageText(clamped),
  ]);

  if (initialSentenceIndex >= 0 && initialSentenceIndex < structured.flat.length) {
    state.activeSentenceIndex = initialSentenceIndex;
  }

  renderSentencesList(structured);
  highlightActiveOutlineItem();
  updatePlaybackControlsUI();
  updateDurationUI();
  scheduleProgressSave();

  // Warm up first 3 sentences of the newly opened page silently so clicking Play starts instantaneously
  if (!autoPlay && structured.flat.length > 0 && state.mode !== 'empty') {
    prefetchUpcoming((initialSentenceIndex >= 0 ? initialSentenceIndex : 0) - 1);
  }

  if (initialSentenceIndex >= 0) {
    highlightActiveSentence(true);
  }

  if (autoPlay && structured.flat.length > 0) {
    playFromSentence(initialSentenceIndex >= 0 ? initialSentenceIndex : 0);
  } else if (autoPlay && structured.flat.length === 0) {
    if (state.autoNextPage && state.currentPage < state.totalPages) {
      showToast(`第 ${clamped} 页无文字，已自动跳至下一页`);
      openPage(clamped + 1, { resetSentence: true, autoPlay: true });
    } else {
      stopPlayback(false);
    }
  }
}

function renderSentencesList(structured) {
  els.sentenceList.innerHTML = '';
  els.sentenceCountBadge.textContent = `${structured.flat.length} 句`;

  if (structured.flat.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'empty-page-notice';
    empty.textContent =
      '当前页面未检测到可选中文字（可能是封面图或扫描版 PDF）。你可以翻到其他页面继续朗读。';
    els.sentenceList.appendChild(empty);
    return;
  }

  const frag = document.createDocumentFragment();
  for (const para of structured.paragraphs) {
    const block = document.createElement('div');
    block.className = 'paragraph-block';

    for (const item of para) {
      const analysis = analyzeSentence(item);
      const skipped = analysis.spoken === '' && Boolean(analysis.skipReason);
      const div = document.createElement('div');
      div.className = skipped ? 'sentence-item skipped' : 'sentence-item';
      div.dataset.index = String(item.id);

      const numSpan = document.createElement('span');
      numSpan.className = 'sentence-num';
      numSpan.textContent = `${item.id + 1}`;
      div.appendChild(numSpan);

      appendHighlightedSentenceContent(div, item.text);

      if (skipped) {
        const tag = document.createElement('span');
        tag.className = 'skip-tag';
        tag.textContent = SKIP_REASON_LABELS[analysis.skipReason] || '已跳过';
        div.appendChild(tag);
      }

      // Subtle hover bookmark star
      const starBtn = document.createElement('button');
      starBtn.type = 'button';
      const marked = isSentenceBookmarked(state.currentPage, item.id);
      starBtn.className = marked ? 'bookmark-star-btn bookmarked' : 'bookmark-star-btn';
      starBtn.textContent = marked ? '★' : '☆';
      starBtn.title = marked ? '取消收藏 (B)' : '收藏此句书签 (B)';
      starBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        toggleBookmarkForSentence(state.currentPage, item.id, item.text);
      });
      div.appendChild(starBtn);

      div.addEventListener('click', () => {
        playFromSentence(item.id);
      });

      block.appendChild(div);
    }

    frag.appendChild(block);
  }

  els.sentenceList.appendChild(frag);
  highlightActiveSentence(false);
}

function highlightActiveSentence(scrollIntoView = true) {
  const items = els.sentenceList.querySelectorAll('.sentence-item');
  items.forEach((el) => {
    const idx = Number(el.dataset.index);
    el.classList.toggle('active', idx === state.activeSentenceIndex);
    el.classList.toggle('spoken', state.activeSentenceIndex >= 0 && idx < state.activeSentenceIndex);

    const inAb =
      state.loopMode === 'ab' &&
      state.loopA >= 0 &&
      (state.loopB >= state.loopA ? idx >= state.loopA && idx <= state.loopB : idx === state.loopA);
    el.classList.toggle('loop-in-range', inAb);
    el.querySelectorAll('.loop-badge').forEach((b) => b.remove());
    if (state.loopMode === 'ab') {
      if (idx === state.loopA) {
        const b = document.createElement('span');
        b.className = 'loop-badge';
        b.textContent = 'A';
        el.appendChild(b);
      }
      if (idx === state.loopB && state.loopB >= state.loopA) {
        const b = document.createElement('span');
        b.className = 'loop-badge';
        b.textContent = 'B';
        el.appendChild(b);
      }
    }
  });

  if (scrollIntoView && state.autoScroll && state.activeSentenceIndex >= 0) {
    const activeEl = els.sentenceList.querySelector(
      `.sentence-item[data-index="${state.activeSentenceIndex}"]`
    );
    if (activeEl) {
      activeEl.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }
  }
}

function updatePlaybackControlsUI() {
  const hasDoc = state.mode !== 'empty';
  const pageData = getCurrentPageData();
  const total = pageData.flat.length;

  els.playPauseBtn.disabled = !hasDoc || total === 0;
  els.stopBtn.disabled = !hasDoc || (!state.isPlaying && !state.isPaused);
  els.prevSentBtn.disabled = !hasDoc || total === 0;
  els.nextSentBtn.disabled = !hasDoc || total === 0;

  const showPause = state.isPlaying && !state.isPaused && !state.isLoadingAudio;
  els.playIcon.classList.toggle('hidden', showPause || state.isLoadingAudio);
  els.pauseIcon.classList.toggle('hidden', !showPause);
  els.loadingSpinner.classList.toggle('hidden', !state.isLoadingAudio);

  if (!hasDoc) {
    els.progressStatus.textContent = '请选择本地文档或从书架继续阅读';
    els.progressCounter.textContent = '';
    els.progressBar.style.width = '0%';
    return;
  }

  if (total === 0) {
    els.progressStatus.textContent = `第 ${state.currentPage} 页没有可朗读的文字`;
    els.progressCounter.textContent = `第 ${state.currentPage}/${state.totalPages} 页`;
    els.progressBar.style.width = '0%';
    return;
  }

  const idx = state.activeSentenceIndex >= 0 ? state.activeSentenceIndex : 0;
  const pct = state.activeSentenceIndex >= 0 ? Math.round(((idx + 1) / total) * 100) : 0;
  els.progressBar.style.width = `${pct}%`;
  els.progressCounter.textContent = `第 ${state.currentPage}/${state.totalPages} 页 · 第 ${idx + 1}/${total} 句`;
  updateDurationUI();

  if (state.isLoadingAudio) {
    els.progressStatus.textContent = '正在合成 Edge 神经语音...';
  } else if (state.isPlaying && !state.isPaused) {
    const preview = pageData.flat[idx]?.text || '';
    els.progressStatus.textContent = `正在朗读：${preview}`;
  } else if (state.isPaused) {
    els.progressStatus.textContent = '已暂停（按空格键继续）';
  } else {
    els.progressStatus.textContent = '就绪 · 按空格或点击右侧任意句子开始朗读';
  }
}

// ================= Voice Management =================
async function loadEdgeVoices() {
  try {
    const res = await fetch('/api/voices');
    const data = await res.json();
    state.edgeVoices = data.voices || [];
    state.edgeOnline = Boolean(data.online);
  } catch {
    state.edgeOnline = false;
    state.edgeVoices = [
      { shortName: 'zh-CN-XiaoxiaoNeural', locale: 'zh-CN', label: '晓晓 · 温暖自然 (女声 / 普通话)', featured: true },
      { shortName: 'zh-CN-YunxiNeural', locale: 'zh-CN', label: '云希 · 阳光清朗 (男声 / 普通话)', featured: true },
      { shortName: 'zh-CN-YunyangNeural', locale: 'zh-CN', label: '云扬 · 新闻播报 (男声 / 普通话)', featured: true },
      { shortName: 'en-US-AriaNeural', locale: 'en-US', label: 'Aria · 美式英语 (女声)', featured: true },
    ];
  }

  els.edgeOnlineDot.classList.toggle('offline', !state.edgeOnline);

  if (!state.edgeOnline && state.engine === 'edge') {
    showToast('当前无法连接 Edge 在线语音服务，已自动切换为离线语音', 4000);
    setEngine('browser', false);
  } else {
    renderVoiceDropdown();
  }
}

async function loadOfflineNativeVoices() {
  try {
    const res = await fetch('/api/offline/voices');
    const data = await res.json();
    if (data.available && Array.isArray(data.voices) && data.voices.length > 0) {
      state.offlineNativeAvailable = true;
      state.offlineVoices = data.voices;
      if (
        !state.selectedOfflineVoice ||
        !data.voices.some((v) => v.shortName === state.selectedOfflineVoice)
      ) {
        state.selectedOfflineVoice = data.voices[0].shortName;
      }
      if (state.engine === 'browser') {
        renderVoiceDropdown();
      }
    }
  } catch {
    state.offlineNativeAvailable = false;
  }
}

function loadBrowserVoices() {
  if (!('speechSynthesis' in window)) return;
  const list = window.speechSynthesis.getVoices() || [];
  if (list.length === 0) return;

  // Only keep genuine local offline voices as browser fallback (exclude broken Online voices)
  const localOnly = list.filter((v) => v.localService && !/online/i.test(v.name));
  const pool = localOnly.length > 0 ? localOnly : list;
  const sorted = [...pool].sort((a, b) => {
    const score = (v) => {
      let s = 0;
      if (v.localService) s += 100;
      if (/online/i.test(v.name)) s -= 80;
      if (v.lang.toLowerCase().startsWith('zh-cn')) s += 40;
      else if (v.lang.toLowerCase().startsWith('zh')) s += 30;
      else if (v.lang.toLowerCase().startsWith('en')) s += 15;
      return s;
    };
    return score(b) - score(a);
  });

  state.browserVoices = sorted;
  if (!state.selectedBrowserVoiceURI || !sorted.some((v) => v.voiceURI === state.selectedBrowserVoiceURI)) {
    state.selectedBrowserVoiceURI = sorted[0]?.voiceURI || '';
  }

  if (state.engine === 'browser' && !state.offlineNativeAvailable) {
    renderVoiceDropdown();
  }
}

function renderVoiceDropdown() {
  els.voiceSelect.innerHTML = '';

  if (state.engine === 'edge') {
    const featured = state.edgeVoices.filter((v) => v.featured);
    const others = state.edgeVoices.filter((v) => !v.featured);

    if (featured.length > 0) {
      const group1 = document.createElement('optgroup');
      group1.label = '精选常用音色';
      for (const v of featured) {
        const opt = document.createElement('option');
        opt.value = v.shortName;
        opt.textContent = v.label;
        group1.appendChild(opt);
      }
      els.voiceSelect.appendChild(group1);
    }

    if (others.length > 0) {
      const group2 = document.createElement('optgroup');
      group2.label = '更多微软神经语音';
      for (const v of others) {
        const opt = document.createElement('option');
        opt.value = v.shortName;
        opt.textContent = v.label;
        group2.appendChild(opt);
      }
      els.voiceSelect.appendChild(group2);
    }

    if (state.edgeVoices.some((v) => v.shortName === state.selectedEdgeVoice)) {
      els.voiceSelect.value = state.selectedEdgeVoice;
    } else if (state.edgeVoices[0]) {
      state.selectedEdgeVoice = state.edgeVoices[0].shortName;
      els.voiceSelect.value = state.selectedEdgeVoice;
    }
  } else if (state.offlineNativeAvailable && state.offlineVoices.length > 0) {
    for (const v of state.offlineVoices) {
      const opt = document.createElement('option');
      opt.value = v.shortName;
      opt.textContent = v.label;
      els.voiceSelect.appendChild(opt);
    }
    els.voiceSelect.value = state.selectedOfflineVoice || state.offlineVoices[0].shortName;
  } else {
    if (state.browserVoices.length === 0) {
      const opt = document.createElement('option');
      opt.value = '';
      opt.textContent = '系统默认离线语音';
      els.voiceSelect.appendChild(opt);
      return;
    }

    for (const v of state.browserVoices) {
      const opt = document.createElement('option');
      opt.value = v.voiceURI;
      const tag = v.localService ? '本地' : '在线';
      opt.textContent = `${v.name} [${tag}] (${v.lang})`;
      els.voiceSelect.appendChild(opt);
    }
    els.voiceSelect.value = state.selectedBrowserVoiceURI;
  }
}

function setEngine(engine, persist = true) {
  if (state.engine === engine) {
    renderVoiceDropdown();
    return;
  }
  const wasPlaying = state.isPlaying && !state.isPaused;
  const resumeIdx = state.activeSentenceIndex;

  stopPlayback(false);
  state.engine = engine;

  els.engineEdgeBtn.classList.toggle('active', engine === 'edge');
  els.engineEdgeBtn.setAttribute('aria-selected', String(engine === 'edge'));
  els.engineBrowserBtn.classList.toggle('active', engine === 'browser');
  els.engineBrowserBtn.setAttribute('aria-selected', String(engine === 'browser'));

  renderVoiceDropdown();
  if (persist) savePrefs();

  if (wasPlaying && resumeIdx >= 0) {
    playFromSentence(resumeIdx);
  }
}

// ================= Speed & Volume Control =================
function updateSpeedUI() {
  els.speedValueBadge.textContent = `${state.speed.toFixed(2)}x`;
  els.speedSlider.value = String(state.speed);

  els.speedPresets.querySelectorAll('.speed-preset').forEach((btn) => {
    const val = Number(btn.dataset.speed);
    btn.classList.toggle('active', Math.abs(val - state.speed) < 0.01);
  });
}

function setSpeed(newSpeed, { immediateApply = true } = {}) {
  const clamped = Math.round(Math.min(5.0, Math.max(0.5, Number(newSpeed))) * 100) / 100;
  if (!Number.isFinite(clamped)) return;
  state.speed = clamped;
  updateSpeedUI();
  updateDurationUI();
  if (state.mode === 'empty') renderHistoryBookshelf();
  savePrefs();

  if (!immediateApply) return;

  if (state.isPlaying && !state.isPaused) {
    if (state.engine === 'edge' || state.offlineNativeAvailable) {
      if (state.audioEl && !state.audioEl.paused && state.audioBaseSpeed > 0) {
        const ratio = Math.min(4.0, Math.max(0.5, state.speed / state.audioBaseSpeed));
        state.audioEl.preservesPitch = true;
        state.audioEl.playbackRate = ratio;
      }
      prefetchUpcoming(state.activeSentenceIndex);
    } else if (state.engine === 'browser') {
      playFromSentence(state.activeSentenceIndex);
    }
  }
}

function setVolume(vol) {
  const clamped = Math.min(1, Math.max(0, Number(vol)));
  state.volume = clamped;
  els.volumeSlider.value = String(clamped);
  els.volumeLabel.textContent = `${Math.round(clamped * 100)}%`;
  state.audioEl.volume = clamped;
  savePrefs();
}

// ================= Audio Synthesis & Prefetching (Edge Online & Windows Native Offline) =================
function getAudioCacheKey(mode, text, voice, speed) {
  return `${mode}|${voice}|${speed.toFixed(2)}|${text}`;
}

function trimAudioBlobCache() {
  const MAX_ITEMS = 90;
  while (state.audioBlobCache.size > MAX_ITEMS) {
    const oldestKey = state.audioBlobCache.keys().next().value;
    const url = state.audioBlobCache.get(oldestKey);
    if (url) URL.revokeObjectURL(url);
    state.audioBlobCache.delete(oldestKey);
  }
}

async function fetchSynthesizedAudioUrl(mode, text, voice, speed, signal) {
  const key = getAudioCacheKey(mode, text, voice, speed);
  if (state.audioBlobCache.has(key)) return state.audioBlobCache.get(key);
  if (state.prefetchInFlight.has(key)) return state.prefetchInFlight.get(key);

  const endpoint = mode === 'offline' ? '/api/offline/tts' : '/api/tts';

  const promise = (async () => {
    const response = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text, voice, speed }),
      signal,
    });

    if (response.status === 204) return null;

    if (!response.ok) {
      let msg = '语音合成请求失败';
      try {
        const errJson = await response.json();
        msg = errJson.error || msg;
      } catch {}
      throw new Error(msg);
    }

    const blob = await response.blob();
    if (!blob || blob.size === 0) return null;

    const url = URL.createObjectURL(blob);
    state.audioBlobCache.set(key, url);
    trimAudioBlobCache();
    return url;
  })();

  state.prefetchInFlight.set(key, promise);
  try {
    return await promise;
  } finally {
    state.prefetchInFlight.delete(key);
  }
}

function getNativeSynthesisSpeed(targetSpeed) {
  // Both Edge TTS and Windows WinRT SpeechSynthesizer cap cleanly at 3.0x; >3.0x uses pitch-preserved playbackRate
  return Math.min(3.0, Math.max(0.5, Number(targetSpeed) || 1.0));
}

/**
 * 滚动水位线并发预合成（Sliding Character Buffer）
 * - 始终保持当前句之后至少预合成 >= 600 字（最少 6 句、最多 25 句），
 *   即使连续遇到很多短句或开 5.0x 极速，前方也始终有充足的滚动音频缓冲池，绝不读一句卡一会！
 * - 带并发队列限流（最多 4 个并发同时合成），不压垮网络、不重复请求。
 */
const MIN_PREFETCH_CHARS = 600;
const MIN_PREFETCH_SENTENCES = 6;
const MAX_PREFETCH_SENTENCES = 25;
const MAX_PREFETCH_CONCURRENCY = 4;
let prefetchActiveCount = 0;
let prefetchQueue = [];

function drainPrefetchQueue() {
  while (prefetchActiveCount < MAX_PREFETCH_CONCURRENCY && prefetchQueue.length > 0) {
    const job = prefetchQueue.shift();
    if (state.audioBlobCache.has(job.key) || state.prefetchInFlight.has(job.key)) {
      continue;
    }
    prefetchActiveCount += 1;
    fetchSynthesizedAudioUrl(job.mode, job.spoken, job.voice, job.synthSpeed)
      .catch(() => {})
      .finally(() => {
        prefetchActiveCount = Math.max(0, prefetchActiveCount - 1);
        drainPrefetchQueue();
      });
  }
}

function prefetchUpcoming(currentIndex) {
  const useEdge = state.engine === 'edge' && state.edgeOnline;
  const useNativeOffline = state.engine === 'browser' && state.offlineNativeAvailable;
  if (!useEdge && !useNativeOffline) return;

  const mode = useEdge ? 'edge' : 'offline';
  const voice = useEdge ? state.selectedEdgeVoice : state.selectedOfflineVoice;
  const synthSpeed = getNativeSynthesisSpeed(state.speed);
  const pageData = getCurrentPageData();

  // Rolling forward window: keep accumulating sentences until buffered chars >= 600 (and at least 6 sentences)
  const freshJobs = [];
  let aheadChars = 0;
  let aheadSentences = 0;

  for (let i = currentIndex + 1; i < pageData.flat.length; i++) {
    if (aheadSentences >= MAX_PREFETCH_SENTENCES) break;
    if (aheadChars >= MIN_PREFETCH_CHARS && aheadSentences >= MIN_PREFETCH_SENTENCES) break;

    const spoken = getSpokenText(pageData.flat[i]);
    if (!spoken) continue;
    aheadChars += spoken.length;
    aheadSentences += 1;

    const key = getAudioCacheKey(mode, spoken, voice, synthSpeed);
    if (!state.audioBlobCache.has(key) && !state.prefetchInFlight.has(key)) {
      freshJobs.push({ key, mode, spoken, voice, synthSpeed });
    }
  }
  prefetchQueue = freshJobs;
  drainPrefetchQueue();
}

// ================= Core Playback Engine =================
function cancelCurrentAudioOnly() {
  if (state.activeFetchController) {
    state.activeFetchController.abort();
    state.activeFetchController = null;
  }

  state.audioEl.onended = null;
  state.audioEl.onerror = null;
  state.audioEl.pause();
  state.audioEl.currentTime = 0;

  if ('speechSynthesis' in window) {
    window.speechSynthesis.cancel();
  }
  state.currentUtterance = null;
}

function stopPlayback(resetHighlight = true) {
  state.playToken += 1;
  cancelCurrentAudioOnly();
  state.isPlaying = false;
  state.isPaused = false;
  state.isLoadingAudio = false;
  if (resetHighlight) {
    state.activeSentenceIndex = -1;
    highlightActiveSentence(false);
  }
  updatePlaybackControlsUI();
}

function togglePlayPause() {
  const pageData = getCurrentPageData();
  if (pageData.flat.length === 0) return;

  if (!state.isPlaying && !state.isPaused) {
    const startIdx = state.activeSentenceIndex >= 0 ? state.activeSentenceIndex : 0;
    playFromSentence(startIdx);
    return;
  }

  if (state.isPlaying && !state.isPaused) {
    state.isPaused = true;
    if (state.engine === 'edge' || state.offlineNativeAvailable) {
      state.audioEl.pause();
    } else if ('speechSynthesis' in window) {
      window.speechSynthesis.pause();
    }
    updatePlaybackControlsUI();
    saveProgressNow();
  } else if (state.isPaused) {
    state.isPaused = false;
    if (state.engine === 'edge' || state.offlineNativeAvailable) {
      if (state.audioEl.src) {
        state.audioEl.play().catch(() => {
          playFromSentence(state.activeSentenceIndex);
        });
      } else {
        playFromSentence(state.activeSentenceIndex);
      }
    } else if ('speechSynthesis' in window) {
      if (window.speechSynthesis.paused) {
        window.speechSynthesis.resume();
      } else {
        playFromSentence(state.activeSentenceIndex);
      }
    }
    updatePlaybackControlsUI();
  }
}

function advanceToNextSentence(token) {
  if (token !== state.playToken) return;
  const pageData = getCurrentPageData();

  // Single-sentence repeat loop
  if (state.loopMode === 'single' && state.activeSentenceIndex >= 0) {
    state.loopDoneCount += 1;
    if (state.loopTargetCount === 0 || state.loopDoneCount < state.loopTargetCount) {
      playFromSentence(state.activeSentenceIndex);
      return;
    }
    state.loopDoneCount = 0;
  }

  // A-B range repeat loop
  if (
    state.loopMode === 'ab' &&
    state.loopA >= 0 &&
    state.loopB >= state.loopA &&
    state.activeSentenceIndex >= state.loopB
  ) {
    state.loopDoneCount += 1;
    if (state.loopTargetCount === 0 || state.loopDoneCount < state.loopTargetCount) {
      playFromSentence(state.loopA);
      return;
    }
    state.loopDoneCount = 0;
    state.loopMode = 'off';
    state.loopA = -1;
    state.loopB = -1;
    updateLoopUI();
    showToast('A-B 区间复读已完成指定遍数，继续向后朗读', 2000);
  }

  const nextIndex = state.activeSentenceIndex + 1;

  if (nextIndex < pageData.flat.length) {
    playFromSentence(nextIndex);
    return;
  }

  // Reached end of current page
  if (state.sleepMode === 'page') {
    state.sleepMode = 'off';
    updateSleepTimerUI();
    stopPlayback(false);
    saveProgressNow();
    showToast('当前页朗读完毕，已按定时自动停止', 3500);
    return;
  }

  if (state.autoNextPage && state.currentPage < state.totalPages) {
    openPage(state.currentPage + 1, { resetSentence: true, autoPlay: true });
  } else {
    // Finished reading the entire document -> mark completed!
    if (state.mode === 'pdf') {
      state.completed = true;
      saveProgressNow();
    }
    const playlist = getCurrentBookPlaylist();
    const curIdx = playlist.findIndex((b) => b.docId === state.docId);
    const nextBook =
      state.mode === 'pdf' && state.autoNextBook && curIdx >= 0 && curIdx < playlist.length - 1
        ? playlist[curIdx + 1]
        : null;

    if (nextBook && nextBook.fileExists) {
      showToast(
        `《${state.fileName.replace(/\.(?:pdf|html|htm|epub|docx|md|markdown|txt)$/i, '')}》已读完，自动连播下一本...`,
        3500
      );
      switchAdjacentBook(1, { autoPlay: true });
    } else {
      showToast('当前文档已全部朗读完毕，已标记为「已读」');
      stopPlayback(false);
    }
  }
}

/**
 * 从当前页第 index 句开始朗读（核心播放调度入口）
 * - 使用自增 `playToken` 防止异步并发竞态：用户快速连点不同句子时，旧请求返回后自动丢弃，绝不串音
 * - 遇到被降噪过滤掉的句子（网址/页码/代码等），自动递归跳到下一句继续朗读
 */
async function playFromSentence(index) {
  const pageData = getCurrentPageData();
  if (index < 0 || index >= pageData.flat.length) return;

  const token = ++state.playToken;
  cancelCurrentAudioOnly();

  state.activeSentenceIndex = index;
  state.isPlaying = true;
  state.isPaused = false;
  highlightActiveSentence(true);
  scheduleProgressSave();

  const item = pageData.flat[index];
  const sentence = getSpokenText(item);

  if (!sentence) {
    advanceToNextSentence(token);
    return;
  }

  syncDesktopSubtitle();

  if (state.engine === 'edge') {
    await playSentenceWithAudioEndpoint('edge', sentence, index, token);
  } else if (state.offlineNativeAvailable) {
    await playSentenceWithAudioEndpoint('offline', sentence, index, token);
  } else {
    playSentenceWithBrowser(sentence, token);
  }
}

async function playSentenceWithAudioEndpoint(mode, sentence, index, token) {
  const voice = mode === 'offline' ? state.selectedOfflineVoice : state.selectedEdgeVoice;
  const synthesisSpeed = getNativeSynthesisSpeed(state.speed);
  const controller = new AbortController();
  state.activeFetchController = controller;

  state.isLoadingAudio = true;
  updatePlaybackControlsUI();

  // Immediately start prefetching upcoming sentences IN PARALLEL with the current sentence!
  // Previously prefetch only started AFTER the current sentence finished downloading, causing gaps.
  prefetchUpcoming(index);

  try {
    const audioUrl = await fetchSynthesizedAudioUrl(
      mode,
      sentence,
      voice,
      synthesisSpeed,
      controller.signal
    );
    if (token !== state.playToken) return;

    state.isLoadingAudio = false;

    if (!audioUrl) {
      advanceToNextSentence(token);
      return;
    }

    state.audioBaseSpeed = synthesisSpeed;
    state.audioEl.src = audioUrl;
    state.audioEl.volume = state.volume;
    state.audioEl.preservesPitch = true;
    state.audioEl.playbackRate = Math.min(4.0, Math.max(0.5, state.speed / synthesisSpeed));

    state.audioEl.onended = () => {
      if (token !== state.playToken) return;
      advanceToNextSentence(token);
    };

    state.audioEl.onerror = () => {
      if (token !== state.playToken) return;
      showToast('音频播放出错，正在跳过本句');
      advanceToNextSentence(token);
    };

    await state.audioEl.play();
    if (token !== state.playToken) return;
    updatePlaybackControlsUI();
  } catch (err) {
    if (token !== state.playToken || err?.name === 'AbortError') return;
    state.isLoadingAudio = false;
    if (mode === 'edge') {
      state.edgeOnline = false;
      els.edgeOnlineDot.classList.add('offline');
      showToast('Edge 在线语音暂时不可用，已切换为本地离线语音继续朗读', 4000);
      setEngine('browser', false);
      playFromSentence(index);
    } else {
      state.offlineNativeAvailable = false;
      renderVoiceDropdown();
      playSentenceWithBrowser(sentence, token);
    }
  }
}

function playSentenceWithBrowser(sentence, token) {
  if (!('speechSynthesis' in window)) {
    showToast('当前环境不支持浏览器内置语音');
    stopPlayback(false);
    return;
  }

  state.isLoadingAudio = false;
  updatePlaybackControlsUI();

  // Small delay after cancel() avoids Chromium/Windows silent-speech bug
  setTimeout(() => {
    if (token !== state.playToken) return;
    const utter = new SpeechSynthesisUtterance(sentence);
    utter.rate = Math.min(5.0, Math.max(0.5, state.speed));
    utter.volume = state.volume;

    const chosenVoice = state.browserVoices.find((v) => v.voiceURI === state.selectedBrowserVoiceURI);
    if (chosenVoice) {
      utter.voice = chosenVoice;
      utter.lang = chosenVoice.lang;
    } else {
      utter.lang = 'zh-CN';
    }

    utter.onend = () => {
      if (token !== state.playToken) return;
      advanceToNextSentence(token);
    };

    utter.onerror = (ev) => {
      if (token !== state.playToken) return;
      if (ev.error === 'canceled' || ev.error === 'interrupted') return;
      advanceToNextSentence(token);
    };

    state.currentUtterance = utter;
    window.speechSynthesis.resume();
    window.speechSynthesis.speak(utter);
  }, 30);
}

// ================= View Switching & Document Loading =================
function setReadingChromeVisible(visible) {
  els.backHomeBtn.classList.toggle('hidden', !visible);
  els.brandBlock.classList.toggle('hidden', visible);
  els.toggleDrawerBtn.classList.toggle('hidden', !visible);
  els.exportBtn.classList.toggle('hidden', !visible);
  els.bookSwitchGroup.classList.toggle('hidden', !visible);
  if (!visible) {
    els.durationBadge.classList.add('hidden');
  } else {
    updateBookSwitchButtons();
  }
}

async function goBackHome() {
  if (state.mode === 'empty') return;
  await saveProgressNow();
  stopPlayback(true);
  state.docStats.scanToken += 1;
  state.searchToken += 1;
  setDrawerOpen(false);

  if (state.pdfDoc) {
    try {
      await state.pdfDoc.destroy();
    } catch {}
    state.pdfDoc = null;
  }

  resetHtmlLiveFrame();
  setFullPreviewMode(false);
  state.mode = 'empty';
  state.docType = '';
  state.livePreviewUrl = '';
  state.richPages = [];
  state.docId = '';
  state.fileName = '';
  state.filePath = '';
  state.collectionId = '';
  state.completed = false;
  state.totalPages = 0;
  state.pageTextCache.clear();
  state.bookmarks = [];
  state.outlineItems = [];

  els.workspace.classList.add('hidden');
  els.emptyState.classList.remove('hidden');
  setReadingChromeVisible(false);
  updatePlaybackControlsUI();
  await loadHistoryBookshelf();
}

function stripDocExt(name) {
  return String(name || '').replace(/\.(?:pdf|html|htm|epub|docx|md|markdown|txt)$/i, '');
}

async function loadPdfFromArrayBuffer(
  arrayBuffer,
  {
    docId,
    fileName,
    filePath,
    fileSize,
    fileMtimeMs = 0,
    collectionId = '',
    completed = false,
    isCachedCopy,
    resumePage = 1,
    resumeSentence = -1,
    autoPlay = false,
  }
) {
  stopPlayback(true);
  state.docStats.scanToken += 1;
  state.searchToken += 1;
  showToast(`正在解析 ${fileName}...`, 2000);

  try {
    const loadingTask = pdfjsLib.getDocument({
      data: arrayBuffer,
      cMapUrl: '/pdfjs/cmaps/',
      cMapPacked: true,
      standardFontDataUrl: '/pdfjs/standard_fonts/',
    });

    const pdf = await loadingTask.promise;

    if (state.pdfDoc) {
      try {
        await state.pdfDoc.destroy();
      } catch {}
    }

    resetHtmlLiveFrame();
    state.mode = 'pdf';
    state.docType = 'pdf';
    state.livePreviewUrl = '';
    state.pdfDoc = pdf;
    state.richPages = [];
    state.docId = docId;
    state.fileName = fileName;
    state.filePath = filePath || '';
    state.fileSize = fileSize || arrayBuffer.byteLength;
    state.fileMtimeMs = fileMtimeMs || 0;
    state.collectionId = collectionId || '';
    state.completed = Boolean(completed);
    state.isCachedCopy = Boolean(isCachedCopy);
    state.totalPages = pdf.numPages;
    state.pageTextCache.clear();
    state.fitWidth = true;

    els.emptyState.classList.add('hidden');
    els.workspace.classList.remove('hidden');
    setReadingChromeVisible(true);

    els.fileBadge.textContent = `${stripDocExt(fileName)} (${pdf.numPages}页)`;
    els.fileBadge.title = filePath ? `${fileName}\n${filePath}` : fileName;

    els.searchInput.value = '';
    els.searchResults.innerHTML = '';
    els.searchMeta.textContent = '输入关键词检索全部页面';

    await loadDocumentBookmarks();

    const targetPage = Math.max(1, Math.min(pdf.numPages, resumePage || 1));
    await openPage(targetPage, {
      resetSentence: true,
      initialSentenceIndex: resumeSentence,
      autoPlay,
    });

    loadPdfOutline();
    scanDocumentDurationInBackground();
    await saveProgressNow();
    await loadHistoryBookshelf();

    if (!autoPlay) {
      if (targetPage > 1 || resumeSentence > 0) {
        showToast(
          `已恢复上次进度：第 ${targetPage} 页${resumeSentence > 0 ? ` 第 ${resumeSentence + 1} 句` : ''}`,
          3000
        );
      } else {
        showToast(`已加载 ${fileName}（共 ${pdf.numPages} 页）`);
      }
    }
  } catch (err) {
    console.error('Failed to load PDF:', err);
    showToast('PDF 解析失败：文件可能已加密或损坏', 4500);
  }
}

async function loadRichDocument(
  parsedData,
  {
    docId,
    fileName,
    filePath,
    fileSize,
    fileMtimeMs = 0,
    collectionId = '',
    completed = false,
    isCachedCopy,
    resumePage = 1,
    resumeSentence = -1,
    autoPlay = false,
  }
) {
  stopPlayback(true);
  state.docStats.scanToken += 1;
  state.searchToken += 1;

  if (state.pdfDoc) {
    try {
      await state.pdfDoc.destroy();
    } catch {}
    state.pdfDoc = null;
  }

  state.mode = 'pdf';
  state.docType = parsedData.docType || 'txt';
  state.livePreviewUrl = parsedData.livePreviewUrl || '';
  if (state.docType !== 'html') {
    resetHtmlLiveFrame();
  } else if (!state.fullPreviewMode && !els.pdfPane.style.width) {
    // Give interactive HTML dashboards & flowcharts a generous 62% default left pane width
    els.pdfPane.style.width = '62%';
  }
  state.richPages = parsedData.pages || [];
  state.docId = docId;
  state.fileName = fileName;
  state.filePath = filePath || '';
  state.fileSize = fileSize || 0;
  state.fileMtimeMs = fileMtimeMs || 0;
  state.collectionId = collectionId || '';
  state.completed = Boolean(completed);
  state.isCachedCopy = Boolean(isCachedCopy);
  state.totalPages = Math.max(1, state.richPages.length);
  state.pageTextCache.clear();
  state.fitWidth = true;
  state.zoom = 1.0;

  els.emptyState.classList.add('hidden');
  els.workspace.classList.remove('hidden');
  setReadingChromeVisible(true);

  const typeLabel = state.docType.toUpperCase();
  els.fileBadge.textContent = `[${typeLabel}] ${stripDocExt(fileName)} (${state.totalPages}页)`;
  els.fileBadge.title = filePath ? `${fileName}\n${filePath}` : fileName;

  els.searchInput.value = '';
  els.searchResults.innerHTML = '';
  els.searchMeta.textContent = '输入关键词检索全部页面';

  // Populate outline immediately from parsed headings/chapters
  state.outlineItems = parsedData.outline || [];
  renderOutlineList();

  await loadDocumentBookmarks();

  const targetPage = Math.max(1, Math.min(state.totalPages, resumePage || 1));
  await openPage(targetPage, {
    resetSentence: true,
    initialSentenceIndex: resumeSentence,
    autoPlay,
  });

  scanDocumentDurationInBackground();
  await saveProgressNow();
  await loadHistoryBookshelf();

  if (!autoPlay) {
    if (targetPage > 1 || resumeSentence > 0) {
      showToast(
        `已恢复上次进度：第 ${targetPage} 页${resumeSentence > 0 ? ` 第 ${resumeSentence + 1} 句` : ''}`,
        3000
      );
    } else {
      showToast(`已加载 ${fileName}（共 ${state.totalPages} 页）`);
    }
  }
}

async function openLocalPdfByMeta(meta, existingHistory = null, { autoPlay = false } = {}) {
  const query = meta.filePath
    ? `filePath=${encodeURIComponent(meta.filePath)}`
    : `docId=${encodeURIComponent(meta.docId)}`;

  const res = await fetch(`/api/local-doc?${query}`);
  if (res.status === 404) {
    return { notFound: true };
  }
  if (!res.ok) {
    let msg = '读取本地文档失败';
    try {
      const err = await res.json();
      msg = err.message || err.error || msg;
    } catch {}
    throw new Error(msg);
  }

  const hist =
    existingHistory || state.historyItems.find((item) => item.docId === meta.docId) || null;
  const activeColDefault =
    state.activeCollectionId &&
    state.activeCollectionId !== '__all__' &&
    state.activeCollectionId !== '__ungrouped__'
      ? state.activeCollectionId
      : '';

  const commonOpts = {
    docId: meta.docId,
    fileName: meta.fileName,
    filePath: meta.filePath,
    fileSize: meta.fileSize || hist?.fileSize || 0,
    fileMtimeMs: meta.mtimeMs || meta.fileMtimeMs || hist?.fileMtimeMs || 0,
    collectionId: hist?.collectionId ?? meta.collectionId ?? activeColDefault,
    completed: Boolean(hist?.completed),
    isCachedCopy: Boolean(meta.isCachedCopy),
    resumePage: hist?.completed && autoPlay ? 1 : hist?.currentPage || 1,
    resumeSentence:
      hist?.completed && autoPlay
        ? 0
        : typeof hist?.sentenceIndex === 'number'
          ? hist.sentenceIndex
          : -1,
    autoPlay,
  };

  const ct = res.headers.get('content-type') || '';
  if (ct.includes('application/pdf')) {
    const buf = await res.arrayBuffer();
    await loadPdfFromArrayBuffer(buf, commonOpts);
  } else {
    const parsed = await res.json();
    await loadRichDocument(parsed, commonOpts);
  }
  return { notFound: false };
}

async function openNativePdfPicker() {
  try {
    const res = await fetch('/api/dialog/open-pdf', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: '选择要朗读的文档 (PDF / HTML / EPUB / Word / MD / TXT)' }),
    });
    if (!res.ok) {
      els.fileInput.click();
      return;
    }
    const meta = await res.json();
    if (meta.cancelled) return;
    await openLocalPdfByMeta({ ...meta, isCachedCopy: false });
  } catch {
    els.fileInput.click();
  }
}

async function openFromHistoryItem(item) {
  try {
    if (!item.fileExists) {
      showToast('原文件已移动，请选择新的文件位置以保留原进度...', 3000);
      const relRes = await fetch(`/api/history/${encodeURIComponent(item.docId)}/relocate`, {
        method: 'POST',
      });
      const relData = await relRes.json();
      if (relData.cancelled) return;
      if (!relRes.ok) {
        showToast(relData.error || '重新定位失败');
        return;
      }
      await loadHistoryBookshelf();
      await openLocalPdfByMeta(relData.item, relData.item);
      return;
    }

    const result = await openLocalPdfByMeta(item, item);
    if (result?.notFound) {
      await loadHistoryBookshelf();
      showToast('原文件已移动或删除，请再次点击卡片重新定位', 3500);
    }
  } catch (err) {
    showToast(err?.message || '打开历史文档失败', 3500);
  }
}

const SUPPORTED_DROP_RE = /\.(?:pdf|html|htm|epub|docx|md|markdown|txt)$/i;

async function loadDroppedPdfFile(file) {
  if (!file) return;
  if (!SUPPORTED_DROP_RE.test(file.name)) {
    showToast('暂不支持此格式，请拖入 PDF、HTML、EPUB、Word (.docx)、Markdown (.md) 或 TXT 文件', 3500);
    return;
  }

  const arrayBuffer = await file.arrayBuffer();
  const isPdf = file.name.toLowerCase().endsWith('.pdf');

  let meta = {
    docId: `local_${Date.now()}`,
    fileName: file.name,
    filePath: '',
    fileSize: file.size,
    isCachedCopy: true,
  };

  try {
    const upRes = await fetch('/api/history/upload-cache', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/octet-stream',
        'X-File-Name': encodeURIComponent(file.name),
      },
      body: arrayBuffer.slice(0),
    });
    if (upRes.ok) {
      meta = await upRes.json();
    }
  } catch {}

  if (!isPdf && meta.filePath) {
    await openLocalPdfByMeta(meta);
    return;
  }

  const hist = state.historyItems.find((item) => item.docId === meta.docId) || null;
  await loadPdfFromArrayBuffer(arrayBuffer, {
    ...meta,
    collectionId: hist?.collectionId || '',
    completed: Boolean(hist?.completed),
    resumePage: hist?.currentPage || 1,
    resumeSentence: typeof hist?.sentenceIndex === 'number' ? hist.sentenceIndex : -1,
  });
}

async function loadDemoContent() {
  stopPlayback(true);
  state.mode = 'demo';
  state.pdfDoc = null;
  state.docId = '';
  state.fileName = '示例演示文档.pdf';
  state.filePath = '';
  state.totalPages = state.demoPages.length;
  state.pageTextCache.clear();
  state.bookmarks = [];
  state.outlineItems = [];

  els.emptyState.classList.add('hidden');
  els.workspace.classList.remove('hidden');
  setReadingChromeVisible(true);

  els.fileBadge.textContent = '示例试听 (2页)';
  els.fileBadge.title = '示例文本试听';

  renderOutlineList();
  renderBookmarksList();
  await openPage(1, { resetSentence: true, autoPlay: false });
  scanDocumentDurationInBackground();
  showToast('已加载示例文本，按空格键或点击任意句子试听');
}

// ================= MP3 Export Modal & Flow =================
function openExportModal() {
  if (state.mode === 'empty') return;
  els.exportCurPageNum.textContent = String(state.currentPage);
  els.exportTotalPageNum.textContent = String(state.totalPages);
  els.exportStartPage.min = '1';
  els.exportStartPage.max = String(state.totalPages);
  els.exportStartPage.value = String(state.currentPage);
  els.exportEndPage.min = '1';
  els.exportEndPage.max = String(state.totalPages);
  els.exportEndPage.value = String(Math.min(state.totalPages, state.currentPage + 4));

  const voiceObj = state.edgeVoices.find((v) => v.shortName === state.selectedEdgeVoice);
  els.exportVoiceLabel.textContent = voiceObj ? voiceObj.label : state.selectedEdgeVoice;
  els.exportSpeedLabel.textContent =
    state.speed > 3.0 ? `${state.speed.toFixed(2)}x（MP3 最高 3.00x）` : `${state.speed.toFixed(2)}x`;

  els.exportProgressBox.classList.add('hidden');
  els.startExportBtn.disabled = false;
  els.exportModal.classList.remove('hidden');
}

async function closeExportModal() {
  if (state.exportJobId) {
    try {
      await fetch(`/api/export/cancel/${state.exportJobId}`, { method: 'POST' });
    } catch {}
    state.exportJobId = null;
  }
  if (state.exportPollTimer) {
    clearInterval(state.exportPollTimer);
    state.exportPollTimer = null;
  }
  els.exportModal.classList.add('hidden');
}

async function startMp3Export() {
  const scope = document.querySelector('input[name="exportScope"]:checked')?.value || 'current';
  let startP = state.currentPage;
  let endP = state.currentPage;

  if (scope === 'range') {
    startP = Math.max(1, Math.min(state.totalPages, Number(els.exportStartPage.value) || 1));
    endP = Math.max(startP, Math.min(state.totalPages, Number(els.exportEndPage.value) || startP));
  } else if (scope === 'all') {
    startP = 1;
    endP = state.totalPages;
  }

  els.startExportBtn.disabled = true;
  els.exportProgressBox.classList.remove('hidden');
  els.exportProgressText.textContent = `正在提取第 ${startP} – ${endP} 页文字...`;
  els.exportProgressPct.textContent = '0%';
  els.exportProgressFill.style.width = '0%';

  try {
    const segments = [];
    for (let p = startP; p <= endP; p++) {
      const data = await extractPageText(p);
      for (const item of data.flat) {
        const spoken = getSpokenText(item);
        if (spoken) segments.push(spoken);
      }
    }

    if (segments.length === 0) {
      showToast('所选页面没有可朗读的文字');
      els.startExportBtn.disabled = false;
      els.exportProgressBox.classList.add('hidden');
      return;
    }

    const baseName = stripDocExt(state.fileName) || 'doc-audio';
    const rangeTag = startP === endP ? `p${startP}` : `p${startP}-${endP}`;
    const filename = `${baseName}_${rangeTag}_${state.speed.toFixed(2)}x.mp3`;

    const res = await fetch('/api/export/start', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        segments,
        voice: state.selectedEdgeVoice,
        speed: state.speed,
        filename,
      }),
    });

    const startData = await res.json();
    if (!res.ok) throw new Error(startData.error || '无法启动导出任务');

    state.exportJobId = startData.jobId;
    els.exportProgressText.textContent = `正在合成音频（共 ${startData.total} 段）...`;

    state.exportPollTimer = setInterval(async () => {
      if (!state.exportJobId) return;
      try {
        const statusRes = await fetch(`/api/export/status/${state.exportJobId}`);
        const st = await statusRes.json();
        if (!statusRes.ok) throw new Error(st.error || '查询导出状态失败');

        els.exportProgressPct.textContent = `${st.percent}%`;
        els.exportProgressFill.style.width = `${st.percent}%`;
        els.exportProgressText.textContent = `正在合成音频 (${st.completed} / ${st.total} 段)...`;

        if (st.status === 'done') {
          clearInterval(state.exportPollTimer);
          state.exportPollTimer = null;
          const dlId = state.exportJobId;
          state.exportJobId = null;

          els.exportProgressText.textContent = '合成完成，正在下载 MP3...';
          const a = document.createElement('a');
          a.href = `/api/export/download/${dlId}`;
          a.download = filename;
          document.body.appendChild(a);
          a.click();
          a.remove();

          showToast('MP3 导出成功，已开始下载');
          setTimeout(() => els.exportModal.classList.add('hidden'), 600);
        } else if (st.status === 'error' || st.status === 'cancelled') {
          clearInterval(state.exportPollTimer);
          state.exportPollTimer = null;
          state.exportJobId = null;
          if (st.status === 'error') showToast(`导出失败：${st.error}`, 4500);
          els.startExportBtn.disabled = false;
          els.exportProgressBox.classList.add('hidden');
        }
      } catch (pollErr) {
        clearInterval(state.exportPollTimer);
        state.exportPollTimer = null;
        state.exportJobId = null;
        showToast(pollErr.message || '导出中断', 4000);
        els.startExportBtn.disabled = false;
      }
    }, 500);
  } catch (err) {
    showToast(err.message || 'MP3 导出失败', 4000);
    els.startExportBtn.disabled = false;
    els.exportProgressBox.classList.add('hidden');
  }
}

// ================= Event Bindings =================
function initPaneResizer() {
  let dragging = false;
  els.paneResizer.addEventListener('mousedown', () => {
    dragging = true;
    els.paneResizer.classList.add('resizing');
    document.body.style.userSelect = 'none';
  });

  window.addEventListener('mousemove', (e) => {
    if (!dragging) return;
    const drawerW = state.drawerOpen ? els.sideDrawer.offsetWidth : 0;
    const availW = els.workspace.clientWidth - drawerW;
    const relX = e.clientX - drawerW;
    const pct = Math.min(84, Math.max(20, (relX / availW) * 100));
    els.pdfPane.style.width = `${pct}%`;
  });

  window.addEventListener('mouseup', () => {
    if (!dragging) return;
    dragging = false;
    els.paneResizer.classList.remove('resizing');
    document.body.style.userSelect = '';
    if (state.fitWidth && state.mode === 'pdf') {
      renderPdfPage(state.currentPage);
    }
  });
}

function closeAllPopovers() {
  els.filterPopover.classList.add('hidden');
  els.filterMenuBtn.setAttribute('aria-expanded', 'false');
  els.sleepPopover.classList.add('hidden');
  els.loopPopover.classList.add('hidden');
}

function bindEvents() {
  // Back to bookshelf
  els.backHomeBtn.addEventListener('click', goBackHome);

  // Open history folder in Explorer
  els.openHistoryFolderBtn.addEventListener('click', async () => {
    try {
      await fetch('/api/history/open-folder', { method: 'POST' });
    } catch {
      showToast('无法打开本地文件夹');
    }
  });

  // File & folder open triggers
  els.openFileBtn.addEventListener('click', openNativePdfPicker);
  els.dropSelectBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    openNativePdfPicker();
  });
  els.importFolderBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    openImportFolderFlow();
  });
  els.dropzone.addEventListener('click', openNativePdfPicker);

  // Prev / Next book in collection
  els.prevBookBtn.addEventListener('click', () => switchAdjacentBook(-1, { autoPlay: false }));
  els.nextBookBtn.addEventListener('click', () => switchAdjacentBook(1, { autoPlay: false }));

  // Shelf search, unread filter, sort, collection actions
  els.shelfSearchInput.addEventListener('input', (e) => {
    state.shelfSearch = e.target.value;
    renderHistoryBookshelf();
  });
  els.unreadOnlyToggle.addEventListener('change', () => {
    state.unreadOnly = els.unreadOnlyToggle.checked;
    renderHistoryBookshelf();
  });
  els.shelfSortSelect.addEventListener('change', (e) => {
    state.shelfSort = e.target.value;
    savePrefs();
    renderHistoryBookshelf();
    updateBookSwitchButtons();
  });
  els.renameCollectionBtn.addEventListener('click', () => {
    openCollectionModal('rename', state.activeCollectionId);
  });
  els.deleteCollectionBtn.addEventListener('click', deleteActiveCollection);

  // Import folder modal events
  els.closeImportModalBtn.addEventListener('click', () => els.importFolderModal.classList.add('hidden'));
  els.cancelImportBtn.addEventListener('click', () => els.importFolderModal.classList.add('hidden'));
  els.confirmImportBtn.addEventListener('click', confirmFolderImport);
  document.querySelectorAll('input[name="importMode"]').forEach((r) => {
    r.addEventListener('change', updateImportModalVisibility);
  });
  els.importNewColName.addEventListener('focus', () => {
    const radio = document.querySelector('input[name="singleTargetType"][value="new"]');
    if (radio) radio.checked = true;
  });
  els.importExistingColSelect.addEventListener('focus', () => {
    const radio = document.querySelector('input[name="singleTargetType"][value="existing"]');
    if (radio) radio.checked = true;
  });

  // Collection create/rename modal events
  els.closeColModalBtn.addEventListener('click', () => els.collectionModal.classList.add('hidden'));
  els.cancelColModalBtn.addEventListener('click', () => els.collectionModal.classList.add('hidden'));
  els.confirmColModalBtn.addEventListener('click', submitCollectionModal);
  els.collectionNameInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      submitCollectionModal();
    }
  });
  els.collectionModal.addEventListener('click', (e) => {
    if (e.target === els.collectionModal) els.collectionModal.classList.add('hidden');
  });

  // Move collection modal events
  els.closeMoveColBtn.addEventListener('click', () => els.moveCollectionModal.classList.add('hidden'));
  els.moveCollectionModal.addEventListener('click', (e) => {
    if (e.target === els.moveCollectionModal) els.moveCollectionModal.classList.add('hidden');
  });
  els.dropzone.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      openNativePdfPicker();
    }
  });
  els.loadDemoBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    loadDemoContent();
  });
  els.fileInput.addEventListener('change', (e) => {
    const file = e.target.files?.[0];
    if (file) loadDroppedPdfFile(file);
    e.target.value = '';
  });

  // Batch management controls
  els.batchModeBtn.addEventListener('click', () => setBatchMode(!state.batchMode));
  els.batchExitBtn.addEventListener('click', () => setBatchMode(false));
  els.batchSelectAllBtn.addEventListener('click', toggleSelectAllVisible);
  els.batchMoveBtn.addEventListener('click', () => {
    const ids = Array.from(state.selectedDocIds);
    if (ids.length > 0) openMoveCollectionModal(ids);
  });
  els.batchDeleteBtn.addEventListener('click', batchDeleteSelectedBooks);

  // Global drag & drop external document (ignore internal bookshelf card drags!)
  const isExternalFileDrag = (e) => {
    if (state.draggingDocIds.length > 0) return false;
    const types = Array.from(e.dataTransfer?.types || []);
    return types.includes('Files') && !types.includes(BOOK_DRAG_MIME);
  };

  let dragDepth = 0;
  window.addEventListener('dragenter', (e) => {
    if (!isExternalFileDrag(e)) return;
    e.preventDefault();
    dragDepth += 1;
    els.dragOverlay.classList.remove('hidden');
  });
  window.addEventListener('dragover', (e) => {
    if (!isExternalFileDrag(e)) return;
    e.preventDefault();
  });
  window.addEventListener('dragleave', (e) => {
    if (!isExternalFileDrag(e)) return;
    dragDepth = Math.max(0, dragDepth - 1);
    if (dragDepth === 0) els.dragOverlay.classList.add('hidden');
  });
  window.addEventListener('drop', (e) => {
    if (!isExternalFileDrag(e)) return;
    e.preventDefault();
    dragDepth = 0;
    els.dragOverlay.classList.add('hidden');
    const file = e.dataTransfer?.files?.[0];
    if (file) loadDroppedPdfFile(file);
  });

  // Side drawer toggle & tabs
  els.toggleDrawerBtn.addEventListener('click', () => {
    setDrawerOpen(!state.drawerOpen);
  });
  els.closeDrawerBtn.addEventListener('click', () => setDrawerOpen(false));
  els.drawerTabs.forEach((btn) => {
    btn.addEventListener('click', () => switchDrawerTab(btn.dataset.tab));
  });

  // Search & Bookmarks export
  els.searchRunBtn.addEventListener('click', runFullTextSearch);
  els.searchInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      runFullTextSearch();
    }
  });
  els.exportBookmarksBtn.addEventListener('click', exportBookmarksToMarkdown);

  // Filter popover
  els.filterMenuBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    const isHidden = els.filterPopover.classList.contains('hidden');
    closeAllPopovers();
    if (isHidden) {
      els.filterPopover.classList.remove('hidden');
      els.filterMenuBtn.setAttribute('aria-expanded', 'true');
    }
  });
  els.filterPopover.addEventListener('click', (e) => e.stopPropagation());

  // Desktop floating subtitle toggle
  els.desktopSubtitleBtn.addEventListener('click', toggleDesktopSubtitle);

  // A-B / single loop popover
  els.loopBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    const isHidden = els.loopPopover.classList.contains('hidden');
    closeAllPopovers();
    if (isHidden) els.loopPopover.classList.remove('hidden');
  });
  els.loopPopover.addEventListener('click', (e) => {
    e.stopPropagation();
    const btn = e.target.closest('.popover-action');
    if (!btn) return;
    handleLoopAction(btn.dataset.loop);
    closeAllPopovers();
  });

  // Typography & Pronunciation Dictionary & Global Hotkey
  els.textFontDownBtn.addEventListener('click', () => {
    state.readerFontSize = Math.max(12, state.readerFontSize - 1);
    applyReaderTypography();
  });
  els.textFontUpBtn.addEventListener('click', () => {
    state.readerFontSize = Math.min(26, state.readerFontSize + 1);
    applyReaderTypography();
  });
  els.lineHeightGroup.addEventListener('click', (e) => {
    const btn = e.target.closest('.lh-opt');
    if (!btn) return;
    state.readerLineHeight = Number(btn.dataset.lh) || 1.72;
    applyReaderTypography();
  });
  els.globalHotkeyToggle.addEventListener('change', async () => {
    state.globalHotkeys = els.globalHotkeyToggle.checked;
    savePrefs();
    try {
      await fetch('/api/hotkeys/toggle', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled: state.globalHotkeys }),
      });
      showToast(state.globalHotkeys ? '已开启全局快捷键 (Alt+空格 / ← / →)' : '已关闭全局快捷键', 1800);
    } catch {}
  });
  els.openPronDictBtn.addEventListener('click', () => {
    closeAllPopovers();
    renderPronDictList();
    els.pronDictModal.classList.remove('hidden');
  });
  const closePronModal = () => els.pronDictModal.classList.add('hidden');
  els.closePronDictBtn.addEventListener('click', closePronModal);
  els.pronDoneBtn.addEventListener('click', closePronModal);
  els.pronDictModal.addEventListener('click', (e) => {
    if (e.target === els.pronDictModal) closePronModal();
  });
  const addPronRule = () => {
    const from = els.pronFromInput.value.trim();
    const to = els.pronToInput.value.trim();
    if (!from || !to) {
      showToast('请输入原文词和替读发音', 1600);
      return;
    }
    const existingIdx = state.pronunciationDict.findIndex((r) => r.from.toLowerCase() === from.toLowerCase());
    if (existingIdx >= 0) {
      state.pronunciationDict[existingIdx] = { from, to, enabled: true };
    } else {
      state.pronunciationDict.unshift({ from, to, enabled: true });
    }
    els.pronFromInput.value = '';
    els.pronToInput.value = '';
    syncPronDictToServer();
    renderPronDictList();
    showToast(`已添加替读：${from} → ${to}`, 1600);
  };
  els.pronAddBtn.addEventListener('click', addPronRule);
  els.pronToInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); addPronRule(); }
  });
  els.pronResetBtn.addEventListener('click', () => {
    state.pronunciationDict = DEFAULT_PRON_DICT.map((r) => ({ ...r }));
    syncPronDictToServer();
    renderPronDictList();
    showToast('已恢复常用技术词替读预设', 1600);
  });

  // LAN Sync Modal
  els.lanSyncBtn.addEventListener('click', () => openLanSyncModal());
  els.closeLanSyncBtn.addEventListener('click', closeLanSyncModal);
  els.lanSyncModal.addEventListener('click', (e) => {
    if (e.target === els.lanSyncModal) closeLanSyncModal();
  });
  els.lanIpSelect.addEventListener('change', (e) => openLanSyncModal(e.target.value));
  els.copyLanCodeBtn.addEventListener('click', async () => {
    const code = els.lanShortCode.textContent;
    if (!code || code === '--') return;
    try {
      await navigator.clipboard.writeText(code);
      showToast('已复制局域网同步短码', 1600);
    } catch {
      showToast('请手动选中短码复制');
    }
  });

  // Sleep timer popover
  els.sleepTimerBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    const isHidden = els.sleepPopover.classList.contains('hidden');
    closeAllPopovers();
    if (isHidden) els.sleepPopover.classList.remove('hidden');
  });
  els.sleepPopover.addEventListener('click', (e) => {
    e.stopPropagation();
    const btn = e.target.closest('.popover-action');
    if (!btn) return;
    setSleepTimer(btn.dataset.sleep);
    closeAllPopovers();
  });

  document.addEventListener('click', closeAllPopovers);

  // Filter toggles
  const onFilterChange = () => {
    state.skipUrls = els.skipUrlsToggle.checked;
    state.skipHeaderFooter = els.skipHeaderFooterToggle.checked;
    state.skipMeta = els.skipMetaToggle.checked;
    state.skipCode = els.skipCodeToggle.checked;
    updateFilterLabel();
    savePrefs();
    if (state.mode !== 'empty') {
      renderSentencesList(getCurrentPageData());
      updateDurationUI();
    }
  };
  els.skipUrlsToggle.addEventListener('change', onFilterChange);
  els.skipHeaderFooterToggle.addEventListener('change', onFilterChange);
  els.skipMetaToggle.addEventListener('change', onFilterChange);
  els.skipCodeToggle.addEventListener('change', onFilterChange);

  els.smartJoinToggle.addEventListener('change', () => {
    state.smartJoin = els.smartJoinToggle.checked;
    savePrefs();
    stopPlayback(true);
    if (state.mode !== 'empty') {
      openPage(state.currentPage, { resetSentence: true, autoPlay: false });
    }
  });

  els.autoScrollToggle.addEventListener('change', () => {
    state.autoScroll = els.autoScrollToggle.checked;
  });
  els.autoNextPageToggle.addEventListener('change', () => {
    state.autoNextPage = els.autoNextPageToggle.checked;
  });
  els.autoNextBookToggle.addEventListener('change', () => {
    state.autoNextBook = els.autoNextBookToggle.checked;
    savePrefs();
  });

  els.copyTextBtn.addEventListener('click', async () => {
    const data = getCurrentPageData();
    if (data.flat.length === 0) return;
    const fullText = data.paragraphs.map((p) => p.map((s) => s.text).join('')).join('\n\n');
    try {
      await navigator.clipboard.writeText(fullText);
      showToast('已复制当前页文本');
    } catch {
      showToast('复制失败');
    }
  });

  // Theme & Shortcuts (3-way cycle: light -> sepia -> dark)
  els.themeBtn.addEventListener('click', () => {
    const cur = document.documentElement.dataset.theme || 'light';
    const next = cur === 'light' ? 'sepia' : cur === 'sepia' ? 'dark' : 'light';
    applyTheme(next);
    showToast(`已切换：${next === 'light' ? '浅色' : next === 'sepia' ? '护眼暖黄' : '深色'}主题`, 1300);
  });
  els.shortcutsBtn.addEventListener('click', () => els.shortcutsModal.classList.remove('hidden'));
  els.closeShortcutsBtn.addEventListener('click', () => els.shortcutsModal.classList.add('hidden'));
  els.shortcutsModal.addEventListener('click', (e) => {
    if (e.target === els.shortcutsModal) els.shortcutsModal.classList.add('hidden');
  });
  document.querySelectorAll('.guide-tab').forEach((tabBtn) => {
    tabBtn.addEventListener('click', () => {
      const target = tabBtn.dataset.guideTab;
      document.querySelectorAll('.guide-tab').forEach((b) => {
        b.classList.toggle('active', b === tabBtn);
      });
      document.querySelectorAll('.guide-panel').forEach((p) => {
        p.classList.toggle('hidden', p.dataset.guidePanel !== target);
      });
    });
  });

  // PDF Navigation & Zoom
  els.prevPageBtn.addEventListener('click', () => {
    if (state.currentPage > 1) {
      stopPlayback(true);
      openPage(state.currentPage - 1);
    }
  });
  els.nextPageBtn.addEventListener('click', () => {
    if (state.currentPage < state.totalPages) {
      stopPlayback(true);
      openPage(state.currentPage + 1);
    }
  });
  els.pageInput.addEventListener('change', () => {
    const num = Number(els.pageInput.value);
    if (Number.isFinite(num) && num >= 1 && num <= state.totalPages) {
      stopPlayback(true);
      openPage(num);
    } else {
      els.pageInput.value = state.currentPage;
    }
  });

  els.zoomInBtn.addEventListener('click', () => {
    state.fitWidth = false;
    state.zoom = Math.min(2.5, Math.round((state.zoom + 0.15) * 100) / 100);
    renderPdfPage(state.currentPage);
  });
  els.zoomOutBtn.addEventListener('click', () => {
    state.fitWidth = false;
    state.zoom = Math.max(0.4, Math.round((state.zoom - 0.15) * 100) / 100);
    renderPdfPage(state.currentPage);
  });
  els.zoomFitBtn.addEventListener('click', () => {
    state.fitWidth = true;
    state.zoom = 1.0;
    renderPdfPage(state.currentPage);
  });
  els.fullPreviewBtn?.addEventListener('click', () => {
    setFullPreviewMode(!state.fullPreviewMode);
  });

  // Playback buttons
  els.playPauseBtn.addEventListener('click', togglePlayPause);
  els.stopBtn.addEventListener('click', () => {
    stopPlayback(false);
    saveProgressNow();
  });
  els.prevSentBtn.addEventListener('click', () => {
    const pageData = getCurrentPageData();
    let target = state.activeSentenceIndex - 1;
    while (target >= 0 && !getSpokenText(pageData.flat[target])) {
      target -= 1;
    }
    if (target >= 0) {
      playFromSentence(target);
    } else if (state.currentPage > 1) {
      openPage(state.currentPage - 1, { resetSentence: true, autoPlay: true });
    }
  });
  els.nextSentBtn.addEventListener('click', () => {
    const pageData = getCurrentPageData();
    let target = state.activeSentenceIndex + 1;
    while (target < pageData.flat.length && !getSpokenText(pageData.flat[target])) {
      target += 1;
    }
    if (target < pageData.flat.length) {
      playFromSentence(target);
    } else if (state.currentPage < state.totalPages) {
      openPage(state.currentPage + 1, { resetSentence: true, autoPlay: true });
    }
  });

  // Speed slider & presets
  els.speedSlider.addEventListener('input', (e) => {
    setSpeed(Number(e.target.value), { immediateApply: true });
  });
  els.speedPresets.addEventListener('click', (e) => {
    const btn = e.target.closest('.speed-preset');
    if (!btn) return;
    setSpeed(Number(btn.dataset.speed), { immediateApply: true });
  });

  // Volume
  els.volumeSlider.addEventListener('input', (e) => setVolume(Number(e.target.value)));

  // Engine & Voice selection
  els.engineEdgeBtn.addEventListener('click', () => setEngine('edge'));
  els.engineBrowserBtn.addEventListener('click', () => setEngine('browser'));
  els.voiceSelect.addEventListener('change', (e) => {
    const val = e.target.value;
    if (state.engine === 'edge') {
      state.selectedEdgeVoice = val;
    } else if (state.offlineNativeAvailable) {
      state.selectedOfflineVoice = val;
    } else {
      state.selectedBrowserVoiceURI = val;
    }
    savePrefs();
    if (state.isPlaying && !state.isPaused && state.activeSentenceIndex >= 0) {
      playFromSentence(state.activeSentenceIndex);
    }
  });

  // Export modal
  els.exportBtn.addEventListener('click', openExportModal);
  els.closeExportModalBtn.addEventListener('click', closeExportModal);
  els.cancelExportBtn.addEventListener('click', closeExportModal);
  els.startExportBtn.addEventListener('click', startMp3Export);

  // Keyboard shortcuts
  window.addEventListener('keydown', (e) => {
    // Ctrl+F opens full-text search in reading mode
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'f' && state.mode !== 'empty') {
      e.preventDefault();
      setDrawerOpen(true, 'search');
      return;
    }

    const tag = document.activeElement?.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
    if (!els.exportModal.classList.contains('hidden')) return;

    if (e.code === 'Space' && state.mode !== 'empty') {
      e.preventDefault();
      togglePlayPause();
    } else if (e.key === 'ArrowLeft' && state.mode !== 'empty') {
      e.preventDefault();
      els.prevSentBtn.click();
    } else if (e.key === 'ArrowRight' && state.mode !== 'empty') {
      e.preventDefault();
      els.nextSentBtn.click();
    } else if (e.key === '[') {
      e.preventDefault();
      const step = state.speed > 2.0 ? 0.25 : 0.1;
      setSpeed(state.speed - step, { immediateApply: true });
      showToast(`语速：${state.speed.toFixed(2)}x`, 1200);
    } else if (e.key === ']') {
      e.preventDefault();
      const step = state.speed >= 2.0 ? 0.25 : 0.1;
      setSpeed(state.speed + step, { immediateApply: true });
      showToast(`语速：${state.speed.toFixed(2)}x`, 1200);
    } else if (e.key === '\\') {
      e.preventDefault();
      setSpeed(1.0, { immediateApply: true });
      showToast('已恢复 1.00x 原速', 1200);
    } else if (e.key.toLowerCase() === 'b' && state.mode === 'pdf') {
      const pageData = getCurrentPageData();
      const idx = state.activeSentenceIndex >= 0 ? state.activeSentenceIndex : 0;
      const item = pageData.flat[idx];
      if (item) {
        e.preventDefault();
        toggleBookmarkForSentence(state.currentPage, idx, item.text);
      }
    } else if (e.key === 'PageUp' && state.mode !== 'empty') {
      e.preventDefault();
      els.prevPageBtn.click();
    } else if (e.key === 'PageDown' && state.mode !== 'empty') {
      e.preventDefault();
      els.nextPageBtn.click();
    }
  });

  // Re-fit PDF width on resize
  let resizeTimer = null;
  window.addEventListener('resize', () => {
    if (!state.fitWidth || state.mode !== 'pdf') return;
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => renderPdfPage(state.currentPage), 180);
  });

  // Connect lifecycle SSE so desktop EXE exits cleanly & receives global hotkey / LAN sync events
  let lifecycleSource = null;
  try {
    lifecycleSource = new EventSource('/api/lifecycle');
    lifecycleSource.addEventListener('hotkey', (ev) => {
      try {
        const msg = JSON.parse(ev.data || '{}');
        if (state.mode === 'empty') return;
        if (msg.action === 'toggle') togglePlayPause();
        else if (msg.action === 'prev') els.prevSentBtn.click();
        else if (msg.action === 'next') els.nextSentBtn.click();
      } catch {}
    });
    lifecycleSource.addEventListener('sync-updated', () => {
      loadHistoryBookshelf();
      loadPronDictFromServer();
      showToast('已收到手机端同步过来的阅读进度！', 2600);
    });
  } catch {}

  window.addEventListener('beforeunload', () => {
    saveProgressNow({ useBeacon: true });
    if ('speechSynthesis' in window) {
      window.speechSynthesis.cancel();
    }
    if (lifecycleSource) {
      try {
        lifecycleSource.close();
      } catch {}
    }
  });
}

// ================= Init =================
async function init() {
  loadPrefs();
  els.skipUrlsToggle.checked = state.skipUrls;
  els.skipHeaderFooterToggle.checked = state.skipHeaderFooter;
  els.skipMetaToggle.checked = state.skipMeta;
  els.skipCodeToggle.checked = state.skipCode;
  els.smartJoinToggle.checked = state.smartJoin;
  els.globalHotkeyToggle.checked = state.globalHotkeys;
  els.autoNextBookToggle.checked = state.autoNextBook;
  els.shelfSortSelect.value = state.shelfSort;
  updateFilterLabel();
  applyReaderTypography(false);
  updatePronDictBadge();
  updateLoopUI();
  updateSpeedUI();
  setVolume(state.volume);
  updateSleepTimerUI();

  els.engineEdgeBtn.classList.toggle('active', state.engine === 'edge');
  els.engineBrowserBtn.classList.toggle('active', state.engine === 'browser');

  bindEvents();
  initPaneResizer();

  if (state.globalHotkeys) {
    fetch('/api/hotkeys/toggle', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled: true }),
    }).catch(() => {});
  }

  if ('speechSynthesis' in window) {
    loadBrowserVoices();
    window.speechSynthesis.onvoiceschanged = loadBrowserVoices;
  }

  await Promise.all([loadEdgeVoices(), loadOfflineNativeVoices(), loadHistoryBookshelf(), loadPronDictFromServer()]);
  updatePlaybackControlsUI();
}

init();
