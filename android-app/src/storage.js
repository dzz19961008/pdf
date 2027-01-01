/**
 * 本地持久化存储层（书架历史进度、合集分组、句级书签与用户偏好）
 * 存储在 App 本地 localStorage（轻量元数据），原文档通过 Android SAF 持久化 URI 读取，不复制占手机空间！
 */

const KEYS = {
  HISTORY: 'dvr_android_history_v1',
  COLLECTIONS: 'dvr_android_collections_v1',
  BOOKMARKS: 'dvr_android_bookmarks_v1',
  PREFS: 'dvr_android_prefs_v1',
};

function readJson(key, fallback) {
  try {
    const raw = localStorage.getItem(key);
    return raw ? JSON.parse(raw) : fallback;
  } catch {
    return fallback;
  }
}

function writeJson(key, data) {
  try {
    localStorage.setItem(key, JSON.stringify(data));
  } catch {
    // ignore quota error
  }
}

export function computeDocId(fileName, fileSize) {
  const input = `${String(fileName || '').toLowerCase()}|${Number(fileSize) || 0}`;
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b1;
  for (let i = 0; i < input.length; i++) {
    const c = input.charCodeAt(i);
    h1 ^= c;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= c + i;
    h2 = Math.imul(h2, 0x85ebca6b);
  }
  return `doc_${(h1 >>> 0).toString(16).padStart(8, '0')}${(h2 >>> 0).toString(16).padStart(8, '0')}`;
}

export function loadPrefs() {
  return readJson(KEYS.PREFS, {});
}

export function savePrefs(prefs) {
  writeJson(KEYS.PREFS, prefs);
}

export function loadCollections() {
  const list = readJson(KEYS.COLLECTIONS, []);
  return Array.isArray(list) ? list : [];
}

export function saveCollections(list) {
  writeJson(KEYS.COLLECTIONS, list);
}

export function ensureCollectionByName(collections, rawName) {
  const name = String(rawName || '').trim() || '未命名合集';
  const existing = collections.find((c) => c.name.toLowerCase() === name.toLowerCase());
  if (existing) return existing;
  const created = {
    id: `col_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
    name,
    createdAt: Date.now(),
  };
  collections.push(created);
  return created;
}

export function loadHistory() {
  const list = readJson(KEYS.HISTORY, []);
  return Array.isArray(list) ? list : [];
}

export function saveHistory(list) {
  writeJson(KEYS.HISTORY, list);
}

export function upsertHistoryItem(payload) {
  const list = loadHistory();
  const idx = list.findIndex((i) => i.docId === payload.docId);
  const existing = idx >= 0 ? list[idx] : {};

  const updated = {
    docId: payload.docId,
    fileName: payload.fileName || existing.fileName || '未命名文档',
    uri: payload.uri ?? existing.uri ?? '',
    treeUri: payload.treeUri ?? existing.treeUri ?? '',
    relDir: payload.relDir ?? existing.relDir ?? '',
    docType: payload.docType || existing.docType || 'pdf',
    fileSize: Number(payload.fileSize ?? existing.fileSize ?? 0),
    fileMtimeMs: Number(payload.fileMtimeMs ?? existing.fileMtimeMs ?? 0),
    collectionId:
      typeof payload.collectionId === 'string'
        ? payload.collectionId
        : existing.collectionId || '',
    completed:
      typeof payload.completed === 'boolean' ? payload.completed : Boolean(existing.completed),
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
    addedAt: Number(existing.addedAt || payload.addedAt || Date.now()),
    lastOpenedAt: Number(payload.lastOpenedAt || Date.now()),
  };

  if (idx >= 0) {
    list[idx] = updated;
  } else {
    list.unshift(updated);
  }
  saveHistory(list);
  return updated;
}

export function loadBookmarksMap() {
  const obj = readJson(KEYS.BOOKMARKS, {});
  return obj && typeof obj === 'object' && !Array.isArray(obj) ? obj : {};
}

export function saveBookmarksMap(map) {
  if (map && typeof map === 'object') writeJson(KEYS.BOOKMARKS, map);
}

export function getDocBookmarks(docId) {
  const map = loadBookmarksMap();
  return Array.isArray(map[docId]) ? map[docId] : [];
}

export function toggleDocBookmark(docId, { page, sentenceIndex, text }) {
  const map = loadBookmarksMap();
  const list = Array.isArray(map[docId]) ? map[docId] : [];
  const idx = list.findIndex((b) => b.page === page && b.sentenceIndex === sentenceIndex);
  let action = 'added';
  if (idx >= 0) {
    list.splice(idx, 1);
    action = 'removed';
  } else {
    list.push({
      id: `bm_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
      page,
      sentenceIndex,
      text: String(text || '').trim(),
      createdAt: Date.now(),
    });
    list.sort((a, b) => a.page - b.page || a.sentenceIndex - b.sentenceIndex);
  }
  map[docId] = list;
  writeJson(KEYS.BOOKMARKS, map);
  return { action, bookmarks: list };
}

export function deleteDocBookmark(docId, bookmarkId) {
  const map = loadBookmarksMap();
  const list = Array.isArray(map[docId]) ? map[docId] : [];
  map[docId] = list.filter((b) => b.id !== bookmarkId);
  writeJson(KEYS.BOOKMARKS, map);
  return map[docId];
}
