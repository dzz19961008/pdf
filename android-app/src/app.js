/**
 * ============================================================================
 * android-app/src/app.js — 手机(6寸)/平板(11寸) 自适应极简文档语音朗读控制器
 * ============================================================================
 * 1. 纯端上解析 PDF / Word(.docx) / Markdown(.md) / TXT（UTF-8/GB18030 自动识别）
 * 2. 原版页面与文字重排版无缝切换（支持 A-/A+ 调节字号，切换视图绝不中断播放、进度绝不倒退）
 * 3. 对接 Android 原生前台媒体服务 BackgroundReader：息屏/切后台继续朗读 + 锁屏通知栏切句/暂停
 * 4. 完整支持书架合集、文件夹批量导入、名称/时间排序、批量清除/移动、降噪过滤、目录/搜索/书签与定时停止
 */
import { Capacitor, registerPlugin } from '@capacitor/core';
import {
  getDocTypeByName,
  stripDocExt,
  parseDocxBytes,
  parseEpubBytes,
  parseHtmlBytes,
  parseMarkdownBytes,
  parseTxtBytes,
} from './doc-parser.js';
import {
  computeDocId,
  loadPrefs,
  savePrefs,
  loadCollections,
  saveCollections,
  ensureCollectionByName,
  loadHistory,
  saveHistory,
  upsertHistoryItem,
  loadBookmarksMap,
  saveBookmarksMap,
  getDocBookmarks,
  toggleDocBookmark,
  deleteDocBookmark,
} from './storage.js';

const BackgroundReader = registerPlugin('BackgroundReader');
const isNativeAndroid = Capacitor.isNativePlatform();

let pdfjsLib = null;
async function ensurePdfJs() {
  if (pdfjsLib) return pdfjsLib;
  pdfjsLib = await import('/pdfjs/build/pdf.min.mjs');
  pdfjsLib.GlobalWorkerOptions.workerSrc = '/pdfjs/build/pdf.worker.min.mjs';
  return pdfjsLib;
}

// 精选全中文标注的微软 Edge 在线神经语音
const CURATED_EDGE_VOICES = [
  { shortName: 'zh-CN-XiaoxiaoNeural', label: '晓晓 · 温暖自然 (女声 / 普通话)' },
  { shortName: 'zh-CN-YunxiNeural', label: '云希 · 阳光清朗 (男声 / 普通话)' },
  { shortName: 'zh-CN-YunjianNeural', label: '云健 · 沉稳大气 (男声 / 普通话)' },
  { shortName: 'zh-CN-XiaoyiNeural', label: '晓伊 · 活泼亲切 (女声 / 普通话)' },
  { shortName: 'zh-CN-YunyangNeural', label: '云扬 · 新闻播报 (男声 / 普通话)' },
  { shortName: 'zh-CN-YunxiaNeural', label: '云夏 · 少年清脆 (男声 / 普通话)' },
  { shortName: 'zh-CN-liaoning-XiaobeiNeural', label: '晓北 · 东北方言 (女声)' },
  { shortName: 'zh-CN-shaanxi-XiaoniNeural', label: '晓妮 · 陕西方言 (女声)' },
  { shortName: 'zh-TW-HsiaoChenNeural', label: '晓臻 · 台湾国语 (女声)' },
  { shortName: 'zh-TW-YunJheNeural', label: '云哲 · 台湾国语 (男声)' },
  { shortName: 'zh-HK-HiuGaaiNeural', label: '晓佳 · 粤语 (女声)' },
  { shortName: 'zh-HK-WanLungNeural', label: '云龙 · 粤语 (男声)' },
  { shortName: 'en-US-AriaNeural', label: 'Aria · 美式英语 (女声)' },
  { shortName: 'en-US-AndrewNeural', label: 'Andrew · 美式英语 (男声)' },
  { shortName: 'en-GB-SoniaNeural', label: 'Sonia · 英式英语 (女声)' },
  { shortName: 'ja-JP-NanamiNeural', label: 'Nanami · 日语 (女声)' },
];

// ================= State =================
const state = {
  mode: 'empty', // 'empty' | 'doc' | 'demo'
  docType: '', // 'pdf' | 'html' | 'epub' | 'docx' | 'md' | 'txt'
  livePreviewUrl: '',
  liveBlobUrl: '',
  pdfDoc: null,
  richPages: [],
  docId: '',
  fileName: '',
  uri: '',
  fileSize: 0,
  fileMtimeMs: 0,
  collectionId: '',
  completed: false,
  totalPages: 0,
  currentPage: 1,
  zoom: 1.0,
  fitWidth: true,
  reflowFontSize: 16,
  // 'split' (tablet default) | 'reflow' (phone default) | 'original'
  viewMode: window.innerWidth >= 860 ? 'split' : 'reflow',

  // Denoising & playback prefs
  smartJoin: true,
  skipUrls: true,
  skipHeaderFooter: true,
  skipMeta: true,
  skipCode: true,
  autoScroll: true,
  autoNextPage: true,
  autoNextBook: true,
  floatingSubtitle: false,
  pronunciationDict: [
    { from: 'k8s', to: 'Kubernetes', enabled: true },
    { from: 'RAG', to: 'R A G', enabled: true },
    { from: 'SQL', to: 'S Q L', enabled: true },
    { from: 'Nginx', to: 'engine x', enabled: true },
  ],
  loopMode: 'off', // 'off' | 'single' | 'ab'
  loopA: -1,
  loopB: -1,
  loopTargetCount: 0,
  lastLanCode: '',
  lanSession: null, // { host, token, manifest }
  mp3Exporting: false,

  // Text & stats caches
  pageTextCache: new Map(),
  docStats: { scanToken: 0, scanning: false, scannedPages: 0, pages: new Map() },

  // Bookshelf state
  historyItems: [],
  collections: [],
  activeCollectionId: '__all__',
  shelfSort: 'recent',
  shelfSearch: '',
  unreadOnly: false,
  batchMode: false,
  selectedDocIds: new Set(),
  pendingFolderScan: null,
  collectionModalCtx: { mode: 'create', colId: '' },

  // Outline, Search, Bookmarks
  outlineItems: [],
  bookmarks: [],
  drawerOpen: false,
  drawerTab: 'outline',
  searchToken: 0,

  // Voice & Playback
  engine: 'edge', // 'edge' | 'offline'
  speed: 1.0,
  edgeVoices: CURATED_EDGE_VOICES,
  offlineVoices: [{ shortName: '', label: '系统默认离线语音' }],
  selectedEdgeVoice: 'zh-CN-XiaoxiaoNeural',
  selectedOfflineVoice: '',

  isPlaying: false,
  isPaused: false,
  isLoadingAudio: false,
  activeSentenceIndex: -1,
  // Current mapping between native service queue index and page flat sentence id
  queueToSentenceId: [],

  // Sleep timer
  sleepMode: 'off',
  sleepEndAt: 0,
  sleepInterval: null,

  demoPages: [
    [
      '欢迎使用手机与平板文档语音朗读工具！现在你正在收听示例文本，可以直接体验文字重排版放大缩小、双语音引擎与 0.5x–5.0x 语速调节。',
      'source: https://example.com/demo/very-long-id-6963289eb0fc2e001bb052eb',
      'fetched: 2026-09-10',
      '本应用使用 Android 原生前台媒体服务驱动朗读，切到后台或息屏后依然会持续稳定朗读，并在锁屏与通知栏提供播放、暂停与切句控制。',
      '点击顶部按钮即可在「原版文档」和「文字重排版」之间自由切换，无论如何切换视图，你的阅读页码与句子进度都会实时同步，绝不退后。',
    ],
    [
      '这是第二页示例内容，支持读取手机和平板中的 PDF、Word (.docx)、Markdown (.md) 与纯文本 (.txt) 文档。',
      'const demo = items.filter(x => x.active).map(x => x.title);',
      '点击左上角「书架」可以导入单个文档或整个文件夹，按文件夹自动建立书架合集，并支持按名称或时间排序、批量清除与连播下一本。',
    ],
  ],
};

// ================= DOM References =================
const els = {
  backHomeBtn: document.getElementById('backHomeBtn'),
  brandBlock: document.getElementById('brandBlock'),
  bookSwitchGroup: document.getElementById('bookSwitchGroup'),
  prevBookBtn: document.getElementById('prevBookBtn'),
  nextBookBtn: document.getElementById('nextBookBtn'),
  fileBadge: document.getElementById('fileBadge'),
  durationBadge: document.getElementById('durationBadge'),
  viewModeToggleBtn: document.getElementById('viewModeToggleBtn'),
  toggleDrawerBtn: document.getElementById('toggleDrawerBtn'),
  drawerBookmarkCount: document.getElementById('drawerBookmarkCount'),
  themeBtn: document.getElementById('themeBtn'),
  themeIconSun: document.getElementById('themeIconSun'),
  themeIconMoon: document.getElementById('themeIconMoon'),

  emptyState: document.getElementById('emptyState'),
  openFileBtn: document.getElementById('openFileBtn'),
  importFolderBtn: document.getElementById('importFolderBtn'),
  loadDemoBtn: document.getElementById('loadDemoBtn'),
  webFileInput: document.getElementById('webFileInput'),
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
  backupModalBtn: document.getElementById('backupModalBtn'),
  backupModal: document.getElementById('backupModal'),
  closeBackupModalBtn: document.getElementById('closeBackupModalBtn'),
  exportBackupBtn: document.getElementById('exportBackupBtn'),
  importBackupBtn: document.getElementById('importBackupBtn'),
  historyGrid: document.getElementById('historyGrid'),
  historyEmptyHint: document.getElementById('historyEmptyHint'),

  workspace: document.getElementById('workspace'),
  drawerBackdrop: document.getElementById('drawerBackdrop'),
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
  copyBookmarksBtn: document.getElementById('copyBookmarksBtn'),
  bookmarksList: document.getElementById('bookmarksList'),

  pdfPane: document.getElementById('pdfPane'),
  prevPageBtn: document.getElementById('prevPageBtn'),
  nextPageBtn: document.getElementById('nextPageBtn'),
  prevPageMobileBtn: document.getElementById('prevPageMobileBtn'),
  nextPageMobileBtn: document.getElementById('nextPageMobileBtn'),
  pageInput: document.getElementById('pageInput'),
  pageCount: document.getElementById('pageCount'),
  zoomOutBtn: document.getElementById('zoomOutBtn'),
  zoomInBtn: document.getElementById('zoomInBtn'),
  zoomFitBtn: document.getElementById('zoomFitBtn'),
  zoomLabel: document.getElementById('zoomLabel'),
  pdfCanvasWrap: document.getElementById('pdfCanvasWrap'),
  pdfCanvas: document.getElementById('pdfCanvas'),
  htmlLiveFrame: document.getElementById('htmlLiveFrame'),
  docHtmlView: document.getElementById('docHtmlView'),
  demoPreviewNotice: document.getElementById('demoPreviewNotice'),

  textPaneTitle: document.getElementById('textPaneTitle'),
  pageDurationBadge: document.getElementById('pageDurationBadge'),
  fontDecBtn: document.getElementById('fontDecBtn'),
  fontSizeLabel: document.getElementById('fontSizeLabel'),
  fontIncBtn: document.getElementById('fontIncBtn'),
  fontDecSheetBtn: document.getElementById('fontDecSheetBtn'),
  fontSizeSheetLabel: document.getElementById('fontSizeSheetLabel'),
  fontIncSheetBtn: document.getElementById('fontIncSheetBtn'),
  filterModalBtn: document.getElementById('filterModalBtn'),
  autoScrollToggle: document.getElementById('autoScrollToggle'),
  autoScrollSheetToggle: document.getElementById('autoScrollSheetToggle'),
  sentenceList: document.getElementById('sentenceList'),

  progressStatus: document.getElementById('progressStatus'),
  progressCounter: document.getElementById('progressCounter'),
  progressBar: document.getElementById('progressBar'),
  prevSentBtn: document.getElementById('prevSentBtn'),
  playPauseBtn: document.getElementById('playPauseBtn'),
  playIcon: document.getElementById('playIcon'),
  pauseIcon: document.getElementById('pauseIcon'),
  loadingSpinner: document.getElementById('loadingSpinner'),
  nextSentBtn: document.getElementById('nextSentBtn'),
  openAudioSettingsBtn: document.getElementById('openAudioSettingsBtn'),
  quickSpeedText: document.getElementById('quickSpeedText'),
  quickVoiceText: document.getElementById('quickVoiceText'),
  floatingSubtitleBtn: document.getElementById('floatingSubtitleBtn'),
  sleepTimerBtn: document.getElementById('sleepTimerBtn'),
  sleepTimerLabel: document.getElementById('sleepTimerLabel'),

  audioSettingsModal: document.getElementById('audioSettingsModal'),
  closeAudioSettingsBtn: document.getElementById('closeAudioSettingsBtn'),
  speedSlider: document.getElementById('speedSlider'),
  speedValueBadge: document.getElementById('speedValueBadge'),
  speedPresets: document.getElementById('speedPresets'),
  engineEdgeBtn: document.getElementById('engineEdgeBtn'),
  engineOfflineBtn: document.getElementById('engineOfflineBtn'),
  voiceSelect: document.getElementById('voiceSelect'),
  autoNextPageToggle: document.getElementById('autoNextPageToggle'),
  autoNextBookToggle: document.getElementById('autoNextBookToggle'),

  filterModal: document.getElementById('filterModal'),
  closeFilterModalBtn: document.getElementById('closeFilterModalBtn'),
  skipUrlsToggle: document.getElementById('skipUrlsToggle'),
  skipHeaderFooterToggle: document.getElementById('skipHeaderFooterToggle'),
  skipMetaToggle: document.getElementById('skipMetaToggle'),
  skipCodeToggle: document.getElementById('skipCodeToggle'),
  smartJoinToggle: document.getElementById('smartJoinToggle'),
  openLoopModalBtn: document.getElementById('openLoopModalBtn'),
  loopSheetVal: document.getElementById('loopSheetVal'),
  openPronDictBtn: document.getElementById('openPronDictBtn'),
  pronDictSheetCount: document.getElementById('pronDictSheetCount'),
  openExportMp3Btn: document.getElementById('openExportMp3Btn'),

  pronDictModal: document.getElementById('pronDictModal'),
  closePronDictBtn: document.getElementById('closePronDictBtn'),
  pronFromInput: document.getElementById('pronFromInput'),
  pronToInput: document.getElementById('pronToInput'),
  pronAddBtn: document.getElementById('pronAddBtn'),
  pronDictList: document.getElementById('pronDictList'),
  pronResetBtn: document.getElementById('pronResetBtn'),
  pronDoneBtn: document.getElementById('pronDoneBtn'),

  loopModal: document.getElementById('loopModal'),
  closeLoopModalBtn: document.getElementById('closeLoopModalBtn'),
  loopOptions: document.getElementById('loopOptions'),

  exportMp3Modal: document.getElementById('exportMp3Modal'),
  closeExportMp3Btn: document.getElementById('closeExportMp3Btn'),
  mp3CurPage: document.getElementById('mp3CurPage'),
  mp3StartPage: document.getElementById('mp3StartPage'),
  mp3EndPage: document.getElementById('mp3EndPage'),
  mp3TotalPages: document.getElementById('mp3TotalPages'),
  mp3ProgressBox: document.getElementById('mp3ProgressBox'),
  mp3ProgressText: document.getElementById('mp3ProgressText'),
  mp3ProgressPct: document.getElementById('mp3ProgressPct'),
  mp3ProgressFill: document.getElementById('mp3ProgressFill'),
  cancelExportMp3Btn: document.getElementById('cancelExportMp3Btn'),
  startExportMp3Btn: document.getElementById('startExportMp3Btn'),

  lanSyncBtn: document.getElementById('lanSyncBtn'),
  lanSyncModal: document.getElementById('lanSyncModal'),
  closeLanSyncBtn: document.getElementById('closeLanSyncBtn'),
  lanCodeInput: document.getElementById('lanCodeInput'),
  lanConnectBtn: document.getElementById('lanConnectBtn'),
  lanSyncStatus: document.getElementById('lanSyncStatus'),
  lanBookList: document.getElementById('lanBookList'),
  lanPushOnlyBtn: document.getElementById('lanPushOnlyBtn'),
  lanPullSelectedBtn: document.getElementById('lanPullSelectedBtn'),

  sleepModal: document.getElementById('sleepModal'),
  closeSleepModalBtn: document.getElementById('closeSleepModalBtn'),
  sleepOptions: document.getElementById('sleepOptions'),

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

  toast: document.getElementById('toast'),
};

// ================= Utilities =================
let toastTimer = null;
function showToast(msg, duration = 2600) {
  els.toast.textContent = msg;
  els.toast.classList.remove('hidden');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => els.toast.classList.add('hidden'), duration);
}

function base64ToArrayBuffer(b64) {
  const bin = atob(b64);
  const len = bin.length;
  const bytes = new Uint8Array(len);
  for (let i = 0; i < len; i++) bytes[i] = bin.charCodeAt(i);
  return bytes.buffer;
}

function formatRelativeTime(ts) {
  if (!ts) return '';
  const diff = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diff < 60) return '刚刚';
  if (diff < 3600) return `${Math.floor(diff / 60)} 分钟前`;
  if (diff < 86400) return `${Math.floor(diff / 3600)} 小时前`;
  const d = new Date(ts);
  return `${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function persistPrefs() {
  savePrefs({
    speed: state.speed,
    engine: state.engine,
    selectedEdgeVoice: state.selectedEdgeVoice,
    selectedOfflineVoice: state.selectedOfflineVoice,
    theme: document.documentElement.dataset.theme || 'light',
    reflowFontSize: state.reflowFontSize,
    skipUrls: state.skipUrls,
    skipHeaderFooter: state.skipHeaderFooter,
    skipMeta: state.skipMeta,
    skipCode: state.skipCode,
    smartJoin: state.smartJoin,
    autoNextPage: state.autoNextPage,
    autoNextBook: state.autoNextBook,
    shelfSort: state.shelfSort,
    pronunciationDict: state.pronunciationDict,
    lastLanCode: state.lastLanCode,
  });
}

function applyTheme(theme, persist = true) {
  const valid = theme === 'dark' || theme === 'sepia' ? theme : 'light';
  document.documentElement.dataset.theme = valid;
  const isDark = valid === 'dark';
  els.themeIconSun.classList.toggle('hidden', isDark);
  els.themeIconMoon.classList.toggle('hidden', !isDark);
  if (persist) persistPrefs();
}

function applyReflowFontSize(size, persist = true) {
  const clamped = Math.min(28, Math.max(13, Math.round(Number(size) || 16)));
  state.reflowFontSize = clamped;
  document.documentElement.style.setProperty('--reflow-font-size', `${clamped}px`);
  if (els.fontSizeLabel) els.fontSizeLabel.textContent = String(clamped);
  if (els.fontSizeSheetLabel) els.fontSizeSheetLabel.textContent = `${clamped}px`;
  if (persist) persistPrefs();
}

/**
 * 切换阅读视图模式（原版页面 / 文字重排版 / 平板双栏）
 * 严格保持当前页码与朗读句子进度完全同步，绝不退后，绝不中断正在朗读的语音！
 */
function applyViewMode(mode) {
  state.viewMode = mode;
  els.workspace.dataset.viewMode = mode;

  const isTablet = window.innerWidth >= 860;
  if (isTablet) {
    els.viewModeToggleBtn.textContent =
      mode === 'split' ? '纯重排' : mode === 'reflow' ? '纯原版' : '双栏';
  } else {
    els.viewModeToggleBtn.textContent = mode === 'original' ? '重排' : '原版';
  }

  // When switching into original or split view, ensure the latest currentPage is rendered immediately!
  if (state.mode !== 'empty' && (mode === 'original' || mode === 'split')) {
    renderDocumentPage(state.currentPage);
  }
  if (state.mode !== 'empty' && (mode === 'reflow' || mode === 'split')) {
    highlightActiveSentence(true);
  }
}

function cycleViewMode() {
  const isTablet = window.innerWidth >= 860;
  if (isTablet) {
    const next = state.viewMode === 'split' ? 'reflow' : state.viewMode === 'reflow' ? 'original' : 'split';
    applyViewMode(next);
  } else {
    const next = state.viewMode === 'original' ? 'reflow' : 'original';
    applyViewMode(next);
  }
}

// ================= Denoising & Sentence Extraction =================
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
  /^(?:import\s+|from\s+\S+\s+import\s+|export\s+(?:default\s+)?|const\s+|let\s+|var\s+|function\s+|async\s+function|def\s+|class\s+\w+|return\s+|if\s*\(|else\s*\{|for\s*\(|while\s*\(|switch\s*\(|try\s*\{|catch\s*\(|#include\b|public\s+|private\s+|protected\s+|SELECT\s+.+\s+FROM\b|CREATE\s+TABLE\b|curl\s+-|npm\s+|pip\s+|git\s+|docker\s+|\/\/|\/\*|\*\/|```)/i;
const CODE_OPERATOR_RE = /=>|===|!==|::|\+\+|--|&&|\|\||->|\b0x[0-9a-f]{4,}\b/i;

function isCodeLikeText(text) {
  const s = text.trim();
  if (s.length < 6) return false;
  const nonWs = s.replace(/\s+/g, '');
  if (!nonWs) return false;
  const cjkCount = (nonWs.match(/[\u4e00-\u9fff]/g) || []).length;
  const cjkRatio = cjkCount / nonWs.length;
  if (cjkRatio >= 0.25) return false;
  if (CODE_START_RE.test(s) && cjkRatio < 0.15) return true;
  if (CODE_OPERATOR_RE.test(s) && cjkRatio < 0.18) return true;
  if (/[0-9a-f]{20,}/i.test(s) && cjkCount === 0 && s.split(/\s+/).length <= 3) return true;
  const symCount = (nonWs.match(/[{}[\]();=<>\\|$@#^*_+~`]/g) || []).length;
  if (nonWs.length >= 10 && symCount / nonWs.length >= 0.28 && cjkRatio < 0.1) return true;
  if (/^"[^"]+"\s*:\s*/.test(s) && cjkRatio < 0.15) return true;
  return false;
}

function analyzeSentence(item) {
  const rawText = typeof item === 'string' ? item : item?.text || '';
  const isMarginItem = typeof item === 'object' && Boolean(item?.isHeaderFooter);
  const isExplicitCode = typeof item === 'object' && Boolean(item?.isCode);
  const trimmed = rawText.trim();
  if (!trimmed) return { spoken: '', skipReason: '' };

  if (state.skipHeaderFooter && (isMarginItem || PAGE_NUMBER_LINE_RE.test(trimmed))) {
    return { spoken: '', skipReason: 'headerFooter' };
  }
  if (state.skipCode && isExplicitCode) return { spoken: '', skipReason: 'code' };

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
  if (state.skipCode && isCodeLikeText(working)) return { spoken: '', skipReason: 'code' };
  if (!/[\p{L}\p{N}]/u.test(working)) return { spoken: '', skipReason: '' };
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
  if (!text || !Array.isArray(state.pronunciationDict) || !state.pronunciationDict.length) return text;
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

const SKIP_LABELS = { url: '跳过网址', headerFooter: '跳过页眉/页码', meta: '跳过元信息', code: '跳过代码' };

function joinLineTexts(prev, next) {
  if (!prev) return next;
  if (!next) return prev;
  if (/(?:https?:\/\/|ftp:\/\/|www\.)\S+$/i.test(prev) && /^[a-zA-Z0-9/_?&=%#.-]+/.test(next)) return prev + next;
  if (/[a-zA-Z]-$/.test(prev) && /^[a-zA-Z]/.test(next)) return prev.slice(0, -1) + next;
  if (CJK_CHAR_RE.test(prev[prev.length - 1]) && CJK_CHAR_RE.test(next[0])) return prev + next;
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
    if (result.length > 0 && /^[a-z0-9]/.test(trimmed) && /[0-9a-zA-Z]\.$/.test(result[result.length - 1])) {
      result[result.length - 1] += trimmed;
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
  const merged = [];
  for (const s of result) {
    if (!/[\p{L}\p{N}]/u.test(s) && merged.length > 0) merged[merged.length - 1] += s;
    else if (/[\p{L}\p{N}]/u.test(s)) {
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
    const sentences = isHeaderFooter || isCode ? [textVal.trim()].filter(Boolean) : splitIntoSentences(textVal);
    if (!sentences.length) continue;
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
  if (state.pageTextCache.has(cacheKey)) return state.pageTextCache.get(cacheKey);

  if (state.mode === 'demo') {
    const structured = buildStructuredPage(state.demoPages[pageNum - 1] || []);
    state.pageTextCache.set(cacheKey, structured);
    return structured;
  }

  if (state.docType && state.docType !== 'pdf' && state.richPages.length > 0) {
    const structured = buildStructuredPage(state.richPages[pageNum - 1]?.paragraphs || []);
    state.pageTextCache.set(cacheKey, structured);
    return structured;
  }

  if (!state.pdfDoc) return { paragraphs: [], flat: [] };

  const page = await state.pdfDoc.getPage(pageNum);
  const pageHeight = page.getViewport({ scale: 1.0 }).height || 800;
  const textContent = await page.getTextContent();
  const lines = [];
  let curLine = '';
  let lastY = null;
  let lastEndX = null;
  let lastH = 12;

  for (const item of textContent.items || []) {
    if (typeof item.str !== 'string') continue;
    const x = item.transform ? item.transform[4] : null;
    const y = item.transform ? item.transform[5] : lastY;
    const h = item.height && item.height > 0 ? item.height : lastH;
    const w = typeof item.width === 'number' ? item.width : 0;

    if (lastY !== null && y !== null && Math.abs(y - lastY) > Math.max(4, h * 0.55) && curLine.trim()) {
      lines.push({ text: curLine.trim(), y: lastY, height: lastH });
      curLine = '';
      lastEndX = null;
    }

    if (item.str.length > 0) {
      const xGap = lastEndX !== null && x !== null ? x - lastEndX : 0;
      const needsSpace =
        curLine.length > 0 &&
        !curLine.endsWith(' ') &&
        !item.str.startsWith(' ') &&
        xGap > Math.max(2, h * 0.25) &&
        !(CJK_CHAR_RE.test(curLine[curLine.length - 1]) && CJK_CHAR_RE.test(item.str[0]));
      curLine += needsSpace ? ` ${item.str}` : item.str;
    }

    if (item.hasEOL && curLine.trim()) {
      lines.push({ text: curLine.trim(), y, height: h });
      curLine = '';
      lastEndX = null;
    } else if (x !== null) {
      lastEndX = x + w;
    }

    lastY = y;
    if (h > 0) lastH = h;
  }
  if (curLine.trim()) lines.push({ text: curLine.trim(), y: lastY, height: lastH });

  const tagged = lines.map((line) => {
    const inMargin = line.y !== null && (line.y < pageHeight * 0.075 || line.y > pageHeight * 0.925);
    const isHeaderFooter = (inMargin && line.text.length <= 42 && !/[。！？!?]$/.test(line.text)) || PAGE_NUMBER_LINE_RE.test(line.text);
    return { ...line, isHeaderFooter };
  });

  let entries = [];
  if (!state.smartJoin) {
    entries = tagged.map((l) => ({ text: l.text, isHeaderFooter: l.isHeaderFooter }));
  } else {
    let cur = '';
    let curHF = false;
    for (let i = 0; i < tagged.length; i++) {
      const line = tagged[i];
      if (!cur) {
        cur = line.text;
        curHF = line.isHeaderFooter;
        continue;
      }
      const prev = tagged[i - 1];
      const yGap = prev.y !== null && line.y !== null ? Math.abs(prev.y - line.y) : 0;
      const lh = Math.max(prev.height || 12, line.height || 12);
      const breakPara =
        yGap > lh * 1.65 ||
        (/[。！？!?:：]$/.test(prev.text) && prev.text.length < 28 && yGap > lh * 1.25) ||
        curHF !== line.isHeaderFooter ||
        META_LINE_RE.test(prev.text) ||
        META_LINE_RE.test(line.text) ||
        isCodeLikeText(prev.text) ||
        isCodeLikeText(line.text);
      if (breakPara) {
        entries.push({ text: cur, isHeaderFooter: curHF });
        cur = line.text;
        curHF = line.isHeaderFooter;
      } else {
        cur = joinLineTexts(cur, line.text);
      }
    }
    if (cur) entries.push({ text: cur, isHeaderFooter: curHF });
  }

  const structured = buildStructuredPage(entries);
  state.pageTextCache.set(cacheKey, structured);
  return structured;
}

// ================= Duration Estimation =================
function countSpeakableStats(text) {
  if (!text) return { cjk: 0, words: 0 };
  const cjk = (text.match(/[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]/g) || []).length;
  const nonCjk = text.replace(/[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]/g, ' ');
  const words = (nonCjk.match(/[a-zA-Z0-9]+(?:['’-][a-zA-Z0-9]+)*/g) || []).length;
  return { cjk, words };
}

function estimateSeconds(cjk, words, sentences = 0, speed = state.speed) {
  if (cjk <= 0 && words <= 0) return 0;
  return ((cjk / 250) * 60 + (words / 165) * 60 + sentences * 0.3) / Math.max(0.5, speed || 1.0);
}

function formatDuration(sec, short = false) {
  if (!Number.isFinite(sec) || sec <= 0) return short ? '0秒' : '不足1分';
  const s = Math.round(sec);
  if (s < 60) return short ? `${Math.max(1, s)}秒` : `约${Math.max(1, s)}秒`;
  const m = Math.round(s / 60);
  if (m < 60) return short ? `${m}分` : `约${m}分钟`;
  const h = Math.floor(m / 60);
  const rm = m % 60;
  return rm > 0 ? `${short ? '' : '约'}${h}小时${rm}分` : `${short ? '' : '约'}${h}小时`;
}

function getCurrentPageData() {
  return state.pageTextCache.get(`${state.currentPage}|${state.smartJoin ? 'smart' : 'raw'}`) || { paragraphs: [], flat: [] };
}

function getCurrentPageStats(fromIdx = 0) {
  const pageData = getCurrentPageData();
  let cjk = 0;
  let words = 0;
  let count = 0;
  for (let i = Math.max(0, fromIdx); i < pageData.flat.length; i++) {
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
  let totalCjk = 0, totalWords = 0, totalSentences = 0;
  let remCjk = 0, remWords = 0, remSentences = 0;
  for (let p = 1; p <= state.totalPages; p++) {
    const info = state.docStats.pages.get(p);
    if (!info) continue;
    totalCjk += info.cjk;
    totalWords += info.words;
    totalSentences += info.sentences;
    if (p > state.currentPage) {
      remCjk += info.cjk;
      remWords += info.words;
      remSentences += info.sentences;
    }
  }
  const cur = getCurrentPageStats(state.activeSentenceIndex >= 0 ? state.activeSentenceIndex : 0);
  remCjk += cur.cjk;
  remWords += cur.words;
  remSentences += cur.count;
  return { totalCjk, totalWords, totalSentences, remCjk, remWords, remSentences };
}

function updateDurationUI() {
  if (state.mode === 'empty') {
    els.durationBadge.classList.add('hidden');
    els.pageDurationBadge.classList.add('hidden');
    return;
  }
  const cur = getCurrentPageStats(0);
  const pageSec = estimateSeconds(cur.cjk, cur.words, cur.count);
  els.pageDurationBadge.classList.remove('hidden');
  els.pageDurationBadge.textContent = pageSec > 0 ? `本页${formatDuration(pageSec)}` : '无文字';

  els.durationBadge.classList.remove('hidden');
  if (state.docStats.scanning && state.docStats.scannedPages < state.totalPages) {
    els.durationBadge.textContent = `统计中 ${state.docStats.scannedPages}/${state.totalPages}`;
    return;
  }
  const { totalCjk, totalWords, totalSentences, remCjk, remWords, remSentences } = getDocTotalsAndRemaining();
  const totalSec = estimateSeconds(totalCjk, totalWords, totalSentences);
  const remSec = estimateSeconds(remCjk, remWords, remSentences);
  els.durationBadge.textContent =
    state.currentPage > 1 || state.activeSentenceIndex > 0
      ? `全篇${formatDuration(totalSec)} · 剩${formatDuration(remSec, true)}`
      : `全篇${formatDuration(totalSec)}`;
}

async function scanDocStatsInBackground() {
  const token = ++state.docStats.scanToken;
  state.docStats.pages.clear();
  state.docStats.scannedPages = 0;
  state.docStats.scanning = true;
  updateDurationUI();

  if (state.mode === 'demo') {
    for (let p = 1; p <= state.demoPages.length; p++) {
      const txt = state.demoPages[p - 1].join('\n');
      const st = countSpeakableStats(txt);
      state.docStats.pages.set(p, { ...st, sentences: state.demoPages[p - 1].length });
      state.docStats.scannedPages = p;
    }
    state.docStats.scanning = false;
    updateDurationUI();
    return;
  }

  if (state.docType !== 'pdf' && state.richPages.length > 0) {
    for (let p = 1; p <= state.richPages.length; p++) {
      const paras = state.richPages[p - 1]?.paragraphs || [];
      const txt = paras.filter((it) => !it.isCode).map((it) => it.text).join('\n');
      const st = countSpeakableStats(txt);
      state.docStats.pages.set(p, { ...st, sentences: Math.max(1, paras.length) });
      state.docStats.scannedPages = p;
    }
    state.docStats.scanning = false;
    updateDurationUI();
    saveCurrentProgress();
    return;
  }

  if (!state.pdfDoc) {
    state.docStats.scanning = false;
    return;
  }

  // For large PDFs (> 60 pages), sample 12 evenly distributed pages to avoid fetching & holding hundreds of pages in RAM!
  if (state.totalPages > 60) {
    const sampleSet = new Set([1, 2, 3, state.currentPage]);
    const steps = 9;
    for (let i = 1; i <= steps; i++) {
      const p = Math.min(state.totalPages, Math.max(1, Math.round((i * state.totalPages) / (steps + 1))));
      sampleSet.add(p);
    }
    const samplePages = Array.from(sampleSet).filter((p) => p >= 1 && p <= state.totalPages).sort((a, b) => a - b);
    let sumCjk = 0, sumWords = 0, sumSent = 0, counted = 0;

    for (const p of samplePages) {
      if (token !== state.docStats.scanToken || !state.pdfDoc) return;
      try {
        const page = await state.pdfDoc.getPage(p);
        const tc = await page.getTextContent();
        const raw = (tc.items || []).map((i) => i.str || '').join('');
        const st = countSpeakableStats(raw);
        const sentCount = Math.max(1, (raw.match(/[。！？!?]/g) || []).length);
        state.docStats.pages.set(p, { ...st, sentences: sentCount });
        sumCjk += st.cjk;
        sumWords += st.words;
        sumSent += sentCount;
        counted += 1;
        if (p !== state.currentPage && typeof page.cleanup === 'function') page.cleanup();
      } catch {
        state.docStats.pages.set(p, { cjk: 0, words: 0, sentences: 0 });
      }
      state.docStats.scannedPages = Math.min(state.totalPages, Math.round((counted / samplePages.length) * state.totalPages));
      updateDurationUI();
      await new Promise((r) => setTimeout(r, 0));
    }

    if (token !== state.docStats.scanToken) return;
    const avgCjk = counted > 0 ? Math.round(sumCjk / counted) : 0;
    const avgWords = counted > 0 ? Math.round(sumWords / counted) : 0;
    const avgSent = counted > 0 ? Math.max(1, Math.round(sumSent / counted)) : 1;
    for (let p = 1; p <= state.totalPages; p++) {
      if (!state.docStats.pages.has(p)) {
        state.docStats.pages.set(p, { cjk: avgCjk, words: avgWords, sentences: avgSent });
      }
    }
    state.docStats.scannedPages = state.totalPages;
    state.docStats.scanning = false;
    updateDurationUI();
    saveCurrentProgress();
    return;
  }

  for (let p = 1; p <= state.totalPages; p++) {
    if (token !== state.docStats.scanToken || !state.pdfDoc) return;
    try {
      const page = await state.pdfDoc.getPage(p);
      const tc = await page.getTextContent();
      const raw = (tc.items || []).map((i) => i.str || '').join('');
      const st = countSpeakableStats(raw);
      state.docStats.pages.set(p, { ...st, sentences: Math.max(1, (raw.match(/[。！？!?]/g) || []).length) });
      if (p !== state.currentPage && typeof page.cleanup === 'function') page.cleanup();
    } catch {
      state.docStats.pages.set(p, { cjk: 0, words: 0, sentences: 0 });
    }
    state.docStats.scannedPages = p;
    if (p % 10 === 0 || p === state.totalPages) {
      updateDurationUI();
      await new Promise((r) => setTimeout(r, 0));
    }
  }
  if (token !== state.docStats.scanToken) return;
  state.docStats.scanning = false;
  updateDurationUI();
  saveCurrentProgress();
}

// ================= Native Background Audio Playback =================
function getCurrentVoiceLabelShort() {
  if (state.engine === 'edge') {
    const v = state.edgeVoices.find((x) => x.shortName === state.selectedEdgeVoice);
    return v ? v.label.split('·')[0].trim() : '晓晓';
  }
  const v = state.offlineVoices.find((x) => x.shortName === state.selectedOfflineVoice);
  return v ? v.label.split('·')[0].trim() : '离线';
}

function updateQuickAudioPills() {
  els.quickSpeedText.textContent = `${state.speed.toFixed(2)}x`;
  els.quickVoiceText.textContent = getCurrentVoiceLabelShort();
  els.speedValueBadge.textContent = `${state.speed.toFixed(2)}x`;
  els.speedSlider.value = String(state.speed);
  els.speedPresets.querySelectorAll('.speed-preset').forEach((b) => {
    b.classList.toggle('active', Math.abs(Number(b.dataset.speed) - state.speed) < 0.01);
  });
}

function renderVoiceDropdown() {
  els.voiceSelect.innerHTML = '';
  const list = state.engine === 'edge' ? state.edgeVoices : state.offlineVoices;
  for (const v of list) {
    const opt = document.createElement('option');
    opt.value = v.shortName;
    opt.textContent = v.label;
    els.voiceSelect.appendChild(opt);
  }
  els.voiceSelect.value = state.engine === 'edge' ? state.selectedEdgeVoice : state.selectedOfflineVoice;
  updateQuickAudioPills();
}

async function initNativeBridge() {
  if (!isNativeAndroid) return;
  try {
    const res = await BackgroundReader.getOfflineVoices();
    if (Array.isArray(res?.voices) && res.voices.length > 0) {
      state.offlineVoices = res.voices;
      if (!state.selectedOfflineVoice || !res.voices.some((v) => v.shortName === state.selectedOfflineVoice)) {
        state.selectedOfflineVoice = res.voices[0].shortName;
      }
      renderVoiceDropdown();
    }
  } catch {}

  BackgroundReader.addListener('stateChanged', (ev) => {
    state.isPlaying = Boolean(ev.isPlaying);
    state.isPaused = Boolean(ev.isPaused);
    state.isLoadingAudio = Boolean(ev.isLoading);
    if (typeof ev.sentenceId === 'number' && ev.sentenceId >= 0) {
      state.activeSentenceIndex = ev.sentenceId;
      highlightActiveSentence(true);
      saveCurrentProgress();
    }
    updatePlaybackUI();
  });

  BackgroundReader.addListener('pageCompleted', async () => {
    if (state.sleepMode === 'page') {
      state.sleepMode = 'off';
      updateSleepTimerUI();
      await stopReading(false);
      saveCurrentProgress();
      showToast('当前页朗读完毕，已定时停止');
      return;
    }

    if (state.autoNextPage && state.currentPage < state.totalPages) {
      await openPage(state.currentPage + 1, { resetSentence: true, autoPlay: true });
    } else {
      if (state.mode === 'doc') {
        state.completed = true;
        saveCurrentProgress();
      }
      const playlist = getCurrentBookPlaylist();
      const idx = playlist.findIndex((b) => b.docId === state.docId);
      if (state.mode === 'doc' && state.autoNextBook && idx >= 0 && idx < playlist.length - 1) {
        showToast('本书已读完，自动连播合集下一本...');
        await switchAdjacentBook(1, { autoPlay: true });
      } else {
        await stopReading(false);
        showToast('当前文档已朗读完毕');
      }
    }
  });

  BackgroundReader.addListener('error', (ev) => {
    if (ev?.fallbackToOffline && state.engine === 'edge') {
      state.engine = 'offline';
      syncEngineTabsUI();
      renderVoiceDropdown();
      showToast('在线语音暂时不可用，已切换系统离线语音');
    } else if (ev?.message) {
      showToast(ev.message, 3200);
    }
  });

  // Handle documents opened from WeChat / QQ / Android File Manager ("Open with...")
  const openExternalPayload = async (fileObj) => {
    if (!fileObj?.uri || !fileObj?.fileName) return;
    try {
      const docType = getDocTypeByName(fileObj.fileName);
      if (!docType) return;
      await openNativeUriDocument({
        docId: computeDocId(fileObj.fileName, fileObj.fileSize || 0),
        fileName: fileObj.fileName,
        uri: fileObj.uri,
        docType,
        fileSize: fileObj.fileSize || 0,
        fileMtimeMs: fileObj.mtimeMs || Date.now(),
      });
    } catch {
      showToast('打开外部文档失败');
    }
  };

  BackgroundReader.addListener('subtitleChanged', (ev) => {
    state.floatingSubtitle = Boolean(ev?.enabled);
    els.floatingSubtitleBtn.classList.toggle('active', state.floatingSubtitle);
  });

  BackgroundReader.addListener('exportProgress', (ev) => {
    if (!ev) return;
    if (ev.status === 'running') {
      els.mp3ProgressPct.textContent = `${ev.percent || 0}%`;
      els.mp3ProgressFill.style.width = `${ev.percent || 0}%`;
      els.mp3ProgressText.textContent = `正在合成 (${ev.completed || 0}/${ev.total || 0} 段)...`;
    } else if (ev.status === 'done') {
      state.mp3Exporting = false;
      els.mp3ProgressPct.textContent = '100%';
      els.mp3ProgressFill.style.width = '100%';
      els.mp3ProgressText.textContent = '导出成功！';
      els.startExportMp3Btn.disabled = false;
      showToast('MP3 音频导出成功！', 3000);
      setTimeout(() => els.exportMp3Modal.classList.add('hidden'), 650);
    } else if (ev.status === 'cancelled') {
      state.mp3Exporting = false;
      els.startExportMp3Btn.disabled = false;
      els.mp3ProgressBox.classList.add('hidden');
      showToast('已取消导出', 1600);
    } else if (ev.status === 'error') {
      state.mp3Exporting = false;
      els.startExportMp3Btn.disabled = false;
      els.mp3ProgressBox.classList.add('hidden');
      showToast(`导出失败：${ev.error || '请检查网络'}`, 3800);
    }
  });

  const handleLanDeepLink = (syncObj) => {
    if (!syncObj?.host || !syncObj?.token) return;
    const shortCode = `${syncObj.host}/${syncObj.token}`;
    els.lanCodeInput.value = shortCode;
    els.lanSyncModal.classList.remove('hidden');
    connectLanServer(shortCode);
  };
  BackgroundReader.addListener('lanSyncDeepLink', handleLanDeepLink);

  BackgroundReader.addListener('externalDocument', openExternalPayload);
  try {
    const pending = await BackgroundReader.consumePendingExternalFile();
    if (pending?.hasFile && pending.file) {
      await openExternalPayload(pending.file);
    }
    const pendingSync = await BackgroundReader.consumePendingLanSync();
    if (pendingSync?.hasSync && pendingSync.sync) {
      handleLanDeepLink(pendingSync.sync);
    }
  } catch {}
}

function buildSpeakableQueueForPage(startSentenceId = 0) {
  const pageData = getCurrentPageData();
  const items = [];
  let startQueueIdx = 0;
  let foundStart = false;

  for (const item of pageData.flat) {
    const baseClean = analyzeSentence(item).spoken;
    if (!baseClean) continue;
    const spoken = applyPronunciationDict(baseClean);
    if (!foundStart && item.id >= startSentenceId) {
      startQueueIdx = items.length;
      foundStart = true;
    }
    items.push({ id: item.id, text: spoken, displayText: baseClean });
  }
  return { items, startQueueIdx };
}

async function startReadingFromSentence(sentenceId) {
  const { items, startQueueIdx } = buildSpeakableQueueForPage(sentenceId);
  if (items.length === 0) {
    if (state.autoNextPage && state.currentPage < state.totalPages) {
      await openPage(state.currentPage + 1, { resetSentence: true, autoPlay: true });
    } else {
      showToast('当前页没有可朗读的文字');
    }
    return;
  }

  const targetId = items[startQueueIdx]?.id ?? items[0].id;
  state.activeSentenceIndex = targetId;
  state.isPlaying = true;
  state.isPaused = false;
  highlightActiveSentence(true);
  saveCurrentProgress();
  updatePlaybackUI();

  const voice = state.engine === 'edge' ? state.selectedEdgeVoice : state.selectedOfflineVoice;

  if (isNativeAndroid) {
    await BackgroundReader.startReading({
      title: stripDocExt(state.fileName) || '文档语音朗读',
      pageNum: state.currentPage,
      totalPages: state.totalPages,
      engine: state.engine,
      voice,
      speed: state.speed,
      startIndex: startQueueIdx,
      items,
    });
  } else {
    // Web preview fallback using speechSynthesis
    window.speechSynthesis?.cancel();
    const utter = new SpeechSynthesisUtterance(items[startQueueIdx].text);
    utter.rate = Math.min(5, state.speed);
    utter.lang = 'zh-CN';
    utter.onend = () => {
      if (!state.isPlaying || state.isPaused) return;
      if (startQueueIdx + 1 < items.length) {
        startReadingFromSentence(items[startQueueIdx + 1].id);
      } else if (state.autoNextPage && state.currentPage < state.totalPages) {
        openPage(state.currentPage + 1, { resetSentence: true, autoPlay: true });
      } else {
        stopReading(false);
      }
    };
    window.speechSynthesis?.speak(utter);
  }
}

async function stopReading(resetHighlight = true) {
  state.isPlaying = false;
  state.isPaused = false;
  state.isLoadingAudio = false;
  if (isNativeAndroid) {
    try { await BackgroundReader.stopReading(); } catch {}
  } else {
    window.speechSynthesis?.cancel();
  }
  if (resetHighlight) {
    state.activeSentenceIndex = -1;
    highlightActiveSentence(false);
  }
  updatePlaybackUI();
}

async function togglePlayPause() {
  const pageData = getCurrentPageData();
  if (!pageData.flat.length) return;

  if (!state.isPlaying && !state.isPaused) {
    const startId = state.activeSentenceIndex >= 0 ? state.activeSentenceIndex : 0;
    await startReadingFromSentence(startId);
    return;
  }

  if (state.isPlaying && !state.isPaused) {
    state.isPaused = true;
    if (isNativeAndroid) await BackgroundReader.pauseReading();
    else window.speechSynthesis?.pause();
    saveCurrentProgress();
  } else {
    state.isPaused = false;
    if (isNativeAndroid) await BackgroundReader.resumeReading();
    else window.speechSynthesis?.resume();
  }
  updatePlaybackUI();
}

function resetHtmlLiveFrame() {
  if (!els.htmlLiveFrame) return;
  els.htmlLiveFrame.onload = null;
  if (els.htmlLiveFrame.dataset.docId) {
    els.htmlLiveFrame.src = 'about:blank';
    els.htmlLiveFrame.dataset.docId = '';
  }
  if (state.liveBlobUrl) {
    try { URL.revokeObjectURL(state.liveBlobUrl); } catch {}
    state.liveBlobUrl = '';
  }
  els.htmlLiveFrame.classList.add('hidden');
  els.pdfCanvasWrap.classList.remove('html-frame-mode');
}

// ================= Document Rendering & Page Control =================
let renderTask = null;
async function renderDocumentPage(pageNum) {
  if (state.mode === 'demo') {
    resetHtmlLiveFrame();
    els.pdfCanvas.classList.add('hidden');
    els.docHtmlView.classList.add('hidden');
    els.demoPreviewNotice.classList.remove('hidden');
    return;
  }

  if (state.docType === 'html' && state.livePreviewUrl) {
    els.pdfCanvas.classList.add('hidden');
    els.docHtmlView.classList.add('hidden');
    els.demoPreviewNotice.classList.add('hidden');
    els.pdfCanvasWrap.classList.add('html-frame-mode');
    els.htmlLiveFrame.classList.remove('hidden');

    if (els.htmlLiveFrame.dataset.docId !== state.docId) {
      els.htmlLiveFrame.dataset.docId = state.docId;
      els.htmlLiveFrame.src = state.livePreviewUrl;
    }
    const scale = state.fitWidth ? 1.0 : state.zoom;
    els.htmlLiveFrame.style.zoom = String(scale);
    els.zoomLabel.textContent = `${Math.round(scale * 100)}%`;
    return;
  }

  resetHtmlLiveFrame();

  if (state.docType !== 'pdf') {
    els.pdfCanvas.classList.add('hidden');
    els.demoPreviewNotice.classList.add('hidden');
    els.docHtmlView.classList.remove('hidden');
    const pageObj = state.richPages[pageNum - 1];
    els.docHtmlView.innerHTML = pageObj?.html || '<p>（本页无内容）</p>';
    const scale = state.fitWidth ? 1.0 : state.zoom;
    els.docHtmlView.style.fontSize = `${Math.round(15.5 * scale * 10) / 10}px`;
    els.zoomLabel.textContent = `${Math.round(scale * 100)}%`;
    els.pdfCanvasWrap.scrollTop = 0;
    return;
  }

  els.pdfCanvas.classList.remove('hidden');
  els.docHtmlView.classList.add('hidden');
  els.demoPreviewNotice.classList.add('hidden');

  if (!state.pdfDoc) return;
  if (renderTask) {
    try { renderTask.cancel(); } catch {}
    renderTask = null;
  }

  const page = await state.pdfDoc.getPage(pageNum);
  const baseVp = page.getViewport({ scale: 1.0 });
  if (state.fitWidth) {
    const availW = Math.max(220, els.pdfCanvasWrap.clientWidth - 28);
    state.zoom = Math.max(0.4, Math.min(2.5, availW / baseVp.width));
  }
  els.zoomLabel.textContent = `${Math.round(state.zoom * 100)}%`;

  let dpr = Math.min(2, window.devicePixelRatio || 1);
  const vp = page.getViewport({ scale: state.zoom });
  // Guard WebView GPU/RAM against giant poster/blueprint PDF pages
  const MAX_CANVAS_PIXELS = 5_500_000;
  const rawPixels = vp.width * vp.height * dpr * dpr;
  if (rawPixels > MAX_CANVAS_PIXELS) {
    dpr = Math.max(0.5, dpr * Math.sqrt(MAX_CANVAS_PIXELS / rawPixels));
  }
  els.pdfCanvas.width = Math.max(1, Math.floor(vp.width * dpr));
  els.pdfCanvas.height = Math.max(1, Math.floor(vp.height * dpr));
  els.pdfCanvas.style.width = `${Math.floor(vp.width)}px`;
  els.pdfCanvas.style.height = `${Math.floor(vp.height)}px`;

  const ctx = els.pdfCanvas.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  renderTask = page.render({ canvasContext: ctx, viewport: vp });
  try {
    await renderTask.promise;
  } catch {}
  finally {
    renderTask = null;
  }
}

async function openPage(pageNum, { resetSentence = true, initialSentenceIndex = -1, autoPlay = false } = {}) {
  const prevPageNum = state.currentPage;
  const clamped = Math.max(1, Math.min(state.totalPages, pageNum));
  state.currentPage = clamped;

  // Release previous PDF page resources & bound text cache to keep memory flat on large books
  if (state.pdfDoc && prevPageNum >= 1 && prevPageNum !== clamped) {
    state.pdfDoc.getPage(prevPageNum).then((pg) => {
      try { if (typeof pg.cleanup === 'function') pg.cleanup(); } catch {}
    }).catch(() => {});
  }
  while (state.pageTextCache.size > 24) {
    const oldestKey = state.pageTextCache.keys().next().value;
    state.pageTextCache.delete(oldestKey);
  }

  els.pageInput.value = clamped;
  els.pageCount.textContent = state.totalPages;
  els.prevPageBtn.disabled = clamped <= 1;
  els.nextPageBtn.disabled = clamped >= state.totalPages;
  els.prevPageMobileBtn.disabled = clamped <= 1;
  els.nextPageMobileBtn.disabled = clamped >= state.totalPages;
  els.textPaneTitle.textContent = `第 ${clamped} 页`;

  if (resetSentence) state.activeSentenceIndex = -1;
  if (state.loopMode === 'ab' && prevPageNum !== clamped) {
    state.loopMode = 'off';
    state.loopA = -1;
    state.loopB = -1;
    syncLoopStateToNative();
  }

  const needRenderPreview = state.viewMode === 'split' || state.viewMode === 'original';
  const structured = await extractPageText(clamped);
  if (needRenderPreview) {
    renderDocumentPage(clamped);
  }

  if (initialSentenceIndex >= 0 && initialSentenceIndex < structured.flat.length) {
    state.activeSentenceIndex = initialSentenceIndex;
  }

  renderSentencesList(structured);
  highlightActiveOutline();
  updatePlaybackUI();
  updateDurationUI();
  saveCurrentProgress();

  if (initialSentenceIndex >= 0) highlightActiveSentence(true);
  if (autoPlay) await startReadingFromSentence(initialSentenceIndex >= 0 ? initialSentenceIndex : 0);
}

function renderSentencesList(structured) {
  els.sentenceList.innerHTML = '';
  if (!structured.flat.length) {
    els.sentenceList.innerHTML = '<div class="empty-page-notice">本页未检测到可选中文字（可能是封面图或扫描页）。</div>';
    return;
  }
  const frag = document.createDocumentFragment();
  for (const para of structured.paragraphs) {
    const block = document.createElement('div');
    block.className = 'paragraph-block';
    for (const item of para) {
      const an = analyzeSentence(item);
      const skipped = an.spoken === '' && Boolean(an.skipReason);
      const div = document.createElement('div');
      div.className = skipped ? 'sentence-item skipped' : 'sentence-item';
      div.dataset.index = String(item.id);

      const num = document.createElement('span');
      num.className = 'sentence-num';
      num.textContent = `${item.id + 1}`;
      div.appendChild(num);

      if (state.skipUrls) {
        URL_PATTERN.lastIndex = 0;
        let last = 0, m;
        while ((m = URL_PATTERN.exec(item.text)) !== null) {
          if (m.index > last) div.appendChild(document.createTextNode(item.text.slice(last, m.index)));
          const sp = document.createElement('span');
          sp.className = 'url-skipped';
          sp.textContent = m[0];
          div.appendChild(sp);
          last = m.index + m[0].length;
        }
        if (last < item.text.length) div.appendChild(document.createTextNode(item.text.slice(last)));
      } else {
        div.appendChild(document.createTextNode(item.text));
      }

      if (skipped) {
        const tag = document.createElement('span');
        tag.className = 'skip-tag';
        tag.textContent = SKIP_LABELS[an.skipReason] || '已跳过';
        div.appendChild(tag);
      }

      const star = document.createElement('button');
      star.type = 'button';
      const marked = state.bookmarks.some((b) => b.page === state.currentPage && b.sentenceIndex === item.id);
      star.className = marked ? 'bookmark-star-btn bookmarked' : 'bookmark-star-btn';
      star.textContent = marked ? '★' : '☆';
      star.addEventListener('click', (e) => {
        e.stopPropagation();
        if (!state.docId) return showToast('示例模式不支持持久化书签');
        const res = toggleDocBookmark(state.docId, { page: state.currentPage, sentenceIndex: item.id, text: item.text });
        state.bookmarks = res.bookmarks;
        renderBookmarksList();
        renderSentencesList(getCurrentPageData());
        showToast(res.action === 'added' ? '已收藏书签' : '已取消收藏', 1500);
      });
      div.appendChild(star);

      div.addEventListener('click', () => startReadingFromSentence(item.id));
      block.appendChild(div);
    }
    frag.appendChild(block);
  }
  els.sentenceList.appendChild(frag);
  highlightActiveSentence(false);
}

function highlightActiveSentence(scroll = true) {
  els.sentenceList.querySelectorAll('.sentence-item').forEach((el) => {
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
  if (scroll && state.autoScroll && state.activeSentenceIndex >= 0) {
    const activeEl = els.sentenceList.querySelector(`.sentence-item[data-index="${state.activeSentenceIndex}"]`);
    activeEl?.scrollIntoView({ behavior: 'smooth', block: 'center' });
  }
}

function updatePlaybackUI() {
  const hasDoc = state.mode !== 'empty';
  const total = getCurrentPageData().flat.length;
  els.playPauseBtn.disabled = !hasDoc || total === 0;
  els.prevSentBtn.disabled = !hasDoc || total === 0;
  els.nextSentBtn.disabled = !hasDoc || total === 0;

  const showPause = state.isPlaying && !state.isPaused && !state.isLoadingAudio;
  els.playIcon.classList.toggle('hidden', showPause || state.isLoadingAudio);
  els.pauseIcon.classList.toggle('hidden', !showPause);
  els.loadingSpinner.classList.toggle('hidden', !state.isLoadingAudio);

  if (!hasDoc) {
    els.progressStatus.textContent = '请选择本地文档开始听书';
    els.progressCounter.textContent = '';
    els.progressBar.style.width = '0%';
    return;
  }

  const idx = state.activeSentenceIndex >= 0 ? state.activeSentenceIndex : 0;
  const pct = state.activeSentenceIndex >= 0 && total > 0 ? Math.round(((idx + 1) / total) * 100) : 0;
  els.progressBar.style.width = `${pct}%`;
  els.progressCounter.textContent = `${state.currentPage}/${state.totalPages}页 · ${idx + 1}/${total}句`;
  updateDurationUI();

  if (state.isLoadingAudio) els.progressStatus.textContent = '正在合成语音...';
  else if (state.isPlaying && !state.isPaused) els.progressStatus.textContent = getCurrentPageData().flat[idx]?.text || '正在朗读';
  else if (state.isPaused) els.progressStatus.textContent = '已暂停';
  else els.progressStatus.textContent = '点击播放或点击任意句子开始听书';
}

// ================= Bookshelf, Collections, Batch & Sorting =================
function saveCurrentProgress() {
  if (state.mode !== 'doc' || !state.docId) return;
  const pageData = getCurrentPageData();
  const sIdx = state.activeSentenceIndex >= 0 ? state.activeSentenceIndex : 0;
  const preview = pageData.flat[sIdx]?.text || pageData.flat[0]?.text || '';
  const { totalCjk, totalWords, totalSentences, remCjk, remWords, remSentences } = getDocTotalsAndRemaining();

  upsertHistoryItem({
    docId: state.docId,
    fileName: state.fileName,
    uri: state.uri,
    docType: state.docType,
    fileSize: state.fileSize,
    fileMtimeMs: state.fileMtimeMs,
    collectionId: state.collectionId,
    completed: state.completed,
    totalPages: state.totalPages,
    currentPage: state.currentPage,
    sentenceIndex: sIdx,
    sentencePreview: preview,
    totalCjk,
    totalWords,
    totalSentences,
    remainingCjk: remCjk,
    remainingWords: remWords,
    remainingSentences: remSentences,
    lastOpenedAt: Date.now(),
  });
}

function reloadBookshelfData() {
  state.historyItems = loadHistory();
  state.collections = loadCollections();
  if (
    state.activeCollectionId !== '__all__' &&
    state.activeCollectionId !== '__ungrouped__' &&
    !state.collections.some((c) => c.id === state.activeCollectionId)
  ) {
    state.activeCollectionId = '__all__';
  }
  renderCollectionTabs();
  renderBookshelfGrid();
  updateBookSwitchButtons();
}

function sortBooksList(list) {
  const arr = [...list];
  if (state.shelfSort === 'name-asc') {
    arr.sort((a, b) => String(a.fileName).localeCompare(String(b.fileName), 'zh-CN', { numeric: true }));
  } else if (state.shelfSort === 'name-desc') {
    arr.sort((a, b) => String(b.fileName).localeCompare(String(a.fileName), 'zh-CN', { numeric: true }));
  } else if (state.shelfSort === 'added-desc') {
    arr.sort((a, b) => (b.addedAt || 0) - (a.addedAt || 0));
  } else if (state.shelfSort === 'mtime-desc') {
    arr.sort((a, b) => (b.fileMtimeMs || 0) - (a.fileMtimeMs || 0));
  } else {
    arr.sort((a, b) => (b.lastOpenedAt || 0) - (a.lastOpenedAt || 0) || (b.addedAt || 0) - (a.addedAt || 0));
  }
  return arr;
}

function getFilteredSortedBooks(scope = state.activeCollectionId, ignoreFilters = false) {
  let list = state.historyItems;
  if (scope === '__ungrouped__') list = list.filter((i) => !i.collectionId);
  else if (scope && scope !== '__all__') list = list.filter((i) => i.collectionId === scope);

  if (!ignoreFilters) {
    if (state.unreadOnly) list = list.filter((i) => !i.completed);
    const q = state.shelfSearch.trim().toLowerCase();
    if (q) list = list.filter((i) => String(i.fileName).toLowerCase().includes(q));
  }
  return sortBooksList(list);
}

function renderCollectionTabs() {
  els.collectionTabs.innerHTML = '';
  const ungrouped = state.historyItems.filter((i) => !i.collectionId).length;
  const pills = [{ id: '__all__', name: '全部', count: state.historyItems.length }];
  for (const col of state.collections) {
    const cnt = state.historyItems.filter((i) => i.collectionId === col.id).length;
    pills.push({ id: col.id, name: col.name, count: cnt });
  }
  if (state.collections.length > 0 && ungrouped > 0) {
    pills.push({ id: '__ungrouped__', name: '未分组', count: ungrouped });
  }

  for (const p of pills) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = p.id === state.activeCollectionId ? 'col-pill active' : 'col-pill';
    btn.innerHTML = `<span>${p.name}</span><span class="col-pill-count">${p.count}</span>`;
    btn.addEventListener('click', () => {
      state.activeCollectionId = p.id;
      renderCollectionTabs();
      renderBookshelfGrid();
      if (state.batchMode) updateBatchBarUI();
    });
    els.collectionTabs.appendChild(btn);
  }

  const addBtn = document.createElement('button');
  addBtn.type = 'button';
  addBtn.className = 'col-pill col-pill-add';
  addBtn.textContent = '+ 新建合集';
  addBtn.addEventListener('click', () => openCollectionModal('create'));
  els.collectionTabs.appendChild(addBtn);

  const isCustom = state.activeCollectionId !== '__all__' && state.activeCollectionId !== '__ungrouped__';
  els.collectionActions.classList.toggle('hidden', !isCustom);
}

function setBatchMode(enabled) {
  state.batchMode = Boolean(enabled);
  if (!state.batchMode) state.selectedDocIds.clear();
  els.batchModeBtn.classList.toggle('active-toggle', state.batchMode);
  els.batchModeBtn.textContent = state.batchMode ? '退出管理' : '批量管理';
  els.batchActionBar.classList.toggle('hidden', !state.batchMode);
  els.historyGrid.classList.toggle('batch-mode', state.batchMode);
  updateBatchBarUI();
  renderBookshelfGrid();
}

function updateBatchBarUI() {
  const visible = getFilteredSortedBooks();
  const count = state.selectedDocIds.size;
  const allVisSelected = visible.length > 0 && visible.every((i) => state.selectedDocIds.has(i.docId));
  els.batchSelectAllBtn.textContent = allVisSelected ? '取消全选' : '全选当前';
  els.batchSelectedCount.textContent = `已选 ${count} 本`;
  els.batchMoveBtn.disabled = count === 0;
  els.batchDeleteBtn.disabled = count === 0;
}

function renderBookshelfGrid() {
  els.historyGrid.innerHTML = '';
  const items = getFilteredSortedBooks();
  if (!items.length) {
    els.historyEmptyHint.classList.remove('hidden');
    return;
  }
  els.historyEmptyHint.classList.add('hidden');
  const frag = document.createDocumentFragment();

  for (const item of items) {
    const selected = state.selectedDocIds.has(item.docId);
    const card = document.createElement('div');
    card.className = selected ? 'history-card selected' : 'history-card';

    const pct = item.completed ? 100 : item.totalPages > 0 ? Math.min(100, Math.max(1, Math.round((item.currentPage / item.totalPages) * 100))) : 0;
    const remSec = estimateSeconds(item.remainingCjk || 0, item.remainingWords || 0, item.remainingSentences || 0);
    const colName = state.collections.find((c) => c.id === item.collectionId)?.name || '';

    const top = document.createElement('div');
    top.className = 'history-card-top';

    const left = document.createElement('div');
    left.className = 'card-select-wrap';
    const chk = document.createElement('span');
    chk.className = selected ? 'card-check checked' : 'card-check';
    chk.textContent = selected ? '✓' : '';
    const title = document.createElement('div');
    title.className = 'history-title';
    if (item.docType && item.docType !== 'pdf') {
      const b = document.createElement('span');
      b.className = 'doc-type-badge';
      b.textContent = item.docType.toUpperCase();
      title.appendChild(b);
    }
    title.appendChild(document.createTextNode(stripDocExt(item.fileName)));
    left.appendChild(chk);
    left.appendChild(title);

    const acts = document.createElement('div');
    acts.className = 'history-card-actions';

    const doneBtn = document.createElement('button');
    doneBtn.className = item.completed ? 'history-mini-btn done-active' : 'history-mini-btn';
    doneBtn.type = 'button';
    doneBtn.textContent = '✓';
    doneBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      upsertHistoryItem({ docId: item.docId, fileName: item.fileName, completed: !item.completed, lastOpenedAt: item.lastOpenedAt });
      reloadBookshelfData();
    });

    const moveBtn = document.createElement('button');
    moveBtn.className = 'history-mini-btn';
    moveBtn.type = 'button';
    moveBtn.textContent = '▤';
    moveBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      openMoveCollectionModal([item.docId], stripDocExt(item.fileName));
    });

    const delBtn = document.createElement('button');
    delBtn.className = 'history-mini-btn';
    delBtn.type = 'button';
    delBtn.textContent = '✕';
    delBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      saveHistory(loadHistory().filter((x) => x.docId !== item.docId));
      reloadBookshelfData();
      showToast('已移除记录');
    });

    acts.append(doneBtn, moveBtn, delBtn);
    top.append(left, acts);

    const preview = document.createElement('div');
    preview.className = 'history-preview';
    preview.textContent = item.sentencePreview || '点击开始阅读与朗读';

    const bar = document.createElement('div');
    bar.className = 'history-progress-bar';
    bar.innerHTML = `<div class="history-progress-fill" style="width:${pct}%"></div>`;

    const meta = document.createElement('div');
    meta.className = 'history-meta';
    meta.innerHTML = `<span>${item.totalPages > 0 ? `第 ${item.currentPage}/${item.totalPages} 页 (${pct}%)` : '待打开'}</span>` +
      (item.completed ? `<span class="history-done-tag">✓ 已读</span>` : `<span>${remSec > 0 ? `剩${formatDuration(remSec, true)}` : ''}</span>`);

    const foot = document.createElement('div');
    foot.className = 'history-foot';
    foot.innerHTML = `${colName ? `<span class="history-col-tag">${colName}</span>` : '<span>本地文档</span>'}<span>${formatRelativeTime(item.lastOpenedAt || item.addedAt)}</span>`;

    card.append(top, preview, bar, meta, foot);
    card.addEventListener('click', () => {
      if (state.batchMode) {
        if (state.selectedDocIds.has(item.docId)) state.selectedDocIds.delete(item.docId);
        else state.selectedDocIds.add(item.docId);
        updateBatchBarUI();
        renderBookshelfGrid();
        return;
      }
      openBookFromHistory(item);
    });
    frag.appendChild(card);
  }
  els.historyGrid.appendChild(frag);
}

// ================= Document Open & Navigation =================
function setReadingChromeVisible(visible) {
  els.backHomeBtn.classList.toggle('hidden', !visible);
  els.brandBlock.classList.toggle('hidden', visible);
  els.bookSwitchGroup.classList.toggle('hidden', !visible);
  els.viewModeToggleBtn.classList.toggle('hidden', !visible);
  els.toggleDrawerBtn.classList.toggle('hidden', !visible);
  if (!visible) els.durationBadge.classList.add('hidden');
  else updateBookSwitchButtons();
}

async function goBackHome() {
  saveCurrentProgress();
  await stopReading(true);
  state.docStats.scanToken += 1;
  state.searchToken += 1;
  setDrawerOpen(false);
  if (state.pdfDoc) {
    try { await state.pdfDoc.destroy(); } catch {}
    state.pdfDoc = null;
  }
  resetHtmlLiveFrame();
  state.mode = 'empty';
  state.docId = '';
  state.livePreviewUrl = '';
  state.richPages = [];
  state.pageTextCache.clear();
  els.workspace.classList.add('hidden');
  els.emptyState.classList.remove('hidden');
  setReadingChromeVisible(false);
  updatePlaybackUI();
  reloadBookshelfData();
}

async function openDocumentSource({ arrayBuffer = null, streamUrl = '' }, meta, { autoPlay = false } = {}) {
  await stopReading(true);
  state.docStats.scanToken += 1;
  state.searchToken += 1;

  const docType = meta.docType || getDocTypeByName(meta.fileName) || 'pdf';
  const existing = loadHistory().find((i) => i.docId === meta.docId);
  const resumePage = existing?.completed && autoPlay ? 1 : existing?.currentPage || 1;
  const resumeSent = existing?.completed && autoPlay ? 0 : typeof existing?.sentenceIndex === 'number' ? existing.sentenceIndex : -1;

  showToast(`正在打开 ${meta.fileName}...`, 1800);

  try {
    if (docType === 'pdf') {
      const pdfjs = await ensurePdfJs();
      const loadOpts = streamUrl
        ? {
            url: streamUrl,
            disableAutoFetch: true,
            disableStream: false,
            rangeChunkSize: 262144,
            cMapUrl: '/pdfjs/cmaps/',
            cMapPacked: true,
            standardFontDataUrl: '/pdfjs/standard_fonts/',
          }
        : {
            data: arrayBuffer,
            cMapUrl: '/pdfjs/cmaps/',
            cMapPacked: true,
            standardFontDataUrl: '/pdfjs/standard_fonts/',
          };
      const pdf = await pdfjs.getDocument(loadOpts).promise;
      if (state.pdfDoc) { try { await state.pdfDoc.destroy(); } catch {} }
      state.pdfDoc = pdf;
      state.richPages = [];
      state.totalPages = pdf.numPages;
      loadPdfOutline();
    } else {
      if (state.pdfDoc) { try { await state.pdfDoc.destroy(); } catch {} state.pdfDoc = null; }
      let buf = arrayBuffer;
      if (!buf && streamUrl) {
        const resp = await fetch(streamUrl);
        if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
        buf = await resp.arrayBuffer();
      }
      const parsed =
        docType === 'docx'
          ? await parseDocxBytes(buf)
          : docType === 'epub'
            ? await parseEpubBytes(buf)
            : docType === 'html'
              ? parseHtmlBytes(buf)
              : docType === 'md'
                ? parseMarkdownBytes(buf)
                : parseTxtBytes(buf);
      state.richPages = parsed.pages || [];
      state.totalPages = Math.max(1, state.richPages.length);
      state.outlineItems = parsed.outline || [];
      renderOutlineList();
      if (docType === 'html') {
        resetHtmlLiveFrame();
        if (streamUrl) {
          state.livePreviewUrl = streamUrl;
        } else if (buf) {
          state.liveBlobUrl = URL.createObjectURL(new Blob([buf], { type: 'text/html;charset=utf-8' }));
          state.livePreviewUrl = state.liveBlobUrl;
        }
      } else {
        resetHtmlLiveFrame();
        state.livePreviewUrl = '';
      }
    }

    state.mode = 'doc';
    state.docType = docType;
    if (docType === 'pdf') {
      resetHtmlLiveFrame();
      state.livePreviewUrl = '';
    }
    state.docId = meta.docId;
    state.fileName = meta.fileName;
    state.uri = meta.uri || '';
    state.fileSize = meta.fileSize || (arrayBuffer ? arrayBuffer.byteLength : 0);
    state.fileMtimeMs = meta.fileMtimeMs || Date.now();
    state.collectionId = existing?.collectionId ?? meta.collectionId ?? (state.activeCollectionId.startsWith('col_') ? state.activeCollectionId : '');
    state.completed = Boolean(existing?.completed);
    state.pageTextCache.clear();
    state.fitWidth = true;
    state.bookmarks = getDocBookmarks(state.docId);
    renderBookmarksList();

    els.emptyState.classList.add('hidden');
    els.workspace.classList.remove('hidden');
    setReadingChromeVisible(true);
    els.fileBadge.textContent = stripDocExt(meta.fileName);
    // For interactive HTML dashboards & flowcharts, default to live original view on phones too!
    applyViewMode(window.innerWidth >= 860 ? 'split' : docType === 'html' ? 'original' : 'reflow');

    await openPage(resumePage, { resetSentence: true, initialSentenceIndex: resumeSent, autoPlay });
    scanDocStatsInBackground();
    reloadBookshelfData();

    if (!autoPlay && (resumePage > 1 || resumeSent > 0)) {
      showToast(`已续接上次进度：第 ${resumePage} 页第 ${resumeSent + 1} 句`);
    }
  } catch (err) {
    console.error(err);
    showToast('文档打开失败：可能文件已移动或格式损坏', 3500);
  }
}

async function openDocumentFromBuffer(arrayBuffer, meta, opts = {}) {
  return openDocumentSource({ arrayBuffer }, meta, opts);
}

async function openNativeUriDocument(meta, { autoPlay = false } = {}) {
  const prep = await BackgroundReader.prepareDocumentUrl({
    uri: meta.uri,
    fileName: meta.fileName || 'document',
    treeUri: meta.treeUri || '',
    relDir: meta.relDir || '',
  });
  if (!prep?.url) throw new Error('无法准备流式文件地址');
  const mergedMeta = {
    ...meta,
    fileSize: meta.fileSize || prep.size || 0,
  };
  await openDocumentSource({ streamUrl: prep.url }, mergedMeta, { autoPlay });
}

async function openBookFromHistory(item, { autoPlay = false } = {}) {
  if (!item.uri) {
    showToast('未找到文档路径，请重新选择该文档');
    return;
  }
  if (!isNativeAndroid) {
    showToast('请在安卓手机/平板安装包中使用本地持久化文件读取');
    return;
  }
  try {
    await openNativeUriDocument(item, { autoPlay });
  } catch {
    showToast('无法读取该文件（可能已被移动或权限失效），请重新选择导入', 3800);
  }
}

async function pickSingleDocument() {
  if (!isNativeAndroid) {
    els.webFileInput.click();
    return;
  }
  try {
    const res = await BackgroundReader.pickDocument();
    if (res.cancelled) return;
    const docType = getDocTypeByName(res.fileName);
    if (!docType) {
      showToast('暂不支持此格式，请选择 PDF、HTML、EPUB、Word(.docx)、Markdown(.md) 或 TXT', 3500);
      return;
    }
    const docId = computeDocId(res.fileName, res.fileSize || 0);
    await openNativeUriDocument({
      docId,
      fileName: res.fileName,
      uri: res.uri,
      docType,
      fileSize: res.fileSize || 0,
      fileMtimeMs: res.mtimeMs || Date.now(),
    });
  } catch {
    showToast('选择文档失败');
  }
}

async function pickFolderAndImport() {
  if (!isNativeAndroid) {
    showToast('文件夹批量导入需在安卓 App 中使用');
    return;
  }
  try {
    const res = await BackgroundReader.pickFolder();
    if (res.cancelled) return;
    if (!res.files || res.files.length === 0) {
      showToast('所选文件夹中没有找到 PDF / Word / MD / TXT 文档', 3500);
      return;
    }
    state.pendingFolderScan = res;
    els.importFolderSummary.textContent = `在「${res.folderName}」中找到 ${res.files.length} 本支持文档（分布在 ${res.groups.length} 个文件夹）。`;
    els.importGroupsPreview.innerHTML = '';
    for (const g of res.groups.slice(0, 12)) {
      const sp = document.createElement('span');
      sp.textContent = `${g.name} (${g.count})`;
      els.importGroupsPreview.appendChild(sp);
    }
    els.importNewColName.value = res.folderName;
    els.importExistingColSelect.innerHTML = '';
    if (state.collections.length > 0) {
      els.importExistingColRow.classList.remove('hidden');
      for (const c of state.collections) {
        const opt = document.createElement('option');
        opt.value = c.id;
        opt.textContent = c.name;
        els.importExistingColSelect.appendChild(opt);
      }
    } else {
      els.importExistingColRow.classList.add('hidden');
    }
    const defMode = res.groups.length > 1 ? 'by-folder' : 'single';
    document.querySelectorAll('input[name="importMode"]').forEach((r) => (r.checked = r.value === defMode));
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

function confirmFolderImport() {
  const scan = state.pendingFolderScan;
  if (!scan) return;
  const mode = document.querySelector('input[name="importMode"]:checked')?.value || 'by-folder';
  const collections = loadCollections();
  let fixedColId = '';
  if (mode === 'single') {
    const t = document.querySelector('input[name="singleTargetType"]:checked')?.value || 'new';
    if (t === 'existing' && els.importExistingColSelect.value) {
      fixedColId = els.importExistingColSelect.value;
    } else {
      fixedColId = ensureCollectionByName(collections, els.importNewColName.value.trim() || scan.folderName).id;
    }
  }
  const now = Date.now();
  for (let i = 0; i < scan.files.length; i++) {
    const f = scan.files[i];
    const colId = mode === 'by-folder' ? ensureCollectionByName(collections, f.folderGroupName).id : fixedColId;
    upsertHistoryItem({
      docId: computeDocId(f.fileName, f.fileSize || 0),
      fileName: f.fileName,
      uri: f.uri,
      treeUri: f.treeUri || scan.treeUri || '',
      relDir: f.relDir || '',
      docType: getDocTypeByName(f.fileName),
      fileSize: f.fileSize || 0,
      fileMtimeMs: f.mtimeMs || 0,
      collectionId: colId,
      addedAt: now - i,
      lastOpenedAt: 0,
    });
  }
  saveCollections(collections);
  els.importFolderModal.classList.add('hidden');
  state.pendingFolderScan = null;
  if (fixedColId) state.activeCollectionId = fixedColId;
  reloadBookshelfData();
  showToast(`已成功导入 ${scan.files.length} 本本地文档`);
}

// ================= Playlist, Outline, Search, Bookmarks, Sleep =================
function getCurrentBookPlaylist() {
  if (state.mode !== 'doc' || !state.docId) return [];
  const scope = state.collectionId || state.activeCollectionId || '__all__';
  const list = getFilteredSortedBooks(scope, true);
  return list.some((b) => b.docId === state.docId) ? list : sortBooksList(state.historyItems);
}

function updateBookSwitchButtons() {
  const list = getCurrentBookPlaylist();
  const idx = list.findIndex((b) => b.docId === state.docId);
  const show = state.mode === 'doc' && list.length > 1 && idx >= 0;
  els.prevBookBtn.classList.toggle('hidden', !show);
  els.nextBookBtn.classList.toggle('hidden', !show);
  if (!show) return;
  els.prevBookBtn.disabled = idx <= 0;
  els.nextBookBtn.disabled = idx >= list.length - 1;
}

async function switchAdjacentBook(delta, { autoPlay = false } = {}) {
  const list = getCurrentBookPlaylist();
  const idx = list.findIndex((b) => b.docId === state.docId);
  const target = list[idx + delta];
  if (!target) return;
  saveCurrentProgress();
  await openBookFromHistory(target, { autoPlay });
}

function setDrawerOpen(open, tab = null) {
  state.drawerOpen = open;
  els.sideDrawer.classList.toggle('hidden', !open);
  els.drawerBackdrop.classList.toggle('hidden', !open);
  if (tab) {
    state.drawerTab = tab;
    els.drawerTabs.forEach((b) => b.classList.toggle('active', b.dataset.tab === tab));
    els.drawerTabOutline.classList.toggle('hidden', tab !== 'outline');
    els.drawerTabSearch.classList.toggle('hidden', tab !== 'search');
    els.drawerTabBookmarks.classList.toggle('hidden', tab !== 'bookmarks');
  }
}

async function loadPdfOutline() {
  state.outlineItems = [];
  if (!state.pdfDoc) return renderOutlineList();
  try {
    const raw = await state.pdfDoc.getOutline();
    if (!raw?.length) return renderOutlineList();
    const flat = [];
    async function walk(nodes, level) {
      for (const n of nodes) {
        let p = null;
        try {
          const dest = typeof n.dest === 'string' ? await state.pdfDoc.getDestination(n.dest) : n.dest;
          if (Array.isArray(dest) && dest[0]) {
            p = typeof dest[0] === 'number' ? dest[0] + 1 : (await state.pdfDoc.getPageIndex(dest[0])) + 1;
          }
        } catch {}
        flat.push({ title: (n.title || '章节').trim(), page: p, level });
        if (n.items?.length && flat.length < 1000) await walk(n.items, Math.min(level + 1, 3));
      }
    }
    await walk(raw, 0);
    state.outlineItems = flat;
  } catch {}
  renderOutlineList();
}

function renderOutlineList() {
  els.outlineList.innerHTML = '';
  if (!state.outlineItems.length) {
    els.outlineList.innerHTML = '<div class="drawer-empty">当前文档无自带章节目录，可使用「搜索」快速定位。</div>';
    return;
  }
  const frag = document.createDocumentFragment();
  for (const it of state.outlineItems) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'outline-item';
    btn.style.paddingLeft = `${10 + it.level * 12}px`;
    btn.innerHTML = `<span>${it.title}</span><span class="outline-page">${it.page || ''}</span>`;
    btn.addEventListener('click', async () => {
      if (it.page) {
        await stopReading(true);
        await openPage(it.page);
        setDrawerOpen(false);
      }
    });
    frag.appendChild(btn);
  }
  els.outlineList.appendChild(frag);
  highlightActiveOutline();
}

function highlightActiveOutline() {
  let active = -1;
  state.outlineItems.forEach((it, i) => { if (it.page && it.page <= state.currentPage) active = i; });
  els.outlineList.querySelectorAll('.outline-item').forEach((el, i) => el.classList.toggle('active', i === active));
}

async function runSearch() {
  const q = els.searchInput.value.trim();
  const token = ++state.searchToken;
  els.searchResults.innerHTML = '';
  if (!q || state.mode === 'empty') return;
  const qLow = q.toLowerCase();
  let hits = 0;
  els.searchMeta.textContent = `搜索中 (0/${state.totalPages})...`;
  for (let p = 1; p <= state.totalPages; p++) {
    if (token !== state.searchToken) return;
    let txt = '';
    if (state.mode === 'demo') txt = state.demoPages[p - 1].join(' ');
    else if (state.docType !== 'pdf') txt = (state.richPages[p - 1]?.paragraphs || []).map((x) => x.text).join(' ');
    else if (state.pdfDoc) {
      try {
        const page = await state.pdfDoc.getPage(p);
        txt = ((await page.getTextContent()).items || []).map((x) => x.str || '').join('');
        if (p !== state.currentPage && page.cleanup) page.cleanup();
      } catch {}
    }
    const pos = txt.toLowerCase().indexOf(qLow);
    if (pos !== -1) {
      hits += 1;
      const sn = txt.slice(Math.max(0, pos - 20), Math.min(txt.length, pos + q.length + 36));
      const div = document.createElement('div');
      div.className = 'search-hit';
      div.innerHTML = `<div class="search-hit-head">第 ${p} 页</div><div class="search-hit-text">${sn}</div>`;
      div.addEventListener('click', async () => {
        await stopReading(false);
        await openPage(p);
        setDrawerOpen(false);
      });
      els.searchResults.appendChild(div);
    }
    if (p % 10 === 0 || p === state.totalPages) {
      els.searchMeta.textContent = p < state.totalPages ? `搜索中 (${p}/${state.totalPages}) · ${hits} 处` : `共找到 ${hits} 处匹配`;
      await new Promise((r) => setTimeout(r, 0));
    }
    if (hits >= 150) break;
  }
  if (hits === 0) els.searchResults.innerHTML = '<div class="drawer-empty">未找到匹配内容</div>';
}

function renderBookmarksList() {
  const count = state.bookmarks.length;
  els.bookmarksSummary.textContent = `${count} 条摘录`;
  els.copyBookmarksBtn.disabled = count === 0;
  els.tabBookmarkCount.textContent = String(count);
  els.tabBookmarkCount.classList.toggle('hidden', count === 0);
  els.drawerBookmarkCount.textContent = String(count);
  els.drawerBookmarkCount.classList.toggle('hidden', count === 0);
  els.bookmarksList.innerHTML = '';
  if (!count) {
    els.bookmarksList.innerHTML = '<div class="drawer-empty">点击句子右侧 ☆ 即可收藏书签。</div>';
    return;
  }
  for (const bm of state.bookmarks) {
    const card = document.createElement('div');
    card.className = 'bookmark-card';
    card.innerHTML = `<div class="bookmark-card-head"><span>第 ${bm.page} 页 · 第 ${bm.sentenceIndex + 1} 句</span><button class="bookmark-del" type="button">✕</button></div><div class="bookmark-card-text">${bm.text}</div>`;
    card.querySelector('.bookmark-del').addEventListener('click', (e) => {
      e.stopPropagation();
      state.bookmarks = deleteDocBookmark(state.docId, bm.id);
      renderBookmarksList();
      renderSentencesList(getCurrentPageData());
    });
    card.addEventListener('click', async () => {
      await stopReading(false);
      await openPage(bm.page, { resetSentence: false, initialSentenceIndex: bm.sentenceIndex });
      setDrawerOpen(false);
    });
    els.bookmarksList.appendChild(card);
  }
}

function setSleepTimer(opt) {
  clearInterval(state.sleepInterval);
  state.sleepInterval = null;
  state.sleepMode = 'off';
  state.sleepEndAt = 0;
  if (opt === 'page') {
    state.sleepMode = 'page';
    showToast('读完当前页后停止');
  } else if (opt !== 'off') {
    const m = Number(opt);
    state.sleepMode = 'minutes';
    state.sleepEndAt = Date.now() + m * 60 * 1000;
    state.sleepInterval = setInterval(async () => {
      if (Date.now() >= state.sleepEndAt) {
        clearInterval(state.sleepInterval);
        state.sleepMode = 'off';
        updateSleepTimerUI();
        await stopReading(false);
        saveCurrentProgress();
        showToast('定时已到，已自动停止朗读');
      } else {
        updateSleepTimerUI();
      }
    }, 1000);
    showToast(`${m} 分钟后自动停止`);
  }
  updateSleepTimerUI();
}

function updateSleepTimerUI() {
  if (state.sleepMode === 'off') {
    els.sleepTimerBtn.classList.remove('active');
    els.sleepTimerLabel.textContent = '定时';
  } else if (state.sleepMode === 'page') {
    els.sleepTimerBtn.classList.add('active');
    els.sleepTimerLabel.textContent = '本页停';
  } else {
    const sec = Math.max(0, Math.ceil((state.sleepEndAt - Date.now()) / 1000));
    els.sleepTimerBtn.classList.add('active');
    els.sleepTimerLabel.textContent = `${String(Math.floor(sec / 60)).padStart(2, '0')}:${String(sec % 60).padStart(2, '0')}`;
  }
}

function syncEngineTabsUI() {
  els.engineEdgeBtn.classList.toggle('active', state.engine === 'edge');
  els.engineOfflineBtn.classList.toggle('active', state.engine === 'offline');
}

function openCollectionModal(mode, colId = '') {
  state.collectionModalCtx = { mode, colId };
  els.collectionModalTitle.textContent = mode === 'rename' ? '重命名合集' : '新建书架合集';
  els.collectionNameInput.value = mode === 'rename' ? state.collections.find((c) => c.id === colId)?.name || '' : '';
  els.collectionModal.classList.remove('hidden');
  setTimeout(() => els.collectionNameInput.focus(), 50);
}

function openMoveCollectionModal(docIds, labelText) {
  els.moveColBookName.textContent =
    docIds.length > 1 ? `将已选的 ${docIds.length} 本书移至：` : `将「${labelText}」移至：`;
  els.moveColOptions.innerHTML = '';
  const opts = [{ id: '', name: '未分组（全部书架）' }, ...state.collections.map((c) => ({ id: c.id, name: c.name }))];
  for (const o of opts) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'move-col-item';
    btn.textContent = o.name;
    btn.addEventListener('click', () => {
      const list = loadHistory();
      const set = new Set(docIds);
      for (const it of list) if (set.has(it.docId)) it.collectionId = o.id;
      saveHistory(list);
      state.selectedDocIds.clear();
      els.moveCollectionModal.classList.add('hidden');
      reloadBookshelfData();
      if (state.batchMode) updateBatchBarUI();
      showToast(`已移至「${o.name}」`);
    });
    els.moveColOptions.appendChild(btn);
  }
  els.moveCollectionModal.classList.remove('hidden');
}

// ================= Pron Dict, A-B Loop & LAN Sync Helpers =================
function updatePronDictUI() {
  const count = (state.pronunciationDict || []).filter((r) => r.enabled !== false && r.from && r.to).length;
  if (els.pronDictSheetCount) els.pronDictSheetCount.textContent = `${count} 条 →`;
}

function renderPronDictList() {
  els.pronDictList.innerHTML = '';
  if (!state.pronunciationDict.length) {
    els.pronDictList.innerHTML = '<div class="drawer-empty">暂无替读规则，在上方输入原文与替读发音添加。</div>';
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
      persistPrefs();
      updatePronDictUI();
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
      persistPrefs();
      updatePronDictUI();
      renderPronDictList();
    });
    row.append(main, del);
    frag.appendChild(row);
  });
  els.pronDictList.appendChild(frag);
}

function syncLoopStateToNative() {
  let label = '关闭 →';
  if (state.loopMode === 'single') label = state.loopTargetCount > 0 ? `单句×${state.loopTargetCount}` : '单句∞';
  else if (state.loopMode === 'ab') label = state.loopB >= state.loopA ? `A-B${state.loopTargetCount > 0 ? `×${state.loopTargetCount}` : '∞'}` : '待设B';
  if (els.loopSheetVal) els.loopSheetVal.textContent = label;
  highlightActiveSentence(false);
  if (isNativeAndroid) {
    BackgroundReader.setLoopMode({
      mode: state.loopMode,
      startId: state.loopA,
      endId: state.loopB,
      targetCount: state.loopTargetCount,
    }).catch(() => {});
  }
}

function parseLanCode(raw) {
  const s = String(raw || '').trim();
  if (!s) return null;
  try {
    if (/^https?:\/\//i.test(s) || /^docvoicereader:\/\//i.test(s)) {
      const u = new URL(s);
      const host = u.searchParams.get('host') || u.host;
      const token = u.searchParams.get('token') || '';
      if (host && token) return { host, token };
    }
  } catch {}
  const parts = s.replace(/^https?:\/\//i, '').split('/');
  if (parts.length >= 2 && parts[0].includes(':') && parts[1]) {
    return { host: parts[0], token: parts[1].split('?')[0] };
  }
  return null;
}

function mergeLanManifestLocally(manifest) {
  const cols = loadCollections();
  for (const c of manifest.collections || []) {
    if (c?.id && c?.name && !cols.some((x) => x.id === c.id)) {
      cols.push({ id: c.id, name: c.name, createdAt: c.createdAt || Date.now() });
    }
  }
  saveCollections(cols);

  const hist = loadHistory();
  let updatedCount = 0;
  for (const pcBook of manifest.books || []) {
    const idx = hist.findIndex(
      (h) =>
        h.docId === pcBook.docId ||
        (String(h.fileName || '').toLowerCase() === String(pcBook.fileName || '').toLowerCase() &&
          (!h.fileSize || !pcBook.fileSize || Number(h.fileSize) === Number(pcBook.fileSize)))
    );
    if (idx >= 0 && (pcBook.lastOpenedAt || 0) > (hist[idx].lastOpenedAt || 0)) {
      hist[idx] = {
        ...hist[idx],
        currentPage: pcBook.currentPage || hist[idx].currentPage,
        sentenceIndex: pcBook.sentenceIndex ?? hist[idx].sentenceIndex,
        sentencePreview: pcBook.sentencePreview || hist[idx].sentencePreview,
        totalPages: pcBook.totalPages || hist[idx].totalPages,
        completed: typeof pcBook.completed === 'boolean' ? pcBook.completed : hist[idx].completed,
        collectionId: pcBook.collectionId || hist[idx].collectionId,
        lastOpenedAt: pcBook.lastOpenedAt,
      };
      updatedCount += 1;
    }
  }
  if (updatedCount > 0) saveHistory(hist);

  const bmMap = loadBookmarksMap();
  for (const [docId, list] of Object.entries(manifest.bookmarks || {})) {
    if (!Array.isArray(list)) continue;
    const cur = Array.isArray(bmMap[docId]) ? bmMap[docId] : [];
    for (const b of list) {
      if (!cur.some((x) => x.page === b.page && x.sentenceIndex === b.sentenceIndex)) cur.push(b);
    }
    bmMap[docId] = cur;
  }
  saveBookmarksMap(bmMap);

  if (Array.isArray(manifest.pronunciationDict) && manifest.pronunciationDict.length > 0) {
    const byFrom = new Map((state.pronunciationDict || []).map((r) => [r.from, r]));
    for (const r of manifest.pronunciationDict) {
      if (r?.from && r?.to && !byFrom.has(r.from)) byFrom.set(r.from, r);
    }
    state.pronunciationDict = Array.from(byFrom.values());
    persistPrefs();
    updatePronDictUI();
  }
  reloadBookshelfData();
  return updatedCount;
}

async function pushLocalProgressToPc(host, token) {
  const res = await fetch(`http://${host}/lan/push-progress?token=${encodeURIComponent(token)}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      history: loadHistory(),
      collections: loadCollections(),
      bookmarks: loadBookmarksMap(),
      pronunciationDict: state.pronunciationDict,
    }),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

async function connectLanServer(rawCode) {
  const parsed = parseLanCode(rawCode);
  if (!parsed) {
    showToast('短码格式不对，应类似 192.168.1.5:54321/a1b2c3d4', 3200);
    return;
  }
  state.lastLanCode = `${parsed.host}/${parsed.token}`;
  persistPrefs();
  els.lanSyncStatus.textContent = '正在连接电脑端...';
  els.lanBookList.innerHTML = '';
  try {
    const res = await fetch(`http://${parsed.host}/lan/manifest?token=${encodeURIComponent(parsed.token)}`);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const manifest = await res.json();
    state.lanSession = { host: parsed.host, token: parsed.token, manifest };

    const downloadable = (manifest.books || []).filter((b) => b.fileExists && b.downloadUrl);
    const localHist = loadHistory();
    els.lanSyncStatus.textContent = `已连接电脑！电脑书架共 ${downloadable.length} 本可传文档。`;
    els.lanPushOnlyBtn.classList.remove('hidden');
    els.lanPullSelectedBtn.classList.toggle('hidden', downloadable.length === 0);

    const frag = document.createDocumentFragment();
    for (const b of downloadable) {
      const alreadyOnPhone = localHist.some(
        (h) => String(h.fileName || '').toLowerCase() === String(b.fileName || '').toLowerCase() && h.uri
      );
      const row = document.createElement('label');
      row.className = 'dict-row';
      const cb = document.createElement('input');
      cb.type = 'checkbox';
      cb.className = 'lan-book-cb';
      cb.value = b.docId;
      cb.checked = !alreadyOnPhone;
      const info = document.createElement('span');
      info.className = 'dict-row-main';
      const sizeMb = b.fileSize > 0 ? `${(b.fileSize / 1024 / 1024).toFixed(1)}MB` : '';
      info.textContent = `${b.fileName}${sizeMb ? ` (${sizeMb})` : ''}${alreadyOnPhone ? ' · 手机已有' : ''}`;
      row.append(cb, info);
      frag.appendChild(row);
    }
    els.lanBookList.appendChild(frag);
  } catch {
    els.lanSyncStatus.textContent = '连接失败：请确认电脑和手机在同一 Wi-Fi，且电脑端同步弹窗未关闭。';
  }
}

// ================= Event Bindings & Init =================
function bindEvents() {
  els.backHomeBtn.addEventListener('click', goBackHome);
  els.openFileBtn.addEventListener('click', pickSingleDocument);
  els.importFolderBtn.addEventListener('click', pickFolderAndImport);
  els.webFileInput.addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const buf = await file.arrayBuffer();
    await openDocumentFromBuffer(buf, {
      docId: computeDocId(file.name, file.size),
      fileName: file.name,
      docType: getDocTypeByName(file.name),
      fileSize: file.size,
      fileMtimeMs: file.lastModified,
    });
    e.target.value = '';
  });

  els.loadDemoBtn.addEventListener('click', async () => {
    await stopReading(true);
    state.mode = 'demo';
    state.docType = 'demo';
    state.docId = '';
    state.fileName = '示例演示文档';
    state.totalPages = state.demoPages.length;
    state.pageTextCache.clear();
    state.outlineItems = [];
    state.bookmarks = [];
    els.emptyState.classList.add('hidden');
    els.workspace.classList.remove('hidden');
    setReadingChromeVisible(true);
    els.fileBadge.textContent = '示例试听';
    applyViewMode(window.innerWidth >= 860 ? 'split' : 'reflow');
    renderOutlineList();
    renderBookmarksList();
    await openPage(1);
    scanDocStatsInBackground();
  });

  els.viewModeToggleBtn.addEventListener('click', cycleViewMode);
  els.prevBookBtn.addEventListener('click', () => switchAdjacentBook(-1));
  els.nextBookBtn.addEventListener('click', () => switchAdjacentBook(1));

  els.fontDecBtn?.addEventListener('click', () => applyReflowFontSize(state.reflowFontSize - 1));
  els.fontIncBtn?.addEventListener('click', () => applyReflowFontSize(state.reflowFontSize + 1));
  els.fontDecSheetBtn?.addEventListener('click', () => applyReflowFontSize(state.reflowFontSize - 1));
  els.fontIncSheetBtn?.addEventListener('click', () => applyReflowFontSize(state.reflowFontSize + 1));

  els.toggleDrawerBtn.addEventListener('click', () => setDrawerOpen(!state.drawerOpen));
  els.closeDrawerBtn.addEventListener('click', () => setDrawerOpen(false));
  els.drawerBackdrop.addEventListener('click', () => setDrawerOpen(false));
  els.drawerTabs.forEach((b) => b.addEventListener('click', () => setDrawerOpen(true, b.dataset.tab)));
  els.searchRunBtn.addEventListener('click', runSearch);
  els.searchInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') runSearch(); });
  els.copyBookmarksBtn.addEventListener('click', async () => {
    const md = state.bookmarks.map((b) => `- [第${b.page}页] ${b.text}`).join('\n');
    try { await navigator.clipboard.writeText(md); showToast('已复制书签摘录笔记'); } catch { showToast('复制失败'); }
  });

  // 3-way theme cycle: Light -> Sepia (eye-care paper) -> Dark
  els.themeBtn.addEventListener('click', () => {
    const cur = document.documentElement.dataset.theme || 'light';
    const next = cur === 'light' ? 'sepia' : cur === 'sepia' ? 'dark' : 'light';
    applyTheme(next);
    const label = next === 'sepia' ? '护眼纸质主题' : next === 'dark' ? '深色主题' : '浅色主题';
    showToast(`已切换：${label}`, 1500);
  });

  // Two-finger pinch-to-zoom on original PDF / rich preview pane
  let pinchStartDist = 0;
  let pinchStartZoom = 1.0;
  els.pdfCanvasWrap.addEventListener('touchstart', (e) => {
    if (e.touches.length === 2) {
      const dx = e.touches[0].clientX - e.touches[1].clientX;
      const dy = e.touches[0].clientY - e.touches[1].clientY;
      pinchStartDist = Math.hypot(dx, dy);
      pinchStartZoom = state.zoom || 1.0;
    }
  }, { passive: true });
  els.pdfCanvasWrap.addEventListener('touchend', (e) => {
    if (pinchStartDist > 0 && e.touches.length < 2) {
      pinchStartDist = 0;
      renderDocumentPage(state.currentPage);
    }
  }, { passive: true });
  els.pdfCanvasWrap.addEventListener('touchmove', (e) => {
    if (e.touches.length === 2 && pinchStartDist > 10) {
      const dx = e.touches[0].clientX - e.touches[1].clientX;
      const dy = e.touches[0].clientY - e.touches[1].clientY;
      const dist = Math.hypot(dx, dy);
      state.fitWidth = false;
      state.zoom = Math.max(0.5, Math.min(2.8, Math.round(pinchStartZoom * (dist / pinchStartDist) * 100) / 100));
      els.zoomLabel.textContent = `${Math.round(state.zoom * 100)}%`;
    }
  }, { passive: true });

  // Cross-device backup & restore (Phone <-> Tablet)
  els.backupModalBtn.addEventListener('click', () => els.backupModal.classList.remove('hidden'));
  els.closeBackupModalBtn.addEventListener('click', () => els.backupModal.classList.add('hidden'));
  els.backupModal.addEventListener('click', (e) => { if (e.target === els.backupModal) els.backupModal.classList.add('hidden'); });

  els.exportBackupBtn.addEventListener('click', async () => {
    const payload = JSON.stringify({
      version: 1,
      exportedAt: Date.now(),
      collections: loadCollections(),
      history: loadHistory(),
      bookmarks: JSON.parse(localStorage.getItem('dvr_android_bookmarks_v1') || '{}'),
    }, null, 2);
    if (isNativeAndroid) {
      try {
        const res = await BackgroundReader.exportBackupJson({ content: payload, fileName: '文档朗读进度备份.json' });
        if (!res.cancelled) showToast('进度备份已导出');
      } catch { showToast('导出失败'); }
    } else {
      const blob = new Blob([payload], { type: 'application/json' });
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = '文档朗读进度备份.json';
      a.click();
      showToast('进度备份已下载');
    }
    els.backupModal.classList.add('hidden');
  });

  els.importBackupBtn.addEventListener('click', async () => {
    if (!isNativeAndroid) return showToast('请在安卓 App 中使用导入恢复');
    try {
      const res = await BackgroundReader.importBackupJson();
      if (res.cancelled || !res.content) return;
      const parsed = JSON.parse(res.content);
      if (Array.isArray(parsed.collections)) {
        const cols = loadCollections();
        for (const c of parsed.collections) {
          if (c?.name && !cols.some((x) => x.id === c.id || x.name === c.name)) cols.push(c);
        }
        saveCollections(cols);
      }
      if (Array.isArray(parsed.history)) {
        const curList = loadHistory();
        for (const h of parsed.history) {
          const ex = curList.find((x) => x.docId === h.docId);
          if (ex) {
            if ((h.lastOpenedAt || 0) > (ex.lastOpenedAt || 0)) {
              ex.currentPage = h.currentPage;
              ex.sentenceIndex = h.sentenceIndex;
              ex.completed = h.completed;
              ex.collectionId = h.collectionId || ex.collectionId;
            }
          } else {
            curList.push(h);
          }
        }
        saveHistory(curList);
      }
      if (parsed.bookmarks && typeof parsed.bookmarks === 'object') {
        const curBm = JSON.parse(localStorage.getItem('dvr_android_bookmarks_v1') || '{}');
        localStorage.setItem('dvr_android_bookmarks_v1', JSON.stringify({ ...curBm, ...parsed.bookmarks }));
      }
      reloadBookshelfData();
      els.backupModal.classList.add('hidden');
      showToast('跨设备进度与书签已合并恢复');
    } catch {
      showToast('备份文件格式无效');
    }
  });

  // Page nav & zoom
  const goPrevPage = async () => { if (state.currentPage > 1) { await stopReading(true); await openPage(state.currentPage - 1); } };
  const goNextPage = async () => { if (state.currentPage < state.totalPages) { await stopReading(true); await openPage(state.currentPage + 1); } };
  els.prevPageBtn.addEventListener('click', goPrevPage);
  els.nextPageBtn.addEventListener('click', goNextPage);
  els.prevPageMobileBtn.addEventListener('click', goPrevPage);
  els.nextPageMobileBtn.addEventListener('click', goNextPage);
  els.pageInput.addEventListener('change', async () => {
    const p = Number(els.pageInput.value);
    if (p >= 1 && p <= state.totalPages) { await stopReading(true); await openPage(p); }
    else els.pageInput.value = state.currentPage;
  });
  els.zoomInBtn.addEventListener('click', () => { state.fitWidth = false; state.zoom = Math.min(2.5, state.zoom + 0.15); renderDocumentPage(state.currentPage); });
  els.zoomOutBtn.addEventListener('click', () => { state.fitWidth = false; state.zoom = Math.max(0.4, state.zoom - 0.15); renderDocumentPage(state.currentPage); });
  els.zoomFitBtn.addEventListener('click', () => { state.fitWidth = true; renderDocumentPage(state.currentPage); });

  // Playback buttons
  els.playPauseBtn.addEventListener('click', togglePlayPause);
  els.prevSentBtn.addEventListener('click', () => {
    const flat = getCurrentPageData().flat;
    let t = state.activeSentenceIndex - 1;
    while (t >= 0 && !getSpokenText(flat[t])) t -= 1;
    if (t >= 0) startReadingFromSentence(t);
    else if (state.currentPage > 1) openPage(state.currentPage - 1, { resetSentence: true, autoPlay: true });
  });
  els.nextSentBtn.addEventListener('click', () => {
    const flat = getCurrentPageData().flat;
    let t = state.activeSentenceIndex + 1;
    while (t < flat.length && !getSpokenText(flat[t])) t += 1;
    if (t < flat.length) startReadingFromSentence(t);
    else if (state.currentPage < state.totalPages) openPage(state.currentPage + 1, { resetSentence: true, autoPlay: true });
  });

  // Audio settings sheet
  els.openAudioSettingsBtn.addEventListener('click', () => els.audioSettingsModal.classList.remove('hidden'));
  els.closeAudioSettingsBtn.addEventListener('click', () => els.audioSettingsModal.classList.add('hidden'));
  els.audioSettingsModal.addEventListener('click', (e) => { if (e.target === els.audioSettingsModal) els.audioSettingsModal.classList.add('hidden'); });

  const onSpeedChange = async (val) => {
    state.speed = Math.round(Math.min(5.0, Math.max(0.5, Number(val))) * 100) / 100;
    updateQuickAudioPills();
    updateDurationUI();
    persistPrefs();
    if (isNativeAndroid && (state.isPlaying || state.isPaused)) {
      await BackgroundReader.setSpeed({ speed: state.speed });
    }
  };
  els.speedSlider.addEventListener('input', (e) => onSpeedChange(e.target.value));
  els.speedPresets.addEventListener('click', (e) => {
    const btn = e.target.closest('.speed-preset');
    if (btn) onSpeedChange(btn.dataset.speed);
  });

  const switchEngine = async (eng) => {
    if (state.engine === eng) return;
    const wasPlaying = state.isPlaying && !state.isPaused;
    const resumeIdx = state.activeSentenceIndex;
    state.engine = eng;
    syncEngineTabsUI();
    renderVoiceDropdown();
    persistPrefs();
    if (wasPlaying && resumeIdx >= 0) await startReadingFromSentence(resumeIdx);
  };
  els.engineEdgeBtn.addEventListener('click', () => switchEngine('edge'));
  els.engineOfflineBtn.addEventListener('click', () => switchEngine('offline'));
  els.voiceSelect.addEventListener('change', async (e) => {
    if (state.engine === 'edge') state.selectedEdgeVoice = e.target.value;
    else state.selectedOfflineVoice = e.target.value;
    updateQuickAudioPills();
    persistPrefs();
    if (state.isPlaying && !state.isPaused && state.activeSentenceIndex >= 0) {
      await startReadingFromSentence(state.activeSentenceIndex);
    }
  });
  els.autoNextPageToggle.addEventListener('change', () => { state.autoNextPage = els.autoNextPageToggle.checked; persistPrefs(); });
  els.autoNextBookToggle.addEventListener('change', () => { state.autoNextBook = els.autoNextBookToggle.checked; persistPrefs(); });

  // Filter modal
  els.filterModalBtn.addEventListener('click', () => els.filterModal.classList.remove('hidden'));
  els.closeFilterModalBtn.addEventListener('click', () => els.filterModal.classList.add('hidden'));
  els.filterModal.addEventListener('click', (e) => { if (e.target === els.filterModal) els.filterModal.classList.add('hidden'); });
  const onFilterToggle = () => {
    state.skipUrls = els.skipUrlsToggle.checked;
    state.skipHeaderFooter = els.skipHeaderFooterToggle.checked;
    state.skipMeta = els.skipMetaToggle.checked;
    state.skipCode = els.skipCodeToggle.checked;
    persistPrefs();
    if (state.mode !== 'empty') {
      renderSentencesList(getCurrentPageData());
      updateDurationUI();
    }
  };
  els.skipUrlsToggle.addEventListener('change', onFilterToggle);
  els.skipHeaderFooterToggle.addEventListener('change', onFilterToggle);
  els.skipMetaToggle.addEventListener('change', onFilterToggle);
  els.skipCodeToggle.addEventListener('change', onFilterToggle);
  els.smartJoinToggle.addEventListener('change', async () => {
    state.smartJoin = els.smartJoinToggle.checked;
    persistPrefs();
    if (state.mode !== 'empty') await openPage(state.currentPage, { resetSentence: false });
  });
  const syncAutoScroll = (checked) => {
    state.autoScroll = checked;
    if (els.autoScrollToggle) els.autoScrollToggle.checked = checked;
    if (els.autoScrollSheetToggle) els.autoScrollSheetToggle.checked = checked;
  };
  els.autoScrollToggle?.addEventListener('change', () => syncAutoScroll(els.autoScrollToggle.checked));
  els.autoScrollSheetToggle?.addEventListener('change', () => syncAutoScroll(els.autoScrollSheetToggle.checked));

  // Floating desktop lyrics subtitle toggle
  els.floatingSubtitleBtn.addEventListener('click', async () => {
    if (!isNativeAndroid) {
      showToast('桌面悬浮歌词字幕需在安卓手机/平板 App 中使用');
      return;
    }
    const nextEnabled = !state.floatingSubtitle;
    const curText =
      state.activeSentenceIndex >= 0
        ? getCurrentPageData().flat[state.activeSentenceIndex]?.text || ''
        : '';
    try {
      const res = await BackgroundReader.setFloatingSubtitle({
        enabled: nextEnabled,
        currentText: curText,
      });
      if (res?.needsPermission) {
        showToast('请开启「显示在其他应用上层」权限后，返回再点一次「词」即可开启字幕', 4500);
        return;
      }
      state.floatingSubtitle = Boolean(res?.enabled);
      els.floatingSubtitleBtn.classList.toggle('active', state.floatingSubtitle);
      showToast(state.floatingSubtitle ? '已开启桌面悬浮字幕（可按住上下拖动，轻点显示控制）' : '已关闭桌面悬浮字幕', 2600);
    } catch {
      showToast('切换桌面字幕失败');
    }
  });

  // Sleep modal
  els.sleepTimerBtn.addEventListener('click', () => els.sleepModal.classList.remove('hidden'));
  els.closeSleepModalBtn.addEventListener('click', () => els.sleepModal.classList.add('hidden'));
  els.sleepModal.addEventListener('click', (e) => { if (e.target === els.sleepModal) els.sleepModal.classList.add('hidden'); });
  els.sleepOptions.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-sleep]');
    if (!btn) return;
    setSleepTimer(btn.dataset.sleep);
    els.sleepModal.classList.add('hidden');
  });

  // Bookshelf search, sort, collections & batch actions
  els.shelfSearchInput.addEventListener('input', (e) => { state.shelfSearch = e.target.value; renderBookshelfGrid(); });
  els.unreadOnlyToggle.addEventListener('change', () => { state.unreadOnly = els.unreadOnlyToggle.checked; renderBookshelfGrid(); });
  els.shelfSortSelect.addEventListener('change', (e) => { state.shelfSort = e.target.value; persistPrefs(); renderBookshelfGrid(); });
  els.batchModeBtn.addEventListener('click', () => setBatchMode(!state.batchMode));
  els.batchExitBtn.addEventListener('click', () => setBatchMode(false));
  els.batchSelectAllBtn.addEventListener('click', () => {
    const vis = getFilteredSortedBooks();
    const allSel = vis.length > 0 && vis.every((i) => state.selectedDocIds.has(i.docId));
    for (const it of vis) { if (allSel) state.selectedDocIds.delete(it.docId); else state.selectedDocIds.add(it.docId); }
    updateBatchBarUI();
    renderBookshelfGrid();
  });
  els.batchMoveBtn.addEventListener('click', () => {
    const ids = Array.from(state.selectedDocIds);
    if (ids.length) openMoveCollectionModal(ids, '');
  });
  els.batchDeleteBtn.addEventListener('click', () => {
    const set = state.selectedDocIds;
    if (!set.size) return;
    const count = set.size;
    saveHistory(loadHistory().filter((x) => !set.has(x.docId)));
    state.selectedDocIds.clear();
    reloadBookshelfData();
    updateBatchBarUI();
    showToast(`已清除 ${count} 条书架记录（不删原文件）`);
  });

  // Collection & Import modals
  els.renameCollectionBtn.addEventListener('click', () => openCollectionModal('rename', state.activeCollectionId));
  els.deleteCollectionBtn.addEventListener('click', () => {
    const id = state.activeCollectionId;
    saveCollections(loadCollections().filter((c) => c.id !== id));
    const list = loadHistory();
    for (const it of list) if (it.collectionId === id) it.collectionId = '';
    saveHistory(list);
    state.activeCollectionId = '__all__';
    reloadBookshelfData();
    showToast('已解散合集（书籍进度已保留）');
  });
  els.closeColModalBtn.addEventListener('click', () => els.collectionModal.classList.add('hidden'));
  els.cancelColModalBtn.addEventListener('click', () => els.collectionModal.classList.add('hidden'));
  els.confirmColModalBtn.addEventListener('click', () => {
    const name = els.collectionNameInput.value.trim();
    if (!name) return showToast('请输入合集名称');
    const cols = loadCollections();
    if (state.collectionModalCtx.mode === 'rename') {
      const target = cols.find((c) => c.id === state.collectionModalCtx.colId);
      if (target) target.name = name;
    } else {
      const created = ensureCollectionByName(cols, name);
      state.activeCollectionId = created.id;
    }
    saveCollections(cols);
    els.collectionModal.classList.add('hidden');
    reloadBookshelfData();
  });

  els.closeMoveColBtn.addEventListener('click', () => els.moveCollectionModal.classList.add('hidden'));
  els.closeImportModalBtn.addEventListener('click', () => els.importFolderModal.classList.add('hidden'));
  els.cancelImportBtn.addEventListener('click', () => els.importFolderModal.classList.add('hidden'));
  els.confirmImportBtn.addEventListener('click', confirmFolderImport);
  document.querySelectorAll('input[name="importMode"]').forEach((r) => r.addEventListener('change', updateImportModalVisibility));

  // Wire new Android modals
  els.openPronDictBtn.addEventListener('click', () => {
    els.filterModal.classList.add('hidden');
    renderPronDictList();
    els.pronDictModal.classList.remove('hidden');
  });
  const closePron = () => els.pronDictModal.classList.add('hidden');
  els.closePronDictBtn.addEventListener('click', closePron);
  els.pronDoneBtn.addEventListener('click', closePron);
  els.pronDictModal.addEventListener('click', (e) => { if (e.target === els.pronDictModal) closePron(); });
  els.pronAddBtn.addEventListener('click', () => {
    const from = els.pronFromInput.value.trim();
    const to = els.pronToInput.value.trim();
    if (!from || !to) return showToast('请输入原文与替读发音');
    const idx = state.pronunciationDict.findIndex((r) => r.from.toLowerCase() === from.toLowerCase());
    if (idx >= 0) state.pronunciationDict[idx] = { from, to, enabled: true };
    else state.pronunciationDict.unshift({ from, to, enabled: true });
    els.pronFromInput.value = '';
    els.pronToInput.value = '';
    persistPrefs();
    updatePronDictUI();
    renderPronDictList();
    showToast(`已添加：${from} → ${to}`, 1600);
  });
  els.pronResetBtn.addEventListener('click', () => {
    state.pronunciationDict = DEFAULT_PRON_DICT.map((r) => ({ ...r }));
    persistPrefs();
    updatePronDictUI();
    renderPronDictList();
    showToast('已恢复常用预设', 1500);
  });

  els.openLoopModalBtn.addEventListener('click', () => {
    els.filterModal.classList.add('hidden');
    els.loopModal.classList.remove('hidden');
  });
  els.closeLoopModalBtn.addEventListener('click', () => els.loopModal.classList.add('hidden'));
  els.loopModal.addEventListener('click', (e) => { if (e.target === els.loopModal) els.loopModal.classList.add('hidden'); });
  els.loopOptions.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-loop]');
    if (!btn) return;
    const act = btn.dataset.loop;
    const curId = state.activeSentenceIndex >= 0 ? state.activeSentenceIndex : 0;
    if (act === 'off') {
      state.loopMode = 'off'; state.loopA = -1; state.loopB = -1; state.loopTargetCount = 0;
      showToast('已关闭循环复读', 1400);
    } else if (act === 'single-0' || act === 'single-3') {
      state.loopMode = 'single'; state.loopA = -1; state.loopB = -1; state.loopTargetCount = act === 'single-3' ? 3 : 0;
      showToast(act === 'single-3' ? '单句循环 3 遍（息屏有效）' : '单句无限循环（息屏有效）', 1800);
    } else if (act === 'set-a') {
      state.loopMode = 'ab'; state.loopA = curId; state.loopB = -1;
      showToast(`已设第 ${curId + 1} 句为 A 点，请再设 B 点`, 2200);
    } else if (act === 'set-b-0' || act === 'set-b-3') {
      const a = state.loopA >= 0 ? state.loopA : curId;
      state.loopMode = 'ab'; state.loopA = Math.min(a, curId); state.loopB = Math.max(a, curId);
      state.loopTargetCount = act === 'set-b-3' ? 3 : 0;
      showToast(`A-B 复读：第 ${state.loopA + 1}–${state.loopB + 1} 句（息屏有效）`, 2200);
    }
    syncLoopStateToNative();
    els.loopModal.classList.add('hidden');
  });

  // Android Export MP3 modal
  els.openExportMp3Btn.addEventListener('click', () => {
    els.filterModal.classList.add('hidden');
    if (state.mode === 'empty') return showToast('请先打开文档');
    els.mp3CurPage.textContent = String(state.currentPage);
    els.mp3TotalPages.textContent = String(state.totalPages);
    els.mp3StartPage.max = String(state.totalPages);
    els.mp3EndPage.max = String(state.totalPages);
    els.mp3StartPage.value = String(state.currentPage);
    els.mp3EndPage.value = String(Math.min(state.totalPages, state.currentPage + 4));
    els.mp3ProgressBox.classList.add('hidden');
    els.startExportMp3Btn.disabled = false;
    els.exportMp3Modal.classList.remove('hidden');
  });
  const closeMp3Modal = async () => {
    if (state.mp3Exporting && isNativeAndroid) {
      try { await BackgroundReader.cancelExportMp3(); } catch {}
    }
    state.mp3Exporting = false;
    els.exportMp3Modal.classList.add('hidden');
  };
  els.closeExportMp3Btn.addEventListener('click', closeMp3Modal);
  els.cancelExportMp3Btn.addEventListener('click', closeMp3Modal);
  els.startExportMp3Btn.addEventListener('click', async () => {
    if (!isNativeAndroid) return showToast('导出 MP3 需在安卓 App 中使用');
    const scope = document.querySelector('input[name="mp3Scope"]:checked')?.value || 'current';
    let sP = state.currentPage, eP = state.currentPage;
    if (scope === 'range') {
      sP = Math.max(1, Math.min(state.totalPages, Number(els.mp3StartPage.value) || 1));
      eP = Math.max(sP, Math.min(state.totalPages, Number(els.mp3EndPage.value) || sP));
    } else if (scope === 'all') {
      sP = 1; eP = state.totalPages;
    }
    els.startExportMp3Btn.disabled = true;
    els.mp3ProgressBox.classList.remove('hidden');
    els.mp3ProgressText.textContent = `正在提取第 ${sP}–${eP} 页文字...`;
    els.mp3ProgressPct.textContent = '0%';
    els.mp3ProgressFill.style.width = '0%';

    try {
      const segments = [];
      for (let p = sP; p <= eP; p++) {
        const data = await extractPageText(p);
        for (const item of data.flat) {
          const sp = getSpokenText(item);
          if (sp) segments.push(sp);
        }
      }
      if (!segments.length) {
        showToast('所选范围没有可朗读的文字');
        els.startExportMp3Btn.disabled = false;
        els.mp3ProgressBox.classList.add('hidden');
        return;
      }
      const baseName = stripDocExt(state.fileName) || 'doc-audio';
      const tag = sP === eP ? `p${sP}` : `p${sP}-${eP}`;
      const fileName = `${baseName}_${tag}_${Math.min(3, state.speed).toFixed(2)}x.mp3`;
      const res = await BackgroundReader.exportMp3({
        segments,
        fileName,
        voice: state.selectedEdgeVoice,
        speed: Math.min(3.0, state.speed),
      });
      if (res?.cancelled) {
        els.startExportMp3Btn.disabled = false;
        els.mp3ProgressBox.classList.add('hidden');
        return;
      }
      state.mp3Exporting = true;
      els.mp3ProgressText.textContent = `正在合成 (0/${res?.total || 1} 段)...`;
    } catch (err) {
      els.startExportMp3Btn.disabled = false;
      els.mp3ProgressBox.classList.add('hidden');
      showToast('启动导出失败：' + (err?.message || ''), 3200);
    }
  });

  // LAN Sync Modal bindings
  els.lanSyncBtn.addEventListener('click', () => {
    if (state.lastLanCode && !els.lanCodeInput.value) els.lanCodeInput.value = state.lastLanCode;
    els.lanSyncModal.classList.remove('hidden');
  });
  els.closeLanSyncBtn.addEventListener('click', () => els.lanSyncModal.classList.add('hidden'));
  els.lanSyncModal.addEventListener('click', (e) => { if (e.target === els.lanSyncModal) els.lanSyncModal.classList.add('hidden'); });
  els.lanConnectBtn.addEventListener('click', () => connectLanServer(els.lanCodeInput.value));
  els.lanPushOnlyBtn.addEventListener('click', async () => {
    if (!state.lanSession) return;
    try {
      const localMerged = mergeLanManifestLocally(state.lanSession.manifest);
      const pushRes = await pushLocalProgressToPc(state.lanSession.host, state.lanSession.token);
      showToast(`双向同步完成！手机更新 ${localMerged} 本，电脑更新 ${pushRes.mergedCount || 0} 本`, 3200);
    } catch {
      showToast('同步失败，请检查 Wi-Fi 连接');
    }
  });
  els.lanPullSelectedBtn.addEventListener('click', async () => {
    if (!state.lanSession) return;
    if (!isNativeAndroid) return showToast('拉取书籍需在安卓 App 中使用');
    const checkedIds = Array.from(els.lanBookList.querySelectorAll('.lan-book-cb:checked')).map((el) => el.value);
    if (!checkedIds.length) return showToast('请先勾选要拉取的文档');
    els.lanPullSelectedBtn.disabled = true;
    const pcBooks = state.lanSession.manifest.books || [];
    let okCount = 0;
    for (let i = 0; i < checkedIds.length; i++) {
      const b = pcBooks.find((x) => x.docId === checkedIds[i]);
      if (!b?.downloadUrl) continue;
      els.lanSyncStatus.textContent = `正在下载 (${i + 1}/${checkedIds.length})：${b.fileName}...`;
      try {
        const dl = await BackgroundReader.downloadLanFile({ url: b.downloadUrl, fileName: b.fileName });
        upsertHistoryItem({
          docId: b.docId,
          fileName: b.fileName,
          uri: dl.uri,
          docType: b.docType || getDocTypeByName(b.fileName),
          fileSize: dl.fileSize || b.fileSize,
          fileMtimeMs: dl.mtimeMs || Date.now(),
          collectionId: b.collectionId || '',
          totalPages: b.totalPages || 0,
          currentPage: b.currentPage || 1,
          sentenceIndex: b.sentenceIndex || 0,
          sentencePreview: b.sentencePreview || '',
          completed: Boolean(b.completed),
          addedAt: b.addedAt || Date.now(),
          lastOpenedAt: b.lastOpenedAt || Date.now(),
        });
        okCount += 1;
      } catch {}
    }
    mergeLanManifestLocally(state.lanSession.manifest);
    try { await pushLocalProgressToPc(state.lanSession.host, state.lanSession.token); } catch {}
    els.lanPullSelectedBtn.disabled = false;
    els.lanSyncStatus.textContent = `已拉取 ${okCount} 本书并完成进度同步！`;
    reloadBookshelfData();
    showToast(`成功拉取 ${okCount} 本书并同步了进度！`, 3000);
  });

  window.addEventListener('resize', () => {
    if (state.mode !== 'empty') applyViewMode(state.viewMode);
  });

  updatePronDictUI();
}

async function init() {
  const p = loadPrefs();
  if (typeof p.speed === 'number') state.speed = p.speed;
  if (p.engine === 'edge' || p.engine === 'offline') state.engine = p.engine;
  if (p.selectedEdgeVoice) state.selectedEdgeVoice = p.selectedEdgeVoice;
  if (p.selectedOfflineVoice) state.selectedOfflineVoice = p.selectedOfflineVoice;
  if (p.theme === 'dark' || p.theme === 'sepia') applyTheme(p.theme, false);
  if (typeof p.reflowFontSize === 'number') applyReflowFontSize(p.reflowFontSize, false);
  else applyReflowFontSize(16, false);
  if (typeof p.skipUrls === 'boolean') state.skipUrls = p.skipUrls;
  if (typeof p.skipHeaderFooter === 'boolean') state.skipHeaderFooter = p.skipHeaderFooter;
  if (typeof p.skipMeta === 'boolean') state.skipMeta = p.skipMeta;
  if (typeof p.skipCode === 'boolean') state.skipCode = p.skipCode;
  if (typeof p.smartJoin === 'boolean') state.smartJoin = p.smartJoin;
  if (typeof p.autoNextPage === 'boolean') state.autoNextPage = p.autoNextPage;
  if (typeof p.autoNextBook === 'boolean') state.autoNextBook = p.autoNextBook;
  if (typeof p.shelfSort === 'string') state.shelfSort = p.shelfSort;
  if (Array.isArray(p.pronunciationDict)) state.pronunciationDict = p.pronunciationDict;
  if (typeof p.lastLanCode === 'string') state.lastLanCode = p.lastLanCode;

  els.skipUrlsToggle.checked = state.skipUrls;
  els.skipHeaderFooterToggle.checked = state.skipHeaderFooter;
  els.skipMetaToggle.checked = state.skipMeta;
  els.skipCodeToggle.checked = state.skipCode;
  els.smartJoinToggle.checked = state.smartJoin;
  els.autoNextPageToggle.checked = state.autoNextPage;
  els.autoNextBookToggle.checked = state.autoNextBook;
  els.shelfSortSelect.value = state.shelfSort;

  syncEngineTabsUI();
  renderVoiceDropdown();
  bindEvents();
  reloadBookshelfData();
  await initNativeBridge();
  updatePlaybackUI();
}

init();
