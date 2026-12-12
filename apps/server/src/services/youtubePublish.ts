/** Track YouTube publish jobs, prepare their renders and resume interrupted uploads across restarts. */
import { stat } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join } from "node:path";
import {
  fullRenderContext,
  type Render,
  type User,
  type WsEvent,
  type YouTubePublishRequest,
  type YouTubeUploadJob,
} from "@scarlet/shared";
import { newId } from "@scarlet/timeline";
import { engineIsAlive, type Ctx } from "../context.js";
import { now } from "../db.js";
import { badRequest, HttpError, notFound } from "../errors.js";
import { clip, humanDuration, logId } from "../logText.js";
import { recordYouTubeUploadFinished } from "../telemetry/events.js";
import { actorFor, logActivity } from "./activity.js";
import { getYouTubeStatus } from "./youtubeAuth.js";
import { uploadFileStamp, uploadVideoResumable } from "./youtubeUpload.js";

export { mapYouTubeApiError } from "./youtubeUpload.js";

const PROGRESS_THROTTLE_MS = 200;
const MAX_UPLOAD_RECORDS = 40;

interface StoredYouTubeUpload {
  job: YouTubeUploadJob;
  req: YouTubePublishRequest;
  user: User;
  channelId?: string;
  renderOwner: string;
  sessionUri?: string;
  fileStamp?: string;
  finalSent?: boolean;
}

interface ActiveUpload extends StoredYouTubeUpload {
  controller: AbortController;
  explicitCancel?: boolean;
  pausedForShutdown?: boolean;
}

interface UploadStore {
  byId: Map<string, ActiveUpload>;
  shutdownBound?: boolean;
}

const stores = new WeakMap<Ctx, UploadStore>();

function uploadStore(ctx: Ctx): UploadStore {
  let store = stores.get(ctx);
  if (!store) {
    store = { byId: new Map() };
    stores.set(ctx, store);
  }
  if (!store.shutdownBound) {
    store.shutdownBound = true;
    ctx.shutdown.addEventListener("abort", () => {
      for (const entry of store!.byId.values()) {
        if (isUploadActive(entry.job.phase)) entry.controller.abort();
      }
    }, { once: true });
  }
  return store;
}

function toStored(entry: StoredYouTubeUpload): StoredYouTubeUpload {
  return {
    job: entry.job,
    req: entry.req,
    user: entry.user,
    ...(entry.channelId !== undefined ? { channelId: entry.channelId } : {}),
    renderOwner: entry.renderOwner,
    ...(entry.sessionUri ? { sessionUri: entry.sessionUri } : {}),
    ...(entry.fileStamp ? { fileStamp: entry.fileStamp } : {}),
    ...(entry.finalSent ? { finalSent: true } : {}),
  };
}

function parseStored(raw: string): StoredYouTubeUpload | null {
  try {
    return JSON.parse(raw) as StoredYouTubeUpload;
  } catch {
    return null;
  }
}

function persistUpload(ctx: Ctx, entry: StoredYouTubeUpload, workerPid: number | null): void {
  const payload = JSON.stringify(toStored(entry));
  ctx.db.prepare(
    `INSERT OR REPLACE INTO youtube_uploads (id, project_id, state, worker_pid, json, created_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
  ).run(entry.job.id, entry.job.projectId, entry.job.phase, workerPid, payload, entry.job.createdAt);
  pruneUploadRecords(ctx);
}

function pruneUploadRecords(ctx: Ctx): void {
  const { total } = ctx.db.prepare("SELECT count(*) AS total FROM youtube_uploads").get() as { total: number };
  const excess = total - MAX_UPLOAD_RECORDS;
  if (excess <= 0) return;
  const old = ctx.db.prepare(
    `SELECT id FROM youtube_uploads
     WHERE state NOT IN ('queued', 'rendering', 'uploading')
     ORDER BY created_at ASC, rowid ASC
     LIMIT ?`,
  ).all(excess) as Array<{ id: string }>;
  if (!old.length) return;
  const del = ctx.db.prepare("DELETE FROM youtube_uploads WHERE id = ?");
  const store = stores.get(ctx);
  for (const { id } of old) {
    del.run(id);
    store?.byId.delete(id);
  }
}

function readStoredUpload(ctx: Ctx, uploadId: string): StoredYouTubeUpload | null {
  const row = ctx.db.prepare("SELECT json FROM youtube_uploads WHERE id = ?").get(uploadId) as { json: string } | undefined;
  return row ? parseStored(row.json) : null;
}

export function isUploadActive(phase: YouTubeUploadJob["phase"]): boolean {
  return phase === "queued" || phase === "rendering" || phase === "uploading";
}

export function activeProjectUpload(ctx: Ctx, projectId: string): Readonly<YouTubeUploadJob> | undefined {
  for (const { job } of stores.get(ctx)?.byId.values() ?? []) {
    if (job.projectId === projectId && isUploadActive(job.phase)) return job;
  }
  const row = ctx.db.prepare(
    `SELECT json FROM youtube_uploads
     WHERE project_id = ? AND state IN ('queued', 'rendering', 'uploading')
     ORDER BY created_at DESC, rowid DESC LIMIT 1`,
  ).get(projectId) as { json: string } | undefined;
  return row ? parseStored(row.json)?.job : undefined;
}

function emitUpload(ctx: Ctx, job: YouTubeUploadJob): void {
  ctx.bus.publish({ type: "youtube.upload.updated", projectId: job.projectId, upload: { ...job } });
}

function isNetworkFailure(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  const code = (err as NodeJS.ErrnoException & { cause?: { code?: string } }).code
    ?? (err as { cause?: { code?: string } }).cause?.code
    ?? "";
  if (["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "ETIMEDOUT", "ECONNRESET", "ENETUNREACH", "EHOSTUNREACH"].includes(code)) {
    return true;
  }
  return /fetch failed|network|socket|getaddrinfo|offline/i.test(err.message);
}

export function getYouTubeUpload(ctx: Ctx, uploadId: string): YouTubeUploadJob | null {
  const entry = uploadStore(ctx).byId.get(uploadId);
  if (entry) return { ...entry.job };
  const stored = readStoredUpload(ctx, uploadId);
  return stored ? { ...stored.job } : null;
}

export function listProjectYouTubeUploads(ctx: Ctx, projectId: string): YouTubeUploadJob[] {
  const byId = new Map<string, YouTubeUploadJob>();
  const rows = ctx.db.prepare(
    `SELECT json FROM youtube_uploads WHERE project_id = ? ORDER BY created_at DESC, rowid DESC`,
  ).all(projectId) as Array<{ json: string }>;
  for (const row of rows) {
    const stored = parseStored(row.json);
    if (stored) byId.set(stored.job.id, { ...stored.job });
  }
  for (const entry of uploadStore(ctx).byId.values()) {
    if (entry.job.projectId === projectId) byId.set(entry.job.id, { ...entry.job });
  }
  return [...byId.values()].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

export function cancelYouTubeUpload(ctx: Ctx, uploadId: string): YouTubeUploadJob {
  const store = uploadStore(ctx);
  const entry = store.byId.get(uploadId);
  if (!entry) {
    const stored = readStoredUpload(ctx, uploadId);
    if (!stored) throw notFound(`YouTube upload ${uploadId}`);
    if (!isUploadActive(stored.job.phase)) return { ...stored.job };
    const wasRendering = stored.job.phase === "rendering";
    if (stored.job.renderId && stored.renderOwner) {
      ctx.renders.release(stored.job.renderId, stored.renderOwner);
    }
    stored.job = { ...stored.job, phase: "cancelled", finishedAt: now() };
    persistUpload(ctx, stored, null);
    if (wasRendering && ctx.repos.projects.header(stored.job.projectId)?.mediaPaused) {
      ctx.renders.stopProject(stored.job.projectId, true);
    }
    emitUpload(ctx, stored.job);
    ctx.log(`[youtube] upload cancelled id=${uploadId}`);
    return { ...stored.job };
  }
  if (!isUploadActive(entry.job.phase)) return { ...entry.job };

  const wasRendering = entry.job.phase === "rendering";
  entry.explicitCancel = true;
  entry.controller.abort();
  if (entry.job.renderId && entry.renderOwner) {
    ctx.renders.release(entry.job.renderId, entry.renderOwner);
  }
  entry.job = {
    ...entry.job,
    phase: "cancelled",
    finishedAt: now(),
  };
  persistUpload(ctx, entry, null);
  if (wasRendering && ctx.repos.projects.header(entry.job.projectId)?.mediaPaused) {
    ctx.renders.stopProject(entry.job.projectId, true);
  }
  emitUpload(ctx, entry.job);
  ctx.log(`[youtube] upload cancelled id=${uploadId}`);
  return { ...entry.job };
}

function requestUploadRender(
  ctx: Ctx,
  projectId: string,
  version: string,
  req: YouTubePublishRequest,
  uploadId: string,
): Render {
  const customExport = !!req.height || !!req.bestQuality;
  const exportOptions = customExport
    ? { ...(req.height ? { height: req.height } : {}), ...(req.bestQuality ? { bestQuality: true } : {}) }
    : undefined;
  return ctx.renders.request(
    {
      projectId,
      version,
      kind: customExport ? "export" : "full",
      range: null,
      quality: req.bestQuality ? "delivery" : req.quality,
      exportOptions,
    },
    uploadId,
    { youtubeUploadId: uploadId },
  );
}

function launchUploadPipeline(ctx: Ctx, entry: ActiveUpload, render: Render | null): void {
  const signal = AbortSignal.any([entry.controller.signal, ctx.projectSignal(entry.job.projectId), ctx.shutdown]);
  const pipeline = runPublishPipeline(ctx, entry.user, entry, render, entry.req, signal).finally(() => {
    if (!entry.pausedForShutdown && entry.job.renderId) {
      ctx.renders.release(entry.job.renderId, entry.renderOwner);
    }
  });
  void ctx.track(pipeline, entry.job.projectId);
}

export function startYouTubePublish(
  ctx: Ctx,
  user: User,
  projectId: string,
  req: YouTubePublishRequest,
  authStatus = getYouTubeStatus(ctx),
): YouTubeUploadJob {
  const project = ctx.repos.projects.get(projectId);
  if (!project) throw notFound(`project ${projectId}`);
  const version = req.version && req.version !== "head" ? req.version : project.head;
  if (!version || !ctx.repos.versions.exists(projectId, version)) {
    throw badRequest("no_timeline", "There’s no edited video to publish yet.");
  }

  if (authStatus.state !== "connected" || authStatus.needsReconnect) {
    throw new HttpError(
      401,
      authStatus.needsReconnect ? "youtube_reconnect_required" : "youtube_not_connected",
      authStatus.needsReconnect
        ? "Your YouTube sign-in expired or was revoked. Reconnect your account in Settings."
        : "Connect your YouTube account in Settings before uploading.",
    );
  }

  if (req.expectedChannelId !== undefined && req.expectedChannelId !== authStatus.channel?.id) {
    throw new HttpError(409, "youtube_channel_changed", "Your YouTube sign-in changed. Check the channel and start the upload again.");
  }

  // Prevent overlapping active uploads on the same project.
  const store = uploadStore(ctx);
  if (activeProjectUpload(ctx, projectId)) {
    throw new HttpError(409, "youtube_upload_in_progress", "A YouTube upload is already running for this project.");
  }

  const uploadId = newId("ytup");
  const render = requestUploadRender(ctx, projectId, version, req, uploadId);
  const reusedRender = render.state === "done";
  const context = fullRenderContext({ ...project, head: version });
  const job: YouTubeUploadJob = {
    id: uploadId,
    projectId,
    version,
    context,
    renderId: render.id,
    reusedRender,
    phase: reusedRender ? "uploading" : "rendering",
    progress: reusedRender ? 0 : render.progress,
    ...(reusedRender ? {} : render.remainingSeconds !== undefined ? { remainingSeconds: render.remainingSeconds } : {}),
    title: req.title,
    visibility: req.visibility,
    createdAt: now(),
  };

  const entry: ActiveUpload = {
    job,
    req,
    user,
    channelId: authStatus.channel?.id,
    controller: new AbortController(),
    renderOwner: uploadId,
  };
  store.byId.set(job.id, entry);
  persistUpload(ctx, entry, process.pid);

  emitUpload(ctx, entry.job);
  ctx.log(`[youtube] upload started id=${job.id} project=${logId(projectId)} render=${logId(render.id)} visibility=${req.visibility}${reusedRender ? " reusedRender=true" : ""}`);
  launchUploadPipeline(ctx, entry, render);
  return { ...entry.job };
}

/**
 * Resume persisted YouTube uploads interrupted by a quit, restart, or crash.
 * Runs after `ctx.renders.recover(inherited)` so durable YouTube renders are already back in the queue.
 */
export function recoverYouTubeUploads(ctx: Ctx, inherited = false): void {
  if (ctx.shutdown.aborted) return;
  const store = uploadStore(ctx);
  const rows = ctx.db.prepare(
    `SELECT id, project_id, worker_pid, json FROM youtube_uploads
     WHERE state IN ('queued', 'rendering', 'uploading')
     ORDER BY created_at ASC, rowid ASC`,
  ).all() as Array<{ id: string; project_id: string; worker_pid: number | null; json: string }>;

  for (const row of rows) {
    const existing = store.byId.get(row.id);
    if (existing && isUploadActive(existing.job.phase)) continue;
    const workerAlive = row.worker_pid !== null
      && !(inherited && row.worker_pid === process.pid)
      && engineIsAlive(ctx, row.worker_pid);
    if (workerAlive) continue;

    const claimed = ctx.db.transaction(() => {
      const current = ctx.db.prepare(
        `SELECT state, worker_pid, json FROM youtube_uploads WHERE id = ?`,
      ).get(row.id) as { state: string; worker_pid: number | null; json: string } | undefined;
      if (!current || !isUploadActive(current.state as YouTubeUploadJob["phase"])) return null;
      const alive = current.worker_pid !== null
        && !(inherited && current.worker_pid === process.pid)
        && engineIsAlive(ctx, current.worker_pid);
      if (alive) return null;
      const parsed = parseStored(current.json);
      if (!parsed) {
        ctx.db.prepare("DELETE FROM youtube_uploads WHERE id = ?").run(row.id);
        return null;
      }
      const project = ctx.repos.projects.header(parsed.job.projectId);
      if (!project) {
        parsed.job = { ...parsed.job, phase: "cancelled", finishedAt: now() };
        persistUpload(ctx, parsed, null);
        return { parsed, deleted: true as const };
      }
      ctx.db.prepare("UPDATE youtube_uploads SET worker_pid = ? WHERE id = ?").run(process.pid, row.id);
      return { parsed, deleted: false as const };
    }, "immediate")();

    if (!claimed) continue;
    if (claimed.deleted) {
      if (claimed.parsed.job.renderId && claimed.parsed.renderOwner) {
        ctx.renders.release(claimed.parsed.job.renderId, claimed.parsed.renderOwner);
      }
      emitUpload(ctx, claimed.parsed.job);
      ctx.log(`[youtube] upload cancelled on recovery id=${row.id} reason=project_unavailable`);
      continue;
    }

    const stored = claimed.parsed;
    let render: Render | null = stored.job.renderId ? ctx.repos.renders.get(stored.job.renderId) : null;
    if (render?.state === "done") {
      const file = render.path ? join(ctx.paths.renders(stored.job.projectId), render.path) : "";
      if (!file || !existsSync(file)) render = null;
    } else if (render && (render.state === "cancelled" || render.state === "failed")) {
      render = null;
    }

    // A saved session belongs to the exact file that started it. Even if that file is gone,
    // YouTube may already have finished the video. Probe before deciding whether more bytes are needed.
    if (!render && !(stored.sessionUri && stored.job.bytesTotal)) {
      try {
        render = requestUploadRender(ctx, stored.job.projectId, stored.job.version, stored.req, stored.job.id);
        // No session has used these bytes yet. A replacement render gets its own file identity.
        const replacement = !stored.sessionUri && render.id !== stored.job.renderId;
        if (replacement) stored.fileStamp = undefined;
        stored.job = {
          ...stored.job,
          renderId: render.id,
          reusedRender: replacement ? render.state === "done" : stored.job.reusedRender,
          phase: render.state === "done" ? "uploading" : "rendering",
          progress: render.state === "done" ? (stored.sessionUri ? stored.job.progress : 0) : render.progress,
        };
      } catch (err) {
        const message = err instanceof HttpError ? err.message : "Couldn’t resume rendering for YouTube.";
        const code = err instanceof HttpError ? err.code : "render_failed";
        stored.job = { ...stored.job, phase: "failed", error: message, errorCode: code, finishedAt: now() };
        persistUpload(ctx, stored, null);
        emitUpload(ctx, stored.job);
        ctx.log(`[youtube] upload recovery failed id=${stored.job.id} code=${code}`);
        continue;
      }
    }

    const entry: ActiveUpload = {
      ...stored,
      renderOwner: stored.renderOwner || stored.job.id,
      controller: new AbortController(),
    };
    store.byId.set(entry.job.id, entry);
    persistUpload(ctx, entry, process.pid);
    emitUpload(ctx, entry.job);
    ctx.log(`[youtube] resuming interrupted upload id=${entry.job.id} project=${logId(entry.job.projectId)} phase=${entry.job.phase}${entry.sessionUri ? " resumableSession=true" : ""}`);
    launchUploadPipeline(ctx, entry, render);
  }
}

async function waitForRenderReady(
  ctx: Ctx,
  render: Render,
  onProgress: (progress: number, remainingSeconds?: number) => void,
  signal: AbortSignal,
): Promise<Render> {
  if (render.state === "done") return render;
  if (render.state === "failed" || render.state === "cancelled") {
    throw new HttpError(500, "render_failed", render.error || "Rendering the video stopped before uploading.");
  }

  return new Promise<Render>((resolve, reject) => {
    let settled = false;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      ctx.bus.off("ws", onWs);
      ctx.bus.off("render.finished", onFinished);
      signal.removeEventListener("abort", onAbort);
      clearInterval(poll);
      fn();
    };
    const check = (current: Render | null | undefined) => {
      if (!current) return;
      if (current.state === "running") onProgress(current.progress, current.remainingSeconds);
      if (current.state === "done") finish(() => resolve(current));
      else if (current.state === "failed" || current.state === "cancelled") {
        finish(() => reject(new HttpError(500, "render_failed", current.error || "Rendering the video stopped before uploading.")));
      }
    };
    const onWs = (ev: WsEvent) => {
      if (ev.type === "render.updated" && ev.render.id === render.id) check(ev.render);
    };
    const onFinished = (ev: { renderId: string }) => {
      if (ev.renderId === render.id) check(ctx.repos.renders.get(render.id));
    };
    const onAbort = () => finish(() => reject(new DOMException("Upload cancelled", "AbortError")));

    ctx.bus.on("ws", onWs);
    ctx.bus.on("render.finished", onFinished);
    signal.addEventListener("abort", onAbort, { once: true });
    // Safety check in case render finished between request() and listener registration.
    const poll = setInterval(() => check(ctx.repos.renders.get(render.id)), 500);
    poll.unref();
    check(ctx.repos.renders.get(render.id));
  });
}

async function runPublishPipeline(
  ctx: Ctx,
  user: User,
  entry: ActiveUpload,
  initialRender: Render | null,
  req: YouTubePublishRequest,
  signal: AbortSignal,
): Promise<void> {
  const update = (patch: Partial<YouTubeUploadJob>) => {
    // A video YouTube has made is on the channel, however the upload was stopped: it ends done, with its link.
    if (entry.job.phase === "done" || (entry.job.phase === "cancelled" && patch.phase !== "done")) return;
    entry.job = { ...entry.job, ...patch };
    persistUpload(ctx, entry, isUploadActive(entry.job.phase) ? process.pid : null);
    emitUpload(ctx, entry.job);
  };

  const started = Date.now();
  let retries = 0;
  try {
    let lastProgressAt = 0;
    const render = initialRender && await waitForRenderReady(ctx, initialRender, (progress, remainingSeconds) => {
      if (progress === entry.job.progress && remainingSeconds === entry.job.remainingSeconds) return;
      const t = Date.now();
      const cleared = entry.job.remainingSeconds !== undefined && remainingSeconds === undefined;
      if (!cleared && t - lastProgressAt < PROGRESS_THROTTLE_MS && progress < 1) return;
      lastProgressAt = t;
      update({ phase: "rendering", progress, remainingSeconds });
    }, signal);
    signal.throwIfAborted();

    const videoFile = render?.path ? join(ctx.paths.renders(entry.job.projectId), render.path) : undefined;
    const savedSize = entry.sessionUri ? entry.job.bytesTotal : undefined;
    let fileSize: number;
    if (savedSize) {
      fileSize = savedSize;
    } else {
      if (!videoFile) throw new HttpError(500, "render_missing", "The exported video file could not be found.");
      const info = await stat(videoFile, { bigint: true });
      if (!info.isFile() || info.size <= 0n) {
        throw new HttpError(500, "render_empty", "The rendered video file was empty.");
      }
      if (!entry.sessionUri) entry.fileStamp ??= uploadFileStamp(info);
      fileSize = Number(info.size);
    }

    if (!entry.job.reusedRender) ctx.log(`[youtube] upload id=${entry.job.id} render ready after ${humanDuration(Date.now() - started)}`);
    const uploadStarted = Date.now();
    const resumedBytes = entry.sessionUri ? Math.min(entry.job.bytesUploaded ?? 0, fileSize) : 0;
    update({
      phase: "uploading",
      progress: fileSize > 0 ? Math.min(1, resumedBytes / fileSize) : 0,
      remainingSeconds: undefined,
      bytesUploaded: resumedBytes,
      bytesTotal: fileSize,
    });

    // Marked done the moment YouTube names the video, before anything else can stop the upload.
    const finish = (videoId: string) => {
      const studioUrl = `https://studio.youtube.com/video/${encodeURIComponent(videoId)}/edit`;
      const watchUrl = `https://www.youtube.com/watch?v=${encodeURIComponent(videoId)}`;
      update({
        phase: "done",
        progress: 1,
        bytesUploaded: fileSize,
        bytesTotal: fileSize,
        videoId,
        studioUrl,
        watchUrl,
        finishedAt: now(),
      });
      ctx.log(`[youtube] upload complete id=${entry.job.id} visibility=${req.visibility}${entry.job.reusedRender ? " reusedRender=true" : ""} size_mb=${Math.round(fileSize / 1024 / 1024)} upload=${humanDuration(Date.now() - uploadStarted)} total=${humanDuration(Date.now() - started)}${retries ? ` retries=${retries}` : ""}`);
      recordYouTubeUploadFinished(ctx, { state: "done", visibility: req.visibility, reusedRender: !!entry.job.reusedRender });
      logActivity(ctx, {
        projectId: entry.job.projectId,
        actor: actorFor(user),
        type: "youtube.published",
        summary: `Uploaded to YouTube (${req.visibility})`,
        data: {
          version: entry.job.version,
          videoId,
          visibility: req.visibility,
          studioUrl,
          ...(entry.job.reusedRender && { reusedRender: true }),
        },
      });
    };

    await uploadVideoResumable(ctx, {
      channelId: entry.channelId,
      filePath: videoFile,
      fileSize,
      fileStamp: entry.fileStamp,
      title: req.title,
      description: req.description,
      visibility: req.visibility,
      sessionUri: entry.sessionUri,
      finalSent: entry.finalSent,
      signal,
      onSessionUri: uri => {
        entry.sessionUri = uri;
        if (!uri) entry.finalSent = false;
        persistUpload(ctx, entry, process.pid);
      },
      onFinalSent: () => {
        if (entry.finalSent) return;
        entry.finalSent = true;
        persistUpload(ctx, entry, process.pid);
      },
      onVideo: finish,
      onRetry: () => { retries++; },
      onProgress: (uploaded, total) => {
        const t = Date.now();
        if (t - lastProgressAt < PROGRESS_THROTTLE_MS && uploaded < total) return;
        lastProgressAt = t;
        update({
          phase: "uploading",
          bytesUploaded: uploaded,
          bytesTotal: total,
          progress: total > 0 ? Math.min(1, uploaded / total) : 1,
        });
      },
    });
  } catch (err) {
    if (entry.job.phase === "done") return;
    if (err instanceof HttpError && err.code === "render_changed" && entry.job.renderId) {
      const render = ctx.repos.renders.get(entry.job.renderId);
      if (render?.path) ctx.renders.invalidateOutput(entry.job.projectId, render.path, entry.fileStamp ? undefined : entry.job.bytesTotal);
    }
    const projectExists = (() => {
      try { return Boolean(ctx.repos.projects.header(entry.job.projectId)); } catch { return true; }
    })();
    const pausedForShutdown = ctx.shutdown.aborted
      && !entry.explicitCancel
      && entry.job.phase !== "cancelled"
      && projectExists;
    if (pausedForShutdown) {
      entry.pausedForShutdown = true;
      persistUpload(ctx, entry, null);
      ctx.log(`[youtube] upload paused for restart id=${entry.job.id} phase=${entry.job.phase} after ${humanDuration(Date.now() - started)}`);
      return;
    }
    if (signal.aborted || entry.job.phase === "cancelled" || (err instanceof Error && err.name === "AbortError")) {
      if (entry.job.phase !== "cancelled") {
        // The editor's own cancel logs itself; this is the project closing or an abort.
        ctx.log(`[youtube] upload stopped id=${entry.job.id} reason=${ctx.projectSignal(entry.job.projectId).aborted ? "project_closed" : "aborted"} after ${humanDuration(Date.now() - started)}`);
        entry.job = { ...entry.job, phase: "cancelled", finishedAt: now() };
        persistUpload(ctx, entry, null);
        emitUpload(ctx, entry.job);
      }
      recordYouTubeUploadFinished(ctx, { state: "cancelled", visibility: req.visibility, reusedRender: !!entry.job.reusedRender });
      return;
    }
    let code = "youtube_upload_failed";
    let message = "Couldn’t upload to YouTube. Try again.";
    let detail = "";
    if (err instanceof HttpError) {
      code = err.code;
      message = err.message;
      detail = ` status=${err.status}`;
    } else if (isNetworkFailure(err)) {
      code = "youtube_offline";
      message = "Couldn’t reach YouTube. Check your internet connection and try again.";
    } else {
      detail = `: ${clip((err as Error)?.message ?? String(err))}`;
    }
    ctx.log(`[youtube] upload failed id=${entry.job.id} code=${code} phase=${entry.job.phase} after=${humanDuration(Date.now() - started)}${retries ? ` retries=${retries}` : ""}${detail}`);
    recordYouTubeUploadFinished(ctx, { state: "failed", visibility: req.visibility, reusedRender: !!entry.job.reusedRender, failureCode: code });
    update({
      phase: "failed",
      error: message,
      errorCode: code,
      finishedAt: now(),
    });
  }
}
