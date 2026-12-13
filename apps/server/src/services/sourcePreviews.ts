import { randomUUID } from "node:crypto";
import { mkdir, readdir, rename, rm, stat, utimes } from "node:fs/promises";
import { basename, join } from "node:path";
import { restoreGraphicFile } from "@scarlet/render";
import type { PlaybackCacheStatus, SourceCacheStatus } from "@scarlet/shared";
import { isPlayableMedia, previewPixelHeight, SOURCE_PREVIEW_SECONDS } from "@scarlet/timeline";
import { engineIsAlive, type Ctx } from "../context.js";
import { badRequest } from "../errors.js";
import { clip, logId, throttledLog } from "../logText.js";
import { errorMessage } from "../util.js";
import type { MediaWithStatus } from "../repo/projects.js";
import { fullProxyVariants, legacyFullPicture, previewIdentity, sourceCheckpointDir } from "./previewPictures.js";
import { editorFirst } from "./editorFirst.js";
import { effectiveRenderLimits, type RenderLimits } from "./machine.js";

type SourceMedia = MediaWithStatus & { projectId: string };
type SourcePlaybackCache = PlaybackCacheStatus & Pick<SourceCacheStatus, "queued">;
type CacheRequest = { worker_pid: number | null; initial_import?: number };
interface CachePoll {
  requests: Map<string, CacheRequest>;
  previewHeight: number;
  files?: Set<string>;
}

/** A moving graphic larger than the editing preview gets a small preview copy (ProRes 4444 when transparent, H.264 when solid). */
function isCacheableGraphic(media: Pick<MediaWithStatus, "kind" | "duration" | "fps" | "width" | "height"> | undefined, previewHeight: number): boolean {
  return media?.kind === "graphic" && !!media.duration && !!media.fps && !!media.height &&
    media.height > previewPixelHeight(media, previewHeight);
}

function isCacheableSource(media: SourceMedia | null | undefined, previewHeight: number): media is SourceMedia {
  return !!media && media.status === "ready" && (media.kind === "video" ? !!media.duration : isCacheableGraphic(media, previewHeight));
}

/** The durable request belongs to the recording. An encode belongs to just one location and audio selection. */
function cacheSourceChanged(ctx: Ctx, media: SourceMedia): boolean {
  const current = ctx.repos.projects.getMedia(media.id);
  return !!current && (current.path !== media.path || current.storage !== media.storage || current.audioTrack !== media.audioTrack ||
    current.hasAudio !== media.hasAudio || (current.audioTrack === "all" && current.audioStreams?.length !== media.audioStreams?.length));
}

function proxyExtOf(media: Pick<MediaWithStatus, "kind" | "hasAlpha">): ".mp4" | ".mov" {
  return media.kind === "graphic" && media.hasAlpha ? ".mov" : ".mp4";
}

/**
 * About how long a cache still needs, in seconds, from the pace of this run. A resumed cache reports the parts it kept
 * from an earlier run in its first moments, so the pace is measured from where its own encoding began.
 */
export function cacheTimeLeft(now: () => number = () => performance.now()) {
  let first: number | undefined;
  let from: { at: number; fraction: number } | undefined;
  return (fraction: number): number | undefined => {
    const at = now();
    first ??= at;
    if (!from || at - first < 2000) from = { at, fraction };
    const elapsed = (at - from.at) / 1000, done = fraction - from.fraction;
    return elapsed >= 5 && done >= 0.01 && fraction < 1 ? Math.ceil(elapsed * (1 - fraction) / done) : undefined;
  };
}

/** Bounded, persistent cache. Readers can only see complete, independently playable MP4s. */
class SourcePreviews {
  private readonly encoding = new Map<string, Promise<void>>();

  private readonly fullJobs = new Map<string, SourcePlaybackCache>();
  private readonly fullRuns = new Map<string, Promise<void>>();

  private async fullTarget(ctx: Ctx, media: SourceMedia, fileKey?: string, poll?: CachePoll) {
    const dir = ctx.paths.proxies(media.projectId);
    const identity = await previewIdentity(ctx.paths.media(media.projectId), media);
    const { local, shared } = identity;
    const ext = proxyExtOf(media);
    const variants = fullProxyVariants(dir, shared ? [shared, local] : [local], media.height, media.width, ext);
    const minimum = Math.min(previewPixelHeight(media, poll?.previewHeight ?? ctx.settings().render.previewHeight), variants.at(-1)!.height);
    const candidates = variants.filter(v => v.height >= minimum);
    // Pin range requests to the published file even if the editor changes preview height mid-playback.
    const files = (fileKey === undefined ? candidates : variants).map(v => v.file);
    if (ext === ".mp4" && !media.previewMode && !media.color?.hdr && minimum <= 720 && (!media.fingerprintStamp || shared) && isPlayableMedia(media)) {
      files.unshift(join(dir, media.id + ".mp4"));
    }
    let readyFile: string | undefined;
    for (const file of files) {
      if (fileKey !== undefined && basename(file) !== fileKey) continue;
      if (poll?.files && !poll.files.has(basename(file))) continue;
      if ((await stat(file).catch(() => null))?.size) { readyFile = file; break; }
    }
    if (!readyFile && ext === ".mp4" && identity.present && (!media.fingerprintStamp || shared)) {
      const legacy = await legacyFullPicture(ctx.paths.media(media.projectId), media, identity.legacyKeys,
        fileKey === undefined ? minimum : 0, undefined, fileKey, poll?.files);
      readyFile = legacy?.file;
    }
    const target = candidates.find(v => this.fullJobs.get(v.file)?.state === "caching") ?? candidates[0]!;
    return { identity, target, readyFile, ext };
  }

  async fullFile(ctx: Ctx, media: SourceMedia, fileKey?: string) {
    return (await this.fullTarget(ctx, media, fileKey)).readyFile;
  }

  async full(ctx: Ctx, media: SourceMedia, prepare: boolean, poll?: CachePoll): Promise<{ status: SourcePlaybackCache; run?: Promise<void> }> {
    if (media.kind !== "video" && !(media.kind === "graphic" && media.duration && media.fps)) throw badRequest("not_video", "Choose a video to cache.");
    const mediaSignal = prepare ? ctx.mediaSignal(media.projectId) : undefined;
    const { identity, target: { file, height, suffix }, readyFile, ext } = await this.fullTarget(ctx, media, undefined, poll);
    const request = poll ? poll.requests.get(media.id) :
      ctx.db.prepare("SELECT worker_pid FROM source_cache_requests WHERE media_id = ?").get(media.id) as CacheRequest | undefined;
    const active = request?.worker_pid && engineIsAlive(ctx, request.worker_pid);
    if (readyFile) {
      if (prepare && request && !active) ctx.db.prepare("DELETE FROM source_cache_requests WHERE media_id = ? AND worker_pid IS ?").run(media.id, request.worker_pid);
      return { status: { state: "ready", fileKey: basename(readyFile) } };
    }
    const existing = this.fullJobs.get(file);
    if (existing?.state === "caching") return { status: existing, run: this.fullRuns.get(file) };
    if (active) return { status: { state: "caching" } };
    if (!mediaSignal) return { status: existing ?? { state: "uncached" } };
    if (mediaSignal.aborted) return { status: request ? { state: "uncached", queued: true } : existing ?? { state: "uncached" } };
    // A direct cache request and the automatic queue both reach this point after asynchronous file checks.
    const limits = effectiveRenderLimits(ctx.settings());
    if (limits.lowMemory || !ctx.renders.canStartCache(media.projectId)) {
      queueSourceProxies(ctx, [media.id]);
      return { status: { state: "uncached", queued: true } };
    }
    // Only one engine publishes or cleans up a recording's checkpoint directory.
    const claimed = ctx.db.prepare(`INSERT INTO source_cache_requests (media_id, worker_pid)
      SELECT m.id, ? FROM media m JOIN projects p ON p.id = m.project_id
      WHERE m.id = ? AND p.deleted_at IS NULL AND p.media_paused = 0
      ON CONFLICT(media_id) DO UPDATE SET worker_pid = excluded.worker_pid WHERE worker_pid IS ?`)
      .run(process.pid, media.id, request?.worker_pid ?? null);
    if (!claimed.changes) return { status: { state: "caching" } };
    let pressure = proxyStops.get(ctx);
    if (!pressure || pressure.signal.aborted) proxyStops.set(ctx, pressure = new AbortController());
    const signal = AbortSignal.any([mediaSignal, pressure.signal]);
    const job: SourcePlaybackCache = { state: "caching", progress: 0 };
    // Direct requests can run beside the import queue. Only the first active recording gets
    // extra sessions, sized to half the normal render budget to leave room for edits.
    const checkpointConcurrency = this.fullRuns.size ? 1 : Math.max(1, Math.floor(limits.concurrency / 2));
    this.fullJobs.set(file, job);
    const run = ctx.track((async () => {
      const temp = file + "." + randomUUID() + ".part" + ext;
      const checkpointDir = ext === ".mp4" ? sourceCheckpointDir(ctx.paths.proxies(media.projectId), identity.local, suffix) : undefined;
      const timeLeft = cacheTimeLeft();
      const started = performance.now();
      const target = `media=${logId(media.id)} project=${logId(media.projectId)} height=${height}`;
      const result = (outcome: "done" | "failed" | "interrupted", reason?: "shutdown" | "media_stopped" | "low_memory" | "low_disk") => {
        ctx.log(`[media] proxy_finished ${target} outcome=${outcome} elapsed_ms=${Math.round(performance.now() - started)}` +
          (reason ? ` reason=${reason}` : ""));
      };
      ctx.log(`[media] proxy_started ${target}`);
      let interrupted = false;
      try {
        await mkdir(ctx.paths.proxies(media.projectId), { recursive: true });
        signal.throwIfAborted();
        if (identity.missingMovie) await restoreGraphicFile(ctx.paths.media(media.projectId), media, signal);
        await ctx.render.makeProxy(identity.file, temp, {
          height, audioTrack: media.audioTrack, hwaccel: ctx.settings().render.hwaccel, signal,
          ...(checkpointDir ? { checkpointDir, checkpointConcurrency } : {}),
          ...(ext === ".mov" ? { preserveAlpha: true } : {}),
          takePriorityTime: () => takePriorityTime(ctx, media.id),
          onFallback: stage => ctx.log(`[media] proxy_fallback ${target} stage=${stage}`),
          onProgress: p => { job.progress = p; job.remainingSeconds = timeLeft(p); },
        });
        await identity.check();
        signal.throwIfAborted();
        if (cacheSourceChanged(ctx, media)) {
          interrupted = true;
          this.fullJobs.delete(file);
          result("interrupted");
          return;
        }
        await rename(temp, file);
        ctx.bus.publish({ type: "media.previewReady", projectId: media.projectId, mediaId: media.id });
        result("done");
        // A scrub may still have a finished checkpoint open on Windows.
        if (checkpointDir) {
          await rm(checkpointDir, { recursive: true, force: true, maxRetries: 5 }).catch(error => ctx.log(`[media] ${media.id} couldn’t remove its source checkpoints: ${error}`));
        }
        this.fullJobs.delete(file);
      } catch (error) {
        interrupted = signal.aborted;
        delete job.remainingSeconds;
        if (interrupted) {
          job.state = "uncached";
          job.queued = true;
          delete job.progress;
          this.fullJobs.delete(file);
          result("interrupted", ctx.shutdown.aborted ? "shutdown" : mediaSignal.aborted ? "media_stopped"
            : signal.reason === diskPressure ? "low_disk" : "low_memory");
        } else {
          job.state = "failed";
          result("failed");
          ctx.log(`[media] ${media.id} couldn’t cache its source preview: ${error}`);
        }
      } finally {
        await rm(temp, { force: true }).catch(() => {});
        // A track change while this ID was already queued could not enqueue a second turn. Hand the claim
        // back instead of deleting it. The automatic queue re-reads the selection, as does a direct request.
        const retry = ctx.db.transaction(() => {
          if (interrupted || cacheSourceChanged(ctx, media)) {
            return ctx.db.prepare("UPDATE source_cache_requests SET worker_pid = NULL WHERE media_id = ? AND worker_pid = ?").run(media.id, process.pid).changes;
          }
          ctx.db.prepare("DELETE FROM source_cache_requests WHERE media_id = ? AND worker_pid = ?").run(media.id, process.pid);
          return 0;
        }, "immediate")();
        this.fullRuns.delete(file);
        if (retry) {
          job.queued = true;
          if (!ctx.mediaSignal(media.projectId).aborted) queueSourceProxies(ctx, [media.id]);
        }
      }
    })(), media.projectId);
    this.fullRuns.set(file, run);
    return { status: job, run };
  }

  /**
   * What is kept on disk for this file alone: its proxy, its preview chunks, its full cache and that cache's
   * checkpoints. A cache under its hash serves every copy of the file, so it isn't one of them.
   */
  async filesOf(ctx: Ctx, media: SourceMedia): Promise<string[]> {
    const root = ctx.paths.proxies(media.projectId);
    const { local } = await previewIdentity(ctx.paths.media(media.projectId), media);
    return [join(root, media.id + ".mp4"), join(root, "audio-" + local + ".mp4"), join(root, "source-" + local),
      ...fullProxyVariants(root, [local], media.height, media.width, proxyExtOf(media)).flatMap(v => [v.file, sourceCheckpointDir(root, local, v.suffix)])];
  }

  /**
   * A single-track AAC preview for a sound-only recording with several audio tracks, keyed by the track Scarlet hears
   * (or all of them mixed) so playback hears the editor's choice instead of whichever track the player picks.
   */
  async audioPreview(ctx: Ctx, media: SourceMedia, signal: AbortSignal): Promise<string> {
    const lifetime = ctx.projectSignal(media.projectId);
    const root = ctx.paths.proxies(media.projectId);
    const identity = await previewIdentity(ctx.paths.media(media.projectId), media);
    const file = join(root, `audio-${identity.shared ?? identity.local}.mp4`);
    if ((await stat(file).catch(() => null))?.size) return file;

    while (true) {
      signal.throwIfAborted();
      lifetime.throwIfAborted();
      const same = this.encoding.get(file);
      if (same) { await same; return file; }
      if (this.encoding.size < 2) break;
      await Promise.race([...this.encoding.values()].map(job => job.catch(() => {})));
    }
    const job = ctx.track((async () => {
      await mkdir(root, { recursive: true });
      if ((await stat(file).catch(() => null))?.size) return;
      const temp = file + "." + randomUUID() + ".part.mp4";
      const started = performance.now();
      try {
        await ctx.render.makeProxy(identity.file, temp, { audioTrack: media.audioTrack, signal: lifetime });
        await identity.check();
        try { await rename(temp, file); }
        catch (error) { if (!(await stat(file).catch(() => null))?.size) throw error; }
        ctx.log(`[media] audio_preview_finished media=${logId(media.id)} project=${logId(media.projectId)} outcome=done elapsed_ms=${Math.round(performance.now() - started)}`);
      } catch (error) {
        ctx.log(`[media] audio_preview_finished media=${logId(media.id)} project=${logId(media.projectId)} outcome=${lifetime.aborted ? "interrupted" : "failed"} elapsed_ms=${Math.round(performance.now() - started)}` +
          (lifetime.aborted ? "" : ` ${clip(errorMessage(error))}`));
        throw error;
      } finally {
        await rm(temp, { force: true }).catch(() => {});
      }
    })().finally(() => this.encoding.delete(file)), media.projectId);
    this.encoding.set(file, job);
    await job;
    return file;
  }

  async get(ctx: Ctx, media: MediaWithStatus & { projectId: string }, index: number, signal: AbortSignal): Promise<string> {
    const lifetime = ctx.projectSignal(media.projectId);
    const start = index * SOURCE_PREVIEW_SECONDS;
    if (media.kind !== "video" || !media.duration || !Number.isSafeInteger(index) || index < 0 || start >= media.duration) {
      throw badRequest("bad_preview_range", "Preview chunk is outside the video");
    }
    const range = { start, end: Math.min(media.duration, start + SOURCE_PREVIEW_SECONDS) };
    const height = previewPixelHeight(media, Math.min(480, ctx.settings().render.previewHeight));
    const root = ctx.paths.proxies(media.projectId);
    const identity = await previewIdentity(ctx.paths.media(media.projectId), media);
    const early = join(root, "source-" + identity.local);
    // A fallback decoder may already be playing from the asset-local cache when hashing finishes.
    const dir = !identity.shared || (await stat(early).catch(() => null))?.isDirectory()
      ? early : join(root, "source-" + identity.shared);
    const file = join(dir, `v1-${height}-${index}.mp4`);
    const now = new Date();
    if (await utimes(file, now, now).then(() => true, () => false)) return file;

    // Coalesce range requests from the media element and avoid encoding stale queued seeks.
    while (true) {
      signal.throwIfAborted();
      lifetime.throwIfAborted();
      const same = this.encoding.get(file);
      if (same) { await same; return file; }
      if (this.encoding.size < 2) break;
      await Promise.race([...this.encoding.values()].map(job => job.catch(() => {})));
    }
    const job = ctx.track((async () => {
      await mkdir(dir, { recursive: true });
      if ((await stat(file).catch(() => null))?.size) return;
      const temp = file + "." + randomUUID() + ".part.mp4";
      try {
        await ctx.render.makeProxy(identity.file, temp, {
          height, range, audioTrack: media.audioTrack, hwaccel: ctx.settings().render.hwaccel, signal: lifetime,
          onFallback: stage => {
            let log = proxyFallbacks.get(ctx);
            if (!log) proxyFallbacks.set(ctx, log = throttledLog(ctx.log));
            log(`${media.id}/${stage}`, `[media] proxy_fallback media=${logId(media.id)} project=${logId(media.projectId)} height=${height} stage=${stage}`);
          },
        });
        await identity.check();
        try { await rename(temp, file); }
        catch (error) { if (!(await stat(file).catch(() => null))?.size) throw error; }
      } finally {
        await rm(temp, { force: true });
      }
      // Include every preview height in the per-source budget. Open files can be retried next time.
      const names = (await readdir(dir)).filter(name => /^v1-\d+-\d+\.mp4$/.test(name));
      if (names.length > 32) {
        const files = await Promise.all(names.map(async name => {
          const path = join(dir, name);
          return { path, time: (await stat(path).catch(() => null))?.mtimeMs ?? 0 };
        }));
        files.sort((a, b) => a.time - b.time);
        await Promise.all(files.filter(entry => entry.path !== file).slice(0, names.length - 32)
          .map(entry => rm(entry.path, { force: true }).catch(() => {})));
      }
    })().finally(() => this.encoding.delete(file)), media.projectId);
    this.encoding.set(file, job);
    await job;
    return file;
  }
}

/** One per engine, so imports, cut previews and the media routes join the same encodes. */
export const sourcePreviews = new SourcePreviews();

/** The videos waiting for a full preview copy, in the order they are made, one at a time, and the one being made. */
type ProxyQueue = { queued: Set<string>; waiting: string[]; worker?: Promise<void> };
const proxyQueue = new WeakMap<Ctx, ProxyQueue>();
const proxyStops = new WeakMap<Ctx, AbortController>();
const diskPressure = new DOMException("Low disk space", "AbortError");

/** Full source copies run outside the render queue. Keep their checkpoints and resume in order. */
export function sourcePreviewMemoryChanged(ctx: Ctx, limits: RenderLimits) {
  const disk = ctx.renders.waitingForCacheSpace;
  if (disk || limits.criticalMemory) {
    proxyStops.get(ctx)?.abort(disk ? diskPressure : undefined);
    return;
  }
  if (limits.lowMemory) return;
  const q = proxyQueue.get(ctx);
  if (q?.waiting.length) makeProxiesInTurn(ctx, q);
}

// A monitor lookup can arrive just before its source joins the queue. Keep only recent positions and
// never let a stale seek hold up the rest of a recording or survive an engine restart.
const positions = new WeakMap<Ctx, Map<string, { time: number; until: number }>>();
function takePriorityTime(ctx: Ctx, id: string) {
  const hints = positions.get(ctx);
  if (!hints) return;
  const hint = hints.get(id);
  if (!hint) return;
  hints.delete(id);
  if (performance.now() < hint.until) return hint.time;
}

// The window polls every cache's status, so a status that can't be read is logged once a minute, not once a poll.
const statusFailures = new WeakMap<Ctx, ReturnType<typeof throttledLog>>();
const proxyFallbacks = new WeakMap<Ctx, ReturnType<typeof throttledLog>>();

/**
 * Prepare complete proxies at the editing resolution, one source at a time, when the GPU can encode them.
 * Cut previews then decode small pictures with frequent keyframes instead of the originals.
 */
export function prepareSourceProxies(ctx: Ctx, mediaIds: Iterable<string>, request: boolean | "import" = false): void {
  if (ctx.shutdown.aborted || (request !== true && !ctx.options.prepareSourceProxies)) return;
  const initial = request === "import";
  const ids = [...new Set(mediaIds)].filter(id => initial || !proxyQueue.get(ctx)?.queued.has(id));
  if (request === true) return queueSourceProxies(ctx, ids);
  if (!ids.length) return;
  const previewHeight = ctx.settings().render.previewHeight;
  const videos: string[] = [];
  const graphics: string[] = [];
  for (const id of ids) {
    const media = ctx.repos.projects.getMedia(id);
    if (!media || media.status !== "ready") continue;
    if (media.kind === "video" && media.duration) videos.push(id);
    else if (isCacheableGraphic(media, previewHeight)) graphics.push(id);
  }
  const enqueueMissing = async (batch: string[]) => {
    // A playback section asks again as it starts. Check the same track, source stamp, size and
    // on-disk file as the player before writing a durable request. Limit parallel reads on linked media.
    for (let i = 0; i < batch.length && !ctx.shutdown.aborted; i += 8) {
      const missing = await Promise.all(batch.slice(i, i + 8).map(async id => {
        if (!initial && proxyQueue.get(ctx)?.queued.has(id)) return;
        try {
          const media = ctx.repos.projects.getMedia(id);
          if (!isCacheableSource(media, ctx.settings().render.previewHeight)) return;
          if (ctx.mediaSignal(media.projectId).aborted || !await sourcePreviews.fullFile(ctx, media)) return id;
        } catch {
          // Let the normal worker retry and report this file without dropping the others in its batch.
          return id;
        }
      }));
      const pending = missing.filter((id): id is string => id !== undefined);
      if (pending.length) queueSourceProxies(ctx, pending, initial);
    }
  };
  // Moving graphics taller than the editing preview are always worth shrinking once (even without a GPU encoder).
  if (graphics.length) void ctx.track(enqueueMissing(graphics));
  // The GPU answers before a video joins the queue, so only one that will be cached is written down as waiting.
  if (videos.length && ctx.render.hardwareProxies) {
    void ctx.track(ctx.render.hardwareProxies(ctx.settings().render.hwaccel)
      .then(gpu => gpu ? enqueueMissing(videos) : undefined)
      .catch(error => { if (!ctx.shutdown.aborted) ctx.log(`[media] couldn’t check for a GPU to prepare ${videos.length} source ${videos.length === 1 ? "proxy" : "proxies"}: ${error}`); }));
  }
}

/**
 * Each video waits its turn. Its request is written down as it joins, with no worker yet, so one still waiting when
 * the project pauses or Scarlet quits reads as held and is cached after resume or the next launch.
 */
function queueSourceProxies(ctx: Ctx, mediaIds: string[], initial = false): void {
  if (ctx.shutdown.aborted) return;
  let queue = proxyQueue.get(ctx);
  if (!queue) proxyQueue.set(ctx, queue = { queued: new Set(), waiting: [] });
  const q = queue;
  const pending = [...new Set(mediaIds)].filter(id => !q.queued.has(id));
  if (!pending.length && !initial) return;
  const added = ctx.db.prepare(`INSERT OR IGNORE INTO source_cache_requests (media_id, worker_pid, initial_import)
    SELECT m.id, NULL, ? FROM json_each(?) AS j JOIN media m ON m.id = j.value ORDER BY j.key
    RETURNING media_id`).all(initial, JSON.stringify(pending)) as { media_id: string }[];
  // Playback may already have claimed this video's first copy while the import checked GPU support.
  // Keep that worker and its place in the queue. The flag expires with the request when the copy finishes.
  if (initial && added.length < mediaIds.length) {
    ctx.db.prepare("UPDATE source_cache_requests SET initial_import = 1 WHERE media_id IN (SELECT value FROM json_each(?))")
      .run(JSON.stringify(mediaIds));
  }
  if (!pending.length) return;
  const registered = new Set(added.map(row => row.media_id));
  for (const id of pending) {
    if (registered.has(id)) ctx.log(`[media] proxy_queued media=${logId(id)}`);
    q.queued.add(id);
    q.waiting.push(id);
  }
  makeProxiesInTurn(ctx, q);
}

/** Make the waiting copies one after another, front of the line first, until none is left. */
function makeProxiesInTurn(ctx: Ctx, q: ProxyQueue): void {
  if (q.worker || ctx.shutdown.aborted || ctx.renders.waitingForCacheSpace || effectiveRenderLimits(ctx.settings()).lowMemory) return;
  q.worker = (async () => {
    for (let id = q.waiting.shift(); id !== undefined; id = q.waiting.shift()) {
      try {
        // A source proxy speeds later previews. Nobody waits for it, so it yields to the editor's playback.
        const result = await editorFirst.run(() => true, () => cacheInTurn(ctx, id!));
        if (result === "deferred") {
          q.waiting.unshift(id);
          break;
        }
        if (!result) ctx.db.prepare("DELETE FROM source_cache_requests WHERE media_id = ? AND worker_pid IS NULL").run(id);
      } catch (error) {
        if (!ctx.shutdown.aborted) ctx.log(`[media] ${id} couldn’t prepare its source proxy: ${error}`);
      }
      q.queued.delete(id);
    }
  })().finally(() => {
    q.worker = undefined;
    // A video that joined as the last turn ended still has its turn.
    if (q.waiting.length) makeProxiesInTurn(ctx, q);
  });
  // This promise may wait on another project. The encoder tracks its own project once it starts.
  void ctx.track(q.worker);
}

/**
 * Scarlet is reading this video's pictures from its original because its copy isn't made yet: its copy is made next.
 * On 2026-11-29 an editor imported about 50 camera files, and their copies were made one at a time in the order they
 * came in. A pass read four kinds of pictures (picture cuts, screen text, motion, edges) of a 17-minute 4K recording
 * from its original, each decode on its own, for hours, while that recording's copy waited behind dozens of others and
 * was never made. `kind` says what was read, for the log.
 */
export function wantSourceProxy(ctx: Ctx, mediaId: string, kind: string, sourceTime?: number): void {
  if (sourceTime !== undefined && Number.isFinite(sourceTime) && sourceTime >= 0) {
    let hints = positions.get(ctx);
    if (!hints) positions.set(ctx, hints = new Map());
    hints.delete(mediaId);
    hints.set(mediaId, { time: sourceTime, until: performance.now() + 30_000 });
    if (hints.size > 32) hints.delete(hints.keys().next().value!);
  }
  const q = proxyQueue.get(ctx);
  const ahead = q?.waiting.indexOf(mediaId) ?? -1;
  if (!q || ahead <= 0) return;
  q.waiting.splice(ahead, 1);
  q.waiting.unshift(mediaId);
  ctx.log(`[media] proxy_moved_up media=${logId(mediaId)} kind=${kind} ahead=${ahead}`);
}

/** One queued video's turn. False when it isn't a video Scarlet can cache, so its request can go. */
async function cacheInTurn(ctx: Ctx, id: string): Promise<boolean | "deferred"> {
  // A quit or a pause keeps the request for the next launch or resume.
  while (!ctx.shutdown.aborted) {
    const media = ctx.repos.projects.getMedia(id);
    if (!isCacheableSource(media, ctx.settings().render.previewHeight)) return false;
    if (ctx.mediaSignal(media.projectId).aborted) break;
    if (ctx.renders.waitingForCacheSpace || effectiveRenderLimits(ctx.settings()).lowMemory) return "deferred";
    const { status, run } = await sourcePreviews.full(ctx, media, true);
    await run;
    // A turn still in the queue owns its own retry if the pause ended before its worker handed back the job.
    if (!status.queued && !cacheSourceChanged(ctx, media)) break;
  }
  return true;
}

export function recoverSourcePreviews(ctx: Ctx, projectId?: string) {
  const requests = ctx.db.prepare(`SELECT m.id, r.worker_pid FROM source_cache_requests r JOIN media m ON m.id = r.media_id
    JOIN projects p ON p.id = m.project_id WHERE p.deleted_at IS NULL AND p.media_paused = 0
    AND (? IS NULL OR p.id = ?)`).all(projectId ?? null, projectId ?? null) as { id: string; worker_pid: number | null }[];
  prepareSourceProxies(ctx, requests.filter(r => !r.worker_pid || !engineIsAlive(ctx, r.worker_pid)).map(row => row.id), true);
}

/** Every ready video's full-length cache. Only reads files and state, so the UI can poll it. */
export async function sourceCacheStatuses(ctx: Ctx, projectId: string): Promise<SourceCacheStatus[]> {
  const queue = proxyQueue.get(ctx)?.queued;
  const videos = ctx.repos.projects.listMedia(projectId).filter(m => m.kind === "video" && m.status === "ready" && m.duration);
  if (!videos.length) return [];
  const requests = ctx.db.prepare(`SELECT r.media_id, r.worker_pid, r.initial_import FROM source_cache_requests r JOIN media m ON m.id = r.media_id
    WHERE m.project_id = ?`).all(projectId) as Array<CacheRequest & { media_id: string }>;
  const poll: CachePoll = { requests: new Map(requests.map(row => [row.media_id, row])), previewHeight: ctx.settings().render.previewHeight };
  // All resolutions and legacy encodes live in one directory. Check the sizes of
  // present candidates only. The next poll sees any file published in the meantime.
  try { poll.files = new Set(await readdir(ctx.paths.proxies(projectId))); }
  catch { /* A directory that cannot be listed may still allow individual files to be read. */ }
  let failed = statusFailures.get(ctx);
  if (!failed) statusFailures.set(ctx, failed = throttledLog(line => ctx.log(line)));
  return Promise.all(videos.map(async media => {
    const { status } = await sourcePreviews.full(ctx, { ...media, projectId }, false, poll)
      .catch((error): { status: PlaybackCacheStatus } => {
        failed(media.id, `[media] ${media.id} couldn’t read its playback cache: ${(error as Error).message}`);
        return { status: { state: "failed" } };
      });
    const { fileKey: _fileKey, ...rest } = status;
    const queued = rest.state === "uncached" && (queue?.has(media.id) || poll.requests.has(media.id));
    const initial = (queued || rest.state === "caching") && poll.requests.get(media.id)?.initial_import;
    return { mediaId: media.id, ...rest, ...(queued ? { queued } : {}), ...(initial ? { initial: true } : {}) };
  }));
}
