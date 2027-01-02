'use strict';

// Suppress the native WebView2 right-click menu everywhere; custom contextmenu
// handlers (image menu, editor button, slideshow button, categorized folder button)
// still run normally and call their own preventDefault.
document.addEventListener('contextmenu', (e) => e.preventDefault());

// ==============================
// State
// ==============================
const state = {
  filePath: null,
  fileBacked: false,
  folderFiles: [],
  folderIndex: -1,

  // Transform state
  zoom: 1,
  panX: 0,
  panY: 0,
  rotation: 0,

  // Interaction tracking
  isPanning: false,
  panStartX: 0,
  panStartY: 0,
  panBaseX: 0,
  panBaseY: 0,

  isRotating: false,
  rotationTimer: null,
  rotationStartAngle: 0,
  rotationBase: 0,
  rotationMouseDown: false,

  // Fill bias (persistent pan offset applied in fill mode; positive X = focus right, positive Y = focus down)
  fillBiasX: (() => { const v = parseInt(localStorage.getItem('imageViewer.fillBiasX'), 10); return Number.isFinite(v) ? v : 0; })(),
  fillBiasY: (() => { const v = parseInt(localStorage.getItem('imageViewer.fillBiasY'), 10); return Number.isFinite(v) ? v : 0; })(),

  // View mode
  trueSizeMode: false,
  appFillMode: false,
  // Starts ON. This is a fixed startup default rather than a remembered
  // setting, which is also what makes it survive a webview reload: whatever
  // discards the page (a wake from sleep that took the renderer process with
  // it, a crash) leaves this back at true instead of at whatever it was.
  randomize: true,
  mediaList: null, // the files Personal Media Viewer opened this window with
  randomOrder: [],
  randomIndex: -1,
  randomKnownFiles: new Set(),
  lastRandomRefreshAt: 0,

  // Slideshow
  slideshow: false,
  slideshowPausedForPassiveState: false,
  // Held while the right-click menu is open — see setContextMenuOpen.
  slideshowPausedForMenu: false,
  slideshowDuration: (() => {
    const v = parseInt(localStorage.getItem('imageViewer.slideshowDuration'), 10);
    return Number.isFinite(v) && v > 0 ? v : 3000;
  })(),
  slideshowTimer: null,

  // Folder browsing mode: 'multi' (folder list) or 'categorized' (sidecar root)
  mode: 'multi',
  multiFolders: [],
  multiFolderFilter: new Set(),
  multiImages: [],
  categorizedRoot: null,
  categorizedCategories: [],
  categorizedCategoryFilter: new Set(),
  categorizedImages: [],
  // Every type the library is sorted by; empty while the older single categories are listed.
  types: [],
  // What is shown, blurred or left out.
  view: mediaFilter.normalize(null),
  // In plain folders: what the library knows about their images, and the answer still on its way.
  knownLabels: new Map(),
  labelsPending: null,
  // The picture the user opened, as opposed to one browsing led to.
  openedKey: null,
  // Whether the current categorized root has been scanned in this window yet.
  // A fresh window (e.g. a 2nd instance) starts in categorized mode without
  // having scanned, so opening the folder panel must kick off the scan instead
  // of showing a permanently empty "no categories" list.
  categorizedScanned: false,
};

// Which tab the (possibly closed) folder dropdown is showing — independent of state.mode
// so browsing an empty tab doesn't force-activate it.
let viewedFolderTab = 'multi';
let categorizedCategoryFilterExplicit = false;
// Number of categorized scans currently in flight. Drives the in-list "Loading
// categories…" spinner so a slow/cold scan reports its state instead of looking
// like the categories are missing.
let categorizedScanInFlight = 0;
// Latest {scanned, total} reported by an in-flight scan, or null when idle.
// Every spinner that can be up during a scan reads this so they all report the
// same real progress instead of an indefinite "Loading…".
let categorizedScanProgress = null;
// Monotonic token per scan this window starts, echoed back on every progress
// event so a superseded scan's late batches can be dropped.
let categorizedScanSequence = 0;
// The newest scan whose result is in use. An older one still running must not replace it.
let categorizedScanApplied = 0;
// Above this many files a scan is "large enough that the user should be told to
// expect a wait" rather than left guessing at a spinner that looks stuck.
const CATEGORIZED_LARGE_LIBRARY_THRESHOLD = 2000;
// How often an in-progress scan may rebuild its provisional deck. Bounds the
// re-sort cost while still letting the deck grow visibly during a long scan.
const PARTIAL_DECK_REBUILD_INTERVAL_MS = 1000;

const ROTATION_DELAY = 150;
const ZOOM_FACTOR = 1.1;
const MIN_ZOOM = 0.1;
const MAX_ZOOM = 20;
const RANDOM_REFRESH_INTERVAL_MS = 10 * 60 * 1000;
const RANDOM_NEW_IMAGE_DELAY = 30;
const FOLDER_MODE_STORAGE_KEY = 'imageViewer.folderMode';
let loadSequence = 0;
let folderModeLoadSequence = 0;
let externalOpenRequestedDuringStartup = false;

let appSettings = defaultAppSettings();
let windowLabel = null;

function defaultAppSettings() {
  return {
    showEditorButton: false,
    squareAppCorners: false,
    expandBorderlessEdges: false,
    autoOpenSlideshow: false,
    autoSlideshowFillZoom: false,
    specialFirstWindow: true,
    edgeArrowsVisible: false,
    edgeArrowsInvisible: false,
    lastFile: null,
  };
}

function normalizeAppSettings(s) {
  return {
    ...defaultAppSettings(),
    ...(s || {}),
    showEditorButton: !!s?.showEditorButton,
    squareAppCorners: !!s?.squareAppCorners,
    expandBorderlessEdges: !!s?.expandBorderlessEdges,
    autoOpenSlideshow: !!s?.autoOpenSlideshow,
    autoSlideshowFillZoom: !!s?.autoSlideshowFillZoom,
    specialFirstWindow: s?.specialFirstWindow !== false,
    edgeArrowsVisible: !!s?.edgeArrowsVisible,
    edgeArrowsInvisible: !!s?.edgeArrowsInvisible,
    lastFile: typeof s?.lastFile === 'string' && s.lastFile ? s.lastFile : null,
  };
}

function normalizeFolderMode(mode) {
  return mode === 'categorized' ? 'categorized' : 'multi';
}

function getPersistedFolderMode() {
  return normalizeFolderMode(localStorage.getItem(FOLDER_MODE_STORAGE_KEY));
}

function setActiveFolderMode(mode) {
  leaveMediaList();
  state.mode = normalizeFolderMode(mode);
  localStorage.setItem(FOLDER_MODE_STORAGE_KEY, state.mode);
}

async function loadAppSettings() {
  try {
    const raw = await window.imageAPI.loadSettings();
    appSettings = normalizeAppSettings(raw);
  } catch {
    appSettings = defaultAppSettings();
  }
  applySettingsInputs();
}

// Only what was changed here. Every window keeps its own copy of the settings, so one that
// has been open for days must not write its old values over what another window has set.
async function saveAppSettings(...changed) {
  try {
    await window.imageAPI.saveSettings(Object.fromEntries(changed.map(key => [key, appSettings[key]])));
  } catch {
    // ignore
  }
  applySettingsInputs();
}

function applyEditorButtonVisibility() {
  if (btnEditor) {
    btnEditor.hidden = !appSettings.showEditorButton;
  }
}

// Edge zones are clickable when either arrow mode is on; the visible class only
// reveals the chevrons. Clicking near the left/right edges then navigates, but
// with both toggles off the zones disappear entirely (see styles.css).
function applyEdgeNavSettings() {
  const active = appSettings.edgeArrowsVisible || appSettings.edgeArrowsInvisible;
  document.body.classList.toggle('edge-nav-active', active);
  document.body.classList.toggle('edge-nav-visible', appSettings.edgeArrowsVisible);
}

function applySettingsInputs() {
  if (settingShowEditorButton) {
    settingShowEditorButton.checked = appSettings.showEditorButton;
  }
  if (settingSquareAppCorners) {
    settingSquareAppCorners.checked = appSettings.squareAppCorners;
  }
  if (settingExpandBorderlessEdges) {
    settingExpandBorderlessEdges.checked = appSettings.expandBorderlessEdges;
  }
  // The 1st-window position preset and the startup slideshow only ever apply to
  // the special 1st window, so they grey out (values kept) while it is off.
  const special = appSettings.specialFirstWindow;
  if (settingSpecialFirstWindow) {
    settingSpecialFirstWindow.checked = special;
  }
  if (settingSaveFirstWindow) settingSaveFirstWindow.disabled = !special;
  if (settingResetFirstWindow) settingResetFirstWindow.disabled = !special;
  if (settingAutoOpenSlideshow) {
    settingAutoOpenSlideshow.checked = appSettings.autoOpenSlideshow;
    settingAutoOpenSlideshow.disabled = !special;
  }
  if (settingAutoSlideshowFillZoom) {
    settingAutoSlideshowFillZoom.checked = appSettings.autoSlideshowFillZoom;
    settingAutoSlideshowFillZoom.disabled = !special || !appSettings.autoOpenSlideshow;
  }
  if (settingEdgeArrowsVisible) {
    settingEdgeArrowsVisible.checked = appSettings.edgeArrowsVisible;
  }
  if (settingEdgeArrowsInvisible) {
    settingEdgeArrowsInvisible.checked = appSettings.edgeArrowsInvisible;
  }
  applyEditorButtonVisibility();
  applyEdgeNavSettings();
}
let transformHintTimer = null;
let currentFileUrl = null;
let currentTempPastedFile = null;
let passiveStateCheckSequence = 0;
let lastPasteAttemptAt = 0;
let lastSuccessfulPasteAt = 0;
let lastPasteInputAt = 0;
let lastDragOverDebugAt = 0;
const DEBUG_ACTIVITY_KEY = 'imageViewer.debugActivityEnabled';
const DEBUG_MAX_EVENTS = 300;

// ==============================
// DOM References
// ==============================
const image            = document.getElementById('image');
const imageContainer   = document.getElementById('image-container');
const edgeNavLeft      = document.getElementById('edge-nav-left');
const edgeNavRight     = document.getElementById('edge-nav-right');
const btnOpenEmpty        = document.getElementById('btn-open-empty');
const btnMinimize         = document.getElementById('btn-minimize');
const btnMinimizeAll      = document.getElementById('btn-minimize-all');
const btnClose            = document.getElementById('btn-close');
const btnReset            = document.getElementById('btn-reset');
const btnCopy             = document.getElementById('btn-copy');
const btnEditor           = document.getElementById('btn-editor');
const btnRandomize        = document.getElementById('btn-randomize');
const btnTrueSize         = document.getElementById('btn-true-size');
const btnFullscreen       = document.getElementById('btn-fullscreen');
const btnSlideshow        = document.getElementById('btn-slideshow');
const contextMenu         = document.getElementById('context-menu');
const ctxCopyImage        = document.getElementById('ctx-copy-image');
const ctxOpenNewWindow    = document.getElementById('ctx-open-new-window');
const ctxCategorizeSection = document.getElementById('ctx-categorize-section');
const slideshowDropdown   = document.getElementById('slideshow-dropdown');
const filenameDisplay     = document.getElementById('filename-display');
const positionDisplay     = document.getElementById('position-display');
const btnSettings         = document.getElementById('btn-settings');
const settingsPanel       = document.getElementById('settings-panel');
const settingSaveFirstWindow        = document.getElementById('setting-save-first-window');
const settingResetFirstWindow       = document.getElementById('setting-reset-first-window');
const settingSaveSecondaryWindow    = document.getElementById('setting-save-secondary-window');
const settingResetSecondaryWindow   = document.getElementById('setting-reset-secondary-window');
const settingSquareAppCorners       = document.getElementById('setting-square-app-corners');
const settingExpandBorderlessEdges  = document.getElementById('setting-expand-borderless-edges');
const settingShowEditorButton       = document.getElementById('setting-show-editor-button');
const settingSpecialFirstWindow     = document.getElementById('setting-special-first-window');
const settingAutoOpenSlideshow      = document.getElementById('setting-auto-open-slideshow');
const settingAutoSlideshowFillZoom  = document.getElementById('setting-auto-slideshow-fill-zoom');
const settingEdgeArrowsVisible      = document.getElementById('setting-edge-arrows-visible');
const settingEdgeArrowsInvisible    = document.getElementById('setting-edge-arrows-invisible');
const btnFolder               = document.getElementById('btn-folder');
const folderButtonLabel       = document.getElementById('folder-button-label');
const folderPanel             = document.getElementById('folder-panel');
const folderModeTabs          = document.querySelectorAll('.folder-mode-tab');
const folderLoading           = document.getElementById('folder-loading');
const folderLoadingText       = document.getElementById('folder-loading-text');
const startupLoadingText      = document.getElementById('startup-loading-text');
const startupLoadingHint      = document.getElementById('startup-loading-hint');
const folderSectionMulti      = document.getElementById('folder-section-multi');
const folderSectionCategorized = document.getElementById('folder-section-categorized');
const folderMultiAdd          = document.getElementById('folder-multi-add');
const multiFolderListEl       = document.getElementById('multi-folder-list');
const categorizedRootNameEl   = document.getElementById('categorized-root-name');
const categorizedRootChoose   = document.getElementById('categorized-root-choose');
const categoriesList          = document.getElementById('categories-list');
const categoriesSelectAll     = document.getElementById('categories-select-all');
const categoriesSelectNone    = document.getElementById('categories-select-none');
const categoriesRescan        = document.getElementById('categories-rescan');

const btnFillBias         = document.getElementById('btn-fill-bias');
const fillBiasPanel       = document.getElementById('fill-bias-panel');
const fillBiasUp          = document.getElementById('fill-bias-up');
const fillBiasDown        = document.getElementById('fill-bias-down');
const fillBiasLeft        = document.getElementById('fill-bias-left');
const fillBiasRight       = document.getElementById('fill-bias-right');
const fillBiasResetBtn    = document.getElementById('fill-bias-reset');
const fillBiasValX        = document.getElementById('fill-bias-val-x');
const fillBiasValY        = document.getElementById('fill-bias-val-y');
const debugConsole        = document.getElementById('debug-console');
const debugActivityToggle = document.getElementById('debug-activity-toggle');
const debugCopy           = document.getElementById('debug-copy');
const DEBUG_COPY_LABEL    = debugCopy?.textContent || 'Copy';
let debugCopyResetTimer   = null;
const debugClear          = document.getElementById('debug-clear');
const debugClose          = document.getElementById('debug-close');
const debugSummary        = document.getElementById('debug-summary');
const debugLogEl          = document.getElementById('debug-log');

// ==============================
// Debug Console
// ==============================
const debugState = {
  visible: false,
  activityEnabled: localStorage.getItem(DEBUG_ACTIVITY_KEY) === 'true',
  events: [],
  actionCounters: {
    paste: 0,
    load: 0,
    drag: 0,
    copy: 0,
    open: 0,
  },
  activeActions: {
    paste: null,
    load: null,
    drag: null,
    copy: null,
    open: null,
  },
  counters: {
    pasteAttempts: 0,
    pasteSuccesses: 0,
    pasteFailures: 0,
    loadAttempts: 0,
    loadSuccesses: 0,
    loadFailures: 0,
    imageErrors: 0,
  },
};

function startDebugAction(kind, label) {
  debugState.actionCounters[kind] = (debugState.actionCounters[kind] || 0) + 1;
  const action = `${label} #${debugState.actionCounters[kind]}`;
  debugState.activeActions[kind] = action;
  return action;
}

function currentDebugAction(kind, fallback = '') {
  return debugState.activeActions[kind] || fallback;
}

function safeDebugString(value) {
  if (value === undefined) return '';
  try {
    return JSON.stringify(value, (_key, item) => {
      if (item instanceof Error) return item.message;
      if (typeof item === 'string' && item.length > 500) return item.slice(0, 500) + '...';
      return item;
    }, 2);
  } catch {
    return String(value);
  }
}

function shortPath(value) {
  if (!value) return '';
  const text = String(value);
  if (text.length <= 120) return text;
  return '...' + text.slice(-117);
}

function debugSnapshot() {
  return {
    activity: debugState.activityEnabled ? 'on' : 'off',
    file: shortPath(state.filePath),
    fileBacked: state.fileBacked,
    folder: state.folderFiles.length ? `${state.folderIndex + 1}/${state.folderFiles.length}` : 'none',
    tempPaste: shortPath(currentTempPastedFile),
    image: image.complete
      ? `${image.naturalWidth || 0}x${image.naturalHeight || 0}`
      : 'loading',
    src: shortPath(image.currentSrc || image.src || ''),
    hidden: document.hidden,
    loadSequence,
    ...debugState.counters,
  };
}

function debugDescriptor(event, data = {}, options = {}) {
  const descriptor = {
    category: options.category || 'Debug',
    action: options.action || '',
    message: options.message || event,
  };

  if (event.startsWith('paste:')) {
    descriptor.category = 'Paste';
    descriptor.action = options.action || currentDebugAction('paste', 'Paste');
  } else if (event.startsWith('clipboard:')) {
    descriptor.category = 'Clipboard';
    descriptor.action = options.action || currentDebugAction('paste', '');
  } else if (event.startsWith('load:') || event.startsWith('image:')) {
    descriptor.category = 'Load';
    descriptor.action = options.action || currentDebugAction('load', data?.sequence ? `Load #${data.sequence}` : '');
  } else if (event.startsWith('drag:') || event.startsWith('tauri-drag:')) {
    descriptor.category = 'Drag';
    descriptor.action = options.action || currentDebugAction('drag', '');
  } else if (event.startsWith('copy:')) {
    descriptor.category = 'Copy';
    descriptor.action = options.action || currentDebugAction('copy', '');
  } else if (event.startsWith('open-dialog:')) {
    descriptor.category = 'Open';
    descriptor.action = options.action || currentDebugAction('open', '');
  } else if (event.startsWith('window:')) {
    descriptor.category = 'Window';
  } else if (event.startsWith('input:')) {
    descriptor.category = 'Input';
  }

  switch (event) {
    case 'app:ready':
      descriptor.category = 'Startup';
      descriptor.message = 'Renderer initialized';
      break;
    case 'debug:activity-on':
      descriptor.message = 'Activity tracking enabled';
      break;
    case 'debug:copy-report':
      descriptor.message = 'Debug report copy requested';
      break;
    case 'input:ctrl-v':
      descriptor.category = 'Input';
      descriptor.action = options.action || currentDebugAction('paste', '');
      descriptor.message = 'Ctrl+V detected';
      break;
    case 'paste:browser-event':
      descriptor.category = 'Input';
      descriptor.message = 'Browser paste event received';
      break;
    case 'paste:browser-file-candidate':
      descriptor.message = 'Browser exposed an image-like file';
      break;
    case 'paste:browser-file':
      descriptor.message = 'Inspecting browser clipboard file';
      break;
    case 'paste:browser-save-bytes':
      descriptor.message = `Saving browser clipboard bytes as ${data?.extension || 'image'}`;
      break;
    case 'paste:browser-save-result':
      descriptor.message = 'Browser clipboard bytes saved';
      break;
    case 'paste:browser-file-fallback-native':
      descriptor.message = 'Browser paste path did not open an image, trying native paste';
      break;
    case 'paste:native-start':
      descriptor.category = 'Native Paste';
      descriptor.message = 'Native paste command started';
      break;
    case 'paste:native-result':
      descriptor.category = 'Native Paste';
      descriptor.message = data ? 'Native paste returned a file result' : 'Native paste returned no compatible image';
      break;
    case 'paste:native-error':
      descriptor.category = 'Native Paste';
      descriptor.message = 'Native paste command failed';
      break;
    case 'paste:open-file':
      descriptor.category = 'Result';
      descriptor.message = 'Opening pasted file';
      break;
    case 'paste:open-skipped':
      descriptor.category = 'Result';
      descriptor.message = 'Paste result was empty or unsupported';
      break;
    case 'paste:success':
      descriptor.category = 'Result';
      descriptor.message = 'Paste succeeded';
      break;
    case 'clipboard:snapshot':
      descriptor.message = `Clipboard snapshot: ${data?.stage || 'unknown stage'}`;
      break;
    case 'clipboard:snapshot-error':
      descriptor.message = 'Clipboard snapshot failed';
      break;
    case 'load:start':
      descriptor.message = 'File load started';
      break;
    case 'load:folder-files':
      descriptor.message = `Folder scan returned ${data?.count ?? 0} image(s)`;
      break;
    case 'load:file-url':
      descriptor.message = 'Display URL resolved';
      break;
    case 'load:image-src-set':
      descriptor.message = 'Image element source updated';
      break;
    case 'image:load':
      descriptor.message = 'Image rendered successfully';
      break;
    case 'image:error':
      descriptor.message = 'Image element failed to load';
      break;
    case 'open-dialog:start':
      descriptor.message = 'Open file dialog requested';
      break;
    case 'open-dialog:result':
      descriptor.message = data?.filePath ? 'Open file dialog selected a file' : 'Open file dialog was cancelled';
      break;
    case 'drag:drop':
    case 'tauri-drag:drop':
      descriptor.message = 'Drop event received';
      break;
    case 'window:error':
      descriptor.category = 'Runtime';
      descriptor.message = 'Window error event';
      break;
    case 'window:unhandled-rejection':
      descriptor.category = 'Runtime';
      descriptor.message = 'Unhandled promise rejection';
      break;
  }

  return descriptor;
}

function renderDebugSummary() {
  const snapshot = debugSnapshot();
  debugSummary.replaceChildren(...Object.entries(snapshot).flatMap(([key, value]) => {
    const keyEl = document.createElement('div');
    keyEl.className = 'debug-summary-key';
    keyEl.textContent = key;
    const valueEl = document.createElement('div');
    valueEl.className = 'debug-summary-value';
    valueEl.title = String(value);
    valueEl.textContent = String(value);
    return [keyEl, valueEl];
  }));
}

function renderDebugConsole() {
  if (!debugConsole) return;

  debugActivityToggle.checked = debugState.activityEnabled;
  renderDebugSummary();

  if (!debugState.events.length) {
    const empty = document.createElement('div');
    empty.className = 'debug-empty';
    empty.textContent = debugState.activityEnabled
      ? 'No activity recorded yet.'
      : 'Activity is off.';
    debugLogEl.replaceChildren(empty);
    return;
  }

  const rows = debugState.events.slice(-DEBUG_MAX_EVENTS).map(entry => {
    const row = document.createElement('div');
    row.className = 'debug-row';

    const header = document.createElement('div');
    header.className = 'debug-row-header';

    const time = document.createElement('div');
    time.className = 'debug-time';
    time.textContent = entry.time;

    const category = document.createElement('div');
    category.className = 'debug-category';
    category.textContent = entry.category;

    const action = document.createElement('div');
    action.className = 'debug-action';
    action.textContent = entry.action || '-';
    action.title = entry.action || '';

    const message = document.createElement('div');
    message.className = 'debug-message';
    message.textContent = entry.message;

    const eventName = document.createElement('div');
    eventName.className = 'debug-event-name';
    eventName.textContent = entry.event;

    const data = document.createElement('div');
    data.className = 'debug-data';
    data.textContent = entry.data;

    header.append(time, category, action, message);
    row.append(header, eventName);
    if (entry.data) {
      const dataLabel = document.createElement('div');
      dataLabel.className = 'debug-data-label';
      dataLabel.textContent = 'technical data';
      row.append(dataLabel, data);
    }
    return row;
  });
  // Follow the newest entry only while the end is in view, so older ones can be read.
  const atEnd = debugLogEl.scrollTop + debugLogEl.clientHeight >= debugLogEl.scrollHeight - 8;
  const scrollTop = debugLogEl.scrollTop;
  debugLogEl.replaceChildren(...rows);
  debugLogEl.scrollTop = atEnd ? debugLogEl.scrollHeight : scrollTop;
}

function debugLog(event, data, options = {}) {
  if (!debugState.activityEnabled) return;

  const descriptor = debugDescriptor(event, data, options);
  debugState.events.push({
    time: new Date().toLocaleTimeString('en-GB', { hour12: false }),
    timestamp: new Date().toISOString(),
    event,
    category: descriptor.category,
    action: descriptor.action,
    message: descriptor.message,
    data: safeDebugString(data),
  });
  if (debugState.events.length > DEBUG_MAX_EVENTS) {
    debugState.events.splice(0, debugState.events.length - DEBUG_MAX_EVENTS);
  }
  if (debugState.visible) renderDebugConsole();
}

function setDebugConsoleVisible(visible) {
  debugState.visible = visible;
  debugConsole.classList.toggle('open', visible);
  debugConsole.setAttribute('aria-hidden', visible ? 'false' : 'true');
  if (visible) renderDebugConsole();
}

function toggleDebugConsole() {
  setDebugConsoleVisible(!debugState.visible);
}

function setDebugActivity(enabled) {
  debugState.activityEnabled = enabled;
  localStorage.setItem(DEBUG_ACTIVITY_KEY, enabled ? 'true' : 'false');
  if (enabled) {
    debugLog('debug:activity-on', debugSnapshot(), { category: 'Debug', message: 'Activity tracking enabled' });
  }
  renderDebugConsole();
}

function clearDebugLog() {
  debugState.events = [];
  debugState.counters = {
    pasteAttempts: 0,
    pasteSuccesses: 0,
    pasteFailures: 0,
    loadAttempts: 0,
    loadSuccesses: 0,
    loadFailures: 0,
    imageErrors: 0,
  };
  renderDebugConsole();
}

function isDebugToggleKey(e) {
  return e.ctrlKey && !e.altKey && !e.metaKey && (e.key === '§' || e.code === 'Backquote');
}

function isAppFillToggleKey(e) {
  return !e.ctrlKey && !e.altKey && !e.metaKey &&
    (e.key === '§' || e.code === 'Backquote' || e.key === 'z' || e.key === 'Z');
}

function buildDebugReport() {
  const snapshot = debugSnapshot();
  const lines = [
    'Image Viewer Debug Report',
    `Generated: ${new Date().toISOString()}`,
    `App URL: ${window.location.href}`,
    `User Agent: ${navigator.userAgent}`,
    '',
    'Summary:',
  ];

  for (const [key, value] of Object.entries(snapshot)) {
    lines.push(`- ${key}: ${value}`);
  }

  lines.push('', 'Events:');
  if (!debugState.events.length) {
    lines.push(debugState.activityEnabled ? '- No activity recorded yet.' : '- Activity tracking was off.');
  } else {
    let lastAction = null;
    for (const entry of debugState.events) {
      if (entry.action && entry.action !== lastAction) {
        lines.push('', `[${entry.action}]`);
        lastAction = entry.action;
      }
      lines.push(`${entry.timestamp || entry.time} | ${entry.category} | ${entry.message} | ${entry.event}`);
      if (entry.data) {
        lines.push('  data:');
        for (const line of entry.data.split('\n')) {
          lines.push(`    ${line}`);
        }
      }
    }
  }

  return lines.join('\n');
}

function fallbackCopyText(text) {
  const textarea = document.createElement('textarea');
  textarea.value = text;
  textarea.setAttribute('readonly', '');
  textarea.style.position = 'fixed';
  textarea.style.left = '-9999px';
  textarea.style.top = '0';
  document.body.appendChild(textarea);
  textarea.select();
  const ok = document.execCommand('copy');
  textarea.remove();
  return ok;
}

async function copyDebugReport() {
  debugLog('debug:copy-report', {
    eventCount: debugState.events.length,
    activityEnabled: debugState.activityEnabled,
  }, { category: 'Debug', message: 'Debug report copy requested' });
  const report = buildDebugReport();
  let copied = false;
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(report);
      copied = true;
    }
  } catch {
    copied = false;
  }

  if (!copied) {
    copied = fallbackCopyText(report);
  }

  // Restore a fixed label and cancel any pending restore. Reading the label back
  // out of the button meant a second click inside the 1.2s window captured
  // "Copied" as the text to restore to — so the earlier timer reset it to "Copy"
  // and the later one wrote "Copied" back permanently.
  clearTimeout(debugCopyResetTimer);
  debugCopy.textContent = copied ? 'Copied' : 'Copy failed';
  showToast(copied ? 'Debug report copied' : 'Failed to copy debug report');
  debugCopyResetTimer = setTimeout(() => {
    debugCopy.textContent = DEBUG_COPY_LABEL;
  }, 1200);
  if (debugState.visible) renderDebugConsole();
}

async function logClipboardDebug(stage) {
  if (!debugState.activityEnabled) return;
  try {
    const info = await window.imageAPI.getClipboardDebugInfo();
    debugLog('clipboard:snapshot', { stage, ...info });
  } catch (error) {
    debugLog('clipboard:snapshot-error', { stage, error: error?.message || String(error) });
  }
}

debugActivityToggle.checked = debugState.activityEnabled;
debugActivityToggle.addEventListener('change', () => setDebugActivity(debugActivityToggle.checked));
debugCopy.addEventListener('click', copyDebugReport);
debugClear.addEventListener('click', clearDebugLog);
debugClose.addEventListener('click', () => setDebugConsoleVisible(false));
debugLog('app:ready', {
  tauri: !!window.__TAURI__,
  href: window.location.href,
  debugActivity: debugState.activityEnabled,
});
setInterval(() => {
  if (debugState.visible) renderDebugSummary();
}, 1000);
window.addEventListener('error', event => {
  debugLog('window:error', {
    message: event.message,
    source: event.filename,
    line: event.lineno,
    column: event.colno,
  });
});
window.addEventListener('unhandledrejection', event => {
  debugLog('window:unhandled-rejection', {
    reason: event.reason?.message || String(event.reason),
  });
});

// ==============================
// Transform Application
// ==============================
// A `{once:true}` listener added per animated call would never fire (and
// never get cleaned up) when the transform value doesn't actually change —
// e.g. resetting a view that's already at rest — so a single persistent
// listener is registered once here instead.
image.addEventListener('transitionend', () => {
  image.style.transition = '';
});

function applyTransform(animate = false) {
  document.body.classList.add('image-transforming');
  clearTimeout(transformHintTimer);
  transformHintTimer = setTimeout(() => {
    if (!state.isPanning && !state.isRotating) {
      document.body.classList.remove('image-transforming');
    }
  }, animate ? 400 : 200);

  image.style.transition = animate ? 'transform 0.3s ease-out' : '';

  image.style.transform =
    `translate(${state.panX}px, ${state.panY}px) ` +
    `scale(${state.zoom}) ` +
    `rotate(${state.rotation}deg)`;

  updateResetButton();
}

// High-frequency interactions (wheel zoom, pan drag, rotate drag) can fire well
// above the display refresh rate. Coalesce their transform writes into one per
// frame so we don't recompute styles / touch the DOM more often than the screen
// can show. State is mutated synchronously by the handlers; the frame just reads
// the latest values, so no input is lost.
let transformFrame = null;
function scheduleTransform() {
  if (transformFrame !== null) return;
  transformFrame = requestAnimationFrame(() => {
    transformFrame = null;
    applyTransform(false);
  });
}

function isTransformed() {
  return state.zoom !== 1 || state.panX !== 0 || state.panY !== 0 ||
         state.rotation !== 0;
}

function updateResetButton() {
  btnReset.classList.toggle('visible', isTransformed());
}

function centerImage(animate = true) {
  if (state.appFillMode) {
    applyAppFillTransform(animate);
    return;
  }
  state.panX = 0;
  state.panY = 0;
  applyTransform(animate);
}

function resetTransform(animate = true) {
  if (state.appFillMode) {
    applyAppFillTransform(animate);
    return;
  }

  state.zoom = 1;
  state.panX = 0;
  state.panY = 0;
  state.rotation = 0;
  applyTransform(animate);
}

function getContainedImageSize() {
  const rect = imageContainer.getBoundingClientRect();
  const imageWidth = image.naturalWidth || 0;
  const imageHeight = image.naturalHeight || 0;
  if (!rect.width || !rect.height || !imageWidth || !imageHeight) {
    return null;
  }

  // What the image measures before any zoom. Natural size only ever shrinks it (styles.css).
  const fitScale = Math.min(rect.width / imageWidth, rect.height / imageHeight);
  const containScale = state.trueSizeMode ? Math.min(1, fitScale) : fitScale;
  return {
    width: imageWidth * containScale,
    height: imageHeight * containScale,
    containerWidth: rect.width,
    containerHeight: rect.height,
  };
}

function applyAppFillTransform(animate = false) {
  const size = getContainedImageSize();
  if (!size) {
    applyTransform(animate);
    return;
  }

  // Zoom must be large enough to fill the container AND leave room for the bias pan.
  // This means for any bias, the image always fills — no clamping to a tiny natural overflow.
  const biasX = Math.abs(state.fillBiasX);
  const biasY = Math.abs(state.fillBiasY);
  const fillZoom = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, Math.max(
    (size.containerWidth  + 2 * biasX) / size.width,
    (size.containerHeight + 2 * biasY) / size.height,
  )));

  const maxPanX = Math.max(0, (size.width  * fillZoom - size.containerWidth)  / 2);
  const maxPanY = Math.max(0, (size.height * fillZoom - size.containerHeight) / 2);

  state.zoom = fillZoom;
  state.panX = Math.max(-maxPanX, Math.min(maxPanX, -state.fillBiasX));
  state.panY = Math.max(-maxPanY, Math.min(maxPanY, -state.fillBiasY));
  state.rotation = 0;
  applyTransform(animate);
}

function setUiHidden(hidden) {
  const changed = document.body.classList.contains('ui-hidden') !== hidden;
  document.body.classList.toggle('ui-hidden', hidden);
  // With the ✕ gone, a click in the screen's corner must not reach Windows' own invisible
  // close button (set_window_chrome_hidden in lib.rs).
  if (changed) window.imageAPI.setWindowChromeHidden(hidden).catch(() => {});
  if (changed && state.appFillMode) {
    requestAnimationFrame(() => applyAppFillTransform(false));
  }
}

function isUiHidden() {
  return document.body.classList.contains('ui-hidden');
}

function toggleUiHidden() {
  setUiHidden(!isUiHidden());
}

function setAppFillMode(enabled) {
  if (enabled === state.appFillMode) return;

  if (enabled) {
    state.appFillMode = true;
    document.body.classList.add('app-fill-mode');
    requestAnimationFrame(() => applyAppFillTransform(true));
  } else {
    state.appFillMode = false;
    document.body.classList.remove('app-fill-mode');
    resetTransform(true);
  }
}

function toggleAppFillMode() {
  setAppFillMode(!state.appFillMode);
}

function exitAppFillModePreservingUi() {
  if (!state.appFillMode) return false;
  state.appFillMode = false;
  document.body.classList.remove('app-fill-mode');
  resetTransform(true);
  return true;
}

function exitHiddenAndFillModes() {
  if (state.appFillMode) {
    exitAppFillModePreservingUi();
    return true;
  }

  if (isUiHidden()) {
    setUiHidden(false);
    return true;
  }

  return false;
}

// ==============================
// Load File
// ==============================
function cleanupTempPastedFile(filePath) {
  if (filePath) {
    window.imageAPI.cleanupPastedFile(filePath).catch(() => {});
  }
}

function finishStartupLoadingAfterImageReady(timeoutMs = 5000) {
  if (!document.body.classList.contains('app-starting')) return;

  // From here on the load/error listeners (plus this function's own timeout)
  // are the authoritative safety net, racing from the moment we actually know
  // an image is on its way — supersede the earlier open-ended watchdog so it
  // can't fire out from under a load that's still legitimately in progress.
  clearTimeout(startupWatchdogTimer);

  let settled = false;
  const finish = () => {
    if (settled) return;
    settled = true;
    clearTimeout(timeoutId);
    image.removeEventListener('load', finish);
    image.removeEventListener('error', finish);
    // Remove the class directly rather than inside requestAnimationFrame: when the
    // window launches occluded at Windows login the compositor suspends rAF
    // indefinitely, which would leave the near-black startup overlay up forever.
    document.body.classList.remove('app-starting');
  };
  const timeoutId = setTimeout(finish, timeoutMs);

  image.addEventListener('load', finish);
  image.addEventListener('error', finish);

  // Cover the case where the image finished loading before the listeners above
  // were attached. A timer (not rAF) so it still runs while the window is occluded.
  setTimeout(() => {
    if (image.complete && (image.currentSrc || image.src)) {
      finish();
    }
  }, 0);
}

// Defense-in-depth: the body.app-starting overlay hides the whole UI until the
// first image is ready. If anything during startup stalls — a hung IPC call, a
// requestAnimationFrame that never fires because the window launched occluded at
// Windows login, an unexpected throw — never leave that near-black panel up
// forever ("black screen, image never appears"). setTimeout fires even while the
// window is occluded, so this always reveals the UI as a last resort.
//
// Renewable rather than a single fixed timer: a cold categorized-root scan (no
// cache yet on a fresh process) can legitimately take several seconds on a large
// library, and a one-shot clock started at script load would fire mid-scan,
// revealing the empty/no-image UI before the first image is actually ready —
// looking like "empty, then the image suddenly appears". Re-arming with a fresh
// budget at each startup phase (see the startup IIFE below) means the watchdog
// only trips when a single step is actually stuck, not when several slow-but-
// progressing steps add up.
//
// Named budgets (not inline numbers) so the three phases stay easy to compare
// and keep in sync:
// - INIT covers getWindowLabel/settings+folder-state loads/getInitialFile —
//   several small IPC round-trips that can each be slow at once (e.g. disk
//   contention from other startup programs at Windows login).
// - SCAN covers the cold categorized/multi-folder scan (no per-process cache
//   yet), which can take several seconds on a large library. For a categorized
//   scan it is a *stall* budget rather than a total one: noteCategorizedScanProgress
//   re-arms it on every progress event, so a 10k-image library that legitimately
//   takes a minute keeps its spinner (and keeps reporting how far along it is)
//   and the watchdog only trips if the scan genuinely stops making progress.
//   Without that, this fixed budget expired mid-scan and tore the startup
//   overlay down early, revealing the empty UI before any image was ready.
// - LOAD covers the first image's fetch + decode. It must stay comfortably
//   above api.js's TIFF_WORKER_TIMEOUT_MS (20s there) plus margin for the
//   surrounding read/canvas/blob work, or a large-but-legitimate TIFF as the
//   very first image would trip this watchdog before its own timeout even
//   has a chance to fall back — reproducing the exact bug this feature
//   exists to fix.
const STARTUP_WATCHDOG_INIT_MS = 15000;
const STARTUP_WATCHDOG_SCAN_MS = 20000;
const STARTUP_WATCHDOG_LOAD_MS = 25000;
function formatCount(value) {
  return Number(value || 0).toLocaleString();
}

// One phrasing for every spinner that can be up during a scan, so the folder
// panel and the startup overlay never disagree about how far along it is.
function categorizedScanLabel(fallback) {
  if (!categorizedScanProgress?.total) return fallback;
  const { scanned, total } = categorizedScanProgress;
  return `${fallback.replace(/…$/, '')} ${formatCount(scanned)} / ${formatCount(total)}…`;
}

function renderStartupScanProgress() {
  if (!document.body.classList.contains('app-starting')) return;
  if (startupLoadingText) {
    startupLoadingText.textContent = categorizedScanProgress?.total
      ? categorizedScanLabel('Loading images…')
      : 'Loading...';
  }
  if (startupLoadingHint) {
    // Only for libraries big enough that the wait is expected: on a small one
    // the scan is over before this could be read, and a "be patient" line that
    // flashes up on every launch would just read as the app being slow.
    const isLarge = (categorizedScanProgress?.total || 0) > CATEGORIZED_LARGE_LIBRARY_THRESHOLD;
    startupLoadingHint.textContent = isLarge
      ? 'Large library — the first image will appear shortly, the rest keep loading in the background.'
      : '';
    startupLoadingHint.hidden = !isLarge;
  }
}

// The single point where a scan reports it is still alive. Re-arming the
// watchdog here is what lets an arbitrarily long scan hold the startup overlay:
// the budget now measures time-since-progress, not total elapsed time.
function noteCategorizedScanProgress(payload) {
  categorizedScanProgress = payload?.done
    ? null
    : { scanned: payload?.scanned || 0, total: payload?.total || 0 };

  if (document.body.classList.contains('app-starting')) {
    armStartupWatchdog(STARTUP_WATCHDOG_SCAN_MS);
    renderStartupScanProgress();
  }
  if (folderLoadingText && folderPanel.classList.contains('loading')
      && folderPanel.dataset.loadingMode === 'categorized') {
    folderLoadingText.textContent = categorizedScanLabel(
      folderPanel.dataset.loadingLabel || 'Loading categories…'
    );
  }
  // Only when the in-list spinner is what's showing. Re-rendering the real
  // category list on every progress event would tear down and rebuild its
  // checkbox rows several times a second under the user's cursor (a rescan of
  // an already-scanned root keeps the old list up while it runs).
  if (categorizedScanInFlight > 0 && !state.categorizedCategories.length
      && !folderPanel.classList.contains('loading')) {
    renderCategoriesPanel();
  }
}

let startupWatchdogTimer = null;
function armStartupWatchdog(ms = STARTUP_WATCHDOG_INIT_MS) {
  clearTimeout(startupWatchdogTimer);
  startupWatchdogTimer = setTimeout(() => {
    if (document.body.classList.contains('app-starting')) {
      document.body.classList.remove('app-starting');
      debugLog('startup:overlay-force-clear', {});
    }
  }, ms);
}
armStartupWatchdog();

// What the <img> is currently being given, for the viewing log. Reported from the
// image's own load event, so a picture counts from when it is on screen. `how` says who
// chose it: 'open' / 'jump' / 'next' / 'prev' / 'random' are the user, 'slideshow' is
// the slideshow, 'auto' is the app itself (startup, a changed folder or filter).
let displayedMedia = null;
let zoomLogged = false;

function logDisplayedMedia(loaded) {
  zoomLogged = false;
  const path = loaded && displayedMedia && !displayedMedia.temporary ? displayedMedia.path : null;
  window.imageAPI.viewLogShow(path, displayedMedia?.how || 'auto');
}

async function loadFile(filePath, { temporary = false, fromRandom = false, index = null, how = 'auto' } = {}) {
  if (!filePath) return;
  const sequence = ++loadSequence;
  const loadAction = startDebugAction('load', 'Load');
  const previousTempPastedFile = currentTempPastedFile;
  debugState.counters.loadAttempts++;
  debugLog('load:start', { filePath, temporary, sequence }, { action: loadAction });

  // What the user opened is shown as it is; what browsing leads to goes by the view.
  if (how === 'open' || temporary) state.openedKey = fileKey(filePath);
  // The right-click menu acts on the picture it was opened on, which is leaving the screen.
  setContextMenuOpen(false);
  state.filePath = filePath;
  state.fileBacked = true;
  // Move the cursor with the path, synchronously, when the caller already knows
  // where it landed. navigateNext/navigatePrev pick their target from
  // state.folderIndex, but everything below here is behind an await — and for a
  // TIFF that await is a whole read + worker decode, far longer than the 100 ms
  // navigation throttle. The index therefore still pointed at the previous
  // image when the next key press was let through, so it asked for the same
  // neighbour again: holding an arrow key over a folder of TIFFs sat still,
  // re-requesting one image instead of walking the folder. The authoritative
  // recompute against the freshly listed folder still happens below.
  //
  // The shuffled path never had this problem — navigateRandomNext advances
  // state.randomIndex before it calls in here, which is the same guarantee.
  if (index !== null) state.folderIndex = index;

  let folderFiles;
  try {
    folderFiles = temporary
      ? [filePath]
      : state.mediaList
        ? state.mediaList.files(filePath)
      : (fromRandom || state.mode === 'multi' || state.mode === 'categorized') && state.folderFiles.length
        ? state.folderFiles
        : await window.imageAPI.getFolderFiles(filePath);
    debugLog('load:folder-files', { sequence, count: folderFiles.length });
  } catch (error) {
    debugState.counters.loadFailures++;
    debugLog('load:folder-files-error', { sequence, error: error?.message || String(error) });
    throw error;
  }
  if (sequence !== loadSequence) return;

  let fileUrl;
  try {
    fileUrl = await window.imageAPI.getFileUrl(filePath);
    debugLog('load:file-url', { sequence, fileUrl: shortPath(fileUrl) });
  } catch (error) {
    debugState.counters.loadFailures++;
    debugLog('load:file-url-error', { sequence, error: error?.message || String(error) });
    throw error;
  }
  if (sequence !== loadSequence) return;

  state.folderFiles = folderFiles;
  state.folderIndex = indexOfFile(state.folderFiles, filePath);
  currentTempPastedFile = temporary ? filePath : null;
  // Re-centring the shuffle on a jumped-to file is only right when the deck is
  // serving hand navigation. While a slideshow owns it, rebuilding here would
  // throw away the sequence it is partway through every time the user opens or
  // browses to something.
  if (state.randomize && !fromRandom && !temporary && !state.slideshow) {
    buildRandomOrder(state.folderFiles, filePath);
  }

  const previousFileUrl = currentFileUrl;
  currentFileUrl = fileUrl;
  syncVeil();
  displayedMedia = { path: filePath, temporary, how };
  image.src = fileUrl;
  debugLog('load:image-src-set', { sequence, src: shortPath(fileUrl) });
  window.imageAPI.revokeFileUrl(previousFileUrl);
  if (previousTempPastedFile && previousTempPastedFile !== currentTempPastedFile) {
    cleanupTempPastedFile(previousTempPastedFile);
  }

  showName();

  renderPositionDisplay();

  document.body.classList.add('has-image');

  // Reset transforms when loading a new image
  resetTransform(false);
  // One the user asked for by name gets its full time on a running slideshow too.
  if (how === 'open' || how === 'jump' || temporary) noteNavigatedForSlideshow(true);
  if (!temporary) {
    appSettings.lastFile = filePath;
    queueLastFilePersist(filePath);
  }
  debugState.counters.loadSuccesses++;
  if (debugState.visible) renderDebugConsole();
}

// Persisting lastFile hits disk in Rust (read + parse + write settings.json).
// During an active slideshow that fires on every image, which is pure churn
// since only the most recent value matters. Debounce the write and flush it
// when the window goes to the background / closes so nothing is lost.
let lastFilePersistTimer = null;
let pendingLastFile = null;
const LAST_FILE_PERSIST_DELAY = 1500;

async function flushLastFilePersist() {
  if (lastFilePersistTimer) {
    clearTimeout(lastFilePersistTimer);
    lastFilePersistTimer = null;
  }
  if (pendingLastFile === null) return;
  const filePath = pendingLastFile;
  pendingLastFile = null;
  await window.imageAPI.setLastFile(filePath).catch(() => {});
}

function queueLastFilePersist(filePath) {
  pendingLastFile = filePath;
  if (lastFilePersistTimer) clearTimeout(lastFilePersistTimer);
  lastFilePersistTimer = setTimeout(flushLastFilePersist, LAST_FILE_PERSIST_DELAY);
}

window.addEventListener('beforeunload', flushLastFilePersist);

image.addEventListener('load', () => {
  debugLog('image:load', {
    filePath: state.filePath,
    naturalWidth: image.naturalWidth,
    naturalHeight: image.naturalHeight,
    src: shortPath(image.currentSrc || image.src),
  });
  logDisplayedMedia(true);
  notePictureOnScreen();
  if (state.appFillMode) {
    applyAppFillTransform(false);
  }
  if (debugState.visible) renderDebugConsole();
});

image.addEventListener('error', () => {
  debugState.counters.imageErrors++;
  logDisplayedMedia(false);
  notePictureOnScreen();
  debugLog('image:error', {
    filePath: state.filePath,
    src: shortPath(image.currentSrc || image.src),
  });
  if (debugState.visible) renderDebugConsole();
  const name = state.filePath ? state.filePath.replace(/\\/g, '/').split('/').pop() : null;
  showToast(name ? `Couldn't display ${name}` : "Couldn't display image");
});

function setFullscreenUi(isFullscreen) {
  document.body.classList.toggle('window-fullscreen', isFullscreen);
  debugLog('window:fullscreen-ui', { isFullscreen });
}

// ==============================
// Folder Navigation
// ==============================
const NAV_MIN_INTERVAL = 1000 / 10; // cap at 10 images per second
let lastNavTime = 0;
let lastNavigationBlockedByThrottle = false;

function fileKey(filePath) {
  return String(filePath || '').toLocaleLowerCase();
}

// Windows paths are case-insensitive, so a plain indexOf misses whenever the
// current path is cased differently from the directory listing — e.g. opening
// d:\photos\a.jpg from a shortcut or the command line while the enumerated
// listing holds D:\Photos\a.jpg. The resulting -1 is then read as "one before
// the first image": Right jumps to the oldest file instead of the neighbour and
// Left does nothing at all. Compare through fileKey like everything else does.
function indexOfFile(files, filePath) {
  const key = fileKey(filePath);
  return files.findIndex(file => fileKey(file) === key);
}

// Membership test for the same reason indexOfFile exists: a plain
// `files.includes(state.filePath)` compares paths byte-for-byte, so it answers
// "no" whenever the displayed path is cased differently from the listing — and
// every caller reads that "no" as "the image you are looking at just left the
// view", then jumps you to the newest file. Opening d:\photos\a.jpg from a
// shortcut or the command line while the scan enumerated D:\Photos\a.jpg was
// enough to make a category toggle or a folder toggle move the image.
function containsFile(files, filePath) {
  return indexOfFile(files, filePath) >= 0;
}

function shuffleFiles(files) {
  const shuffled = [...files];
  for (let i = shuffled.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
  }
  return shuffled;
}

function uniqueFiles(files) {
  const seen = new Set();
  const unique = [];
  for (const file of files || []) {
    const key = fileKey(file);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    unique.push(file);
  }
  return unique;
}

function setRandomKnownFiles(files) {
  state.randomKnownFiles = new Set(uniqueFiles(files).map(fileKey));
}

// What a shuffle draws from. Every place that deals or adds cards goes through here. If the
// rule leaves nothing to go to, everything is dealt rather than the arrows going dead.
function shufflePool(files, currentKey = '') {
  const allowed = files.filter(file => !leftOutOfShuffle(file));
  return allowed.some(file => fileKey(file) !== currentKey) ? allowed : files;
}

function buildRandomOrder(files, currentFile = state.filePath) {
  const all = uniqueFiles(files);
  const currentKey = fileKey(currentFile);
  const hasCurrent = all.some(file => fileKey(file) === currentKey);
  const remaining = shufflePool(all, currentKey).filter(file => fileKey(file) !== currentKey);
  const shuffled = shuffleFiles(remaining);

  state.randomOrder = hasCurrent ? [currentFile, ...shuffled] : shuffled;
  state.randomIndex = hasCurrent ? 0 : -1;
  setRandomKnownFiles(all);
}

function syncRandomizeButton() {
  btnRandomize.classList.toggle('active', state.randomize);
}

// The shuffled deck belongs to the slideshow, not to this toggle, so turning
// shuffled *browsing* off must not tear it down — the slideshow may be running
// on it, and stopping/restarting a slideshow is supposed to resume the same
// shuffle rather than deal a new one. Only build a deck that isn't there yet.
function setRandomize(enabled) {
  state.randomize = enabled;
  if (enabled) ensureRandomDeck();
  syncRandomizeButton();
}

function ensureRandomDeck() {
  if (state.randomOrder.length) return;
  buildRandomOrder(state.folderFiles, state.filePath);
  state.lastRandomRefreshAt = performance.now();
}

function toggleRandomize() {
  setRandomize(!state.randomize);
}

// After a folder/category filter change, rebuild the shuffled deck from the now
// active file set. Without this the deck keeps entries from deselected folders
// or categories, so randomized navigation and the slideshow keep drawing images
// the UI shows as inactive (the deck is only rebuilt by loadFile, and only when
// the current image itself leaves the filter).
function resyncRandomOrderAfterFilterChange() {
  if (!state.randomOrder.length) return;
  buildRandomOrder(state.folderFiles, state.filePath);
}

// Remove a single file from the shuffled deck without reshuffling the rest.
// Used when exactly one image leaves the filter (a category move), where a full
// rebuild would throw away the deck the slideshow is partway through. randomIndex
// is nudged so it still marks the same position in the sequence, which keeps
// "the entry after the current one" meaning what it says.
function dropFromRandomOrder(path) {
  if (!state.randomOrder.length) return;
  const key = fileKey(path);
  const at = state.randomOrder.findIndex(file => fileKey(file) === key);
  if (at < 0) return;
  state.randomOrder.splice(at, 1);
  if (at <= state.randomIndex) state.randomIndex--;
  state.randomKnownFiles.delete(key);
}

function randomInsertIndex() {
  const firstDelayedIndex = state.randomIndex + RANDOM_NEW_IMAGE_DELAY;
  const start = Math.min(Math.max(state.randomIndex + 1, firstDelayedIndex), state.randomOrder.length);
  if (start >= state.randomOrder.length) return state.randomOrder.length;
  return start + Math.floor(Math.random() * (state.randomOrder.length - start + 1));
}

async function refreshRandomFolderFiles(force = false) {
  if (!state.randomOrder.length || !state.filePath || currentTempPastedFile) return;

  const now = performance.now();
  if (!force && now - state.lastRandomRefreshAt < RANDOM_REFRESH_INTERVAL_MS) return;
  state.lastRandomRefreshAt = now;

  let refreshed;
  if (state.mode === 'multi' || state.mode === 'categorized' || state.mode === 'list') {
    // Multi-folder and categorized modes, and a list from Personal Media Viewer, maintain their own filtered aggregation
    // in state.folderFiles. Re-scanning the raw on-disk folder here would ignore
    // the active folder/category filter and pull siblings from other categories
    // into the deck. Stay within the filtered set; rescans update it elsewhere.
    refreshed = uniqueFiles(state.folderFiles);
  } else {
    try {
      refreshed = uniqueFiles(await window.imageAPI.getFolderFiles(state.filePath));
    } catch (error) {
      debugLog('random:refresh-error', { error: error?.message || String(error) });
      return;
    }
  }

  const refreshedKeys = new Set(refreshed.map(fileKey));
  const newFiles = refreshed.filter(file => !state.randomKnownFiles.has(fileKey(file)));

  state.folderFiles = refreshed;
  state.folderIndex = indexOfFile(state.folderFiles, state.filePath);

  // When more files are new than the deck even holds, this isn't an incremental
  // update — the active set was replaced (different root, different folder mode).
  // Splicing them in one at a time would be thousands of O(n) inserts to patch a
  // deck that is about to be worthless anyway. Deal a fresh one instead.
  if (newFiles.length > state.randomOrder.length) {
    buildRandomOrder(refreshed, state.filePath);
    debugLog('random:refresh-rebuilt', { added: newFiles.length, order: state.randomOrder.length });
    return;
  }

  // Re-anchor on the deck's own current entry, not on whatever is displayed.
  // Arrow browsing walks the filtered list and deliberately leaves the deck
  // position alone, so the two legitimately differ mid-slideshow; anchoring on
  // state.filePath here would silently drag the slideshow to wherever the user
  // had browsed to, which is exactly the thread it is supposed to keep.
  const anchor = state.randomOrder[state.randomIndex] ?? state.filePath;

  state.randomOrder = state.randomOrder.filter((file, index) => {
    return index <= state.randomIndex || refreshedKeys.has(fileKey(file));
  });

  if (!state.randomOrder.some(file => fileKey(file) === fileKey(anchor))) {
    state.randomOrder.splice(Math.max(0, state.randomIndex), 0, anchor);
  }

  state.randomIndex = state.randomOrder.findIndex(file => fileKey(file) === fileKey(anchor));
  if (state.randomIndex < 0) state.randomIndex = 0;

  for (const file of shuffleFiles(newFiles.filter(file => !leftOutOfShuffle(file)))) {
    state.randomOrder.splice(randomInsertIndex(), 0, file);
  }

  setRandomKnownFiles(refreshed);
  debugLog('random:refresh', {
    known: state.randomKnownFiles.size,
    added: newFiles.length,
    index: state.randomIndex,
    order: state.randomOrder.length,
  });
}

async function reshuffleRandomDeck() {
  await refreshRandomFolderFiles(true);
  // The deck's last entry, not the displayed file — a detour taken with the
  // arrows shouldn't decide which image the fresh deck avoids opening on.
  const previousFile = state.randomOrder[state.randomIndex] ?? state.filePath;
  const files = state.folderFiles.length ? state.folderFiles : state.randomOrder;
  const nextDeck = shuffleFiles(shufflePool(uniqueFiles(files), fileKey(previousFile)));

  if (nextDeck.length > 1 && fileKey(nextDeck[0]) === fileKey(previousFile)) {
    const swapIndex = 1 + Math.floor(Math.random() * (nextDeck.length - 1));
    [nextDeck[0], nextDeck[swapIndex]] = [nextDeck[swapIndex], nextDeck[0]];
  }

  state.randomOrder = nextDeck;
  state.randomIndex = -1;
  setRandomKnownFiles(files);
}

// Membership test for the active set, rebuilt only when the array itself is
// swapped — every path that changes the deck (aggregation, prune, refresh)
// assigns a new state.folderFiles rather than mutating it.
let folderKeySetSource = null;
let folderKeySet = new Set();
function activeFileKeys() {
  if (folderKeySetSource !== state.folderFiles) {
    folderKeySetSource = state.folderFiles;
    folderKeySet = new Set(state.folderFiles.map(fileKey));
  }
  return folderKeySet;
}

async function navigateRandomNext(how) {
  await refreshRandomFolderFiles(false);

  // The shuffled deck outlives a single slideshow run on purpose, which means it
  // can also outlive the file set it was dealt from — switching categorized root
  // or folder mode replaces state.folderFiles wholesale while the deck stands.
  // Skip anything that is no longer in the active set; running off the end deals
  // a fresh deck, so a wholesale switch heals itself on the next advance. The picture
  // already on screen is skipped too: loading it again only throws its zoom away.
  const current = fileKey(state.filePath);
  const nextUsable = index => {
    const active = activeFileKeys();
    while (index < state.randomOrder.length) {
      const key = fileKey(state.randomOrder[index]);
      if (active.has(key) && key !== current) break;
      index++;
    }
    return index;
  };
  let nextIndex = nextUsable(state.randomIndex + 1);
  if (nextIndex >= state.randomOrder.length) {
    await reshuffleRandomDeck();
    nextIndex = nextUsable(0);
  }

  const next = state.randomOrder[nextIndex];
  if (!next) return false;
  state.randomIndex = nextIndex;
  loadFile(next, { fromRandom: true, how });
  return true;
}

function navigateRandomPrev() {
  if (state.randomIndex <= 0) return false;
  state.randomIndex--;
  const prev = state.randomOrder[state.randomIndex];
  if (!prev) return false;
  loadFile(prev, { fromRandom: true, how: 'prev' });
  return true;
}

// Every advance restarts the slideshow clock, not just the slideshow's own tick.
// The arrow keys and edge arrows stay live while a slideshow runs, and without
// this a manual step only inherits whatever was left of the interrupted interval
// — stepping 3.4s into a 4s slideshow left the image the user chose on screen for
// 369ms before the pending tick replaced it. Each image gets its full duration.
function noteNavigatedForSlideshow(advanced) {
  if (advanced && state.slideshow) scheduleSlideshowNext();
  return advanced;
}

async function navigateNext() {
  if (state.labelsPending) await state.labelsPending;
  if (!state.folderFiles.length) return false;
  const now = performance.now();
  lastNavigationBlockedByThrottle = false;
  if (now - lastNavTime < NAV_MIN_INTERVAL) {
    lastNavigationBlockedByThrottle = true;
    return false;
  }
  lastNavTime = now;

  if (state.randomize) {
    return noteNavigatedForSlideshow(await navigateRandomNext('random'));
  }

  const next = state.folderIndex + 1;
  if (next >= state.folderFiles.length) return false;
  loadFile(state.folderFiles[next], { index: next, how: 'next' });
  return noteNavigatedForSlideshow(true);
}

function navigatePrev() {
  if (state.labelsPending) {
    state.labelsPending.then(navigatePrev);
    return true;
  }
  if (!state.folderFiles.length) return false;
  const now = performance.now();
  lastNavigationBlockedByThrottle = false;
  if (now - lastNavTime < NAV_MIN_INTERVAL) {
    lastNavigationBlockedByThrottle = true;
    return false;
  }
  lastNavTime = now;

  if (state.randomize) {
    return noteNavigatedForSlideshow(navigateRandomPrev());
  }

  const prev = state.folderIndex - 1;
  if (prev < 0) return false;
  loadFile(state.folderFiles[prev], { index: prev, how: 'prev' });
  return noteNavigatedForSlideshow(true);
}

// A slideshow always advances through the shuffled deck, whatever the browse
// order is set to. The two are deliberately independent: modification order is
// the right way to step through a folder by hand, and the worst possible way to
// run a slideshow over a burst-captured library, where consecutive files are
// frames of the same moment (measured: 39% of neighbours are under 1s apart).
// Manual navigation therefore leaves state.randomIndex alone — the slideshow
// keeps its own thread and resumes it on the next tick.
async function slideshowAdvance() {
  // Fewer than two images is nothing to advance *to*: the deck would exhaust,
  // reshuffle to the same single entry and reload it every interval, resetting
  // the user's zoom/pan each time. Report no-advance so the slideshow stops,
  // which is what sequential advance did at the end of a folder.
  if (state.folderFiles.length < 2) return false;
  const now = performance.now();
  lastNavigationBlockedByThrottle = false;
  if (now - lastNavTime < NAV_MIN_INTERVAL) {
    lastNavigationBlockedByThrottle = true;
    return false;
  }
  lastNavTime = now;
  return navigateRandomNext('slideshow');
}

// Legacy wrapper; goes forward for delta > 0
function navigateFolder(delta) {
  if (delta > 0) void navigateNext();
  else navigatePrev();
}

// ==============================
// Folder Modes (Multi-Folder / Categorized)
// ==============================
function baseName(p) {
  return String(p || '').replace(/\\/g, '/').split('/').filter(Boolean).pop() || '';
}

function parentFolder(filePath) {
  const normalized = String(filePath || '').replace(/\\/g, '/');
  const index = normalized.lastIndexOf('/');
  if (index <= 0) return '';
  return normalized.slice(0, index).replace(/\//g, '\\');
}

function enabledMultiFolders() {
  return state.multiFolders.filter(folder => state.multiFolderFilter.has(fileKey(folder)));
}

function persistMultiFolderFilter() {
  localStorage.setItem('imageViewer.multiFolderFilter', JSON.stringify([...state.multiFolderFilter]));
}

function normalizeMultiFolderFilter({ defaultAll = true } = {}) {
  const folderKeys = new Set(state.multiFolders.map(fileKey));
  state.multiFolderFilter = new Set([...state.multiFolderFilter].filter(key => folderKeys.has(key)));
  if (defaultAll && !state.multiFolderFilter.size) {
    state.multiFolderFilter = new Set(folderKeys);
  }
  persistMultiFolderFilter();
}

function nextAnimationFrame() {
  return new Promise(resolve => requestAnimationFrame(() => resolve()));
}

function beginFolderModeLoad(mode, message) {
  const sequence = ++folderModeLoadSequence;
  folderPanel.classList.add('loading');
  folderPanel.dataset.loadingMode = mode;
  // Kept so noteCategorizedScanProgress can re-render this same message with a
  // live count appended, without hardcoding a copy of the caller's wording.
  folderPanel.dataset.loadingLabel = message;
  if (folderLoadingText) folderLoadingText.textContent = message;
  if (folderLoading) folderLoading.hidden = false;
  return sequence;
}

function isCurrentFolderModeLoad(sequence, mode) {
  return sequence === folderModeLoadSequence && viewedFolderTab === mode;
}

function endFolderModeLoad(sequence) {
  if (sequence !== folderModeLoadSequence) return;
  folderPanel.classList.remove('loading');
  delete folderPanel.dataset.loadingMode;
  delete folderPanel.dataset.loadingLabel;
  if (folderLoading) folderLoading.hidden = true;
}

// Something the user did since goes before a load still on its way.
function cancelFolderModeLoad() {
  endFolderModeLoad(folderModeLoadSequence);
  folderModeLoadSequence++;
}

function setFolderPanelOpen(open) {
  folderPanel.classList.toggle('open', open);
}

function toggleFolderPanelOpen() {
  setFolderPanelOpen(!folderPanel.classList.contains('open'));
}

function renderFolderButton() {
  let label = 'Open';
  if (state.mode === 'multi') {
    const enabled = enabledMultiFolders();
    label = !state.multiFolders.length
      ? 'Open'
      : enabled.length === 1
      ? baseName(enabled[0])
      : `${enabled.length} / ${state.multiFolders.length} folders`;
  } else if (state.mode === 'categorized') {
    label = state.categorizedRoot ? baseName(state.categorizedRoot) : 'Categorized';
  }
  folderButtonLabel.textContent = label;
  btnFolder.classList.toggle('mode-multi', state.mode === 'multi');
  btnFolder.classList.toggle('mode-categorized', state.mode === 'categorized');
}

function renderFolderPanelSections() {
  folderModeTabs.forEach(tab => {
    tab.classList.toggle('active', tab.dataset.mode === viewedFolderTab);
    tab.classList.toggle('current-mode', tab.dataset.mode === state.mode);
  });
  folderSectionMulti.classList.toggle('visible', viewedFolderTab === 'multi');
  folderSectionCategorized.classList.toggle('visible', viewedFolderTab === 'categorized');
}

// Oldest first, so the sequence runs the way Explorer lays a chronological
// folder out: the newest image is the far right end, Right walks towards newer,
// Left towards older. Anything that wants "the newest" therefore takes the last
// entry, not the first — use newestFile() rather than indexing [0].
function applyAggregatedFolderFiles(images) {
  const files = images
    .slice()
    .sort((a, b) => a.modifiedMs - b.modifiedMs)
    .map(image => image.path);

  state.folderFiles = files;
  state.folderIndex = indexOfFile(files, state.filePath);
  renderPositionDisplay();
  return files;
}

// The most recent image in an ordered deck — its last entry. Every "open on the
// newest" default goes through here so the ordering lives in one place.
function newestFile(files) {
  return files[files.length - 1] || null;
}

// Drop one file from the active deck without rebuilding it from the aggregation
// it came from. Used when the aggregation can't answer yet (a categorized scan
// still streaming) but a single file is known to have left the filter.
function pruneFolderFile(path) {
  const key = fileKey(path);
  const files = state.folderFiles.filter(file => fileKey(file) !== key);
  state.folderFiles = files;
  state.folderIndex = indexOfFile(files, state.filePath);
  renderPositionDisplay();
  return files;
}

// --- Multi-folder mode ---

function renderMultiFolderList() {
  multiFolderListEl.innerHTML = '';
  normalizeMultiFolderFilter({ defaultAll: false });
  if (!state.multiFolders.length) {
    const empty = document.createElement('div');
    empty.className = 'categories-empty';
    empty.textContent = 'No folders added yet.';
    multiFolderListEl.append(empty);
    return;
  }
  for (const folder of state.multiFolders) {
    const row = document.createElement('div');
    row.className = 'multi-folder-row';
    const checkbox = document.createElement('input');
    checkbox.type = 'checkbox';
    checkbox.checked = state.multiFolderFilter.has(fileKey(folder));
    checkbox.addEventListener('change', () => toggleMultiFolder(folder));
    const name = document.createElement('span');
    name.className = 'multi-folder-name';
    name.textContent = baseName(folder);
    name.title = folder;
    const removeButton = document.createElement('button');
    removeButton.type = 'button';
    removeButton.className = 'multi-folder-remove';
    removeButton.textContent = '✕';
    removeButton.title = `Remove ${folder}`;
    removeButton.addEventListener('click', (e) => {
      e.stopPropagation();
      removeMultiFolder(folder);
    });
    row.append(checkbox, name, removeButton);
    multiFolderListEl.append(row);
  }
}

// Only the change, for the same reason as saveAppSettings: this window's list may be days old.
function persistMultiFolders(change) {
  window.imageAPI.changeMultiFolders(change).catch(() => {});
}

function recomputeMultiFolderFiles() {
  return applyAggregatedFolderFiles(state.multiImages.filter(image => mayBrowseTo(image.path)));
}

async function enterMultiMode({ loadSequence: sequence = null } = {}) {
  if (!state.multiFolders.length) {
    if (sequence && !isCurrentFolderModeLoad(sequence, 'multi')) return null;
    setActiveFolderMode('multi');
    state.multiImages = [];
    applyAggregatedFolderFiles([]);
    renderFolderButton();
    return null;
  }
  normalizeMultiFolderFilter({ defaultAll: false });
  const folders = enabledMultiFolders();
  if (!folders.length) {
    if (sequence && !isCurrentFolderModeLoad(sequence, 'multi')) return null;
    setActiveFolderMode('multi');
    state.multiImages = [];
    applyAggregatedFolderFiles([]);
    renderFolderButton();
    return null;
  }
  let images;
  try {
    images = await window.imageAPI.listMultiFolderFiles(folders);
  } catch (error) {
    if (sequence && !isCurrentFolderModeLoad(sequence, 'multi')) return null;
    showToast(errorText(error));
    return null;
  }
  if (sequence && !isCurrentFolderModeLoad(sequence, 'multi')) return null;
  state.multiImages = images;
  setActiveFolderMode('multi');
  renderFolderButton();
  loadKnownLabels(folders);
  const filtered = recomputeMultiFolderFiles();
  return newestFile(filtered);
}

async function addMultiFolder() {
  const folderPath = await window.imageAPI.chooseMultiFolder();
  if (!folderPath) return;
  const key = fileKey(folderPath);
  if (state.multiFolders.some(folder => fileKey(folder) === key)) {
    showToast('Folder already added');
    return;
  }
  state.multiFolders.push(folderPath);
  state.multiFolderFilter.add(key);
  persistMultiFolderFilter();
  renderMultiFolderList();
  persistMultiFolders({ add: [folderPath] });
  await reloadMultiFolderFiles((firstPath) => {
    if (firstPath && !containsFile(state.folderFiles, state.filePath)) {
      loadFile(firstPath);
    } else {
      resyncRandomOrderAfterFilterChange();
    }
  });
}

async function openFileInMultiFolderMode(filePath, loadOptions = {}) {
  if (!filePath) return;
  cancelFolderModeLoad();
  const folder = parentFolder(filePath);
  if (folder) {
    const key = fileKey(folder);
    if (!state.multiFolders.some(item => fileKey(item) === key)) {
      state.multiFolders.push(folder);
      persistMultiFolders({ add: [folder] });
    }
    state.multiFolderFilter = new Set([key]);
    persistMultiFolderFilter();
    renderMultiFolderList();
    await enterMultiMode();
  } else {
    setActiveFolderMode('multi');
    renderFolderButton();
  }
  await loadFile(filePath, { how: 'open', ...loadOptions });
  viewedFolderTab = 'multi';
  renderFolderPanelSections();
}

async function removeMultiFolder(folder) {
  const key = fileKey(folder);
  state.multiFolders = state.multiFolders.filter(item => fileKey(item) !== key);
  state.multiFolderFilter.delete(key);
  persistMultiFolderFilter();
  renderMultiFolderList();
  persistMultiFolders({ remove: [folder] });
  if (!state.multiFolders.length) {
    await reloadMultiFolderFiles();
    return;
  }
  await reloadMultiFolderFiles((firstPath) => {
    if (!containsFile(state.folderFiles, state.filePath)) {
      if (firstPath) {
        loadFile(firstPath);
      } else {
        showToast('No images found in the remaining folders');
      }
    } else {
      resyncRandomOrderAfterFilterChange();
    }
  });
}

async function toggleMultiFolder(folder) {
  const key = fileKey(folder);
  if (state.multiFolderFilter.has(key)) {
    state.multiFolderFilter.delete(key);
  } else {
    state.multiFolderFilter.add(key);
  }
  persistMultiFolderFilter();
  renderMultiFolderList();
  await reloadMultiFolderFiles((firstPath) => {
    if (!containsFile(state.folderFiles, state.filePath)) {
      if (firstPath) {
        loadFile(firstPath);
      } else {
        showToast('No folders are enabled');
      }
    } else {
      resyncRandomOrderAfterFilterChange();
    }
  });
}

async function activateMultiTab({ loadSequence: sequence = null } = {}) {
  if (!state.multiFolders.length) return;
  const firstPath = await enterMultiMode({ loadSequence: sequence });
  if (sequence && !isCurrentFolderModeLoad(sequence, 'multi')) return;
  if (firstPath) await loadFile(firstPath);
}

// Re-list the enabled multi-folders behind the folder-panel spinner (listing big
// folders isn't instant), then hand the first image to `onResult` — but only
// while this load is still the current one, so a superseded reload can't navigate.
async function reloadMultiFolderFiles(onResult) {
  const sequence = beginFolderModeLoad('multi', 'Loading folders…');
  await nextAnimationFrame();
  if (!isCurrentFolderModeLoad(sequence, 'multi')) {
    endFolderModeLoad(sequence);
    return;
  }
  try {
    const firstPath = await enterMultiMode({ loadSequence: sequence });
    if (!isCurrentFolderModeLoad(sequence, 'multi')) return;
    if (onResult) onResult(firstPath);
  } finally {
    endFolderModeLoad(sequence);
  }
}

// --- View: what is shown, blurred or left out (media-filter.js) ---
//
// It decides what browsing leads to. A picture the user opens is always shown, and so is one no library knows:
// this is the app that opens any image on the machine.

// The type of an image nobody has sorted. Also media_labels.rs.
const NO_TYPE = 'Not sorted yet';
let viewSettings = { startupView: null, typesTicked: false, typesKnown: [] };

// Among the older categories, one that only named an NSFW level is not listed: its level decides.
const isLevelOnly = image => !state.types.length && image.category === NO_TYPE;

function inLibraryView(image) {
  return (state.categorizedCategoryFilter.has(image.category) || isLevelOnly(image))
    && mediaFilter.decide(image, state.view) !== 'hide';
}

// The library's word on a path, or null. Built once per set of images: asked for every file of a deck.
let labelIndexSource = null;
let labelIndex = new Map();
function labelFor(path) {
  if (state.mode === 'categorized') {
    if (labelIndexSource !== state.categorizedImages) {
      labelIndexSource = state.categorizedImages;
      labelIndex = new Map(state.categorizedImages.map(image => [fileKey(image.path), image]));
    }
    return labelIndex.get(fileKey(path)) || null;
  }
  return state.knownLabels.get(fileKey(path)) || null;
}

const isOpened = path => state.openedKey === fileKey(path);

// In plain folders only what is known to be left out is: an image still waiting for its full check is shown.
function mayBrowseTo(path) {
  const label = labelFor(path);
  if (!label || isOpened(path) || mediaFilter.levelOf(label) === 'not checked') return true;
  return mediaFilter.decide(label, state.view) !== 'hide';
}

// A shuffled library leaves out what is not fully checked instead of blurring half of it.
function leftOutOfShuffle(path) {
  if (state.mode !== 'categorized') return false;
  const label = labelFor(path);
  return !!label && mediaFilter.decide(label, state.view, { random: true }) === 'hide';
}

// The picture whose pixels are up. While the next one loads that is still the one before it.
let onScreenKey = null;

// --- A list from Personal Media Viewer (media-list.js) ---
//
// The window steps through the files that were on that app's page, in its order, and follows its NSFW view: a picture it
// hides is covered here within half a second. The window stays open; stepping on leads to what is still shown.
async function openMediaList(handed, file) {
  state.mediaList = mediaList.create(handed, { live: window.imageAPI.mediaLive, changed: followMediaList });
  // Not setActiveFolderMode: the browse mode the other windows open in is not this one's to change.
  state.mode = 'list';
  setRandomize(false);
  state.folderFiles = state.mediaList.files(file);
  await loadFile(file, { how: 'open' });
}

function leaveMediaList() {
  if (!state.mediaList) return;
  state.mediaList.stop();
  state.mediaList = null;
  document.body.classList.remove('is-covered');
}

function followMediaList() {
  if (!state.mediaList) return;
  const covered = document.body.classList.contains('is-covered');
  state.folderFiles = state.mediaList.files(state.filePath);
  state.folderIndex = indexOfFile(state.folderFiles, state.filePath);
  resyncRandomOrderAfterFilterChange();
  syncVeil();
  showName();
  renderPositionDisplay();
  // Covered is not viewed.
  const now = document.body.classList.contains('is-covered');
  if (now !== covered) { displayedMedia = displayedMedia && { ...displayedMedia, how: 'auto' }; logDisplayedMedia(!now); }
}

function showName() {
  const covered = document.body.classList.contains('is-covered');
  const name = covered ? '' : state.mediaList?.nameOf(state.filePath) || baseName(state.filePath);
  filenameDisplay.textContent = name;
  document.title = (name ? name + ' \u2014 ' : '') + 'Image Viewer';
}

function syncVeil() {
  if (state.mediaList) {
    const shown = state.mediaList.shownAs(state.filePath);
    // While the next picture loads, the pixels are still the last one's: its cover or blur stays until then.
    const loading = onScreenKey !== null && onScreenKey !== fileKey(state.filePath);
    const set = (name, on) => { if (on || !loading) document.body.classList.toggle(name, on); };
    set('is-covered', shown === 'hide');
    set('is-veiled', shown === 'blur');
    return;
  }
  const label = state.filePath && !isOpened(state.filePath) ? labelFor(state.filePath) : null;
  const plainFolder = state.mode !== 'categorized' && mediaFilter.levelOf(label) === 'not checked';
  const veiled = !!label && !plainFolder && mediaFilter.byLevel(label, state.view) !== 'show';
  // Never lift the blur early: it would uncover the previous picture until this one is up.
  if (!veiled && onScreenKey !== null && onScreenKey !== fileKey(state.filePath)) return;
  document.body.classList.toggle('is-veiled', veiled);
}

function notePictureOnScreen() {
  onScreenKey = fileKey(displayedMedia?.path);
  syncVeil();
  if (state.mediaList) showName();
}

// Asked for once the folder's pictures are listed; arrow keys wait for the answer, opening does not.
function loadKnownLabels(folders) {
  const root = state.categorizedRoot;
  const inside = root ? folders.filter(folder => `${fileKey(folder)}\\`.startsWith(`${fileKey(root)}\\`)) : [];
  state.knownLabels = new Map();
  if (!inside.length) return;
  const asked = window.imageAPI.getKnownLabels(root, inside).then(found => {
    if (state.labelsPending !== asked) return;
    state.knownLabels = new Map(found.map(image => [fileKey(image.path), image]));
    if (state.mode === 'multi') {
      recomputeMultiFolderFiles();
      resyncRandomOrderAfterFilterChange();
      syncVeil();
    }
  }).catch(error => {
    console.error('Reading the labels failed:', error);
    showToast('NSFW labels could not be read for this folder');
  }).finally(() => {
    if (state.labelsPending === asked) state.labelsPending = null;
  });
  state.labelsPending = asked;
}

// The first time images are sorted by type, what was ticked among the older categories is carried over.
// Afterwards the ticks follow the list when types are renamed, merged or split in the categorizer.
function noteTypes(types, cameFrom) {
  state.types = Array.isArray(types) ? types : [];
  const known = viewSettings.typesKnown;
  if (!state.types.length || known.join('\n') === state.types.join('\n')) return;
  viewSettings.typesKnown = state.types;
  if (viewSettings.typesTicked) {
    if (known.length && categorizedCategoryFilterExplicit) {
      state.categorizedCategoryFilter = new Set(mediaFilter.followTypes(state.categorizedCategoryFilter, known, state.types, cameFrom));
    }
  } else if (categorizedCategoryFilterExplicit) {
    const now = mediaFilter.carryOver(state.categorizedCategoryFilter, state.types);
    state.categorizedCategoryFilter = new Set(now.names);
    if (now.text) {
      state.view = mediaFilter.change(state.view, { text: now.text });
      viewSettings.startupView = mediaFilter.change(mediaFilter.normalize(viewSettings.startupView), { text: now.text });
    }
  }
  viewSettings.typesTicked = true;
  window.imageAPI.setViewSettings(viewSettings).catch(() => {});
  syncViewPanel();
}

// Rebuild the deck after the view changed. The picture on screen stays if it still belongs.
function applyView() {
  syncViewPanel();
  if (state.mode === 'categorized' || state.mode === 'multi') {
    const files = state.mode === 'categorized' ? recomputeCategorizedFolderFiles() : recomputeMultiFolderFiles();
    if (state.filePath && !isOpened(state.filePath) && !containsFile(files, state.filePath)) {
      if (files.length) loadFile(newestFile(files));
      else showToast('View leaves no images here');
    } else {
      resyncRandomOrderAfterFilterChange();
    }
  }
  syncVeil();
}

const btnView = document.getElementById('btn-view');
const viewPanel = document.getElementById('view-panel');
const viewControls = mediaViewPanel.create(viewPanel, {
  classes: { row: 'category-checkbox-row view-row', select: 'view-select', group: 'view-group', title: 'context-menu-title', preset: 'folder-mode-tab', button: 'settings-button' },
  onChange: changes => {
    state.view = mediaFilter.change(state.view, changes);
    applyView();
  },
  onSave: async () => {
    viewSettings.startupView = mediaFilter.normalize(state.view);
    await window.imageAPI.setViewSettings(viewSettings).catch(error => showToast(errorText(error)));
    syncViewPanel();
    showToast('New windows open with this view');
  },
});

function syncViewPanel() {
  btnView.textContent = mediaViewPanel.summary(state.view);
  viewControls.sync(state.view, viewSettings.startupView);
}

function setViewPanelOpen(open) {
  viewPanel.classList.toggle('open', open);
  btnView.setAttribute('aria-expanded', String(open));
  if (open) setFolderPanelOpen(false);
}

btnView.addEventListener('click', (e) => {
  e.stopPropagation();
  setViewPanelOpen(!viewPanel.classList.contains('open'));
});
document.addEventListener('pointerdown', (e) => {
  if (!viewPanel.contains(e.target) && !btnView.contains(e.target)) setViewPanelOpen(false);
});
// B held: see through the blur.
document.addEventListener('keyup', (e) => {
  if (e.key === 'b' || e.key === 'B') document.body.classList.remove('reveal-held');
});
window.addEventListener('blur', () => document.body.classList.remove('reveal-held'));

// --- Categorized root mode ---

function renderCategorizedRootRow() {
  categorizedRootNameEl.textContent = state.categorizedRoot ? baseName(state.categorizedRoot) : 'No root chosen';
  categorizedRootNameEl.title = state.categorizedRoot || '';
}

function renderCategoriesPanel() {
  categoriesList.innerHTML = '';
  // A scan is running and we have nothing to show yet: report "loading" rather
  // than the misleading "no categorized images found" empty state. Suppressed
  // when the panel-level loading overlay (#folder-loading) is already up, so the
  // two spinners never stack.
  if (categorizedScanInFlight > 0 && !state.categorizedCategories.length
      && !folderPanel.classList.contains('loading')) {
    const loading = document.createElement('div');
    loading.className = 'categories-loading';
    const spinner = document.createElement('span');
    spinner.className = 'folder-loading-spinner';
    spinner.setAttribute('aria-hidden', 'true');
    const text = document.createElement('span');
    text.textContent = categorizedScanLabel('Loading categories…');
    loading.append(spinner, text);
    categoriesList.append(loading);
    return;
  }
  if (!state.categorizedCategories.length) {
    const empty = document.createElement('div');
    empty.className = 'categories-empty';
    empty.textContent = 'No categorized images found.';
    categoriesList.append(empty);
    return;
  }
  for (const category of state.categorizedCategories) {
    const row = document.createElement('label');
    row.className = 'category-checkbox-row';
    const checkbox = document.createElement('input');
    checkbox.type = 'checkbox';
    checkbox.checked = state.categorizedCategoryFilter.has(category.name);
    checkbox.addEventListener('change', () => toggleCategorizedCategory(category.name));
    const name = document.createElement('span');
    name.className = 'category-checkbox-name';
    name.textContent = category.name;
    const count = document.createElement('span');
    count.className = 'category-checkbox-count';
    count.textContent = String(category.count);
    row.append(checkbox, name, count);
    categoriesList.append(row);
  }
}

function persistCategorizedState() {
  categorizedCategoryFilterExplicit = true;
  window.imageAPI
    .setCategorizedState(state.categorizedRoot, [...state.categorizedCategoryFilter])
    .catch(() => {});
}

function recomputeCategorizedFolderFiles() {
  const filtered = state.categorizedScanned
    ? state.categorizedImages.filter(inLibraryView)
    : usableImagesFromPartialScan(state.categorizedImages);
  return applyAggregatedFolderFiles(filtered);
}

// Filters a scan's partial results down to what the current filter allows,
// before the full set (and therefore the full list of available categories) is
// known. It deliberately does NOT reconcile state.categorizedCategoryFilter
// against what has been seen so far, the way the completed scan does: a
// persisted category whose images simply haven't been hashed yet would look
// unavailable and get dropped from the filter for good. An explicit filter is
// honoured as-is; a default-all filter accepts anything.
function usableImagesFromPartialScan(images) {
  const allowed = categorizedCategoryFilterExplicit ? state.categorizedCategoryFilter : null;
  return images.filter(image => (!allowed || allowed.has(image.category) || isLevelOnly(image)) && mediaFilter.decide(image, state.view) !== 'hide');
}

// Whether a scan's results should still drive the viewer.
//
// A scan started from the folder panel carries a loadSequence and is superseded
// the usual way. Startup's scan has none — and it used to finish before the user
// could touch anything, because the overlay covered the window for the whole
// scan. Now that the first image appears while the rest streams in, they can
// switch to multi-folder mode mid-scan, so a late batch (or the completing scan
// itself) must not drag them back to categorized and replace their deck.
function categorizedScanStillOwnsUi(sequence, scanNumber) {
  if (scanNumber < categorizedScanApplied) return false;
  return sequence
    ? isCurrentFolderModeLoad(sequence, 'categorized')
    : state.mode === 'categorized';
}

// Resolves as soon as *an* image is available, not when the scan finishes.
//
// On a 10k+ library the full scan takes far longer than anyone wants to stare at
// a spinner, and every image was previously withheld until the last file had been
// hashed. With `eager`, the first streamed batch is enough to return a file to
// display; the scan carries on in the background and finalises the real state
// (full list, category counts, filter reconciliation) when it completes.
//
// `newRoot`: the user picked another library, so its types all start ticked. That waits for
// the scan to succeed: a folder that is no library must not cost the ticks of the one that is.
async function enterCategorizedMode(root, { loadSequence: sequence = null, force = false, eager = false, newRoot = false } = {}) {
  categorizedScanInFlight++;
  // Surface the in-list spinner immediately for callers that scan without the
  // panel-level loading overlay (e.g. the startup auto-slideshow scan).
  renderCategoriesPanel();

  const scanNumber = ++categorizedScanSequence;
  const scanId = `scan-${scanNumber}`;
  const partialImages = [];
  let lastDeckPublishAt = 0;
  let settleEager = () => {};
  const eagerFirstImage = new Promise(resolve => {
    let settled = false;
    settleEager = value => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
  });

  const unlisten = await window.imageAPI
    .onCategorizedScanProgress(payload => {
      if (payload?.scanId !== scanId || payload?.root !== root) return;
      noteCategorizedScanProgress(payload);
      if (!eager || !payload.images?.length) return;
      if (!categorizedScanStillOwnsUi(sequence, scanNumber)) return;
      // Appended one by one rather than push(...batch): a warm-cache scan drains
      // thousands of images inside a single emit interval, and spreading a batch
      // that size passes every element as a separate argument — which blows the
      // engine's argument limit and throws instead of loading the library.
      for (const image of payload.images) partialImages.push(image);

      // Rebuilding the deck re-filters and re-sorts everything accumulated so
      // far, so doing it on every event would cost a sort of a growing (up to
      // 20k+) array many times a second on the UI thread — worst exactly during
      // the long cold scan this is meant to smooth out. The first usable batch
      // publishes immediately (that's what puts an image on screen); after that
      // the deck catches up on an interval, and finalize() has the last word.
      const now = performance.now();
      if (lastDeckPublishAt && now - lastDeckPublishAt < PARTIAL_DECK_REBUILD_INTERVAL_MS) return;

      const usable = usableImagesFromPartialScan(partialImages);
      if (!usable.length) return;
      lastDeckPublishAt = now;
      // Publish the provisional deck *before* settling the promise, so the
      // awaiting caller's loadFile() finds a categorized deck already in place —
      // otherwise it falls back to listing the first image's raw on-disk folder,
      // which is neither the categorized set nor cheap.
      state.categorizedRoot = root;
      // The labels come with it: without them nothing of this is blurred, and a changed view
      // finds no images to show.
      state.categorizedImages = partialImages.slice();
      setActiveFolderMode('categorized');
      settleEager(newestFile(applyAggregatedFolderFiles(usable)));
    })
    .catch(() => null);

  const finalize = (async () => {
    try {
      let scan;
      try {
        scan = await window.imageAPI.scanCategorizedRoot(root, force, scanId);
      } catch (error) {
        if (!sequence || isCurrentFolderModeLoad(sequence, 'categorized')) showToast(errorText(error));
        return null;
      }
      if (!categorizedScanStillOwnsUi(sequence, scanNumber)) return null;
      categorizedScanApplied = scanNumber;

      if (newRoot) {
        categorizedCategoryFilterExplicit = false;
        state.categorizedCategoryFilter = new Set();
      }
      state.categorizedRoot = scan.root;
      state.categorizedImages = scan.images;
      state.categorizedCategories = scan.categories;
      state.categorizedScanned = true;
      noteTypes(scan.types, scan.cameFrom);

      // Ticks stay as they are, also of a type that has no images at the moment: dropping
      // those hid every image sorted into a new type later on.
      if (!categorizedCategoryFilterExplicit) state.categorizedCategoryFilter = new Set(allCategoryNames());

      setActiveFolderMode('categorized');
      renderFolderButton();
      renderCategorizedRootRow();
      renderCategoriesPanel();
      persistCategorizedState();

      const filtered = recomputeCategorizedFolderFiles();
      // The eager path built its deck (and, in a slideshow, its shuffle) from the
      // first batch alone. Now that every image is known, rebuild around whatever
      // is currently on screen so the rest of the library is actually reachable.
      if (eager) resyncRandomOrderAfterFilterChange();
      syncVeil();
      return newestFile(filtered);
    } finally {
      unlisten?.();
      categorizedScanProgress = null;
      categorizedScanInFlight--;
      // Clear a lingering spinner if the scan ended with no data (error/empty).
      if (categorizedScanInFlight === 0 && !state.categorizedCategories.length) {
        renderCategoriesPanel();
      }
    }
  })();

  // Always settle the eager promise off the finished scan too, so a scan that
  // resolves from cache (no progress events at all), finds nothing, or fails
  // still resolves the race instead of hanging startup on a spinner forever.
  finalize.then(settleEager, () => settleEager(null));

  return eager ? Promise.race([eagerFirstImage, finalize]) : finalize;
}

async function toggleCategorizedCategory(name) {
  if (state.categorizedCategoryFilter.has(name)) {
    state.categorizedCategoryFilter.delete(name);
  } else {
    state.categorizedCategoryFilter.add(name);
  }
  persistCategorizedState();
  const filtered = recomputeCategorizedFolderFiles();
  if (!containsFile(filtered, state.filePath)) {
    if (filtered.length) {
      loadFile(newestFile(filtered));
    } else {
      showToast('No images match the selected categories');
    }
  } else {
    resyncRandomOrderAfterFilterChange();
  }
}

// Every type there is, and not only the listed ones: those are the ones with images.
function allCategoryNames() {
  return [...state.types, ...state.categorizedCategories.map(category => category.name)];
}

function setAllCategorizedCategories(checked) {
  state.categorizedCategoryFilter = new Set(checked ? allCategoryNames() : []);
  renderCategoriesPanel();
  persistCategorizedState();
  const filtered = recomputeCategorizedFolderFiles();
  if (!containsFile(filtered, state.filePath)) {
    if (filtered.length) {
      loadFile(newestFile(filtered));
    } else {
      showToast('No images match the selected categories');
    }
  } else {
    resyncRandomOrderAfterFilterChange();
  }
}

// ==============================
// Right-click "Move to category" + instant filter (categorized mode)
// ==============================
// Matched through fileKey like every other path lookup: Windows paths are
// case-insensitive, and an exact === here silently finds nothing whenever the
// displayed path is cased differently from the scan's listing.
function categorizedImageEntry(path) {
  const key = fileKey(path);
  return state.categorizedImages.find(image => fileKey(image.path) === key) || null;
}

function categoryForPath(path) {
  const entry = categorizedImageEntry(path);
  return entry ? entry.category : null;
}

// Reflect a category change locally so counts and the filter panel update
// without re-hashing the whole root; the sidecar on disk is the source of
// truth on the next rescan. Returns whether the image was actually found in
// state.categorizedImages — a caller can't recompute the deck from that list
// if the image isn't in it (see categorizeImage).
function applyLocalCategoryChange(path, category) {
  const entry = categorizedImageEntry(path);
  const previous = entry ? entry.category : null;
  if (previous === category) return true;
  if (entry) entry.category = category;

  if (previous) {
    const prevCategory = state.categorizedCategories.find(item => item.name === previous);
    if (prevCategory) prevCategory.count = Math.max(0, prevCategory.count - 1);
  }
  let nextCategory = state.categorizedCategories.find(item => item.name === category);
  if (!nextCategory) {
    nextCategory = { name: category, count: 0 };
    state.categorizedCategories.push(nextCategory);
  }
  nextCategory.count += 1;

  renderCategoriesPanel();
  // Falling off the end here returned undefined, so categorizeImage's `known`
  // was falsy on every real category change and it always took the prune
  // branch. Moving an image to a category that is still *in* the active filter
  // therefore dropped it out of the deck anyway: the position counter fell by
  // one and the image became unreachable with the arrows until a rescan.
  return !!entry;
}

// Write the new category to the sidecar, update local counts, and — when the
// image lands in a category that's currently filtered out — instantly drop it
// from the view by advancing to its neighbour in the filtered list.
async function categorizeImage(path, category) {
  if (!state.categorizedRoot) return;
  try {
    await window.imageAPI.setImageCategory(state.categorizedRoot, path, category);
  } catch (error) {
    showToast(errorText(error));
    return;
  }

  const known = applyLocalCategoryChange(path, category);

  const wasIndex = indexOfFile(state.folderFiles, path);
  // A scan that is still streaming has published a deck (state.folderFiles) but
  // has not filled state.categorizedImages yet — that only happens when it
  // finalises. Recomputing from the empty list there would filter the live deck
  // down to nothing and strand the viewer on the image it was meant to drop, so
  // fall back to pruning the moved file out of the deck already on hand.
  const filtered = known ? recomputeCategorizedFolderFiles() : pruneFolderFile(path);

  // Still in the active filter — nothing leaves the view.
  if (state.categorizedCategoryFilter.has(category)) {
    showToast(`Moved to ${category}`);
    return;
  }

  // Instant filter: the image left the active view.
  if (!filtered.length) {
    showToast(`Moved to ${category}`);
    return;
  }
  await leaveFiledPicture(path, wasIndex, filtered);
  showToast(`Moved to ${category} — hidden`);
}

// `path` was just filed out of view, `filtered` is what is left and `wasIndex` its old place.
async function leaveFiledPicture(path, wasIndex, filtered) {
  // Leave along whichever order put this image on screen. If it is the deck's
  // current entry the slideshow surfaced it, so continue down the deck; taking
  // the modified-time neighbour there lands on the file written a fraction of
  // a second earlier, and in a burst-captured library that is the same picture
  // again — the move looks like it did nothing. If the user arrowed here
  // instead, the neighbour in the filtered list is genuinely the next image.
  const wasDeckEntry = fileKey(state.randomOrder[state.randomIndex] || '') === fileKey(path);
  // Also when it isn't the one on screen: the slideshow must not surface it.
  dropFromRandomOrder(path);
  if (fileKey(path) !== fileKey(state.filePath)) return;
  if (wasDeckEntry && await navigateRandomNext('auto')) return;
  loadFile(wasIndex < 0 ? newestFile(filtered) : filtered[Math.min(wasIndex, filtered.length - 1)]);
}

function appendLabelChoices(heading, choices, current, field, path) {
  const title = document.createElement('div');
  title.className = 'context-menu-title';
  title.textContent = heading;
  ctxCategorizeSection.append(title);
  for (const [value, label] of choices) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.classList.toggle('current', value === current);
    const name = document.createElement('span');
    name.textContent = label;
    const mark = document.createElement('span');
    mark.textContent = value === current ? '✓' : '';
    btn.append(name, mark);
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      setContextMenuOpen(false);
      if (value !== current) setLabelByHand(path, field, value, label);
    });
    ctxCategorizeSection.append(btn);
  }
}

async function setLabelByHand(path, field, value, label) {
  try {
    await window.imageAPI.setImageLabel(state.categorizedRoot, path, field, value);
  } catch (error) {
    showToast(errorText(error));
    return;
  }
  const wasIndex = indexOfFile(state.folderFiles, path);
  const image = categorizedImageEntry(path);
  if (image && field === 'type') applyLocalCategoryChange(path, value);
  else if (image) image[field] = value;
  // Set on the picture itself, it is no longer simply one the user opened.
  if (state.openedKey === fileKey(path)) state.openedKey = null;
  // Not applyView: that deals a new shuffle, or jumps to the newest image of the library.
  const files = recomputeCategorizedFolderFiles();
  const stays = containsFile(files, path);
  if (!stays && files.length) await leaveFiledPicture(path, wasIndex, files);
  syncVeil();
  showToast(stays ? `Set to ${label}` : `Set to ${label} — hidden`);
}

// Rebuild the "Move to category" portion of the right-click menu for `path`.
// Only shown when browsing a categorized root; lists every known category and
// marks the image's current one.
function buildCategorizeMenu(path) {
  ctxCategorizeSection.innerHTML = '';
  if (state.mode !== 'categorized' || !state.categorizedRoot || currentTempPastedFile) return;

  const separator = document.createElement('div');
  separator.className = 'context-menu-separator';
  ctxCategorizeSection.append(separator);

  const title = document.createElement('div');
  title.className = 'context-menu-title';
  title.textContent = state.types.length ? 'Set type' : 'Move to category';
  appendLabelChoices('NSFW level', mediaFilter.LEVELS.filter(([key]) => !['unsure', 'not checked'].includes(key)), mediaFilter.levelOf(categorizedImageEntry(path)), 'level', path);
  if (state.types.length) {
    appendLabelChoices('Set type', state.types.filter(name => name !== NO_TYPE).map(name => [name, name]), categoryForPath(path), 'type', path);
    return;
  }
  // Filed under a category that only names its level: that is set above.
  if (categoryForPath(path) === NO_TYPE) return;
  ctxCategorizeSection.append(title);

  if (!state.categorizedCategories.length) {
    const empty = document.createElement('div');
    empty.className = 'context-menu-empty';
    empty.textContent = 'No categories available';
    ctxCategorizeSection.append(empty);
    return;
  }

  const current = categoryForPath(path);
  for (const category of state.categorizedCategories) {
    const isCurrent = category.name === current;
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.classList.toggle('current', isCurrent);
    const name = document.createElement('span');
    name.textContent = category.name;
    const mark = document.createElement('span');
    mark.textContent = isCurrent ? '✓' : '';
    btn.append(name, mark);
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      setContextMenuOpen(false);
      if (!isCurrent) categorizeImage(path, category.name);
    });
    ctxCategorizeSection.append(btn);
  }
}

async function rescanCategorizedRoot() {
  if (!state.categorizedRoot) return;
  const sequence = beginFolderModeLoad('categorized', 'Rescanning…');
  await nextAnimationFrame();
  if (!isCurrentFolderModeLoad(sequence, 'categorized')) {
    endFolderModeLoad(sequence);
    return;
  }
  try {
    const firstPath = await enterCategorizedMode(state.categorizedRoot, { loadSequence: sequence, force: true });
    if (!isCurrentFolderModeLoad(sequence, 'categorized')) return;
    if (!containsFile(state.folderFiles, state.filePath)) {
      if (firstPath) {
        loadFile(firstPath);
      } else {
        showToast('No images match the selected categories');
      }
    } else {
      resyncRandomOrderAfterFilterChange();
    }
  } finally {
    endFolderModeLoad(sequence);
  }
}

async function chooseAndEnterCategorizedRoot() {
  const folderPath = await window.imageAPI.chooseCategorizedFolder();
  if (!folderPath) return;
  const sequence = beginFolderModeLoad('categorized', 'Loading categories…');
  await nextAnimationFrame();
  if (!isCurrentFolderModeLoad(sequence, 'categorized')) {
    endFolderModeLoad(sequence);
    return;
  }
  try {
    const firstPath = await enterCategorizedMode(folderPath, { loadSequence: sequence, newRoot: true });
    if (!isCurrentFolderModeLoad(sequence, 'categorized')) return;
    if (firstPath) loadFile(firstPath);
  } finally {
    endFolderModeLoad(sequence);
  }
}

// A fresh window starts in categorized mode but hasn't scanned (only the first
// window's auto-slideshow path scans at startup). When the user opens the folder
// panel on the categorized tab, kick off the scan with a spinner so categories
// appear instead of a permanently empty list. Only navigates to the first image
// when nothing is shown yet, so it never hijacks an image already on screen.
async function maybePopulateCategorizedPanel() {
  if (viewedFolderTab !== 'categorized') return;
  if (!state.categorizedRoot || state.categorizedScanned || categorizedScanInFlight > 0) return;
  const sequence = beginFolderModeLoad('categorized', 'Loading categories…');
  await nextAnimationFrame();
  if (!isCurrentFolderModeLoad(sequence, 'categorized')) {
    endFolderModeLoad(sequence);
    return;
  }
  try {
    const firstPath = await enterCategorizedMode(state.categorizedRoot, { loadSequence: sequence });
    if (!isCurrentFolderModeLoad(sequence, 'categorized')) return;
    if (firstPath && !state.filePath) await loadFile(firstPath);
  } finally {
    endFolderModeLoad(sequence);
  }
}

async function activateCategorizedTab({ loadSequence: sequence = null } = {}) {
  if (!state.categorizedRoot) return;
  const firstPath = await enterCategorizedMode(state.categorizedRoot, { loadSequence: sequence });
  if (sequence && !isCurrentFolderModeLoad(sequence, 'categorized')) return;
  if (firstPath) await loadFile(firstPath);
}

async function selectFolderTab(mode) {
  viewedFolderTab = mode;
  renderFolderPanelSections();
  const sequence = beginFolderModeLoad(
    mode,
    mode === 'multi' ? 'Loading folders…' : 'Loading categories…'
  );
  await nextAnimationFrame();
  if (!isCurrentFolderModeLoad(sequence, mode)) {
    endFolderModeLoad(sequence);
    return;
  }
  try {
    if (mode === 'multi') {
      await activateMultiTab({ loadSequence: sequence });
    } else if (mode === 'categorized') {
      await activateCategorizedTab({ loadSequence: sequence });
    }
  } finally {
    endFolderModeLoad(sequence);
  }
}

folderModeTabs.forEach(tab => {
  tab.addEventListener('click', (e) => {
    e.stopPropagation();
    selectFolderTab(tab.dataset.mode);
  });
});

btnFolder.addEventListener('click', (e) => {
  e.stopPropagation();
  const willOpen = !folderPanel.classList.contains('open');
  if (willOpen) {
    // Back to the tab that is loading, if one is. Showing the other one would make the load
    // look superseded, and a library scan of many seconds was thrown away for it.
    viewedFolderTab = folderPanel.dataset.loadingMode || state.mode;
    renderFolderPanelSections();
  }
  toggleFolderPanelOpen();
  if (willOpen) maybePopulateCategorizedPanel();
});

folderMultiAdd.addEventListener('click', (e) => {
  e.stopPropagation();
  addMultiFolder();
});

categorizedRootChoose.addEventListener('click', (e) => {
  e.stopPropagation();
  chooseAndEnterCategorizedRoot();
});

categoriesSelectAll.addEventListener('click', (e) => {
  e.stopPropagation();
  setAllCategorizedCategories(true);
});

categoriesSelectNone.addEventListener('click', (e) => {
  e.stopPropagation();
  setAllCategorizedCategories(false);
});

categoriesRescan.addEventListener('click', (e) => {
  e.stopPropagation();
  rescanCategorizedRoot();
});

folderPanel.addEventListener('click', (e) => e.stopPropagation());

// ==============================
// Open File Dialog
// ==============================
async function openFileDialog() {
  setFolderPanelOpen(false);
  const openAction = startDebugAction('open', 'Open');
  debugLog('open-dialog:start', {}, { action: openAction });
  const filePath = await window.imageAPI.openFile();
  debugLog('open-dialog:result', { filePath });
  if (filePath) await openFileInMultiFolderMode(filePath, { addToHistory: true });
}

// ==============================
// Zoom (Mouse Wheel)
// ==============================
imageContainer.addEventListener('wheel', (e) => {
  if (!state.filePath) return;
  e.preventDefault();
  if (!e.deltaY) return; // sideways only

  const rect = imageContainer.getBoundingClientRect();
  const cursorX = e.clientX - rect.left - rect.width / 2;
  const cursorY = e.clientY - rect.top - rect.height / 2;

  const oldZoom = state.zoom;
  const direction = e.deltaY < 0 ? 1 : -1;
  state.zoom = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, oldZoom * (direction > 0 ? ZOOM_FACTOR : 1 / ZOOM_FACTOR)));

  // Adjust pan to zoom toward cursor position
  const zoomRatio = state.zoom / oldZoom;
  state.panX = cursorX - (cursorX - state.panX) * zoomRatio;
  state.panY = cursorY - (cursorY - state.panY) * zoomRatio;

  if (direction > 0 && !zoomLogged) {
    zoomLogged = true;
    window.imageAPI.viewLogZoomed();
  }

  scheduleTransform();
}, { passive: false });

// ==============================
// CTRL+Drag 2D Rotation
// ==============================
function imageCenterPoint() {
  const rect = imageContainer.getBoundingClientRect();
  return {
    x: rect.left + rect.width / 2 + state.panX,
    y: rect.top + rect.height / 2 + state.panY,
  };
}

function pointerAngle(e) {
  const center = imageCenterPoint();
  return Math.atan2(e.clientY - center.y, e.clientX - center.x) * 180 / Math.PI;
}

function onRotationMouseDown(e) {
  if (!e.ctrlKey || e.button !== 0 || !state.filePath) return;

  e.preventDefault();

  state.rotationMouseDown = true;
  state.rotationStartAngle = pointerAngle(e);
  state.rotationBase = state.rotation;

  clearTimeout(state.rotationTimer);
  state.rotationTimer = setTimeout(() => {
    if (state.rotationMouseDown) {
      state.isRotating = true;
    }
  }, ROTATION_DELAY);
}

function onRotationMouseMove(e) {
  if (!state.isRotating) return;

  state.rotation = state.rotationBase + pointerAngle(e) - state.rotationStartAngle;

  scheduleTransform();
}

function onRotationMouseUp() {
  clearTimeout(state.rotationTimer);
  state.rotationMouseDown = false;
  state.isRotating = false;
  document.body.classList.remove('image-transforming');
}

imageContainer.addEventListener('mousedown', onRotationMouseDown);
document.addEventListener('mousemove', onRotationMouseMove);
document.addEventListener('mouseup', onRotationMouseUp);

// ==============================
// Pan (Drag without CTRL when zoomed)
// ==============================
imageContainer.addEventListener('mousedown', (e) => {
  if (e.ctrlKey || e.button !== 0 || !state.filePath) return;

  e.preventDefault();
  state.isPanning = true;
  state.panStartX = e.clientX;
  state.panStartY = e.clientY;
  state.panBaseX = state.panX;
  state.panBaseY = state.panY;
  imageContainer.style.cursor = 'grabbing';
});

document.addEventListener('mousemove', (e) => {
  if (!state.isPanning) return;

  state.panX = state.panBaseX + (e.clientX - state.panStartX);
  state.panY = state.panBaseY + (e.clientY - state.panStartY);
  scheduleTransform();
});

document.addEventListener('mouseup', () => {
  if (state.isPanning) {
    state.isPanning = false;
    imageContainer.style.cursor = '';
    document.body.classList.remove('image-transforming');
  }
});

// ==============================
// Copy to Clipboard
// ==============================
async function copyToClipboard() {
  if (!state.filePath) return;
  const copyAction = startDebugAction('copy', 'Copy');
  debugLog('copy:start', { filePath: state.filePath, fileBacked: state.fileBacked }, { action: copyAction });
  if (!state.fileBacked) {
    debugLog('copy:blocked', { reason: 'not file backed' });
    showToast('Cannot copy this image format');
    return;
  }
  try {
    const ok = await window.imageAPI.copyImage(state.filePath);
    debugLog('copy:result', { ok });
    showToast(ok ? 'Copied to clipboard' : 'Cannot copy this image format');
  } catch (error) {
    debugLog('copy:error', { error: error?.message || String(error) });
    showToast('Failed to copy image');
  }
}

async function pasteFromClipboard() {
  if (!currentDebugAction('paste') || performance.now() - lastPasteInputAt > 500) {
    startDebugAction('paste', 'Paste');
  }
  lastPasteAttemptAt = performance.now();
  debugState.counters.pasteAttempts++;
  debugLog('paste:native-start', { attemptAt: lastPasteAttemptAt });
  await logClipboardDebug('before-native-paste');
  try {
    const result = await window.imageAPI.pasteFromClipboard();
    debugLog('paste:native-result', result || null);
    if (!(await openPastedFile(result))) {
      debugState.counters.pasteFailures++;
      await logClipboardDebug('native-no-compatible-image');
      showToast('No compatible image in clipboard');
    }
  } catch (error) {
    debugState.counters.pasteFailures++;
    debugLog('paste:native-error', { error: error?.message || String(error) });
    await logClipboardDebug('native-error');
    showToast('Failed to paste image');
  }
  if (debugState.visible) renderDebugConsole();
}

async function openPastedFile(result) {
  if (result?.type !== 'file' || !result.filePath) {
    debugLog('paste:open-skipped', { result });
    return false;
  }
  debugLog('paste:open-file', result);
  if (result.temporary) {
    await loadFile(result.filePath, { addToHistory: true, temporary: true });
  } else {
    await openFileInMultiFolderMode(result.filePath, { addToHistory: true });
  }
  lastSuccessfulPasteAt = performance.now();
  debugState.counters.pasteSuccesses++;
  debugLog('paste:success', { filePath: result.filePath, temporary: !!result.temporary });
  showToast('Pasted image');
  return true;
}

function extensionFromPastedImage(file) {
  const nameExt = file.name?.match(/\.([a-z0-9]+)$/i)?.[1]?.toLowerCase();
  if (nameExt && IMAGE_EXTS.test(`.${nameExt}`)) return nameExt;

  switch (file.type.toLowerCase()) {
    case 'image/png':
    case 'image/x-png':
      return 'png';
    case 'image/jpeg':
    case 'image/jpg':
    case 'image/pjpeg':
      return 'jpg';
    case 'image/bmp':
    case 'image/x-ms-bmp':
      return 'bmp';
    case 'image/vnd.microsoft.icon':
    case 'image/x-icon':
      return 'ico';
    case 'image/svg+xml':
      return 'svg';
    case 'image/tif':
    case 'image/tiff':
      return 'tiff';
    default:
      return file.type.toLowerCase().replace(/^image\//, '').replace(/[^a-z0-9]/g, '');
  }
}

async function savePastedBrowserFile(file) {
  if (!file) return false;
  const isImageType = file.type?.toLowerCase().startsWith('image/');
  const isImageName = IMAGE_EXTS.test(file.name || '');
  debugLog('paste:browser-file', {
    name: file.name,
    type: file.type,
    size: file.size,
    isImageType,
    isImageName,
  });
  if (!isImageType && !isImageName) {
    debugLog('paste:browser-file-skip', { reason: 'not image' });
    return false;
  }
  const extension = extensionFromPastedImage(file);
  if (!extension) {
    debugLog('paste:browser-file-skip', { reason: 'no extension' });
    return false;
  }

  const buffer = await file.arrayBuffer();
  const bytes = new Uint8Array(buffer);
  debugLog('paste:browser-save-bytes', { extension, byteLength: bytes.length });
  const result = await window.imageAPI.savePastedImageBytes(bytes, extension);
  debugLog('paste:browser-save-result', result);
  return openPastedFile(result);
}

function filePathFromFileUrl(src) {
  try {
    const url = new URL(src);
    if (url.protocol !== 'file:') return null;
    let path = decodeURIComponent(url.pathname);
    if (/^\/[a-zA-Z]:\//.test(path)) path = path.slice(1);
    path = path.replace(/\//g, '\\');
    // Drive paths only. A copied web page can name `file:///%5Chost/share/x.png`, and
    // even looking at `\\host\share` offers that host the user's Windows login.
    // Dropped files and Explorer do not come through here, so real shares still open.
    return /^[a-zA-Z]:\\/.test(path) ? path : null;
  } catch {
    return null;
  }
}

async function savePastedDataUrl(src) {
  const match = src.match(/^data:(image\/[^;,]+)([^,]*),(.*)$/i);
  if (!match) {
    debugLog('paste:data-url-skip', { reason: 'no data url match', src: shortPath(src) });
    return false;
  }

  const type = match[1].toLowerCase();
  const extension = extensionFromPastedImage({ type, name: '' });
  if (!extension) return false;

  const metadata = match[2];
  const data = match[3];
  const bytes = /;base64/i.test(metadata)
    ? Uint8Array.from(atob(data.replace(/\s/g, '')), char => char.charCodeAt(0))
    : new TextEncoder().encode(decodeURIComponent(data));
  const result = await window.imageAPI.savePastedImageBytes(bytes, extension);
  debugLog('paste:data-url-save-result', { type, extension, byteLength: bytes.length, result });
  return openPastedFile(result);
}

function pastedHtmlImageSrc(html) {
  if (!html) return false;

  const doc = new DOMParser().parseFromString(html, 'text/html');
  return doc.querySelector('img[src]')?.getAttribute('src') || null;
}

async function tryPasteHtmlImage(html) {
  const src = pastedHtmlImageSrc(html);
  if (!src) return false;

  const filePath = filePathFromFileUrl(src);
  if (filePath && IMAGE_EXTS.test(filePath)) {
    await openFileInMultiFolderMode(filePath, { addToHistory: true });
    showToast('Pasted image');
    return true;
  }

  return savePastedDataUrl(src);
}

async function handleBrowserPaste(e) {
  const clipboardData = e.clipboardData;
  if (!clipboardData) return;
  if (!currentDebugAction('paste') || performance.now() - lastPasteInputAt > 500) {
    startDebugAction('paste', 'Paste');
  }
  debugLog('paste:browser-event', {
    fileCount: clipboardData.files?.length || 0,
    itemTypes: Array.from(clipboardData.items || []).map(item => `${item.kind}:${item.type}`),
    types: Array.from(clipboardData.types || []),
  });

  // All of it now: the event's clipboard is empty after the first await.
  const imageFile = Array.from(clipboardData.files || [])
    .find(file => file.type?.toLowerCase().startsWith('image/') || IMAGE_EXTS.test(file.name || ''))
    || Array.from(clipboardData.items || [])
      .find(item => item.kind === 'file' && item.type?.toLowerCase().startsWith('image/'))?.getAsFile();
  const html = clipboardData.getData('text/html');
  const hasHtmlImage = !!pastedHtmlImageSrc(html);
  if (!imageFile && !hasHtmlImage) return; // Ctrl+V's own timer asks Windows for the rest

  e.preventDefault();
  lastPasteAttemptAt = performance.now(); // and does not paste this a second time
  await logClipboardDebug('browser-paste-event');
  try {
    if (imageFile) {
      debugLog('paste:browser-file-candidate', { name: imageFile.name, type: imageFile.type, size: imageFile.size });
      // A file copied in Explorer is opened where it lies, with its folder around it. The page
      // only gets its bytes.
      if (await openPastedFile(await window.imageAPI.getClipboardImageFile())) return;
      if (await savePastedBrowserFile(imageFile)) return;
    }
    if (hasHtmlImage && await tryPasteHtmlImage(html)) return;
    debugLog('paste:browser-file-fallback-native', {});
  } catch (error) {
    debugLog('paste:browser-file-error', { error: error?.message || String(error) });
  }
  pasteFromClipboard();
}

function showToast(message) {
  const toast = document.createElement('div');
  toast.className = 'toast';
  toast.textContent = message;
  document.body.appendChild(toast);
  toast.addEventListener('animationend', () => toast.remove());
}

// Normalize a thrown value (Error, Tauri string error, etc.) into a short
// human-readable message for toasts.
function errorText(error) {
  if (!error) return 'Something went wrong';
  if (typeof error === 'string') return error;
  return error.message || String(error);
}

// ==============================
// True Size Toggle
// ==============================
function toggleTrueSizeMode() {
  state.trueSizeMode = !state.trueSizeMode;
  image.classList.toggle('true-size', state.trueSizeMode);
  btnTrueSize.classList.toggle('active', state.trueSizeMode);
  resetTransform(false);
}

// ==============================
// Fill Bias Adjuster
// ==============================
let fillBiasHoldTimer = null;
let fillBiasHoldInterval = null;

function updateFillBiasDisplay() {
  const x = state.fillBiasX;
  const y = state.fillBiasY;
  const fmt = v => (v > 0 ? '+' : '') + v;
  if (x === 0 && y === 0) {
    fillBiasValX.textContent = '·';
    fillBiasValY.textContent = '';
  } else {
    fillBiasValX.textContent = fmt(x);
    fillBiasValY.textContent = fmt(y);
  }
}

function adjustFillBias(dx, dy) {
  state.fillBiasX += dx;
  state.fillBiasY += dy;
  localStorage.setItem('imageViewer.fillBiasX', String(state.fillBiasX));
  localStorage.setItem('imageViewer.fillBiasY', String(state.fillBiasY));
  updateFillBiasDisplay();
  if (state.appFillMode) applyAppFillTransform(false);
}

function resetFillBias() {
  state.fillBiasX = 0;
  state.fillBiasY = 0;
  localStorage.removeItem('imageViewer.fillBiasX');
  localStorage.removeItem('imageViewer.fillBiasY');
  updateFillBiasDisplay();
  if (state.appFillMode) applyAppFillTransform(false);
}

function setFillBiasPanelOpen(open) {
  fillBiasPanel.classList.toggle('open', open);
  btnFillBias.classList.toggle('active', open);
}

function toggleFillBiasPanel() {
  setFillBiasPanelOpen(!fillBiasPanel.classList.contains('open'));
}

function stopFillBiasHold() {
  clearTimeout(fillBiasHoldTimer);
  clearInterval(fillBiasHoldInterval);
  fillBiasHoldTimer = null;
  fillBiasHoldInterval = null;
}

function startFillBiasHold(dx, dy) {
  stopFillBiasHold();
  adjustFillBias(dx, dy);
  fillBiasHoldTimer = setTimeout(() => {
    fillBiasHoldInterval = setInterval(() => adjustFillBias(dx, dy), Math.round(1000 / 12));
  }, 300);
}

function attachFillBiasDir(el, dx, dy) {
  // Stop pointerdown from reaching the document handler so it can't call preventDefault,
  // which would suppress the mousedown compatibility event we rely on for hold detection.
  el.addEventListener('pointerdown', (e) => e.stopPropagation());
  el.addEventListener('mousedown', (e) => {
    if (e.button !== 0) return;
    e.preventDefault();
    startFillBiasHold(dx, dy);
  });
  el.addEventListener('mouseup', stopFillBiasHold);
  el.addEventListener('mouseleave', stopFillBiasHold);
}

attachFillBiasDir(fillBiasUp, 0, -1);
attachFillBiasDir(fillBiasDown, 0, 1);
attachFillBiasDir(fillBiasLeft, -1, 0);
attachFillBiasDir(fillBiasRight, 1, 0);

fillBiasResetBtn.addEventListener('click', (e) => {
  e.stopPropagation();
  resetFillBias();
});

btnFillBias.addEventListener('click', (e) => {
  e.stopPropagation();
  toggleFillBiasPanel();
});

fillBiasPanel.addEventListener('click', (e) => e.stopPropagation());

document.addEventListener('mouseup', stopFillBiasHold);

updateFillBiasDisplay();

// ==============================
// Slideshow
// ==============================
// The slideshow is supposed to be ON. Only the user's own click on the button
// clears this; nothing internal is allowed to. Every "the slideshow switched
// itself off" report traced back to some internal path deciding on the app's
// behalf that it should stop -- a startup with no deck yet, or a short run of
// advances that could not find a second image while a 61k-file scan was still
// streaming in. Intent and running-state are therefore separate: `slideshow` is
// whether it is ticking right now, `slideshowDesired` is whether it should be,
// and the supervisor below closes the gap whenever it opens.
let slideshowDesired = false;

// The startup "Zoom to fill screen" setting belongs to the auto-opened
// slideshow, so it is applied when that slideshow actually starts ticking, not
// by the startup code that armed it. Those are often different moments: a
// scan with no image yet leaves the start to the supervisor, long after
// startup has returned, and a fill applied only on startup's own path was
// silently skipped there.
let autoSlideshowFillPending = false;

function applyPendingAutoSlideshowFill() {
  if (!autoSlideshowFillPending) return;
  autoSlideshowFillPending = false;
  setUiHidden(true);
  setAppFillMode(true);
}

function startSlideshow() {
  slideshowDesired = true;
  // Nothing to show yet (startup before the first image, an empty filter). Stay
  // armed and let the supervisor start it the moment a deck exists, rather than
  // silently returning and leaving auto-open looking like it never fired.
  if (!state.filePath || !state.folderFiles.length) {
    btnSlideshow.classList.add('active');
    debugLog('slideshow:armed-waiting-for-deck', { files: state.folderFiles.length });
    return;
  }
  applyPendingAutoSlideshowFill();
  // Resumes an existing deck from where it stopped; only deals a new one when
  // there is none. stopSlideshow leaves the deck standing for exactly this.
  ensureRandomDeck();
  state.slideshow = true;
  slideshowAdvanceFailures = 0;
  state.slideshowPausedForPassiveState = false;
  btnSlideshow.classList.add('active');
  refreshSlideshowPassiveState();
}

function stopSlideshow() {
  state.slideshow = false;
  state.slideshowPausedForPassiveState = false;
  btnSlideshow.classList.remove('active');
  clearTimeout(state.slideshowTimer);
  state.slideshowTimer = null;
}

function toggleSlideshow() {
  if (slideshowDesired || state.slideshow) {
    // The one and only off switch.
    slideshowDesired = false;
    autoSlideshowFillPending = false;
    stopSlideshow();
  } else {
    startSlideshow();
  }
}

// Closes the gap between "should be running" and "is running" on a slow tick.
// It is what makes auto-open unconditional: whatever went wrong -- the deck was
// empty at startup, a scan replaced the file set, a timer was dropped by the OS
// across a sleep -- the next pass simply starts it again. It never turns the
// slideshow off.
const SLIDESHOW_SUPERVISOR_INTERVAL_MS = 4000;
setInterval(() => {
  if (!slideshowDesired || slideshowHeld()) return;
  if (!state.filePath || !state.folderFiles.length) return;
  if (!state.slideshow) {
    debugLog('slideshow:supervisor-restart', { files: state.folderFiles.length });
    startSlideshow();
    return;
  }
  // Running, but with no timer pending and no hold to explain it -- a tick was
  // lost. Re-arm rather than waiting for an event that may never come.
  if (!state.slideshowTimer) {
    debugLog('slideshow:supervisor-rearm', {});
    scheduleSlideshowNext();
  }
}, SLIDESHOW_SUPERVISOR_INTERVAL_MS);

// Either hold — the window being passive, or an open right-click menu — keeps
// the timer from advancing. Both must clear before the slideshow ticks again.
function slideshowHeld() {
  return state.slideshowPausedForPassiveState || state.slideshowPausedForMenu;
}

// A failed advance is never terminal. A wake, a folder-mode switch landing
// mid-tick, or an eager scan that has not streamed in its second image yet can
// each fail while there is still a whole library to walk -- and stopping is
// unrecoverable without the user noticing the dark button and clicking it. The
// retry limit no longer decides whether to give up (nothing does); it only
// decides when to slow the retries down.
const SLIDESHOW_ADVANCE_RETRY_LIMIT = 3;
const SLIDESHOW_ADVANCE_RETRY_MS = 2000;
// Past the first few retries this is no longer a transient miss, so poll gently
// instead of stopping -- the slideshow stays armed and picks up the moment a
// second image becomes reachable again.
const SLIDESHOW_ADVANCE_IDLE_RETRY_MS = 5000;
let slideshowAdvanceFailures = 0;

function scheduleSlideshowNext(delayMs = state.slideshowDuration) {
  clearTimeout(state.slideshowTimer);
  if (!state.slideshow || slideshowHeld()) return;
  state.slideshowTimer = setTimeout(async () => {
    if (!state.slideshow || slideshowHeld()) return;
    if (!await slideshowAdvance()) {
      if (lastNavigationBlockedByThrottle) {
        scheduleSlideshowNext();
        return;
      }
      // Failing to advance is a WAIT, never an exit. There is always a reason
      // that resolves on its own: the startup auto-slideshow begins as soon as
      // the eager scan yields its first image, so on a cold scan of a large
      // library (measured: 61,605 files behind a single-category filter)
      // folderFiles legitimately sits at 1 for minutes; a category filter can be
      // narrowed to one image and widened again; a folder-mode switch can land
      // mid-tick. The old code gave up after 3 retries (~6s) and called
      // stopSlideshow(), which is unrecoverable without the user noticing the
      // dark button and clicking it -- and is what "the slideshow stops by
      // itself" was. Keep retrying instead, slowing down once it is clear this
      // is not a transient miss so a genuinely single-image folder costs nothing.
      slideshowAdvanceFailures++;
      const retryDelay = slideshowAdvanceFailures <= SLIDESHOW_ADVANCE_RETRY_LIMIT
        ? SLIDESHOW_ADVANCE_RETRY_MS
        : SLIDESHOW_ADVANCE_IDLE_RETRY_MS;
      debugLog('slideshow:advance-retry', {
        attempt: slideshowAdvanceFailures,
        files: state.folderFiles.length,
        retryMs: retryDelay,
        scanning: categorizedScanInFlight > 0,
      });
      scheduleSlideshowNext(retryDelay);
      return;
    }
    slideshowAdvanceFailures = 0;
    scheduleSlideshowNext();
  }, delayMs);
}

function setSlideshowDuration(ms) {
  state.slideshowDuration = ms;
  localStorage.setItem('imageViewer.slideshowDuration', String(ms));
  // Update active state on dropdown buttons
  slideshowDropdown.querySelectorAll('button').forEach(btn => {
    btn.classList.toggle('active', Number(btn.dataset.duration) === ms);
  });
  // Restart timer if slideshow is running
  if (state.slideshow) {
    scheduleSlideshowNext();
  }
}

function pauseSlideshowForPassiveState() {
  if (!state.slideshow) return;
  state.slideshowPausedForPassiveState = true;
  clearTimeout(state.slideshowTimer);
  state.slideshowTimer = null;
}

function resumeSlideshowFromPassiveState() {
  if (!state.slideshow || !state.slideshowPausedForPassiveState) return;
  state.slideshowPausedForPassiveState = false;
  scheduleSlideshowNext();
}

// The right-click menu is built for whatever image is on screen when it opens,
// and "Move to category" acts on that captured path. A slideshow that ticks
// behind the open menu therefore leaves the user moving an image they can no
// longer see: the categorize then reports "hidden" while the picture in front of
// them — a different file, still in the filter — stays put. Freeze the slideshow
// for as long as the menu is up so the image acted on is the image displayed.
function pauseSlideshowForMenu() {
  if (state.slideshowPausedForMenu) return;
  state.slideshowPausedForMenu = true;
  clearTimeout(state.slideshowTimer);
  state.slideshowTimer = null;
}

function resumeSlideshowFromMenu() {
  if (!state.slideshowPausedForMenu) return;
  state.slideshowPausedForMenu = false;
  scheduleSlideshowNext();
}

// Apply a known passive/active determination to the running slideshow.
// Resuming also reschedules a dropped timer (e.g. a setTimeout frozen by the
// OS during sleep that never fired), so the slideshow always re-enables once
// the window is in the foreground again.
function applySlideshowPassiveState(isPassive) {
  if (!state.slideshow) return;
  if (isPassive) {
    pauseSlideshowForPassiveState();
  } else {
    resumeSlideshowFromPassiveState();
    if (!state.slideshowTimer) scheduleSlideshowNext();
  }
}

// Resume the slideshow when the window is definitively in the foreground
// (a `focus`/visible/`resume` event). We trust the event rather than the async
// isMinimized() probe, which can still report `true` mid-restore and otherwise
// leave the slideshow stuck paused with no further event to revive it.
function activateSlideshowIfForeground() {
  if (document.hidden) return;
  // Retire any isMinimized() probe still in flight. Such a probe was started by
  // an earlier *ambiguous* event (a blur), and it is reading state from before
  // this restore — so if it lands after us it re-pauses the slideshow off a
  // stale `true`, and since the restore already fired there is no further event
  // left to revive it: the slideshow stays frozen until the window is
  // minimized and restored again. Reproduced by minimizing and immediately
  // restoring, and by the blur/focus pair a wake from sleep delivers.
  //
  // Bumping the sequence is exactly the "we trust the event, not the probe"
  // rule this function documents — it just was not enforced against probes that
  // had already started.
  passiveStateCheckSequence++;
  applySlideshowPassiveState(false);
}

// For ambiguous triggers (blur, startup) where foreground state is unknown,
// consult the OS. Only ever transitions toward "paused"; resuming is handled
// by the foreground events above to avoid the restore race.
async function refreshSlideshowPassiveState() {
  if (!state.slideshow) return;

  const sequence = ++passiveStateCheckSequence;
  const isMinimized = await window.imageAPI.isMinimized().catch(() => false);
  if (sequence !== passiveStateCheckSequence || !state.slideshow) return;

  applySlideshowPassiveState(document.hidden || isMinimized);
}

// Windows freezes every timer in the process for the length of an S3 sleep, and
// the wake does not reliably deliver `focus` or `visibilitychange`: if the
// window was already unfocused when the machine went down, neither fires, and a
// slideshow that paused itself on the way in has no event left to revive it. It
// sits lit but frozen, which reads as the slideshow having switched itself off.
//
// The wall clock is the one signal that always survives. Date.now() jumps by the
// length of the sleep while the interval that should have ticked every few
// seconds did not run, so a gap far larger than the interval means the process
// was suspended -- re-assert the intended state rather than waiting for an event
// that may never arrive. performance.now() is no use here: it is the clock that
// stops, which is the whole reason the gap is visible in Date.now() at all.
const WAKE_WATCHDOG_INTERVAL_MS = 5000;
const WAKE_WATCHDOG_GAP_MS = 20000;
let wakeWatchdogLastTick = Date.now();

// Re-derives the two holds from what is actually true right now instead of
// trusting flags set before the machine went down. The menu hold matters as much
// as the passive one: a right-click menu open at sleep is torn down by the OS
// without the click that would normally close it, so the hold it set would
// otherwise stay on forever.
function resumeSlideshowAfterWake() {
  if (!state.slideshow) return;
  // Retire any isMinimized() probe still in flight -- it is reading state from
  // before the sleep and would re-pause off a stale answer.
  passiveStateCheckSequence++;
  state.slideshowPausedForMenu = contextMenu.classList.contains('open');
  state.slideshowPausedForPassiveState = document.hidden;
  // No-ops while either hold is genuinely still set, so a machine that woke with
  // the window minimized stays paused and resumes on the event, as before.
  scheduleSlideshowNext();
}

setInterval(() => {
  const now = Date.now();
  const gap = now - wakeWatchdogLastTick;
  wakeWatchdogLastTick = now;
  if (gap < WAKE_WATCHDOG_GAP_MS) return;
  debugLog('wake:detected', { gapMs: gap, slideshow: state.slideshow });
  resumeSlideshowAfterWake();
}, WAKE_WATCHDOG_INTERVAL_MS);

// Slideshow dropdown: right-click opens dropdown, left-click toggles slideshow
btnSlideshow.addEventListener('click', (e) => {
  e.stopPropagation();
  toggleSlideshow();
});

btnSlideshow.addEventListener('contextmenu', (e) => {
  e.preventDefault();
  e.stopPropagation();
  slideshowDropdown.classList.toggle('open');
});

slideshowDropdown.addEventListener('click', (e) => {
  const btn = e.target.closest('button[data-duration]');
  if (!btn) return;
  e.stopPropagation();
  setSlideshowDuration(Number(btn.dataset.duration));
  slideshowDropdown.classList.remove('open');
});

// Close dropdowns/menus/panels when clicking elsewhere
document.addEventListener('click', () => {
  slideshowDropdown.classList.remove('open');
  setContextMenuOpen(false);
  setSettingsPanelOpen(false);
  setFillBiasPanelOpen(false);
  setFolderPanelOpen(false);
});

// ==============================
// Image Right-Click Context Menu
// ==============================
let rightClickStartX = 0;
let rightClickStartY = 0;

// Every open/close goes through here so the slideshow hold can never be left
// stuck on by a close path that only remembered to drop the class.
function setContextMenuOpen(open) {
  contextMenu.classList.toggle('open', open);
  if (open) pauseSlideshowForMenu();
  else resumeSlideshowFromMenu();
}

// Most buttons stop their click from travelling, so the click handler above never hears of
// it: the menu stayed open, and the slideshow with it stayed held.
document.addEventListener('pointerdown', (e) => {
  if (!contextMenu.contains(e.target)) setContextMenuOpen(false);
}, true);

imageContainer.addEventListener('mousedown', (e) => {
  if (e.button === 2) {
    rightClickStartX = e.clientX;
    rightClickStartY = e.clientY;
  }
});

imageContainer.addEventListener('contextmenu', (e) => {
  if (!state.filePath) return;
  e.preventDefault();
  const dx = e.clientX - rightClickStartX;
  const dy = e.clientY - rightClickStartY;
  if (dx * dx + dy * dy > 25) return; // >5px drag = suppress menu
  buildCategorizeMenu(state.filePath);
  // Open first, then clamp using the real menu size — the categorize section
  // makes the menu variably tall/wide depending on the category list.
  setContextMenuOpen(true);
  const maxX = window.innerWidth - contextMenu.offsetWidth - 4;
  const maxY = window.innerHeight - contextMenu.offsetHeight - 4;
  contextMenu.style.left = Math.max(4, Math.min(e.clientX, maxX)) + 'px';
  contextMenu.style.top = Math.max(4, Math.min(e.clientY, maxY)) + 'px';
});

ctxCopyImage.addEventListener('click', (e) => {
  e.stopPropagation();
  setContextMenuOpen(false);
  copyToClipboard();
});

ctxOpenNewWindow.addEventListener('click', (e) => {
  e.stopPropagation();
  setContextMenuOpen(false);
  openInNewWindow();
});

// Open the current image in a separate viewer window. Used to "pin" a slideshow
// frame for closer viewing while the original window keeps cycling — the new
// window has its own state, so the running slideshow is unaffected.
async function openInNewWindow() {
  if (!state.filePath) return;
  try {
    await window.imageAPI.openInNewWindow(state.filePath);
  } catch (error) {
    showToast(errorText(error));
  }
}

// ==============================
// Editor
// ==============================
let editorPath = null;

async function openInEditor() {
  const filePath = state.filePath;
  if (!filePath) return;
  if (!editorPath) {
    editorPath = await window.imageAPI.setEditorPath();
    if (!editorPath) return;
    updateEditorButton();
  }
  // Act on the captured filePath throughout rather than re-reading
  // state.filePath after each await: copy_to_clipboard/open_in_editor no
  // longer block the UI thread, so navigation (a keypress, slideshow
  // auto-advance) during these awaits could otherwise copy one image to the
  // clipboard while opening a different one in the editor.
  await window.imageAPI.copyImage(filePath).catch(() => {});
  const ok = await window.imageAPI.openInEditor(filePath);
  if (!ok) showToast('Failed to open editor');
}

async function chooseEditor() {
  editorPath = await window.imageAPI.setEditorPath();
  updateEditorButton();
  if (editorPath) {
    const name = editorPath.replace(/\\/g, '/').split('/').pop();
    showToast(`Editor set: ${name}`);
  }
}

function updateEditorButton() {
  btnEditor.classList.toggle('editor-set', !!editorPath);
  btnEditor.title = editorPath
    ? `Open in editor: ${editorPath.replace(/\\/g, '/').split('/').pop()} (right-click to change)`
    : 'Open in editor (click to choose editor)';
}

btnEditor.addEventListener('click', openInEditor);
btnEditor.addEventListener('contextmenu', (e) => {
  e.preventDefault();
  e.stopPropagation();
  chooseEditor();
});

// Load persisted editor path on startup
window.imageAPI.getEditorPath().then(p => {
  editorPath = p;
  updateEditorButton();
});

// ==============================
// Button Click Handlers
// ==============================
document.addEventListener('pointerdown', (e) => {
  const button = e.target.closest('button');
  if (button) e.preventDefault();
});

document.addEventListener('click', (e) => {
  const button = e.target.closest('button');
  if (button) button.blur();
});

// ==============================
// Settings Panel
// ==============================
function setSettingsPanelOpen(open) {
  settingsPanel.classList.toggle('open', open);
  btnSettings.classList.toggle('active', open);
}

function toggleSettingsPanel() {
  setSettingsPanelOpen(!settingsPanel.classList.contains('open'));
}

btnSettings.addEventListener('click', (e) => {
  e.stopPropagation();
  toggleSettingsPanel();
});

async function saveWindowPositionPreset(preset) {
  try {
    // Name the geometry that was recorded, so a save made after the window was
    // dragged somewhere unintended is visible as wrong immediately instead of
    // at the next launch.
    const bounds = await window.imageAPI.saveWindowPositionPreset(preset);
    const label = preset === 'first' ? 'Saved 1st window default' : 'Saved 2nd+ window default';
    showToast(
      bounds
        ? `${label}: ${bounds.x}, ${bounds.y} · ${bounds.width}×${bounds.height}`
        : label
    );
  } catch (error) {
    debugLog('window:preset-save-error', {
      preset,
      error: error?.message || String(error),
    });
    showToast('Failed to save window default');
  }
}

async function resetWindowPositionPreset(preset) {
  try {
    await window.imageAPI.resetWindowPositionPreset(preset);
    showToast(preset === 'first' ? 'Reset 1st window default' : 'Reset 2nd+ window default');
  } catch (error) {
    debugLog('window:preset-reset-error', {
      preset,
      error: error?.message || String(error),
    });
    showToast('Failed to reset window default');
  }
}

settingSaveFirstWindow.addEventListener('click', (e) => {
  e.stopPropagation();
  saveWindowPositionPreset('first');
});

settingResetFirstWindow.addEventListener('click', (e) => {
  e.stopPropagation();
  resetWindowPositionPreset('first');
});

settingSaveSecondaryWindow.addEventListener('click', (e) => {
  e.stopPropagation();
  saveWindowPositionPreset('secondary');
});

settingResetSecondaryWindow.addEventListener('click', (e) => {
  e.stopPropagation();
  resetWindowPositionPreset('secondary');
});

settingSquareAppCorners.addEventListener('change', async () => {
  appSettings.squareAppCorners = settingSquareAppCorners.checked;
  await saveAppSettings('squareAppCorners');
  await window.imageAPI.setWindowSquareCorners(appSettings.squareAppCorners).catch(() => {});
});

settingExpandBorderlessEdges.addEventListener('change', async () => {
  appSettings.expandBorderlessEdges = settingExpandBorderlessEdges.checked;
  await saveAppSettings('expandBorderlessEdges');
  await window.imageAPI.adjustWindowBorderlessEdges(appSettings.expandBorderlessEdges).catch(() => {});
});

settingShowEditorButton.addEventListener('change', async () => {
  appSettings.showEditorButton = settingShowEditorButton.checked;
  await saveAppSettings('showEditorButton');
});

settingSpecialFirstWindow.addEventListener('change', async () => {
  appSettings.specialFirstWindow = settingSpecialFirstWindow.checked;
  await saveAppSettings('specialFirstWindow');
  showToast(appSettings.specialFirstWindow
    ? 'Special 1st window on — position and startup slideshow from the next launch'
    : 'Special 1st window off — every window works like a 2nd+ window');
});

settingAutoOpenSlideshow.addEventListener('change', async () => {
  appSettings.autoOpenSlideshow = settingAutoOpenSlideshow.checked;
  if (!appSettings.autoOpenSlideshow) {
    appSettings.autoSlideshowFillZoom = false;
  }
  await saveAppSettings('autoOpenSlideshow', 'autoSlideshowFillZoom');
});

settingAutoSlideshowFillZoom.addEventListener('change', async () => {
  appSettings.autoSlideshowFillZoom = settingAutoSlideshowFillZoom.checked;
  await saveAppSettings('autoSlideshowFillZoom');
});

settingEdgeArrowsVisible.addEventListener('change', async () => {
  appSettings.edgeArrowsVisible = settingEdgeArrowsVisible.checked;
  applyEdgeNavSettings();
  await saveAppSettings('edgeArrowsVisible');
});

settingEdgeArrowsInvisible.addEventListener('change', async () => {
  appSettings.edgeArrowsInvisible = settingEdgeArrowsInvisible.checked;
  applyEdgeNavSettings();
  await saveAppSettings('edgeArrowsInvisible');
});

settingsPanel.addEventListener('click', (e) => e.stopPropagation());

// ==============================
// Edge click-to-navigate zones
// ==============================
// A click (not a drag) on an active edge zone steps the folder. mousedown is
// swallowed so it never starts a pan/rotate on the image underneath; a small
// movement threshold lets an accidental drag fall through without navigating.
function setupEdgeNav(el, navigate) {
  let downX = 0;
  let downY = 0;
  let armed = false;

  el.addEventListener('mousedown', (e) => {
    if (e.button !== 0 || !state.filePath) return;
    e.preventDefault();
    e.stopPropagation();
    downX = e.clientX;
    downY = e.clientY;
    armed = true;
  });

  el.addEventListener('mouseup', (e) => {
    if (!armed || e.button !== 0) return;
    armed = false;
    const dx = e.clientX - downX;
    const dy = e.clientY - downY;
    if (dx * dx + dy * dy > 36) return; // >6px movement = drag, not a click
    e.stopPropagation();
    navigate();
  });

  el.addEventListener('mouseleave', () => { armed = false; });
}

setupEdgeNav(edgeNavLeft, () => navigatePrev());
setupEdgeNav(edgeNavRight, () => navigateNext());

// ==============================
// Position display: click to jump to image number
// ==============================
let positionEditing = false;

function renderPositionDisplay() {
  if (positionEditing) return;
  const total = state.folderFiles.length;
  positionDisplay.textContent = total > 1
    ? `${state.folderIndex + 1} / ${total}`
    : '';
}

function endPositionEdit() {
  if (!positionEditing) return;
  positionEditing = false;
  positionDisplay.classList.remove('editing');
  renderPositionDisplay();
}

function commitPositionEdit(value) {
  const total = state.folderFiles.length;
  const requested = parseInt(value, 10);
  positionEditing = false;
  positionDisplay.classList.remove('editing');
  if (Number.isFinite(requested) && total > 1) {
    const target = state.folderFiles[Math.max(1, Math.min(total, requested)) - 1];
    if (target && fileKey(target) !== fileKey(state.filePath)) {
      loadFile(target, { how: 'jump' });
      return;
    }
  }
  renderPositionDisplay();
}

function beginPositionEdit() {
  const total = state.folderFiles.length;
  if (positionEditing || total <= 1) return;
  positionEditing = true;
  positionDisplay.classList.add('editing');

  const input = document.createElement('input');
  input.type = 'text';
  input.inputMode = 'numeric';
  input.id = 'position-input';
  input.value = String(state.folderIndex + 1);
  input.setAttribute('aria-label', 'Go to image number');

  input.addEventListener('keydown', (e) => {
    // Keep typing local: global shortcuts (arrows, §/z fill-mode toggles) must
    // not fire while editing the number.
    e.stopPropagation();
    if (e.key === 'Enter') {
      e.preventDefault();
      commitPositionEdit(input.value);
    } else if (e.key === 'Escape') {
      e.preventDefault();
      endPositionEdit();
    }
  });
  input.addEventListener('blur', endPositionEdit);
  input.addEventListener('mousedown', (e) => e.stopPropagation());
  input.addEventListener('click', (e) => e.stopPropagation());

  positionDisplay.replaceChildren(input, document.createTextNode(` / ${total}`));
  input.focus();
  input.select();
}

positionDisplay.addEventListener('click', (e) => {
  if (positionEditing) return;
  e.stopPropagation();
  beginPositionEdit();
});

btnOpenEmpty.addEventListener('click', openFileDialog);
btnMinimize.addEventListener('click', async () => {
  pauseSlideshowForPassiveState();
  window.imageAPI.minimize();
});
btnMinimizeAll.addEventListener('click', async () => {
  pauseSlideshowForPassiveState();
  window.imageAPI.minimizeAll();
});
btnClose.addEventListener('click', async () => {
  // The window never waits long for it.
  await Promise.race([flushLastFilePersist(), new Promise(resolve => setTimeout(resolve, 300))]);
  window.imageAPI.close();
});
btnReset.addEventListener('click', () => resetTransform(true));
btnCopy.addEventListener('click', copyToClipboard);
btnRandomize.addEventListener('click', toggleRandomize);
btnTrueSize.addEventListener('click', toggleTrueSizeMode);
btnFullscreen.addEventListener('click', () => window.imageAPI.toggleFullscreen());

document.addEventListener('visibilitychange', () => {
  if (document.hidden) {
    flushLastFilePersist();
    applySlideshowPassiveState(true);
  } else {
    activateSlideshowIfForeground();
  }
});
// Window regained focus / page resumed from an OS freeze (minimize restore,
// wake from sleep, etc.) — re-enable the slideshow.
window.addEventListener('focus', activateSlideshowIfForeground);
document.addEventListener('resume', activateSlideshowIfForeground);
// A bare blur (another window took focus) shouldn't pause; only pause if we've
// actually gone passive (minimized/hidden), which the async probe determines.
window.addEventListener('blur', () => {
  refreshSlideshowPassiveState();
});
window.addEventListener('resize', () => {
  if (state.appFillMode) {
    applyAppFillTransform(false);
  }
  requestAnimationFrame(() => {
    if (state.appFillMode) {
      applyAppFillTransform(false);
    } else {
      applyTransform();
    }
  });
});
// Not while a text field has focus. Ctrl+C in this app puts the current image on
// the clipboard, so that is the usual clipboard state — pasting a number into the
// position-jump box would otherwise be swallowed here and navigate the viewer to
// the clipboard image instead of typing. The keydown handler already scopes its
// shortcuts this way; this listener did not.
document.addEventListener('paste', event => {
  if (isTyping()) return;
  handleBrowserPaste(event);
});

// A checkbox or slider keeps the focus after a click, but nobody types into it: counting
// those as well left the arrow keys dead after ticking a folder or a setting.
function isTyping() {
  const focused = document.activeElement;
  if (!focused) return false;
  if (focused.tagName === 'INPUT') return !['checkbox', 'radio', 'range'].includes(focused.type);
  return focused.tagName === 'TEXTAREA' || focused.isContentEditable;
}

// ==============================
// Keyboard Shortcuts
// ==============================
document.addEventListener('keydown', async (e) => {
  // Held keys should scan through a folder, but nothing else here is safe to
  // auto-repeat: holding F re-entered window_toggle_fullscreen ~25 times a
  // second, and holding the fill/true-size keys restarted a 0.3s transform
  // animation on every repeat. Arrows are the only shortcuts meant to repeat.
  if (e.repeat && e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;

  if (isAppFillToggleKey(e)) {
    e.preventDefault();
    toggleAppFillMode();
    return;
  }

  if (isDebugToggleKey(e)) {
    e.preventDefault();
    toggleDebugConsole();
    return;
  }

  if (isTyping()) return;

  switch (true) {
    case e.key === 'ArrowLeft' && !e.ctrlKey: {
      e.preventDefault();
      navigatePrev();
      break;
    }

    case e.key === 'ArrowRight' && !e.ctrlKey: {
      e.preventDefault();
      navigateNext();
      break;
    }

    case (e.key === 'b' || e.key === 'B') && !e.ctrlKey && !e.altKey: {
      e.preventDefault(); // a focused list in the View panel would jump to "Blur"
      document.body.classList.add('reveal-held');
      break;
    }

    // Both cases of the letter: Caps Lock turns it into a capital.
    case (e.key === 'c' || e.key === 'C') && e.ctrlKey && !e.shiftKey: {
      e.preventDefault();
      copyToClipboard();
      break;
    }

    case (e.key === 'v' || e.key === 'V') && e.ctrlKey && !e.shiftKey: {
      const pasteAction = startDebugAction('paste', 'Paste');
      const startedAt = performance.now();
      lastPasteInputAt = startedAt;
      debugLog('input:ctrl-v', { startedAt }, { action: pasteAction });
      setTimeout(() => {
        if (lastSuccessfulPasteAt < startedAt && lastPasteAttemptAt < startedAt) {
          pasteFromClipboard();
        }
      }, 120);
      break;
    }

    case (e.key === 'o' || e.key === 'O') && e.ctrlKey: {
      e.preventDefault();
      openFileDialog();
      break;
    }

    case (e.key === 'x' || e.key === 'X') && !e.ctrlKey && !e.metaKey: {
      e.preventDefault();
      resetTransform(true);
      break;
    }

    case (e.key === 'c' || e.key === 'C') && !e.ctrlKey && !e.metaKey: {
      e.preventDefault();
      centerImage(true);
      break;
    }

    case (e.key === 'f' || e.key === 'F') && !e.ctrlKey && !e.metaKey: {
      e.preventDefault();
      window.imageAPI.toggleFullscreen();
      break;
    }

    case (e.key === 't' || e.key === 'T') && !e.ctrlKey && !e.metaKey: {
      e.preventDefault();
      toggleTrueSizeMode();
      break;
    }

    case e.key === 'Escape': {
      e.preventDefault();
      if (contextMenu.classList.contains('open')) {
        setContextMenuOpen(false);
        break;
      }
      if (exitHiddenAndFillModes()) {
        break;
      }

      const isFS = await window.imageAPI.isFullscreen();
      if (isFS) {
        window.imageAPI.toggleFullscreen();
      }
      break;
    }

    case (e.key === 'Q' || e.key === 'q') && e.shiftKey && !e.ctrlKey && !e.metaKey: {
      e.preventDefault();
      toggleUiHidden();
      break;
    }
  }
});

// ==============================
// Drag-and-Drop (file drop onto window)
// ==============================
const IMAGE_EXTS = /\.(jpe?g|png|gif|bmp|webp|svg|ico|avif|tiff?)$/i;

document.addEventListener('dragover', (e) => {
  e.preventDefault();
  e.stopPropagation();
  const now = performance.now();
  if (now - lastDragOverDebugAt > 500) {
    lastDragOverDebugAt = now;
    debugLog('drag:over', {
      types: Array.from(e.dataTransfer?.types || []),
      fileCount: e.dataTransfer?.files?.length || 0,
    });
  }
  document.body.classList.add('drag-over');
});

document.addEventListener('dragleave', (e) => {
  if (!e.relatedTarget) {
    document.body.classList.remove('drag-over');
  }
});

document.addEventListener('drop', (e) => {
  e.preventDefault();
  e.stopPropagation();
  document.body.classList.remove('drag-over');

  const dragAction = startDebugAction('drag', 'Drop');
  const files = Array.from(e.dataTransfer.files);
  debugLog('drag:drop', {
    files: files.map(file => ({ name: file.name, type: file.type, path: file.path || null })),
  }, { action: dragAction });
  const imageFile = files.find(f => IMAGE_EXTS.test(f.name) && f.path);
  if (imageFile) {
    openFileInMultiFolderMode(imageFile.path, { addToHistory: true }).catch(error => showToast(errorText(error)));
  }
});

window.imageAPI.onTauriDragEnter(() => {
  debugLog('tauri-drag:enter', {});
  document.body.classList.add('drag-over');
});

window.imageAPI.onTauriDragLeave(() => {
  debugLog('tauri-drag:leave', {});
  document.body.classList.remove('drag-over');
});

window.imageAPI.onTauriDragDrop(({ paths = [] } = {}) => {
  const dragAction = startDebugAction('drag', 'Drop');
  debugLog('tauri-drag:drop', { paths }, { action: dragAction });
  document.body.classList.remove('drag-over');
  const imageFile = paths.find(path => IMAGE_EXTS.test(path));
  if (imageFile) {
    openFileInMultiFolderMode(imageFile, { addToHistory: true }).catch(error => showToast(errorText(error)));
  }
});

// ==============================
// CLI / File Association
// ==============================
window.imageAPI.onOpenFile((filePath) => {
  openFileInMultiFolderMode(filePath, { addToHistory: true }).catch(error => showToast(errorText(error)));
});

// It gets a window of its own, so a slideshow running here has no reason to stop.
window.imageAPI.onExternalOpenRequested(() => {
  externalOpenRequestedDuringStartup = true;
});

window.imageAPI.onFullscreenChanged(setFullscreenUi);
window.imageAPI.isFullscreen().then(setFullscreenUi);

// The authoritative minimize/restore signal. Everything else this file used to
// rely on lies in this stack (tauri 2.11.2 / tao 0.35.2 / wry 0.55.1 / WebView2):
// `visibilitychange` never fires, so `document.hidden` is pinned to false; and
// tao's cached is_minimized() keeps answering `true` forever after an external
// restore. This event is emitted by a Rust thread polling IsIconic, which is the
// state Windows itself keeps, so it is true on every restore path -- including
// the taskbar/Alt-Tab restore that delivers no focus event and therefore used to
// leave a visible slideshow frozen with nothing left to revive it.
window.imageAPI.onMinimizedChanged(isMinimized => {
  debugLog('window:minimized-changed', { isMinimized, slideshow: state.slideshow });
  // Retire any in-flight is_minimized() probe: it is reading the stale cached
  // flag and would re-pause off it after we have already resumed.
  passiveStateCheckSequence++;
  applySlideshowPassiveState(!!isMinimized);
});

document.getElementById('titlebar-drag').addEventListener('mousedown', (e) => {
  if (e.button === 0) {
    window.imageAPI.startWindowDrag();
  }
});

// ==============================
// Startup: load settings
// ==============================
async function loadPersistedCategorizedState() {
  try {
    const persisted = await window.imageAPI.getCategorizedState();
    const filter = persisted?.categoryFilter;
    state.categorizedRoot = persisted?.root || null;
    categorizedCategoryFilterExplicit = Array.isArray(filter);
    state.categorizedCategoryFilter = new Set(categorizedCategoryFilterExplicit ? filter : []);
  } catch {
    state.categorizedRoot = null;
    state.categorizedCategoryFilter = new Set();
    categorizedCategoryFilterExplicit = false;
  }
  const saved = await window.imageAPI.getViewSettings().catch(() => null);
  viewSettings = { startupView: saved?.startupView ?? null, typesTicked: !!saved?.typesTicked, typesKnown: saved?.typesKnown || [] };
  state.view = mediaFilter.normalize(viewSettings.startupView);
  syncViewPanel();
}

async function loadPersistedMultiFolders() {
  try {
    state.multiFolders = await window.imageAPI.getMultiFolders();
  } catch {
    state.multiFolders = [];
  }
  try {
    const raw = localStorage.getItem('imageViewer.multiFolderFilter');
    const parsed = JSON.parse(raw);
    state.multiFolderFilter = new Set(Array.isArray(parsed) ? parsed : []);
  } catch {
    state.multiFolderFilter = new Set();
  }
  normalizeMultiFolderFilter({ defaultAll: true });
  renderMultiFolderList();
}

function availableStartupFolderModes({ preferCategorized = false } = {}) {
  const preferred = preferCategorized ? 'categorized' : getPersistedFolderMode();
  const modes = preferred === 'categorized'
    ? ['categorized', 'multi']
    : ['multi', 'categorized'];

  return modes.filter(mode => {
    if (mode === 'categorized') return !!state.categorizedRoot;
    return state.multiFolders.length > 0;
  });
}

(async () => {
  let startupFile = null;
  try {
    // Yield a frame so the loading overlay paints first, but never block on it:
    // a window created occluded at Windows login suspends requestAnimationFrame
    // indefinitely, which would hang the entire startup and the overlay would
    // never clear. Race rAF against a short timer so startup always proceeds.
    await new Promise(resolve => {
      let done = false;
      const finish = () => { if (!done) { done = true; resolve(); } };
      requestAnimationFrame(finish);
      setTimeout(finish, 200);
    });
    windowLabel = await window.imageAPI.getWindowLabel().catch(() => 'main');
    await Promise.all([loadAppSettings(), loadPersistedMultiFolders(), loadPersistedCategorizedState()]);
    setSlideshowDuration(state.slideshowDuration); // sync dropdown active state
    syncRandomizeButton(); // state.randomize starts on -- light the button to match
    await window.imageAPI.setWindowSquareCorners(appSettings.squareAppCorners).catch(() => {});
    // With Special 1st window off, the configured main window is just the first
    // of the 2nd+ kind — no startup slideshow (Rust gives it the 2nd+ preset).
    const isFirstWindow = windowLabel === 'main' && appSettings.specialFirstWindow;
    const autoSlideshowStartup = isFirstWindow && appSettings.autoOpenSlideshow;
    const persistedFolderMode = getPersistedFolderMode();
    if ((autoSlideshowStartup && state.categorizedRoot) || (persistedFolderMode === 'categorized' && state.categorizedRoot)) {
      setActiveFolderMode('categorized');
    } else {
      setActiveFolderMode('multi');
    }
    viewedFolderTab = state.mode;
    renderFolderPanelSections();
    renderCategorizedRootRow();

    // `temporary`: a copy of a pasted picture, from "Open in new window".
    const { filePath: initialFile = null, temporary: initialIsPasted = false } =
      await window.imageAPI.getInitialFile().catch(() => null) || {};
    const shouldAutoOpenSlideshow = isFirstWindow && appSettings.autoOpenSlideshow && !externalOpenRequestedDuringStartup;
    // Arm before anything can go wrong, not after everything went right. The
    // call further down only runs when startup actually produced a file, so a
    // scan that found nothing, timed out, or was still streaming used to leave
    // auto-open silently unfired with no way back. Setting the intent here means
    // the supervisor starts the slideshow whenever an image eventually appears.
    //
    // Never for a launch that names a file (double-click, CLI): that user asked
    // to see that file, and auto-open has only ever applied to a bare launch.
    // Arming it here anyway had the supervisor start a slideshow seconds after
    // every double-click, and one that skipped the fill zoom, since that is
    // applied only to the auto-opened show.
    const autoSlideshowArmed = shouldAutoOpenSlideshow && !initialFile;
    if (autoSlideshowArmed) {
      slideshowDesired = true;
      autoSlideshowFillPending = appSettings.autoSlideshowFillZoom;
    }

    startupFile = initialFile;
    if (!startupFile && shouldAutoOpenSlideshow && !externalOpenRequestedDuringStartup) {
      // A cold categorized/multi-folder scan (no per-process cache yet) can take a
      // while on a large library — give it its own generous budget rather than
      // racing the fixed startup watchdog armed back at script load. For a
      // categorized scan this budget is then re-armed on every progress event
      // (see noteCategorizedScanProgress), so it measures a stall rather than
      // capping how long the library is allowed to take.
      armStartupWatchdog(STARTUP_WATCHDOG_SCAN_MS);
      // Priority: categorized mode > other configured folder mode > last opened file.
      const startupFolderModes = availableStartupFolderModes({ preferCategorized: true });
      for (const mode of startupFolderModes) {
        if (mode === 'categorized') {
          // eager: show the first image as soon as one has been hashed rather
          // than holding the startup overlay until all 10k+ are done.
          startupFile = await enterCategorizedMode(state.categorizedRoot, { eager: true });
          if (!startupFile && !externalOpenRequestedDuringStartup) showToast('Categorized folder no longer available');
        } else {
          startupFile = await enterMultiMode();
        }
        if (startupFile || externalOpenRequestedDuringStartup) {
          break;
        }
      }
      if (!startupFile && !startupFolderModes.length && !externalOpenRequestedDuringStartup) {
        startupFile = appSettings.lastFile;
      }
    }

    // A file opened from outside while the scan ran is what the user asked to
    // see, the same as one named on the command line: stand the armed auto-open
    // down too, or the supervisor would start it the moment an image appears.
    if (autoSlideshowArmed && externalOpenRequestedDuringStartup) {
      startupFile = null;
      slideshowDesired = false;
      autoSlideshowFillPending = false;
    }

    if (startupFile) {
      // Fresh budget for the file/URL fetch + decode; finishStartupLoadingAfterImageReady
      // takes over (and cancels this) once the image is actually on its way.
      armStartupWatchdog(STARTUP_WATCHDOG_LOAD_MS);
      if (initialIsPasted) {
        await loadFile(startupFile, { temporary: true });
      } else if (initialFile) {
        const handed = await window.imageAPI.mediaList(startupFile).catch(() => null);
        if (handed?.items?.length) await openMediaList(handed, startupFile);
        else await openFileInMultiFolderMode(startupFile);
      } else {
        await loadFile(startupFile);
      }
      viewedFolderTab = state.mode;
      renderFolderPanelSections();
      if (autoSlideshowArmed) {
        // No setRandomize(true) here any more: the slideshow shuffles on its
        // own, and forcing the browse order to random was what made the arrow
        // keys stop stepping through the folder in order. The fill zoom comes
        // with the start itself (applyPendingAutoSlideshowFill).
        startSlideshow();
      }
    }
    if (startupFile) {
      finishStartupLoadingAfterImageReady();
      return;
    }
  } catch (error) {
    debugLog('startup:error', { error: error?.message || String(error) });
    showToast('Startup loading failed');
    // Reveal the UI on error too — otherwise app-starting keeps the titlebar and
    // everything else hidden, leaving a permanently black window.
    document.body.classList.remove('app-starting');
  } finally {
    if (!startupFile) {
      document.body.classList.remove('app-starting');
    }
  }
})();
