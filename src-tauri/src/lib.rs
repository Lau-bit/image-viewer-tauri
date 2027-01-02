mod shared_style;
// Shared with the other viewers; not all of it is used here.
#[allow(dead_code)]
mod media_labels;
mod media_list;
mod sidecar_lock;
mod view_log;
use sidecar_lock::SidecarLock;

use arboard::{Clipboard, ImageData};
use base64::{engine::general_purpose::STANDARD as BASE64, Engine as _};
use image::{
    metadata::Orientation, DynamicImage, ImageBuffer, ImageDecoder, ImageFormat, ImageReader, Rgba,
    RgbaImage,
};
use serde::{Deserialize, Serialize};
use std::{
    borrow::Cow,
    collections::{hash_map::DefaultHasher, HashMap, VecDeque},
    fs,
    fs::File,
    hash::{Hash, Hasher},
    io::{Read as IoRead, Write as IoWrite},
    path::{Path, PathBuf},
    process::{Command, Stdio},
    sync::{
        atomic::{AtomicBool, AtomicIsize, AtomicUsize, Ordering},
        Mutex, OnceLock,
    },
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};
use tauri::{
    AppHandle, Emitter, LogicalPosition, LogicalSize, Manager, PhysicalPosition, PhysicalSize,
    Position, Size, WebviewWindow, WebviewWindowBuilder,
};
use tauri_plugin_dialog::DialogExt;

// Set on the executable when it is relaunched for "Open in new window", so the
// new process runs as its own standalone instance instead of being folded into
// the existing one by the single-instance plugin.
const STANDALONE_INSTANCE_ENV: &str = "IMAGE_VIEWER_STANDALONE_INSTANCE";

#[cfg(windows)]
use std::ffi::OsString;
#[cfg(windows)]
use std::os::windows::{ffi::OsStringExt, process::CommandExt};
#[cfg(windows)]
use windows_sys::Win32::Graphics::Dwm::DwmSetWindowAttribute;
#[cfg(windows)]
use windows_sys::Win32::{
    Foundation::{CloseHandle, HWND, LPARAM, LRESULT, POINT, RECT, WPARAM},
    Graphics::Gdi::{
        CreateCompatibleDC, DeleteDC, GetDIBits, GetObjectW, ScreenToClient, BITMAP, BITMAPINFO,
        BI_RGB, DIB_RGB_COLORS, HBITMAP,
    },
    System::{
        DataExchange::{
            CloseClipboard, EnumClipboardFormats, GetClipboardData, GetClipboardFormatNameW,
            IsClipboardFormatAvailable, OpenClipboard, RegisterClipboardFormatW,
        },
        Memory::{GlobalLock, GlobalSize, GlobalUnlock},
        Threading::{
            OpenProcess, QueryFullProcessImageNameW, CREATE_NO_WINDOW,
            PROCESS_QUERY_LIMITED_INFORMATION,
        },
    },
    UI::HiDpi::{GetDpiForWindow, GetSystemMetricsForDpi},
    UI::Shell::{
        DefSubclassProc, DragQueryFileW, RemoveWindowSubclass, SetWindowSubclass, HDROP,
    },
    UI::WindowsAndMessaging::{
        EnumWindows, GetClientRect, GetMessagePos, GetWindowThreadProcessId, IsIconic,
        IsWindowVisible, RemovePropW, SetPropW, ShowWindowAsync, HTCLIENT, HTCLOSE, HTMAXBUTTON,
        HTMINBUTTON, HTRIGHT, HTTOP, HTTOPRIGHT, SM_CXPADDEDBORDER, SM_CXSIZE, SM_CYCAPTION,
        SM_CYFRAME, SW_MINIMIZE, WM_NCDESTROY, WM_NCHITTEST, WM_NCLBUTTONDOWN,
    },
};

#[cfg(windows)]
const DWMWA_WINDOW_CORNER_PREFERENCE: u32 = 33;
#[cfg(windows)]
const DWMWCP_DEFAULT: u32 = 0;
#[cfg(windows)]
const DWMWCP_DONOTROUND: u32 = 1;

const IMAGE_EXTS: &[&str] = &[
    "jpg", "jpeg", "png", "gif", "bmp", "webp", "svg", "ico", "avif", "tif", "tiff",
];

// What the editor picker offers. The list lives here rather than in the
// frontend because the picker itself now does too -- see set_editor_path.
// Only what Windows can start by itself: a .ps1, .sh, .py or .js could be
// picked as well, and then failed every time (os error 193).
const EDITOR_PICKER_EXTS: &[&str] = &["exe", "bat", "cmd"];

// Backstop for read_file_bytes, which holds the file and its base64 encoding in
// memory at once (and the renderer then decodes a third copy). No real TIFF
// comes close; the cap only stops a pathological file from taking the process
// out. Exceeding it fails the read, and getFileUrl's catch falls back to the
// asset protocol, so the worst case is a TIFF that will not preview.
const MAX_IMAGE_READ_BYTES: u64 = 512 * 1024 * 1024;
const FOLDER_CACHE_TTL: Duration = Duration::from_secs(60);
const CATEGORIZED_CACHE_TTL: Duration = Duration::from_secs(60);
const MULTI_FOLDER_CACHE_TTL: Duration = Duration::from_secs(60);
const SECONDARY_WINDOW_STAGGER: i32 = 28;
const BORDERLESS_EDGE_EXPAND: i32 = 2;

#[derive(Clone)]
struct FolderCacheEntry {
    created_at: Instant,
    modified: Option<std::time::SystemTime>,
    files: Vec<String>,
}

// Categorized scans walk a tree and hash every image file, which is heavy on
// startup auto-slideshow and tab switches. Cache the result per root, keyed by
// the sidecar file's modified time so category edits (made by the categorizer
// app) invalidate it; the explicit Rescan button forces a fresh walk.
struct CategorizedCacheEntry {
    created_at: Instant,
    sidecar_modified: Option<SystemTime>,
    labels_version: i64,
    view: CategorizedRootView,
}

// Multi-folder scans stat every image across all enabled folders. Cache the
// snapshot keyed by the folder list, invalidating when any folder's modified
// time changes (a new/removed file bumps the directory mtime on Windows).
struct MultiFolderCacheEntry {
    created_at: Instant,
    signature: Vec<Option<SystemTime>>,
    images: Vec<MultiFolderImageView>,
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct WindowState {
    x: i32,
    y: i32,
    width: u32,
    height: u32,
    // The scale factor in effect when x/y/width/height were captured, so they
    // can be turned back into the physical desktop pixels they came from. See
    // set_window_bounds for why restoring them as *logical* values lands on the
    // wrong monitor at the wrong size on a mixed-DPI desktop.
    //
    // Optional because states written before this field existed have no way to
    // recover it; those keep the old logical behaviour.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    scale: Option<f64>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct WindowBounds {
    x: i32,
    y: i32,
    width: u32,
    height: u32,
}

// `default`: a file from before a field was added keeps everything else in it. Without that, one new field
// makes the whole file unreadable, and the app starts on its defaults (2026-12-25).
#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", default)]
struct Settings {
    #[serde(default)]
    editor_path: Option<String>,
    #[serde(default)]
    show_editor_button: bool,
    #[serde(default)]
    square_app_corners: bool,
    #[serde(default)]
    expand_borderless_edges: bool,
    #[serde(default)]
    auto_open_slideshow: bool,
    #[serde(default)]
    auto_slideshow_fill_zoom: bool,
    // The configured main window is the "special 1st window": its own position
    // preset, the startup auto-slideshow, and the marker App Launcher's ✕ Media
    // leaves open. Off = every window, the first included, works like a 2nd+.
    // On by default: that is how the app always behaved.
    #[serde(default = "default_true")]
    special_first_window: bool,
    #[serde(default)]
    edge_arrows_visible: bool,
    #[serde(default)]
    edge_arrows_invisible: bool,
    #[serde(default)]
    last_file: Option<String>,
    #[serde(default)]
    categorized_root: Option<String>,
    #[serde(default)]
    categorized_category_filter: Option<Vec<String>>,
    // What is shown, blurred or hidden when a window opens (`media-filter.js` knows its fields). None = Safe.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    startup_view: Option<serde_json::Value>,
    // The ticked categories have been carried over to the new types.
    #[serde(default)]
    types_ticked: bool,
    // The list of types as last seen, to tell a renamed one from a new one.
    types_known: Vec<String>,
    #[serde(default)]
    multi_folders: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    window: Option<WindowState>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    first_window: Option<WindowState>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    secondary_window: Option<WindowState>,
}

impl Default for Settings {
    fn default() -> Self {
        Self {
            editor_path: None,
            show_editor_button: false,
            square_app_corners: false,
            expand_borderless_edges: false,
            auto_open_slideshow: false,
            auto_slideshow_fill_zoom: false,
            special_first_window: true,
            edge_arrows_visible: false,
            edge_arrows_invisible: false,
            last_file: None,
            categorized_root: None,
            categorized_category_filter: None,
            startup_view: None,
            types_ticked: false,
            types_known: Vec::new(),
            multi_folders: Vec::new(),
            window: None,
            first_window: None,
            secondary_window: None,
        }
    }
}

// What load_settings returns to the frontend (user-visible prefs + last_file for startup)
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct LoadedPrefs {
    show_editor_button: bool,
    square_app_corners: bool,
    expand_borderless_edges: bool,
    auto_open_slideshow: bool,
    auto_slideshow_fill_zoom: bool,
    special_first_window: bool,
    edge_arrows_visible: bool,
    edge_arrows_invisible: bool,
    last_file: Option<String>,
}

impl From<Settings> for LoadedPrefs {
    fn from(s: Settings) -> Self {
        Self {
            show_editor_button: s.show_editor_button,
            square_app_corners: s.square_app_corners,
            expand_borderless_edges: s.expand_borderless_edges,
            auto_open_slideshow: s.auto_open_slideshow,
            auto_slideshow_fill_zoom: s.auto_slideshow_fill_zoom,
            special_first_window: s.special_first_window,
            edge_arrows_visible: s.edge_arrows_visible,
            edge_arrows_invisible: s.edge_arrows_invisible,
            last_file: s.last_file,
        }
    }
}

fn default_true() -> bool {
    true
}

// What save_settings receives from the frontend: the toggles the user just changed, and only
// those. Each window has its own copy of the settings, which may be days old.
#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct ChangedPrefs {
    show_editor_button: Option<bool>,
    square_app_corners: Option<bool>,
    expand_borderless_edges: Option<bool>,
    auto_open_slideshow: Option<bool>,
    auto_slideshow_fill_zoom: Option<bool>,
    special_first_window: Option<bool>,
    edge_arrows_visible: Option<bool>,
    edge_arrows_invisible: Option<bool>,
}

impl ChangedPrefs {
    fn apply(&self, settings: &mut Settings) {
        let set = |to: &mut bool, value: Option<bool>| *to = value.unwrap_or(*to);
        set(&mut settings.show_editor_button, self.show_editor_button);
        set(&mut settings.square_app_corners, self.square_app_corners);
        set(&mut settings.expand_borderless_edges, self.expand_borderless_edges);
        set(&mut settings.auto_open_slideshow, self.auto_open_slideshow);
        set(&mut settings.auto_slideshow_fill_zoom, self.auto_slideshow_fill_zoom);
        set(&mut settings.special_first_window, self.special_first_window);
        set(&mut settings.edge_arrows_visible, self.edge_arrows_visible);
        set(&mut settings.edge_arrows_invisible, self.edge_arrows_invisible);
    }
}

#[derive(Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
struct CategorizedStatePrefs {
    root: Option<String>,
    category_filter: Option<Vec<String>>,
}

#[derive(Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
struct ClipboardDebugInfo {
    platform: String,
    formats: Vec<String>,
    arboard_file_list: Vec<String>,
    arboard_image: Option<String>,
    arboard_image_error: Option<String>,
    windows_file_drop: Vec<String>,
}

// `rename_all` names the variants, `rename_all_fields` what is inside them. Without the second
// the page looked for `filePath`, was sent `file_path`, and no paste ever opened.
#[derive(Debug, Serialize)]
#[serde(tag = "type", rename_all = "camelCase", rename_all_fields = "camelCase")]
enum PasteResult {
    File { file_path: String, temporary: bool },
}

/// The app handle for background threads. Cloning or dropping an `AppHandle`, or anything that
/// does so inside (`get_webview_window`, `emit_to`), off the main thread races a non-atomic Rc
/// in tao and kills the app without a message (measured in video-player-tauri, 2026-12-08). So:
/// set once in `setup`, never dropped, and only borrowed to post work to the main thread.
static APP: OnceLock<AppHandle> = OnceLock::new();

/// Post `f` to the main thread. Dropped if `setup` has not run yet.
fn on_main_thread(f: impl FnOnce(&AppHandle) + Send + 'static) {
    if let Some(app) = APP.get() {
        let _ = app.run_on_main_thread(move || {
            if let Some(app) = APP.get() {
                f(app);
            }
        });
    }
}

#[derive(Default)]
struct AppState {
    // Last reported minimized state per window (`poll_minimized_windows`).
    last_minimized: Mutex<HashMap<String, bool>>,
    folder_cache: Mutex<HashMap<PathBuf, FolderCacheEntry>>,
    categorized_cache: Mutex<HashMap<String, CategorizedCacheEntry>>,
    multi_folder_cache: Mutex<HashMap<Vec<String>, MultiFolderCacheEntry>>,
    pending_initial_files: Mutex<HashMap<String, String>>,
    window_counter: AtomicUsize,
    // External open requests handed over by the single-instance plugin, waiting
    // to be turned into windows, plus the two flags that decide when building
    // one is safe. All three exist because such a request arrives on the main
    // thread from inside a window procedure — see `request_viewer_window`.
    pending_open_requests: Mutex<VecDeque<Option<String>>>,
    building_viewer_window: AtomicBool,
    ready_for_viewer_windows: AtomicBool,
    // Path and time of the last external open, so an accidental double-click
    // collapses into one window (EXTERNAL_OPEN_DEDUPE_WINDOW). One slot is
    // enough: a double-click is always the same path twice in a row.
    last_external_open: Mutex<Option<(String, Instant)>>,
    // Serializes copy_to_clipboard/paste_from_clipboard against each other now
    // that both are async: without this, paste's multi-format probe holds the
    // OS clipboard open far longer than copy's short retry budget, so a
    // concurrent copy can spuriously fail with "clipboard occupied", and two
    // rapid copies can land on the clipboard out of the order they were
    // requested.
    clipboard_lock: tauri::async_runtime::Mutex<()>,
    // Serializes set_image_category's read-modify-write of the categorizer
    // sidecar. Without it two overlapping assignments (a category hotkey pressed
    // twice before the first await returns, or two windows of this process) both
    // read the file, then both write their own edit back over the other's —
    // silently dropping one. The sidecar is not a derived cache we can rebuild:
    // it holds the categorizer's OCR/NSFW classification of the whole library.
    //
    // Only within one process. "Open in new window" relaunches the exe as a
    // standalone instance with its own AppState, so two of those assigning
    // categories at the same moment can still lose an edit — the same
    // cross-process gap write_json_atomic documents for settings, and the reason
    // that one is merely accepted rather than solved.
    categorizer_lock: tauri::async_runtime::Mutex<()>,
    // Serializes the settings read-modify-write commands against each other.
    // Making them async (to get file I/O off the UI thread) means they can now
    // genuinely run concurrently on tokio's blocking pool where before they
    // were implicitly serialized by all running inline on the single UI
    // thread — without this, two commands racing (e.g. a debounced
    // set_last_file and a settings toggle) can interleave their
    // read-modify-write and silently drop one of the two updates, even though
    // each individual write is itself atomic.
    settings_lock: tauri::async_runtime::Mutex<()>,
}

// Runs `f` on the blocking thread pool while holding `lock` for the whole
// operation, serializing callers that would otherwise race now that they're
// async (see the AppState field comments for clipboard_lock/settings_lock).
async fn run_locked<T, F>(lock: &tauri::async_runtime::Mutex<()>, f: F) -> Result<T, String>
where
    F: FnOnce() -> Result<T, String> + Send + 'static,
    T: Send + 'static,
{
    let _guard = lock.lock().await;
    tauri::async_runtime::spawn_blocking(f)
        .await
        .map_err(|error| format!("Background task panicked: {error}"))?
}

fn is_image_path(path: &Path) -> bool {
    path.extension()
        .and_then(|ext| ext.to_str())
        .map(|ext| {
            IMAGE_EXTS
                .iter()
                .any(|candidate| candidate.eq_ignore_ascii_case(ext))
        })
        .unwrap_or(false)
}

// ==============================
// Categorized root scanning (reads image-categorizer-tauri's sidecar file)
// ==============================
const CATEGORIZER_SIDECAR_FILE_NAME: &str = ".image-categorizer.json";
const CATEGORIZER_MAX_SCAN_DEPTH: usize = 4;
const CATEGORIZER_HASH_SAMPLE_BYTES: usize = 65536;

// Matching an image to a sidecar record requires hashing it (open + read 64KB),
// which on a 10k+ library dominates the scan. categorized_cache above only helps
// within one process lifetime, so every fresh launch re-read every file from
// disk. This on-disk cache keys each hash by (path, size, mtime): a relaunch
// re-hashes only what actually changed, and the rest of the scan costs a
// directory walk plus a map lookup per file. Keyed by root so scanning one root
// never evicts another's entries, and so entries for deleted files fall out
// naturally (each scan rewrites its root's map from the files it just saw).
const CATEGORIZED_HASH_CACHE_FILE_NAME: &str = "categorized-hash-cache.json";
// Cap the hashing fan-out. The work is I/O-bound, so a handful of threads
// saturate the disk queue; more only add contention.
const CATEGORIZED_HASH_MAX_THREADS: usize = 8;
// Partial results are emitted at most this often: fast enough that the first
// images reach the UI almost immediately, slow enough that a 10k-file scan
// doesn't push 10k separate messages through the IPC channel.
const CATEGORIZED_SCAN_PROGRESS_INTERVAL: Duration = Duration::from_millis(100);
const CATEGORIZED_SCAN_PROGRESS_EVENT: &str = "categorized-scan-progress";
// Also flush a batch once it reaches this many images, not just on the interval.
// When every hash is a cache hit the collector drains the whole library well
// inside one interval, so the "stream" collapsed into a single event carrying
// every image at once — which defeats the point and, at 20k+ images, made one
// batch a multi-MB clone plus a multi-MB JSON payload in a single spike.
const CATEGORIZED_SCAN_BATCH_MAX: usize = 2000;

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CategorizerImageRecord {
    #[serde(default)]
    category: Option<String>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CategorizerSidecar {
    #[serde(default)]
    categories: Vec<String>,
    #[serde(default)]
    images: HashMap<String, CategorizerImageRecord>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct CategorizedCategoryView {
    name: String,
    count: usize,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct CategorizedImageView {
    path: String,
    // The type it is listed under (`media_labels::Labels::of`).
    category: String,
    modified_ms: u64,
    #[serde(flatten)]
    label: media_labels::Label,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct CategorizedRootView {
    root: String,
    categories: Vec<CategorizedCategoryView>,
    images: Vec<CategorizedImageView>,
    // Every type there is, once images are sorted by type; empty while the older categories are listed.
    types: Vec<String>,
    // Names a type had before (`media_labels::Labels::came_from`).
    came_from: HashMap<String, Vec<String>>,
}

// Streamed to the requesting window while a scan runs, so a large library can
// show its first images (and honest progress) long before the whole tree is
// hashed. `images` carries only the images resolved since the previous event —
// the renderer accumulates — while `categories` is always the full running
// tally so panel counts can tick up live. `scan_id` echoes the caller's token
// so a window can ignore events from a scan it has already superseded.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct CategorizedScanProgress {
    scan_id: Option<String>,
    root: String,
    scanned: usize,
    total: usize,
    images: Vec<CategorizedImageView>,
    categories: Vec<CategorizedCategoryView>,
    types: Vec<String>,
    // Names a type had before (`media_labels::Labels::came_from`).
    came_from: HashMap<String, Vec<String>>,
    done: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CategorizedHashEntry {
    size: u64,
    modified_ms: u64,
    hash: String,
}

#[derive(Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CategorizedHashCache {
    #[serde(default)]
    roots: HashMap<String, HashMap<String, CategorizedHashEntry>>,
}

// An image file found by the directory walk, before it has been hashed. The
// walk records size/mtime from the directory entry itself so the hash phase
// never needs a second stat.
struct CategorizedCandidate {
    path: PathBuf,
    size: u64,
    modified_ms: u64,
}

// One candidate after hashing: `hash` is None if the file could not be read,
// `category` is None if it hashed fine but has no sidecar record.
struct HashedCandidate {
    path: String,
    size: u64,
    modified_ms: u64,
    hash: Option<String>,
    category: Option<String>,
}

fn categorized_hash_cache_path(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(app
        .path()
        .app_data_dir()
        .map_err(|error| format!("Failed to resolve app data directory: {error}"))?
        .join(CATEGORIZED_HASH_CACHE_FILE_NAME))
}

fn load_categorized_hash_cache(app: &AppHandle) -> CategorizedHashCache {
    categorized_hash_cache_path(app)
        .ok()
        .and_then(|path| fs::read_to_string(path).ok())
        .and_then(|data| serde_json::from_str::<CategorizedHashCache>(&data).ok())
        .unwrap_or_default()
}

// A purely derived cache: any failure here costs the next scan some re-hashing,
// never correctness, so errors are swallowed rather than failing the scan.
fn save_categorized_hash_cache(
    app: &AppHandle,
    root: &str,
    entries: HashMap<String, CategorizedHashEntry>,
) {
    let Ok(path) = categorized_hash_cache_path(app) else {
        return;
    };
    let mut cache = load_categorized_hash_cache(app);
    // Drop roots that are no longer categorized folders. Each scan rewrites its
    // own root's map, so entries for deleted *files* self-prune — but the roots
    // map itself only ever grew: every root ever scanned kept a full copy of its
    // library forever, so the file grew without bound and each scan paid a parse
    // and a serialize of every root it had ever seen, not just the one in hand.
    cache.roots.retain(|key, _| {
        key == root
            || PathBuf::from(key)
                .join(CATEGORIZER_SIDECAR_FILE_NAME)
                .is_file()
    });
    cache.roots.insert(root.to_string(), entries);
    if let Ok(data) = serde_json::to_string(&cache) {
        let _ = write_json_atomic(&path, &data, "categorized hash cache");
    }
}

fn build_categorized_categories(
    names: &[String],
    category_counts: &HashMap<String, usize>,
) -> Vec<CategorizedCategoryView> {
    names
        .iter()
        .filter_map(|name| {
            let count = *category_counts.get(name).unwrap_or(&0);
            if count > 0 {
                Some(CategorizedCategoryView {
                    name: name.clone(),
                    count,
                })
            } else {
                None
            }
        })
        .collect()
}

// Mirrors image-categorizer-tauri's own hash_file: size + first 64KB hashed with DefaultHasher.
// Both apps must be built with the same Rust toolchain for the hashes to line up.
/// The categorizer's label file, for reading without its lock. A copy of the categorizer that
/// still saves in place leaves the file broken for some 25 ms, so give a bad read another try.
fn read_sidecar(path: &Path) -> Result<CategorizerSidecar, String> {
    let mut attempt = 0;
    loop {
        let result = fs::read_to_string(path)
            .map_err(|_| "Not a categorized folder (no .image-categorizer.json found).".to_string())
            .and_then(|raw| {
                serde_json::from_str(&raw)
                    .map_err(|error| format!("Failed to parse .image-categorizer.json: {error}"))
            });
        attempt += 1;
        if result.is_ok() || attempt == 5 || !path.is_file() {
            return result;
        }
        std::thread::sleep(Duration::from_millis(100));
    }
}

fn categorizer_hash_file(path: &Path, size: u64) -> Result<String, String> {
    let file = File::open(path).map_err(|error| format!("Failed to open {}: {error}", path.display()))?;
    // Not a single `read`: that may return less than asked for, which would give an unchanged
    // file another id and cut it off from its labels (as in image-categorizer-tauri).
    let mut buffer = Vec::with_capacity(CATEGORIZER_HASH_SAMPLE_BYTES.min(size as usize));
    file.take(CATEGORIZER_HASH_SAMPLE_BYTES as u64)
        .read_to_end(&mut buffer)
        .map_err(|error| format!("Failed to read {}: {error}", path.display()))?;

    let mut hasher = DefaultHasher::new();
    size.hash(&mut hasher);
    buffer[..].hash(&mut hasher);
    Ok(format!("{:016x}", hasher.finish()))
}

// Walk only — deliberately does no file opens, so the total is known (and the
// hash phase can report progress against it) after a pass that costs one
// read_dir per folder. Sizes/mtimes come from the directory entry, which on
// Windows is already populated by the enumeration itself and so is free.
fn collect_categorized_candidates(
    folder: &Path,
    depth: usize,
    candidates: &mut Vec<CategorizedCandidate>,
) -> Result<(), String> {
    let entries = fs::read_dir(folder).map_err(|error| format!("Failed to read folder {}: {error}", folder.display()))?;
    for entry in entries.filter_map(Result::ok) {
        let path = entry.path();
        let name = path
            .file_name()
            .map(|value| value.to_string_lossy().to_string())
            .unwrap_or_default();
        if name.starts_with('.') {
            continue;
        }

        // entry.file_type()/entry.metadata() describe the link itself, so a
        // symlink falls back to the path-based (link-following) calls to keep
        // the previous behaviour of scanning through linked folders.
        let Ok(file_type) = entry.file_type() else { continue };
        let (is_dir, metadata) = if file_type.is_symlink() {
            match fs::metadata(&path) {
                Ok(metadata) => (metadata.is_dir(), Some(metadata)),
                Err(_) => continue,
            }
        } else {
            (file_type.is_dir(), entry.metadata().ok())
        };

        if is_dir {
            if depth < CATEGORIZER_MAX_SCAN_DEPTH {
                // A folder in it that cannot be read is passed over: only the library itself
                // being unreadable is a reason to show nothing at all.
                let _ = collect_categorized_candidates(&path, depth + 1, candidates);
            }
            continue;
        }

        if !is_image_path(&path) {
            continue;
        }
        let Some(metadata) = metadata else { continue };
        if !metadata.is_file() {
            continue;
        }

        candidates.push(CategorizedCandidate {
            size: metadata.len(),
            modified_ms: metadata
                .modified()
                .ok()
                .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
                .map(|duration| duration.as_millis() as u64)
                .unwrap_or_default(),
            path,
        });
    }
    Ok(())
}

/// What the older label file says; nothing in a library sorted by type, which does not need it.
fn read_library(root: &Path, labels: &media_labels::Labels) -> Result<CategorizerSidecar, String> {
    if labels.sorted() {
        return Ok(CategorizerSidecar::default());
    }
    read_sidecar(&root.join(CATEGORIZER_SIDECAR_FILE_NAME))
}

fn scan_categorized_root_blocking(
    app: Option<AppHandle>,
    window_label: Option<String>,
    scan_id: Option<String>,
    root: String,
) -> Result<CategorizedRootView, String> {
    let root_path = PathBuf::from(&root);
    let labels = media_labels::load(&root_path)?;
    let sidecar = read_library(&root_path, &labels)?;
    let category_names = labels.list(&sidecar.categories);

    let mut candidates = Vec::new();
    collect_categorized_candidates(&root_path, 0, &mut candidates)?;
    let total = candidates.len();

    let cached_hashes = app
        .as_ref()
        .map(|app| {
            load_categorized_hash_cache(app)
                .roots
                .remove(&root)
                .unwrap_or_default()
        })
        .unwrap_or_default();

    let mut images: Vec<CategorizedImageView> = Vec::new();
    let mut category_counts: HashMap<String, usize> = HashMap::new();
    let mut fresh_hashes: HashMap<String, CategorizedHashEntry> = HashMap::with_capacity(total);

    // Emits to the one window that asked for this scan. A plain `emit` would
    // broadcast to every window, and each window runs its own independent scan
    // with its own accumulated image list — so another window would append this
    // scan's partial batches on top of its own and end up with duplicates.
    let emit_progress = |scanned: usize,
                         batch: Vec<CategorizedImageView>,
                         category_counts: &HashMap<String, usize>,
                         done: bool| {
        let (Some(app), Some(label)) = (app.as_ref(), window_label.as_ref()) else {
            return;
        };
        let _ = app.emit_to(
            label.as_str(),
            CATEGORIZED_SCAN_PROGRESS_EVENT,
            CategorizedScanProgress {
                scan_id: scan_id.clone(),
                root: root.clone(),
                scanned,
                total,
                images: batch,
                categories: build_categorized_categories(&category_names, category_counts),
                types: labels.types.clone(),
                came_from: labels.came_from.clone(),
                done,
            },
        );
    };

    if total == 0 {
        emit_progress(0, Vec::new(), &category_counts, true);
        return Ok(CategorizedRootView {
            root,
            categories: Vec::new(),
            images,
            types: labels.types.clone(),
            came_from: labels.came_from.clone(),
        });
    }

    let thread_count = std::thread::available_parallelism()
        .map(|value| value.get())
        .unwrap_or(1)
        .clamp(1, CATEGORIZED_HASH_MAX_THREADS)
        .min(total);
    // Chunked in order rather than work-stolen so the earliest candidates are
    // hashed first: the renderer shows the first batch it receives, so the
    // first image should be on screen within a batch interval of the walk.
    let chunk_size = (total + thread_count - 1) / thread_count;

    let (sender, receiver) = std::sync::mpsc::channel::<HashedCandidate>();
    let sidecar_ref = &sidecar;
    let cached_hashes_ref = &cached_hashes;

    std::thread::scope(|scope| {
        for chunk in candidates.chunks(chunk_size) {
            let sender = sender.clone();
            scope.spawn(move || {
                for candidate in chunk {
                    let path = candidate.path.to_string_lossy().to_string();
                    let hash = cached_hashes_ref
                        .get(&path)
                        .filter(|entry| {
                            entry.size == candidate.size && entry.modified_ms == candidate.modified_ms
                        })
                        .map(|entry| entry.hash.clone())
                        .or_else(|| categorizer_hash_file(&candidate.path, candidate.size).ok());

                    let category = hash
                        .as_ref()
                        .and_then(|hash| sidecar_ref.images.get(hash))
                        .and_then(|record| record.category.clone());

                    // A closed receiver means the collector is gone; nothing
                    // left to do but stop early.
                    if sender
                        .send(HashedCandidate {
                            path,
                            size: candidate.size,
                            modified_ms: candidate.modified_ms,
                            hash,
                            category,
                        })
                        .is_err()
                    {
                        return;
                    }
                }
            });
        }
        // The workers hold the only remaining senders, so the collector loop
        // below ends exactly when the last worker finishes.
        drop(sender);

        let mut scanned = 0usize;
        let mut batch: Vec<CategorizedImageView> = Vec::new();
        let mut last_emit = Instant::now();
        let mut emitted_any = false;

        for hashed in receiver {
            scanned += 1;
            let label = labels.listed(hashed.hash.as_deref(), hashed.category.as_deref());
            if let Some(hash) = hashed.hash {
                fresh_hashes.insert(
                    hashed.path.clone(),
                    CategorizedHashEntry {
                        size: hashed.size,
                        modified_ms: hashed.modified_ms,
                        hash,
                    },
                );
            }
            if let Some((category, label)) = label {
                *category_counts.entry(category.clone()).or_insert(0) += 1;
                let view = CategorizedImageView {
                    path: hashed.path,
                    category,
                    modified_ms: hashed.modified_ms,
                    label,
                };
                batch.push(view.clone());
                images.push(view);
            }

            // Push the very first images the moment they exist rather than
            // waiting out the interval — this is what makes an image appear
            // while the remaining thousands are still being hashed.
            let first_images_ready = !emitted_any && !batch.is_empty();
            if first_images_ready
                || batch.len() >= CATEGORIZED_SCAN_BATCH_MAX
                || last_emit.elapsed() >= CATEGORIZED_SCAN_PROGRESS_INTERVAL
            {
                emit_progress(scanned, std::mem::take(&mut batch), &category_counts, false);
                emitted_any = true;
                last_emit = Instant::now();
            }
        }

        emit_progress(scanned, std::mem::take(&mut batch), &category_counts, true);
    });

    if let Some(app) = app.as_ref() {
        save_categorized_hash_cache(app, &root, fresh_hashes);
    }

    let categories = build_categorized_categories(&category_names, &category_counts);

    Ok(CategorizedRootView {
        root,
        categories,
        images,
        types: labels.types.clone(),
        came_from: labels.came_from.clone(),
    })
}

#[tauri::command]
async fn scan_categorized_root(
    app: AppHandle,
    window: WebviewWindow,
    state: tauri::State<'_, AppState>,
    root: String,
    force: Option<bool>,
    scan_id: Option<String>,
) -> Result<CategorizedRootView, String> {
    let sidecar_path = PathBuf::from(&root).join(CATEGORIZER_SIDECAR_FILE_NAME);
    let sidecar_modified = fs::metadata(&sidecar_path)
        .and_then(|meta| meta.modified())
        .ok()
        .filter(|_| !media_labels::in_use(Path::new(&root)));
    let labels_version = media_labels::version(Path::new(&root));

    if !force.unwrap_or(false) {
        if let Ok(cache) = state.categorized_cache.lock() {
            if let Some(entry) = cache.get(&root) {
                if entry.sidecar_modified == sidecar_modified
                    && entry.labels_version == labels_version
                    && entry.created_at.elapsed() < CATEGORIZED_CACHE_TTL
                {
                    // Returned whole from the in-process cache, so no progress
                    // events are emitted for this path — the renderer must treat
                    // the resolved value as authoritative and never wait on a
                    // `done` event that will not arrive.
                    return Ok(entry.view.clone());
                }
            }
        }
    }

    let scan_root = root.clone();
    let window_label = window.label().to_string();
    let view = tauri::async_runtime::spawn_blocking(move || {
        scan_categorized_root_blocking(Some(app), Some(window_label), scan_id, scan_root)
    })
    .await
    .map_err(|error| format!("Categorized folder scan failed: {error}"))??;

    if let Ok(mut cache) = state.categorized_cache.lock() {
        cache.retain(|key, entry| {
            key == &root || entry.created_at.elapsed() < CATEGORIZED_CACHE_TTL
        });
        cache.insert(
            root,
            CategorizedCacheEntry {
                created_at: Instant::now(),
                sidecar_modified,
                labels_version,
                view: view.clone(),
            },
        );
    }

    Ok(view)
}

fn now_iso() -> String {
    let duration = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default();
    let secs = duration.as_secs();
    let millis = duration.subsec_millis();
    let days = secs / 86400;
    let (y, m, d) = civil_from_days(days as i64);
    let rem = secs % 86400;
    format!(
        "{y:04}-{m:02}-{d:02}T{:02}:{:02}:{:02}.{millis:03}Z",
        rem / 3600,
        (rem % 3600) / 60,
        rem % 60
    )
}

// Howard Hinnant's days-from-civil algorithm (inverse), public-domain.
fn civil_from_days(z: i64) -> (i64, u32, u32) {
    let z = z + 719468;
    let era = if z >= 0 { z } else { z - 146096 } / 146097;
    let doe = (z - era * 146097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365;
    let y = yoe as i64 + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = (doy - (153 * mp + 2) / 5 + 1) as u32;
    let m = if mp < 10 { mp + 3 } else { mp - 9 } as u32;
    (if m <= 2 { y + 1 } else { y }, m, d)
}

// Write a manual category assignment back into the categorizer sidecar. The
// file is parsed as a generic JSON value so any fields the external categorizer
// tool wrote (beyond `category`) survive the write-back untouched.
fn set_image_category_blocking(root: String, path: String, category: String) -> Result<(), String> {
    let root_path = PathBuf::from(&root);
    // Held across the whole read-modify-write. categorizer_lock only serialises
    // this process; image-categorizer-tauri writes the same file from another
    // one, and so does a second viewer window (each is its own process).
    let _sidecar_lock = SidecarLock::acquire(&root_path);
    let sidecar_path = root_path.join(CATEGORIZER_SIDECAR_FILE_NAME);
    let raw = fs::read_to_string(&sidecar_path)
        .map_err(|_| "Not a categorized folder (no .image-categorizer.json found).".to_string())?;
    let mut sidecar: serde_json::Value = serde_json::from_str(&raw)
        .map_err(|error| format!("Failed to parse .image-categorizer.json: {error}"))?;

    let file_path = PathBuf::from(&path);
    let metadata = fs::metadata(&file_path)
        .map_err(|error| format!("Failed to read {}: {error}", file_path.display()))?;
    let hash = categorizer_hash_file(&file_path, metadata.len())?;

    let root_obj = sidecar
        .as_object_mut()
        .ok_or_else(|| "Invalid .image-categorizer.json structure.".to_string())?;

    let categories = root_obj
        .entry("categories")
        .or_insert_with(|| serde_json::Value::Array(Vec::new()));
    if let Some(list) = categories.as_array_mut() {
        if !list
            .iter()
            .any(|value| value.as_str() == Some(category.as_str()))
        {
            list.push(serde_json::Value::String(category.clone()));
        }
    }

    let images = root_obj
        .entry("images")
        .or_insert_with(|| serde_json::Value::Object(serde_json::Map::new()));
    let images_obj = images
        .as_object_mut()
        .ok_or_else(|| "Invalid .image-categorizer.json images map.".to_string())?;
    let record = images_obj
        .entry(hash)
        .or_insert_with(|| serde_json::Value::Object(serde_json::Map::new()));
    // Mirror the categorizer's own manual assignment: classifiedBy "manual"
    // marks it as a user override so the categorizer's next scan keeps the
    // choice instead of re-running auto-classification over it.
    let classified_at = now_iso();
    match record.as_object_mut() {
        Some(record_obj) => {
            record_obj.insert("category".to_string(), serde_json::Value::String(category));
            record_obj.insert(
                "classifiedBy".to_string(),
                serde_json::Value::String("manual".to_string()),
            );
            record_obj.insert(
                "classifiedAt".to_string(),
                serde_json::Value::String(classified_at),
            );
        }
        None => {
            *record = serde_json::json!({
                "category": category,
                "classifiedBy": "manual",
                "classifiedAt": classified_at,
            });
        }
    }

    let data = serde_json::to_string_pretty(&sidecar)
        .map_err(|error| format!("Failed to serialize .image-categorizer.json: {error}"))?;
    write_json_atomic(&sidecar_path, &data, ".image-categorizer.json")
}

#[tauri::command]
async fn set_image_category(
    state: tauri::State<'_, AppState>,
    root: String,
    path: String,
    category: String,
) -> Result<(), String> {
    run_locked(&state.categorizer_lock, move || {
        set_image_category_blocking(root, path, category)
    })
    .await
}

fn settings_path(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(app
        .path()
        .app_data_dir()
        .map_err(|error| format!("Failed to resolve app data directory: {error}"))?
        .join("settings.json"))
}

fn normalize_settings(mut settings: Settings) -> Settings {
    if settings.first_window.is_none() {
        settings.first_window = settings.window.take();
    } else {
        settings.window = None;
    }
    settings
}

fn load_settings_inner(app: &AppHandle) -> Settings {
    settings_path(app)
        .ok()
        .and_then(|path| fs::read_to_string(path).ok())
        .and_then(|data| serde_json::from_str::<Settings>(&data).ok())
        .map(normalize_settings)
        .unwrap_or_default()
}

/// For the commands that write the file back. There a file that cannot be read is an error, not an
/// empty one: the next save would put the defaults over the folders, ticked types and window places.
fn load_settings_to_change(app: &AppHandle) -> Result<Settings, String> {
    read_settings_to_change(&settings_path(app)?)
}

fn read_settings_to_change(path: &Path) -> Result<Settings, String> {
    let data = match fs::read(path) {
        Ok(data) => data,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            return Ok(Settings::default())
        }
        Err(error) => return Err(format!("Not saved, the settings cannot be read: {error}")),
    };
    if let Ok(settings) = serde_json::from_slice::<Settings>(&data) {
        return Ok(normalize_settings(settings));
    }
    // Broken for good. Start over, but keep what was there.
    fs::copy(path, path.with_extension("json.bad"))
        .map_err(|error| format!("Not saved, the settings file is broken: {error}"))?;
    Ok(Settings::default())
}

// Write-then-rename rather than a direct write: an in-place fs::write that's
// interrupted (crash, power loss), or that overlaps another process's write
// (e.g. a window opened via "Open in new window" is a separate process
// sharing this same file), can otherwise leave a truncated/corrupt file that
// fails to parse on next read, silently resetting it to default. Rename is
// atomic, so readers only ever see a fully written file; the temp file is
// fsync'd before the rename so the write actually survives a crash/power-loss
// immediately afterward too (a rename alone only protects against a reader
// observing a torn write, not against the data never reaching disk). The
// per-process-id temp name keeps two processes writing at nearly the same
// instant from colliding on the temp file itself; the last rename to win
// still simply overwrites the other's update (an accepted, rare edge case for
// a single-user desktop app, not worth a cross-process lock) — but unlike the
// old code, a failed rename no longer leaks the temp file forever.
//
// The temp name also carries a counter, not just the process id: a process id
// alone is only unique *between* processes, so two writers inside one process
// picked the same temp path, and File::create would truncate the other's
// half-written file — publishing a torn mix of both via the rename. Locks make
// that unreachable for some callers (see settings_lock/categorizer_lock), but
// the temp name must not depend on every caller remembering to hold one.
static WRITE_JSON_TMP_COUNTER: AtomicUsize = AtomicUsize::new(0);

/// Rename over a file that others may be reading. Windows refuses while a reader that does not
/// share deletion (Python, a backup, a virus scanner) has it open, which passes in moments.
fn replace_file(from: &Path, to: &Path) -> std::io::Result<()> {
    let mut attempt = 0;
    loop {
        let result = fs::rename(from, to);
        attempt += 1;
        match &result {
            Err(error) if error.kind() == std::io::ErrorKind::PermissionDenied && attempt < 40 => {
                std::thread::sleep(Duration::from_millis(50));
            }
            _ => return result,
        }
    }
}

fn write_json_atomic(path: &Path, data: &str, context: &str) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)
            .map_err(|error| format!("Failed to create directory for {context}: {error}"))?;
    }

    let tmp_path = path.with_extension(format!(
        "json.{}.{}.tmp",
        std::process::id(),
        WRITE_JSON_TMP_COUNTER.fetch_add(1, Ordering::Relaxed)
    ));
    let write_result = (|| -> Result<(), String> {
        let mut file = File::create(&tmp_path)
            .map_err(|error| format!("Failed to save {context}: {error}"))?;
        file
            .write_all(data.as_bytes())
            .map_err(|error| format!("Failed to save {context}: {error}"))?;
        file
            .sync_all()
            .map_err(|error| format!("Failed to save {context}: {error}"))
    })();

    if let Err(error) = write_result {
        let _ = fs::remove_file(&tmp_path);
        return Err(error);
    }

    replace_file(&tmp_path, path).map_err(|error| {
        let _ = fs::remove_file(&tmp_path);
        format!("Failed to save {context}: {error}")
    })
}

fn save_settings_inner(app: &AppHandle, settings: &Settings) -> Result<(), String> {
    let path = settings_path(app)?;
    let data = serde_json::to_string_pretty(settings)
        .map_err(|error| format!("Failed to serialize settings: {error}"))?;
    write_json_atomic(&path, &data, "settings")
}

fn current_logical_window_state(window: &WebviewWindow) -> Result<WindowState, String> {
    let scale = window
        .scale_factor()
        .map_err(|error| format!("Failed to read window scale factor: {error}"))?;
    let position = window
        .outer_position()
        .map_err(|error| format!("Failed to read window position: {error}"))?;
    let size = window
        .inner_size()
        .map_err(|error| format!("Failed to read window size: {error}"))?;

    Ok(WindowState {
        x: (f64::from(position.x) / scale).round() as i32,
        y: (f64::from(position.y) / scale).round() as i32,
        width: (f64::from(size.width) / scale).round() as u32,
        height: (f64::from(size.height) / scale).round() as u32,
        scale: Some(scale),
    })
}

// Turn a saved state back into the physical desktop rectangle it was captured
// from, given the scale factor that was in effect at capture time.
fn scaled_window_rect(bounds: &WindowState, scale: f64) -> (i32, i32, u32, u32) {
    let scaled = |value: f64| (value * scale).round();

    (
        scaled(f64::from(bounds.x)).clamp(f64::from(i32::MIN), f64::from(i32::MAX)) as i32,
        scaled(f64::from(bounds.y)).clamp(f64::from(i32::MIN), f64::from(i32::MAX)) as i32,
        scaled(f64::from(bounds.width)).clamp(1.0, f64::from(u32::MAX)) as u32,
        scaled(f64::from(bounds.height)).clamp(1.0, f64::from(u32::MAX)) as u32,
    )
}

fn stored_capture_scale(bounds: &WindowState) -> Option<f64> {
    bounds
        .scale
        .filter(|value| value.is_finite() && *value > 0.0)
}

// One monitor reduced to what the inference below needs: its physical rectangle
// and its scale factor. A plain tuple rather than tauri's Monitor so the rule
// can be unit-tested against a real desktop layout.
struct MonitorRect {
    x: i64,
    y: i64,
    width: i64,
    height: i64,
    scale: f64,
}

// Recover the capture scale of a state saved before `scale` was recorded.
//
// Such a state holds physical ÷ (scale of the monitor it was on), and nothing
// says which monitor that was — so the value alone is not enough to place the
// window, which is the bug. But it is enough to *test* a candidate: multiplying
// it by a monitor's scale must land the window's origin back inside that same
// monitor, and on a real layout only one monitor satisfies that. Example from
// this desktop: a saved (-488, 1086) times the left monitor's 1.0 gives
// (-488, 1086), inside the left monitor — consistent; times the 1.25 of either
// other monitor it gives (-610, 1357), which is inside neither of them.
//
// Monitors that agree on a scale can both match without ambiguity (the answer is
// the same). Only genuinely conflicting scales, or no match at all, give up —
// and then the caller keeps the old logical behaviour rather than guessing.
fn infer_capture_scale(monitors: &[MonitorRect], bounds: &WindowState) -> Option<f64> {
    let mut inferred: Option<f64> = None;

    for monitor in monitors {
        if !(monitor.scale.is_finite() && monitor.scale > 0.0) {
            continue;
        }
        let x = (f64::from(bounds.x) * monitor.scale).round() as i64;
        let y = (f64::from(bounds.y) * monitor.scale).round() as i64;
        let inside = x >= monitor.x
            && x < monitor.x + monitor.width
            && y >= monitor.y
            && y < monitor.y + monitor.height;
        if !inside {
            continue;
        }
        if inferred.is_some_and(|existing| existing != monitor.scale) {
            return None;
        }
        inferred = Some(monitor.scale);
    }

    inferred
}

fn window_monitor_rects(window: &WebviewWindow) -> Vec<MonitorRect> {
    window
        .available_monitors()
        .map(|monitors| {
            monitors
                .into_iter()
                .map(|monitor| {
                    let position = monitor.position();
                    let size = monitor.size();
                    MonitorRect {
                        x: i64::from(position.x),
                        y: i64::from(position.y),
                        width: i64::from(size.width),
                        height: i64::from(size.height),
                        scale: monitor.scale_factor(),
                    }
                })
                .collect()
        })
        .unwrap_or_default()
}

fn capture_scale(window: &WebviewWindow, bounds: &WindowState) -> Option<f64> {
    stored_capture_scale(bounds)
        .or_else(|| infer_capture_scale(&window_monitor_rects(window), bounds))
}

fn window_bounds_from_state(state: WindowState) -> WindowBounds {
    WindowBounds {
        x: state.x,
        y: state.y,
        width: state.width,
        height: state.height,
    }
}

fn expand_borderless_edges(bounds: &WindowState) -> WindowState {
    let expand = u32::try_from(BORDERLESS_EDGE_EXPAND).unwrap_or(0);
    WindowState {
        x: bounds.x.saturating_sub(BORDERLESS_EDGE_EXPAND),
        y: bounds.y.saturating_sub(BORDERLESS_EDGE_EXPAND),
        width: bounds.width.saturating_add(expand.saturating_mul(2)),
        height: bounds.height.saturating_add(expand.saturating_mul(2)),
        scale: bounds.scale,
    }
}

// Inverse of expand_borderless_edges: takes a geometry that already carries the
// 2px outset and gives back the geometry it was applied to.
fn shrink_borderless_edges(bounds: &WindowState) -> WindowState {
    let shrink = u32::try_from(BORDERLESS_EDGE_EXPAND).unwrap_or(0);
    WindowState {
        x: bounds.x.saturating_add(BORDERLESS_EDGE_EXPAND),
        y: bounds.y.saturating_add(BORDERLESS_EDGE_EXPAND),
        width: bounds.width.saturating_sub(shrink.saturating_mul(2)).max(1),
        height: bounds.height.saturating_sub(shrink.saturating_mul(2)).max(1),
        scale: bounds.scale,
    }
}

fn set_window_bounds(
    window: &WebviewWindow,
    bounds: &WindowState,
    expand_edges: bool,
) -> Result<(), String> {
    if bounds.width == 0 || bounds.height == 0 {
        return Ok(());
    }
    let adjusted;
    let bounds = if expand_edges {
        adjusted = expand_borderless_edges(bounds);
        &adjusted
    } else {
        bounds
    };

    // Apply in PHYSICAL pixels whenever the saved state knows the scale factor
    // it was captured at.
    //
    // A Logical position/size is resolved against the window's *current* scale
    // factor, which on a mixed-DPI desktop is the wrong one: the window is
    // created wherever Windows puts it (here: the 125% primary), so a spot saved
    // on a 100% monitor came back multiplied by 1.25 — both the position and the
    // size. Saving the window at physical (-1000, 600) on the left monitor and
    // relaunching restored it to (-1250, 750) at 125% of its size, i.e. on a
    // different monitor entirely. Desktop coordinates are physical and
    // monitor-independent, so converting once here — with the scale that was
    // actually in effect when the state was captured — puts back the exact
    // pixels regardless of which monitor the window happens to start on.
    //
    // The position -> size -> position sequence stays: moving across a DPI
    // boundary makes Windows send WM_DPICHANGED, which resizes the window behind
    // our back, so the size is re-asserted afterwards and the position fixed up
    // again in case that resize nudged it.
    if let Some(scale) = capture_scale(window, bounds) {
        let (x, y, width, height) = scaled_window_rect(bounds, scale);
        window
            .set_position(Position::Physical(PhysicalPosition { x, y }))
            .map_err(|error| format!("Failed to restore window position: {error}"))?;
        window
            .set_size(Size::Physical(PhysicalSize { width, height }))
            .map_err(|error| format!("Failed to restore window size: {error}"))?;
        return window
            .set_position(Position::Physical(PhysicalPosition { x, y }))
            .map_err(|error| format!("Failed to restore final window position: {error}"));
    }

    window
        .set_position(Position::Logical(LogicalPosition {
            x: f64::from(bounds.x),
            y: f64::from(bounds.y),
        }))
        .map_err(|error| format!("Failed to restore window position: {error}"))?;
    window
        .set_size(Size::Logical(LogicalSize {
            width: f64::from(bounds.width),
            height: f64::from(bounds.height),
        }))
        .map_err(|error| format!("Failed to restore window size: {error}"))?;
    window
        .set_position(Position::Logical(LogicalPosition {
            x: f64::from(bounds.x),
            y: f64::from(bounds.y),
        }))
        .map_err(|error| format!("Failed to restore final window position: {error}"))
}

// How long to wait before checking that a restored geometry actually stuck.
// Only needs to outlast the runtime's next few message pumps.
const WINDOW_BOUNDS_REASSERT_DELAY: Duration = Duration::from_millis(300);

// Re-assert a restored geometry once, after the event loop has started running.
//
// Moving a window across a DPI boundary makes Windows change its scale factor,
// and the runtime applies that change when it next pumps messages — which, for a
// restore done in `setup`, is *after* all of set_window_bounds has run. The size
// is then rescaled behind our back against the scale the runtime still believed
// in: restoring the 484x506 window saved on the 100% monitor, from a process
// whose window was created on the 125% one, left it 387x405 (484 ÷ 1.25). The
// position survives untouched because it is absolute; only the size is rescaled,
// and only when the scale actually changed.
//
// So look again once the loop is live and re-apply only if what landed isn't
// what was asked for — a no-op on a same-DPI restore, which is the common case.
//
// The thread is a finite one-shot that sleeps and posts: it makes no blocking
// window call of its own, so it cannot park holding a runtime handle the way the
// long-lived watcher thread documented in tauri-dev-broker's GUI did.
fn schedule_window_bounds_reassert(
    label: String,
    bounds: WindowState,
    expand_edges: bool,
) {
    std::thread::spawn(move || {
        std::thread::sleep(WINDOW_BOUNDS_REASSERT_DELAY);
        on_main_thread(move |app| {
            let Some(window) = app.get_webview_window(&label) else {
                return;
            };
            let Some(scale) = capture_scale(&window, &bounds) else {
                return;
            };
            let adjusted = if expand_edges {
                expand_borderless_edges(&bounds)
            } else {
                bounds
            };
            let (x, y, width, height) = scaled_window_rect(&adjusted, scale);

            // Already correct (no DPI transition happened, or it settled in our
            // favour) — leave it alone rather than nudging a window the user may
            // have started moving.
            let settled = window
                .inner_size()
                .map(|size| size.width == width && size.height == height)
                .unwrap_or(true);
            if settled {
                return;
            }

            let _ = window.set_size(Size::Physical(PhysicalSize { width, height }));
            let _ = window.set_position(Position::Physical(PhysicalPosition { x, y }));
            let _ = ensure_window_visible(&window);
        });
    });
}

fn ensure_window_visible(window: &WebviewWindow) -> Result<(), String> {
    let monitors = window
        .available_monitors()
        .map_err(|error| format!("Failed to read monitors: {error}"))?;
    if monitors.is_empty() {
        return Ok(());
    }

    let position = window
        .outer_position()
        .map_err(|error| format!("Failed to read window position: {error}"))?;
    let size = window
        .outer_size()
        .or_else(|_| window.inner_size())
        .map_err(|error| format!("Failed to read window size: {error}"))?;
    let window_left = i64::from(position.x);
    let window_top = i64::from(position.y);
    let window_right = window_left + i64::from(size.width);
    let window_bottom = window_top + i64::from(size.height);
    let min_visible_width = i64::from(size.width.min(160));
    let min_visible_height = i64::from(size.height.min(80));

    let mut best_index = 0usize;
    let mut best_score = i64::MIN;

    for (index, monitor) in monitors.iter().enumerate() {
        let monitor_position = monitor.position();
        let monitor_size = monitor.size();
        let monitor_left = i64::from(monitor_position.x);
        let monitor_top = i64::from(monitor_position.y);
        let monitor_right = monitor_left + i64::from(monitor_size.width);
        let monitor_bottom = monitor_top + i64::from(monitor_size.height);

        let overlap_width =
            (window_right.min(monitor_right) - window_left.max(monitor_left)).max(0);
        let overlap_height =
            (window_bottom.min(monitor_bottom) - window_top.max(monitor_top)).max(0);
        if overlap_width >= min_visible_width && overlap_height >= min_visible_height {
            return Ok(());
        }

        let window_center_x = window_left + i64::from(size.width) / 2;
        let window_center_y = window_top + i64::from(size.height) / 2;
        let monitor_center_x = monitor_left + i64::from(monitor_size.width) / 2;
        let monitor_center_y = monitor_top + i64::from(monitor_size.height) / 2;
        let dx = window_center_x - monitor_center_x;
        let dy = window_center_y - monitor_center_y;
        let overlap_area = overlap_width * overlap_height;
        let distance_score = dx.saturating_mul(dx).saturating_add(dy.saturating_mul(dy));
        let score = overlap_area
            .saturating_mul(1_000_000)
            .saturating_sub(distance_score);
        if score > best_score {
            best_score = score;
            best_index = index;
        }
    }

    let monitor = &monitors[best_index];
    let monitor_position = monitor.position();
    let monitor_size = monitor.size();
    let max_x = i64::from(monitor_position.x)
        + i64::from(monitor_size.width).saturating_sub(i64::from(size.width));
    let max_y = i64::from(monitor_position.y)
        + i64::from(monitor_size.height).saturating_sub(i64::from(size.height));

    let x = window_left.clamp(
        i64::from(monitor_position.x),
        max_x.max(i64::from(monitor_position.x)),
    );
    let y = window_top.clamp(
        i64::from(monitor_position.y),
        max_y.max(i64::from(monitor_position.y)),
    );

    window
        .set_position(Position::Physical(PhysicalPosition {
            x: x.clamp(i64::from(i32::MIN), i64::from(i32::MAX)) as i32,
            y: y.clamp(i64::from(i32::MIN), i64::from(i32::MAX)) as i32,
        }))
        .map_err(|error| format!("Failed to move window onto primary monitor: {error}"))
}

fn stagger_window_state(bounds: &WindowState, stagger_index: usize) -> WindowState {
    let max_steps = usize::try_from(i32::MAX / SECONDARY_WINDOW_STAGGER).unwrap_or(usize::MAX);
    let steps = i32::try_from(stagger_index.min(max_steps)).unwrap_or(0);
    let offset = steps.saturating_mul(SECONDARY_WINDOW_STAGGER);

    WindowState {
        x: bounds.x.saturating_add(offset),
        y: bounds.y.saturating_add(offset),
        width: bounds.width,
        height: bounds.height,
        scale: bounds.scale,
    }
}

fn secondary_window_count(app: &AppHandle) -> usize {
    app.webview_windows()
        .keys()
        .filter(|label| label.as_str() != "main")
        .count()
}

// A file:// URL is percent-encoded, so every space and every non-ASCII
// character arrives escaped: "D:\photos\kesä loma.png" reaches us as
// "file:///D:/photos/kes%C3%A4%20loma.png". Undoing that is what makes such a
// path exist on disk — without it the escaped form failed the `exists()` filter
// below and the launch silently opened nothing at all.
//
// Deliberately only applied to the file:// forms: a plain Win32 path is not
// encoded, and a literal '%' is perfectly legal in a Windows filename, so
// decoding those would corrupt them.
fn percent_decode(value: &str) -> String {
    let bytes = value.as_bytes();
    let mut decoded = Vec::with_capacity(bytes.len());
    let mut index = 0;

    while index < bytes.len() {
        let escape = (bytes[index] == b'%' && index + 2 < bytes.len())
            .then(|| std::str::from_utf8(&bytes[index + 1..index + 3]).ok())
            .flatten()
            .and_then(|hex| u8::from_str_radix(hex, 16).ok());

        match escape {
            Some(byte) => {
                decoded.push(byte);
                index += 3;
            }
            None => {
                decoded.push(bytes[index]);
                index += 1;
            }
        }
    }

    // file:// URLs encode UTF-8. Bytes that don't reassemble into UTF-8 mean
    // this was never really an encoded URL, so hand the original back untouched
    // rather than mangling it.
    String::from_utf8(decoded).unwrap_or_else(|_| value.to_string())
}

fn first_image_arg<I>(args: I, cwd: Option<&Path>) -> Option<PathBuf>
where
    I: IntoIterator<Item = String>,
{
    args.into_iter()
        .map(|arg| {
            let arg = arg.trim_matches('"');
            let path = arg
                .strip_prefix("file:///")
                .or_else(|| arg.strip_prefix("file://"))
                .map(|path| percent_decode(path).replace('/', "\\"))
                .map(PathBuf::from)
                .unwrap_or_else(|| PathBuf::from(arg));
            if path.is_relative() {
                cwd.map(|cwd| cwd.join(&path)).unwrap_or(path)
            } else {
                path
            }
        })
        // `exists() && is_image_path()` is the whole test. There used to also be
        // a "skip anything whose file name starts with '-'" guard meant to step
        // over command-line switches, but a switch is already excluded by both
        // of these (`-v` is not a file on disk and has no image extension) — all
        // the guard actually did was refuse to open images that are legitimately
        // named that way, e.g. "-cover.png" or a file starting with an en dash.
        .find(|path| path.exists() && is_image_path(path))
}

// The cwd matters: `image-viewer.exe cat.png` from a shell passes a relative
// path, and first_image_arg only absolutizes when it has a cwd to join against.
// Passing None left the path relative — it still passed the `exists()` filter
// (which resolves against the process cwd), so it reached the frontend as
// "cat.png", whose parent is "" rather than a folder: the listing failed and
// next/prev navigation was dead. The single-instance handler always passed its
// cwd, so the same command behaved differently depending only on whether an
// instance happened to be running already.
fn initial_file_arg() -> Option<PathBuf> {
    let cwd = std::env::current_dir().ok();
    first_image_arg(std::env::args().skip(1), cwd.as_deref())
}

// Two launches of the SAME file this close together are one accidental
// double-click, not two deliberate opens. Every click that opens a file goes
// through the shell and starts its own process, so a double-click on a
// thumbnail in image-categorizer-tauri reaches us as two processes ~40 ms
// apart. Windows' own double-click threshold is 500 ms; the rest is margin for
// the shell's per-process spawn latency.
const EXTERNAL_OPEN_DEDUPE_WINDOW: Duration = Duration::from_millis(750);

// Queue an external open request and schedule the drain that turns it into a
// window. Building inline here is the bug this exists to prevent.
//
// The single-instance callback runs inside the plugin's WM_COPYDATA window
// procedure — on the main thread, while the launching process sits blocked in a
// cross-process SendMessageW — and tauri's `run_on_main_thread` runs its closure
// *inline* when the caller already is the main thread. Building a webview from
// there starts wry's `webview2_com::wait_with_pump` message loop nested inside
// whichever pump is already running (the main window's own creation during
// startup, or the previous request's). The nested
// CreateCoreWebView2Controller never completes: this process hangs for good with
// its launchers still stuck in SendMessageW, and Windows logs AppHangB1 and
// offers to close it. Reproduced every time with two shell launches 40 ms apart,
// both cold and with an instance already running.
fn request_viewer_window(app: &AppHandle, initial_file: Option<String>) {
    let state = app.state::<AppState>();

    if let Some(path) = initial_file.as_deref() {
        let Ok(mut last) = state.last_external_open.lock() else {
            return;
        };
        let repeat = last.as_ref().is_some_and(|(previous, at)| {
            previous == path && at.elapsed() < EXTERNAL_OPEN_DEDUPE_WINDOW
        });
        if repeat {
            return;
        }
        *last = Some((path.to_string(), Instant::now()));
    }

    match state.pending_open_requests.lock() {
        Ok(mut pending) => pending.push_back(initial_file),
        Err(_) => return,
    }

    // Hop off this thread before reaching for the main one: from the window
    // procedure `run_on_main_thread` would run inline (see above), and the
    // sender has to be released promptly so it can exit.
    // Before `setup` this posts nothing, and `setup` drains the queue itself.
    std::thread::spawn(|| on_main_thread(drain_viewer_window_requests));
}

// Turn queued requests into windows on the main thread, strictly one build at a
// time. Re-entrancy is the normal case rather than the exceptional one: while a
// build is in flight its nested message pump dispatches the posted task for the
// next request, and that task has to bounce off the guard instead of nesting a
// second build. The loop below is what actually opens it, once the outer build
// has returned.
fn drain_viewer_window_requests(app: &AppHandle) {
    let state = app.state::<AppState>();

    // Startup is the same hazard from the other end: the plugin's message window
    // exists before tauri creates the configured main window, so a handover can
    // land while that window's own webview is still being built. Requests stay
    // queued until `run`'s setup hook says the coast is clear, and it drains them.
    if !state.ready_for_viewer_windows.load(Ordering::SeqCst) {
        return;
    }

    loop {
        if state.building_viewer_window.swap(true, Ordering::SeqCst) {
            return;
        }

        while let Some(initial_file) = state
            .pending_open_requests
            .lock()
            .ok()
            .and_then(|mut pending| pending.pop_front())
        {
            if initial_file.is_some() {
                let _ = app.emit("image-external-open-requested", ());
            }
            if create_viewer_window(app, initial_file).is_err() {
                if let Some(window) = app.get_webview_window("main") {
                    let _ = window.unminimize();
                    let _ = window.set_focus();
                }
            }
        }

        state.building_viewer_window.store(false, Ordering::SeqCst);

        // A request queued between the last pop and releasing the guard was
        // bounced by a drain that still found the guard set, and nothing else
        // would ever come back for it.
        let drained = state
            .pending_open_requests
            .lock()
            .map(|pending| pending.is_empty())
            .unwrap_or(true);
        if drained {
            return;
        }
    }
}

fn create_viewer_window(app: &AppHandle, initial_file: Option<String>) -> Result<(), String> {
    let state = app.state::<AppState>();
    let window_id = state.window_counter.fetch_add(1, Ordering::Relaxed) + 1;
    let label = format!("viewer-{window_id}");
    let stagger_index = secondary_window_count(app);
    let settings = load_settings_inner(app);

    if let Some(file_path) = initial_file {
        state
            .pending_initial_files
            .lock()
            .map_err(|_| "Failed to lock pending files.".to_string())?
            .insert(label.clone(), file_path);
    }

    let mut config = app
        .config()
        .app
        .windows
        .first()
        .cloned()
        .ok_or_else(|| "No window configuration found.".to_string())?;
    config.label = label;

    let window = WebviewWindowBuilder::from_config(app, &config)
        .map_err(|error| format!("Failed to create viewer window: {error}"))?
        .build()
        .map_err(|error| format!("Failed to build viewer window: {error}"))?;

    let _ = set_square_window_corners(&window, settings.square_app_corners);
    if let Some(bounds) = settings.secondary_window.as_ref() {
        let bounds = stagger_window_state(bounds, stagger_index);
        let _ = set_window_bounds(&window, &bounds, settings.expand_borderless_edges);
        schedule_window_bounds_reassert(
            window.label().to_string(),
            bounds,
            settings.expand_borderless_edges,
        );
    }
    let _ = ensure_window_visible(&window);

    let _ = window.unminimize();
    let _ = window.set_focus();

    Ok(())
}

fn image_to_clipboard(file_path: &Path) -> Result<bool, String> {
    if file_path
        .extension()
        .and_then(|ext| ext.to_str())
        .map(|ext| ext.eq_ignore_ascii_case("svg"))
        .unwrap_or(false)
    {
        return Ok(false);
    }

    put_on_clipboard(decode_upright(file_path)?)?;
    Ok(true)
}

/// The picture the way it is displayed. A phone writes a photo as the sensor saw it, with a note on how
/// to turn it; a viewer turns it, and the copy came out lying on its side.
fn decode_upright(file_path: &Path) -> Result<RgbaImage, String> {
    let mut decoder = ImageReader::open(file_path)
        .map_err(|error| format!("Failed to open image: {error}"))?
        .with_guessed_format()
        .map_err(|error| format!("Failed to detect image format: {error}"))?
        .into_decoder()
        .map_err(|error| format!("Failed to decode image: {error}"))?;
    let orientation = decoder.orientation().unwrap_or(Orientation::NoTransforms);
    let mut image = DynamicImage::from_decoder(decoder)
        .map_err(|error| format!("Failed to decode image: {error}"))?;
    image.apply_orientation(orientation);
    Ok(image.to_rgba8())
}

fn put_on_clipboard(image: RgbaImage) -> Result<(), String> {
    let width = usize::try_from(image.width()).map_err(|_| "Image is too wide.".to_string())?;
    let height = usize::try_from(image.height()).map_err(|_| "Image is too tall.".to_string())?;
    let data = ImageData {
        width,
        height,
        bytes: Cow::Owned(image.into_raw()),
    };

    Clipboard::new()
        .map_err(|error| format!("Failed to access clipboard: {error}"))?
        .set_image(data)
        .map_err(|error| format!("Failed to copy image: {error}"))
}

fn temp_paste_dir(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(app
        .path()
        .app_cache_dir()
        .map_err(|error| format!("Failed to resolve app cache directory: {error}"))?
        .join("clipboard-pastes"))
}

/// How long a pasted picture is kept.
const PASTE_KEPT_FOR: Duration = Duration::from_secs(24 * 60 * 60);

/// Clears out old pasted pictures at startup. Only old ones: every "Open in new window" is another process that
/// starts up too, and clearing everything took away the picture it was asked to open and those still on
/// screen in other windows.
fn clean_temp_paste_dir(app: &AppHandle) {
    if let Ok(dir) = temp_paste_dir(app) {
        remove_files_older_than(&dir, PASTE_KEPT_FOR);
    }
}

fn remove_files_older_than(dir: &Path, age: Duration) {
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    for entry in entries.filter_map(Result::ok) {
        let old = entry
            .metadata()
            .and_then(|meta| meta.modified())
            .is_ok_and(|at| at.elapsed().is_ok_and(|elapsed| elapsed > age));
        if old {
            let _ = fs::remove_file(entry.path());
        }
    }
}

/// Whether `path` is one of this app's own copies of a pasted picture.
fn is_pasted_file(app: &AppHandle, path: &Path) -> bool {
    let dir = temp_paste_dir(app).ok().and_then(|dir| dir.canonicalize().ok());
    match (dir, path.canonicalize()) {
        (Some(dir), Ok(path)) => path.starts_with(dir),
        _ => false,
    }
}

fn temp_paste_path(app: &AppHandle, extension: &str) -> Result<PathBuf, String> {
    let dir = temp_paste_dir(app)?;
    fs::create_dir_all(&dir)
        .map_err(|error| format!("Failed to create clipboard paste directory: {error}"))?;

    let timestamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_err(|error| format!("Failed to build pasted image name: {error}"))?
        .as_millis();
    Ok(dir.join(format!("clipboard-{timestamp}.{extension}")))
}

fn sanitized_image_extension(extension: &str) -> Option<&'static str> {
    let extension = extension
        .trim()
        .trim_start_matches('.')
        .to_ascii_lowercase();
    IMAGE_EXTS
        .iter()
        .copied()
        .find(|candidate| candidate.eq_ignore_ascii_case(&extension))
}

fn temp_paste_result(path: PathBuf) -> PasteResult {
    PasteResult::File {
        file_path: path.to_string_lossy().to_string(),
        temporary: true,
    }
}

fn save_clipboard_bmp(app: &AppHandle, bmp: Vec<u8>) -> Option<PasteResult> {
    let path = temp_paste_path(app, "bmp").ok()?;
    fs::write(&path, bmp).ok()?;
    Some(temp_paste_result(path))
}

fn bitmap_clipboard_image_to_file(app: &AppHandle) -> Result<Option<PasteResult>, String> {
    let image = match Clipboard::new()
        .map_err(|error| format!("Failed to access clipboard: {error}"))?
        .get_image()
    {
        Ok(image) => image,
        Err(_) => return Ok(None),
    };

    let width =
        u32::try_from(image.width).map_err(|_| "Clipboard image is too wide.".to_string())?;
    let height =
        u32::try_from(image.height).map_err(|_| "Clipboard image is too tall.".to_string())?;
    let buffer =
        ImageBuffer::<Rgba<u8>, Vec<u8>>::from_raw(width, height, image.bytes.into_owned())
            .ok_or_else(|| "Clipboard image data is invalid.".to_string())?;

    let path = temp_paste_path(app, "png")?;
    buffer
        .save_with_format(&path, ImageFormat::Png)
        .map_err(|error| format!("Failed to save clipboard image: {error}"))?;

    Ok(Some(temp_paste_result(path)))
}

fn clipboard_file_list_image() -> Option<PasteResult> {
    let files = Clipboard::new().ok()?.get().file_list().ok()?;
    files
        .into_iter()
        .find(|path| path.is_file() && is_image_path(path))
        .map(|path| PasteResult::File {
            file_path: path.to_string_lossy().to_string(),
            temporary: false,
        })
}

fn arboard_file_list_debug() -> Vec<String> {
    Clipboard::new()
        .ok()
        .and_then(|mut clipboard| clipboard.get().file_list().ok())
        .unwrap_or_default()
        .into_iter()
        .map(|path| path.to_string_lossy().to_string())
        .collect()
}

fn arboard_image_debug() -> (Option<String>, Option<String>) {
    let Ok(mut clipboard) = Clipboard::new() else {
        return (None, Some("failed to access clipboard".to_string()));
    };

    match clipboard.get_image() {
        Ok(image) => (
            Some(format!(
                "{}x{} rgbaBytes={}",
                image.width,
                image.height,
                image.bytes.len()
            )),
            None,
        ),
        Err(error) => (None, Some(error.to_string())),
    }
}

#[cfg(windows)]
fn windows_standard_clipboard_format_name(format: u32) -> Option<&'static str> {
    match format {
        1 => Some("CF_TEXT"),
        2 => Some("CF_BITMAP"),
        3 => Some("CF_METAFILEPICT"),
        4 => Some("CF_SYLK"),
        5 => Some("CF_DIF"),
        6 => Some("CF_TIFF"),
        7 => Some("CF_OEMTEXT"),
        8 => Some("CF_DIB"),
        9 => Some("CF_PALETTE"),
        10 => Some("CF_PENDATA"),
        11 => Some("CF_RIFF"),
        12 => Some("CF_WAVE"),
        13 => Some("CF_UNICODETEXT"),
        14 => Some("CF_ENHMETAFILE"),
        15 => Some("CF_HDROP"),
        16 => Some("CF_LOCALE"),
        17 => Some("CF_DIBV5"),
        _ => None,
    }
}

#[cfg(windows)]
fn windows_clipboard_format_name(format: u32) -> String {
    if let Some(name) = windows_standard_clipboard_format_name(format) {
        return format!("{format}: {name}");
    }

    unsafe {
        let mut buffer = vec![0u16; 256];
        let len = GetClipboardFormatNameW(format, buffer.as_mut_ptr(), buffer.len() as i32);
        if len > 0 {
            buffer.truncate(len as usize);
            return format!("{format}: {}", String::from_utf16_lossy(&buffer));
        }
    }

    format!("{format}: Format{format}")
}

#[cfg(windows)]
fn windows_clipboard_formats() -> Vec<String> {
    let Some(_guard) = ClipboardGuard::open() else {
        return vec!["failed to open clipboard".to_string()];
    };

    let mut formats = Vec::new();
    let mut current = 0u32;
    loop {
        current = unsafe { EnumClipboardFormats(current) };
        if current == 0 {
            break;
        }
        formats.push(windows_clipboard_format_name(current));
    }
    formats
}

#[cfg(not(windows))]
fn windows_clipboard_formats() -> Vec<String> {
    Vec::new()
}

#[cfg(windows)]
fn windows_file_drop_debug() -> Vec<String> {
    const CF_HDROP: u32 = 15;
    let Some(_guard) = ClipboardGuard::open() else {
        return Vec::new();
    };

    unsafe {
        if IsClipboardFormatAvailable(CF_HDROP) == 0 {
            return Vec::new();
        }

        let handle = GetClipboardData(CF_HDROP);
        if handle.is_null() {
            return Vec::new();
        }

        let drop = handle as HDROP;
        let count = DragQueryFileW(drop, u32::MAX, std::ptr::null_mut(), 0);
        let mut paths = Vec::new();

        for index in 0..count {
            let len = DragQueryFileW(drop, index, std::ptr::null_mut(), 0);
            if len == 0 {
                continue;
            }

            let mut buffer = vec![0u16; len as usize + 1];
            let copied = DragQueryFileW(drop, index, buffer.as_mut_ptr(), len + 1);
            if copied == 0 {
                continue;
            }

            buffer.truncate(copied as usize);
            paths.push(
                PathBuf::from(OsString::from_wide(&buffer))
                    .to_string_lossy()
                    .to_string(),
            );
        }

        paths
    }
}

#[cfg(not(windows))]
fn windows_file_drop_debug() -> Vec<String> {
    Vec::new()
}

fn clipboard_debug_info() -> ClipboardDebugInfo {
    let (arboard_image, arboard_image_error) = arboard_image_debug();
    ClipboardDebugInfo {
        platform: std::env::consts::OS.to_string(),
        formats: windows_clipboard_formats(),
        arboard_file_list: arboard_file_list_debug(),
        arboard_image,
        arboard_image_error,
        windows_file_drop: windows_file_drop_debug(),
    }
}

fn has_image_signature(bytes: &[u8], extension: &str) -> bool {
    match extension {
        "png" => bytes.starts_with(b"\x89PNG\r\n\x1A\n"),
        "jpg" => bytes.starts_with(&[0xFF, 0xD8, 0xFF]),
        _ => false,
    }
}

fn save_encoded_clipboard_image(
    app: &AppHandle,
    bytes: Vec<u8>,
    extension: &str,
) -> Option<PasteResult> {
    if !has_image_signature(&bytes, extension) {
        return None;
    }

    let path = temp_paste_path(app, extension).ok()?;
    fs::write(&path, bytes).ok()?;
    Some(temp_paste_result(path))
}

fn dib_to_bmp_bytes(dib: &[u8]) -> Option<Vec<u8>> {
    if dib.len() < 40 {
        return None;
    }

    let dib_header_size = u32::from_le_bytes(dib.get(0..4)?.try_into().ok()?) as usize;
    if dib_header_size < 40 || dib_header_size > dib.len() {
        return None;
    }

    let bits_per_pixel = u16::from_le_bytes(dib.get(14..16)?.try_into().ok()?);
    let compression = u32::from_le_bytes(dib.get(16..20)?.try_into().ok()?);
    let colors_used = u32::from_le_bytes(dib.get(32..36)?.try_into().ok()?) as usize;
    let palette_entries = if colors_used > 0 || bits_per_pixel > 8 {
        colors_used
    } else {
        1usize.checked_shl(bits_per_pixel.into()).unwrap_or(0)
    };
    let palette_size = palette_entries.checked_mul(4)?;
    let bitfields_size = if dib_header_size == 40 && (compression == 3 || compression == 6) {
        if dib.len() >= dib_header_size + palette_size + 16 {
            16
        } else {
            12
        }
    } else {
        0
    };
    let pixel_offset = 14usize
        .checked_add(dib_header_size)?
        .checked_add(bitfields_size)?
        .checked_add(palette_size)?;
    let file_size = 14usize.checked_add(dib.len())?;

    let mut bmp = Vec::with_capacity(file_size);
    bmp.extend_from_slice(b"BM");
    bmp.extend_from_slice(&(file_size as u32).to_le_bytes());
    bmp.extend_from_slice(&[0, 0, 0, 0]);
    bmp.extend_from_slice(&(pixel_offset as u32).to_le_bytes());
    bmp.extend_from_slice(dib);
    Some(bmp)
}

fn save_dib_clipboard_image(app: &AppHandle, dib: Vec<u8>) -> Option<PasteResult> {
    let bmp = dib_to_bmp_bytes(&dib)?;
    save_clipboard_bmp(app, bmp)
}

#[cfg(windows)]
fn save_hbitmap_clipboard_image(app: &AppHandle, hbitmap: HBITMAP) -> Option<PasteResult> {
    if hbitmap.is_null() {
        return None;
    }

    unsafe {
        let mut bitmap = BITMAP::default();
        let object_size = std::mem::size_of::<BITMAP>();
        if GetObjectW(
            hbitmap.cast(),
            i32::try_from(object_size).ok()?,
            (&mut bitmap as *mut BITMAP).cast(),
        ) == 0
        {
            return None;
        }

        let width = bitmap.bmWidth;
        let height = bitmap.bmHeight.abs();
        if width <= 0 || height <= 0 {
            return None;
        }

        let stride = usize::try_from(width).ok()?.checked_mul(4)?;
        let image_size = stride.checked_mul(usize::try_from(height).ok()?)?;
        let header_size = std::mem::size_of_val(&BITMAPINFO::default().bmiHeader);
        let pixel_offset = 14usize.checked_add(header_size)?;
        let file_size = pixel_offset.checked_add(image_size)?;

        let mut info = BITMAPINFO::default();
        info.bmiHeader.biSize = u32::try_from(header_size).ok()?;
        info.bmiHeader.biWidth = width;
        info.bmiHeader.biHeight = height;
        info.bmiHeader.biPlanes = 1;
        info.bmiHeader.biBitCount = 32;
        info.bmiHeader.biCompression = BI_RGB;
        info.bmiHeader.biSizeImage = u32::try_from(image_size).ok()?;

        let dc = CreateCompatibleDC(std::ptr::null_mut());
        if dc.is_null() {
            return None;
        }

        let mut pixels = vec![0u8; image_size];
        let lines = GetDIBits(
            dc,
            hbitmap,
            0,
            u32::try_from(height).ok()?,
            pixels.as_mut_ptr().cast(),
            &mut info,
            DIB_RGB_COLORS,
        );
        DeleteDC(dc);

        if lines == 0 {
            return None;
        }

        let mut bmp = Vec::with_capacity(file_size);
        bmp.extend_from_slice(b"BM");
        bmp.extend_from_slice(&(file_size as u32).to_le_bytes());
        bmp.extend_from_slice(&[0, 0, 0, 0]);
        bmp.extend_from_slice(&(pixel_offset as u32).to_le_bytes());
        bmp.extend_from_slice(&info.bmiHeader.biSize.to_le_bytes());
        bmp.extend_from_slice(&info.bmiHeader.biWidth.to_le_bytes());
        bmp.extend_from_slice(&info.bmiHeader.biHeight.to_le_bytes());
        bmp.extend_from_slice(&info.bmiHeader.biPlanes.to_le_bytes());
        bmp.extend_from_slice(&info.bmiHeader.biBitCount.to_le_bytes());
        bmp.extend_from_slice(&info.bmiHeader.biCompression.to_le_bytes());
        bmp.extend_from_slice(&info.bmiHeader.biSizeImage.to_le_bytes());
        bmp.extend_from_slice(&info.bmiHeader.biXPelsPerMeter.to_le_bytes());
        bmp.extend_from_slice(&info.bmiHeader.biYPelsPerMeter.to_le_bytes());
        bmp.extend_from_slice(&info.bmiHeader.biClrUsed.to_le_bytes());
        bmp.extend_from_slice(&info.bmiHeader.biClrImportant.to_le_bytes());
        bmp.extend_from_slice(&pixels);

        save_clipboard_bmp(app, bmp)
    }
}

#[cfg(windows)]
struct ClipboardGuard;

#[cfg(windows)]
impl ClipboardGuard {
    fn open() -> Option<Self> {
        Self::open_attempts(10)
    }

    fn open_attempts(attempts: usize) -> Option<Self> {
        for attempt in 0..attempts {
            unsafe {
                if OpenClipboard(std::ptr::null_mut()) != 0 {
                    return Some(Self);
                }
            }
            if attempt + 1 < attempts {
                std::thread::sleep(Duration::from_millis(20));
            }
        }
        None
    }
}

#[cfg(windows)]
fn powershell_single_quoted(value: &str) -> String {
    format!("'{}'", value.replace('\'', "''"))
}

#[cfg(windows)]
fn powershell_clipboard_image(app: &AppHandle) -> Option<PasteResult> {
    let temp_path = temp_paste_path(app, "png").ok()?;
    let extensions = IMAGE_EXTS
        .iter()
        .map(|ext| powershell_single_quoted(&format!(".{ext}")))
        .collect::<Vec<_>>()
        .join(",");
    let script = format!(
        r#"
$ErrorActionPreference = 'SilentlyContinue'
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
$exts = @({extensions})
$files = [System.Windows.Forms.Clipboard]::GetFileDropList()
foreach ($file in $files) {{
  if ([System.IO.File]::Exists($file) -and $exts -contains [System.IO.Path]::GetExtension($file).ToLowerInvariant()) {{
    [Console]::Out.WriteLine("FILE`t" + $file)
    exit 0
  }}
}}
$image = [System.Windows.Forms.Clipboard]::GetImage()
if ($null -ne $image) {{
  $out = $env:IMAGE_VIEWER_PASTE_OUT
  $image.Save($out, [System.Drawing.Imaging.ImageFormat]::Png)
  $image.Dispose()
  [Console]::Out.WriteLine("TEMP`t" + $out)
  exit 0
}}
exit 2
"#
    );

    let output = Command::new("powershell.exe")
        .args([
            "-NoProfile",
            "-NonInteractive",
            "-Sta",
            "-ExecutionPolicy",
            "Bypass",
            "-Command",
            &script,
        ])
        .env("IMAGE_VIEWER_PASTE_OUT", &temp_path)
        .creation_flags(CREATE_NO_WINDOW) // or a console flashes up whenever there is no image to paste
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .output()
        .ok()?;

    if !output.status.success() {
        let _ = fs::remove_file(temp_path);
        return None;
    }

    let stdout = String::from_utf8_lossy(&output.stdout);
    let line = stdout.lines().next()?.trim();
    if let Some(file_path) = line.strip_prefix("FILE\t") {
        let path = PathBuf::from(file_path);
        if path.is_file() && is_image_path(&path) {
            let _ = fs::remove_file(temp_path);
            return Some(PasteResult::File {
                file_path: path.to_string_lossy().to_string(),
                temporary: false,
            });
        }
    }

    if let Some(file_path) = line.strip_prefix("TEMP\t") {
        let path = PathBuf::from(file_path);
        if path.is_file() && is_image_path(&path) {
            return Some(temp_paste_result(path));
        }
    }

    let _ = fs::remove_file(temp_path);
    None
}

#[cfg(not(windows))]
fn powershell_clipboard_image(_app: &AppHandle) -> Option<PasteResult> {
    None
}

#[cfg(windows)]
impl Drop for ClipboardGuard {
    fn drop(&mut self) {
        unsafe {
            CloseClipboard();
        }
    }
}

#[cfg(windows)]
fn wide_null(value: &str) -> Vec<u16> {
    value.encode_utf16().chain(std::iter::once(0)).collect()
}

#[cfg(windows)]
fn clipboard_format_bytes(format: u32) -> Option<Vec<u8>> {
    unsafe {
        if IsClipboardFormatAvailable(format) == 0 {
            return None;
        }

        let handle = GetClipboardData(format);
        if handle.is_null() {
            return None;
        }

        let size = GlobalSize(handle);
        if size == 0 {
            return None;
        }

        let ptr = GlobalLock(handle);
        if ptr.is_null() {
            return None;
        }

        let bytes = std::slice::from_raw_parts(ptr.cast::<u8>(), size).to_vec();
        GlobalUnlock(handle);
        Some(bytes)
    }
}

#[cfg(windows)]
fn clipboard_file_paths() -> Option<PasteResult> {
    const CF_HDROP: u32 = 15;

    unsafe {
        if IsClipboardFormatAvailable(CF_HDROP) == 0 {
            return None;
        }

        let handle = GetClipboardData(CF_HDROP);
        if handle.is_null() {
            return None;
        }

        let drop = handle as HDROP;
        let count = DragQueryFileW(drop, u32::MAX, std::ptr::null_mut(), 0);

        for index in 0..count {
            let len = DragQueryFileW(drop, index, std::ptr::null_mut(), 0);
            if len == 0 {
                continue;
            }

            let mut buffer = vec![0u16; len as usize + 1];
            let copied = DragQueryFileW(drop, index, buffer.as_mut_ptr(), len + 1);
            if copied == 0 {
                continue;
            }

            buffer.truncate(copied as usize);
            let path = PathBuf::from(OsString::from_wide(&buffer));
            if path.is_file() && is_image_path(&path) {
                return Some(PasteResult::File {
                    file_path: path.to_string_lossy().to_string(),
                    temporary: false,
                });
            }
        }
    }

    None
}

#[cfg(windows)]
fn encoded_clipboard_image(app: &AppHandle) -> Option<PasteResult> {
    let candidates = [
        ("PNG", "png"),
        ("image/png", "png"),
        ("JFIF", "jpg"),
        ("JPEG", "jpg"),
        ("image/jpeg", "jpg"),
        ("image/jpg", "jpg"),
    ];

    for (format_name, extension) in candidates {
        let format = unsafe { RegisterClipboardFormatW(wide_null(format_name).as_ptr()) };
        if format == 0 {
            continue;
        }

        if let Some(bytes) = clipboard_format_bytes(format) {
            if let Some(result) = save_encoded_clipboard_image(app, bytes, extension) {
                return Some(result);
            }
        }
    }

    None
}

#[cfg(windows)]
fn dib_clipboard_image(app: &AppHandle) -> Option<PasteResult> {
    const CF_DIB: u32 = 8;
    const CF_DIBV5: u32 = 17;

    for format in [CF_DIBV5, CF_DIB] {
        if let Some(bytes) = clipboard_format_bytes(format) {
            if let Some(result) = save_dib_clipboard_image(app, bytes) {
                return Some(result);
            }
        }
    }

    None
}

#[cfg(windows)]
fn hbitmap_clipboard_image(app: &AppHandle) -> Option<PasteResult> {
    const CF_BITMAP: u32 = 2;

    unsafe {
        if IsClipboardFormatAvailable(CF_BITMAP) == 0 {
            return None;
        }

        let handle = GetClipboardData(CF_BITMAP);
        if handle.is_null() {
            return None;
        }

        save_hbitmap_clipboard_image(app, handle as HBITMAP)
    }
}

#[cfg(windows)]
fn rich_clipboard_image(app: &AppHandle) -> Option<PasteResult> {
    let _guard = ClipboardGuard::open()?;
    encoded_clipboard_image(app)
        .or_else(|| hbitmap_clipboard_image(app))
        .or_else(|| dib_clipboard_image(app))
        .or_else(clipboard_file_paths)
}

#[cfg(not(windows))]
fn rich_clipboard_image(_app: &AppHandle) -> Option<PasteResult> {
    None
}

fn clipboard_image(app: &AppHandle) -> Result<Option<PasteResult>, String> {
    if let Some(result) = clipboard_file_list_image() {
        return Ok(Some(result));
    }

    #[cfg(windows)]
    if let Some(result) = rich_clipboard_image(app) {
        return Ok(Some(result));
    }

    if let Some(result) = bitmap_clipboard_image_to_file(app)? {
        return Ok(Some(result));
    }

    if let Some(result) = powershell_clipboard_image(app) {
        return Ok(Some(result));
    }

    #[cfg(windows)]
    return Ok(None);

    #[cfg(not(windows))]
    Ok(rich_clipboard_image(app))
}

fn list_image_files_in_dir(dir: &Path) -> Result<Vec<String>, String> {
    let mut files = fs::read_dir(dir)
        .map_err(|error| format!("Failed to read folder: {error}"))?
        .filter_map(Result::ok)
        .map(|entry| entry.path())
        .filter(|path| path.is_file() && is_image_path(path))
        .filter_map(|path| {
            let modified = fs::metadata(&path).and_then(|meta| meta.modified()).ok()?;
            Some((path, modified))
        })
        .collect::<Vec<_>>();

    // Oldest first, matching the aggregated multi-folder/categorized decks in the
    // renderer: the sequence reads left-to-right as a chronological folder does,
    // so Right walks towards newer images and the newest is the far right end.
    files.sort_by(|a, b| a.1.cmp(&b.1));
    Ok(files
        .into_iter()
        .map(|(path, _)| path.to_string_lossy().to_string())
        .collect::<Vec<_>>())
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct MultiFolderImageView {
    path: String,
    modified_ms: u64,
}

fn list_multi_folder_files_blocking(folders: Vec<String>) -> Result<Vec<MultiFolderImageView>, String> {
    let mut images = Vec::new();
    for folder in &folders {
        let dir = Path::new(folder);
        if !dir.is_dir() {
            continue;
        }
        let Ok(entries) = fs::read_dir(dir) else { continue };
        for entry in entries.filter_map(Result::ok) {
            let path = entry.path();
            if !path.is_file() || !is_image_path(&path) {
                continue;
            }
            let Ok(metadata) = fs::metadata(&path) else { continue };
            let modified_ms = metadata
                .modified()
                .ok()
                .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
                .map(|duration| duration.as_millis() as u64)
                .unwrap_or_default();
            images.push(MultiFolderImageView {
                path: path.to_string_lossy().to_string(),
                modified_ms,
            });
        }
    }
    Ok(images)
}

fn multi_folder_signature(folders: &[String]) -> Vec<Option<SystemTime>> {
    folders
        .iter()
        .map(|folder| {
            fs::metadata(Path::new(folder))
                .and_then(|meta| meta.modified())
                .ok()
        })
        .collect()
}

#[tauri::command]
async fn list_multi_folder_files(
    state: tauri::State<'_, AppState>,
    folders: Vec<String>,
) -> Result<Vec<MultiFolderImageView>, String> {
    let signature = multi_folder_signature(&folders);

    if let Ok(cache) = state.multi_folder_cache.lock() {
        if let Some(entry) = cache.get(&folders) {
            if entry.signature == signature && entry.created_at.elapsed() < MULTI_FOLDER_CACHE_TTL {
                return Ok(entry.images.clone());
            }
        }
    }

    let scan_folders = folders.clone();
    let images =
        tauri::async_runtime::spawn_blocking(move || list_multi_folder_files_blocking(scan_folders))
            .await
            .map_err(|error| format!("Multi-folder scan failed: {error}"))??;

    if let Ok(mut cache) = state.multi_folder_cache.lock() {
        cache.retain(|key, entry| {
            key == &folders || entry.created_at.elapsed() < MULTI_FOLDER_CACHE_TTL
        });
        cache.insert(
            folders,
            MultiFolderCacheEntry {
                created_at: Instant::now(),
                signature,
                images: images.clone(),
            },
        );
    }

    Ok(images)
}

#[tauri::command]
async fn get_folder_files(
    state: tauri::State<'_, AppState>,
    file_path: String,
) -> Result<Vec<String>, String> {
    let path = PathBuf::from(&file_path);
    let dir = path.parent().map(Path::to_path_buf);
    let Some(dir) = dir else {
        return Ok(vec![file_path]);
    };

    let modified = fs::metadata(&dir).and_then(|meta| meta.modified()).ok();
    if let Ok(cache) = state.folder_cache.lock() {
        if let Some(entry) = cache.get(&dir) {
            if entry.modified == modified && entry.created_at.elapsed() < FOLDER_CACHE_TTL {
                return Ok(entry.files.clone());
            }
        }
    }

    let scan_dir = dir.clone();
    let files = tauri::async_runtime::spawn_blocking(move || list_image_files_in_dir(&scan_dir))
        .await
        .map_err(|error| format!("Folder scan failed: {error}"))??;
    let files = if files.is_empty() {
        vec![file_path]
    } else {
        files
    };

    if let Ok(mut cache) = state.folder_cache.lock() {
        // Drop stale entries so the map can't grow unbounded across many folders.
        cache.retain(|key, entry| key == &dir || entry.created_at.elapsed() < FOLDER_CACHE_TTL);
        cache.insert(
            dir,
            FolderCacheEntry {
                created_at: Instant::now(),
                modified,
                files: files.clone(),
            },
        );
    }

    Ok(files)
}

// Returned as base64 rather than Vec<u8> — Tauri's IPC serializes a Vec<u8> as
// a JSON array of numbers, which is far slower to encode/decode and several
// times larger on the wire than a base64 string for multi-MB image files.
//
// Restricted to image files, and capped: this is a read primitive the webview
// can aim anywhere, and its only caller is the TIFF decoder in api.js. Nothing
// legitimate asks it for a private key or a settings file, so nothing may.
#[tauri::command]
async fn read_file_bytes(file_path: String) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let path = PathBuf::from(&file_path);
        if !is_image_path(&path) {
            return Err("Not an image file.".to_string());
        }
        let metadata =
            fs::metadata(&path).map_err(|error| format!("Failed to read file: {error}"))?;
        if !metadata.is_file() {
            return Err("Not a file.".to_string());
        }
        if metadata.len() > MAX_IMAGE_READ_BYTES {
            return Err("Image is too large to read.".to_string());
        }
        fs::read(&path)
            .map(|bytes| BASE64.encode(bytes))
            .map_err(|error| format!("Failed to read file: {error}"))
    })
    .await
    .map_err(|error| format!("Failed to read file: {error}"))?
}

// The one door through which the webview widens the asset-protocol scope.
//
// `assetProtocol.scope` ships empty, so an asset: URL is refused until the file
// behind it has been allowed here -- and what may be allowed is what may be
// read. Holding that to image files that already exist means a webview running
// hostile code (the realistic route being a decoder bug in a viewed image)
// gains "any picture on this disk" rather than "any file on this disk": no
// keys, no tokens, no browser databases.
//
// api.js calls this from getFileUrl, the single place a displayed URL is
// produced, so coverage does not depend on remembering it at each call site.
// The scope is a set, so re-allowing a file already in it is free; it grows
// only with the number of distinct images viewed in one run.
//
// Returns when the file was last changed, for the URL it is shown under; none if refused.
#[tauri::command]
fn allow_image_asset(app: AppHandle, path: String) -> Option<u64> {
    let path = PathBuf::from(path);
    let metadata = fs::metadata(&path).ok()?;
    if !is_image_path(&path) || !metadata.is_file() {
        return None;
    }
    app.asset_protocol_scope().allow_file(&path).ok()?;
    let modified = metadata.modified().ok().and_then(|at| at.duration_since(UNIX_EPOCH).ok());
    Some(modified.map_or(0, |at| at.as_millis() as u64))
}

// async + spawn_blocking like the other I/O commands in this file — a plain
// `fn` command is dispatched inline on the same thread WebView2 delivers IPC
// on, and image_to_clipboard decodes the whole source image, which would
// otherwise freeze the window (no repaint/input) for the duration. Returns
// the real error (instead of collapsing it to `false`) so a panic or a
// transient clipboard-access failure isn't indistinguishable from an
// ordinary unsupported-format result. Takes clipboard_lock — see the
// AppState field comment — so it can't race paste_from_clipboard now that
// both run off the UI thread.
#[tauri::command]
async fn copy_to_clipboard(
    state: tauri::State<'_, AppState>,
    file_path: String,
) -> Result<bool, String> {
    run_locked(&state.clipboard_lock, move || {
        image_to_clipboard(Path::new(&file_path))
    })
    .await
}

/// For what `copy_to_clipboard` cannot decode: the page sends the picture as it displays it, as a PNG.
#[tauri::command]
async fn copy_png_to_clipboard(
    state: tauri::State<'_, AppState>,
    bytes: String,
) -> Result<bool, String> {
    run_locked(&state.clipboard_lock, move || {
        let png = BASE64
            .decode(bytes)
            .map_err(|error| format!("Failed to read the image: {error}"))?;
        let image = image::load_from_memory_with_format(&png, ImageFormat::Png)
            .map_err(|error| format!("Failed to decode image: {error}"))?;
        put_on_clipboard(image.to_rgba8())?;
        Ok(true)
    })
    .await
}

#[tauri::command]
fn get_clipboard_debug_info() -> ClipboardDebugInfo {
    clipboard_debug_info()
}

// Same reasoning as copy_to_clipboard: clipboard_image's fallback path shells
// out to powershell.exe and blocks on the child process exiting (often
// 100ms-1s+), which must not happen on the UI thread. Takes the same
// clipboard_lock as copy_to_clipboard.
#[tauri::command]
async fn paste_from_clipboard(
    app: AppHandle,
    state: tauri::State<'_, AppState>,
) -> Result<Option<PasteResult>, String> {
    run_locked(&state.clipboard_lock, move || clipboard_image(&app)).await
}

/// The first picture among files copied in Explorer, by its path. Null for a copied picture itself.
#[tauri::command]
async fn clipboard_image_file(
    state: tauri::State<'_, AppState>,
) -> Result<Option<PasteResult>, String> {
    run_locked(&state.clipboard_lock, || Ok(clipboard_file_list_image())).await
}

// `bytes` is base64 (see read_file_bytes) rather than Vec<u8> for the same
// IPC-size/speed reason — this runs on every clipboard paste, including
// full-screen screenshots. async + spawn_blocking for the same reason as
// copy_to_clipboard/paste_from_clipboard: the base64 decode plus disk write
// must not run on the UI thread for a large screenshot.
#[tauri::command]
async fn save_pasted_image_bytes(
    app: AppHandle,
    bytes: String,
    extension: String,
) -> Result<PasteResult, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let extension = sanitized_image_extension(&extension)
            .ok_or_else(|| "Unsupported pasted image format.".to_string())?;
        let decoded = BASE64
            .decode(bytes)
            .map_err(|error| format!("Failed to decode pasted image: {error}"))?;
        let path = temp_paste_path(&app, extension)?;
        fs::write(&path, decoded)
            .map_err(|error| format!("Failed to save pasted image: {error}"))?;
        Ok(temp_paste_result(path))
    })
    .await
    .map_err(|error| format!("Failed to save pasted image: {error}"))?
}

#[tauri::command]
fn cleanup_pasted_file(app: AppHandle, file_path: String) -> bool {
    let path = PathBuf::from(file_path);
    is_pasted_file(&app, &path) && fs::remove_file(path).is_ok()
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct InitialFile {
    file_path: String,
    // A pasted picture, which belongs to no folder.
    temporary: bool,
}

#[tauri::command]
fn get_initial_file(
    app: AppHandle,
    state: tauri::State<'_, AppState>,
    window: WebviewWindow,
) -> Option<InitialFile> {
    let handed_over = state
        .pending_initial_files
        .lock()
        .ok()
        .and_then(|mut pending| pending.remove(window.label()));
    let file_path = handed_over.or_else(|| {
        (window.label() == "main")
            .then(initial_file_arg)
            .flatten()
            .map(|path| path.to_string_lossy().to_string())
    })?;
    let temporary = is_pasted_file(&app, Path::new(&file_path));
    Some(InitialFile { file_path, temporary })
}

// Open `path` in a brand-new, fully independent app instance — the same thing
// that happens when the OS launches this viewer via "Open with" / double-click,
// but flagged (STANDALONE_INSTANCE_ENV) so the new process runs standalone
// instead of being folded into this one by single-instance. Because it is a
// separate process with its own main window, the caller is completely
// unaffected — e.g. a running slideshow keeps going.
#[tauri::command]
fn open_in_new_window(app: AppHandle, path: String) -> Result<(), String> {
    let mut path = PathBuf::from(path);
    // A pasted picture is deleted as soon as this window moves on, so the new one gets its own.
    if is_pasted_file(&app, &path) {
        let extension = path.extension().unwrap_or_default().to_string_lossy();
        let copy = temp_paste_path(&app, &extension)?;
        fs::copy(&path, &copy).map_err(|error| format!("Failed to copy the picture: {error}"))?;
        path = copy;
    }
    let exe = std::env::current_exe()
        .map_err(|error| format!("Failed to resolve executable path: {error}"))?;
    std::process::Command::new(exe)
        .arg(&path)
        .env(STANDALONE_INSTANCE_ENV, "1")
        .spawn()
        .map_err(|error| format!("Failed to launch new window: {error}"))?;
    Ok(())
}

#[cfg(windows)]
fn set_square_window_corners(window: &WebviewWindow, square: bool) -> Result<(), String> {
    let hwnd = window
        .hwnd()
        .map_err(|error| format!("Failed to read window handle: {error}"))?;
    let preference = if square {
        DWMWCP_DONOTROUND
    } else {
        DWMWCP_DEFAULT
    };
    let result = unsafe {
        DwmSetWindowAttribute(
            hwnd.0 as _,
            DWMWA_WINDOW_CORNER_PREFERENCE,
            (&preference as *const u32).cast(),
            std::mem::size_of_val(&preference) as u32,
        )
    };
    if result == 0 {
        Ok(())
    } else {
        Err(format!("Failed to set window corner preference: {result}"))
    }
}

#[cfg(not(windows))]
fn set_square_window_corners(_window: &WebviewWindow, _square: bool) -> Result<(), String> {
    Ok(())
}

#[tauri::command]
fn set_window_square_corners(window: WebviewWindow, square: bool) -> Result<(), String> {
    set_square_window_corners(&window, square)
}

// "Clicking the top-right corner closes the app while the bars are hidden" is Windows' own close
// button. An undecorated tao window still carries WS_CAPTION | WS_SYSMENU, and when the window is
// flush with the top of a monitor, Windows turns a press on the frame row above where its caption
// buttons WOULD be into a press on that button (Fitts's-law help for a cursor slammed into the
// screen edge). Recorded 2026-10-10 in
// super-image-viewer, where this comes from (tools/click-recorder.ps1 there): the click at the screen corner
// hit-tests as HTTOPRIGHT, yet the title bar's close button (OBJID_TITLEBAR child 5) goes pressed,
// capture starts, and on release the app exits with code 0. With the bars shown that pixel sits
// above the app's own ✕, so it is left alone; while they are hidden, this subclass makes the
// caption-button zone of the frame answer as client area, which never reaches that logic.
#[cfg(windows)]
const HIDDEN_CHROME_SUBCLASS_ID: usize = 0x4956_5443;

/// Whether a screen point lies in the frame zone where Windows would place the minimize,
/// maximize and close buttons: the window's top-right corner, three buttons wide.
#[cfg(windows)]
unsafe fn in_caption_button_zone(hwnd: HWND, x: i32, y: i32) -> bool {
    let mut point = POINT { x, y };
    let mut client = RECT {
        left: 0,
        top: 0,
        right: 0,
        bottom: 0,
    };
    if ScreenToClient(hwnd, &mut point) == 0 || GetClientRect(hwnd, &mut client) == 0 {
        return false;
    }
    let dpi = GetDpiForWindow(hwnd);
    let button_w = GetSystemMetricsForDpi(SM_CXSIZE, dpi).max(46 * dpi as i32 / 96);
    let padding = GetSystemMetricsForDpi(SM_CXPADDEDBORDER, dpi);
    let zone_w = 3 * button_w + padding;
    let zone_h = GetSystemMetricsForDpi(SM_CYCAPTION, dpi)
        + GetSystemMetricsForDpi(SM_CYFRAME, dpi)
        + padding;
    point.x >= client.right - zone_w && point.y < client.top + zone_h
}

#[cfg(windows)]
fn is_caption_area_hit(code: u32) -> bool {
    matches!(
        code,
        HTTOP | HTTOPRIGHT | HTRIGHT | HTCLOSE | HTMAXBUTTON | HTMINBUTTON
    )
}

#[cfg(windows)]
unsafe extern "system" fn hidden_chrome_subclass_proc(
    hwnd: HWND,
    msg: u32,
    wparam: WPARAM,
    lparam: LPARAM,
    id: usize,
    _data: usize,
) -> LRESULT {
    match msg {
        WM_NCHITTEST => {
            let hit = DefSubclassProc(hwnd, msg, wparam, lparam);
            let x = (lparam & 0xFFFF) as i16 as i32;
            let y = ((lparam >> 16) & 0xFFFF) as i16 as i32;
            if is_caption_area_hit(hit as u32) && in_caption_button_zone(hwnd, x, y) {
                return HTCLIENT as LRESULT;
            }
            hit
        }
        // Tauri's resize strip along the top edge forwards its clicks here as a posted
        // WM_NCLBUTTONDOWN (with a pointer where the coordinates belong), so the same remap is
        // reachable from inside the client area. Judge it by where the cursor really was.
        WM_NCLBUTTONDOWN if is_caption_area_hit(wparam as u32) => {
            let pos = GetMessagePos();
            let x = (pos & 0xFFFF) as i16 as i32;
            let y = ((pos >> 16) & 0xFFFF) as i16 as i32;
            if in_caption_button_zone(hwnd, x, y) {
                return 0;
            }
            DefSubclassProc(hwnd, msg, wparam, lparam)
        }
        WM_NCDESTROY => {
            RemoveWindowSubclass(hwnd, Some(hidden_chrome_subclass_proc), id);
            DefSubclassProc(hwnd, msg, wparam, lparam)
        }
        _ => DefSubclassProc(hwnd, msg, wparam, lparam),
    }
}

/// Installs the caption-button guard while the window's bars are hidden, removes it when shown.
#[cfg(windows)]
fn set_hidden_chrome_guard(window: &WebviewWindow, hidden: bool) -> Result<(), String> {
    let hwnd = window
        .hwnd()
        .map_err(|error| format!("Failed to read window handle: {error}"))?
        .0 as isize;
    // Subclassing only works from the thread that owns the window.
    window
        .run_on_main_thread(move || unsafe {
            let hwnd = hwnd as HWND;
            if hidden {
                SetWindowSubclass(
                    hwnd,
                    Some(hidden_chrome_subclass_proc),
                    HIDDEN_CHROME_SUBCLASS_ID,
                    0,
                );
            } else {
                RemoveWindowSubclass(
                    hwnd,
                    Some(hidden_chrome_subclass_proc),
                    HIDDEN_CHROME_SUBCLASS_ID,
                );
            }
        })
        .map_err(|error| error.to_string())
}

#[cfg(not(windows))]
fn set_hidden_chrome_guard(_window: &WebviewWindow, _hidden: bool) -> Result<(), String> {
    Ok(())
}

#[tauri::command]
fn set_window_chrome_hidden(window: WebviewWindow, hidden: bool) -> Result<(), String> {
    set_hidden_chrome_guard(&window, hidden)
}

#[tauri::command]
fn adjust_window_borderless_edges(window: WebviewWindow, expand: bool) -> Result<(), String> {
    let bounds = current_logical_window_state(&window)?;
    let adjusted = if expand {
        expand_borderless_edges(&bounds)
    } else {
        shrink_borderless_edges(&bounds)
    };

    set_window_bounds(&window, &adjusted, false)?;
    ensure_window_visible(&window)
}

#[tauri::command]
fn get_window_label(window: WebviewWindow) -> String {
    window.label().to_string()
}

// The getters below only read the settings file, so — unlike the mutators —
// they don't need settings_lock: write_json_atomic's rename means a reader
// only ever sees a fully-written file, never a torn one. They still run via
// spawn_blocking so the fs::read_to_string doesn't block the UI thread.

#[tauri::command]
async fn load_settings(app: AppHandle) -> LoadedPrefs {
    tauri::async_runtime::spawn_blocking(move || LoadedPrefs::from(load_settings_inner(&app)))
        .await
        .unwrap_or_else(|_| LoadedPrefs::from(Settings::default()))
}

// The mutators below all take settings_lock (via run_locked) — see the
// AppState field comment for why that's needed now that these are async.

#[tauri::command]
async fn save_settings(
    app: AppHandle,
    state: tauri::State<'_, AppState>,
    settings: ChangedPrefs,
) -> Result<(), String> {
    run_locked(&state.settings_lock, move || {
        let mut full = load_settings_to_change(&app)?;
        settings.apply(&mut full);
        save_settings_inner(&app, &full)?;
        // Outside processes read the setting off the window, so flip the marker
        // now rather than at the next launch. Placement and auto-slideshow are
        // startup decisions and follow at the next launch.
        set_special_first_window_marker(full.special_first_window);
        Ok(())
    })
    .await
}

#[tauri::command]
async fn set_last_file(
    app: AppHandle,
    state: tauri::State<'_, AppState>,
    file_path: String,
) -> Result<(), String> {
    run_locked(&state.settings_lock, move || {
        let mut settings = load_settings_to_change(&app)?;
        settings.last_file = Some(file_path);
        save_settings_inner(&app, &settings)
    })
    .await
}

#[tauri::command]
async fn get_categorized_state(app: AppHandle) -> CategorizedStatePrefs {
    tauri::async_runtime::spawn_blocking(move || {
        let settings = load_settings_inner(&app);
        CategorizedStatePrefs {
            root: settings.categorized_root,
            category_filter: settings.categorized_category_filter,
        }
    })
    .await
    .unwrap_or_default()
}

#[tauri::command]
async fn set_categorized_state(
    app: AppHandle,
    state: tauri::State<'_, AppState>,
    root: Option<String>,
    category_filter: Option<Vec<String>>,
) -> Result<(), String> {
    run_locked(&state.settings_lock, move || {
        let mut settings = load_settings_to_change(&app)?;
        settings.categorized_root = root;
        settings.categorized_category_filter = category_filter;
        save_settings_inner(&app, &settings)
    })
    .await
}

#[derive(Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ViewSettings {
    startup_view: Option<serde_json::Value>,
    #[serde(default)]
    types_ticked: bool,
    #[serde(default)]
    types_known: Vec<String>,
}

#[tauri::command]
async fn get_view_settings(app: AppHandle) -> ViewSettings {
    tauri::async_runtime::spawn_blocking(move || {
        let settings = load_settings_inner(&app);
        ViewSettings {
            startup_view: settings.startup_view,
            types_ticked: settings.types_ticked,
            types_known: settings.types_known,
        }
    })
    .await
    .unwrap_or_default()
}

#[tauri::command]
async fn set_view_settings(app: AppHandle, state: tauri::State<'_, AppState>, view: ViewSettings) -> Result<(), String> {
    run_locked(&state.settings_lock, move || {
        let mut settings = load_settings_to_change(&app)?;
        settings.startup_view = view.startup_view;
        settings.types_ticked = view.types_ticked;
        settings.types_known = view.types_known;
        save_settings_inner(&app, &settings)
    })
    .await
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct KnownLabel {
    path: String,
    #[serde(flatten)]
    label: media_labels::Label,
}

// The labels of the images lying directly in `folders`, as far as the last scan of `root` met them. Asked for
// after a picture is on screen, so that opening one never waits for a library to be read.
#[tauri::command]
async fn get_known_labels(app: AppHandle, root: String, folders: Vec<String>) -> Result<Vec<KnownLabel>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let folders: std::collections::HashSet<String> = folders.iter().map(|folder| folder.trim_end_matches(['\\', '/']).to_lowercase()).collect();
        let files: Vec<(String, String)> = load_categorized_hash_cache(&app)
            .roots
            .remove(&root)
            .unwrap_or_default()
            .into_iter()
            .filter(|(path, _)| Path::new(path).parent().is_some_and(|dir| folders.contains(&dir.to_string_lossy().to_lowercase())))
            .map(|(path, entry)| (path, entry.hash))
            .collect();
        if files.is_empty() {
            return Ok(Vec::new());
        }
        let labels = media_labels::load(Path::new(&root))?;
        let sidecar = read_library(Path::new(&root), &labels)?;
        Ok(files
            .into_iter()
            .map(|(path, hash)| {
                let filed = sidecar.images.get(&hash).and_then(|record| record.category.as_deref());
                KnownLabel { label: labels.of(Some(&hash), filed).1, path }
            })
            .collect())
    })
    .await
    .map_err(|error| format!("Reading the labels failed: {error}"))?
}

// Sets the NSFW level or the type of one image, by the user's hand.
#[tauri::command]
async fn set_image_label(root: String, path: String, field: String, value: String) -> Result<media_labels::Before, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let inside = match (fs::canonicalize(&root), fs::canonicalize(&path)) {
            (Ok(root), Ok(path)) => path.starts_with(root),
            _ => false,
        };
        if !inside {
            return Err(format!("{path} is not in the library {root}."));
        }
        let size = fs::metadata(&path).map_err(|error| format!("Failed to read {path}: {error}"))?.len();
        let hash = categorizer_hash_file(Path::new(&path), size)?;
        media_labels::set(Path::new(&root), "image-viewer-tauri", &hash, &field, &value, None)
    })
    .await
    .map_err(|error| format!("Failed to set the label: {error}"))?
}

#[tauri::command]
async fn get_multi_folders(app: AppHandle) -> Vec<String> {
    tauri::async_runtime::spawn_blocking(move || load_settings_inner(&app).multi_folders)
        .await
        .unwrap_or_default()
}

/// A window tells what it added or removed, never its whole list: another window may have added
/// folders since this one read it.
fn change_folder_list(folders: &mut Vec<String>, add: Vec<String>, remove: &[String]) {
    let same = |one: &str, other: &str| one.to_lowercase() == other.to_lowercase();
    folders.retain(|folder| !remove.iter().any(|gone| same(folder, gone)));
    for folder in add {
        if !folders.iter().any(|known| same(known, &folder)) {
            folders.push(folder);
        }
    }
}

#[tauri::command]
async fn change_multi_folders(
    app: AppHandle,
    state: tauri::State<'_, AppState>,
    add: Vec<String>,
    remove: Vec<String>,
) -> Result<(), String> {
    run_locked(&state.settings_lock, move || {
        let mut settings = load_settings_to_change(&app)?;
        change_folder_list(&mut settings.multi_folders, add, &remove);
        save_settings_inner(&app, &settings)
    })
    .await
}

// The only writer of first_window/secondary_window, deliberately driven by an
// explicit user action and nothing else. Beyond this app, window-control's
// "Send all apps home" reads these keys to put the window back after a display
// topology change (3-monitor desk <-> single sim-racing display) sweeps it onto
// a monitor that no longer exists. Such a change blurs and moves every window on
// the desktop at once, so any automatic trigger here — blur, Moved, Resized, a
// close handler — would record the swept-away position as home and destroy the
// very record the recovery reads. Never add one.
#[tauri::command]
async fn save_window_position_preset(
    app: AppHandle,
    window: WebviewWindow,
    state: tauri::State<'_, AppState>,
    preset: String,
) -> Result<WindowBounds, String> {
    let logical_state = current_logical_window_state(&window)?;

    run_locked(&state.settings_lock, move || {
        let mut settings = load_settings_to_change(&app)?;
        // Store the geometry WITHOUT the borderless-edge outset when that
        // setting is on. The window being measured already carries the 2px
        // nudge (startup applied it), and restoring applies it again — so
        // saving the measured value made every save/relaunch/save cycle creep
        // the window 2px further out and 4px wider, compounding without limit.
        // Measured before this: (-490,1084) 484x506 -> (-492,1082) 488x510 ->
        // (-494,1080) 492x514. Un-expanding here makes the round trip exact.
        let stored = if settings.expand_borderless_edges {
            shrink_borderless_edges(&logical_state)
        } else {
            logical_state
        };
        match preset.as_str() {
            "first" => settings.first_window = Some(stored),
            "secondary" => settings.secondary_window = Some(stored),
            _ => return Err(format!("Unknown window position preset: {preset}")),
        }
        settings.window = None;
        save_settings_inner(&app, &settings)?;
        // Report what actually landed in the file rather than the measured
        // geometry: with expand_borderless_edges on the two differ by the 2px
        // outset above, and the confirmation the user reads has to match the
        // record everything else restores from.
        Ok(window_bounds_from_state(stored))
    })
    .await
}

#[tauri::command]
async fn reset_window_position_preset(
    app: AppHandle,
    state: tauri::State<'_, AppState>,
    preset: String,
) -> Result<(), String> {
    run_locked(&state.settings_lock, move || {
        let mut settings = load_settings_to_change(&app)?;
        match preset.as_str() {
            "first" => settings.first_window = None,
            "secondary" => settings.secondary_window = None,
            _ => return Err(format!("Unknown window position preset: {preset}")),
        }
        settings.window = None;
        save_settings_inner(&app, &settings)
    })
    .await
}

#[tauri::command]
async fn get_editor_path(app: AppHandle) -> Option<String> {
    tauri::async_runtime::spawn_blocking(move || load_settings_inner(&app).editor_path)
        .await
        .unwrap_or_default()
}

// The picker runs HERE, and the path never crosses the IPC boundary inward.
//
// It used to take the path as an argument, with the file dialog in api.js. But
// a Tauri command is callable from any script in the webview, not only from the
// wrapper placed in front of it -- so that signature let the webview name the
// program open_in_editor spawns. An extension allowlist would not have helped:
// the dangerous choices (mshta.exe, rundll32.exe) are ordinary .exe files that
// do something attacker-chosen with a single argument. What matters is not
// which file is named but who names it, so the picker moved to this side. The
// user still chooses whatever they like; nothing else chooses for them.
#[tauri::command]
async fn set_editor_path(
    app: AppHandle,
    state: tauri::State<'_, AppState>,
) -> Result<Option<String>, String> {
    // blocking_pick_file must not run on the main thread, and the picker stays
    // open for as long as the user takes -- hence spawn_blocking, and hence
    // taking settings_lock only afterwards. Holding it across the dialog would
    // stall every other settings write (the debounced set_last_file included)
    // for as long as the window is up.
    let dialog_app = app.clone();
    let picked = tauri::async_runtime::spawn_blocking(move || {
        dialog_app
            .dialog()
            .file()
            .set_title("Choose image editor")
            .add_filter("Executables & Scripts", EDITOR_PICKER_EXTS)
            .blocking_pick_file()
    })
    .await
    .map_err(|error| format!("Failed to open editor picker: {error}"))?;

    let Some(editor_path) = picked
        .and_then(|file| file.into_path().ok())
        .map(|path| path.to_string_lossy().to_string())
    else {
        return Ok(None);
    };

    run_locked(&state.settings_lock, move || {
        let mut settings = load_settings_to_change(&app)?;
        settings.editor_path = Some(editor_path.clone());
        save_settings_inner(&app, &settings)?;
        Ok(Some(editor_path))
    })
    .await
}

#[tauri::command]
fn open_in_editor(app: AppHandle, file_path: String) -> bool {
    // This string becomes argv[1] of another process, so it is held to an image
    // file that exists rather than passed through. Several stock Windows
    // binaries fetch and run remote content given exactly one argument, which
    // is the other half of the escalation set_editor_path closes.
    let file_path = PathBuf::from(file_path);
    if !is_image_path(&file_path) || !file_path.is_file() {
        return false;
    }

    let Some(editor_path) = load_settings_inner(&app).editor_path else {
        return false;
    };

    // Re-checked at spawn time and not only when it was picked: settings.json
    // is an ordinary file, and the value may have been written by something
    // other than the picker since.
    let editor_path = PathBuf::from(editor_path);
    if !editor_path.is_file() {
        return false;
    }

    Command::new(editor_path)
        .arg(file_path)
        .spawn()
        .map(|_| true)
        .unwrap_or(false)
}

#[cfg(windows)]
struct MinimizeWindowsState {
    current_exe: PathBuf,
    minimized_count: usize,
}

#[cfg(windows)]
fn paths_match(left: &Path, right: &Path) -> bool {
    left.to_string_lossy()
        .eq_ignore_ascii_case(&right.to_string_lossy())
}

#[cfg(windows)]
fn process_exe_path(process_id: u32) -> Option<PathBuf> {
    unsafe {
        let process = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, process_id);
        if process.is_null() {
            return None;
        }

        let mut buffer = vec![0u16; 32768];
        let mut size = u32::try_from(buffer.len()).ok()?;
        let ok = QueryFullProcessImageNameW(process, 0, buffer.as_mut_ptr(), &mut size);
        let _ = CloseHandle(process);

        if ok == 0 || size == 0 {
            return None;
        }

        buffer.truncate(size as usize);
        Some(PathBuf::from(OsString::from_wide(&buffer)))
    }
}

#[cfg(windows)]
unsafe extern "system" fn enum_matching_window(hwnd: HWND, lparam: LPARAM) -> i32 {
    let state = &mut *(lparam as *mut MinimizeWindowsState);

    if IsWindowVisible(hwnd) == 0 {
        return 1;
    }

    let mut process_id = 0;
    GetWindowThreadProcessId(hwnd, &mut process_id);

    if process_id != 0 {
        if let Some(exe_path) = process_exe_path(process_id) {
            if paths_match(&exe_path, &state.current_exe) {
                ShowWindowAsync(hwnd, SW_MINIMIZE);
                state.minimized_count += 1;
            }
        }
    }

    1
}

#[cfg(windows)]
fn minimize_same_executable_windows() -> usize {
    let Ok(current_exe) = std::env::current_exe() else {
        return 0;
    };
    let mut state = MinimizeWindowsState {
        current_exe,
        minimized_count: 0,
    };

    unsafe {
        EnumWindows(Some(enum_matching_window), &mut state as *mut _ as LPARAM);
    }

    state.minimized_count
}

#[cfg(not(windows))]
fn minimize_same_executable_windows() -> usize {
    0
}

#[cfg(windows)]
struct CountInstancesState {
    current_exe: PathBuf,
    current_pid: u32,
    pids: std::collections::HashSet<u32>,
}

#[cfg(windows)]
unsafe extern "system" fn enum_count_instance_window(hwnd: HWND, lparam: LPARAM) -> i32 {
    let state = &mut *(lparam as *mut CountInstancesState);

    if IsWindowVisible(hwnd) == 0 {
        return 1;
    }

    let mut process_id = 0;
    GetWindowThreadProcessId(hwnd, &mut process_id);

    if process_id != 0 && process_id != state.current_pid {
        if let Some(exe_path) = process_exe_path(process_id) {
            if paths_match(&exe_path, &state.current_exe) {
                state.pids.insert(process_id);
            }
        }
    }

    1
}

// Count other running instances of this executable that have a visible window
// (deduplicated by process id). Used to cascade a freshly spawned "Open in new
// window" instance, so each one steps further from the originating window.
#[cfg(windows)]
fn count_other_app_instances() -> usize {
    let Ok(current_exe) = std::env::current_exe() else {
        return 0;
    };
    let mut state = CountInstancesState {
        current_exe,
        current_pid: std::process::id(),
        pids: std::collections::HashSet::new(),
    };

    unsafe {
        EnumWindows(Some(enum_count_instance_window), &mut state as *mut _ as LPARAM);
    }

    state.pids.len()
}

#[cfg(not(windows))]
fn count_other_app_instances() -> usize {
    0
}

#[tauri::command]
fn window_toggle_fullscreen(window: WebviewWindow) -> Result<bool, String> {
    let next = !window.is_fullscreen().map_err(|error| error.to_string())?;
    window
        .set_fullscreen(next)
        .map_err(|error| error.to_string())?;
    // emit_to this one window, not emit: Emitter::emit forwards to the manager
    // and so fires on *every* window's listener. Since api.js listens globally,
    // one window going fullscreen made every other window hide its titlebar too —
    // and with decorations disabled that titlebar is the only drag handle and the
    // only minimize/close buttons, so those windows became stuck until reloaded.
    window
        .emit_to(window.label(), "window-fullscreen-changed", next)
        .map_err(|error| error.to_string())?;
    Ok(next)
}

#[tauri::command]
fn window_is_fullscreen(window: WebviewWindow) -> Result<bool, String> {
    window.is_fullscreen().map_err(|error| error.to_string())
}

// Ask Windows directly rather than tao. `WebviewWindow::is_minimized()` returns
// tao's own cached flag, and that flag is only updated by the paths tao itself
// observes: after an external restore (taskbar click, Alt-Tab, another process
// calling ShowWindow) it keeps answering `true` indefinitely while the window is
// plainly on screen. The slideshow's pause/resume decision is made entirely from
// this value, so a stale `true` silently freezes a visible slideshow -- and the
// only thing that used to clear it was a `focus` event, which never arrives for
// a slideshow deliberately left running on a background monitor.
//
// `document.hidden` cannot cover for it either: in this stack (tauri 2.11.2,
// tao 0.35.2, wry 0.55.1, WebView2) `visibilitychange` never fires on minimize,
// so the renderer's `document.hidden` is effectively pinned to false.
// Measured 2026-08-16; see tauri-minimized-state-signals in the knowledge base.
#[cfg(windows)]
fn window_is_iconic(window: &WebviewWindow) -> Option<bool> {
    let hwnd = window.hwnd().ok()?;
    Some(unsafe { IsIconic(hwnd.0 as _) } != 0)
}

#[cfg(not(windows))]
fn window_is_iconic(_window: &WebviewWindow) -> Option<bool> {
    None
}

// The "special 1st window" (Settings › Special 1st window), made visible to
// other processes. App Launcher Tauri's ✕ Media closes every media window
// except one carrying this property, so from outside the marker IS the setting:
// it sits on the configured main window of the normal (non-standalone) process,
// and only while the setting is on. A window property is per-HWND, readable
// cross-process with GetPropW, and dies with the window — no file to go stale.
// Renaming it breaks App Launcher (`IMAGE_VIEWER_SPECIAL_FIRST_WINDOW_PROP`).
#[cfg(windows)]
const SPECIAL_FIRST_WINDOW_PROP: &str = "SlaurImageViewer.SpecialFirstWindow";

// The main window's HWND, recorded in setup on the main thread — 0 in a
// standalone ("Open in new window") process, which is never the special one.
// A raw handle so save_settings can flip the marker from a worker thread
// without reaching for a Tauri window handle off the main thread.
static MAIN_WINDOW_HWND: AtomicIsize = AtomicIsize::new(0);

#[cfg(windows)]
fn set_special_first_window_marker(on: bool) {
    let hwnd = MAIN_WINDOW_HWND.load(Ordering::SeqCst);
    if hwnd == 0 {
        return;
    }
    let name: Vec<u16> = SPECIAL_FIRST_WINDOW_PROP
        .encode_utf16()
        .chain(std::iter::once(0))
        .collect();
    unsafe {
        if on {
            SetPropW(hwnd as HWND, name.as_ptr(), 1 as _);
        } else {
            RemovePropW(hwnd as HWND, name.as_ptr());
        }
    }
}

#[cfg(not(windows))]
fn set_special_first_window_marker(_on: bool) {}

#[tauri::command]
fn window_is_minimized(window: WebviewWindow) -> Result<bool, String> {
    if let Some(iconic) = window_is_iconic(&window) {
        return Ok(iconic);
    }
    window.is_minimized().map_err(|error| error.to_string())
}

// A restore performed by anyone other than this app delivers no event the
// renderer can see: `visibilitychange` never fires, `WindowEvent::Resized` is
// filtered for SIZE_MINIMIZED, and requestAnimationFrame is not throttled while
// minimized. Polling IsIconic and emitting on change is the only signal that
// survives a taskbar or Alt-Tab restore, so the slideshow can resume without
// the window ever having to take focus.
const MINIMIZE_POLL_INTERVAL: Duration = Duration::from_millis(400);

// One ticker for every window. It used to watch only `main`, so a slideshow in a 2nd window
// paused by a minimize never resumed. The thread only keeps time; the polling runs on the
// main thread (see `APP`).
fn spawn_minimize_watcher() {
    std::thread::spawn(|| loop {
        std::thread::sleep(MINIMIZE_POLL_INTERVAL);
        on_main_thread(poll_minimized_windows);
    });
}

fn poll_minimized_windows(app: &AppHandle) {
    let state = app.state::<AppState>();
    let Ok(mut last) = state.last_minimized.lock() else {
        return;
    };
    let windows = app.webview_windows();
    last.retain(|label, _| windows.contains_key(label));
    for (label, window) in windows {
        let Some(iconic) = window_is_iconic(&window) else {
            continue;
        };
        if last.insert(label.clone(), iconic) != Some(iconic) {
            // To this one window: each viewer window tracks its own state.
            let _ = app.emit_to(label.as_str(), "window-minimized-changed", iconic);
        }
    }
}

// The viewing log (view_log.rs) is told what a window displays once the picture has
// actually decoded. `path` is None when the window holds nothing worth logging: a pasted
// temporary image, or a file that would not load. Only the raw handle crosses over.
#[tauri::command]
fn view_log_show(window: WebviewWindow, path: Option<String>, how: String) {
    #[cfg(windows)]
    if let Ok(hwnd) = window.hwnd() {
        let path = path.map(|path| PathBuf::from(path.replace('/', "\\")));
        view_log::show(window.label(), hwnd.0 as isize, path, &how);
    }
    #[cfg(not(windows))]
    let _ = (window, path, how);
}

#[tauri::command]
fn view_log_zoomed(window: WebviewWindow) {
    view_log::zoomed(window.label());
}

#[tauri::command]
fn window_minimize(window: WebviewWindow) -> Result<(), String> {
    window.minimize().map_err(|error| error.to_string())
}

#[tauri::command]
fn window_minimize_all(app: AppHandle) -> usize {
    let mut minimized_count = 0;

    for window in app.webview_windows().values() {
        if window.minimize().is_ok() {
            minimized_count += 1;
        }
    }

    minimized_count + minimize_same_executable_windows()
}

#[tauri::command]
fn window_close(window: WebviewWindow) -> Result<(), String> {
    window.close().map_err(|error| error.to_string())
}

#[tauri::command]
fn window_start_drag(window: WebviewWindow) -> Result<(), String> {
    window.start_dragging().map_err(|error| error.to_string())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // Before the builder: a page can call in while the windows are still being created.
    view_log::start("image-viewer");

    let state = AppState::default();

    // Seed the double-click dedupe with the file this process was launched with,
    // and do it here rather than in `setup` below: the single-instance plugin is
    // initialized — and so can already accept a handover — while the configured
    // main window is still being created, which is before `setup` runs. Without
    // the seed the second half of a double-click stacks a duplicate window on
    // top of the one that is already opening that very file.
    media_list::offer(std::env::args().skip(1));
    if let Some(path) = initial_file_arg() {
        if let Ok(mut last) = state.last_external_open.lock() {
            *last = Some((path.to_string_lossy().to_string(), Instant::now()));
        }
    }

    let mut builder = tauri::Builder::default().manage(state);

    // Skip single-instance only for processes we relaunched for "Open in new
    // window" — those are meant to be standalone. Normal launches (CLI, file
    // association, double-click) still consolidate into one instance and route
    // through the handler below.
    if std::env::var_os(STANDALONE_INSTANCE_ENV).is_none() {
        builder = builder.plugin(tauri_plugin_single_instance::init(|app, args, cwd| {
            let cwd = PathBuf::from(cwd);
            media_list::offer(args.clone());
            let initial_file =
                first_image_arg(args, Some(&cwd)).map(|path| path.to_string_lossy().to_string());
            // Queue only. This runs in a window procedure with the launching
            // process blocked on us — `request_viewer_window` explains why the
            // window cannot be built from here.
            request_viewer_window(app, initial_file);
        }));
    }

    builder
        .plugin(tauri_plugin_dialog::init())
        .setup(|app| {
            // Cloned here, on the main thread, and never dropped.
            let _ = APP.set(app.handle().clone());
            spawn_minimize_watcher();
            clean_temp_paste_dir(app.handle());
            let settings = load_settings_inner(app.handle());
            let standalone = std::env::var_os(STANDALONE_INSTANCE_ENV).is_some();
            if let Some(window) = app.get_webview_window("main") {
                let _ = set_square_window_corners(&window, settings.square_app_corners);
                if standalone {
                    // Spawned via "Open in new window": place it like a 2nd-instance
                    // window. Cascade from the saved secondary-window preset (falling
                    // back to the first-window preset, then the window's own default
                    // spot) by the number of instances already open, so it never lands
                    // on top of the originating window and follows a predictable
                    // staircase as more are opened.
                    let base = settings
                        .secondary_window
                        .clone()
                        .or_else(|| settings.first_window.clone())
                        .or_else(|| current_logical_window_state(&window).ok());
                    if let Some(base) = base {
                        let staggered =
                            stagger_window_state(&base, count_other_app_instances());
                        let _ = set_window_bounds(
                            &window,
                            &staggered,
                            settings.expand_borderless_edges,
                        );
                        schedule_window_bounds_reassert(
                            window.label().to_string(),
                            staggered,
                            settings.expand_borderless_edges,
                        );
                    }
                } else {
                    #[cfg(windows)]
                    if let Ok(hwnd) = window.hwnd() {
                        MAIN_WINDOW_HWND.store(hwnd.0 as isize, Ordering::SeqCst);
                    }
                    set_special_first_window_marker(settings.special_first_window);
                    // With the special 1st window off, this window is simply the
                    // first of the 2nd+ kind: it takes the 2nd+ preset (no
                    // stagger — nothing of this process is open yet).
                    let preset = if settings.special_first_window {
                        settings.first_window.as_ref()
                    } else {
                        settings.secondary_window.as_ref()
                    };
                    if let Some(bounds) = preset {
                        let _ =
                            set_window_bounds(&window, bounds, settings.expand_borderless_edges);
                        schedule_window_bounds_reassert(
                            window.label().to_string(),
                            *bounds,
                            settings.expand_borderless_edges,
                        );
                    }
                }
                let _ = ensure_window_visible(&window);
            }

            // Only now can an external open safely build a window: the
            // configured main window and its webview are fully created, so a
            // build here cannot nest inside their message pump. Anything that
            // arrived during startup has been waiting in the queue for this.
            app.state::<AppState>()
                .ready_for_viewer_windows
                .store(true, Ordering::SeqCst);
            drain_viewer_window_requests(app.handle());

            Ok(())
        })
        .plugin(shared_style::init())
        .invoke_handler(tauri::generate_handler![
            shared_style::shared_style_pick,
            media_list::media_list,
            media_list::media_live,
            adjust_window_borderless_edges,
            allow_image_asset,
            cleanup_pasted_file,
            clipboard_image_file,
            copy_png_to_clipboard,
            copy_to_clipboard,
            get_categorized_state,
            get_clipboard_debug_info,
            get_editor_path,
            get_folder_files,
            get_initial_file,
            get_multi_folders,
            get_window_label,
            list_multi_folder_files,
            load_settings,
            open_in_editor,
            open_in_new_window,
            paste_from_clipboard,
            read_file_bytes,
            reset_window_position_preset,
            save_pasted_image_bytes,
            save_settings,
            save_window_position_preset,
            scan_categorized_root,
            set_categorized_state,
            set_editor_path,
            set_image_category,
            set_image_label,
            get_known_labels,
            get_view_settings,
            set_view_settings,
            set_last_file,
            change_multi_folders,
            set_window_chrome_hidden,
            set_window_square_corners,
            view_log_show,
            view_log_zoomed,
            window_close,
            window_is_fullscreen,
            window_is_minimized,
            window_minimize,
            window_minimize_all,
            window_start_drag,
            window_toggle_fullscreen
        ])
        .build(tauri::generate_context!())
        .expect("error while building tauri application")
        .run(|_app, event| {
            // Backstop against surviving our own closed window. A thread still holding
            // a runtime handle at teardown can park forever (any blocking `win.*` call
            // made after the event loop stops serving dispatches never returns), leaving
            // an invisible process with no UI that holds a Windows image lock on this
            // exe — which then fails the next build with "failed to remove file /
            // Access is denied (os error 5)". Diagnosed for real in tauri-dev-broker's
            // GUI on 2026-07-26. Safe to exit hard: the only Drop impl here is a scoped
            // clipboard guard, settings are written in commands, and the viewing log's
            // thread holds no runtime handle and is told to finish first.
            if let tauri::RunEvent::Exit = event {
                view_log::finish();
                std::process::exit(0);
            }
        });
}

#[cfg(test)]
mod tests {
    use super::*;

    // Each test writes into its own directory so they can run in parallel
    // without colliding on a shared name.
    fn scratch_dir(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("image-viewer-tests-{name}"));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).expect("create scratch dir");
        dir
    }

    fn touch(dir: &Path, name: &str) -> PathBuf {
        let path = dir.join(name);
        fs::write(&path, b"not really an image").expect("write scratch file");
        path
    }

    #[test]
    fn percent_decode_restores_spaces_and_non_ascii() {
        assert_eq!(
            percent_decode("D:/photos/kes%C3%A4%20loma.png"),
            "D:/photos/kesä loma.png"
        );
    }

    #[test]
    fn percent_decode_leaves_plain_paths_alone() {
        // A bare '%' is legal in a Windows filename and must survive untouched.
        assert_eq!(percent_decode("D:/photos/100%.png"), "D:/photos/100%.png");
        assert_eq!(percent_decode("D:/photos/a b.png"), "D:/photos/a b.png");
    }

    #[test]
    fn file_url_arg_with_spaces_and_unicode_resolves() {
        let dir = scratch_dir("file-url");
        let path = touch(&dir, "kesä loma.png");

        let url = format!(
            "file:///{}",
            path.to_string_lossy()
                .replace('\\', "/")
                .replace(' ', "%20")
                .replace('ä', "%C3%A4")
        );

        assert_eq!(first_image_arg([url], None).as_deref(), Some(path.as_path()));
    }

    #[test]
    fn plain_arg_with_spaces_and_unicode_resolves() {
        let dir = scratch_dir("plain-arg");
        let path = touch(&dir, "kesä loma.png");
        let arg = path.to_string_lossy().to_string();

        assert_eq!(first_image_arg([arg], None).as_deref(), Some(path.as_path()));
    }

    #[test]
    fn image_named_like_a_flag_still_opens() {
        let dir = scratch_dir("dash-name");
        let path = touch(&dir, "-cover.png");
        let arg = path.to_string_lossy().to_string();

        assert_eq!(first_image_arg([arg], None).as_deref(), Some(path.as_path()));
    }

    #[test]
    fn switches_and_non_images_are_skipped() {
        let dir = scratch_dir("skip");
        touch(&dir, "notes.txt");
        let image = touch(&dir, "photo.png");

        let args = vec![
            "--verbose".to_string(),
            dir.join("notes.txt").to_string_lossy().to_string(),
            dir.join("missing.png").to_string_lossy().to_string(),
            image.to_string_lossy().to_string(),
        ];

        assert_eq!(
            first_image_arg(args, None).as_deref(),
            Some(image.as_path())
        );
    }

    #[test]
    fn relative_arg_is_resolved_against_the_given_cwd() {
        let dir = scratch_dir("relative");
        let path = touch(&dir, "photo.png");

        assert_eq!(
            first_image_arg(["photo.png".to_string()], Some(&dir)).as_deref(),
            Some(path.as_path())
        );
    }

    // The page reads these names (renderer.js, openPastedFile and startup).
    #[test]
    fn what_a_paste_returns_is_named_the_way_the_page_reads_it() {
        let paste = PasteResult::File { file_path: "x.png".into(), temporary: true };
        assert_eq!(
            serde_json::to_value(paste).unwrap(),
            serde_json::json!({ "type": "file", "filePath": "x.png", "temporary": true })
        );
        let initial = InitialFile { file_path: "x.png".into(), temporary: false };
        assert_eq!(serde_json::to_value(initial).unwrap()["filePath"], "x.png");
    }

    #[test]
    fn only_old_pasted_pictures_are_cleared_out() {
        let dir = scratch_dir("pastes");
        let (old, new) = (touch(&dir, "old.png"), touch(&dir, "new.png"));
        let yesterday = SystemTime::now() - Duration::from_secs(25 * 60 * 60);
        File::options().write(true).open(&old).unwrap().set_modified(yesterday).unwrap();
        remove_files_older_than(&dir, PASTE_KEPT_FOR);
        assert!(!old.exists() && new.exists());
    }

    // A 2x1 photo that says "turn me a quarter": displayed, and so copied, as 1x2.
    #[test]
    fn a_turned_photo_is_copied_the_way_it_is_displayed() {
        let dir = scratch_dir("turned");
        let path = dir.join("photo.jpg");
        let mut jpeg = Vec::new();
        DynamicImage::new_rgb8(32, 16)
            .write_to(&mut std::io::Cursor::new(&mut jpeg), ImageFormat::Jpeg)
            .unwrap();
        // An Exif block with only the orientation (tag 0x0112 = 6), right after the start marker.
        let exif = b"\xFF\xE1\x00\x22Exif\0\0MM\0\x2A\0\0\0\x08\0\x01\x01\x12\0\x03\0\0\0\x01\0\x06\0\0\0\0\0\0";
        jpeg.splice(2..2, exif.iter().copied());
        fs::write(&path, jpeg).unwrap();
        assert_eq!(decode_upright(&path).unwrap().dimensions(), (16, 32));
    }

    // This machine's real desktop, in true physical pixels (per-monitor-v2):
    // the left monitor is the odd one out at 100%.
    fn desktop() -> Vec<MonitorRect> {
        vec![
            MonitorRect { x: -1920, y: 509, width: 1920, height: 1080, scale: 1.0 },
            MonitorRect { x: 0, y: 0, width: 3840, height: 2160, scale: 1.25 },
            MonitorRect { x: 3840, y: 0, width: 1440, height: 2560, scale: 1.25 },
        ]
    }

    fn state(x: i32, y: i32, width: u32, height: u32, scale: Option<f64>) -> WindowState {
        WindowState { x, y, width, height, scale }
    }

    // The bug this guards: a state captured on the 100% monitor used to be
    // re-applied as logical units against whatever scale the window currently
    // had (1.25 here), landing a quarter off in both position and size.
    #[test]
    fn saved_state_converts_back_to_the_physical_pixels_it_came_from() {
        assert_eq!(
            scaled_window_rect(&state(-1000, 600, 1280, 817, None), 1.0),
            (-1000, 600, 1280, 817)
        );
        assert_eq!(
            scaled_window_rect(&state(400, 320, 1024, 654, None), 1.25),
            (500, 400, 1280, 818)
        );
    }

    #[test]
    fn a_recorded_scale_is_used_as_is() {
        assert_eq!(
            stored_capture_scale(&state(10, 20, 800, 600, Some(1.25))),
            Some(1.25)
        );
        assert_eq!(stored_capture_scale(&state(10, 20, 800, 600, None)), None);
        assert_eq!(
            stored_capture_scale(&state(10, 20, 800, 600, Some(0.0))),
            None
        );
    }

    // The user's own saved firstWindow, written before `scale` existed. Only the
    // left monitor's 1.0 puts it back inside a monitor, so the migration can
    // recover it instead of leaving it to restore a quarter off forever.
    #[test]
    fn legacy_state_from_the_100_percent_monitor_is_recovered() {
        let legacy = state(-488, 1086, 480, 502, None);

        assert_eq!(infer_capture_scale(&desktop(), &legacy), Some(1.0));
        assert_eq!(
            scaled_window_rect(&legacy, 1.0),
            (-488, 1086, 480, 502),
            "restores the exact pixels it was saved at"
        );
    }

    // The user's other saved preset, also written before `scale` existed.
    // (180, 788) is off every monitor read at 1.0, but at the primary's 1.25 it
    // is physical (225, 985) — squarely on the primary.
    #[test]
    fn legacy_state_from_a_125_percent_monitor_is_recovered() {
        let legacy = state(180, 788, 1215, 829, None);

        assert_eq!(infer_capture_scale(&desktop(), &legacy), Some(1.25));
        assert_eq!(scaled_window_rect(&legacy, 1.25), (225, 985, 1519, 1036));

        // The portrait monitor resolves the same way: 3400 * 1.25 = 4250.
        assert_eq!(
            infer_capture_scale(&desktop(), &state(3400, 100, 800, 600, None)),
            Some(1.25)
        );
    }

    #[test]
    fn inference_declines_when_no_monitor_matches() {
        // Above the left monitor and left of the primary — no reading lands it
        // on a monitor, so the old logical path is kept rather than guessing.
        assert_eq!(
            infer_capture_scale(&desktop(), &state(-300, 200, 800, 600, None)),
            None
        );
        assert_eq!(
            infer_capture_scale(&desktop(), &state(90_000, 90_000, 800, 600, None)),
            None
        );
        // No monitors at all (API failure) -> keep the old path.
        assert_eq!(infer_capture_scale(&[], &state(10, 20, 800, 600, None)), None);
    }

    // Two monitors whose scales disagree can both claim the same saved value.
    // That cannot happen on this desktop (a negative x is only ever the 100%
    // monitor, and 1.25 pushes it further negative), but the rule must not
    // silently pick one, so it is exercised on a layout where it does.
    #[test]
    fn inference_declines_when_two_scales_both_match() {
        let overlapping = vec![
            MonitorRect { x: 0, y: 0, width: 1000, height: 1000, scale: 1.0 },
            MonitorRect { x: 400, y: 400, width: 1000, height: 1000, scale: 1.25 },
        ];
        // (500, 500) is inside the first at 1.0, and (625, 625) inside the
        // second at 1.25.
        assert_eq!(
            infer_capture_scale(&overlapping, &state(500, 500, 800, 600, None)),
            None
        );
    }

    #[test]
    fn a_uniform_scale_desktop_resolves_cleanly() {
        let uniform = vec![
            MonitorRect { x: 0, y: 0, width: 1920, height: 1080, scale: 1.5 },
            MonitorRect { x: 1920, y: 0, width: 1920, height: 1080, scale: 1.5 },
        ];
        assert_eq!(
            infer_capture_scale(&uniform, &state(1000, 100, 800, 600, None)),
            Some(1.5)
        );
    }

    // Saving stores the un-expanded geometry, restoring re-expands it, so the
    // on-screen result of a save/restore cycle is exactly what was there before.
    #[test]
    fn borderless_edge_expansion_round_trips_without_drift() {
        let on_screen = state(-490, 1084, 484, 506, Some(1.0));

        let stored = shrink_borderless_edges(&on_screen);
        assert_eq!((stored.x, stored.y, stored.width, stored.height), (-488, 1086, 480, 502));

        let restored = expand_borderless_edges(&stored);
        assert_eq!(
            (restored.x, restored.y, restored.width, restored.height),
            (on_screen.x, on_screen.y, on_screen.width, on_screen.height),
            "a second cycle must not creep the window further out"
        );

        // And it stays put over repeated cycles.
        let mut current = on_screen;
        for _ in 0..5 {
            current = expand_borderless_edges(&shrink_borderless_edges(&current));
        }
        assert_eq!((current.x, current.y, current.width, current.height), (-490, 1084, 484, 506));
    }

    #[test]
    fn stagger_and_edge_expansion_keep_the_captured_scale() {
        let state = WindowState {
            x: 100,
            y: 100,
            width: 800,
            height: 600,
            scale: Some(1.25),
        };

        assert_eq!(stagger_window_state(&state, 2).scale, Some(1.25));
        assert_eq!(expand_borderless_edges(&state).scale, Some(1.25));
    }
}

#[cfg(test)]
mod settings_tests {
    use super::*;

    fn scratch_file(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("image-viewer-settings-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir.join("settings.json")
    }

    #[test]
    fn a_settings_file_that_cannot_be_read_is_never_saved_over() {
        let path = scratch_file("locked");
        assert!(read_settings_to_change(&path).is_ok(), "none yet: a first start");
        fs::write(&path, r#"{"multiFolders":["D:\\a"]}"#).unwrap();
        assert_eq!(read_settings_to_change(&path).unwrap().multi_folders, ["D:\\a"]);
        #[cfg(windows)]
        {
            use std::os::windows::fs::OpenOptionsExt;
            let _held = fs::OpenOptions::new().read(true).share_mode(0).open(&path).unwrap();
            assert!(read_settings_to_change(&path).is_err());
        }
        fs::write(&path, "{ broken").unwrap();
        assert!(read_settings_to_change(&path).unwrap().multi_folders.is_empty());
        assert_eq!(fs::read_to_string(path.with_extension("json.bad")).unwrap(), "{ broken");
        let _ = fs::remove_dir_all(path.parent().unwrap());
    }

    #[test]
    fn a_window_changes_only_what_it_was_told_to() {
        let mut settings = Settings { edge_arrows_visible: true, ..Settings::default() };
        serde_json::from_str::<ChangedPrefs>(r#"{"squareAppCorners":true}"#).unwrap().apply(&mut settings);
        assert!(settings.square_app_corners && settings.edge_arrows_visible && settings.special_first_window);
        let mut folders = vec!["D:\\a".to_string(), "D:\\b".to_string()];
        change_folder_list(&mut folders, vec!["d:\\A".into(), "D:\\c".into()], &["d:\\B".into()]);
        assert_eq!(folders, ["D:\\a", "D:\\c"]);
    }

    #[test]
    fn a_settings_file_that_lacks_any_one_field_keeps_the_others() {
        let whole = serde_json::to_value(Settings::default()).unwrap();
        for missing in whole.as_object().unwrap().keys() {
            let mut older = whole.clone();
            older.as_object_mut().unwrap().remove(missing);
            older["typesTicked"] = if missing == "typesTicked" { continue } else { true.into() };
            let read = serde_json::from_value::<Settings>(older).unwrap_or_else(|error| panic!("without {missing}: {error}"));
            assert!(read.types_ticked, "without {missing}");
        }
    }
}
