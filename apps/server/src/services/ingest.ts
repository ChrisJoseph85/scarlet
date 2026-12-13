import { createHash, randomUUID } from "node:crypto";
import { createReadStream, createWriteStream, existsSync, renameSync, unlinkSync } from "node:fs";
import { realpath, rename, rm, stat, statfs, writeFile } from "node:fs/promises";
import { basename, extname, isAbsolute, join } from "node:path";
import { pipeline } from "node:stream/promises";
import { fileInDirectory, heardAudio, heardAudioKey, isLinkedMedia, mediaFilePath, resolveMediaFile } from "@scarlet/render";
import { decodeImportFilename, importLinkFilename, type LibraryMediaFile, type User } from "@scarlet/shared";
import { clock, hasInitialTimeline, newId, previewPixelHeight, ProjectSettings, videoFormat, type MediaAsset, type MediaKind, type Project } from "@scarlet/timeline";
import { engineIsAlive, type Ctx } from "../context.js";
import { now } from "../db.js";
import { readMissingColors } from "./mediaColor.js";
import { badRequest, conflict, HttpError, notFound } from "../errors.js";
import { clip, humanDuration, logId } from "../logText.js";
import type { MediaWithStatus } from "../repo/projects.js";
import { importTranscriptionPolicy } from "../transcribe/index.js";
import { errorMessage, sameStamp } from "../util.js";
import { actorFor, logActivity, quote } from "./activity.js";
import { audioLane } from "./audioWork.js";
import { hearsSameTrack, publishMediaSelection, remakeTrackPreview } from "./audioTrackChange.js";
import { assertDiskSpace, IMPORT_RESERVE_BYTES } from "./diskSpace.js";
import { editorFirst } from "./editorFirst.js";
import { awaitingVideoFormat, chosenAt } from "./filesOnTheWay.js";
import { downloadGoogleDrive, type ResolvedGoogleDriveFile } from "./googleDrive.js";
import { downloadImport } from "./importUrl.js";
import { checkLibraryVideo } from "./libraryMedia.js";
import { hasDependentMediaLinks, isProjectFile, syncLinkedMediaAllowlist } from "./mediaPath.js";
import { quietProgress } from "./progressSave.js";
import { emissionStorePaths } from "./recordingAudio.js";
import { savedSpeakerTurns } from "./recordingSpeakers.js";
import { prepareSourceProxies, sourcePreviews } from "./sourcePreviews.js";
import { cloneOrSteadyCopy, tryCloneFile } from "./steadyCopy.js";
import { cancelTask } from "./tasks.js";
import { recoverImportTranscriptions, startImportTranscription } from "./transcription.js";
import { saveTransferredVideoToDefaultFolder } from "./videoFolders.js";
import { everyWaveform } from "./waveforms.js";
import { recordMediaAdded } from "../telemetry/events.js";

const GiB = 1024 ** 3;
const URL_IMPORT_BYTES = 64 * GiB;
const DOWNLOAD_DISK_CHECK = 8 * 1024 ** 2;
const URL_IMPORT_TIMEOUT_MS = 6 * 60 * 60 * 1000;
const URL_IMPORT_RETRY_MS = [1_000, 3_000, 8_000];
const URL_IMPORT_MAX_ATTEMPTS = URL_IMPORT_RETRY_MS.length + 1;

const activeImports = new WeakMap<Ctx, Map<string, Promise<MediaWithStatus>>>();

export function activeImportMap(ctx: Ctx): Map<string, Promise<MediaWithStatus>> {
  let map = activeImports.get(ctx);
  if (!map) {
    map = new Map();
    activeImports.set(ctx, map);
  }
  return map;
}

type DownloadRevision = { etag: string; total?: number };

export interface PersistedUrlImport {
  cloudConsent?: string;
  revision?: DownloadRevision;
  importId: string;
  projectId: string;
  url: string;
  name?: string;
  kind?: MediaKind;
  deferFormat?: boolean;
  by?: MediaAsset["provenance"];
  uploadedBy?: string;
}

export function persistUrlImport(ctx: Ctx, job: PersistedUrlImport): void {
  ctx.db.prepare(
    `INSERT INTO url_imports (id, project_id, worker_pid, json, created_at)
     VALUES (?, ?, ?, ?, ?)`,
  ).run(job.importId, job.projectId, process.pid, JSON.stringify(job), now());
}

export function releaseUrlImport(ctx: Ctx, importId: string): void {
  ctx.db.prepare("UPDATE url_imports SET worker_pid = NULL WHERE id = ? AND worker_pid = ?").run(importId, process.pid);
}

function deleteUrlImport(ctx: Ctx, importId: string, worker: number | null = process.pid) {
  return ctx.db.prepare("DELETE FROM url_imports WHERE id = ? AND worker_pid IS ?").run(importId, worker).changes;
}

type ImportPolicy = Awaited<ReturnType<typeof importTranscriptionPolicy>>;
const urlReplays = new WeakMap<Promise<MediaWithStatus>, { url: string; waiting: Set<AbortSignal> }>();

/** A replacement window can arrive before the old request notices its connection closed. */
export function joinUrlImport(running: Promise<MediaWithStatus>, url: string, signal: AbortSignal) {
  const active = urlReplays.get(running);
  if (active && active.url !== url) throw conflict("import_changed", "This download belongs to another file. Add the file again.");
  active?.waiting.add(signal);
  return running;
}

/** The desktop replays pending imports on startup too, including projects the background sweep skipped.
 * The first request owns the consent and file revision. Only a new request can supply fresh consent. */
export function importUrlRequest(ctx: Ctx, request: PersistedUrlImport, transcription: ImportPolicy, signal: AbortSignal) {
  const job = ctx.db.transaction(() => {
    const row = ctx.db.prepare("SELECT project_id, worker_pid, json FROM url_imports WHERE id = ?").get(request.importId) as
      { project_id: string; worker_pid: number | null; json: string } | undefined;
    if (!row) {
      persistUrlImport(ctx, request);
      return request;
    }
    const saved = JSON.parse(row.json) as PersistedUrlImport;
    if (row.project_id !== request.projectId || saved.projectId !== request.projectId || saved.importId !== request.importId || saved.url !== request.url)
      throw conflict("import_changed", "This download belongs to another file. Add the file again.");
    if (row.worker_pid !== null && engineIsAlive(ctx, row.worker_pid))
      throw conflict("import_busy", "Another Scarlet window is already downloading this file.");
    ctx.db.prepare("UPDATE url_imports SET worker_pid = ? WHERE id = ?").run(process.pid, request.importId);
    return saved;
  }, "immediate")();
  return runUrlImport(ctx, job, signal, job === request ? transcription : undefined);
}

/** Publish the in-flight promise before waiting for a provider so a simultaneous replay joins the same download. */
function runUrlImport(ctx: Ctx, job: PersistedUrlImport, signal?: AbortSignal, initialPolicy?: ImportPolicy) {
  const map = activeImportMap(ctx);
  const key = JSON.stringify([job.projectId, job.importId]);
  const waiting = new Set<AbortSignal>();
  const running = (async () => {
    const transcription = initialPolicy ?? await importTranscriptionPolicy(ctx, job.cloudConsent ?? null);
    return ingestMedia(ctx, { id: job.projectId }, {
      type: "url", url: job.url, importId: job.importId, revision: job.revision, signal,
    }, { name: job.name, kind: job.kind, deferFormat: job.deferFormat, by: job.by, uploadedBy: job.uploadedBy, transcription });
  })().then(media => {
    deleteUrlImport(ctx, job.importId);
    return media;
  }, error => {
    // Keep the exact latest revision for a connected retry. An ordinary Cancel must not restart at launch.
    const handoff = error instanceof HttpError && error.code === "download_cancelled" && [...waiting].some(s => !s.aborted);
    if (ctx.shutdown.aborted || handoff) releaseUrlImport(ctx, job.importId);
    else ctx.db.transaction(() => {
      // Once the revision is discarded, its prefix can never be resumed. Remove it before
      // another engine can reuse the same import id and start writing a new download.
      if (!deleteUrlImport(ctx, job.importId)) return;
      try { unlinkSync(join(ctx.paths.media(job.projectId), `.url-${job.importId}.part`)); }
      catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "ENOENT") ctx.log(`[ingest] couldn't remove the partial download for ${logId(job.importId)}`);
      }
    }, "immediate")();
    throw error;
  }).finally(() => {
    if (map.get(key) === running) map.delete(key);
  });
  urlReplays.set(running, { url: job.url, waiting });
  map.set(key, running);
  return running;
}

function isTransientUrlError(error: unknown): boolean {
  if (error instanceof HttpError) return (error.status >= 500 && error.status !== 507) || error.status === 408 || error.status === 429;
  if (!(error instanceof Error)) return false;
  if (error.name === "AbortError") return false;
  const code = (error as NodeJS.ErrnoException & { cause?: { code?: string } }).code
    ?? (error as { cause?: { code?: string } }).cause?.code
    ?? "";
  if (["ECONNRESET", "ETIMEDOUT", "EPIPE", "ENETUNREACH", "EHOSTUNREACH", "EAI_AGAIN", "ECONNABORTED", "UND_ERR_SOCKET"].includes(code)) {
    return true;
  }
  return /socket hang up|timed out|premature close|aborted|network|econnreset/i.test(error.message);
}

// A weak ETag can describe two byte-different encodes. Never append with one, or with no validator.
function strongETag(value?: string) {
  return value && /^"[\x21\x23-\x7e\x80-\xff]*"$/.test(value) ? value : undefined;
}

const invalidRange = () => badRequest("download_incomplete", "The server returned an incomplete or inconsistent file. Download it locally and add the file.");

function downloadRange(response: DownloadResponse, offset: number) {
  const match = /^bytes (\d+)-(\d+)\/(\d+)$/i.exec(response.headers["content-range"]?.trim() ?? "");
  if (!match) throw invalidRange();
  const start = Number(match[1]), end = Number(match[2]), total = Number(match[3]);
  const declared = response.headers["content-length"];
  if (![start, end, total].every(Number.isSafeInteger) || start !== offset || end < start || end >= total ||
      (declared !== undefined && Number(declared) !== end - start + 1)) throw invalidRange();
  return { end: end + 1, total };
}

function waitAbortable(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    timer.unref();
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

export async function recoverUrlImports(ctx: Ctx, projectId?: string): Promise<void> {
  if (ctx.shutdown.aborted) return;
  const rows = ctx.db.prepare(
    `SELECT u.id, u.project_id, u.worker_pid, u.json, p.deleted_at, p.media_paused, p.archived
     FROM url_imports u LEFT JOIN projects p ON p.id = u.project_id
     WHERE (? IS NULL OR u.project_id = ?)
     ORDER BY u.created_at ASC`,
  ).all(projectId ?? null, projectId ?? null) as Array<{
    id: string; project_id: string; worker_pid: number | null; json: string;
    deleted_at: string | null; media_paused: number | null; archived: number | null;
  }>;
  const claim = ctx.db.prepare("UPDATE url_imports SET worker_pid = ? WHERE id = ? AND worker_pid IS ? AND json = ?");
  const map = activeImportMap(ctx);
  for (const row of rows) {
    if (ctx.shutdown.aborted) return;
    const key = JSON.stringify([row.project_id, row.id]);
    if (map.has(key)) continue;
    if (row.worker_pid !== null && engineIsAlive(ctx, row.worker_pid)) continue;
    if (row.deleted_at || row.media_paused === null) {
      deleteUrlImport(ctx, row.id, row.worker_pid);
      continue;
    }
    if (row.media_paused || row.archived) {
      if (row.worker_pid !== null) ctx.db.prepare("UPDATE url_imports SET worker_pid = NULL WHERE id = ? AND worker_pid = ?").run(row.id, row.worker_pid);
      continue;
    }
    if (ctx.repos.projects.importedMedia(row.project_id, row.id)) {
      deleteUrlImport(ctx, row.id, row.worker_pid);
      continue;
    }
    if (!claim.run(process.pid, row.id, row.worker_pid, row.json).changes) continue;
    let job: PersistedUrlImport;
    try {
      job = JSON.parse(row.json) as PersistedUrlImport;
    } catch {
      deleteUrlImport(ctx, row.id);
      continue;
    }
    ctx.log(`[ingest] resuming interrupted URL import id=${logId(job.importId)} project=${logId(job.projectId)}`);
    const running = runUrlImport(ctx, job);
    void ctx.track(running.catch(error => {
      if (!ctx.shutdown.aborted) ctx.log(`[ingest] resumed URL import id=${logId(job.importId)} failed: ${errorMessage(error)}`);
    }), job.projectId);
  }
}
function configuredBytes(text: string | undefined, fallback: number) {
  const value = Number(text);
  return Number.isSafeInteger(value) && value > 0 ? value : fallback;
}
const byteCount = (bytes: number) => bytes % GiB === 0 ? `${bytes / GiB} GiB` : `${bytes} bytes`;

/** The original is already on disk when an ingest row is created. Replay unfinished
 * preparations one at a time so reopening a library does not flood ffmpeg. */
export async function recoverIngest(ctx: Ctx, projectId?: string) {
  const pending = ctx.db.prepare(`SELECT m.id, m.ingest_pid, (p.deleted_at IS NOT NULL OR p.media_paused) AS stopped
    FROM media m JOIN projects p ON p.id = m.project_id
    WHERE m.status = 'ingesting' AND (? IS NULL OR p.id = ?) ORDER BY m.created_at`)
    .all(projectId ?? null, projectId ?? null) as Array<{ id: string; ingest_pid: number | null; stopped: number }>;
  const claim = ctx.db.prepare("UPDATE media SET ingest_pid = ? WHERE id = ? AND status = 'ingesting' AND ingest_pid IS ?");
  for (const { id, ingest_pid: owner, stopped } of pending) {
    if (owner !== null && engineIsAlive(ctx, owner)) continue;
    if (stopped) {
      if (owner !== null) ctx.db.prepare("UPDATE media SET ingest_pid = NULL WHERE id = ? AND ingest_pid = ?").run(id, owner);
      continue;
    }
    if (!claim.run(process.pid, id, owner).changes) continue;
    const media = ctx.repos.projects.getMedia(id);
    if (!media) continue;
    const { projectId, status: _s, error: _e, ...asset } = media;
    // A pre-upgrade encode may have left a partial MP4. Never publish it as playable.
    if (asset.kind === "video" && asset.duration && asset.preparation?.stage !== "waveform") {
      asset.previewMode = "on-demand";
    }
    // Locate can also leave an unfinished fingerprint. Its relink was recorded alongside the new path.
    const relinked = asset.kind === "video" && !!ctx.db.prepare(`SELECT 1 FROM activity
      WHERE project_id = ? AND type = 'media.relinked' AND json_extract(json, '$.data.mediaId') = ? LIMIT 1`).get(projectId, id);
    await ctx.track(backgroundIngest(ctx, projectId, asset, !relinked), projectId);
  }
}

/** Resume unfinished preparations without holding up the caller. */
export function recoverIngestInBackground(ctx: Ctx, projectId?: string): void {
  void ctx.track(recoverIngest(ctx, projectId).catch(error => {
    if (!ctx.shutdown.aborted) ctx.log(`[ingest] preparing unfinished imports stopped part-way: ${errorMessage(error)}`);
  }));
}

/**
 * Take up a library's or a project's imports when it comes back: at launch, out of the Trash, unpaused or unarchived.
 * Unfinished preparations go on, and imports left ready without their transcription begin it, side by side: the
 * preparations run one at a time and each waits for its own transcription, so the imports already ready don't wait
 * behind them. One finishing during the sweep can't be transcribed twice, since a transcription is claimed only once.
 */
export function resumeImportsInBackground(ctx: Ctx, projectId?: string): void {
  recoverIngestInBackground(ctx, projectId);
  void ctx.track(recoverUrlImports(ctx, projectId).catch(error => {
    if (!ctx.shutdown.aborted) ctx.log(`[ingest] resuming interrupted URL imports stopped part-way: ${errorMessage(error)}`);
  }));
  void ctx.track(recoverImportTranscriptions(ctx, projectId).catch(error => {
    if (!ctx.shutdown.aborted) ctx.log(`[ingest] starting transcriptions left unbegun stopped part-way: ${errorMessage(error)}`);
  }));
  void ctx.track(readMissingColors(ctx, projectId).catch(error => {
    if (!ctx.shutdown.aborted) ctx.log(`[ingest] reading the colour of earlier imports stopped part-way: ${errorMessage(error)}`);
  }));
}

export type IngestSource =
  | { type: "upload"; path: string; hash: string; importId?: string }
  | { type: "path"; path: string; importId?: string; hash?: string; signal?: AbortSignal; verify?: (linkedPath?: string) => Promise<void> }
  | { type: "url"; url: string; signal?: AbortSignal; importId?: string; revision?: DownloadRevision }
  | { type: "google-drive"; file: ResolvedGoogleDriveFile; importId: string; signal: AbortSignal; onProgress: (received: number) => void };

/** Google Drive share links → direct download; other URLs unchanged. */
export function normalizeImportUrl(url: string): string {
  const m = /drive\.google\.com\/file\/d\/([^/?#]+)/.exec(url) ?? /drive\.google\.com\/open\?id=([^&#]+)/.exec(url);
  if (m) return `https://drive.google.com/uc?export=download&id=${m[1]}&confirm=t`;
  return url;
}

function safeExt(name: string): string {
  const ext = extname(name).toLowerCase().replace(/[^a-z0-9.]/g, "");
  return ext && ext.length <= 8 ? ext : ".bin";
}

function filenameFromResponse(cd: string | undefined, url: string): string {
  const m = cd && (/filename\*=UTF-8''([^;]+)/i.exec(cd) ?? /filename="?([^";]+)"?/i.exec(cd));
  return m?.[1] ? decodeImportFilename(m[1]) : importLinkFilename(url)?.name ?? "download";
}

/** Hash incoming bytes as they are staged, without rereading an upload or download. */
export async function writeHashedFile(file: string, source: AsyncIterable<Uint8Array>, signal?: AbortSignal, flag: "wx" | "w" = "wx") {
  const hash = createHash("sha256");
  async function* chunks() {
    for await (const chunk of source) {
      hash.update(chunk);
      yield chunk;
    }
  }
  await writeFile(file, chunks(), { flag, signal });
  return hash.digest("hex");
}

/** A linked upload may have no declared length. Check before creating a file and again as each 8 MiB arrives. */
export async function guardMediaUpload(directory: string, declared: number, env?: NodeJS.ProcessEnv) {
  let remaining = Number.isSafeInteger(declared) && declared > 0 ? declared : 0;
  const check = async (next: number) => {
    const bytes = Math.max(next, remaining || DOWNLOAD_DISK_CHECK);
    await assertDiskSpace(directory, IMPORT_RESERVE_BYTES + bytes, "receive this file", env);
    return Math.min(bytes, DOWNLOAD_DISK_CHECK);
  };
  let allowed = await check(0);
  return async function* (input: AsyncIterable<Uint8Array>) {
    for await (const chunk of input) {
      if (chunk.byteLength > allowed) allowed = await check(chunk.byteLength);
      allowed -= chunk.byteLength;
      remaining = Math.max(0, remaining - chunk.byteLength);
      yield chunk;
    }
  };
}

// Share the balance across simultaneous URL imports on the same volume. A filesystem sample
// can still include blocks that an in-flight write is about to consume.
type DownloadSpace = { available: number; written: number; pending: number; users: number; refresh?: Promise<void> };
const downloadSpace = new Map<number, DownloadSpace>();

type DownloadResponse = Awaited<ReturnType<typeof downloadImport>> | Awaited<ReturnType<typeof downloadGoogleDrive>>;

async function* downloadChunks(directory: string, response: DownloadResponse, env: NodeJS.ProcessEnv, initialReceived = 0, total?: number) {
  const maxBytes = configuredBytes(env.SCARLET_URL_IMPORT_MAX_BYTES, URL_IMPORT_BYTES);
  const reserve = configuredBytes(env.SCARLET_URL_IMPORT_RESERVE_BYTES, IMPORT_RESERVE_BYTES);
  const tooLarge = () => new HttpError(413, "download_too_large", `URL imports can be up to ${byteCount(maxBytes)}. For a larger recording, add a local file.`);
  const noSpace = () => new HttpError(507, "insufficient_space", `There is not enough free space for this import. Keep at least ${byteCount(reserve)} free on the library drive.`);
  const declared = Number(response.headers["content-length"]);
  if (declared + initialReceived > maxBytes || (total !== undefined && total > maxBytes)) throw tooLarge();
  const { dev } = await stat(directory);
  const space: DownloadSpace = downloadSpace.get(dev) ?? { available: 0, written: 0, pending: 0, users: 0 };
  downloadSpace.set(dev, space);
  space.users++;
  const refresh = () => {
    if (!space.refresh) {
      const pending = space.pending;
      space.refresh = statfs(directory).then(disk => {
        space.available = disk.bavail * disk.bsize - pending;
        space.written = 0;
      }).finally(() => { space.refresh = undefined; });
    }
    return space.refresh;
  };
  try {
    await refresh();
    if (declared > space.available - reserve) throw noSpace();
    let received = initialReceived;
    for await (const chunk of response as AsyncIterable<Buffer>) {
      const bytes = chunk.byteLength;
      received += bytes;
      if (received > maxBytes) throw tooLarge();
      if (space.refresh || space.written >= DOWNLOAD_DISK_CHECK || bytes > space.available - reserve) await refresh();
      if (bytes > space.available - reserve) throw noSpace();
      space.available -= bytes;
      space.written += bytes;
      space.pending += bytes;
      try { yield chunk; }
      finally { space.pending -= bytes; }
    }
  } finally {
    if (--space.users === 0) downloadSpace.delete(dev);
  }
}

function nextTakeName(ctx: Ctx, projectId: string, name: string) {
  const ext = extname(name);
  const stem = name.slice(0, name.length - ext.length);
  const suffix = /\s+v(\d{1,9})$/i;
  const title = stem.replace(suffix, "");
  let version = Math.max(1, Number(suffix.exec(stem)?.[1] ?? 1));
  const rows = ctx.db.prepare("SELECT json_extract(json, '$.name') AS name FROM media WHERE project_id = ?").all(projectId) as { name: string }[];
  for (const row of rows) {
    if (!row.name.toLowerCase().endsWith(ext.toLowerCase())) continue;
    const existing = row.name.slice(0, -ext.length);
    if (existing.replace(suffix, "").toLowerCase() !== title.toLowerCase()) continue;
    version = Math.max(version, Number(suffix.exec(existing)?.[1] ?? 1) + 1);
  }
  return title + " v" + version + ext;
}

// File-picker imports can publish several large recordings in quick succession.
const hashQueue = new WeakMap<Ctx, Promise<void>>();

export async function ingestMedia(
  ctx: Ctx,
  project: Pick<Project, "id">,
  source: IngestSource,
  opts: { name?: string; versionedTake?: boolean; kind?: MediaKind; deferFormat?: boolean; forceLibraryCopy?: boolean; hideSourcePath?: boolean; saveTransferredVideo?: boolean; by?: MediaAsset["provenance"]; source?: MediaAsset["source"]; uploadedBy?: string; transcription: Awaited<ReturnType<typeof importTranscriptionPolicy>>; checkAttempt?: () => void; tryClone?: typeof tryCloneFile },
): Promise<MediaWithStatus> {
  const projectSignal = ctx.projectSignal(project.id);
  const clientSignal = source.type === "upload" ? undefined : source.signal;
  const cancelled = () => source.type === "path" ? new HttpError(408, "import_cancelled", "The import was cancelled.")
    : new HttpError(408, "download_cancelled", "The URL import was cancelled.");
  if (clientSignal?.aborted) throw cancelled();
  const signal = clientSignal ? AbortSignal.any([projectSignal, clientSignal]) : projectSignal;
  signal.throwIfAborted();
  ctx.paths.ensureProject(project.id);
  const mediaId = newId("med");
  let name = opts.name ?? "media";
  const mediaDir = ctx.paths.media(project.id);
  let hash = source.type === "upload" || source.type === "path" ? source.hash : undefined;
  let onBytesRead: ((bytes: number) => void) | undefined;
  let linked = false;
  let linkedPath: string | undefined;

  if (source.type === "url" || source.type === "google-drive") {
    const drive = source.type === "google-drive" ? source : undefined;
    const url = source.type === "url" ? normalizeImportUrl(source.url) : "";
    if (drive) name = drive.file.name;
    const deadline = AbortSignal.timeout(URL_IMPORT_TIMEOUT_MS);
    const downloadSignal = AbortSignal.any([signal, deadline]);
    const timeout = () => new HttpError(408, "download_timed_out", "This URL import exceeded six hours. Download the recording locally and add the file.");
    // The address itself stays out of the log: its query can carry a share token.
    const began = performance.now();
    const ids = `media=${logId(mediaId)} project=${logId(project.id)}`;
    // A file system message names the library's path, so an error with a code is logged by its code.
    const why = (error: unknown) => deadline.aborted ? "timed out" : clientSignal?.aborted ? "cancelled" : signal.aborted ? "stopped"
      : error instanceof HttpError ? `${error.code}: ${clip(error.message)}`
      : typeof (error as NodeJS.ErrnoException | undefined)?.code === "string" ? (error as NodeJS.ErrnoException).code! : clip(errorMessage(error));
    const resumable = Boolean(source.importId);
    const partial = resumable ? join(mediaDir, `.${drive ? "drive" : "url"}-${source.importId}.part`) : join(mediaDir, `.${mediaId}.part`);
    const maxAttempts = resumable ? URL_IMPORT_MAX_ATTEMPTS : 1;

    let revision = source.type === "url" && strongETag(source.revision?.etag) ? source.revision : undefined;
    let attempt = 0;
    let restarted = false;
    while (true) {
      let resumeOffset = 0;
      if (drive || revision) {
        const existing = await stat(partial).catch(() => null);
        if (existing?.isFile() && existing.size > 0) resumeOffset = existing.size;
      }
      if (revision?.total !== undefined && resumeOffset >= revision.total) resumeOffset = 0;
      // Without a Drive checksum, a partial from an earlier attempt could belong to a different revision.
      if (drive && (resumeOffset >= drive.file.size || !(drive.file.sha256Checksum || drive.file.md5Checksum))) resumeOffset = 0;
      let res: DownloadResponse;
      try {
        res = drive ? await downloadGoogleDrive(ctx, drive.file, downloadSignal, resumeOffset)
          : resumeOffset > 0 ? await downloadImport(new URL(url), downloadSignal, resumeOffset, revision?.etag)
          : await downloadImport(new URL(url), downloadSignal);
      } catch (error) {
        const retryable = resumable && attempt < maxAttempts - 1
          && !deadline.aborted && !clientSignal?.aborted && !signal.aborted && isTransientUrlError(error);
        if (retryable) {
          ctx.log(`[ingest] url import ${ids} retry ${attempt + 1}/${maxAttempts - 1} after ${why(error)}`);
          await waitAbortable(URL_IMPORT_RETRY_MS[attempt++]!, downloadSignal).catch(() => undefined);
          continue;
        }
        ctx.log(`[ingest] url import ${ids} couldn't start after ${humanDuration(performance.now() - began)}: ${why(error)}`);
        if (drive && !clientSignal?.aborted && !ctx.shutdown.aborted && !isTransientUrlError(error)) await rm(partial, { force: true });
        if (deadline.aborted) throw timeout();
        if (clientSignal?.aborted) throw cancelled();
        // A lookup, connection, certificate or timeout failure is about the address, not a fault in the engine.
        if (error instanceof HttpError || signal.aborted) throw error;
        throw badRequest("download_failed", `Couldn’t download that URL: ${errorMessage(error)}`);
      }

      const appending = resumeOffset > 0 && res.statusCode === 206;
      const startOffset = appending ? resumeOffset : 0;
      let received = startOffset;
      // Drive may provide only MD5 for an older original. Prefer SHA-256, which Scarlet already computes.
      const md5 = drive?.file.md5Checksum && !drive.file.sha256Checksum ? createHash("md5") : undefined;
      const changed = () => badRequest("drive_file_changed", "This download didn’t match the file in Google Drive. Select the file again.");
      async function* counted(chunks: AsyncIterable<Buffer>) {
        for await (const chunk of chunks) {
          received += chunk.byteLength;
          if (drive && received > drive.file.size) throw changed();
          if (!appending) md5?.update(chunk);
          drive?.onProgress(received);
          yield chunk;
        }
      }
      let keepPartial = false;
      try {
        // Drive already checks its exact suffix against the selected file. Ordinary URLs can cap a range
        // well before EOF, so validate each response and continue until the final byte is on disk.
        const range = !drive && res.statusCode === 206 ? downloadRange(res, startOffset) : undefined;
        const declared = res.headers["content-length"];
        const expectedEnd = range?.end ?? (declared === undefined ? undefined : Number(declared));
        if (!drive) {
          if (!range && res.headers["content-range"] !== undefined) throw invalidRange();
          if (!opts.name && (!appending || name === "media" || res.headers["content-disposition"])) {
            name = filenameFromResponse(res.headers["content-disposition"], url);
          }
          const previous = revision;
          const etag = strongETag(res.headers.etag);
          if (appending) {
            if (!revision || (res.headers.etag !== undefined && etag !== revision.etag) ||
                (revision.total !== undefined && range?.total !== revision.total)) {
              if (restarted) throw invalidRange();
              restarted = true;
              res.destroy();
              await rm(partial, { force: true });
              revision = undefined;
              continue;
            }
            if (revision.total === undefined && range) revision = { ...revision, total: range.total };
          } else {
            // A 200 to If-Range starts a new revision. Discard the old bytes before persisting the new
            // validator, so recovery after a crash can never append to the wrong prefix.
            if (resumable || resumeOffset) await rm(partial, { force: true });
            revision = etag ? { etag, total: range?.total ?? expectedEnd } : undefined;
          }
          if (range && range.end < range.total && !revision) throw invalidRange();
          if (source.importId && (!appending || revision !== previous)) {
            ctx.db.prepare(`UPDATE url_imports SET json = json_set(json, '$.revision', json(?))
              WHERE id = ? AND project_id = ? AND worker_pid = ?`).run(JSON.stringify(revision ?? null), source.importId, project.id, process.pid);
          }
        }
        drive?.onProgress(startOffset);
        const body = counted(downloadChunks(mediaDir, res, ctx.options.env ?? process.env, startOffset, range?.total));
        if (appending) {
          await pipeline(body, createWriteStream(partial, { flags: "a" }), { signal: downloadSignal });
          downloadSignal.throwIfAborted();
        } else {
          hash = await writeHashedFile(partial, body, downloadSignal, resumable ? "w" : "wx");
          downloadSignal.throwIfAborted();
        }
        if (!drive && expectedEnd !== undefined && received !== expectedEnd) throw invalidRange();
        if (range && (await stat(partial)).size !== received) throw invalidRange();
        if (range && received < range.total) {
          res.destroy();
          continue;
        }
        if (appending) {
          if (md5) {
            // Hash both the old prefix and the new suffix in one read after the network stream is closed.
            const sha = createHash("sha256");
            for await (const chunk of createReadStream(partial, { signal: downloadSignal })) {
              sha.update(chunk);
              md5.update(chunk);
            }
            hash = sha.digest("hex");
          } else hash = await ctx.render.hashFile(partial, undefined, downloadSignal);
        }
        if (drive) {
          if (received < drive.file.size) throw new HttpError(502, "drive_incomplete", "The Google Drive download stopped early. Try again.");
          if ((drive.file.sha256Checksum && hash !== drive.file.sha256Checksum) ||
              (md5 && md5.digest("hex") !== drive.file.md5Checksum)) throw changed();
        }
        await rename(partial, join(mediaDir, mediaId + safeExt(name)));
        ctx.log(`[ingest] url import ${ids} downloaded ${received} bytes${appending ? ` (resumed from ${startOffset})` : ""} in ${humanDuration(performance.now() - began)}`);
        res.destroy();
        break;
      } catch (error) {
        const retryable = resumable && attempt < maxAttempts - 1
          && !deadline.aborted && !clientSignal?.aborted && !signal.aborted && isTransientUrlError(error);
        keepPartial = resumable && received > 0 && (ctx.shutdown.aborted || Boolean(clientSignal?.aborted) ||
          retryable || (Boolean(drive) && isTransientUrlError(error)));
        res.destroy();
        if (!keepPartial) await rm(partial, { force: true });
        if (retryable) {
          ctx.log(`[ingest] url import ${ids} dropped at ${received} bytes (${why(error)}); retrying ${attempt + 1}/${maxAttempts - 1}`);
          await waitAbortable(URL_IMPORT_RETRY_MS[attempt++]!, downloadSignal).catch(() => undefined);
          continue;
        }
        ctx.log(`[ingest] url import ${ids} stopped after ${humanDuration(performance.now() - began)} and ${received} bytes: ${why(error)}`);
        if (deadline.aborted) throw timeout();
        if (clientSignal?.aborted) throw cancelled();
        throw error;
      }
    }
  } else if (source.type === "path") {
    const info = await stat(source.path).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT" || error.code === "ENOTDIR") return null;
      throw error;
    });
    if (info?.isDirectory()) throw badRequest("path_is_directory", `${opts.hideSourcePath ? name : basename(source.path)} is a folder`);
    if (!info?.isFile()) throw badRequest("path_not_found", opts.hideSourcePath ? `no file found for ${name}` : `no file at ${source.path}`);
    if (!opts.name) name = basename(source.path);
    const destination = join(mediaDir, mediaId + safeExt(name));
    // A copy owned by another Scarlet project is cloned or copied into this project rather than linked,
    // so deleting or moving that project never breaks this one.
    const resolved = await realpath(source.path);
    const storageMode = opts.forceLibraryCopy || isProjectFile(ctx, resolved) ? "copy" : ctx.settings().mediaStorage;
    const sizeLabel = `${(info.size / 1024 / 1024).toFixed(info.size < GiB ? 0 : 1)} MB`;
    const tag = `media=${logId(mediaId)} project=${logId(project.id)}`;
    if (storageMode === "link") {
      linked = true;
      linkedPath = resolved;
      ctx.log(`[ingest] file import ${tag}: ${sizeLabel} linked in place`);
    } else if (storageMode === "auto") {
      const started = Date.now();
      if (await (opts.tryClone ?? tryCloneFile)(source.path, destination, signal)) {
        ctx.log(`[ingest] file import ${tag}: ${sizeLabel} cloned in ${humanDuration(Date.now() - started)}`);
      } else {
        linked = true;
        linkedPath = resolved;
        ctx.log(`[ingest] file import ${tag}: ${sizeLabel} linked in place (the disk can't clone it)`);
      }
    } else {
      // Explicit copy mode: a clone where the disk allows it, a throttled copy otherwise.
      await cloneOrSteadyCopy(resolved, destination, signal, {
        clone: opts.tryClone,
        checkSpace: remaining => assertDiskSpace(mediaDir, remaining + IMPORT_RESERVE_BYTES, "copy this recording", ctx.options.env),
        log: line => ctx.log(`[ingest] file import ${tag}: ${line}`),
      });
    }
    const { importId } = source;
    if (importId && info.size > 0) {
      let lastReport = -Infinity;
      onBytesRead = (bytes) => {
        const time = performance.now();
        if (time - lastReport < 250 && bytes < info.size) return;
        lastReport = time;
        ctx.bus.publish({ type: "media.import.checking", projectId: project.id, importId, fraction: Math.min(1, bytes / info.size) });
      };
      onBytesRead(0);
    }
  }

  const ext = safeExt(name);
  const relPath = `${mediaId}${ext}`;
  let dest = linked && linkedPath ? linkedPath : join(mediaDir, relPath);
  if (source.type === "upload") await rename(source.path, dest);

  let asset: MediaAsset;
  try {
    signal.throwIfAborted();
    if (source.type === "path") await source.verify?.(linkedPath);
    const probe = await ctx.render.probeMedia(dest, signal);
    // What the file is, as a decoder sees it: a camera's 4:2:2 10-bit recording decodes far slower than a phone's.
    if (probe.formatFields) ctx.log(`[media] format media=${logId(mediaId)} project=${logId(project.id)} ${probe.formatFields}`);
    const kind = opts.kind ?? probe.kind;
    // Native playable media starts quickly; its identifier isolates it from other assets until the background fingerprint is known.
    const deferHash = !hash && (kind === "video" || kind === "audio") && probe.duration > 0;
    if (!hash && !deferHash) hash = await ctx.render.hashFile(dest, onBytesRead, signal);
    signal.throwIfAborted();
    let fingerprintStamp: MediaAsset["fingerprintStamp"];
    // A verified transfer can later supply previews and imports when Movies is unavailable.
    if ((source.type === "path" || (source.type === "upload" && opts.saveTransferredVideo)) && source.hash) {
      const st = await stat(dest);
      fingerprintStamp = { size: st.size, mtimeMs: st.mtimeMs, ctimeMs: st.ctimeMs };
    }
    // Videos transferred from another computer are also saved in Scarlet's default video folder (Movies/Scarlet or Videos/Scarlet)
    // so they remain available when creating or adding to other projects from another computer.
    if ((source.type === "upload" || source.type === "path") && opts.saveTransferredVideo && kind === "video" && ctx.repos.projects.header(project.id)) {
      const saved = await saveTransferredVideoToDefaultFolder(ctx, dest, {
        name,
        hash,
        probe,
        allowMove: source.type === "upload",
        signal,
      });
      if (saved?.moved) {
        linked = true;
        linkedPath = saved.path;
        dest = saved.path;
      }
    }
    asset = {
      id: mediaId,
      importId: source.importId,
      chosenAt: chosenAt(ctx, project.id, source.importId),
      kind,
      name,
      path: linked ? dest : relPath,
      ...(linked && { storage: "linked" as const }),
      hash,
      ...(fingerprintStamp && { fingerprintStamp }),
      preparation: deferHash ? { stage: "fingerprint", fraction: 0 } : undefined,
      previewClock: probe.previewClock,
      originalPlaybackType: probe.originalPlaybackType,
      previewMode: (opts.kind ?? probe.kind) === "video" && probe.duration > 0 ? "on-demand" : undefined,
      duration: probe.duration,
      fps: probe.fps,
      width: probe.width,
      height: probe.height,
      hasAudio: probe.hasAudio,
      ...(probe.audioStreams ? { audioStreams: probe.audioStreams } : {}),
      hasAlpha: probe.hasAlpha,
      color: probe.color,
      provenance: opts.by,
      source: opts.source,
      uploadedBy: opts.uploadedBy,
      ...(opts.transcription.provider && !opts.transcription.signal.aborted && {
        transcriptionOnImport: opts.transcription.provider,
        transcriptionRevisionOnImport: opts.transcription.revision,
        transcriptionWorkspaceOnImport: opts.transcription.workspaceRevision,
      }),
    };
  } catch (e) {
    // Never delete a linked original file on disk.
    if (!linked) await rm(dest, { force: true });
    ctx.shutdown.throwIfAborted();
    if (clientSignal?.aborted) throw cancelled();
    // An import stopped, by its project going to the trash, says so rather than blaming the file.
    signal.throwIfAborted();
    if (e instanceof HttpError) throw e;
    // FFprobe names the file and itself by full path. The log keeps them; the editor reads the file's own name.
    const reason = errorMessage(e);
    ctx.log(`[ingest] probe_failed media=${logId(mediaId)} project=${logId(project.id)}: ${reason}`);
    const bin = (e as { bin?: unknown }).bin;
    let shown = reason.replaceAll(dest, name).replaceAll(mediaDir, "");
    if (source.type === "path" && source.path !== dest) shown = shown.replaceAll(source.path, name);
    if (typeof bin === "string" && bin) shown = shown.replaceAll(bin, basename(bin));
    throw badRequest("probe_failed", `ffprobe could not read the file: ${shown}`);
  }
  let stored: MediaWithStatus;
  try {
    if (source.type === "path") await source.verify?.(linkedPath);
    stored = ctx.db.transaction(() => {
      opts.checkAttempt?.();
      if (clientSignal?.aborted) throw cancelled();
      // Another instance may have trashed the project while the original was being copied.
      const current = ctx.repos.projects.header(project.id);
      if (!current) throw notFound(`project ${project.id}`);
      const saved = asset.importId && ctx.repos.projects.importedMedia(project.id, asset.importId);
      if (saved) return saved;
      const format = !opts.deferFormat && videoFormat(asset);
      // Reading a new timeline can initialize its empty head before the first video has finished importing.
      const match = format && !ctx.repos.projects.formatSet(project.id) && hasInitialTimeline(current) &&
        !awaitingVideoFormat(ctx, project.id) &&
        JSON.stringify(current.settings) === JSON.stringify(ProjectSettings.parse({}));
      // Allocate the take number under this same write lock, even when two engines finish together.
      if (opts.versionedTake) asset.name = nextTakeName(ctx, project.id, asset.name);
      const media = ctx.repos.projects.putMedia(project.id, asset, "ingesting");
      recordMediaAdded(ctx, asset);
      if (match) {
        const updated = ctx.repos.projects.update(project.id, { settings: format });
        ctx.bus.publish({ type: "project.updated", projectId: project.id, project: updated });
      }
      return media;
    }, "immediate")();
  } catch (error) {
    if (!linked) await rm(dest, { force: true });
    throw error;
  }
  if (stored.id !== asset.id) {
    // A second engine finished the same import during this copy.
    if (!linked) await rm(dest, { force: true });
    return stored;
  }
  if (linked) syncLinkedMediaAllowlist(ctx);
  ctx.bus.publish({ type: "media.updated", projectId: project.id, media: stored });
  void ctx.track(backgroundIngest(ctx, project.id, asset, true).catch(error => {
    // It keeps this engine's claim, so it is picked up again when Scarlet next starts.
    if (!ctx.shutdown.aborted) ctx.log(`[ingest] ${asset.id} stopped part-way and stays unfinished until Scarlet restarts: ${errorMessage(error)}`);
  }), project.id);
  return stored;
}

const RELINK_INLINE_HASH_BYTES = 64 * 1024 * 1024;
const kindLabel = (kind: MediaKind) => kind === "audio" ? "audio" : kind === "image" ? "an image" : kind === "graphic" ? "a graphic" : "a video";

/** How far a located file's length may be from the missing one's: a container rounds a length, another take doesn't land this close. */
const RELINK_LENGTH_SLACK_SECONDS = 0.5;

/**
 * Why a file picked for a missing one is another recording, in the editor's words, or nothing when what Scarlet already
 * knows of both agrees. The transcript, the waveform and every cut stay on the file, so a different take would put them
 * on footage they weren't made for. A picture has no length, so its size is what it has to compare.
 */
function differentFile(existing: MediaAsset, probe: Pick<MediaAsset, "kind" | "duration" | "width" | "height">): string | undefined {
  const was = existing.duration, is = probe.duration;
  if (was && is && Math.abs(is - was) > RELINK_LENGTH_SLACK_SECONDS) {
    // Two lengths in the same second read apart by their tenths.
    const tenths = clock(is) === clock(was);
    const length = (seconds: number) => tenths ? `${clock(seconds)}.${Math.floor(seconds * 10 + 1e-6) % 10}` : clock(seconds);
    return `That file is ${length(is)} long and the missing one was ${length(was)}. Choose the original file.`;
  }
  if (existing.width && existing.height && probe.width && probe.height && (probe.width !== existing.width || probe.height !== existing.height)) {
    const size = `${probe.width}×${probe.height}`, sizeWas = `${existing.width}×${existing.height}`;
    return probe.kind === "image"
      ? `That picture is ${size} and the missing one was ${sizeWas}. Choose the original file.`
      : `That file’s picture is ${size} and the missing one’s was ${sizeWas}. Choose the original file.`;
  }
  return undefined;
}

/**
 * Point an existing media item at a local file. Give it an independent copy of any project-owned source.
 * Verifies the file exists, is readable by ffprobe, matches the asset's kind and is the recording that went missing
 * (the same bytes, or the same length and picture size) before saving.
 */
export async function relinkMedia(
  ctx: Ctx,
  projectId: string,
  mediaId: string,
  newPath: string,
  by: User,
  verify?: (path: string) => Promise<void>,
): Promise<MediaWithStatus> {
  const signal = ctx.projectSignal(projectId);
  signal.throwIfAborted();
  const project = ctx.repos.projects.header(projectId);
  if (!project) throw notFound(`project ${projectId}`);
  const existing = ctx.repos.projects.getMedia(mediaId);
  if (!existing || existing.projectId !== projectId) throw notFound(`media ${mediaId}`);
  if (!newPath || !isAbsolute(newPath)) throw badRequest("invalid_path", "Choose a file on this computer.");
  const info = await stat(newPath).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") return null;
    throw error;
  });
  if (info?.isDirectory()) throw badRequest("path_is_directory", `${basename(newPath)} is a folder`);
  if (!info?.isFile()) throw badRequest("path_not_found", `No file at ${newPath}`);
  const resolved = await realpath(newPath);
  if (verify) await verify(resolved);
  const pickedName = basename(newPath);
  let probe: Awaited<ReturnType<Ctx["render"]["probeMedia"]>>;
  try {
    probe = await ctx.render.probeMedia(resolved, signal);
  } catch (e) {
    ctx.shutdown.throwIfAborted();
    signal.throwIfAborted();
    const reason = errorMessage(e);
    ctx.log(`[ingest] relink probe_failed media=${logId(mediaId)} project=${logId(projectId)}: ${reason}`);
    const bin = (e as { bin?: unknown }).bin;
    let shown = reason.replaceAll(resolved, pickedName);
    if (newPath !== resolved) shown = shown.replaceAll(newPath, pickedName);
    if (typeof bin === "string" && bin) shown = shown.replaceAll(bin, basename(bin));
    throw badRequest("probe_failed", `ffprobe could not read the file: ${shown}`);
  }
  if (probe.kind !== existing.kind) {
    throw badRequest("kind_mismatch", `${pickedName} is ${kindLabel(probe.kind)}, not ${kindLabel(existing.kind)}.`);
  }
  const deferHash = (probe.kind === "video" || probe.kind === "audio") && probe.duration > 0 && info.size > RELINK_INLINE_HASH_BYTES;
  let hash: string | undefined;
  let fingerprintStamp: MediaAsset["fingerprintStamp"];
  if (!deferHash) {
    const before = await stat(resolved);
    hash = await ctx.render.hashFile(resolved, undefined, signal);
    const latest = await stat(resolved);
    if (!sameStamp(latest, { size: before.size, mtimeMs: before.mtimeMs, ctimeMs: before.ctimeMs })) {
      throw conflict("source_changed", "That file changed while Scarlet was reading it. Try locating it again.");
    }
    fingerprintStamp = { size: latest.size, mtimeMs: latest.mtimeMs, ctimeMs: latest.ctimeMs };
  }
  // The same bytes are the same file, whatever an earlier probe made of them.
  const different = hash && hash === existing.hash ? undefined : differentFile(existing, probe);
  if (different) throw badRequest("different_file", different);
  let updatedAsset!: MediaAsset;
  let alreadyLocated = false;
  let refresh: (() => Promise<void>) | undefined;
  const copy = isProjectFile(ctx, resolved) ? newId("med") + safeExt(pickedName) : undefined;
  const save = ctx.db.transaction(() => {
    // The file probe and hash can outlast the project or another Locate.
    if (!ctx.repos.projects.header(projectId)) throw notFound(`project ${projectId}`);
    const current = ctx.repos.projects.getMedia(mediaId);
    if (!current || current.projectId !== projectId) throw notFound(`media ${mediaId}`);
    if (current.path !== existing.path || current.storage !== existing.storage) {
      // A second press on the same file agrees with the first, which already saved it and is preparing it.
      if (current.path === resolved && current.storage === "linked") {
        alreadyLocated = true;
        return current;
      }
      throw conflict("media_relinked", "The file’s location changed while Scarlet was checking it. Open Media to see its current location.");
    }
    // A second Locate can also start after the first saved the path but before it finished reading the file.
    if (deferHash && current.status === "ingesting" && current.path === resolved && current.storage === "linked") {
      const owner = ctx.db.prepare("SELECT ingest_pid FROM media WHERE id = ?").get(mediaId) as { ingest_pid: number | null };
      if (owner.ingest_pid !== null && engineIsAlive(ctx, owner.ingest_pid)) {
        alreadyLocated = true;
        return current;
      }
    }
    const { projectId: _p, status: _s, error: _e, addedAt: _a, missing: _m, ...rest } = current;
    const streamCount = probe.audioStreams?.length ?? 1;
    const audioTrack = !probe.hasAudio || (typeof current.audioTrack === "number" && current.audioTrack >= streamCount) ||
      (current.audioTrack === "all" && streamCount < 2) ? undefined : current.audioTrack;
    updatedAsset = {
      ...rest,
      // The library preserves omitted retry keys for older editors. A watched folder and an
      // approved request share the same key, regardless of who added the original file.
      importId: current.importId && (current.storage !== "linked" || current.path !== resolved)
        ? randomUUID() : current.importId,
      path: copy ?? resolved,
      storage: copy ? undefined : "linked",
      hash,
      fingerprintStamp,
      preparation: deferHash ? { stage: "fingerprint", fraction: 0 } : undefined,
      previewClock: probe.previewClock,
      originalPlaybackType: probe.originalPlaybackType,
      previewMode: probe.kind === "video" && probe.duration > 0 ? (current.previewMode ?? "on-demand") : undefined,
      duration: probe.duration,
      fps: probe.fps,
      width: probe.width,
      height: probe.height,
      hasAudio: probe.hasAudio,
      audioStreams: probe.audioStreams,
      hasAlpha: probe.hasAlpha,
      color: probe.color,
      audioTrack,
    };
    const saved = ctx.repos.projects.putMedia(projectId, updatedAsset, deferHash ? "ingesting" : "ready");
    // Updating an existing file normally preserves its worker. Locate starts a new read of the chosen path.
    if (deferHash) ctx.db.prepare("UPDATE media SET ingest_pid = ? WHERE id = ?").run(process.pid, mediaId);
    const selection = publishMediaSelection(ctx, current, saved);
    refresh = selection.refresh;
    logActivity(ctx, { projectId, actor: actorFor(by), type: "media.relinked", summary: `${by.name} located ${quote(current.name)}`, data: { mediaId } });
    return selection.saved;
  }, "immediate");
  let stored: MediaWithStatus;
  if (copy) {
    ctx.paths.ensureProject(projectId);
    const dir = ctx.paths.media(projectId);
    const destination = join(dir, copy);
    await cloneOrSteadyCopy(resolved, destination, signal, {
      checkSpace: remaining => assertDiskSpace(dir, remaining + IMPORT_RESERVE_BYTES, "copy this recording", ctx.options.env),
    });
    try {
      const copied = await stat(destination);
      if (copied.size !== info.size || !sameStamp(await stat(resolved), info)) {
        throw conflict("source_changed", "That file changed while Scarlet was copying it. Try locating it again.");
      }
      if (fingerprintStamp) fingerprintStamp = { size: copied.size, mtimeMs: copied.mtimeMs, ctimeMs: copied.ctimeMs };
      if (verify) await verify(resolved);
      signal.throwIfAborted();
      stored = save();
    } finally {
      if (ctx.repos.projects.getMedia(mediaId)?.path !== copy) await rm(destination, { force: true });
    }
  } else {
    if (verify) await verify(resolved);
    stored = save();
  }
  if (alreadyLocated) return stored;
  syncLinkedMediaAllowlist(ctx);
  if (refresh) await ctx.track(refresh(), projectId);
  if (deferHash) {
    void ctx.track(backgroundIngest(ctx, projectId, updatedAsset, false).catch(error => {
      if (!ctx.shutdown.aborted) ctx.log(`[ingest] ${updatedAsset.id} stopped part-way after relink: ${errorMessage(error)}`);
    }), projectId);
  }
  ctx.log(`[media] ${mediaId} relinked in ${projectId}`);
  return stored;
}

/** An import's proxy and transcript are nobody's to wait for until a pass reads the recording (editorFirst.ts). */
function backgroundIngest(ctx: Ctx, projectId: string, asset: MediaAsset, initial: boolean) {
  return editorFirst.run(() => !audioLane(ctx).focusedOn(asset.id), () => ingestInBackground(ctx, projectId, asset, initial));
}

async function ingestInBackground(ctx: Ctx, projectId: string, asset: MediaAsset, initial: boolean) {
  const signal = ctx.mediaSignal(projectId);
  const src = mediaFilePath(ctx.paths.media(projectId), asset);
  const proxy = join(ctx.paths.proxies(projectId), `${asset.id}.mp4`);
  let preparation = asset.preparation;
  const publish = ctx.db.transaction((status: MediaWithStatus["status"], preparation?: MediaAsset["preparation"], error?: string) => {
    // A manual transcription can finish while the proxy is being built, and the recording's voice roles, audio track or graphic page can be saved.
    const current = ctx.repos.projects.getMedia(asset.id);
    // A new Locate or another engine can take over while this read is still finishing.
    if (!current || current.path !== asset.path || current.storage !== asset.storage || current.status !== "ingesting" ||
        !ctx.db.prepare("SELECT 1 FROM media WHERE id = ? AND ingest_pid = ?").get(asset.id, process.pid)) return;
    const media = ctx.repos.projects.putMedia(projectId, { ...asset, transcriptId: current.transcriptId,
      lastTranscription: current.lastTranscription, voiceRoles: current.voiceRoles,
      graphic: current.graphic ?? asset.graphic,
      audioTrack: current.audioTrack, audioStreams: current.audioStreams ?? asset.audioStreams, preparation }, status, error);
    ctx.bus.publish({ type: "media.updated", projectId, media });
    return media;
  }, "immediate");
  function reportStage(stage: NonNullable<MediaAsset["preparation"]>["stage"]) {
    const started = performance.now();
    let lastReport = -Infinity;
    let lastFraction = -1;
    return (value: number) => {
      const time = performance.now();
      const fraction = Math.min(1, Math.max(0, value));
      if (!Number.isFinite(fraction) || fraction <= lastFraction || (time - lastReport < 1000 && fraction < 1)) return;
      lastReport = time;
      lastFraction = fraction;
      const elapsed = (time - started) / 1000;
      const remainingSeconds = elapsed >= 2 && fraction > 0 && fraction < 1
        ? Math.ceil(elapsed * (1 - fraction) / fraction)
        : undefined;
      preparation = { stage, fraction, remainingSeconds };
      const shown = preparation;
      quietProgress(ctx, `import progress (${asset.id})`, () => publish("ingesting", shown));
    };
  }
  try {
    signal.throwIfAborted();
    if (preparation?.stage === "fingerprint" && !asset.hash) {
      // A pause ends the wait for its turn at once, and the next file still waits for the one ahead.
      const previous = hashQueue.get(ctx);
      const job = (async () => {
        if (previous) await new Promise<void>((resolve, reject) => {
          const stop = () => reject(signal.reason);
          signal.addEventListener("abort", stop, { once: true });
          previous.then(resolve).finally(() => signal.removeEventListener("abort", stop));
        });
        signal.throwIfAborted();
        const { size, mtimeMs, ctimeMs } = await stat(src);
        const report = reportStage("fingerprint");
        const hashing = performance.now();
        asset.hash = await ctx.render.hashFile(src, bytes => report(size ? bytes / size : 1), signal);
        const latest = await stat(src);
        if (!sameStamp(latest, { size, mtimeMs, ctimeMs })) throw new Error("Source changed while fingerprinting. Reimport the recording.");
        asset.fingerprintStamp = { size, mtimeMs, ctimeMs };
        ctx.log(`[ingest] ${logId(asset.id)} fingerprinted ${size} bytes in ${humanDuration(performance.now() - hashing)}`);
      })();
      hashQueue.set(ctx, Promise.all([previous, job.catch(() => {})]).then(() => {}));
      await job;
    }
    let previewTrack: MediaAsset | undefined;
    if (asset.kind === "video" && !asset.previewMode && !(preparation?.stage === "waveform" && existsSync(proxy))) {
      await ctx.renders.waitForMediaRoom(projectId, signal);
      const height = previewPixelHeight(asset, ctx.settings().render.previewHeight);
      const onProgress = reportStage("preview");
      onProgress(0);
      // The editor can pick the recording's audio track while it is added: the preview plays the one chosen.
      const heard = ctx.repos.projects.getMedia(asset.id) ?? asset;
      const previewing = performance.now();
      await ctx.render.makeProxy(src, proxy, { height, audioTrack: heard.audioTrack, onProgress, signal,
        onFallback: stage => ctx.log(`[media] proxy_fallback media=${logId(asset.id)} project=${logId(projectId)} height=${height} stage=${stage}`),
      });
      ctx.log(`[ingest] ${logId(asset.id)} preview made at ${height}p in ${humanDuration(performance.now() - previewing)}`);
      previewTrack = heard;
    }
    signal.throwIfAborted();
    const ready = publish("ready");
    if (!ready) return;
    asset = ready;
    // Picked while the preview was made, another track's preview is made once the recording is ready.
    if (previewTrack && !hearsSameTrack(previewTrack, asset)) void ctx.track(remakeTrackPreview(ctx, { ...asset, status: "ready", projectId }), projectId);
    if (asset.kind === "video" || (asset.kind === "graphic" && asset.duration && asset.fps)) {
      prepareSourceProxies(ctx, [asset.id], initial && asset.kind === "video" ? "import" : false);
    }
    logActivity(ctx, { projectId, actor: { type: "scarlet", name: "Scarlet" }, type: "media.added", summary: `${quote(asset.name)} was added${asset.duration ? ` (${Math.round(asset.duration)} s)` : ""}`, data: { mediaId: asset.id } });
    if (asset.transcriptId) return;
  } catch (e) {
    if (signal.aborted) {
      ctx.db.prepare("UPDATE media SET ingest_pid = NULL WHERE id = ? AND status = 'ingesting' AND ingest_pid = ? AND json_extract(json, '$.path') = ?")
        .run(asset.id, process.pid, asset.path);
      ctx.log(`[ingest] ${logId(asset.id)} preparation stopped at ${preparation?.stage ?? "start"} and stays unfinished until its project's media work goes on`);
      return;
    }
    const reason = errorMessage(e);
    ctx.log(`[ingest] ${asset.id} failed: ${reason}`);
    const message = asset.provenance?.by === "human" && asset.provenance.taskId
      ? "Scarlet couldn’t prepare this file. Check the original and its permissions." : reason;
    if (!publish("failed", preparation, message)) return;
    logActivity(ctx, { projectId, actor: { type: "scarlet", name: "Scarlet" }, type: "media.failed", summary: `${quote(asset.name)} couldn’t be read: ${message.slice(0, 160)}`, data: { mediaId: asset.id } });
    return;
  }
  if (!asset.hasAudio) return;
  const job = await startImportTranscription(ctx, projectId, asset);
  await job?.done.catch(() => null);
}

/**
 * Remove an unreadable file or an explicitly confirmed library video. Recheck under the write lock after finding
 * its private caches, since an edit, a relink, or another removal can land in the meantime.
 */
export async function removeProjectMedia(ctx: Ctx, projectId: string, id: string, by: User,
  intent: "unreadable" | Pick<LibraryMediaFile, "name" | "storage">) {
  const removable = () => {
    const media = ctx.repos.projects.getMedia(id);
    if (!media || media.projectId !== projectId) throw notFound(`media ${id}`);
    if (intent !== "unreadable") checkLibraryVideo(ctx, projectId, media, intent);
    else if (media.status !== "failed") throw conflict("media_readable", `Scarlet read ${media.name}, and can only remove a file it couldn’t read.`);
    // A clip placed while the file was still being added plays only with the file, in every version that has it.
    if (ctx.repos.versions.usesMedia(projectId, id)) throw conflict("media_in_use", `${media.name} is in the video or its history, so it can’t be removed.`);
    // Repeated links and copies from older transfers can share a recording and its audio analysis.
    const shared = Boolean(ctx.db.prepare(
      "SELECT 1 FROM media WHERE project_id = ? AND id <> ? AND json_extract(json, '$.path') = ?").get(projectId, id, media.path));
    if (shared && !isLinkedMedia(media) && intent !== "unreadable") throw conflict("media_shared", "Another video in this project uses the same file.");
    const original = !isLinkedMedia(media) && fileInDirectory(ctx.paths.media(projectId), media.path);
    if (original && hasDependentMediaLinks(ctx, projectId, original)) {
      throw conflict("media_shared", `Another recording links to ${media.name}. Locate that recording elsewhere before removing this file.`);
    }
    // Which files a request will read can't be known, and another engine process may be running it: the saved state decides.
    if (ctx.repos.tasks.count("project_id = ? AND kind <> 'transcribe' AND state IN ('claimed', 'running', 'waiting_for_user')", [projectId])) {
      throw conflict("media_busy", `Scarlet is working on a request, so ${media.name} can’t be removed until it’s done.`);
    }
    const queued = ctx.repos.tasks.select("project_id = ? AND kind <> 'transcribe' AND state = 'queued'", [projectId]);
    const request = queued.find(({ context: c }) => c.mediaId === id || c.mediaIds?.includes(id) || c.markedRange?.mediaId === id ||
        c.messageTime?.mediaId === id || c.pictureMarks?.mediaId === id || c.areaCheck?.mediaId === id ||
        c.listenCheck?.mediaId === id || c.watchCheck?.mediaId === id);
    if (request) {
      const title = quote(clip(request.context.message ?? request.instruction, 80));
      throw conflict("media_busy", `The queued request ${title} uses ${media.name}. Wait for it to finish or remove the request first.`);
    }
    return { media, shared };
  };
  const { media } = removable();
  if (intent === "unreadable") {
    for (const task of ctx.repos.tasks.runningTranscriptions(projectId, id)) {
      ctx.db.transaction(() => cancelTask(ctx, task), "immediate")();
      await ctx.transcriptions.get(task.id)?.done.catch(() => null);
    }
  }
  const libraryOriginal = isLinkedMedia(media) ? undefined : fileInDirectory(ctx.paths.media(projectId), media.path);
  // A linked original may also serve another import. Leave caches keyed by that path in place.
  const sourceFile = intent === "unreadable" ? resolveMediaFile(ctx.paths.media(projectId), media) : libraryOriginal;
  // Its previews, aligner emissions and speaker turns are named for the file as it is on disk, so they are found
  // before the file goes. This includes stores kept under an older spelling of the source path, and those of every
  // audio track it was heard on.
  const tracks = [...new Map([media.audioTrack, ...(media.audioStreams ?? []).map(s => s.index), "all" as const]
    .map(audioTrack => ({ ...media, audioTrack }))
    .map(heard => [JSON.stringify(heardAudioKey(heardAudio(heard))), heard] as const)).values()];
  const [waveforms, previews, audio] = await Promise.all([
    everyWaveform(ctx, projectId, id),
    Promise.all(tracks.map(heard => sourcePreviews.filesOf(ctx, heard))),
    Promise.all(tracks.flatMap(heard => [
      sourceFile && savedSpeakerTurns(ctx, projectId, heard),
      sourceFile && emissionStorePaths(ctx, projectId, sourceFile, mediaFilePath(ctx.paths.media(projectId), media), heardAudio(heard)).catch(() => []),
    ])),
  ]);
  // Claim a managed video before committing. A failed rename leaves the row intact, and a failed commit
  // restores the file. A crash after commit leaves a .part file for the normal leftovers sweep.
  let claimed: string | undefined;
  let keepOriginal = false;
  try {
    ctx.db.transaction(() => {
      const { media: current, shared } = removable();
      keepOriginal = shared;
      if (current.path !== media.path || current.storage !== media.storage) throw conflict("media_changed", "This file changed. Refresh and try again.");
      if (intent !== "unreadable" && !isLinkedMedia(media)) {
        if (!libraryOriginal) throw conflict("media_changed", "This video moved. Refresh All media and try again.");
        const target = join(ctx.paths.media(projectId), `.delete-${randomUUID()}.part`);
        try { renameSync(libraryOriginal, target); }
        catch { throw conflict("media_busy", `Couldn’t delete ${media.name}. Check that it’s writable and isn’t open in another app.`); }
        claimed = target;
      }
      ctx.db.prepare("DELETE FROM transcripts WHERE media_id = ?").run(id);
      ctx.repos.projects.removeMedia(id);
      ctx.bus.publish({ type: "media.removed", projectId, mediaId: id });
      const reason = intent === "unreadable" ? ", which couldn't be read" : "";
      logActivity(ctx, { projectId, actor: actorFor(by), type: "media.removed", summary: `${by.name} removed ${quote(media.name)}${reason}`, data: { mediaId: id } });
    }, "immediate")();
  } catch (error) {
    if (claimed && libraryOriginal) renameSync(claimed, libraryOriginal);
    throw error;
  }
  if (isLinkedMedia(media)) syncLinkedMediaAllowlist(ctx);
  ctx.log(`[media] ${id} removed from ${projectId}: "${media.name.slice(0, 80)}"`);
  // Waveforms and private previews belong to the removed id. The audio analysis belongs to the file.
  const files = [...waveforms, ...previews.flat(), ...(keepOriginal ? [] : [claimed ?? libraryOriginal, ...audio.flat()])];
  await Promise.all([...new Set(files)]
    .map(path => path && rm(path, { recursive: true, force: true }).catch(error => ctx.log(`[media] ${id} left ${path} behind: ${errorMessage(error)}`))));
}
