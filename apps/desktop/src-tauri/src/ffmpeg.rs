//! Checksum-verified in-app installation of FFmpeg and FFprobe so editors never need to open a terminal.
//! Public installers do not bundle FFmpeg; instead Scarlet downloads the same pinned upstream archives
//! used by `scripts/Install-Scarlet-FFmpeg-macOS.sh` and `scripts/fetch-ffmpeg.mjs` into `~/.local/bin`.

use std::io::Write;
use std::path::{Path, PathBuf};
use std::time::Duration;

use sha2::{Digest, Sha256};
use tokio::sync::Mutex;

use crate::host::spawn::find_on_path;
use crate::util::child_env;

#[derive(Debug, Clone, Copy)]
struct PinnedArchive {
    url: &'static str,
    mirror: Option<&'static str>,
    sha256: &'static str,
}

const MACOS_ARM64_ARCHIVES: &[PinnedArchive] = &[
    PinnedArchive {
        url: "https://ffmpeg.martin-riedl.de/download/macos/arm64/1789931890_9.0.2/ffmpeg.zip",
        mirror: None,
        sha256: "c8ed4c4e6978a03c485edbfe4e0a5dc2380f8a30bba5150531b31b094492d924",
    },
    PinnedArchive {
        url: "https://ffmpeg.martin-riedl.de/download/macos/arm64/1789931890_9.0.2/ffprobe.zip",
        mirror: None,
        sha256: "fcbe839537485eaee7a7a8bc5cbc0f90d53617e80943e8a5b2e31cb851197ea6",
    },
];

const MACOS_X86_64_ARCHIVES: &[PinnedArchive] = &[
    PinnedArchive {
        url: "https://ffmpeg.martin-riedl.de/download/macos/amd64/1789931006_9.0.2/ffmpeg.zip",
        mirror: None,
        sha256: "7c6b4125b191cbf773832dc51f424cf2b6bb7da43007d1e066f95909e47cacd4",
    },
    PinnedArchive {
        url: "https://ffmpeg.martin-riedl.de/download/macos/amd64/1789931006_9.0.2/ffprobe.zip",
        mirror: None,
        sha256: "2322438ed2f6319a691291b247d09c69dcaa3a982460d1f269a7e1af335cfdfd",
    },
];

const WINDOWS_X86_64_ARCHIVES: &[PinnedArchive] = &[PinnedArchive {
    url: "https://www.gyan.dev/ffmpeg/builds/packages/ffmpeg-9.0.2-essentials_build.zip",
    mirror: Some("https://github.com/GyanD/codexffmpeg/releases/download/9.0.2/ffmpeg-9.0.2-essentials_build.zip"),
    sha256: "60f467265b1e312373dbcd92200c2618a74850f98d3d078e94296bb3fa2047ba",
}];

static INSTALL_LOCK: Mutex<()> = Mutex::const_new(());

fn platform_archives() -> Option<&'static [PinnedArchive]> {
    match (std::env::consts::OS, std::env::consts::ARCH) {
        ("macos", "aarch64") => Some(MACOS_ARM64_ARCHIVES),
        ("macos", "x86_64") => Some(MACOS_X86_64_ARCHIVES),
        ("windows", "x86_64") => Some(WINDOWS_X86_64_ARCHIVES),
        _ => None,
    }
}

pub fn install_dir(home: &Path) -> PathBuf {
    home.join(".local").join("bin")
}

fn exe_name(tool: &str) -> String {
    if cfg!(windows) {
        format!("{tool}.exe")
    } else {
        tool.to_string()
    }
}

fn is_usable_file(path: &Path) -> bool {
    let Ok(meta) = std::fs::metadata(path) else {
        return false;
    };
    if !meta.is_file() || meta.len() == 0 {
        return false;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if meta.permissions().mode() & 0o111 == 0 {
            return false;
        }
    }
    true
}

pub fn find_tool(tool: &str, home: &Path, resources: Option<&Path>) -> Option<PathBuf> {
    let file = exe_name(tool);
    // 1. Explicit environment override
    let env_keys = match tool {
        "ffmpeg" => ["SCARLET_FFMPEG", "FFMPEG_PATH"],
        "ffprobe" => ["SCARLET_FFPROBE", "FFPROBE_PATH"],
        _ => ["", ""],
    };
    for key in env_keys {
        if key.is_empty() {
            continue;
        }
        if let Ok(val) = std::env::var(key) {
            let p = PathBuf::from(val);
            if is_usable_file(&p) {
                return Some(p);
            }
        }
    }
    // 2. Bundled dev/local tools in resource_dir/bin
    if let Some(res) = resources {
        let candidate = res.join("bin").join(&file);
        if is_usable_file(&candidate) {
            return Some(candidate);
        }
    }
    // 3. Scarlet's own in-app install directory (~/.local/bin)
    let local = install_dir(home).join(&file);
    if is_usable_file(&local) {
        return Some(local);
    }
    // 4. Anything already installed on the user's augmented PATH
    let env = child_env(home);
    find_on_path(tool, &env)
        .map(PathBuf::from)
        .filter(|p| is_usable_file(p))
}

#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FfmpegStatus {
    pub installed: bool,
    pub can_install: bool,
}

/// Whether an FFprobe accepts the options the engine opens every file with. Copies from before FFmpeg 3.0 (2016)
/// don't, and fail every import with "Failed to set value 'file' for option 'protocol_whitelist': Option not found"
/// (an editor's Windows PC on 2026-12-01: FFmpeg 8.1, and an old FFprobe earlier on PATH). Such a copy counts as
/// missing, so Install FFmpeg shows and puts a working pair in `~/.local/bin`, which the engine looks in first.
fn opens_local_media(path: &Path) -> bool {
    let mut cmd = std::process::Command::new(path);
    cmd.args(["-hide_banner", "-loglevel", "error", "-protocol_whitelist", "file", "-format_whitelist", "mov,mp4", "-version"])
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(crate::util::CREATE_NO_WINDOW);
    }
    cmd.status().is_ok_and(|status| status.success())
}

/// Runs the FFprobe it finds, so call it off the async runtime (`ffmpeg_status` uses `spawn_blocking`).
pub fn status(home: &Path, resources: Option<&Path>) -> FfmpegStatus {
    let ffmpeg_path = find_tool("ffmpeg", home, resources);
    let found = find_tool("ffprobe", home, resources);
    // The engine looks beside the FFmpeg it uses first, and passes over an FFprobe that is too old.
    let ffprobe_works = found.as_deref().is_some_and(opens_local_media)
        || ffmpeg_path.as_deref().and_then(Path::parent)
            .map(|dir| dir.join(exe_name("ffprobe")))
            .is_some_and(|p| is_usable_file(&p) && opens_local_media(&p));
    if !ffprobe_works {
        if let Some(old) = found {
            log::warn!("FFprobe at {} is too old to open videos; offering to install FFmpeg", old.display());
        }
    }
    FfmpegStatus {
        installed: ffmpeg_path.is_some() && ffprobe_works,
        can_install: platform_archives().is_some(),
    }
}

fn sha256_hex(bytes: &[u8]) -> String {
    let digest = Sha256::digest(bytes);
    let mut out = String::with_capacity(digest.len() * 2);
    for b in digest {
        use std::fmt::Write;
        let _ = write!(&mut out, "{b:02x}");
    }
    out
}

fn verify_sha256(bytes: &[u8], expected: &str) -> Result<(), String> {
    let actual = sha256_hex(bytes);
    if actual != expected {
        return Err(format!("FFmpeg download checksum did not match (got {actual})."));
    }
    Ok(())
}

fn find_file_recursive(dir: &Path, target_name: &str) -> Option<PathBuf> {
    let entries = std::fs::read_dir(dir).ok()?;
    for entry in entries.flatten() {
        let path = entry.path();
        if path.is_dir() {
            if let Some(hit) = find_file_recursive(&path, target_name) {
                return Some(hit);
            }
        } else if path.file_name().and_then(|n| n.to_str()) == Some(target_name) {
            return Some(path);
        }
    }
    None
}

async fn extract_zip(archive: &Path, dest: &Path) -> Result<(), String> {
    tokio::fs::create_dir_all(dest)
        .await
        .map_err(|e| format!("Could not prepare temporary FFmpeg folder: {e}"))?;
    let mut cmd = if cfg!(windows) {
        let mut c = tokio::process::Command::new("tar.exe");
        c.args(["-xf"]).arg(archive).arg("-C").arg(dest);
        c
    } else {
        let mut c = tokio::process::Command::new("/usr/bin/unzip");
        c.args(["-q", "-o"]).arg(archive).arg("-d").arg(dest);
        c
    };
    crate::util::hide_console(&mut cmd);
    let output = cmd
        .output()
        .await
        .map_err(|e| format!("Could not unpack FFmpeg archive: {e}"))?;
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        log::warn!("ffmpeg archive extraction failed: {}", stderr.trim());
        return Err("Could not unpack the downloaded FFmpeg archive.".into());
    }
    Ok(())
}

async fn verify_executable(path: &Path) -> Result<(), String> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o755))
            .map_err(|e| format!("Could not mark {} executable: {e}", path.display()))?;
    }
    #[cfg(target_os = "macos")]
    {
        // Clearing the quarantine flag is best effort: the startup check below says whether the tool runs.
        let _ = tokio::process::Command::new("/usr/bin/xattr")
            .args(["-c"])
            .arg(path)
            .output()
            .await;
    }
    let mut cmd = tokio::process::Command::new(path);
    cmd.arg("-version");
    crate::util::hide_console(&mut cmd);
    let output = cmd
        .output()
        .await
        .map_err(|e| format!("Downloaded tool did not start: {e}"))?;
    if !output.status.success() {
        let said = crate::util::stderr_tail_line(&String::from_utf8_lossy(&output.stderr)).unwrap_or_default();
        log::warn!("downloaded {} failed its startup check ({}): {said}", path.file_name().map(|n| n.to_string_lossy()).unwrap_or_default(), output.status);
        return Err("Downloaded FFmpeg failed its startup check.".into());
    }
    Ok(())
}

/// Copy an unpacked tool next to its final place. A copy that fails part-way, on a full disk, leaves no half-written file.
async fn copy_to_staging(extracted: &Path, staging: &Path, name: &str) -> Result<(), String> {
    tokio::fs::copy(extracted, staging).await.map(|_| ()).map_err(|e| {
        let _ = std::fs::remove_file(staging);
        log::warn!("failed copying {name} to {}: {e}", staging.display());
        "Could not write FFmpeg to disk. Check your free space and permissions.".to_string()
    })
}

/// `status` on a blocking thread, since it runs FFprobe.
async fn status_off_runtime(home: &Path, resources: Option<&Path>) -> FfmpegStatus {
    let (home, resources) = (home.to_path_buf(), resources.map(Path::to_path_buf));
    tokio::task::spawn_blocking(move || status(&home, resources.as_deref()))
        .await
        .unwrap_or_else(|_| FfmpegStatus {
            installed: false,
            can_install: platform_archives().is_some(),
        })
}

fn download_client(idle: Duration) -> reqwest::ClientBuilder {
    // The Windows archive can take more than five minutes on a healthy connection.
    // Only time out a stalled transfer. Each successful read starts a fresh interval.
    reqwest::Client::builder().connect_timeout(Duration::from_secs(30)).read_timeout(idle)
}

/// Only append a response to the exact prefix we have. A mirror that ignores Range
/// sends a fresh 200 instead. The pinned hash still authenticates the entire archive.
fn resumes_at(response: &reqwest::Response, offset: usize) -> bool {
    response.headers().get(reqwest::header::CONTENT_RANGE)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.strip_prefix("bytes "))
        .and_then(|range| range.split_once('-'))
        .and_then(|(start, _)| start.parse::<usize>().ok()) == Some(offset)
}

async fn download_archive(
    client: &reqwest::Client,
    url: &str,
    mirror: Option<&str>,
    expected: &str,
) -> Result<Vec<u8>, String> {
    use reqwest::StatusCode;
    const MAX_BYTES: usize = 256 * 1024 * 1024;
    let mut bytes = Vec::new();
    let mut retry_mirror = false;
    // Keep the same retry budget. If one host is unreachable, the publisher's
    // second host serves identical bytes covered by the same SHA-256 pin.
    for (index, delay) in [0, 1, 3].into_iter().enumerate() {
        if delay > 0 {
            tokio::time::sleep(Duration::from_secs(delay)).await;
        }
        let attempt = index + 1;
        // The final attempt stays on the mirror only if it served a usable
        // response. Otherwise the primary can resume its original transfer.
        let fallback = mirror.filter(|_| index == 1 || retry_mirror);
        let via = if fallback.is_some() {
            "mirror"
        } else {
            "primary"
        };
        let mut request = client.get(fallback.unwrap_or(url));
        if !bytes.is_empty() {
            request = request.header(reqwest::header::RANGE, format!("bytes={}-", bytes.len()));
        }
        let mut response = match request.send().await {
            Ok(response) => response,
            Err(e) => {
                let failure = if e.is_timeout() {
                    "timeout"
                } else if e.is_connect() {
                    "connect"
                } else {
                    "request"
                };
                log::warn!(
                    "[desktop] ffmpeg-download via={via} attempt={attempt} failure={failure}"
                );
                continue;
            }
        };
        match response.status() {
            StatusCode::OK => bytes.clear(),
            StatusCode::PARTIAL_CONTENT
                if !bytes.is_empty() && resumes_at(&response, bytes.len()) => {}
            StatusCode::PARTIAL_CONTENT | StatusCode::RANGE_NOT_SATISFIABLE => {
                log::warn!("[desktop] ffmpeg-download via={via} attempt={attempt} failure=range");
                if fallback.is_none() {
                    bytes.clear();
                }
                continue;
            }
            status => {
                log::warn!(
                    "[desktop] ffmpeg-download via={via} attempt={attempt} failure=http code={}",
                    status.as_u16()
                );
                if (index < 2 && mirror.is_some())
                    || status.is_server_error()
                    || status == StatusCode::REQUEST_TIMEOUT
                    || status == StatusCode::TOO_MANY_REQUESTS
                {
                    continue;
                }
                return Err(
                    "Could not download FFmpeg. Check your internet connection and try again."
                        .into(),
                );
            }
        }
        retry_mirror = fallback.is_some();
        let resumed = !bytes.is_empty();
        if let Some(size) = response.content_length() {
            if size > (MAX_BYTES - bytes.len()) as u64 {
                return Err("FFmpeg download was larger than expected.".into());
            }
            bytes
                .try_reserve_exact(size as usize)
                .map_err(|_| "Not enough memory to download FFmpeg.")?;
        }
        loop {
            match response.chunk().await {
                Ok(Some(chunk)) => {
                    if chunk.len() > MAX_BYTES - bytes.len() {
                        return Err("FFmpeg download was larger than expected.".into());
                    }
                    bytes.extend_from_slice(&chunk);
                }
                Err(e) => {
                    let failure = if e.is_timeout() { "timeout" } else { "read" };
                    log::warn!("[desktop] ffmpeg-download via={via} attempt={attempt} failure={failure} bytes={}", bytes.len());
                    break;
                }
                Ok(None) => match verify_sha256(&bytes, expected) {
                    Ok(()) => {
                        log::info!("[desktop] ffmpeg-download via={via} attempt={attempt} outcome=verified");
                        return Ok(bytes);
                    }
                    Err(_) if resumed => {
                        log::warn!("[desktop] ffmpeg-download via={via} attempt={attempt} failure=checksum");
                        // A damaged prefix or mismatched mirror must not poison the next attempt.
                        bytes.clear();
                        break;
                    }
                    Err(error) => {
                        log::warn!("[desktop] ffmpeg-download via={via} attempt={attempt} failure=checksum");
                        return Err(error);
                    }
                },
            }
        }
    }
    Err("FFmpeg download was interrupted. Check your connection and try again.".into())
}

/// Download, verify, unpack, and install FFmpeg and FFprobe into `~/.local/bin`.
pub async fn install(home: &Path, resources: Option<&Path>) -> Result<FfmpegStatus, String> {
    let _guard = INSTALL_LOCK.lock().await;
    let current = status_off_runtime(home, resources).await;
    if current.installed {
        return Ok(current);
    }
    let archives = platform_archives().ok_or_else(|| {
        log::warn!("cannot install ffmpeg: no download for this platform");
        "Install FFmpeg with your system’s package manager, then restart Scarlet.".to_string()
    })?;
    let started = std::time::Instant::now();

    let client = download_client(Duration::from_secs(60))
        .https_only(true)
        .build()
        .map_err(|e| {
            log::warn!("cannot install ffmpeg: HTTP client error: {e}");
            "Could not start the FFmpeg download. Check your connection and try again.".to_string()
        })?;

    let work = tempfile::Builder::new()
        .prefix("scarlet-ffmpeg-")
        .tempdir()
        .map_err(|e| format!("Could not create temporary download folder: {e}"))?;

    for (idx, archive) in archives.iter().enumerate() {
        let bytes = download_archive(&client, archive.url, archive.mirror, archive.sha256).await?;

        let zip_path = work.path().join(format!("archive-{idx}.zip"));
        let mut f = std::fs::File::create(&zip_path)
            .map_err(|e| format!("Could not save temporary FFmpeg archive: {e}"))?;
        f.write_all(&bytes)
            .map_err(|e| format!("Could not write temporary FFmpeg archive: {e}"))?;
        drop(f);

        extract_zip(&zip_path, &work.path().join(format!("extract-{idx}"))).await?;
    }

    let dest = install_dir(home);
    tokio::fs::create_dir_all(&dest).await.map_err(|e| {
        log::warn!("cannot create {}: {e}", dest.display());
        "Could not create the folder for FFmpeg. Check your folder permissions and try again.".to_string()
    })?;

    for tool in ["ffmpeg", "ffprobe"] {
        let name = exe_name(tool);
        let extracted = find_file_recursive(work.path(), &name)
            .ok_or_else(|| format!("Downloaded archive did not contain {name}."))?;
        verify_executable(&extracted).await?;
        let target = dest.join(&name);
        let staging = dest.join(format!(".{name}.scarlet-tmp"));
        copy_to_staging(&extracted, &staging, &name).await?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            if let Err(e) = std::fs::set_permissions(&staging, std::fs::Permissions::from_mode(0o755)) {
                log::warn!("could not mark {name} executable: {e}");
            }
        }
        tokio::fs::rename(&staging, &target).await.map_err(|e| {
            let _ = std::fs::remove_file(&staging);
            log::warn!("failed moving {name} into {}: {e}", target.display());
            "Could not finish installing FFmpeg. Check your folder permissions and try again.".to_string()
        })?;
        log::info!("installed {tool} to {}", target.display());
    }

    let final_status = status_off_runtime(home, resources).await;
    if !final_status.installed {
        log::warn!("FFmpeg was installed in {} but is not found afterwards", crate::util::human_duration(started.elapsed()));
        return Err("FFmpeg was installed, but Scarlet could not verify it. Restart Scarlet and try again.".into());
    }
    log::info!("FFmpeg install done in {}", crate::util::human_duration(started.elapsed()));
    Ok(final_status)
}

#[cfg(test)]
mod tests {
    use super::*;

    // Real HTTP responses exercise both slow, continuous progress and a connection cut mid-archive.
    fn server(replies: Vec<(&'static str, &'static [u8])>, drip: Duration) -> (String, std::thread::JoinHandle<Vec<String>>) {
        use std::io::{BufRead, BufReader};
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let handle = std::thread::spawn(move || {
            let mut requests = Vec::new();
            for (header, data) in replies {
                let (mut socket, _) = listener.accept().unwrap();
                let lines = BufReader::new(&socket).lines().map(Result::unwrap).take_while(|line| !line.is_empty());
                requests.push(lines.collect::<Vec<_>>().join("\n").to_ascii_lowercase());
                write!(socket, "HTTP/1.1 {header}\r\nConnection: close\r\n\r\n").unwrap();
                for byte in data {
                    if socket.write_all(&[*byte]).is_err() { break; }
                    std::thread::sleep(drip);
                }
            }
            requests
        });
        (format!("http://{addr}/test.zip"), handle)
    }

    #[tokio::test]
    async fn a_download_making_progress_can_outlast_its_read_timeout() {
        let data = b"abcdefghij";
        let (url, server) = server(vec![("200 OK\r\nContent-Length: 10", data)], Duration::from_millis(80));
        let client = download_client(Duration::from_millis(500)).no_proxy().build().unwrap();
        let bytes = download_archive(&client, &url, None, &sha256_hex(data))
            .await
            .unwrap();
        assert_eq!(bytes, data);
        assert_eq!(server.join().unwrap().len(), 1);
    }

    #[tokio::test]
    async fn interrupted_download_resumes_or_restarts_when_ranges_are_ignored() {
        for reply in [
            ("206 Partial Content\r\nContent-Length: 3\r\nContent-Range: bytes 3-5/6", &b"def"[..]),
            ("200 OK\r\nContent-Length: 6", &b"abcdef"[..]),
        ] {
            let (url, server) = server(vec![("200 OK\r\nContent-Length: 6", b"abc"), reply], Duration::ZERO);
            let client = download_client(Duration::from_secs(2)).no_proxy().build().unwrap();
            let bytes = download_archive(&client, &url, None, &sha256_hex(b"abcdef"))
                .await
                .unwrap();
            assert_eq!(bytes, b"abcdef");
            assert!(server.join().unwrap()[1].contains("range: bytes=3-"));
        }
    }

    #[tokio::test]
    async fn unreachable_source_uses_the_verified_mirror() {
        // No service is listening on this port. Retrying the same source can never succeed.
        let primary = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}/test.zip", primary.local_addr().unwrap());
        let (mirror, server) = server(
            vec![("200 OK\r\nContent-Length: 4", b"good")],
            Duration::ZERO,
        );
        drop(primary);
        let client = download_client(Duration::from_secs(2))
            .no_proxy()
            .build()
            .unwrap();
        let bytes = download_archive(&client, &url, Some(&mirror), &sha256_hex(b"good"))
            .await
            .unwrap();
        assert_eq!(bytes, b"good");
        assert_eq!(server.join().unwrap().len(), 1);
    }

    #[tokio::test]
    async fn mirror_resumes_the_same_pinned_archive() {
        let (url, primary) = server(
            vec![("200 OK\r\nContent-Length: 6", b"abc")],
            Duration::ZERO,
        );
        let (mirror, other) = server(
            vec![(
                "206 Partial Content\r\nContent-Length: 3\r\nContent-Range: bytes 3-5/6",
                b"def",
            )],
            Duration::ZERO,
        );
        let client = download_client(Duration::from_secs(2))
            .no_proxy()
            .build()
            .unwrap();
        let bytes = download_archive(&client, &url, Some(&mirror), &sha256_hex(b"abcdef"))
            .await
            .unwrap();
        assert_eq!(bytes, b"abcdef");
        assert_eq!(primary.join().unwrap().len(), 1);
        assert!(other.join().unwrap()[0].contains("range: bytes=3-"));
    }

    #[tokio::test]
    async fn blocked_mirror_returns_to_the_primary_with_the_existing_prefix() {
        let (url, primary) = server(
            vec![
                ("200 OK\r\nContent-Length: 6", b"abc"),
                (
                    "206 Partial Content\r\nContent-Length: 3\r\nContent-Range: bytes 3-5/6",
                    b"def",
                ),
            ],
            Duration::ZERO,
        );
        let (mirror, other) = server(
            vec![("403 Forbidden\r\nContent-Length: 0", b"")],
            Duration::ZERO,
        );
        let client = download_client(Duration::from_secs(2))
            .no_proxy()
            .build()
            .unwrap();
        let bytes = download_archive(&client, &url, Some(&mirror), &sha256_hex(b"abcdef"))
            .await
            .unwrap();
        assert_eq!(bytes, b"abcdef");
        assert!(primary.join().unwrap()[1].contains("range: bytes=3-"));
        assert!(other.join().unwrap()[0].contains("range: bytes=3-"));
    }

    #[tokio::test]
    async fn blocked_source_does_not_relax_the_checksum_on_the_mirror() {
        let (url, primary) = server(
            vec![("403 Forbidden\r\nContent-Length: 0", b"")],
            Duration::ZERO,
        );
        let (mirror, other) = server(
            vec![("200 OK\r\nContent-Length: 3", b"bad")],
            Duration::ZERO,
        );
        let client = download_client(Duration::from_secs(2))
            .no_proxy()
            .build()
            .unwrap();
        let error = download_archive(&client, &url, Some(&mirror), &sha256_hex(b"good"))
            .await
            .unwrap_err();
        assert!(error.contains("checksum"), "{error}");
        assert_eq!(primary.join().unwrap().len(), 1);
        assert_eq!(other.join().unwrap().len(), 1);
    }

    #[tokio::test]
    async fn rejects_bad_downloads_before_extraction() {
        let client = download_client(Duration::from_secs(2)).no_proxy().build().unwrap();
        for (header, message) in [
            ("200 OK\r\nContent-Length: 3", "checksum"),
            ("200 OK\r\nContent-Length: 999999999", "larger"),
            ("404 Not Found\r\nContent-Length: 3", "Could not download"),
        ] {
            let (url, server) = server(vec![(header, b"bad")], Duration::ZERO);
            let error = download_archive(&client, &url, None, &sha256_hex(b"good"))
                .await
                .unwrap_err();
            assert!(error.contains(message), "{error}");
            assert_eq!(server.join().unwrap().len(), 1);
        }
    }

    #[test]
    fn pinned_archives_use_https_and_valid_sha256_digests() {
        let windows = WINDOWS_X86_64_ARCHIVES[0];
        let mirror = reqwest::Url::parse(windows.mirror.unwrap()).unwrap();
        assert_eq!(mirror.scheme(), "https");
        assert_ne!(
            mirror.host_str(),
            reqwest::Url::parse(windows.url).unwrap().host_str()
        );
        for list in [MACOS_ARM64_ARCHIVES, MACOS_X86_64_ARCHIVES, WINDOWS_X86_64_ARCHIVES] {
            assert!(!list.is_empty());
            for item in list {
                assert!(item.url.starts_with("https://"), "archive URL must be HTTPS: {}", item.url);
                assert_eq!(item.sha256.len(), 64, "digest must be 64 hex chars");
                assert!(item.sha256.chars().all(|c| matches!(c, '0'..='9' | 'a'..='f')));
            }
        }
    }

    #[test]
    fn verifies_sha256_and_rejects_mismatches() {
        let payload = b"scarlet-ffmpeg-test";
        let expected = sha256_hex(payload);
        assert!(verify_sha256(payload, &expected).is_ok());
        assert!(verify_sha256(b"tampered", &expected).is_err());
    }

    #[test]
    fn finds_nested_extracted_binaries() {
        let dir = tempfile::tempdir().unwrap();
        let nested = dir.path().join("ffmpeg-9.0.2-essentials_build").join("bin");
        std::fs::create_dir_all(&nested).unwrap();
        let ff = nested.join("ffmpeg.exe");
        std::fs::write(&ff, b"binary").unwrap();
        assert_eq!(find_file_recursive(dir.path(), "ffmpeg.exe"), Some(ff));
        assert_eq!(find_file_recursive(dir.path(), "missing.exe"), None);
    }

    #[test]
    fn ignores_zero_byte_placeholders_and_detects_installed_tools() {
        let home = tempfile::tempdir().unwrap();
        let bin = install_dir(home.path());
        std::fs::create_dir_all(&bin).unwrap();
        let placeholder = bin.join(exe_name("ffmpeg"));
        std::fs::write(&placeholder, b"").unwrap();
        assert!(!is_usable_file(&placeholder));

        std::fs::write(&placeholder, b"#!/bin/sh\necho ok\n").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&placeholder, std::fs::Permissions::from_mode(0o755)).unwrap();
        }
        assert!(is_usable_file(&placeholder));
        assert_eq!(find_tool("ffmpeg", home.path(), None), Some(placeholder));
    }

    #[cfg(unix)]
    #[test]
    fn an_ffprobe_too_old_for_the_engine_counts_as_missing_unless_one_beside_ffmpeg_works() {
        use std::os::unix::fs::PermissionsExt;
        let home = tempfile::tempdir().unwrap();
        let bin = install_dir(home.path());
        std::fs::create_dir_all(&bin).unwrap();
        let write = |path: &Path, script: &str| {
            std::fs::write(path, script).unwrap();
            std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o755)).unwrap();
        };
        // What an FFprobe from before 2016 says, and the exit it fails with.
        let old = "#!/bin/sh\ncase \"$*\" in *protocol_whitelist*) echo \"Failed to set value 'file' for option 'protocol_whitelist': Option not found\" >&2; exit 1;; esac\nexit 0\n";
        write(&bin.join("ffmpeg"), "#!/bin/sh\nexit 0\n");
        write(&bin.join("ffprobe"), old);
        let found = status(home.path(), None);
        assert!(!found.installed, "an FFprobe that can't open files leaves Install FFmpeg on offer");
        assert_eq!(find_tool("ffprobe", home.path(), None), Some(bin.join("ffprobe")));

        // The old one found first elsewhere, and a working one beside FFmpeg: that's the one the engine uses.
        let resources = tempfile::tempdir().unwrap();
        let bundled = resources.path().join("bin");
        std::fs::create_dir_all(&bundled).unwrap();
        write(&bundled.join("ffprobe"), old);
        write(&bin.join("ffprobe"), "#!/bin/sh\nexit 0\n");
        let found = status(home.path(), Some(resources.path()));
        assert!(found.installed);
        assert_eq!(serde_json::to_value(found).unwrap(), serde_json::json!({ "installed": true, "canInstall": platform_archives().is_some() }));
    }

    #[tokio::test]
    async fn failed_copy_leaves_no_staging_file_behind() {
        let home = tempfile::tempdir().unwrap();
        let bin = install_dir(home.path());
        std::fs::create_dir_all(&bin).unwrap();
        let name = exe_name("ffmpeg");
        let staging = bin.join(format!(".{name}.scarlet-tmp"));
        // What a copy cut short leaves: part of the file at the staging path.
        std::fs::write(&staging, b"partial").unwrap();
        let missing = home.path().join("gone").join(&name);
        assert!(copy_to_staging(&missing, &staging, &name).await.is_err());
        assert!(!staging.exists(), "the half-written staging file should be removed");
    }
}
