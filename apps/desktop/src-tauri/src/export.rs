//! Video and hand-off folder exports: user-chosen destination tickets, atomic save
//! transfers from the local engine, cross-instance lock/ledger recovery, and demo exports.

mod download;

use std::collections::HashMap;
use std::fs::{self, File, OpenOptions};
use std::io;
use std::path::{Path, PathBuf};

use tauri::{AppHandle, Manager};
use tauri_plugin_dialog::{DialogExt, FilePath};

use crate::AppState;
use download::{is_retryable_download_failure, ENGINE_DOWNLOAD_IDLE_TIMEOUT};

const DEMO_SAMPLE_MP4: &[u8] = include_bytes!("../../../web/public/sample.mp4");

/// The address to download, when it is a file of the engine at `base` and nothing else.
fn engine_file(base: &str, url: &str) -> Result<url::Url, String> {
    let engine = url::Url::parse(base).map_err(|_| "Invalid engine address")?;
    let source = url::Url::parse(url).map_err(|_| "Invalid export address")?;
    if source.origin() != engine.origin() || !source.username().is_empty() || source.password().is_some() || !source.path().starts_with("/api/") {
        return Err("Only files from the Scarlet engine can be saved".into());
    }
    Ok(source)
}

/// The renderer receives a ticket for a user-selected file, never permission to write an arbitrary path.
/// A ticket an export has taken is also saved to disk, so the export can finish after a restart.
#[derive(Default)]
pub struct ExportDestinations {
    file: std::sync::OnceLock<PathBuf>,
    paths: std::sync::Mutex<HashMap<u64, ExportDestination>>,
    /// Partial temp files preserved after a transient mid-stream interruption so the retry resumes via HTTP Range.
    resumable: std::sync::Mutex<HashMap<u64, (String, PathBuf)>>,
    /// Get file copies live only until their picker ticket is discarded or the copy completes.
    copies: std::sync::Mutex<HashMap<u64, tokio::sync::oneshot::Sender<()>>>,
}

#[derive(Clone, serde::Serialize, serde::Deserialize)]
struct ExportDestination {
    path: PathBuf,
    /// The partial file a save in progress is writing beside the destination.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    temp: Option<PathBuf>,
    /// The Scarlet writing that file: its process id, then its program and start time.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    saver: Option<(u32, String)>,
    #[serde(skip)]
    kept: bool,
}

const EXPORT_ALREADY_SAVING: &str = "Export is already saving in another Scarlet window.";

/// The Scarlet writing an export's file: its process id, then its program and start time.
type Saver = (u32, String);

/// Whether that Scarlet is still open. Asking can start `ps`, or PowerShell on Windows for about a second, so it is
/// never asked while the destinations are locked.
fn still_saving(saver: &Saver) -> bool {
    crate::host::spawn::still_runs(saver.0, &saver.1)
}

/// What a save's claim on its destination found.
enum Claim {
    Taken(bool),
    /// Another Scarlet recorded a save. Whether it is still open is asked outside the locks, then the claim is tried again.
    Check(Saver),
}

impl ExportDestination {
    fn clear_partial(&mut self) {
        self.saver = None;
        if let Some(temp) = self.temp.take() {
            // Only ever a temporary file this app created next to the chosen destination.
            let ours = temp.parent() == self.path.parent()
                && temp.file_name().is_some_and(|name| name.to_string_lossy().starts_with(".tmp"));
            if ours {
                match fs::remove_file(&temp) {
                    Ok(()) => log::info!("[export] partial-cleanup outcome=done"),
                    Err(error) if error.kind() == io::ErrorKind::NotFound => {},
                    Err(error) => log::warn!("[export] partial-cleanup outcome=failed code={}", error.raw_os_error().unwrap_or(0)),
                }
            }
        }
    }
}

struct LockFile(File);

impl Drop for LockFile {
    fn drop(&mut self) {
        let _ = self.0.unlock();
    }
}

impl ExportDestinations {
    /// Restore the destinations of exports that were in progress at the last quit, and remove what a killed save left behind.
    pub fn load(&self, file: PathBuf) {
        self.load_with(file, still_saving)
    }

    fn load_with(&self, file: PathBuf, still_saving: impl Fn(&Saver) -> bool) {
        let stored = self.file.get_or_init(|| file);
        let loaded = (|| -> io::Result<()> {
            // Which recorded saves have ended, asked before anything is locked.
            let recorded = { let _lock = Self::lock(stored)?; Self::read(stored).unwrap_or_default() };
            let ended: Vec<(u64, Saver)> = recorded.into_iter()
                .filter_map(|(ticket, d)| d.saver.filter(|saver| !still_saving(saver)).map(|saver| (ticket, saver)))
                .collect();
            let mut paths = self.paths.lock().map_err(|_| io::Error::other("export destinations unavailable"))?;
            let _lock = Self::lock(stored)?;
            let mut saved = Self::read_or_reset(stored)?;
            for (ticket, destination) in saved.iter_mut() {
                // A save recorded since was claimed by a Scarlet that is open, and is left to it.
                let over = destination.saver.as_ref().is_none_or(|saver| ended.iter().any(|(t, s)| t == ticket && s == saver));
                if over {
                    destination.clear_partial();
                }
            }
            Self::persist(stored, &saved)?;
            *paths = saved;
            Ok(())
        })();
        if let Err(e) = loaded {
            log::warn!("export destinations in {} could not be read or recovered ({e})", stored.display());
        }
    }

    /// Claim the destination for this save. Blocks: run it off the async runtime.
    pub(crate) fn start_save(&self, ticket: u64, temp: &Path, saver: Saver) -> Result<bool, String> {
        self.start_save_with(ticket, temp, saver, still_saving)
    }

    fn start_save_with(&self, ticket: u64, temp: &Path, saver: Saver, still_saving: impl Fn(&Saver) -> bool) -> Result<bool, String> {
        // The recorded saver last asked about, and whether it was still open.
        let mut checked: Option<(Saver, bool)> = None;
        // Each round asks about a save that started since the last one. A record that keeps changing is a save under way.
        for _ in 0..4 {
            let claim = self.change(|paths| match paths.get_mut(&ticket) {
                None => (Err("Export destination expired".to_owned()), false),
                Some(destination) if !destination.kept => (Ok(Claim::Taken(false)), false),
                Some(destination) => {
                    if let Some(recorded) = &destination.saver {
                        match &checked {
                            Some((asked, true)) if asked == recorded => return (Err(EXPORT_ALREADY_SAVING.to_owned()), false),
                            Some((asked, false)) if asked == recorded => {}
                            _ => return (Ok(Claim::Check(recorded.clone())), false),
                        }
                    }
                    if destination.temp.as_deref() != Some(temp) {
                        destination.clear_partial();
                    }
                    (destination.temp, destination.saver) = (Some(temp.to_path_buf()), Some(saver.clone()));
                    (Ok(Claim::Taken(true)), true)
                }
            })??;
            match claim {
                Claim::Taken(kept) => return Ok(kept),
                Claim::Check(recorded) => {
                    let open = still_saving(&recorded);
                    checked = Some((recorded, open));
                }
            }
        }
        Err(EXPORT_ALREADY_SAVING.to_owned())
    }

    fn finish_save(&self, ticket: u64, temp: &Path, kept: bool, saved: bool, keep_resumable: Option<String>) -> Result<(), String> {
        if let Ok(mut map) = self.resumable.lock() {
            if let Some(source_key) = keep_resumable.as_ref().filter(|_| kept && !saved) {
                map.insert(ticket, (source_key.clone(), temp.to_path_buf()));
            } else {
                map.remove(&ticket);
            }
        }
        self.change(|paths| {
            let Some(destination) = paths.get_mut(&ticket) else { return ((), false) };
            if kept && destination.temp.as_deref() != Some(temp) { return ((), false) }
            if kept && !saved {
                if keep_resumable.is_some() {
                    // Keep `temp` recorded in the ledger so a hard crash before retry still cleans it up on next launch.
                    destination.saver = None;
                } else {
                    (destination.temp, destination.saver) = (None, None);
                }
                return ((), true);
            }
            // A timeline or captions save that failed keeps its ticket too, so the window can try it again.
            if !saved { return ((), false) }
            paths.remove(&ticket);
            ((), kept)
        })
    }

    fn take_resumable(&self, ticket: u64, source_key: &str) -> Option<PathBuf> {
        let mut map = self.resumable.lock().ok()?;
        let (key, path) = map.remove(&ticket)?;
        if key == source_key && path.is_file() {
            Some(path)
        } else {
            let _ = fs::remove_file(path);
            None
        }
    }

    pub(crate) fn record_choice(&self, ticket: u64, path: PathBuf) -> Result<(), String> {
        self.change(|paths| {
            paths.insert(ticket, ExportDestination { path, temp: None, saver: None, kept: false });
            ((), false)
        })
    }

    pub(crate) fn keep(&self, ticket: u64) -> Result<(), String> {
        self.change(|paths| match paths.get_mut(&ticket) {
            Some(destination) => { destination.kept = true; (Ok(()), true) }
            None => (Err("Export destination expired".to_string()), false),
        })?
    }

    pub(crate) fn discard(&self, ticket: u64) -> Result<(), String> {
        if let Ok(mut map) = self.resumable.lock() {
            if let Some((_, partial)) = map.remove(&ticket) {
                let _ = fs::remove_file(partial);
            }
        }
        let result = self.change(|paths| { let kept = paths.remove(&ticket).is_some_and(|d| d.kept); ((), kept) });
        // Dropping the sender interrupts the copy even if the other computer has gone quiet.
        self.copies.lock().map_err(|_| "Export unavailable")?.remove(&ticket);
        result
    }

    fn take_copy(&self, ticket: u64) -> Result<(PathBuf, tokio::sync::oneshot::Receiver<()>), String> {
        // Register cancellation while taking the choice so a concurrent discard cannot miss it.
        let mut copies = self.copies.lock().map_err(|_| "Export unavailable")?;
        let path = self.change(|paths| {
            let path = match paths.entry(ticket) {
                std::collections::hash_map::Entry::Occupied(entry) if !entry.get().kept => Some(entry.remove().path),
                _ => None,
            };
            (path, false)
        })?.ok_or("Export destination expired")?;
        let (cancel, cancelled) = tokio::sync::oneshot::channel();
        copies.insert(ticket, cancel);
        Ok((path, cancelled))
    }

    pub(crate) fn path_for(&self, ticket: u64) -> Result<PathBuf, String> {
        self.change(|paths| (paths.get(&ticket).map(|d| d.path.clone()), false))?.ok_or_else(|| "Export destination expired".to_string())
    }

    // Lock a separate file that stays put while the destinations record is atomically replaced.
    // Unlock on drop so a subprocess started on another thread cannot keep the lock held until exec closes O_CLOEXEC descriptors.
    fn lock(file: &Path) -> io::Result<LockFile> {
        let dir = file.parent().ok_or_else(|| io::Error::other("no folder"))?;
        fs::create_dir_all(dir)?;
        let lock = OpenOptions::new().read(true).write(true).create(true).truncate(false).open(file.with_extension("lock"))?;
        lock.lock()?;
        Ok(LockFile(lock))
    }

    /// The record, or none when it can't be parsed: a crash cut it off mid-write, or it was damaged. The exports it
    /// listed are forgotten and the log says so, and the record is usable again at once.
    fn read_or_reset(file: &Path) -> io::Result<HashMap<u64, ExportDestination>> {
        match Self::read(file) {
            Err(e) if e.kind() == io::ErrorKind::InvalidData => {
                log::warn!("export destinations in {} unreadable ({e}); the exports it listed are forgotten", file.display());
                Ok(HashMap::new())
            }
            read => read,
        }
    }

    fn read(file: &Path) -> io::Result<HashMap<u64, ExportDestination>> {
        let raw = match fs::read(file) {
            Ok(raw) => raw,
            Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(HashMap::new()),
            Err(e) => return Err(e),
        };
        let mut saved: HashMap<u64, ExportDestination> = serde_json::from_slice(&raw)
            .map_err(|e| io::Error::new(io::ErrorKind::InvalidData, e))?;
        for destination in saved.values_mut() { destination.kept = true; }
        Ok(saved)
    }

    fn persist(file: &Path, paths: &HashMap<u64, ExportDestination>) -> io::Result<()> {
        let kept: HashMap<_, _> = paths.iter().filter(|(_, d)| d.kept).collect();
        let bytes = serde_json::to_vec(&kept)?;
        crate::util::write_file_atomic(file, &bytes, true)
    }

    fn change<T>(&self, change: impl FnOnce(&mut HashMap<u64, ExportDestination>) -> (T, bool)) -> Result<T, String> {
        let mut paths = self.paths.lock().map_err(|_| "Export unavailable")?;
        let Some(file) = self.file.get() else { return Ok(change(&mut paths).0) };
        let changed = (|| -> io::Result<T> {
            let _lock = Self::lock(file)?;
            let mut current = Self::read_or_reset(file)?;
            // Only uncommitted picker selections belong exclusively to this instance.
            current.extend(paths.iter().filter(|(_, d)| !d.kept).map(|(ticket, d)| (*ticket, d.clone())));
            let (value, durable) = change(&mut current);
            if durable { Self::persist(file, &current)?; }
            *paths = current;
            Ok(value)
        })();
        changed.map_err(|e| {
            log::warn!("could not access export destinations: {e}");
            "Export destinations could not be saved or read.".to_string()
        })
    }
}

pub(crate) async fn pick_destination(app: &AppHandle, title: &str, file_name: &str) -> Result<Option<PathBuf>, String> {
    let (tx, rx) = tokio::sync::oneshot::channel::<Option<FilePath>>();
    let mut picker = app.dialog().file().set_title(title).set_file_name(file_name);
    if file_name.ends_with(".mp4") {
        picker = picker.add_filter("MP4 video", &["mp4"]);
    } else if file_name.ends_with(".zip") {
        picker = picker.add_filter("Zip archive", &["zip"]);
    } else if file_name.ends_with(".otio") {
        picker = picker.add_filter("OpenTimelineIO timeline", &["otio"]);
    } else if file_name.ends_with(".srt") {
        picker = picker.add_filter("SubRip captions", &["srt"]);
    } else if file_name.ends_with(".vtt") {
        picker = picker.add_filter("WebVTT captions", &["vtt"]);
    }
    picker.save_file(move |p| { let _ = tx.send(p); });
    let picked = rx.await.map_err(|e| e.to_string())?;
    if picked.is_none() {
        log::info!("{title}: save dialog cancelled");
    }
    picked.map(|picked| picked.into_path().map_err(|e| {
        log::warn!("{title}: the chosen destination is not a local file");
        e.to_string()
    })).transpose()
}

#[derive(serde::Serialize)]
pub struct ExportChoice {
    pub(crate) ticket: u64,
    pub(crate) path: String,
}

pub(crate) async fn choose_video_export(app: &AppHandle, destinations: &ExportDestinations, file_name: &str) -> Result<Option<ExportChoice>, String> {
    use std::hash::{BuildHasher, Hasher};
    let Some(path) = pick_destination(app, "Export", file_name).await? else { return Ok(None) };
    // Random, so a ticket recorded before a restart never names a later choice. 53 bits survive JavaScript.
    let ticket = std::collections::hash_map::RandomState::new().build_hasher().finish() >> 11;
    let shown = path.to_string_lossy().into_owned();
    destinations.record_choice(ticket, path)?;
    Ok(Some(ExportChoice { ticket, path: shown }))
}

fn decode_data_url_payload(encoded: &str, empty: &str) -> Result<String, String> {
    let raw = format!("body={}", encoded.replace('+', "%2B"));
    Ok(url::form_urlencoded::parse(raw.as_bytes()).next().ok_or(empty)?.1.into_owned())
}

/// Isolated demo downloads: OTIO JSON and caption text carried as data URLs.
fn demo_data_url_bytes(url: &str) -> Result<Option<Vec<u8>>, String> {
    if let Some(encoded) = url.strip_prefix("data:application/json;charset=utf-8,") {
        let json = decode_data_url_payload(encoded, "Empty timeline")?;
        serde_json::from_str::<serde_json::Value>(&json).map_err(|_| "Invalid timeline")?;
        return Ok(Some(json.into_bytes()));
    }
    for prefix in ["data:text/plain;charset=utf-8,", "data:text/vtt;charset=utf-8,"] {
        if let Some(encoded) = url.strip_prefix(prefix) {
            return Ok(Some(decode_data_url_payload(encoded, "Empty captions")?.into_bytes()));
        }
    }
    Ok(None)
}

struct ExportTransfer {
    request: uuid::Uuid,
    stage: &'static str,
    status: u16,
    bytes: u64,
    render: Option<String>,
}

/// Stable identifier for a download source across engine restarts (path without ephemeral auth query).
fn source_resume_key(url: &str) -> String {
    url::Url::parse(url)
        .map(|u| u.path().to_string())
        .unwrap_or_else(|_| url.split('?').next().unwrap_or(url).to_string())
}

#[derive(serde::Serialize)]
pub struct ExportCopyProgress {
    bytes: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    total: Option<u64>,
}

async fn save_engine_file(
    app: &AppHandle,
    state: &AppState,
    url: &str,
    path: &Path,
    std_file: File,
    partial_path: &Path,
    existing_bytes: u64,
    kept: bool,
    transfer: &mut ExportTransfer,
) -> (Result<String, String>, bool) {
    use tokio::io::AsyncWriteExt;
    let mut file = tokio::io::BufWriter::with_capacity(1024 * 1024, tokio::fs::File::from_std(std_file));

    // The isolated native demo has no engine. Its only downloadable assets are the sample video, OTIO JSON, and caption text.
    let mut demo_content = false;
    if crate::is_demo(app) {
        if url.split('#').next() == Some("/sample.mp4") {
            if let Err(e) = file.write_all(DEMO_SAMPLE_MP4).await {
                return (Err(e.to_string()), false);
            }
            demo_content = true;
        } else {
            match demo_data_url_bytes(url) {
                Ok(Some(bytes)) => {
                    if let Err(e) = file.write_all(&bytes).await {
                        return (Err(e.to_string()), false);
                    }
                    demo_content = true;
                }
                Ok(None) => {}
                Err(e) => return (Err(e), false),
            }
        }
    }
    if !demo_content {
        transfer.stage = "connect";
        let base = match state.engine.status().url {
            Some(base) => base,
            None => return (Err("Not connected to the engine".into()), kept && existing_bytes > 0),
        };
        let source = match engine_file(&base, url) {
            Ok(source) => source,
            Err(e) => return (Err(e), false),
        };
        transfer.render = source.path().strip_prefix("/api/renders/").and_then(|path| path.strip_suffix("/file"))
            .filter(|id| id.strip_prefix("rnd_").is_some_and(|value| value.len() == 12 && value.bytes().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit())))
            .map(str::to_owned);
        if let Err(err) = transfer.save_file(source, ENGINE_DOWNLOAD_IDLE_TIMEOUT, &mut file, existing_bytes).await {
            let _ = file.flush().await;
            let on_disk = file.get_ref().metadata().await.map(|m| m.len()).unwrap_or(0);
            let preserve = kept && on_disk > 0 && is_retryable_download_failure(transfer.status, &err);
            return (Err(err), preserve);
        }
    }
    transfer.stage = "sync";
    if let Err(e) = file.flush().await {
        return (Err(e.to_string()), false);
    }
    // On the disk before it takes the chosen name: after a power cut the file there is whole or isn't there, and an
    // export that isn't there is still owed and saved again at the next launch.
    if let Err(e) = file.get_ref().sync_all().await {
        return (Err(e.to_string()), false);
    }
    drop(file);
    transfer.stage = "publish";
    match tempfile::TempPath::try_from_path(partial_path).and_then(|tp| tp.persist(path).map_err(|e| e.error)) {
        Ok(()) => (Ok(path.to_string_lossy().into_owned()), false),
        Err(e) => (Err(e.to_string()), false),
    }
}

/// The file an export is written to before it takes the chosen name. It gets the permissions a plain create would
/// (0644 under the usual umask), not tempfile's private 0600, so a video saved to a shared folder can be read there.
/// The default `.tmp` prefix stays: `clear_partial` looks for it.
fn export_temp_in(parent: &Path) -> io::Result<tempfile::NamedTempFile> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        tempfile::Builder::new().permissions(fs::Permissions::from_mode(0o666)).tempfile_in(parent)
    }
    #[cfg(not(unix))]
    {
        tempfile::NamedTempFile::new_in(parent)
    }
}

/// A fresh Get file choice has no background job to recover. Dropping the transfer removes its temporary file.
pub(crate) async fn get_video_export(
    destinations: &ExportDestinations, ticket: u64, base: &str, url: &str, progress: impl FnMut(ExportCopyProgress),
) -> Result<String, String> {
    use tokio::io::AsyncWriteExt;
    let source = engine_file(base, url)?;
    let (path, cancelled) = destinations.take_copy(ticket)?;
    let download = async {
        let parent = path.parent().ok_or("Unsupported save destination")?;
        let (std_file, temp) = export_temp_in(parent).map_err(|e| format!("Could not write to the chosen folder ({})", e.kind()))?.into_parts();
        let mut file = tokio::io::BufWriter::with_capacity(1024 * 1024, tokio::fs::File::from_std(std_file));
        let mut transfer = ExportTransfer { request: uuid::Uuid::new_v4(), stage: "connect", status: 0, bytes: 0, render: None };
        transfer.copy_file(source, ENGINE_DOWNLOAD_IDLE_TIMEOUT, &mut file, progress).await?;
        file.flush().await.map_err(|e| e.to_string())?;
        file.get_ref().sync_all().await.map_err(|e| e.to_string())?;
        drop(file);
        Ok::<_, String>(temp)
    };
    let copied = tokio::select! {
        _ = cancelled => return Err("Copy cancelled".into()),
        result = download => result,
    };
    // A discard that raced with the last write still wins until we take the ticket back to publish.
    if destinations.copies.lock().map_err(|_| "Export unavailable")?.remove(&ticket).is_none() {
        return Err("Copy cancelled".into());
    }
    copied?.persist(&path).map_err(|e| e.error.to_string())?;
    Ok(path.to_string_lossy().into_owned())
}

pub(crate) async fn finish_video_export(app: &AppHandle, state: &AppState, destinations: &ExportDestinations, ticket: u64, url: &str) -> Result<String, String> {
    let started = std::time::Instant::now();
    let mut transfer = ExportTransfer { request: uuid::Uuid::new_v4(), stage: "destination", status: 0, bytes: 0, render: None };
    let mut chosen: Option<PathBuf> = None;
    let source_key = source_resume_key(url);
    let saved: Result<String, String> = async {
        let path = destinations.path_for(ticket)?;
        chosen = Some(path.clone());
        let parent = path.parent().ok_or("Unsupported save destination")?;
        let resumed = destinations.take_resumable(ticket, &source_key)
            .filter(|p| p.parent() == Some(parent) && p.file_name().is_some_and(|n| n.to_string_lossy().starts_with(".tmp")));
        let (std_file, partial, existing_bytes) = if let Some(resumed_path) = resumed {
            match OpenOptions::new().read(true).write(true).open(&resumed_path) {
                Ok(f) => {
                    let len = f.metadata().map(|m| m.len()).unwrap_or(0);
                    (f, resumed_path, len)
                }
                Err(_) => {
                    let temp = export_temp_in(parent).map_err(|e| format!("Could not write to the chosen folder ({})", e.kind()))?;
                    let (f, temp_path) = temp.into_parts();
                    let kept_path = temp_path.keep().map_err(|e| format!("Could not write to the chosen folder ({})", e.error.kind()))?;
                    (f, kept_path, 0)
                }
            }
        } else {
            let temp = export_temp_in(parent).map_err(|e| format!("Could not write to the chosen folder ({})", e.kind()))?;
            let (f, temp_path) = temp.into_parts();
            let kept_path = temp_path.keep().map_err(|e| format!("Could not write to the chosen folder ({})", e.error.kind()))?;
            (f, kept_path, 0)
        };
        // Process inspection can start PowerShell on Windows. Claim the destination off the runtime before writing.
        transfer.stage = "claim";
        let (handle, claimed) = (app.clone(), partial.clone());
        let claimed_result = tauri::async_runtime::spawn_blocking(move || {
            handle.state::<ExportDestinations>().start_save(ticket, &claimed, crate::host::spawn::this_scarlet())
        }).await.map_err(|e| e.to_string())?;
        let kept = match claimed_result {
            Ok(kept) => kept,
            Err(err) => {
                drop(std_file);
                if existing_bytes == 0 {
                    let _ = fs::remove_file(&partial);
                }
                return Err(err);
            }
        };
        log::info!("[export] save-started request={} stage=claim resumedBytes={existing_bytes}", transfer.request);
        let (saved, preserve_partial) = save_engine_file(app, state, url, &path, std_file, &partial, existing_bytes, kept, &mut transfer).await;
        if saved.is_err() && !preserve_partial {
            let _ = fs::remove_file(&partial);
        }
        // A failed save keeps the ticket available for retry. A ledger error is separate from the file outcome.
        let keep_key = preserve_partial.then_some(source_key);
        if destinations.finish_save(ticket, &partial, kept, saved.is_ok(), keep_key).is_err() {
            log::warn!("[export] ledger-failed request={} stage=finish", transfer.request);
        }
        saved
    }.await;
    let (level, outcome) = if saved.is_ok() { (log::Level::Info, "done") } else { (log::Level::Warn, "failed") };
    log::log!(level, "[export] save-finished request={} outcome={outcome} stage={} status={} bytes={} elapsedMs={} render={}",
        transfer.request, transfer.stage, transfer.status, transfer.bytes, started.elapsed().as_millis(), transfer.render.as_deref().unwrap_or("none"));
    // Why it failed stays in the local log, never where it went: the editor typed the file's name.
    if let Err(error) = &saved {
        let reason = match &chosen { Some(path) => {
                let named = error.replace(&*path.to_string_lossy(), "…");
                match path.parent() { Some(folder) if !folder.as_os_str().is_empty() => named.replace(&*folder.to_string_lossy(), "…"), _ => named }
            } None => error.clone() };
        log::warn!("[export] save-failed request={} reason={:?}", transfer.request, reason);
    }
    saved
}

/// One file of the folder an editor takes to another app: its text, or a copy of a file in Scarlet's library.
#[derive(serde::Deserialize)]
#[serde(untagged)]
pub enum HandoffFile {
    Text { path: String, text: String },
    Copy { path: String, source: String },
}

/// A path inside the folder: relative, with no step out of it.
fn inside_folder(path: &str) -> Result<PathBuf, String> {
    let mut out = PathBuf::new();
    for part in path.split('/') {
        if part.is_empty() || part == "." || part == ".." || part.contains(['\\', ':']) {
            return Err("The export named a file outside its folder".into());
        }
        out.push(part);
    }
    if out.as_os_str().is_empty() { return Err("The export named a file outside its folder".into()) }
    Ok(out)
}

/// Read the engine-owned allow-list of linked external media files (`<library>/linked-media.json`).
fn load_linked_media_allowlist(library: &Path) -> std::collections::HashSet<PathBuf> {
    let allowlist = library.join("linked-media.json");
    let Ok(raw) = fs::read(&allowlist) else { return std::collections::HashSet::new() };
    let Ok(entries) = serde_json::from_slice::<Vec<String>>(&raw) else { return std::collections::HashSet::new() };
    entries.into_iter().filter_map(|p| Path::new(&p).canonicalize().ok()).collect()
}

/// Subfolders of Scarlet's library that may supply files for a hand-off folder export. Root credential and state
/// files (`access-token`, `youtube-auth.json`, `scarlet.db`, `linked-computers/`) are never copyable.
fn allowed_library_handoff_roots(library: &Path) -> Vec<PathBuf> {
    ["projects", "transitions", "luts", "style-guides", "tmp/handoff", "tmp/linked-handoffs"]
        .iter()
        .filter_map(|rel| library.join(rel).canonicalize().ok())
        .collect()
}

/// Write the hand-off folder at `dest`: built beside it under a hidden name and renamed into place once whole, so the
/// chosen name never holds half a folder. Copies come only from allowlisted asset folders in Scarlet's library or its
/// linked media allow-list. On an APFS volume a copy is a clone.
pub(crate) fn write_handoff_folder(dest: &Path, files: &[HandoffFile], library: &Path, demo: bool) -> Result<(), String> {
    if dest.symlink_metadata().is_ok() {
        return Err("Something with that name is already there. Export again and choose another name.".into());
    }
    let parent = dest.parent().ok_or("Unsupported save destination")?;
    let library = library.canonicalize().map_err(|e| format!("Scarlet's library is unavailable ({})", e.kind()))?;
    let allowed_roots = allowed_library_handoff_roots(&library);
    let linked_media = load_linked_media_allowlist(&library);
    let stem = dest.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
    let staging = tempfile::Builder::new().prefix(&format!(".{stem}.scarlet-")).tempdir_in(parent)
        .map_err(|e| format!("Could not write to the chosen folder ({})", e.kind()))?;
    for file in files {
        let path = match file { HandoffFile::Text { path, .. } | HandoffFile::Copy { path, .. } => path };
        let target = staging.path().join(inside_folder(path)?);
        if let Some(dir) = target.parent() { fs::create_dir_all(dir).map_err(|e| format!("Could not write the folder ({})", e.kind()))?; }
        match file {
            HandoffFile::Text { text, .. } => fs::write(&target, text).map_err(|e| format!("Could not write the folder ({})", e.kind()))?,
            HandoffFile::Copy { source, .. } if demo && source == "/sample.mp4" => {
                fs::write(&target, DEMO_SAMPLE_MP4).map_err(|e| format!("Could not copy the footage ({})", e.kind()))?
            }
            HandoffFile::Copy { source, .. } => {
                let from = Path::new(source).canonicalize().map_err(|e| format!("Could not copy the footage ({})", e.kind()))?;
                let in_allowed_library = allowed_roots.iter().any(|root| from.starts_with(root));
                if !in_allowed_library && !linked_media.contains(&from) {
                    return Err("The export named a file outside Scarlet's library".into());
                }
                fs::copy(&from, &target).map_err(|e| format!("Could not copy the footage ({})", e.kind()))?;
            }
        }
    }
    let staged = staging.keep();
    fs::rename(&staged, dest).map_err(|e| {
        // Left behind, the hidden half-built folder would sit beside the editor's files.
        if let Err(left) = fs::remove_dir_all(&staged) {
            log::warn!("[export] staging-cleanup outcome=failed code={}", left.raw_os_error().unwrap_or(0));
        }
        format!("Could not save the folder ({})", e.kind())
    })
}

pub(crate) async fn finish_folder_export(app: &AppHandle, state: &AppState, destinations: &ExportDestinations, ticket: u64, files: Vec<HandoffFile>) -> Result<String, String> {
    let path = destinations.path_for(ticket)?;
    let (dest, library, demo) = (path.clone(), state.paths.data_dir(), crate::is_demo(app));
    let (count, started) = (files.len(), std::time::Instant::now());
    let saved = tauri::async_runtime::spawn_blocking(move || write_handoff_folder(&dest, &files, &library, demo)).await.map_err(|e| e.to_string())?;
    let took = crate::util::human_duration(started.elapsed());
    // Never where it went: the editor typed the folder's name.
    match &saved {
        Ok(()) => log::info!("export folder saved ({count} files in {took})"),
        Err(e) => log::warn!("export folder could not be saved after {took}: {e}"),
    }
    // A ledger error is separate from the folder's outcome, as for a video: `change` logs it.
    let _ = destinations.discard(ticket);
    saved.map(|()| path.to_string_lossy().into_owned())
}

/// Write `text` at `dest` under a hidden name beside it, renamed into place once it is on the disk: the chosen name
/// holds the whole file or what was there before. It gets the permissions a plain create would.
pub(crate) fn write_text_export(dest: &Path, text: &str) -> Result<(), String> {
    use std::io::Write;
    let parent = dest.parent().ok_or("Unsupported save destination")?;
    let mut temp = export_temp_in(parent).map_err(|e| format!("Could not write to the chosen folder ({})", e.kind()))?;
    temp.write_all(text.as_bytes()).and_then(|()| temp.as_file().sync_all()).map_err(|e| format!("Could not write the file ({})", e.kind()))?;
    temp.persist(dest).map_err(|e| format!("Could not save the file ({})", e.error.kind()))?;
    Ok(())
}

/// Save a file whose text the window made (a style guide's file) where the editor chose, then forget the destination.
pub(crate) async fn finish_text_export(destinations: &ExportDestinations, ticket: u64, text: String) -> Result<String, String> {
    let path = destinations.path_for(ticket)?;
    let dest = path.clone();
    let saved = tauri::async_runtime::spawn_blocking(move || write_text_export(&dest, &text)).await.map_err(|e| e.to_string())?;
    // Never where it went: the editor typed the file's name.
    match &saved {
        Ok(()) => log::info!("export file saved"),
        Err(e) => log::warn!("export file could not be saved: {e}"),
    }
    // A ledger error is separate from the file's outcome, as for a video: `change` logs it.
    let _ = destinations.discard(ticket);
    saved.map(|()| path.to_string_lossy().into_owned())
}

#[cfg(test)]
mod tests {
    use super::*;
    use download::EXPORT_STOPPED_ARRIVING;
    use std::time::Duration;

    #[cfg(unix)]
    #[test]
    fn an_exported_file_gets_the_permissions_of_a_plain_create() {
        use std::os::unix::fs::PermissionsExt;
        let out = tempfile::tempdir().unwrap();
        let temp = export_temp_in(out.path()).unwrap();
        assert!(temp.path().file_name().unwrap().to_string_lossy().starts_with(".tmp"));
        temp.persist(out.path().join("a.mp4")).unwrap();
        File::create(out.path().join("b.mp4")).unwrap();
        let mode = |name: &str| fs::metadata(out.path().join(name)).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode("a.mp4"), mode("b.mp4"));
    }

    #[test]
    fn writes_a_text_export_whole_at_the_chosen_name() {
        let out = tempfile::tempdir().unwrap();
        let dest = out.path().join("studio-kit.style.json");
        write_text_export(&dest, "{\"name\":\"studio-kit\"}").unwrap();
        assert_eq!(std::fs::read_to_string(&dest).unwrap(), "{\"name\":\"studio-kit\"}");
        // Saved again over the first, as the Save dialog's Replace allows, and nothing else is left beside it.
        write_text_export(&dest, "{}").unwrap();
        assert_eq!(std::fs::read_to_string(&dest).unwrap(), "{}");
        let names: Vec<_> = std::fs::read_dir(out.path()).unwrap().map(|e| e.unwrap().file_name().into_string().unwrap()).collect();
        assert_eq!(names, vec!["studio-kit.style.json".to_string()]);
        // A folder that isn't there is refused with a reason that names no path.
        let missing = out.path().join("gone").join("a.style.json");
        assert_eq!(write_text_export(&missing, "{}").unwrap_err(), "Could not write to the chosen folder (entity not found)");
    }

    #[test]
    fn writes_a_handoff_folder_from_the_library_only() {
        let library = tempfile::tempdir().unwrap();
        let media_dir = library.path().join("projects").join("prj_1").join("media");
        std::fs::create_dir_all(&media_dir).unwrap();
        let cam = media_dir.join("cam.mov");
        std::fs::write(&cam, b"footage").unwrap();
        std::fs::write(library.path().join("access-token"), b"secret-token").unwrap();
        std::fs::write(library.path().join("youtube-auth.json"), b"{\"refresh_token\":\"x\"}").unwrap();
        std::fs::create_dir_all(library.path().join("linked-computers")).unwrap();
        std::fs::write(library.path().join("linked-computers").join("tailscaled.state"), b"ts-key").unwrap();
        let out = tempfile::tempdir().unwrap();
        let dest = out.path().join("Interview");
        let files = vec![
            HandoffFile::Text { path: "Interview.fcpxml".into(), text: "<fcpxml/>".into() },
            HandoffFile::Copy { path: "Media/cam.mov".into(), source: cam.to_string_lossy().into_owned() },
        ];
        write_handoff_folder(&dest, &files, library.path(), false).unwrap();
        assert_eq!(std::fs::read(dest.join("Media/cam.mov")).unwrap(), b"footage");
        assert_eq!(std::fs::read_to_string(dest.join("Interview.fcpxml")).unwrap(), "<fcpxml/>");
        // Never over something already there, never from outside the library, never library secrets, never outside the folder.
        assert!(write_handoff_folder(&dest, &files, library.path(), false).is_err());
        for forbidden in [
            library.path().join("access-token"),
            library.path().join("youtube-auth.json"),
            library.path().join("linked-computers").join("tailscaled.state"),
        ] {
            let secret_copy = vec![HandoffFile::Copy { path: "Media/leak".into(), source: forbidden.to_string_lossy().into_owned() }];
            assert!(write_handoff_folder(&out.path().join("Leak"), &secret_copy, library.path(), false).is_err());
        }
        let outside = out.path().join("secret.txt");
        std::fs::write(&outside, b"no").unwrap();
        let stray = vec![HandoffFile::Copy { path: "Media/x".into(), source: outside.to_string_lossy().into_owned() }];
        assert!(write_handoff_folder(&out.path().join("Two"), &stray, library.path(), false).is_err());
        let escape = vec![HandoffFile::Text { path: "../escape.txt".into(), text: "x".into() }];
        assert!(write_handoff_folder(&out.path().join("Three"), &escape, library.path(), false).is_err());
        assert!(!out.path().join("escape.txt").exists());
        // A failed export leaves nothing behind: no folder, no hidden staging folder.
        let names: Vec<_> = std::fs::read_dir(out.path()).unwrap().map(|e| e.unwrap().file_name().into_string().unwrap()).collect();
        assert_eq!({ let mut n = names; n.sort(); n }, vec!["Interview".to_string(), "secret.txt".to_string()]);
    }

    #[test]
    fn writes_a_handoff_folder_with_allowlisted_linked_media_only() {
        let library = tempfile::tempdir().unwrap();
        let external = tempfile::tempdir().unwrap();
        let allowed = external.path().join("linked.mov");
        let forbidden = external.path().join("private.txt");
        std::fs::write(&allowed, b"linked-footage").unwrap();
        std::fs::write(&forbidden, b"nope").unwrap();
        std::fs::write(
            library.path().join("linked-media.json"),
            serde_json::to_vec(&vec![allowed.to_string_lossy().into_owned()]).unwrap(),
        ).unwrap();

        let out = tempfile::tempdir().unwrap();
        let dest = out.path().join("LinkedExport");
        let files = vec![
            HandoffFile::Text { path: "LinkedExport.fcpxml".into(), text: "<fcpxml/>".into() },
            HandoffFile::Copy { path: "Media/linked.mov".into(), source: allowed.to_string_lossy().into_owned() },
        ];
        write_handoff_folder(&dest, &files, library.path(), false).unwrap();
        assert_eq!(std::fs::read(dest.join("Media/linked.mov")).unwrap(), b"linked-footage");

        // Unlisted external files remain strictly rejected even beside an allow-listed linked file.
        let bad = vec![HandoffFile::Copy { path: "Media/private.txt".into(), source: forbidden.to_string_lossy().into_owned() }];
        assert!(write_handoff_folder(&out.path().join("Blocked"), &bad, library.path(), false).is_err());
    }

    #[test]
    fn two_instances_keep_both_exports_and_do_not_restore_a_discarded_ticket() {
        let dir = tempfile::tempdir().unwrap();
        let record = dir.path().join("export-destinations.json");
        let first = ExportDestinations::default();
        let second = ExportDestinations::default();
        first.load(record.clone());
        second.load(record.clone());

        let keep = |app: &ExportDestinations, ticket| {
            app.change(|paths| {
                paths.insert(ticket, ExportDestination {
                    path: dir.path().join(format!("Cut{ticket}.mp4")),
                    temp: None, saver: None, kept: true,
                });
                ((), true)
            }).unwrap();
        };
        let together = std::sync::Barrier::new(2);
        std::thread::scope(|scope| {
            scope.spawn(|| { together.wait(); keep(&first, 1); });
            together.wait();
            keep(&second, 2);
        });
        let reopened = ExportDestinations::default();
        reopened.load(record.clone());
        for ticket in [1, 2] {
            assert!(reopened.paths.lock().unwrap().contains_key(&ticket));
        }
        reopened.change(|paths| { paths.remove(&1); ((), true) }).unwrap();
        keep(&first, 3);
        let reopened_again = ExportDestinations::default();
        reopened_again.load(record);
        let kept = reopened_again.paths.lock().unwrap();
        assert!(!kept.contains_key(&1));
        assert!(kept.contains_key(&2) && kept.contains_key(&3));
    }

    #[test]
    fn a_second_instance_cannot_take_over_an_active_save() {
        let dir = tempfile::tempdir().unwrap();
        let record = dir.path().join("export-destinations.json");
        let first = ExportDestinations::default();
        let second = ExportDestinations::default();
        first.load(record.clone());
        second.load(record);
        first.change(|paths| {
            paths.insert(1, ExportDestination {
                path: dir.path().join("Cut.mp4"), temp: None, saver: None, kept: true,
            });
            ((), true)
        }).unwrap();

        let a = tempfile::NamedTempFile::new_in(dir.path()).unwrap();
        let b = tempfile::NamedTempFile::new_in(dir.path()).unwrap();
        let saver = crate::host::spawn::this_scarlet();
        assert!(first.start_save(1, a.path(), saver.clone()).unwrap());
        assert_eq!(second.start_save(1, b.path(), saver.clone()).unwrap_err(), EXPORT_ALREADY_SAVING);
        second.finish_save(1, b.path(), true, true, None).unwrap();
        assert!(a.path().exists());
        first.finish_save(1, a.path(), true, false, None).unwrap();
        assert!(second.start_save(1, b.path(), saver).unwrap());
        second.finish_save(1, b.path(), true, true, None).unwrap();
        assert_eq!(first.change(|paths| (paths.contains_key(&1), false)), Ok(false));
    }

    /// Timeline and caption exports save without being kept. One that fails while the engine restarts is tried again
    /// with the same ticket.
    #[test]
    fn a_failed_save_of_a_ticket_never_kept_can_be_tried_again() {
        let dir = tempfile::tempdir().unwrap();
        let app = ExportDestinations::default();
        app.load(dir.path().join("export-destinations.json"));
        app.record_choice(1, dir.path().join("Cut.otio")).unwrap();
        let saver = crate::host::spawn::this_scarlet();
        let first = dir.path().join(".tmpFirst");
        assert!(!app.start_save(1, &first, saver.clone()).unwrap());
        app.finish_save(1, &first, false, false, None).unwrap();
        assert_eq!(app.path_for(1), Ok(dir.path().join("Cut.otio")));
        // The retry saves, and then the ticket is spent.
        let second = dir.path().join(".tmpSecond");
        assert!(!app.start_save(1, &second, saver).unwrap());
        app.finish_save(1, &second, false, true, None).unwrap();
        assert_eq!(app.path_for(1).unwrap_err(), "Export destination expired");
    }

    #[test]
    fn keeps_an_exports_destination_across_a_restart_and_removes_a_killed_saves_partial_file() {
        let dir = tempfile::tempdir().unwrap();
        let record = dir.path().join("export-destinations.json");
        let chosen = dir.path().join("Cut.mp4");
        let partial = dir.path().join(".tmpAbC123");
        let unrelated = dir.path().join("notes.txt");
        std::fs::write(&partial, "partial").unwrap();
        std::fs::write(&unrelated, "keep").unwrap();

        let first = ExportDestinations::default();
        first.load(record.clone());
        first.change(|paths| {
            paths.insert(1, ExportDestination { path: chosen.clone(), temp: Some(partial.clone()), saver: None, kept: true });
            paths.insert(2, ExportDestination { path: dir.path().join("Other.mp4"), temp: Some(unrelated.clone()), saver: None, kept: true });
            paths.insert(3, ExportDestination { path: dir.path().join("Unused.mp4"), temp: None, saver: None, kept: false });
            ((), true)
        }).unwrap();

        let next = ExportDestinations::default();
        next.load(record.clone());
        let paths = next.paths.lock().unwrap();
        assert_eq!(paths.get(&1).map(|d| d.path.clone()), Some(chosen));
        assert!(paths.get(&1).unwrap().temp.is_none());
        assert!(paths.contains_key(&2));
        assert!(!paths.contains_key(&3), "a destination no export took is forgotten");
        assert!(!partial.exists());
        assert!(unrelated.exists(), "only this app's temporary files are removed");
    }

    #[test]
    fn writes_demo_caption_and_timeline_data_urls() {
        let json = demo_data_url_bytes("data:application/json;charset=utf-8,%7B%22ok%22%3Atrue%7D").unwrap().unwrap();
        assert_eq!(json, br#"{"ok":true}"#);
        let srt = demo_data_url_bytes("data:text/plain;charset=utf-8,1%0A00%3A00%3A00%2C200%20--%3E%2000%3A00%3A02%2C400%0AWelcome%20back%0A").unwrap().unwrap();
        assert!(String::from_utf8(srt).unwrap().contains("Welcome back"));
        let vtt = demo_data_url_bytes("data:text/vtt;charset=utf-8,WEBVTT%0A%0A00%3A00%3A00.200%20--%3E%2000%3A00%3A02.400%0AWelcome%20back%0A").unwrap().unwrap();
        assert!(String::from_utf8(vtt).unwrap().starts_with("WEBVTT"));
        assert!(demo_data_url_bytes("/sample.mp4").unwrap().is_none());
        assert_eq!(demo_data_url_bytes("data:application/json;charset=utf-8,not-json").unwrap_err(), "Invalid timeline");
    }

    #[test]
    fn saves_only_files_of_the_running_engine() {
        let engine = "http://127.0.0.1:51234";
        let ok = engine_file(engine, "http://127.0.0.1:51234/api/projects/prj_1/export/final.mp4?token=t").unwrap();
        assert_eq!(ok.path(), "/api/projects/prj_1/export/final.mp4");
        // Another port, host or scheme is another origin, however alike it looks.
        for other in [
            "http://127.0.0.1:51235/api/x",
            "http://localhost:51234/api/x",
            "https://127.0.0.1:51234/api/x",
            "http://127.0.0.1.example.com:51234/api/x",
            "http://127.0.0.1:51234@example.com/api/x",
            "file:///api/x",
        ] {
            assert_eq!(engine_file(engine, other).unwrap_err(), "Only files from the Scarlet engine can be saved", "{other}");
        }
        // The engine's own address with credentials in it, or a path outside its API. A dot segment is resolved
        // before the check, so it can't climb out of /api/.
        for inside in ["http://user@127.0.0.1:51234/api/x", "http://user:pw@127.0.0.1:51234/api/x", "http://127.0.0.1:51234/", "http://127.0.0.1:51234/apix", "http://127.0.0.1:51234/api/../secret"] {
            assert_eq!(engine_file(engine, inside).unwrap_err(), "Only files from the Scarlet engine can be saved", "{inside}");
        }
        assert_eq!(engine_file(engine, "/api/x").unwrap_err(), "Invalid export address");
        assert_eq!(engine_file("not an address", "http://127.0.0.1:51234/api/x").unwrap_err(), "Invalid engine address");
    }

    #[test]
    fn starts_with_no_exports_when_its_record_is_missing_or_damaged() {
        crate::util::test_log::capture();
        let dir = tempfile::tempdir().unwrap();
        // First launch: no record, nothing to say.
        let missing = dir.path().join("first-launch").join("export-destinations.json");
        let fresh = ExportDestinations::default();
        fresh.load(missing.clone());
        assert!(fresh.paths.lock().unwrap().is_empty());
        assert!(crate::util::test_log::find(&["export destinations in", "first-launch"]).is_none());
        // The record is written from then on, in a folder made for it.
        assert_eq!(std::fs::read_to_string(&missing).unwrap(), "{}");

        // Cut off mid-write by a crash: the exports it listed are forgotten, and the log says so.
        let damaged = dir.path().join("damaged-export-destinations.json");
        std::fs::write(&damaged, "{\"1\":{\"path\":\"/Users/me/Cut.mp").unwrap();
        let next = ExportDestinations::default();
        next.load(damaged.clone());
        assert!(next.paths.lock().unwrap().is_empty());
        let (level, _) = crate::util::test_log::find(&["export destinations in", "damaged-export-destinations.json", "unreadable"]).expect("the damaged record was not logged");
        assert_eq!(level, log::Level::Warn);
        // It is usable again at once: a destination an export takes is recorded over the damage.
        next.change(|paths| {
            paths.insert(7, ExportDestination { path: dir.path().join("Cut.mp4"), temp: None, saver: None, kept: true });
            ((), true)
        }).unwrap();
        let again = ExportDestinations::default();
        again.load(damaged);
        assert!(again.paths.lock().unwrap().contains_key(&7));
    }

    /// Whether another Scarlet is still saving is asked of the system, which can take a second on Windows. Nothing is
    /// locked meanwhile: not this process's destinations, and not the record other Scarlets share.
    #[test]
    fn asks_whether_another_save_is_under_way_with_nothing_locked() {
        let dir = tempfile::tempdir().unwrap();
        let record = dir.path().join("export-destinations.json");
        let partial = dir.path().join(".tmpOther");
        std::fs::write(&partial, "partial").unwrap();
        let other: Saver = (1, "another Scarlet".into());
        let saved = serde_json::json!({ "1": { "path": dir.path().join("Cut.mp4"), "temp": partial, "saver": other } });
        std::fs::write(&record, saved.to_string()).unwrap();
        let app = ExportDestinations::default();
        let unlocked = |gone: bool| {
            let shared = OpenOptions::new().read(true).write(true).open(record.with_extension("lock")).unwrap();
            let free = app.paths.try_lock().is_ok() && shared.try_lock().is_ok();
            assert!(free, "the destinations were locked while a process was looked up");
            !gone
        };
        // At launch the other Scarlet is still open: its partial file is left.
        app.load_with(record.clone(), |_| unlocked(false));
        assert!(partial.exists());
        // While it is open, a save can't take the destination.
        let mine = dir.path().join(".tmpMine");
        assert_eq!(app.start_save_with(1, &mine, (2, "this Scarlet".into()), |_| unlocked(false)).unwrap_err(), EXPORT_ALREADY_SAVING);
        // Once it has quit, its partial file goes and this save takes the destination.
        assert!(app.start_save_with(1, &mine, (2, "this Scarlet".into()), |_| unlocked(true)).unwrap());
        assert!(!partial.exists());
        let kept: serde_json::Value = serde_json::from_slice(&std::fs::read(&record).unwrap()).unwrap();
        assert_eq!(kept["1"]["saver"], serde_json::json!([2, "this Scarlet"]));
    }

    /// A save another Scarlet claimed while this one asked about the save before it is a new save, asked about in turn.
    #[test]
    fn asks_again_about_a_save_claimed_while_it_asked() {
        let dir = tempfile::tempdir().unwrap();
        let record = dir.path().join("export-destinations.json");
        let (app, other) = (ExportDestinations::default(), ExportDestinations::default());
        app.load(record.clone());
        other.load(record);
        app.change(|paths| {
            paths.insert(1, ExportDestination { path: dir.path().join("Cut.mp4"), temp: None, saver: Some((1, "quit".into())), kept: true });
            ((), true)
        }).unwrap();
        let asked = std::cell::RefCell::new(Vec::new());
        let result = app.start_save_with(1, &dir.path().join(".tmpMine"), (3, "this Scarlet".into()), |saver| {
            asked.borrow_mut().push(saver.1.clone());
            if saver.1 == "quit" {
                other.change(|paths| { paths.get_mut(&1).unwrap().saver = Some((2, "open".into())); ((), true) }).unwrap();
                return false;
            }
            true
        });
        assert_eq!(result.unwrap_err(), EXPORT_ALREADY_SAVING);
        assert_eq!(*asked.borrow(), ["quit", "open"]);
    }

    #[test]
    fn carries_on_when_its_record_is_damaged_while_it_runs() {
        crate::util::test_log::capture();
        let dir = tempfile::tempdir().unwrap();
        let record = dir.path().join("damaged-later-export-destinations.json");
        let app = ExportDestinations::default();
        app.load(record.clone());
        std::fs::write(&record, "{\"1\":{\"path\":\"/Users/me/Cut.mp").unwrap();
        // Every export command goes on working, as it does when the record is damaged before launch, and the log says so.
        app.change(|paths| {
            paths.insert(7, ExportDestination { path: dir.path().join("Cut.mp4"), temp: None, saver: None, kept: true });
            ((), true)
        }).unwrap();
        let (level, _) = crate::util::test_log::find(&["export destinations in", "damaged-later-export-destinations.json", "unreadable"]).expect("the damaged record was not logged");
        assert_eq!(level, log::Level::Warn);
        let again = ExportDestinations::default();
        again.load(record);
        assert!(again.paths.lock().unwrap().contains_key(&7));
    }

    #[test]
    fn never_removes_a_recorded_partial_file_that_is_not_its_own() {
        let dir = tempfile::tempdir().unwrap();
        let elsewhere = tempfile::tempdir().unwrap();
        let record = dir.path().join("export-destinations.json");
        // A record that was tampered with names a file in another folder, and one beside the destination that
        // this app would never have named.
        let other_folder = elsewhere.path().join(".tmpAbC123");
        let other_name = dir.path().join("Cut-final.mp4");
        std::fs::write(&other_folder, "theirs").unwrap();
        std::fs::write(&other_name, "theirs").unwrap();
        let saved = serde_json::json!({
            "1": { "path": dir.path().join("Cut.mp4"), "temp": other_folder },
            "2": { "path": dir.path().join("Cut.mp4"), "temp": other_name },
        });
        std::fs::write(&record, saved.to_string()).unwrap();
        let loaded = ExportDestinations::default();
        loaded.load(record);
        assert!(other_folder.exists() && other_name.exists());
        assert_eq!(loaded.paths.lock().unwrap().len(), 2);
    }

    #[test]
    fn leaves_the_partial_file_of_a_save_another_open_scarlet_has_under_way() {
        let dir = tempfile::tempdir().unwrap();
        let record = dir.path().join("export-destinations.json");
        let (saving, killed) = (dir.path().join(".tmpSaving"), dir.path().join(".tmpKilled"));
        std::fs::write(&saving, "partial").unwrap();
        std::fs::write(&killed, "partial").unwrap();
        // The installed app and a development preview share this record. One save is under way in a Scarlet that
        // is still open, which this process stands in for. The other was cut short when its Scarlet was killed,
        // and its process id has since gone to a process started at another time.
        let (pid, open) = crate::host::spawn::this_scarlet();
        let gone = format!("{}\nMon Jan  1 00:00:00 2001", open.lines().next().unwrap());
        let saved = serde_json::json!({
            "1": { "path": dir.path().join("Cut.mp4"), "temp": saving, "saver": [pid, open] },
            "2": { "path": dir.path().join("Other.mp4"), "temp": killed, "saver": [pid, gone] },
        });
        std::fs::write(&record, saved.to_string()).unwrap();

        let second = ExportDestinations::default();
        second.load(record.clone());
        assert!(saving.exists(), "the partial file of a save still under way was removed");
        assert!(!killed.exists());
        // Both destinations are taken up: the window lets go of an export whose destination has expired.
        assert_eq!(second.paths.lock().unwrap().len(), 2);
        // The record still says who is writing the partial file, for the launch after this one.
        let kept: serde_json::Value = serde_json::from_slice(&std::fs::read(&record).unwrap()).unwrap();
        assert_eq!((&kept["1"]["temp"], &kept["1"]["saver"]), (&saved["1"]["temp"], &saved["1"]["saver"]));
        assert!(kept["2"].get("temp").is_none() && kept["2"].get("saver").is_none());
    }

    async fn export_request(socket: &mut tokio::net::TcpStream) -> String {
        use tokio::io::AsyncReadExt;
        let (mut req, mut len) = ([0u8; 2048], 0);
        while !req[..len].windows(4).any(|w| w == b"\r\n\r\n") {
            let n = socket.read(&mut req[len..]).await.unwrap();
            assert_ne!(n, 0, "incomplete request");
            len += n;
        }
        let head = String::from_utf8_lossy(&req[..len]).to_lowercase();
        assert!(head.contains("\r\nx-scarlet-download: 1\r\n"));
        assert!(head.contains("\r\nx-scarlet-request-id: "));
        head
    }

    async fn serve_export<Fut: std::future::Future<Output = ()> + Send>(
        content_length: usize,
        body: impl FnOnce(tokio::net::TcpStream) -> Fut + Send + 'static,
    ) -> (String, tokio::task::JoinHandle<()>) {
        use tokio::io::AsyncWriteExt;
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}/api/renders/rnd_000000000001/file", listener.local_addr().unwrap());
        let server = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            export_request(&mut socket).await;
            socket.write_all(format!("HTTP/1.1 200 OK\r\nContent-Length: {content_length}\r\n\r\n").as_bytes()).await.unwrap();
            body(socket).await;
        });
        (url, server)
    }

    #[tokio::test]
    async fn get_file_reports_progress_cancels_a_blocked_read_and_only_replaces_on_success() {
        use tokio::io::AsyncWriteExt;
        let folder = tempfile::tempdir().unwrap();
        let path = folder.path().join("Cut.mp4");
        fs::write(&path, "original").unwrap();
        let destinations = ExportDestinations::default();
        destinations.record_choice(1, path.clone()).unwrap();
        let (url, server) = serve_export(8192, |mut socket| async move {
            socket.write_all(&[7; 4096]).await.unwrap();
            std::future::pending::<()>().await;
        }).await;
        let linked = url.replace("/api/renders/rnd_000000000001/file",
            "/api/devices/to/11111111-1111-4111-8111-111111111111/api/exports/22222222-2222-4222-8222-222222222222/file");
        let mut reports = Vec::new();
        let copy = get_video_export(&destinations, 1, &url, &linked, |event| {
            reports.push((event.bytes, event.total));
            if event.bytes > 0 { destinations.discard(1).unwrap(); }
        });
        let result = tokio::time::timeout(Duration::from_secs(3), copy).await.expect("cancel must interrupt the read");
        server.abort();
        assert!(result.is_err());
        assert!(reports.iter().any(|&(bytes, total)| bytes > 0 && bytes <= 4096 && total == Some(8192)));
        assert_eq!(fs::read(&path).unwrap(), b"original");
        assert_eq!(fs::read_dir(folder.path()).unwrap().count(), 1);
        assert!(destinations.path_for(1).is_err());

        destinations.record_choice(2, path.clone()).unwrap();
        let (url, server) = serve_export(6, |mut socket| async move { socket.write_all(b"copied").await.unwrap(); }).await;
        let saved = get_video_export(&destinations, 2, &url, &url, |ev| reports.push((ev.bytes, ev.total))).await.unwrap();
        server.await.unwrap();
        assert_eq!(reports.last(), Some(&(6, Some(6))));
        assert_eq!(saved, path.to_string_lossy());
        assert_eq!(fs::read(&path).unwrap(), b"copied");
        assert_eq!(fs::read_dir(folder.path()).unwrap().count(), 1);
        assert!(destinations.path_for(2).is_err());
    }

    #[tokio::test]
    async fn get_file_rejects_foreign_urls_kept_tickets_and_incomplete_transfers() {
        use tokio::io::AsyncWriteExt;
        let folder = tempfile::tempdir().unwrap();
        let path = folder.path().join("Final.mp4");
        fs::write(&path, "original").unwrap();
        let destinations = ExportDestinations::default();
        destinations.record_choice(1, path.clone()).unwrap();
        destinations.keep(1).unwrap();
        let (url, server) = serve_export(12, |mut socket| async move { socket.write_all(b"short").await.unwrap(); }).await;
        assert!(get_video_export(&destinations, 1, &url, &url, |_| {}).await.is_err());
        assert_eq!(destinations.path_for(1).unwrap(), path);
        destinations.record_choice(2, path.clone()).unwrap();
        assert!(get_video_export(&destinations, 2, &url, "https://example.invalid/api/exports/foreign/file", |_| {}).await.is_err());
        assert!(get_video_export(&destinations, 2, &url, &url, |_| {}).await.is_err());
        server.await.unwrap();
        destinations.record_choice(3, path.clone()).unwrap();
        let (url, server) = serve_export(0, |_| async {}).await;
        assert!(get_video_export(&destinations, 3, &url, &url, |_| {}).await.is_err());
        server.await.unwrap();
        assert_eq!(fs::read(&path).unwrap(), b"original");
        assert_eq!(fs::read_dir(folder.path()).unwrap().count(), 1);
    }

    /// What the save's download wrote, and where it stood when it ended.
    async fn download_export(url: &str, idle: Duration) -> (Result<(), String>, Vec<u8>, ExportTransfer) {
        let mut transfer = ExportTransfer { request: uuid::Uuid::nil(), stage: "connect", status: 0, bytes: 0, render: None };
        let mut body = Vec::new();
        let saved = tokio::time::timeout(Duration::from_secs(5), transfer.copy_file(url.parse().unwrap(), idle, &mut body, |_| {}))
            .await.expect("export download hung past timeout");
        (saved, body, transfer)
    }

    #[tokio::test]
    async fn a_stalled_export_download_times_out_with_a_retryable_error() {
        use tokio::io::AsyncWriteExt;
        let (url, server) = serve_export(8192, |mut socket| async move {
            socket.write_all(&[b'a'; 4096]).await.unwrap();
            std::future::pending::<()>().await;
        }).await;

        let (saved, body, transfer) = download_export(&url, Duration::from_millis(300)).await;
        server.abort();
        // One plain sentence, which the editor reads if the save never gets through, not the HTTP library's own words.
        assert_eq!(saved, Err("The export stopped arriving from the engine.".into()));
        // The window saves again on those words: they are among what it takes for an engine that went away.
        let window = std::fs::read_to_string(Path::new(env!("CARGO_MANIFEST_DIR")).join("../../web/src/lib/exportJobs.ts")).unwrap();
        let retried = window.lines().find(|line| line.starts_with("const ENGINE_WENT")).unwrap();
        assert!(retried.contains(&regex::escape(EXPORT_STOPPED_ARRIVING)), "{retried}");
        assert_eq!((body.len(), transfer.bytes, transfer.stage, transfer.status), (4096, 4096, "read", 200));
    }

    #[tokio::test]
    async fn a_file_the_engine_refuses_as_too_large_says_why_in_its_own_words() {
        use tokio::io::AsyncWriteExt;
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}/api/kits/export?name=Matt", listener.local_addr().unwrap());
        let server = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            export_request(&mut socket).await;
            let body = r#"{"error":{"code":"kit_too_large","message":"A kit can be up to 4 GB. Leave out some of the larger files."}}"#;
            socket.write_all(format!("HTTP/1.1 413 Payload Too Large\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{body}", body.len()).as_bytes()).await.unwrap();
        });

        let (saved, body, transfer) = download_export(&url, Duration::from_secs(2)).await;
        server.await.unwrap();
        assert_eq!(saved, Err("A kit can be up to 4 GB. Leave out some of the larger files.".into()));
        assert_eq!((body.len(), transfer.status), (0, 413));
    }

    #[tokio::test]
    async fn an_engine_that_never_answers_times_out_with_a_retryable_error() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}/api/renders/rnd_000000000001/file", listener.local_addr().unwrap());
        let server = tokio::spawn(async move {
            let _held = listener.accept().await.unwrap();
            std::future::pending::<()>().await;
        });

        let (saved, _, transfer) = download_export(&url, Duration::from_millis(300)).await;
        server.abort();
        assert_eq!(saved, Err("error sending request".into()));
        assert_eq!(transfer.status, 0);
    }

    #[tokio::test]
    async fn an_active_slow_export_download_finishes_past_the_idle_limit() {
        use tokio::io::AsyncWriteExt;
        let (url, server) = serve_export(6 * 1024, |mut socket| async move {
            for i in 0..6u8 {
                if i > 0 { tokio::time::sleep(Duration::from_millis(150)).await; }
                socket.write_all(&[b'a' + i; 1024]).await.unwrap();
            }
        }).await;

        let idle = Duration::from_millis(400);
        let started = std::time::Instant::now();
        let (saved, body, transfer) = download_export(&url, idle).await;
        server.await.unwrap();
        assert!(started.elapsed() > idle);
        assert_eq!(saved, Ok(()));
        assert_eq!(body, (0..6u8).flat_map(|i| [b'a' + i; 1024]).collect::<Vec<_>>());
        assert_eq!(transfer.bytes, 6 * 1024);
    }

    #[tokio::test]
    async fn resumes_a_partial_export_download_with_http_range_and_handles_416_at_end() {
        use tokio::io::AsyncWriteExt;
        let payload: Vec<u8> = (0..8192u32).map(|i| (i % 251) as u8).collect();
        let seen_ranges = std::sync::Arc::new(std::sync::Mutex::new(Vec::<String>::new()));
        let seen_clone = seen_ranges.clone();
        let data = payload.clone();
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}/api/renders/rnd_000000000002/file", listener.local_addr().unwrap());
        let server = tokio::spawn(async move {
            for _ in 0..2 {
                let (mut socket, _) = listener.accept().await.unwrap();
                let head = export_request(&mut socket).await;
                let range = head.lines().find_map(|l| l.strip_prefix("range:")).map(|v| v.trim().to_string()).unwrap_or_default();
                seen_clone.lock().unwrap().push(range.clone());
                if let Some(offset) = range.strip_prefix("bytes=").and_then(|s| s.strip_suffix('-')).and_then(|s| s.parse::<usize>().ok()) {
                    if offset >= data.len() {
                        let resp = format!("HTTP/1.1 416 Range Not Satisfiable\r\nContent-Range: bytes */{}\r\nContent-Length: 0\r\n\r\n", data.len());
                        socket.write_all(resp.as_bytes()).await.unwrap();
                    } else {
                        let rest = &data[offset..];
                        let resp = format!("HTTP/1.1 206 Partial Content\r\nContent-Range: bytes {}-{}/{}\r\nContent-Length: {}\r\n\r\n", offset, data.len() - 1, data.len(), rest.len());
                        socket.write_all(resp.as_bytes()).await.unwrap();
                        socket.write_all(rest).await.unwrap();
                    }
                }
            }
        });

        let dir = tempfile::tempdir().unwrap();
        let partial = dir.path().join(".tmpResume");
        std::fs::write(&partial, &payload[..3000]).unwrap();
        let std_file = OpenOptions::new().read(true).write(true).open(&partial).unwrap();
        let mut writer = tokio::io::BufWriter::new(tokio::fs::File::from_std(std_file));
        let mut transfer = ExportTransfer { request: uuid::Uuid::nil(), stage: "connect", status: 0, bytes: 0, render: None };
        transfer.save_file(url.parse().unwrap(), Duration::from_secs(2), &mut writer, 3000).await.unwrap();
        writer.flush().await.unwrap();
        assert_eq!(std::fs::read(&partial).unwrap(), payload);
        assert_eq!(transfer.bytes, payload.len() as u64);

        // If already complete on disk, HTTP 416 with matching total treats the transfer as done.
        let mut transfer2 = ExportTransfer { request: uuid::Uuid::nil(), stage: "connect", status: 0, bytes: 0, render: None };
        transfer2.save_file(url.parse().unwrap(), Duration::from_secs(2), &mut writer, payload.len() as u64).await.unwrap();
        assert_eq!(transfer2.bytes, payload.len() as u64);
        server.await.unwrap();
        assert_eq!(*seen_ranges.lock().unwrap(), vec!["bytes=3000-".to_string(), format!("bytes={}-", payload.len())]);
    }

    #[tokio::test]
    async fn restarts_a_save_cleanly_when_the_engine_ignores_or_cannot_match_the_range() {
        use tokio::io::AsyncWriteExt;
        for first in [None, Some("206 Partial Content\r\nContent-Range: bytes 0-2/8"), Some("416 Range Not Satisfiable\r\nContent-Range: bytes */3")] {
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let url = format!("http://{}/api/file", listener.local_addr().unwrap());
            let server = tokio::spawn(async move {
                let (mut socket, _) = listener.accept().await.unwrap();
                let head = export_request(&mut socket).await;
                assert!(head.contains("\r\nrange: bytes=8-\r\n"));
                if let Some(status) = first {
                    socket.write_all(format!("HTTP/1.1 {status}\r\nConnection: close\r\nContent-Length: 3\r\n\r\nbad").as_bytes()).await.unwrap();
                    drop(socket);
                    (socket, _) = listener.accept().await.unwrap();
                    assert!(!export_request(&mut socket).await.contains("\r\nrange:"));
                }
                socket.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 3\r\n\r\nnew").await.unwrap();
            });

            let partial = tempfile::NamedTempFile::new().unwrap();
            fs::write(partial.path(), b"old-data").unwrap();
            let mut writer = tokio::io::BufWriter::new(tokio::fs::File::from_std(partial.reopen().unwrap()));
            let mut transfer = ExportTransfer { request: uuid::Uuid::nil(), stage: "connect", status: 0, bytes: 0, render: None };
            transfer.save_file(url.parse().unwrap(), Duration::from_secs(2), &mut writer, 8).await.unwrap();
            writer.flush().await.unwrap();
            server.await.unwrap();
            assert_eq!(fs::read(partial.path()).unwrap(), b"new");
            assert_eq!((transfer.status, transfer.bytes), (200, 3));
        }
    }

    #[tokio::test]
    async fn a_fresh_copy_never_accepts_an_unsolicited_partial_response() {
        use tokio::io::AsyncWriteExt;
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}/api/file", listener.local_addr().unwrap());
        let server = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            assert!(!export_request(&mut socket).await.contains("\r\nrange:"));
            socket.write_all(b"HTTP/1.1 206 Partial Content\r\nContent-Range: bytes 0-2/9\r\nContent-Length: 3\r\n\r\nbad").await.unwrap();
        });
        let (result, body, transfer) = download_export(&url, Duration::from_secs(2)).await;
        server.await.unwrap();
        assert!(result.is_err());
        assert!(body.is_empty());
        assert_eq!((transfer.status, transfer.bytes), (206, 0));
    }
}
