'use strict';

const tauri = window.__TAURI__;
const invoke = tauri?.core?.invoke;
const listen = tauri?.event?.listen;
const dialog = tauri?.dialog;
const convertFileSrc = tauri?.core?.convertFileSrc;

if (!invoke || !listen || !dialog || !convertFileSrc) {
  console.error('Tauri API is not available.');
}

// All viewer windows of one process hear a plain `listen`, whichever window the event was
// aimed at: going fullscreen or minimizing in one hid the title bar or paused the slideshow
// of the others, and a file dropped on one opened in all. Listen as this window only.
// (These scripts share one scope: a name used here must not exist in renderer.js.)
const ownWindowLabel = tauri?.webviewWindow?.getCurrentWebviewWindow?.()?.label;
const listenHere = (event, handler) =>
  listen(event, handler, ownWindowLabel ? { target: { kind: 'WebviewWindow', label: ownWindowLabel } } : undefined);

const IMAGE_FILTERS = [
  {
    name: 'Image Files',
    extensions: ['jpg', 'jpeg', 'png', 'gif', 'bmp', 'webp', 'svg', 'ico', 'avif', 'tif', 'tiff'],
  },
  { name: 'All Files', extensions: ['*'] },
];

// Converting a TIFF (read bytes -> UTIF decode -> RGBA -> canvas -> PNG blob)
// is expensive in both CPU and RAM, and slideshows / back-and-forth navigation
// revisit the same files repeatedly. Cache the resulting blob URLs in a small
// LRU so a revisit is a free Map hit instead of a full re-decode. The cache
// owns these URLs; revokeFileUrl below must not revoke a cached one, and
// eviction is the only place we revoke.
const TIFF_URL_CACHE_LIMIT = 12;
const tiffUrlCache = new Map(); // file URL -> objectURL (insertion order = LRU)

function rememberTiffUrl(fileUrl, url) {
  tiffUrlCache.set(fileUrl, url);
  while (tiffUrlCache.size > TIFF_URL_CACHE_LIMIT) {
    const oldest = tiffUrlCache.keys().next().value;
    const oldestUrl = tiffUrlCache.get(oldest);
    tiffUrlCache.delete(oldest);
    if (oldestUrl?.startsWith('blob:')) URL.revokeObjectURL(oldestUrl);
  }
}

// A file whose decode recently failed or timed out (see rememberTiffFailure
// below) is remembered so a slideshow/randomize loop revisiting one
// pathological TIFF doesn't pay a full TIFF_WORKER_TIMEOUT_MS wait on every
// single pass — it falls straight back to the file itself instead.
const TIFF_FAILURE_CACHE_LIMIT = 20;
const tiffFailureCache = new Set(); // file URL, insertion order = LRU

function rememberTiffFailure(fileUrl) {
  tiffFailureCache.delete(fileUrl);
  tiffFailureCache.add(fileUrl);
  while (tiffFailureCache.size > TIFF_FAILURE_CACHE_LIMIT) {
    tiffFailureCache.delete(tiffFailureCache.values().next().value);
  }
}

// Tauri's IPC serializes a Vec<u8> as a JSON array of numbers, which is much
// slower to encode/decode and larger on the wire than base64 for multi-MB
// image files. The Rust side sends/accepts base64 (see read_file_bytes /
// save_pasted_image_bytes); these convert to/from the Uint8Array the rest of
// this module works with.
function base64ToUint8Array(base64) {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function uint8ArrayToBase64(bytes) {
  const chunkSize = 0x8000;
  let binary = '';
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

// The actual UTIF decode (LZW/etc. decompression) is CPU-heavy and was
// blocking the main thread — large/uncompressed TIFFs would visibly freeze
// navigation. It runs in a worker instead; the worker is created lazily and
// reused, with requests multiplexed by id since messages could otherwise
// resolve out of order under fast navigation.
//
// The base64->bytes conversion stays here on the main thread (rather than
// inside the worker) specifically so the resulting ArrayBuffer can be
// *transferred* to the worker with zero copy (postMessage(msg, [buffer])) —
// sending the base64 string itself would force a full structured-clone of it
// first, costing main-thread time proportional to file size on every request.
//
// TIFF_WORKER_TIMEOUT_MS is generous, not the smallest value that "works",
// because it has to tell a genuinely hung worker apart from one still
// legitimately grinding through a very large/uncompressed file. renderer.js's
// startup watchdog file-load budget is deliberately kept larger than this
// value — see the comment there.
const TIFF_WORKER_TIMEOUT_MS = 20000;
// A single slow-but-alive request must not be treated as proof the worker is
// dead (see decodeTiffInWorker/resetTiffWorker below) — only escalate to a
// full reset once several requests in a row have gone unanswered.
const TIFF_WORKER_MAX_CONSECUTIVE_TIMEOUTS = 2;

let tiffWorker = null;
let tiffWorkerRequestId = 0;
const tiffWorkerPending = new Map();
let tiffWorkerConsecutiveTimeouts = 0;

// Tears the worker down and rejects every in-flight request. Used only for a
// genuine worker failure (a real 'error' event, or several consecutive
// requests going unanswered) — an individual request timing out on its own
// does NOT call this, so one slow file can't collaterally kill unrelated
// concurrent navigations (see decodeTiffInWorker).
function resetTiffWorker(error) {
  if (tiffWorker) {
    tiffWorker.terminate();
    tiffWorker = null;
  }
  tiffWorkerConsecutiveTimeouts = 0;
  for (const pending of tiffWorkerPending.values()) {
    clearTimeout(pending.timeoutId);
    pending.reject(error);
  }
  tiffWorkerPending.clear();
}

function getTiffWorker() {
  if (tiffWorker) return tiffWorker;
  tiffWorker = new Worker('tiff-worker.js');
  tiffWorker.onmessage = event => {
    const { id, width, height, rgba, error } = event.data;
    tiffWorkerConsecutiveTimeouts = 0; // the worker just proved it's alive
    const pending = tiffWorkerPending.get(id);
    if (!pending) return; // already timed out and rejected — ignore the late answer
    tiffWorkerPending.delete(id);
    clearTimeout(pending.timeoutId);
    if (error) pending.reject(new Error(error));
    else pending.resolve({ width, height, rgba });
  };
  tiffWorker.onerror = event => {
    resetTiffWorker(new Error(event.message || 'TIFF worker error'));
  };
  return tiffWorker;
}

function decodeTiffInWorker(buffer) {
  const worker = getTiffWorker();
  const id = ++tiffWorkerRequestId;
  return new Promise((resolve, reject) => {
    const timeoutId = setTimeout(() => {
      tiffWorkerPending.delete(id);
      reject(new Error('TIFF decode timed out.'));
      // No 'error' event fires for a worker that's merely slow/stuck rather
      // than crashed, so track consecutive silence ourselves — but don't
      // tear the worker down on the first one, since it may just be a
      // legitimately large file still in progress for a different request.
      tiffWorkerConsecutiveTimeouts++;
      if (tiffWorkerConsecutiveTimeouts >= TIFF_WORKER_MAX_CONSECUTIVE_TIMEOUTS) {
        resetTiffWorker(new Error('TIFF worker appears unresponsive.'));
      }
    }, TIFF_WORKER_TIMEOUT_MS);
    tiffWorkerPending.set(id, { resolve, reject, timeoutId });
    worker.postMessage({ id, buffer }, [buffer]);
  });
}

// In-flight requests keyed by file URL, so two concurrent callers for the
// same file (rapid double-navigation, or a slideshow looping back to a file
// still mid-decode) share one decode instead of each running the full
// pipeline and racing to overwrite tiffUrlCache — the loser's blob URL would
// otherwise never be revoked by anything and leak for the life of the app.
const tiffInFlight = new Map();

function canvasToPngBlob(canvas) {
  return new Promise((resolve, reject) => {
    canvas.toBlob(blob => {
      if (blob) resolve(blob);
      else reject(new Error('Failed to encode the image as PNG.'));
    }, 'image/png');
  });
}

// The image as this webview shows it. `crossOrigin`, or the canvas may not be read back.
async function renderToPngBytes(filePath) {
  const picture = new Image();
  picture.crossOrigin = 'anonymous';
  picture.src = await window.imageAPI.getFileUrl(filePath);
  await picture.decode();
  const canvas = document.createElement('canvas');
  canvas.width = picture.naturalWidth || 1024; // an SVG need not have a size of its own
  canvas.height = picture.naturalHeight || 1024;
  canvas.getContext('2d').drawImage(picture, 0, 0, canvas.width, canvas.height);
  return new Uint8Array(await (await canvasToPngBlob(canvas)).arrayBuffer());
}

async function decodeTiffToObjectUrl(filePath, fileUrl) {
  const base64 = await invoke('read_file_bytes', { filePath });
  const buffer = base64ToUint8Array(base64).buffer;

  let decoded;
  try {
    decoded = await decodeTiffInWorker(buffer);
  } catch {
    rememberTiffFailure(fileUrl);
    return fileUrl;
  }

  const canvas = document.createElement('canvas');
  canvas.width = decoded.width;
  canvas.height = decoded.height;
  const ctx = canvas.getContext('2d');
  ctx.putImageData(
    new ImageData(new Uint8ClampedArray(decoded.rgba), canvas.width, canvas.height),
    0,
    0
  );

  const url = URL.createObjectURL(await canvasToPngBlob(canvas));
  rememberTiffUrl(fileUrl, url);
  return url;
}

// `fileUrl` names the file as it is now (see getFileUrl), so an edited one is decoded again.
async function tiffToObjectUrl(filePath, fileUrl) {
  if (!window.UTIF) return fileUrl;

  const cached = tiffUrlCache.get(fileUrl);
  if (cached) {
    // Refresh recency so hot images survive eviction.
    tiffUrlCache.delete(fileUrl);
    tiffUrlCache.set(fileUrl, cached);
    return cached;
  }

  if (tiffFailureCache.has(fileUrl)) {
    return fileUrl;
  }

  const existing = tiffInFlight.get(fileUrl);
  if (existing) return existing;

  const promise = decodeTiffToObjectUrl(filePath, fileUrl).finally(() => {
    tiffInFlight.delete(fileUrl);
  });
  tiffInFlight.set(fileUrl, promise);
  return promise;
}

window.imageAPI = {
  openFile: async () => {
    const selected = await dialog.open({
      multiple: false,
      directory: false,
      filters: IMAGE_FILTERS,
    });
    return selected || null;
  },

  getFolderFiles: filePath => invoke('get_folder_files', { filePath }),

  chooseCategorizedFolder: async () => {
    const selected = await dialog.open({
      title: 'Choose Categorized Root Folder',
      directory: true,
      multiple: false,
    });
    return selected || null;
  },
  // scanId is echoed back on every categorized-scan-progress event, so a caller
  // can tell its own scan's partial results from those of a scan it superseded.
  scanCategorizedRoot: (root, force = false, scanId = null) =>
    invoke('scan_categorized_root', { root, force, scanId }),
  getCategorizedState: () => invoke('get_categorized_state'),
  setCategorizedState: (root, categoryFilter) => invoke('set_categorized_state', { root, categoryFilter }),
  setImageLabel: (root, path, field, value) => invoke('set_image_label', { root, path, field, value }),
  // Labels of the images in these folders, where the library knows them.
  getKnownLabels: (root, folders) => invoke('get_known_labels', { root, folders }),
  getViewSettings: () => invoke('get_view_settings'),
  setViewSettings: view => invoke('set_view_settings', { view }),
  setImageCategory: (root, path, category) => invoke('set_image_category', { root, path, category }),

  getMultiFolders: () => invoke('get_multi_folders'),
  changeMultiFolders: ({ add = [], remove = [] }) => invoke('change_multi_folders', { add, remove }),
  chooseMultiFolder: async () => {
    const selected = await dialog.open({
      title: 'Add Folder',
      directory: true,
      multiple: false,
    });
    return selected || null;
  },
  listMultiFolderFiles: folders => invoke('list_multi_folder_files', { folders }),

  // Every URL the <img> ever receives is produced here, which is why the
  // asset-scope widening lives here too: tauri.conf.json ships an empty
  // assetProtocol scope, so a convertFileSrc URL is refused until its file has
  // been allowed. Putting it at this one chokepoint means no navigation path
  // (drag-drop, file association, slideshow, paste) can reach the <img> without
  // it. The Rust side accepts image files only, so this cannot be talked into
  // opening up anything else -- see allow_image_asset.
  //
  // The file's time is part of the URL, or a picture edited since is shown from the webview's
  // memory the way it was.
  getFileUrl: async filePath => {
    const modified = await invoke('allow_image_asset', { path: filePath }).catch(() => null);
    const fileUrl = `${convertFileSrc(filePath)}?v=${modified ?? 0}`;
    if (/\.(tif|tiff)$/i.test(filePath)) {
      try {
        return await tiffToObjectUrl(filePath, fileUrl);
      } catch {
        return fileUrl;
      }
    }
    return fileUrl;
  },
  revokeFileUrl: url => {
    if (!url?.startsWith('blob:')) return;
    // Don't revoke URLs the TIFF cache still owns — eviction handles those.
    for (const cachedUrl of tiffUrlCache.values()) {
      if (cachedUrl === url) return;
    }
    URL.revokeObjectURL(url);
  },

  // Rust reads most formats itself. The ones it cannot (SVG, AVIF) are copied as displayed.
  copyImage: async filePath => {
    if (await invoke('copy_to_clipboard', { filePath }).catch(() => false)) return true;
    const bytes = uint8ArrayToBase64(await renderToPngBytes(filePath));
    return invoke('copy_png_to_clipboard', { bytes });
  },
  getClipboardDebugInfo: () => invoke('get_clipboard_debug_info'),
  pasteFromClipboard: () => invoke('paste_from_clipboard'),
  getClipboardImageFile: () => invoke('clipboard_image_file'),
  savePastedImageBytes: (bytes, extension) =>
    invoke('save_pasted_image_bytes', { bytes: uint8ArrayToBase64(bytes), extension }),
  cleanupPastedFile: filePath => invoke('cleanup_pasted_file', { filePath }),

  getWindowLabel: () => invoke('get_window_label'),
  loadSettings: () => invoke('load_settings'),
  saveSettings: (settings) => invoke('save_settings', { settings }),
  setLastFile: (filePath) => invoke('set_last_file', { filePath }),
  saveWindowPositionPreset: (preset) => invoke('save_window_position_preset', { preset }),
  resetWindowPositionPreset: (preset) => invoke('reset_window_position_preset', { preset }),
  setWindowSquareCorners: (square) => invoke('set_window_square_corners', { square }),
  adjustWindowBorderlessEdges: (expand) => invoke('adjust_window_borderless_edges', { expand }),

  getEditorPath: () => invoke('get_editor_path'),
  // No dialog here on purpose. set_editor_path opens the picker on the Rust
  // side and returns what was chosen (null if cancelled), so the path this
  // renderer hands over can never be the path that gets spawned -- see the
  // comment on the command.
  setEditorPath: () => invoke('set_editor_path'),
  openInEditor: filePath => invoke('open_in_editor', { filePath }),

  toggleFullscreen: () => invoke('window_toggle_fullscreen'),
  isFullscreen: () => invoke('window_is_fullscreen'),
  isMinimized: () => invoke('window_is_minimized'),
  minimize: () => invoke('window_minimize'),
  minimizeAll: () => invoke('window_minimize_all'),
  close: () => invoke('window_close'),
  openInNewWindow: (path) => invoke('open_in_new_window', { path }),
  startWindowDrag: () => invoke('window_start_drag'),
  // Bars hidden (Shift+Q): stop Windows' invisible caption buttons answering at the top right.
  setWindowChromeHidden: hidden => invoke('set_window_chrome_hidden', { hidden }),
  getInitialFile: () => invoke('get_initial_file'),
  // The files Personal Media Viewer opened this window with (media_list.rs).
  mediaList: file => invoke('media_list', { file }),
  mediaLive: since => invoke('media_live', { since }),

  // Viewing log (src-tauri/src/view_log.rs). Never worth an error in the user's face.
  viewLogShow: (path, how) => invoke('view_log_show', { path, how }).catch(() => {}),
  viewLogZoomed: () => invoke('view_log_zoomed').catch(() => {}),

  onCategorizedScanProgress: callback => listenHere('categorized-scan-progress', event => callback(event.payload)),
  onOpenFile: callback => listenHere('image-open-file', event => callback(event.payload)),
  onExternalOpenRequested: callback => listen('image-external-open-requested', event => callback(event.payload)),
  onFullscreenChanged: callback => listenHere('window-fullscreen-changed', event => callback(event.payload)),
  onMinimizedChanged: callback => listenHere('window-minimized-changed', event => callback(event.payload)),
  onTauriDragEnter: callback => listenHere('tauri://drag-enter', event => callback(event.payload)),
  onTauriDragLeave: callback => listenHere('tauri://drag-leave', event => callback(event.payload)),
  onTauriDragDrop: callback => listenHere('tauri://drag-drop', event => callback(event.payload)),
};
