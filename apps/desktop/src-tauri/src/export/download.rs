//! File transfers from the local engine. A Get file copy requires a whole response.
//! A background save can also append to a partial file after an interruption.

use super::{ExportCopyProgress, ExportTransfer};
use reqwest::{Client, Response, StatusCode, header};
use std::io;
use std::time::{Duration, Instant};
use tokio::io::{AsyncSeekExt, AsyncWrite, AsyncWriteExt, BufWriter};

const ENGINE_DOWNLOAD_CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
pub(super) const ENGINE_DOWNLOAD_IDLE_TIMEOUT: Duration = Duration::from_secs(60);
/// What a save says when the file stopped arriving part-way: the engine went quiet past the idle limit, or the
/// connection broke. The window reads the file again on these words (`ENGINE_WENT` in exportJobs.ts), and they are
/// what the editor reads if it never gets through.
pub(super) const EXPORT_STOPPED_ARRIVING: &str = "The export stopped arriving from the engine.";

/// Parse `Content-Range: bytes <start>-<end>/<total>` or `bytes */<total>`.
fn parse_content_range(header: &str) -> (Option<u64>, Option<u64>) {
    let Some(rest) = header.trim().strip_prefix("bytes ") else { return (None, None); };
    let (range_part, total_part) = match rest.split_once('/') {
        Some((r, t)) => (r.trim(), t.trim()),
        None => (rest.trim(), "*"),
    };
    let total = if total_part == "*" { None } else { total_part.parse::<u64>().ok() };
    let start = if range_part == "*" {
        None
    } else {
        range_part.split_once('-').and_then(|(s, _)| s.trim().parse::<u64>().ok())
    };
    (start, total)
}

pub(super) fn is_retryable_download_failure(status: u16, err: &str) -> bool {
    status == 0
        || matches!(status, 408 | 429 | 500 | 502 | 503 | 504)
        || err == EXPORT_STOPPED_ARRIVING
}

/// Only the local engine may see the token in the URL. A slow, active transfer has no total limit.
fn download_client(idle: Duration) -> Result<Client, String> {
    Client::builder().no_proxy().redirect(reqwest::redirect::Policy::none())
        .connect_timeout(ENGINE_DOWNLOAD_CONNECT_TIMEOUT).read_timeout(idle).build().map_err(|e| e.to_string())
}

impl ExportTransfer {
    async fn request_file(&mut self, client: &Client, source: &url::Url, offset: u64) -> Result<Response, String> {
        let mut request = client.get(source.clone())
            .header("x-scarlet-download", "1")
            .header("x-scarlet-request-id", self.request.to_string());
        if offset > 0 {
            request = request.header(header::RANGE, format!("bytes={offset}-"));
        }
        let res = request.send().await.map_err(|e| e.without_url().to_string())?;
        self.stage = "headers";
        self.status = res.status().as_u16();
        Ok(res)
    }

    async fn write_body(
        &mut self, mut res: Response, file: &mut (impl AsyncWrite + Unpin), mut written: impl FnMut(u64),
    ) -> Result<(), String> {
        loop {
            self.stage = "read";
            let Some(chunk) = res.chunk().await.map_err(|e| {
                if e.is_timeout() || e.is_body() || e.is_decode() { EXPORT_STOPPED_ARRIVING.to_string() } else { e.without_url().to_string() }
            })? else { return Ok(()) };
            self.bytes += chunk.len() as u64;
            self.stage = "write";
            file.write_all(&chunk).await.map_err(|e| e.to_string())?;
            written(self.bytes);
        }
    }

    /// A Get file request never asks for a range. Never publish an unsolicited partial or empty copy.
    pub(super) async fn copy_file(
        &mut self, source: url::Url, idle: Duration, file: &mut (impl AsyncWrite + Unpin), mut progress: impl FnMut(ExportCopyProgress),
    ) -> Result<(), String> {
        let client = download_client(idle)?;
        let res = self.request_file(&client, &source, 0).await?;
        if res.status() != StatusCode::OK { return Err(download_error(res).await); }

        let total = res.content_length();
        let mut last = None;
        let mut reported = 0;
        self.write_body(res, file, |bytes| {
            if last.is_none_or(|at: Instant| at.elapsed() >= Duration::from_millis(100)) {
                progress(ExportCopyProgress { bytes, total });
                reported = bytes;
                last = Some(Instant::now());
            }
        }).await?;
        if self.bytes == 0 { return Err(EXPORT_STOPPED_ARRIVING.to_string()); }
        if reported < self.bytes { progress(ExportCopyProgress { bytes: self.bytes, total }); }
        Ok(())
    }

    /// Resume only at the exact byte on disk. A range mismatch gets one fresh request, without Range.
    pub(super) async fn save_file(
        &mut self, source: url::Url, idle: Duration, file: &mut BufWriter<tokio::fs::File>, existing_bytes: u64,
    ) -> Result<(), String> {
        let client = download_client(idle)?;
        let mut res = self.request_file(&client, &source, existing_bytes).await?;
        if existing_bytes > 0 {
            let range = res.headers().get(header::CONTENT_RANGE).and_then(|v| v.to_str().ok()).unwrap_or("");
            let (start, total) = parse_content_range(range);
            match res.status() {
                StatusCode::RANGE_NOT_SATISFIABLE if total == Some(existing_bytes) => {
                    self.bytes = existing_bytes;
                    return Ok(());
                }
                StatusCode::PARTIAL_CONTENT if start == Some(existing_bytes) => {
                    file.get_mut().seek(io::SeekFrom::Start(existing_bytes)).await.map_err(|e| e.to_string())?;
                    self.bytes = existing_bytes;
                }
                StatusCode::RANGE_NOT_SATISFIABLE | StatusCode::PARTIAL_CONTENT => {
                    drop(res);
                    self.restart_file(file).await?;
                    res = self.request_file(&client, &source, 0).await?;
                }
                // The server ignored Range and already sent the full file.
                status if status.is_success() => self.restart_file(file).await?,
                _ => {}
            }
        }
        if !res.status().is_success() { return Err(download_error(res).await); }
        self.write_body(res, file, |_| {}).await
    }

    async fn restart_file(&mut self, file: &mut BufWriter<tokio::fs::File>) -> Result<(), String> {
        file.flush().await.map_err(|e| e.to_string())?;
        file.get_mut().set_len(0).await.map_err(|e| e.to_string())?;
        file.get_mut().seek(io::SeekFrom::Start(0)).await.map_err(|e| e.to_string())?;
        self.bytes = 0;
        Ok(())
    }
}

async fn download_error(mut res: Response) -> String {
    let status = res.status();
    if status == StatusCode::PAYLOAD_TOO_LARGE {
        if let Some(reason) = engine_refusal(&mut res).await { return reason; }
    }
    format!("The engine could not deliver the file ({status})")
}

/// The engine's own sentence for a refusal (`{ "error": { "message" } }`), read from the first 64 KB of its answer.
async fn engine_refusal(res: &mut reqwest::Response) -> Option<String> {
    let mut body = Vec::new();
    while let Ok(Some(chunk)) = res.chunk().await {
        body.extend_from_slice(&chunk);
        if body.len() > 64 * 1024 { return None; }
    }
    let answer: serde_json::Value = serde_json::from_slice(&body).ok()?;
    let reason = answer["error"]["message"].as_str()?.trim();
    (!reason.is_empty()).then(|| reason.to_owned())
}
