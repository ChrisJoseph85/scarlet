/** YouTube's resumable upload protocol. The caller owns the job, its saved session and the render. */
import type { BigIntStats } from "node:fs";
import { open } from "node:fs/promises";
import type { YouTubePublishRequest } from "@scarlet/shared";
import type { Ctx } from "../context.js";
import { HttpError } from "../errors.js";
import { getYouTubeUploadToken, markYouTubeNeedsReconnect } from "./youtubeAuth.js";

const DEFAULT_UPLOAD_BASE = "https://www.googleapis.com";
// Google resumable uploads require chunk sizes to be a multiple of 256 KiB (except the final chunk).
const DEFAULT_CHUNK_BYTES = 8 * 1024 * 1024;
const MAX_CHUNK_RETRIES = 3;
// How long a stopped upload waits for YouTube to say whether its last chunk made the video.
const FINAL_CHECK_MS = 5000;

interface UploadOptions {
  channelId?: string;
  filePath?: string;
  fileStamp?: string;
  fileSize: number;
  title: string;
  description: string;
  visibility: YouTubePublishRequest["visibility"];
  sessionUri?: string;
  finalSent?: boolean;
  signal: AbortSignal;
  onSessionUri: (sessionUri: string | undefined) => void;
  onFinalSent: () => void;
  onProgress: (uploaded: number, total: number) => void;
  /** YouTube has made the video. Called before the file closes, so nothing in between can stop the upload. */
  onVideo: (videoId: string) => void;
  /** A chunk that is sent again after a dropped connection or a server error. */
  onRetry: () => void;
}

function fetchImpl(ctx: Ctx): typeof fetch {
  return ctx.options.youtube?.fetch ?? globalThis.fetch;
}

interface ParsedGoogleError {
  reason?: string;
  message?: string;
}

async function parseGoogleError(res: Response): Promise<ParsedGoogleError> {
  try {
    const json = (await res.json()) as {
      error?: { message?: string; errors?: Array<{ reason?: string; message?: string }> };
    };
    const first = json?.error?.errors?.[0];
    return {
      reason: first?.reason,
      message: first?.message ?? json?.error?.message,
    };
  } catch {
    return {};
  }
}

export function mapYouTubeApiError(status: number, parsed: ParsedGoogleError): { code: string; message: string } {
  const reason = (parsed.reason ?? "").toLowerCase();
  const msg = (parsed.message ?? "").toLowerCase();

  if (status === 401 || reason === "autherror" || reason === "unauthorized" || reason === "invalidcredentials") {
    return {
      code: "youtube_reconnect_required",
      message: "Your YouTube sign-in expired or was revoked. Reconnect your account in Settings.",
    };
  }
  if (
    reason === "quotaexceeded"
    || reason === "dailylimitexceeded"
    || reason === "uploadlimitexceeded"
    || msg.includes("quota")
    || msg.includes("upload limit")
  ) {
    return {
      code: "youtube_quota_exceeded",
      message: "YouTube’s daily upload limit was reached. Try again tomorrow or upload directly in YouTube Studio.",
    };
  }
  if (reason === "youtubesignuprequired" || reason === "channelnotfound" || msg.includes("youtube account")) {
    return {
      code: "youtube_no_channel",
      message: "This Google account doesn’t have a YouTube channel yet. Create a channel on YouTube, then try again.",
    };
  }
  if (status === 403) {
    return {
      code: "youtube_forbidden",
      message: "YouTube didn’t allow this upload. Check your channel permissions or reconnect in Settings.",
    };
  }
  if (status === 400 && (msg.includes("title") || reason.includes("title"))) {
    return {
      code: "youtube_invalid_metadata",
      message: "YouTube rejected the video title. Check for unsupported characters or length limits and try again.",
    };
  }
  if (status === 413) {
    return {
      code: "youtube_file_too_large",
      message: "This video exceeds YouTube’s upload size limit for this account.",
    };
  }
  if (status >= 500) {
    return {
      code: "youtube_server_error",
      message: "YouTube had a temporary error while receiving the video. Try again in a moment.",
    };
  }
  return {
    code: "youtube_upload_failed",
    message: "YouTube couldn’t complete the upload. Try again.",
  };
}

async function uploadError(ctx: Ctx, res: Response, accessToken: string): Promise<HttpError> {
  const parsed = await parseGoogleError(res);
  if (res.status === 401) markYouTubeNeedsReconnect(ctx, accessToken);
  const { code, message } = mapYouTubeApiError(res.status, parsed);
  return new HttpError(res.status >= 400 && res.status < 600 ? res.status : 502, code, message);
}

async function startSession(ctx: Ctx, opts: UploadOptions, accessToken: string) {
  const uploadBase = (ctx.options.youtube?.uploadBaseUrl ?? DEFAULT_UPLOAD_BASE).replace(/\/+$/, "");
  const initUrl = `${uploadBase}/upload/youtube/v3/videos?uploadType=resumable&part=snippet,status`;
  const metadata = JSON.stringify({
    snippet: {
      title: opts.title,
      description: opts.description,
      categoryId: "22",
    },
    status: {
      privacyStatus: opts.visibility,
      selfDeclaredMadeForKids: false,
    },
  });

  const initiate = async (token: string) => {
    try {
      return await fetchImpl(ctx)(initUrl, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json; charset=UTF-8",
          "X-Upload-Content-Length": String(opts.fileSize),
          "X-Upload-Content-Type": "video/mp4",
        },
        body: metadata,
        signal: opts.signal,
      });
    } catch (err) {
      if (opts.signal.aborted) throw err;
      throw new HttpError(503, "youtube_offline", "Couldn’t reach YouTube. Check your internet connection and try again.");
    }
  };

  let response = await initiate(accessToken);
  if (response.status === 401) {
    ctx.log("[youtube] upload session refused the access token: refreshing it once");
    accessToken = await getYouTubeUploadToken(ctx, opts.channelId, true);
    response = await initiate(accessToken);
  }
  if (!response.ok) throw await uploadError(ctx, response, accessToken);

  const sessionUri = response.headers.get("location");
  if (!sessionUri) {
    throw new HttpError(502, "youtube_missing_session", "YouTube didn’t return an upload session address. Try again.");
  }
  return { sessionUri, accessToken };
}

/** Parse Google's `Range: bytes=0-1048575` header returned on 308 Resume Incomplete responses. */
function parseCommittedOffset(rangeHeader: string | null): number | null {
  if (!rangeHeader) return null;
  const match = /bytes=\d+-(\d+)/i.exec(rangeHeader);
  if (!match) return null;
  const lastByte = Number(match[1]);
  return Number.isSafeInteger(lastByte) && lastByte >= 0 ? lastByte + 1 : null;
}

type SessionProbe =
  | { kind: "offset"; bytes: number }
  | { kind: "done"; videoId: string }
  | { kind: "expired" }
  | { kind: "unreachable" }
  | { kind: "aborted" };

async function probeUploadSession(ctx: Ctx, sessionUri: string, totalSize: number, signal: AbortSignal): Promise<SessionProbe> {
  try {
    const res = await fetchImpl(ctx)(sessionUri, {
      method: "PUT",
      headers: {
        "Content-Length": "0",
        "Content-Range": `bytes */${totalSize}`,
      },
      signal,
    });
    if (res.status === 308) return { kind: "offset", bytes: parseCommittedOffset(res.headers.get("range")) ?? 0 };
    if (res.status === 200 || res.status === 201) {
      const json = (await res.json().catch(() => ({}))) as { id?: string } | null;
      if (json?.id) return { kind: "done", videoId: json.id };
    }
    if (res.status === 404 || res.status === 410) return { kind: "expired" };
  } catch {
    if (signal.aborted) return { kind: "aborted" };
  }
  return { kind: "unreachable" };
}

// At startup a probe must settle whether the saved session can be reused. During an upload
// probes are best effort: a failed probe leaves the current retry or the original error intact.
async function checkSavedSession(ctx: Ctx, sessionUri: string, opts: UploadOptions) {
  for (let retry = 0; ; retry++) {
    opts.signal.throwIfAborted();
    const result = await probeUploadSession(ctx, sessionUri, opts.fileSize, opts.signal);
    if (result.kind === "aborted") throw new DOMException("Aborted", "AbortError");
    if (result.kind !== "unreachable") return result;
    if (retry === MAX_CHUNK_RETRIES) {
      throw new HttpError(503, "youtube_offline", "Couldn’t reach YouTube to resume the upload. Check your internet connection and try again.");
    }
    opts.onRetry();
    await sleepWithSignal(400 * (retry + 1), opts.signal);
  }
}

export function uploadFileStamp(info: BigIntStats): string {
  return [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].join(":");
}

export async function uploadVideoResumable(ctx: Ctx, opts: UploadOptions): Promise<void> {
  const made = (videoId: string) => {
    opts.onProgress(opts.fileSize, opts.fileSize);
    opts.onVideo(videoId);
  };

  // Always verify the connected account and channel before sending or resuming bytes.
  let accessToken = await getYouTubeUploadToken(ctx, opts.channelId);
  let sessionUri = opts.sessionUri;
  let offset = 0;

  if (sessionUri) {
    const probed = await checkSavedSession(ctx, sessionUri, opts);
    if (probed.kind === "done") return made(probed.videoId);
    if (probed.kind === "offset") {
      offset = Math.min(probed.bytes, opts.fileSize);
      opts.onProgress(offset, opts.fileSize);
    } else {
      if (opts.finalSent) {
        throw new HttpError(
          410,
          "youtube_session_expired",
          "Your previous YouTube upload session expired before Scarlet could confirm whether the video finished. Check YouTube Studio before uploading again.",
        );
      }
      sessionUri = undefined;
    }
  }

  // Older uploads recorded only a length. Even a replacement of exactly that size could be
  // a different video. Recover a finished link above, but never send unverified bytes.
  if (!opts.fileStamp) throw new HttpError(409, "render_changed",
    "Scarlet can’t verify the video for this older upload. Start a new YouTube upload.");
  if (opts.sessionUri && !sessionUri) {
    ctx.log("[youtube] saved upload session expired: starting a fresh upload session");
    opts.onSessionUri(undefined);
  }
  const changed = () => new HttpError(409, "render_changed",
    "The exported video changed or is missing. Start a new YouTube upload.");
  if (!opts.filePath) throw changed();
  if (!sessionUri) {
    ({ sessionUri, accessToken } = await startSession(ctx, opts, accessToken));
    opts.onSessionUri(sessionUri);
  }

  const chunkBytes = Math.max(256 * 1024, ctx.options.youtube?.uploadChunkBytes ?? DEFAULT_CHUNK_BYTES);
  const fh = await open(opts.filePath, "r").catch(error => {
    if (error.code === "ENOENT") throw changed();
    throw error;
  });
  const buffer = Buffer.allocUnsafe(Math.min(chunkBytes, opts.fileSize));
  // A server that repeatedly drops the same bytes must not keep an upload running forever.
  let furthest = offset;
  let stalls = 0;
  const resumeAt = (reported: number) => {
    const committed = Math.min(reported, opts.fileSize);
    if (committed > furthest) {
      furthest = committed;
      stalls = 0;
    } else if (committed <= offset && ++stalls > MAX_CHUNK_RETRIES) {
      throw new HttpError(502, "youtube_upload_failed", "YouTube couldn’t complete the upload. Try again.");
    }
    offset = committed;
    opts.onProgress(offset, opts.fileSize);
  };
  // The last chunk has gone out, whole or in part: YouTube may make the video however the upload is stopped now.
  let finalSent = Boolean(opts.finalSent);

  try {
    while (offset < opts.fileSize) {
      opts.signal.throwIfAborted();
      const remaining = opts.fileSize - offset;
      const toRead = Math.min(buffer.length, remaining);
      const { bytesRead } = await fh.read(buffer, 0, toRead, offset);
      // Check the opened file after each read, including the first and any retries at a new offset.
      const info = await fh.stat({ bigint: true });
      if (uploadFileStamp(info) !== opts.fileStamp || Number(info.size) !== opts.fileSize) throw changed();
      if (bytesRead <= 0) throw new HttpError(500, "render_truncated", "The exported video file ended unexpectedly.");
      const chunk = buffer.subarray(0, bytesRead);
      const endByte = offset + bytesRead - 1;

      let putRes: Response | undefined;
      for (let retry = 0; retry <= MAX_CHUNK_RETRIES; retry++) {
        opts.signal.throwIfAborted();
        if (endByte === opts.fileSize - 1) {
          finalSent = true;
          opts.onFinalSent();
        }
        try {
          putRes = await fetchImpl(ctx)(sessionUri, {
            method: "PUT",
            headers: {
              "Content-Length": String(bytesRead),
              "Content-Range": `bytes ${offset}-${endByte}/${opts.fileSize}`,
              "Content-Type": "video/mp4",
            },
            body: new Uint8Array(chunk),
            signal: opts.signal,
          });
        } catch (err) {
          if (opts.signal.aborted) throw err;
          putRes = undefined;
          if (retry === MAX_CHUNK_RETRIES) {
            throw new HttpError(503, "youtube_offline", "Connection to YouTube dropped during upload. Check your internet connection and try again.");
          }
        }
        if (putRes && (putRes.status < 500 || retry === MAX_CHUNK_RETRIES)) break;

        opts.onRetry();
        await sleepWithSignal(400 * (retry + 1), opts.signal);
        const resumed = await probeUploadSession(ctx, sessionUri, opts.fileSize, opts.signal);
        if (resumed.kind === "done") return made(resumed.videoId);
        if (resumed.kind === "offset" && resumed.bytes !== offset) {
          resumeAt(resumed.bytes);
          putRes = undefined;
          break;
        }
      }

      // The session picked a different byte: read the next chunk from there.
      if (!putRes) continue;

      if (putRes.status === 308) {
        // No Range means YouTube holds none of the file yet.
        const committed = parseCommittedOffset(putRes.headers.get("range")) ?? 0;
        if (committed <= offset) opts.onRetry();
        resumeAt(committed);
        continue;
      }

      if (putRes.status === 200 || putRes.status === 201) {
        const json = (await putRes.json().catch(() => ({}))) as { id?: string };
        if (!json.id) {
          throw new HttpError(502, "youtube_missing_video_id", "YouTube finished the upload, but didn’t return a video ID.");
        }
        return made(json.id);
      }

      throw await uploadError(ctx, putRes, accessToken);
    }
    throw new HttpError(502, "youtube_upload_incomplete", "The upload ended before YouTube confirmed the video.");
  } catch (err) {
    // A lost final reply can leave a video on the channel even after the last retry or a cancellation.
    // On Scarlet shutdown, leave the session intact for startup recovery to probe and finish.
    const uncertain = err instanceof HttpError && ["youtube_offline", "youtube_server_error", "youtube_missing_video_id", "youtube_upload_incomplete"].includes(err.code);
    if ((finalSent || offset === opts.fileSize) && ((opts.signal.aborted && !ctx.shutdown.aborted) || uncertain)) {
      const found = await probeUploadSession(ctx, sessionUri, opts.fileSize, AbortSignal.timeout(FINAL_CHECK_MS));
      if (found.kind === "done") return made(found.videoId);
    }
    throw err;
  } finally {
    await fh.close();
  }
}

function sleepWithSignal(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.reject(new DOMException("Aborted", "AbortError"));
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new DOMException("Aborted", "AbortError"));
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}
