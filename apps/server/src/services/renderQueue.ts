import { mkdirSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { isLinkedMedia, mediaFilePath } from "@scarlet/render";
import type { Render, ResourcePressure, StorageDisk } from "@scarlet/shared";
import { newId, spanningSections, stableStringify, timelineDuration, type Project, type TimeRange } from "@scarlet/timeline";
import type { Ctx } from "../context.js";
import { now } from "../db.js";
import { conflict } from "../errors.js";
import { clip, logId } from "../logText.js";
import type { RenderEncoding } from "../render/adapter.js";
import { recordRenderFinished } from "../telemetry/events.js";
import { errorMessage } from "../util.js";
import { logActivity } from "./activity.js";
import { autoSaveHostRender } from "../devices/export.js";
import { editorFirst } from "./editorFirst.js";
import { availableMemory, effectiveRenderLimits, engineMemoryLine, renderConcurrency, type RenderLimits } from "./machine.js";
import { PlaybackLevels } from "./playbackLevels.js";
import { pictureLane } from "./pictureWork.js";
import { quietProgress } from "./progressSave.js";
import {
  ASSEMBLY_REVISION,
  computeRenderContentKey,
  withoutOldMix,
  isVideoExport,
  playbackCoverage,
  playbackRangeAt,
  renderFailure,
  renderKeyFor,
  renderOutputFormat,
  renderVersionSections,
  resolveRenderVersion,
  sameQueuedSource,
  statSourceFiles,
  windowRenderVersion,
  workerAlive,
  workerPid,
  type PreviousRenderRevision,
  type RenderFormat,
  type RenderInput,
  type RenderVersion,
  type SourceStats,
} from "./renderKeys.js";
import { prepareSourceProxies, sourcePreviewMemoryChanged, wantSourceProxy } from "./sourcePreviews.js";
import { previewPictures } from "./previewPictures.js";
import { CRITICAL_DISK_BYTES, isLibraryDiskCritical, libraryDisk, relieveDiskSpaceIfLow } from "./storage.js";
import { activeProjectUpload } from "./youtubePublish.js";

type MediaHold = "memory" | "disk";
type SourceWindow = { ranges: readonly TimeRange[]; settings?: Project["settings"]; checkFullPreview?: boolean };

function sourceWindow(input: Pick<RenderInput, "kind" | "range" | "playbackSection" | "projectSettings">): SourceWindow | undefined {
  return (input.kind === "playback" || input.kind === "segment") && input.range
    ? { ranges: [input.playbackSection ?? input.range], settings: input.projectSettings } : undefined;
}

const yieldCacheWorker = Symbol("yield cache worker");
const yieldForMemory = Symbol("yield for memory");

const yieldForDisk = Symbol("yield for disk");
const inspectionReader = Symbol("inspection");

// Next is the immediate successor of a seek whose picture is already on screen.
// It takes a spare slot before guesses and parked reads, without interrupting a running cache.
enum Priority { Playback, Requested, Ahead, Inspection, Next, Preparation, Standby, FullCache }

// One card's Before and After can warm together. Share the whole preview's four encoders
// with those guesses and parked sections, leaving larger machines room for live work.
const MAX_GUESSES = 2;
const BACKGROUND_SLOTS = 4;

const playbackRanks = { standby: Priority.Standby, next: Priority.Next, ahead: Priority.Ahead, playback: Priority.Playback };

function readerPriority(input: RenderInput, exporting: boolean): Priority {
  if (!exporting && isFullPreview(input)) return Priority.FullCache;
  if (input.speculative) return Priority.Preparation;
  return input.kind === "playback" ? playbackRanks[input.playbackPriority ?? "playback"] : Priority.Requested;
}

interface RenderJob {
  id: string;
  projectId: string;
  key: string;
  playback: boolean;
  previewSegment: boolean;
  fullPreview: boolean;
  /** Avoid restarting an interrupted encoder on the small rebound from stopping it. */
  waitForMemory?: boolean;
  /** A background preview interrupted by playback rests briefly before trying again. */
  restartDelay?: number;
  rest?: { timer?: AbortController };
}

// A cut the editor just opened is a requested, owned preview segment. Unowned
// inspection segments and speculative reads can wait, even if asked for first.
function livePicture(job: RenderJob, rank: Priority) {
  return rank === Priority.Playback || (job.previewSegment && rank === Priority.Requested);
}

interface Worker {
  job: RenderJob;
  controller: AbortController;
  priority: Priority;
  release?: () => void;
  finishing?: boolean;
  assembling?: boolean;
  /** A whole-video cache let go of: it starts no more batches, and the ones encoding finish into the section cache. */
  drain?: AbortController;
  draining?: boolean;
  /** Number of in-flight picture batches inside a multi-worker `full` or `export` render. */
  activeBatches: number;
  /** Between batches an export can lend even its last encoder to the playhead. */
  lending?: boolean;
  /** Settles once the encoder has closed its files and released its running row. */
  closed?: Promise<void>;
}

function jobFor(render: Render): RenderJob {
  return { id: render.id, projectId: render.projectId, key: render.previewContentKey ?? render.key,
    playback: render.kind === "playback",
    previewSegment: render.quality === "preview" && render.kind === "segment",
    fullPreview: isFullPreview(render) };
}

function isFullPreview(render: Pick<Render, "kind" | "quality">): boolean {
  return render.kind === "full" && render.quality === "preview";
}

/**
 * In-process render queue. Concurrency comes from settings.render.concurrency.
 * Equivalent requests share completed files. Each full export retains its own immutable output.
 */
export class RenderQueue {
  private readonly levels: PlaybackLevels;
  private readonly queue: RenderJob[] = [];
  private readonly activeKeys = new Set<string>();
  private readonly running = new Map<string, Worker>();
  private readonly owners = new Map<string, Map<string | typeof inspectionReader, Priority>>();
  private readonly playbackReaders = new Map<string, (chunk: Buffer) => void>();
  private waitingForPicture = false;
  private cacheDisk?: "checking" | "waiting";
  private samplingDisk = false;
  private resources: ResourcePressure = {};
  private memoryReport?: { at: number; level: number };
  private pressure = new AbortController();
  private preparation = new AbortController();
  private readonly mediaWaiters = new Map<() => void, (reason: MediaHold) => void>();
  private readonly pausedBatches = new Set<() => void>();
  private readonly versions = new Map<string, RenderVersion>();
  /** The source files looked up for the keys being worked out now (`withSources`). */
  private sources?: SourceStats;

  constructor(private readonly ctx: Ctx) {
    this.levels = new PlaybackLevels(ctx);
    ctx.shutdown.addEventListener("abort", () => {
      // Exports and YouTube uploads wait for the next launch. Playback fragments and preview caches end with their viewer.
      for (const [id, readers] of this.owners) {
        if (readers.has(inspectionReader)) continue;
        const render = this.ctx.repos.renders.get(id);
        if (!render?.export && !render?.youtubeUploadId) this.cancel(id);
      }
      for (const job of this.queue.splice(0)) this.releaseWorker(job.id);
    }, { once: true });
  }

  // An export destination or its owner can change while the encoder is working on the same row.
  private update(id: string, patch: (current: Render) => Partial<Render> | undefined): Render | null {
    const write = () => {
      const current = this.ctx.repos.renders.get(id);
      if (!current) return null;
      const changes = patch(current);
      return changes ? this.ctx.repos.renders.put({ ...current, ...changes }) : null;
    };
    return this.ctx.db.inTransaction ? write() : this.ctx.db.transaction(write, "immediate")();
  }

  private releaseWorker(id: string) {
    const queued = this.update(id, r => r.queuePid === process.pid && (r.state === "running" || r.state === "queued")
      ? { state: "queued", progress: 0, reused: undefined, remainingSeconds: undefined, queuePid: undefined } : undefined);
    if (queued && queued.kind !== "playback") this.ctx.db.afterCommit(() => {
      this.ctx.log(`[render] requeued render=${logId(id)} project=${logId(queued.projectId)} reason=shutdown`);
    });
  }

  private assertQueuedSourceUnchanged(render: Render, project: Project, currentKey = this.contentKeyOf(render, project)): void {
    const previousKey = render.previewContentKey;
    // A corrected placement or overlay window retires the old pictures, but an interrupted export can
    // still finish if the same inputs reproduce its original fingerprint.
    const priorRevision = (rev: PreviousRenderRevision) => computeRenderContentKey(
      this.ctx, this.versions, project, { ...render, quality: render.quality ?? "preview" }, render,
      previousKey?.startsWith("local-v1-") ? "local" : undefined, false, this.sources, rev);
    // Mix 6 used the same source fingerprint, including the optional proxy clock.
    // Only the assembled sound changed. Require an exact match before resuming,
    // even if corrected bytes for the new key are already cached. Older request
    // kinds without a source key still have none on both sides.
    if (render.key.endsWith("-mix6")) {
      if (previousKey === currentKey?.replace(ASSEMBLY_REVISION, "-mix6") ||
          (previousKey && (previousKey === priorRevision("before-ramp-audio")?.replace(ASSEMBLY_REVISION, "-mix6") ||
            previousKey === priorRevision("before-native-pictures")?.replace(ASSEMBLY_REVISION, "-mix6") ||
            previousKey === priorRevision("before-overlay-end")?.replace(ASSEMBLY_REVISION, "-mix6") ||
            previousKey === priorRevision("before-frame-placement")?.replace(ASSEMBLY_REVISION, "-mix6")))) return;
      throw conflict("render_source_changed", "This render’s original sources couldn’t be verified. Request a new render.");
    }
    const mix5 = render.key.endsWith("-mix5");
    if (mix5 && !/-mix5(?:-clock\d+)?$/.test(previousKey ?? ""))
      throw conflict("render_source_changed", "This render’s original sources couldn’t be verified. Request a new render.");
    if (!previousKey) return;
    if (!mix5) {
      // Older range jobs predate source stamps. Build their bytes against the current inputs.
      if (currentKey && render.quality === "preview" && (render.kind === "playback" || render.kind === "segment") &&
          !previousKey.startsWith("range-v2-")) return;
      // A different app build can gain or lose its native helper mid-export. Check the same
      // sources and picture clock, then rekey the queued work before looking up completed files.
      if (sameQueuedSource(previousKey, currentKey) ||
          sameQueuedSource(previousKey, priorRevision("other-renderer")) ||
          sameQueuedSource(previousKey, priorRevision("before-trim-tail")) ||
          sameQueuedSource(previousKey, priorRevision("before-trim-tail-other-renderer")) ||
          sameQueuedSource(previousKey, priorRevision("before-native-pictures")) ||
          sameQueuedSource(previousKey, priorRevision("before-ramp-audio")) ||
          sameQueuedSource(previousKey, priorRevision("before-ramp-audio-other-renderer")) ||
          sameQueuedSource(previousKey, priorRevision("before-overlay-end")) ||
          sameQueuedSource(previousKey, priorRevision("before-frame-placement")) ||
          sameQueuedSource(previousKey, this.contentKeyOf(render, project, true))) return;
    }
    if (!render.key.endsWith(ASSEMBLY_REVISION)) {
      // Both mix5 engines used the same suffix. Check their actual fingerprints, including the
      // change to delayed sound. Only older mixes included unrelated tracks in a section's stamps.
      const input = { ...render, quality: render.quality ?? "preview" } as const;
      const mode = previousKey.startsWith("local-v1-") ? "local" : undefined;
      const formats = mix5 ? [[5, false], ["5-before-clock", false]] as const : [[4, false], [4, true]] as const;
      for (const [mix, legacyTransitions] of formats) {
        const previous = computeRenderContentKey(this.ctx, this.versions, project, input, render, mode, legacyTransitions, this.sources, mix);
        if (sameQueuedSource(previousKey, previous)) return;
      }
    }
    throw conflict("render_source_changed", "A source changed after this render was queued. Request a new render.");
  }

  /**
   * Replay persisted jobs only after change-render completion listeners are installed.
   * `inherited`: an engine that was killed had the process id this one was then given, so the renders under it are that engine's.
   */
  recover(inherited = false): void {
    const alive = (pid?: number) => !(inherited && pid === process.pid) && workerAlive(this.ctx, pid);
    const pending = this.ctx.db.prepare(`SELECT id, json_extract(json,'$.queuePid') AS queuePid, json_extract(json,'$.demandPid') AS demandPid,
      json_extract(json,'$.export.owner') AS owner, json_extract(json,'$.youtubeUploadId') AS youtubeUploadId FROM renders WHERE state IN ('queued','running') ORDER BY created_at`).all() as
      { id: string; queuePid?: number; demandPid?: number; owner?: string; youtubeUploadId?: string }[];
    const candidates = pending.filter(r => !alive(r.owner || r.youtubeUploadId ? r.queuePid ?? undefined : r.queuePid ?? r.demandPid ?? undefined));
    if (!candidates.length) return;
    this.ctx.db.transaction(() => {
      for (const candidate of candidates) {
        // A peer may have claimed or finished this row between the read and the write lock.
        let render = this.ctx.repos.renders.get(candidate.id);
        if (!render || (render.state !== "queued" && render.state !== "running") || alive(workerPid(render))) continue;
        const project = this.ctx.repos.projects.header(render.projectId);
        const durable = Boolean(render.export || render.youtubeUploadId);
        const pausedCache = project?.mediaPaused && isFullPreview(render) && !durable;
        if (!project || pausedCache || (render.demandPid && !durable)) {
          this.cancel(render.id, true);
          const target = `render=${logId(render.id)} project=${logId(render.projectId)}`;
          const reason = !project ? "project_unavailable" : pausedCache ? "media_paused" : "viewer_gone";
          this.ctx.db.afterCommit(() => this.ctx.log(`[render] recovered ${target} outcome=cancelled reason=${reason}`));
          // A killed engine leaves the file its encoder was writing.
          if (render.demandPid) {
            // Windows refuses while another program holds the file. The render is given up either way.
            try {
              rmSync(join(this.ctx.paths.renders(render.projectId), `${render.id}.mp4`), { force: true });
            } catch (error) {
              this.ctx.log(`[render] ${render.id} couldn’t remove the file its engine left unfinished: ${errorMessage(error)}`);
            }
          }
          continue;
        }
        if (!render.projectSettings || (!render.hwaccel && !isVideoExport(render))) {
          this.finish(render.id, { state: "failed", error: "Interrupted render has no saved settings. Request a new render.", finishedAt: now() });
          continue;
        }
        // An older engine could queue an export with the preview's software-only setting.
        // It goes on with the editor's setting as it is now.
        // Check its original source identity before changing either of its cache keys.
        if (isVideoExport(render) && (!render.hwaccel || render.hwaccel === "none")) {
          try {
            const saved = { ...this.ctx.repos.projects.get(render.projectId)!, settings: render.projectSettings };
            const input: RenderInput = { ...render, quality: render.quality ?? "preview" };
            const mode = render.previewContentKey?.startsWith("local-v1-") ? "local" : undefined;
            this.assertQueuedSourceUnchanged(render, saved);
            const format = renderOutputFormat(this.ctx, saved, input, render.height);
            render = { ...render, ...format, key: this.keyFor(saved, input, format),
              previewContentKey: this.renderContentKey(saved, input, format, mode) };
          } catch (error) {
            this.finish(render.id, { state: "failed", error: errorMessage(error), finishedAt: now() });
            continue;
          }
        }
        // A linked export and a YouTube upload can share this encoder. Either may be cancelled after restart.
        const owners = new Map<string, Priority>();
        if (render.demandPid) {
          if (render.export) owners.set(render.export.owner, Priority.Requested);
          if (render.youtubeUploadId) owners.set(render.youtubeUploadId, Priority.Requested);
        }
        // A lost engine can leave an encoder running or already requeued under memory pressure.
        // As with a preempted worker, wait for a full recovery. An orderly shutdown cleared its claim.
        const waitForMemory = render.state === "running" || render.queuePid !== undefined;
        const queued = this.ctx.repos.renders.put({ ...render, state: "queued", progress: 0, queuePid: process.pid, ...(owners.size && { demandPid: process.pid }) });
        this.ctx.db.afterCommit(() => {
          this.ctx.log(`[render] recovered render=${logId(queued.id)} project=${logId(queued.projectId)} outcome=queued reason=worker_gone`);
          if (owners.size) this.owners.set(queued.id, owners);
          this.queue.push({ ...jobFor(queued), waitForMemory });
        });
      }
    }, "immediate")();
    this.pump();
  }

  keyFor(project: Pick<Project, "settings">, input: RenderInput, format?: RenderFormat): string {
    return renderKeyFor(this.ctx, project, input, format);
  }

  private version(project: Pick<Project, "id" | "head">, version: string): RenderVersion {
    return resolveRenderVersion(this.ctx, this.versions, project, version);
  }

  playbackRangeAt(project: Pick<Project, "id" | "settings">, version: string, time: number, legacy = false) {
    return playbackRangeAt(this.version({ id: project.id, head: null }, version), project, time, legacy);
  }

  async playbackLevels(project: Pick<Project, "id" | "settings">, version: string, stream?: string): Promise<true | undefined> {
    const { timeline } = this.version({ id: project.id, head: null }, version);
    return await this.levels.temporary(project, timeline, stream) || undefined;
  }

  /** Called in the enqueue transaction before its after-commit pump. Never
   * attach mid-file or forward the prefix from a replacement worker. */
  listenForPlayback(render: Render, accept: (chunk: Buffer) => void) {
    if (render.kind !== "playback" || render.state !== "queued" || render.queuePid !== process.pid ||
        this.playbackReaders.has(render.id)) return;
    this.playbackReaders.set(render.id, accept);
    return () => {
      if (this.playbackReaders.get(render.id) === accept) this.playbackReaders.delete(render.id);
    };
  }

  playbackReady(render: Render) {
    if (!render.temporaryLevels || !render.projectSettings) return;
    // A cached live fragment can play before the first memory sample arrives.
    const limits = effectiveRenderLimits(this.ctx.settings());
    this.levels.pauseForMemory(limits.lowMemory, this.waitingForCacheSpace, limits.criticalMemory);
    this.levels.playable(render.projectId, render.version, render.projectSettings);
  }

  /**
   * A cut's playback window widened to whole playback sections. Its file is then assembled from the sections the full
   * preview and the cut player cache, so a window beside one already played encodes only the sections around its join.
   */
  sectionWindow(project: Pick<Project, "id" | "settings">, version: string, range: TimeRange): TimeRange {
    return spanningSections(renderVersionSections(this.version({ id: project.id, head: null }, version), project), range) ?? range;
  }

  private projectFor(input: Pick<RenderInput, "projectId" | "kind" | "range" | "playbackSection" | "version" | "projectSettings">) {
    const withSettings = (project: Project | null): Project | null =>
      project && input.projectSettings ? { ...project, settings: input.projectSettings } : project;
    if ((input.kind !== "playback" && input.kind !== "segment") || !input.range) return withSettings(this.ctx.repos.projects.get(input.projectId));
    const header = this.ctx.repos.projects.header(input.projectId);
    if (!header) return null;
    const effective = input.projectSettings ? { ...header, settings: input.projectSettings } : header;
    const entry = this.version(effective, input.version);
    if (entry.hasTransitions) return withSettings(this.ctx.repos.projects.get(input.projectId));
    const { sourceIds } = windowRenderVersion(entry, playbackCoverage(input.playbackSection ?? input.range, effective.settings.fps), effective.settings);
    return { ...effective, media: this.ctx.repos.projects.assets(effective.id, sourceIds) };
  }

  private renderContentKey(project: Project, input: RenderInput, output?: Pick<Render, "height" | "hwaccel">, mode?: "local" | "export", legacyTransitions = false): string | undefined {
    return computeRenderContentKey(this.ctx, this.versions, project, input, output, mode, legacyTransitions, this.sources);
  }

  /**
   * The files a version's renders read when one of them is linked in place: on a drive that's asleep, or a share that
   * has gone, it takes seconds to answer, so they're looked up off the event loop (`statSourceFiles`). Undefined when
   * they're all in the project's own folder, which the engine reads on the spot as it does its database.
   */
  private linkedSourceFiles(projectId: string, version: string, window?: SourceWindow): string[] | undefined {
    try {
      const header = this.ctx.repos.projects.header(projectId);
      if (!header) return undefined;
      const entry = this.version(header, version);
      const settings = window?.settings ?? header.settings;
      let ids = entry.sourceIds;
      if (window && !(window.checkFullPreview && this.fullCandidates({ id: projectId, settings }, version).some(r => this.available(r)))) {
        // Transition planning needs the catalog lengths, without opening the files themselves.
        const project = entry.hasTransitions ? { ...header, settings, media: this.ctx.repos.projects.assets(projectId, ids) } : undefined;
        ids = new Set();
        for (const range of window.ranges) {
          const scope = windowRenderVersion(entry, playbackCoverage(range, settings.fps), settings, project);
          for (const id of scope.sourceIds) ids.add(id);
        }
      }
      const assets = this.ctx.repos.projects.assets(projectId, ids);
      if (!assets.some(isLinkedMedia)) return undefined;
      const root = this.ctx.paths.media(projectId);
      return assets.map(asset => mediaFilePath(root, asset));
    } catch {
      // An unknown version fails where it's asked for.
      return undefined;
    }
  }

  private withStats<T>(stats: SourceStats | undefined, fn: () => T): T {
    const outer = this.sources;
    if (stats) this.sources = outer ? new Map([...outer, ...stats]) : stats;
    try { return fn(); } finally { this.sources = outer; }
  }

  /**
   * Runs `fn` (synchronous) with the version's linked source files looked up just before, off the event loop: looked
   * up while a key is worked out, one on a sleeping drive would hold the whole engine. `fn` runs straight after the
   * lookup, so no key is named by an older one.
   */
  async withSources<T>(projectId: string, version: string, fn: () => T, window?: SourceWindow): Promise<T> {
    const files = this.linkedSourceFiles(projectId, version, window);
    return this.withStats(files && await statSourceFiles(files), fn);
  }

  inspectionKey(project: Project, version: string) {
    return this.renderContentKey(project, { projectId: project.id, version, kind: "full", quality: "preview", range: null }, undefined, "local");
  }

  private fullCandidates(project: Pick<Project, "id" | "settings">, version: string) {
    const key = this.keyFor(project, { projectId: project.id, version, kind: "full", range: null, quality: "preview" });
    return this.ctx.repos.renders.select("project_id = ? AND key = ? AND state = 'done'", [project.id, key]);
  }

  fullPreview(project: Pick<Project, "id" | "settings">, version: string): Render | undefined {
    const candidates = this.fullCandidates(project, version);
    let inputs: Project | null | undefined;
    return candidates.find(render => {
      if (!this.available(render)) return false;
      inputs ??= this.ctx.repos.projects.get(project.id);
      return !!inputs && this.isCurrent(render, { ...inputs, settings: project.settings });
    });
  }

  async coveringPreview(project: Project, version: string, range: TimeRange, minHeight: number) {
    const candidates = this.ctx.repos.renders.select(`project_id = ? AND version = ? AND state = 'done'
      AND kind IN ('full', 'playback', 'segment') AND json_extract(json, '$.quality') = 'preview'
      AND json_extract(json, '$.hdrPreview') IS NULL
      AND json_extract(json, '$.audioOnly') IS NULL
      AND json_extract(json, '$.height') >= ?
      AND (kind = 'full' OR (json_extract(json, '$.range.start') <= ? AND json_extract(json, '$.range.end') >= ?))`,
      [project.id, version, minHeight, range.start, range.end],
      "coalesce(json_extract(json, '$.range.end') - json_extract(json, '$.range.start'), 1e20), created_at DESC");
    for (const r of candidates) {
      if (!r.previewContentKey || !r.projectSettings || stableStringify(r.projectSettings) !== stableStringify(project.settings) || !this.available(r)) continue;
      if (await this.withSources(project.id, version, () => this.isCurrent(r, project), sourceWindow(r))) return r;
    }
    return undefined;
  }

  /** The content key a saved render has now, in the format and project settings it was queued with. */
  private contentKeyOf(render: Render, project: Project, legacyTransitions = false): string | undefined {
    return this.renderContentKey({ ...project, settings: render.projectSettings ?? project.settings },
      { ...render, quality: render.quality ?? "preview" }, render, render.previewContentKey?.startsWith("local-v1-") ? "local" : undefined, legacyTransitions);
  }

  isCurrent(render: Render, project: Project): boolean {
    return render.key.endsWith(ASSEMBLY_REVISION) && render.previewContentKey === this.contentKeyOf(render, project);
  }

  private available(render: Render, expectedSize?: number): boolean {
    if (render.state !== "done" || !render.path) return false;
    try {
      const file = statSync(join(this.ctx.paths.renders(render.projectId), render.path), { throwIfNoEntry: false });
      return !!file?.isFile() && file.size > 0 && (expectedSize === undefined || file.size === expectedSize);
    } catch {
      return false;
    }
  }

  /** Multiple versions can share an output file. Withdraw every copy from both render caches. */
  invalidateOutput(projectId: string, path: string, unverifiedSize?: number) {
    this.ctx.db.transaction(() => {
      const matches = this.ctx.repos.renders.select(
        "project_id = ? AND state = 'done' AND json_extract(json, '$.path') = ?", [projectId, path]);
      // Older uploads saved only a size. A missing stamp alone doesn't mean a separate
      // export failed. Keep its file available by id, outside both cache lookups.
      const unverified = unverifiedSize !== undefined && matches[0] && this.available(matches[0], unverifiedSize);
      for (const match of matches) {
        const render = this.ctx.repos.renders.put(unverified
          ? { ...match, key: match.id, previewContentKey: undefined }
          : { ...match, state: "failed", path: null, error: "The rendered video changed or is missing. Render the video again." });
        this.ctx.bus.publish({ type: "render.updated", projectId, render });
      }
    }, "immediate")();
  }

  private cachedPreview(contentKey: string): Render | undefined {
    const [latest] = this.ctx.repos.renders.select("json_extract(json, '$.previewContentKey') = ? AND state = 'done'", [contentKey], "created_at DESC LIMIT 1");
    return latest && this.available(latest) ? latest : undefined;
  }

  /** Enqueue (or return the existing equivalent render). */
  request(input: RenderInput, owner?: string, destination?: Omit<NonNullable<Render["export"]>, "owner"> | { youtubeUploadId: string } | "youtube"): Render {
    if (input.temporaryLevels && (input.quality !== "preview" || !input.range || (input.kind !== "playback" && input.kind !== "segment") || destination))
      throw new Error("Temporary levels are only for interactive previews.");
    const project = this.projectFor(input);
    if (!project) throw new Error(`project ${input.projectId} not found`);
    const youtubeUploadId = typeof destination === "object" && destination && "youtubeUploadId" in destination ? destination.youtubeUploadId : undefined;
    const kept = owner && destination && destination !== "youtube" && !("youtubeUploadId" in destination) ? { ...destination, owner } : undefined;
    if (project.mediaPaused && isFullPreview(input) && !(owner && destination)) throw conflict("media_paused", "Resume caching to cache this edit.");
    if (input.audioOnly) {
      if (input.kind !== "segment" || input.quality !== "preview" || !input.range || destination)
        throw new Error("Only a preview range can be auditioned.");
      // A finished preview of this exact window already contains the requested sound.
      const key = this.renderContentKey(project, { ...input, audioOnly: undefined });
      const ready = key && this.cachedPreview(key);
      if (ready) return ready;
    }
    const format = renderOutputFormat(this.ctx, project, input);
    const key = this.keyFor(project, input, format);
    const previewContentKey = this.renderContentKey(project, input, format);
    const enqueue = () => this.enqueue(project, input, format, key, readerPriority(input, !!destination), previewContentKey, owner, kept, youtubeUploadId);
    return this.ctx.db.inTransaction ? enqueue() : this.ctx.db.transaction(enqueue, "immediate")();
  }

  private enqueue(project: Project, input: RenderInput, format: RenderFormat, key: string, priority: Priority, previewContentKey?: string, owner?: string, kept?: Render["export"], youtubeUploadId?: string): Render {
    const existing = this.ctx.repos.renders.select("key = ? AND version = ? AND state IN ('queued','running','done')", [key, input.version], "created_at DESC");
    const found = existing.find(r =>
      (!r.demandPid || r.state === "done" || this.owners.has(r.id)) &&
      // A linked editor needs its own recovery record even when saving to its own computer.
      (!kept || !r.export || (!kept.deviceId && !r.export.deviceId) ||
        (r.export.owner === kept.owner && r.export.deviceId === kept.deviceId)) &&
      (r.previewContentKey === previewContentKey ||
        (r.state === "done" && r.previewContentKey?.startsWith("local-v1-") && previewContentKey?.startsWith("full-v1-") && this.isCurrent(r, project))) &&
      (r.state !== "done" || this.available(r))
    );
    if (found) {
      // The export follows whichever render supplies its file, including one already finished.
      // A retry of the same export must keep the path the host already saved.
      const newExport = kept && (found.export?.owner !== kept.owner || found.export.ticket !== kept.ticket || found.export.deviceId !== kept.deviceId);
      const patched = {
        ...found,
        ...(newExport && { export: kept }),
        ...(youtubeUploadId && { youtubeUploadId }),
      };
      const same = newExport || (youtubeUploadId && found.youtubeUploadId !== youtubeUploadId)
        ? this.ctx.repos.renders.put(patched)
        : found;
      // A finished local export can acquire a verified hash after the import completes.
      const updated = same.previewContentKey !== previewContentKey
        ? this.ctx.repos.renders.put({ ...same, previewContentKey })
        : same;
      if (newExport && updated.state === "done") {
        recordRenderFinished(this.ctx, updated);
        this.completeVideoExport(updated);
      }
      if (same.previewContentKey !== previewContentKey) return updated;
      if (updated.state !== "done" && !workerAlive(this.ctx, workerPid(updated))) this.ctx.db.afterCommit(() => this.recover());
      const owners = this.owners.get(updated.id);
      // Clip inspection needs the file even after the card closes. While the card
      // is open, its live reader must be able to promote the very same render.
      if (updated.state !== "done" && updated.kind === "segment" && updated.quality === "preview"
        && ((owner && !owners && updated.queuePid === process.pid) || (!owner && owners))) {
        this.ctx.db.afterCommit(() => {
          const readers = this.owners.get(updated.id) ?? new Map<string | typeof inspectionReader, Priority>();
          readers.set(inspectionReader, Priority.Inspection);
          if (owner) readers.set(owner, priority);
          this.owners.set(updated.id, readers);
          this.pump();
        });
        return updated.demandPid ? this.ctx.repos.renders.put({ ...updated, demandPid: undefined }) : updated;
      }
      if (owners && owner) this.ctx.db.afterCommit(() => {
        owners.set(owner, Math.min(owners.get(owner) ?? Priority.FullCache, priority));
        this.pump();
      });
      else if (owners) {
        // An explicit long-lived request now needs the same bytes, even if every viewer leaves.
        this.ctx.db.afterCommit(() => {
          this.owners.delete(updated.id);
          this.pump();
        });
        return this.ctx.repos.renders.put({ ...updated, demandPid: undefined });
      }
      return updated;
    }
    let cached = previewContentKey ? this.cachedPreview(previewContentKey) : undefined;
    if (!cached && format.hwaccel === "auto" && isVideoExport(input)) {
      // A complete software export already on disk can be delivered without encoding again.
      const legacy = { ...format, hwaccel: "none" as const };
      cached = this.ctx.repos.renders.select("key = ? AND state = 'done'", [this.keyFor(project, input, legacy)], "created_at DESC")
        .find(row => row.hwaccel === "none" && row.previewContentKey && this.available(row) && this.isCurrent(row, project));
    }
    const { height, hwaccel } = format;
    const width = Math.round((project.settings.width * height) / project.settings.height / 2) * 2;
    const duration = input.range ? input.range.end - input.range.start : undefined;
    const render: Render = this.ctx.repos.renders.put({
      id: newId("rnd"),
      projectId: input.projectId,
      version: input.version,
      kind: input.kind,
      quality: input.quality,
      ...(input.hdrPreview && { hdrPreview: true }),
      ...(input.audioOnly && { audioOnly: true }),
      exportOptions: input.exportOptions,
      export: kept,
      ...(youtubeUploadId && { youtubeUploadId }),
      projectSettings: project.settings,
      hwaccel,
      range: input.range,
      ...(input.playbackSection && { playbackSection: input.playbackSection }),
      key,
      previewContentKey,
      ...(input.temporaryLevels && { temporaryLevels: true }),
      demandPid: owner && !cached ? process.pid : undefined,
      queuePid: cached ? undefined : process.pid,
      path: cached?.path ?? null,
      state: cached ? "done" : "queued",
      progress: cached ? 1 : 0,
      finishedAt: cached ? now() : undefined,
      durationSeconds: cached?.durationSeconds ?? duration,
      width,
      height,
      changeId: input.changeId,
      createdAt: now(),
    });
    this.ctx.bus.publish({ type: "render.updated", projectId: render.projectId, render });
    if (cached) {
      if (kept) {
        recordRenderFinished(this.ctx, render);
        this.completeVideoExport(render);
      }
      return render;
    }
    this.ctx.db.afterCommit(() => {
      if (owner) this.owners.set(render.id, new Map([[owner, priority]]));
      this.queue.push(jobFor(render));
      this.pump();
    });
    return render;
  }

  /** Change just this reader. Its original HTTP request still owns its response and cancellation. */
  setPlaybackPriority(id: string, owner: string, priority: keyof typeof playbackRanks) {
    const owners = this.owners.get(id);
    const next = playbackRanks[priority];
    if (!owners?.has(owner) || owners.get(owner) === next) return;
    owners.set(owner, next);
    this.pump();
  }

  /** The owner no longer needs this render: it saved the file, gave up, or the editor cancelled. */
  release(id: string, owner: string) {
    const owners = this.owners.get(id);
    const current = this.ctx.repos.renders.get(id);
    const hadExportOwner = current?.export?.owner === owner;
    const hadYouTubeOwner = current?.youtubeUploadId === owner;
    // Cancel before clearing `export` when the last owner leaves so cancellation telemetry knows this was an export.
    if (owners?.delete(owner)) {
      if (!owners.size) {
        // Another version waiting on these exact bytes still needs the running encoder.
        const active = this.running.get(id);
        if (active?.job.playback && !active.controller.signal.aborted && this.queue.some(job => job.key === active.job.key)) this.pump();
        else if (!this.drain(id)) this.cancel(id);
        return;
      }
      if (hadExportOwner || hadYouTubeOwner) {
        this.update(id, r => ({
          ...(r.export?.owner === owner ? { export: undefined } : {}),
          ...(r.youtubeUploadId === owner ? { youtubeUploadId: undefined } : {}),
        }));
      }
      this.pump();
      return;
    }
    if (hadExportOwner || hadYouTubeOwner) {
      this.update(id, r => ({
        ...(r.export?.owner === owner ? { export: undefined } : {}),
        ...(r.youtubeUploadId === owner ? { youtubeUploadId: undefined } : {}),
      }));
    }
  }

  /**
   * The last viewer let go of a whole-video preview cache that's encoding (each Keep, Reject, revision or undo makes a
   * new version, and the player lets the old one go): it is cancelled, but the batches under way finish into the section
   * cache, where the next version's cache and player find every section the edit didn't touch. Killed, their encoders
   * threw away up to a batch of sections each, 86 times on 2026-12-05. False when this render can't wind down that way.
   */
  private drain(id: string): boolean {
    const worker = this.running.get(id);
    if (!worker?.drain || worker.assembling || worker.finishing || worker.draining || worker.controller.signal.aborted) return false;
    const render = this.ctx.repos.renders.get(id);
    if (!render || !isFullPreview(render) || render.export || render.youtubeUploadId || render.state !== "running") return false;
    // Under memory pressure, cancel immediately instead of keeping abandoned encoders resident.
    if (this.waitingForCacheSpace || effectiveRenderLimits(this.ctx.settings()).lowMemory) return false;
    // Never stack multiple abandoned caches winding down at the same time.
    for (const [otherId, other] of this.running) {
      if (other !== worker && other.draining && !other.controller.signal.aborted) {
        this.ctx.log(`[render] preempted render=${logId(otherId)} blocker=${logId(id)} reason=superseded`);
        other.controller.abort();
      }
    }
    worker.draining = true;
    worker.release?.();
    worker.release = undefined;
    worker.drain.abort();
    this.ctx.log(`[render] winding down render=${logId(id)} project=${logId(render.projectId)} reason=released`);
    this.finish(id, { state: "cancelled", finishedAt: now() });
    this.pump();
    return true;
  }

  /** Exports the desktop app still has to save, or to report as failed. */
  exports(): Render[] {
    return this.ctx.repos.renders.select("json_extract(json, '$.export.owner') IS NOT NULL AND state IN ('queued','running','done','failed')", [], "created_at");
  }

  stopProject(projectId: string, previewsOnly = false) {
    const uploadRender = previewsOnly ? activeProjectUpload(this.ctx, projectId)?.renderId : undefined;
    const jobs = this.ctx.repos.renders.select("project_id = ? AND state IN ('queued','running')", [projectId]);
    for (const job of jobs) {
      if (!previewsOnly || (isFullPreview(job) && !job.export && !job.youtubeUploadId && job.id !== uploadRender)) this.cancel(job.id);
    }
    if (!previewsOnly) {
      // Permanent deletion removes the render rows before stopping workers; clear any in-memory queued or running jobs too.
      let removedPlayback = false;
      for (let i = this.queue.length - 1; i >= 0; i--) {
        if (this.queue[i]!.projectId !== projectId) continue;
        const [removed] = this.queue.splice(i, 1);
        removed!.rest?.timer?.abort();
        this.owners.delete(removed!.id);
        if (removed!.playback) removedPlayback = true;
      }
      for (const worker of this.running.values()) {
        if (worker.job.projectId === projectId) {
          this.owners.delete(worker.job.id);
          worker.controller.abort();
        }
      }
      if (removedPlayback) this.pump();
      return;
    }
    // A cache already let go of finishes its batches only while the project's media may be prepared.
    for (const worker of this.running.values()) {
      if (worker.draining && worker.job.projectId === projectId) worker.controller.abort();
    }
  }

  /** `orphaned`: recovery found that the engine working on it is gone. */
  cancel(renderId: string, orphaned = false): Render | null {
    const render = this.ctx.repos.renders.get(renderId);
    if (!render) return null;
    const i = this.queue.findIndex(job => job.id === renderId);
    if (!orphaned && i < 0 && !this.running.has(renderId) && workerAlive(this.ctx, workerPid(render))) return render;
    if (i >= 0) this.queue.splice(i, 1)[0]!.rest?.timer?.abort();
    this.running.get(renderId)?.controller.abort();
    if (render.state === "queued" || render.state === "running") {
      const cancelled = this.finish(renderId, { state: "cancelled", finishedAt: now() });
      // Removing a queued version can also release or demote the encoder it was waiting for.
      if (i >= 0 && render.kind === "playback") this.pump();
      return cancelled;
    }
    return render;
  }

  private finish(id: string, outcome: Partial<Render> & { state: "done" | "failed" | "cancelled" }): Render | null {
    const hadExport = Boolean(this.ctx.repos.renders.get(id)?.export);
    const saved = this.update(id, () => ({ ...outcome, remainingSeconds: undefined, queuePid: undefined, demandPid: undefined,
      ...(outcome.state === "cancelled" && { export: undefined, youtubeUploadId: undefined }) }));
    // A completion listener may ask for the next section before this worker's finally returns its slot.
    const worker = this.running.get(id);
    if (worker) worker.finishing = true;
    this.owners.delete(id);
    if (!saved) return null;
    // Let equivalent readers revalidate and pick up their now-ready file before another
    // request of equal urgency starts encoding. Keep the normal order among all other jobs.
    if (outcome.state === "done" && saved.kind === "playback" && saved.previewContentKey) {
      const next = this.queue.findIndex(job => job.key === saved.previewContentKey && this.priority(job) === Priority.Playback);
      if (next > 0) this.queue.unshift(this.queue.splice(next, 1)[0]!);
    }
    this.ctx.bus.publish({ type: "render.updated", projectId: saved.projectId, render: saved });
    this.ctx.bus.renderFinished({ renderId: saved.id, projectId: saved.projectId, state: outcome.state });
    recordRenderFinished(this.ctx, saved, { exported: hadExport });
    if (outcome.state === "done" && saved.export) this.completeVideoExport(saved);
    return saved;
  }

  /** A cached export needs the same host save as a freshly encoded one, even if the requesting computer drops out. */
  private completeVideoExport(render: Render) {
    if (render.export?.onHost) this.ctx.db.afterCommit(() => autoSaveHostRender(this.ctx, render));
    logActivity(this.ctx, {
      projectId: render.projectId,
      actor: { type: "scarlet", name: "Scarlet" },
      type: "export.completed",
      summary: "Exported video (.mp4)",
      data: {
        format: "mp4",
        renderId: render.id,
        version: render.version,
        kind: render.kind,
        quality: render.quality,
        ...(render.range && { range: render.range }),
        ...(render.exportOptions && { exportOptions: render.exportOptions }),
        ...(render.durationSeconds !== undefined && { durationSeconds: render.durationSeconds }),
        ...(render.width && { width: render.width }),
        ...(render.height && { height: render.height }),
      },
    });
  }

  private priority(job: RenderJob): Priority {
    const owners = this.owners.get(job.id);
    if (!owners) return job.previewSegment ? Priority.Inspection : Priority.Requested;
    let rank = Priority.FullCache;
    for (const owner of owners.values()) if (owner < rank) rank = owner;
    return rank;
  }

  /** Separate versions have separate render records and validate their own sources. While one
   * worker makes their identical fragment, lend it the highest priority of all its readers. */
  private updatePlaybackPriority() {
    const waiting = new Map<string, Priority>();
    for (const job of this.queue) {
      if (!job.playback) continue;
      waiting.set(job.key, Math.min(waiting.get(job.key) ?? Priority.FullCache, this.priority(job)));
    }
    this.waitingForPicture = [...waiting.values()].includes(Priority.Playback);
    for (const [id, worker] of this.running) {
      if (!worker.job.playback || worker.finishing || worker.controller.signal.aborted) continue;
      const other = waiting.get(worker.job.key);
      if (other === undefined && this.owners.get(id)?.size === 0) {
        this.cancel(id);
        continue;
      }
      worker.priority = Math.min(this.priority(worker.job), other ?? Priority.FullCache);
      if (worker.priority === Priority.Playback) this.waitingForPicture = true;
      if (worker.priority === Priority.Playback || worker.priority === Priority.Ahead) worker.release ??= editorFirst.hold();
      else if (worker.release) {
        worker.release();
        worker.release = undefined;
      }
    }
    if (this.waitingForPicture) editorFirst.touch();
    editorFirst.check();
  }

  // A full preview or export can run several parallel picture batches inside one queue entry.
  // Share the RenderQueue concurrency budget across all running jobs and batches, pause background
  // cache batches while playback is waiting or memory is low, and release each slot as its batch ends.
  private acquirePictureBatch(worker: Worker, isPreview: boolean, signal: AbortSignal): (() => void) | Promise<() => void> {
    const canStart = () => {
      if (signal.aborted || worker.draining || worker.controller.signal.aborted) return true;
      const isBackgroundCache = isPreview && this.priority(worker.job) === Priority.FullCache;
      const limits = effectiveRenderLimits(this.ctx.settings());
      if (this.waitingForCacheSpace || limits.criticalMemory) return false;
      if (isBackgroundCache) {
        if (limits.lowMemory) return false;
        // Only wait on a running reader. A queued reader may itself be waiting for this slot.
        const hasRunningPlayback = [...this.running.values()].some(
          w => !w.draining && w.priority === Priority.Playback && !w.finishing && !w.controller.signal.aborted,
        );
        if (hasRunningPlayback) return false;
      }
      // An export keeps its encoders ahead of guesses, but a visible section gets the next free one.
      // On a one-encoder machine yield between batches, preserving the mix and all completed sections.
      // An equivalent queued reader is waiting for an existing worker, not for a free encoder.
      if (!isBackgroundCache && this.waitingForPicture &&
          this.queue.some(job => job.playback && !this.activeKeys.has(job.key) && this.priority(job) === Priority.Playback)) {
        if (!worker.activeBatches && !worker.lending) {
          worker.lending = true;
          // This may be the very first batch: there needn't be an earlier release to wake the queue.
          this.schedulePump(worker.job.id);
        }
        return false;
      }
      // The first active batch normally uses the base queue slot the worker already holds.
      if (!worker.activeBatches && !worker.lending) return true;
      const { total, guesses } = this.occupancy();
      if (total >= limits.concurrency) return false;
      if (isBackgroundCache) {
        if (total >= BACKGROUND_SLOTS) return false;
        if (this.queue.some(job => {
          if (this.activeKeys.has(job.key)) return false;
          const rank = this.priority(job);
          return rank < Priority.FullCache && (rank !== Priority.Preparation || guesses < MAX_GUESSES);
        })) return false;
      }
      return true;
    };
    const claim = () => {
      if (signal.aborted || worker.draining || worker.controller.signal.aborted) return () => {};
      worker.lending = false;
      worker.activeBatches++;
      let released = false;
      return () => {
        if (released) return;
        released = true;
        if (worker.activeBatches > 0) worker.activeBatches--;
        // A cache gives the encoder to whatever waits in the queue before it starts its next batch. A render the editor
        // is waiting on (an export) asks for its next batch first, and the queue has what it leaves: a guess at what
        // they open next took the encoder at each batch's end, until the export was down to one.
        if (!worker.draining && this.priority(worker.job) <= Priority.Ahead) this.schedulePump(worker.job.id);
        else this.pump();
      };
    };
    if (canStart()) return claim();
    return new Promise<() => void>(resolve => {
      const resume = () => {
        if (!canStart()) return;
        this.pausedBatches.delete(resume);
        signal.removeEventListener("abort", resume);
        resolve(claim());
      };
      this.pausedBatches.add(resume);
      signal.addEventListener("abort", resume, { once: true });
    });
  }

  private schedulePump(id: string) {
    setImmediate(() => {
      try { this.pump(); } catch (e) { this.ctx.log(`[render] ${id} couldn’t hand on its encoder: ${errorMessage(e)}`); }
    });
  }

  /** Non-queue encodes share the same critical stop, renewed only after pressure clears. */
  get pressureSignal(): AbortSignal {
    return this.pressure.signal;
  }

  /** Speculative readers give back their connections as soon as their queue is paused. */
  get preparationSignal(): AbortSignal {
    return this.preparation.signal;
  }

  /** A claimed transcription stays visible and cancellable while its model and scratch files wait. */
  async waitForMediaRoom(projectId: string, signal: AbortSignal, onChange?: (reason?: MediaHold) => void) {
    let previous: MediaHold | undefined;
    const report = (reason?: MediaHold) => {
      if (reason === previous) return;
      previous = reason;
      onChange?.(reason);
    };
    signal.throwIfAborted();
    for (;;) {
      const reason = effectiveRenderLimits(this.ctx.settings()).criticalMemory ? "memory" : !this.canStartCache(projectId) ? "disk" : undefined;
      report(reason);
      if (!reason) return;
      await new Promise<void>(resolve => {
        const wake = () => {
          this.mediaWaiters.delete(wake);
          signal.removeEventListener("abort", wake);
          resolve();
        };
        this.mediaWaiters.set(wake, report);
        signal.addEventListener("abort", wake, { once: true });
      });
      signal.throwIfAborted();
    }
  }

  get waitingForCacheSpace() {
    return this.cacheDisk !== undefined;
  }

  /** Try cleanup once for the whole library. A waiting export or preview holds no playback slot. */
  canStartCache(projectId: string): boolean {
    if (this.waitingForCacheSpace) return false;
    if (!isLibraryDiskCritical(this.ctx)) return true;
    void this.ctx.track(this.checkCacheSpace({ projectId }));
    return false;
  }

  /** The first open project starts a single read for the library. All windows share the regular machine ticks. */
  resourceSnapshot(): ResourcePressure {
    if (!this.ctx.bus.listenerCount("resources.changed")) {
      this.reportMemory(effectiveRenderLimits(this.ctx.settings()));
      if (!this.samplingDisk && !this.waitingForCacheSpace) void this.ctx.track(this.sampleDisk(false));
    }
    return this.resources;
  }

  private reportMemory(limits: RenderLimits) {
    // Admission also stops while a Mac sample is missing or stale. That alone isn't a measured shortage.
    if (limits.criticalMemory && availableMemory() === undefined) return;
    const memory = limits.criticalMemory ? "critical" : limits.lowMemory ? "low" : undefined;
    if (this.resources.memory === memory) return;
    const { disk } = this.resources;
    this.resources = { ...(disk && { disk }), ...(memory && { memory }) };
    this.ctx.bus.emit("resources.changed", this.resources);
  }

  private reportDisk(sample: StorageDisk | undefined) {
    if (!sample || this.ctx.shutdown.aborted) return;
    const { freeBytes } = sample;
    const level = freeBytes < CRITICAL_DISK_BYTES ? "critical" : sample.low ? "low" : undefined;
    const { disk, memory } = this.resources;
    // Report exact counts once per 64 MiB band, including every change in the rounded space to free.
    const band = 64 * 1024 ** 2;
    if (disk?.level === level && (!disk || Math.floor(disk.freeBytes / band) === Math.floor(freeBytes / band))) return;
    this.resources = { ...(memory && { memory }), ...(level && { disk: { level, freeBytes, criticalBytes: CRITICAL_DISK_BYTES } }) };
    this.ctx.bus.emit("resources.changed", this.resources);
  }

  private async checkCacheSpace(cleanup?: { projectId?: string }) {
    this.cacheDisk = "checking";
    try {
      if (cleanup) {
        this.updateWorkers();
        // The active project's cache is protected until the interrupted render closes.
        // Pruning a moment too early would waste the one cleanup attempt and strand the export.
        const closing = [...this.running.values()].filter(w => w.job.projectId === cleanup.projectId && w.controller.signal.aborted);
        if (closing.length) await Promise.allSettled(closing.map(w => w.closed));
        if (this.ctx.shutdown.aborted) return;
        await relieveDiskSpaceIfLow(this.ctx, cleanup.projectId)
          .catch(error => this.ctx.log(`[storage] couldn’t make room for renders: ${errorMessage(error)}`));
      }
      const disk = await libraryDisk(this.ctx);
      this.reportDisk(disk);
      this.cacheDisk = !disk || disk.freeBytes < CRITICAL_DISK_BYTES ? "waiting" : undefined;
      if (!this.cacheDisk && !this.ctx.shutdown.aborted) {
        this.updateWorkers();
        this.pump();
      }
    } catch (error) {
      if (this.cacheDisk === "checking") this.cacheDisk = "waiting";
      this.ctx.log(`[storage] checking for space will retry: ${errorMessage(error)}`);
    }
  }

  // Space can run out during a long encode even if no new jobs arrive. Sample off
  // the engine thread, at most once per resource tick and with one lookup in flight.
  private async sampleDisk(active: boolean) {
    this.samplingDisk = true;
    try {
      const disk = await libraryDisk(this.ctx);
      if (this.ctx.shutdown.aborted || this.waitingForCacheSpace) return;
      this.reportDisk(disk);
      // Looking at an idle project must never start eviction or pause workers.
      if (!active || !disk || disk.freeBytes >= CRITICAL_DISK_BYTES) return;
      const projectId = this.running.values().next().value?.job.projectId;
      await this.checkCacheSpace({ projectId });
    } finally {
      this.samplingDisk = false;
    }
  }

  /** Re-evaluate running and queued work on each host resource sample. */
  onMemoryChange() {
    if (this.ctx.shutdown.aborted) return;
    if (this.cacheDisk === "waiting") void this.ctx.track(this.checkCacheSpace());
    else if (!this.waitingForCacheSpace && !this.samplingDisk) {
      const active = this.ctx.pending.size > 0;
      if (active || this.ctx.bus.listenerCount("resources.changed")) void this.ctx.track(this.sampleDisk(active));
    }
    this.updateWorkers();
    this.pump();
  }

  private updateWorkers() {
    const limits = effectiveRenderLimits(this.ctx.settings());
    const disk = this.waitingForCacheSpace;
    this.reportMemory(limits);
    // Log changes immediately, and keep a recent sample during active work even
    // when no HTTP request completes. Do not log idle healthy samples.
    const level = limits.criticalMemory ? 2 : limits.lowMemory ? 1 : 0;
    const nowMs = Date.now();
    if ((this.memoryReport?.level ?? 0) !== level ||
        ((level || this.running.size || this.queue.length) && (!this.memoryReport || nowMs - this.memoryReport.at >= 10_000))) {
      this.memoryReport = { at: nowMs, level };
      // Sampling can itself fail under pressure. Always reach the stop signals below.
      try { this.ctx.log(engineMemoryLine(limits, this.running.size, this.queue.length)); }
      catch { /* The next resource tick can try again. */ }
    }
    if (disk || limits.lowMemory) this.preparation.abort();
    else if (this.preparation.signal.aborted) this.preparation = new AbortController();
    if (disk || limits.criticalMemory) {
      this.pressure.abort();
      // One hold can replace the other without waking the work in between.
      for (const report of this.mediaWaiters.values()) report(limits.criticalMemory ? "memory" : "disk");
    } else {
      if (this.pressure.signal.aborted) this.pressure = new AbortController();
      for (const wake of this.mediaWaiters.keys()) wake();
    }
    pictureLane(this.ctx).memoryChanged(limits);
    sourcePreviewMemoryChanged(this.ctx, limits);
    this.levels.pauseForMemory(limits.lowMemory, disk, limits.criticalMemory);
    if (!limits.lowMemory && !disk) return;
    // The critical limit applies to work already running too. Keep one active playhead, or one
    // open comparison if no playhead is running. Its peers keep their tickets and resume in turn.
    let keep: Worker | undefined;
    if (this.pressure.signal.aborted) {
      for (const worker of this.running.values()) {
        if (worker.draining || worker.finishing || worker.controller.signal.aborted) continue;
        const rank = worker.job.playback ? worker.priority : this.priority(worker.job);
        if (rank === Priority.Playback) { keep = worker; break; }
        if (!keep && livePicture(worker.job, rank)) keep = worker;
      }
    }
    for (const [id, worker] of this.running) {
      if (worker.controller.signal.aborted || (worker.finishing && !worker.draining)) continue;
      if (!worker.draining && (!this.pressure.signal.aborted || worker === keep)) continue;
      const reason = disk ? "low_disk" : "low_memory";
      this.ctx.log(`[render] preempted render=${logId(id)} reason=${reason}`);
      // Keep live tickets and completed sections. Release the slot only when the encoder closes.
      if (worker.draining) worker.controller.abort();
      else if (this.owners.get(id)?.size === 0) this.cancel(id);
      else worker.controller.abort(disk ? yieldForDisk : yieldForMemory);
    }
  }

  private preparingOnly(id: string): boolean {
    const worker = this.running.get(id);
    if (!worker) return false;
    const rank = worker.job.playback ? worker.priority : this.priority(worker.job);
    return rank === Priority.Preparation || rank === Priority.Next || rank === Priority.Standby;
  }

  private yieldFor(priority: Priority, blocker: string) {
    // Guesses and parked sections can fill idle slots, never restart a whole preview.
    if (priority >= Priority.Next) return;
    // An abandoned cache winding down gives up its slots first whenever live work needs room.
    for (const [id, worker] of this.running) {
      if (!worker.draining || worker.controller.signal.aborted) continue;
      this.ctx.log(`[render] preempted render=${logId(id)} blocker=${logId(blocker)} reason=higher_priority`);
      worker.controller.abort();
      return;
    }
    let victim: string | undefined, cache: string | undefined;
    let lowest: Priority = priority;
    for (const [id, { controller, job, priority: active, finishing, assembling, draining }] of this.running) {
      if (draining) continue;
      if (finishing || controller.signal.aborted) return; // A slot is already on its way.
      if (assembling) continue;
      const rank = job.playback ? active : this.priority(job);
      if (rank === Priority.FullCache) { cache = id; continue; }
      // An open card can occupy every slot making its Before and After movies.
      // Only the playhead outranks those movies. Explicit exports stay protected.
      if (rank <= lowest || (rank === Priority.Requested && !job.previewSegment)) continue;
      // Only an actual viewer may interrupt an inspection or the next section of playback.
      if ((rank === Priority.Ahead || rank === Priority.Inspection) && priority !== Priority.Playback) continue;
      victim = id;
      lowest = rank;
    }
    // Restarting a short guess costs less than losing the entire mix for a full preview.
    if (cache && lowest < Priority.Preparation) victim = cache;
    if (victim) {
      this.ctx.log(`[render] preempted render=${logId(victim)} blocker=${logId(blocker)} reason=higher_priority`);
      // A borrowed worker with no readers on its own version needn't restart. The waiting
      // version will run under its own identity if it still needs the file when a slot opens.
      if (this.owners.get(victim)?.size === 0) this.cancel(victim);
      else this.running.get(victim)!.controller.abort(yieldCacheWorker);
    }
  }

  /** Number of render jobs currently running (for stall and diagnostics logging). */
  activeCount(): number {
    return this.running.size;
  }

  /** Number of encoder slots currently held by one worker (its base slot plus extra parallel picture batches). */
  private workerSlots(worker: Worker): number {
    return worker.lending ? 0 : Math.max(1, worker.activeBatches);
  }

  /** How many encoder slots the running jobs take (including caches winding down), and how many of them the editor is waiting on. */
  private occupancy() {
    let total = 0, urgent = 0, guesses = 0, lent = 0;
    for (const worker of this.running.values()) {
      const slots = this.workerSlots(worker);
      if (worker.lending) lent++;
      total += slots;
      if (worker.draining) continue;
      const rank = worker.job.playback ? worker.priority : this.priority(worker.job);
      if (rank <= Priority.Ahead) urgent += slots;
      if (rank === Priority.Preparation) guesses += slots;
    }
    return { total, urgent, guesses, lent };
  }

  private pump() {
    // Keep waiting jobs durable during shutdown. Recovery reuses their original IDs.
    if (this.ctx.shutdown.aborted) return;
    this.updatePlaybackPriority();
    const settings = this.ctx.settings();
    // Work the editor is waiting on starts beside background work, up to a memory-bounded burst, instead of killing it:
    // the background work's processes yield to it anyway (`editorFirst`), and a killed one starts over.
    const { concurrency, burst, lowMemory, criticalMemory } = effectiveRenderLimits(settings);
    while (this.queue.length) {
      const { total, urgent, guesses, lent } = this.occupancy();
      const hasFullPreview = [...this.running.values()].some(w => w.job.fullPreview);
      // An equivalent job can reuse its predecessor's finished file. Let unrelated work run meanwhile.
      let index = -1, cacheIndex = -1, priority = Priority.FullCache;
      for (const [i, job] of this.queue.entries()) {
        if (this.activeKeys.has(job.key)) continue;
        const rank = this.priority(job);
        if ((criticalMemory || this.waitingForCacheSpace) && !livePicture(job, rank)) continue;
        if (lowMemory && (rank >= Priority.Inspection || (job.waitForMemory && !livePicture(job, rank)))) continue;
        if (rank >= Priority.Preparation && total >= BACKGROUND_SLOTS) continue;
        if (rank === Priority.Preparation && (guesses >= MAX_GUESSES || this.waitingForPicture)) continue;
        if (rank === Priority.FullCache) {
          if (job.rest?.timer || this.waitingForPicture || hasFullPreview) continue;
          if (cacheIndex < 0) cacheIndex = i;
        }
        if (index >= 0 && rank >= priority) continue;
        index = i;
        priority = rank;
        if (rank === Priority.Playback) break;
      }
      if (index < 0) break;
      // Run a waiting cache beside a guess, or take turns in arrival order when
      // only one encoder is free. Later guesses and parked reads can't starve it.
      if (priority >= Priority.Preparation && cacheIndex >= 0 && (guesses > 0 || cacheIndex < index)) {
        index = cacheIndex;
        priority = Priority.FullCache;
      }
      // Assembly only copies finished picture and sound. Allow at most one extra
      // playhead job here so a seek needn't throw away that last copy or wait for it.
      const spare = !this.waitingForCacheSpace && !lowMemory && priority === Priority.Playback && [...this.running.values()].some(w => w.assembling && this.priority(w.job) === Priority.FullCache);
      const beside = priority <= Priority.Ahead && (urgent < concurrency || priority === Priority.Playback) ? burst : 0;
      const slots = this.waitingForCacheSpace ? 1 : concurrency + Math.max(spare ? 1 : 0, beside);
      // A lent encoder goes straight back to the export when the playhead is done.
      if (total + (priority === Priority.Playback ? 0 : lent) >= slots) {
        this.yieldFor(priority, this.queue[index]!.id);
        break;
      }
      const job = this.queue[index]!;
      const { id, projectId, key } = job;
      if (priority === Priority.FullCache && job.rest) {
        // Start the grace period once a worker is free. A long playback request shouldn't
        // exhaust it. Later seeks never extend the timer, so the cache still makes progress.
        job.rest.timer = new AbortController();
        const signal = AbortSignal.any([job.rest.timer.signal, this.ctx.shutdown]);
        void this.ctx.track(delay(job.restartDelay, undefined, { signal }).then(() => {
          delete job.rest;
          this.pump();
        }, () => {}), projectId);
        continue;
      }
      if (!livePicture(job, priority) && !this.canStartCache(projectId)) continue;
      this.queue.splice(index, 1);
      delete job.waitForMemory;
      job.rest?.timer?.abort(); // An explicit request promoted the preview during its delay.
      delete job.rest;
      this.activeKeys.add(key);
      const ac = new AbortController();
      const worker: Worker = { job, controller: ac, priority, drain: new AbortController(), activeBatches: 0,
        release: priority === Priority.Playback || priority === Priority.Ahead ? editorFirst.hold() : undefined };
      this.running.set(id, worker);
      // Recheck ownership while encoding: a preparation can become the section being watched.
      const background = () => {
        if (worker.draining) return true;
        const rank = job.playback ? worker.priority : this.priority(job);
        if (rank === Priority.Next) return false;
        return rank >= Priority.Inspection || (rank === Priority.Ahead && this.waitingForPicture);
      };
      worker.closed = this.ctx.track(
        editorFirst.run(background, () => this.run(job, AbortSignal.any([ac.signal, this.ctx.shutdown])))
          .catch((e) => this.ctx.log(`[render] ${id} crashed: ${errorMessage(e)}`))
          .finally(() => {
            worker.release?.();
            try {
              // Release durable work only after the cancelled encoder has closed its file.
              if (this.ctx.shutdown.aborted) this.releaseWorker(id);
              else if (ac.signal.reason === yieldCacheWorker || ac.signal.reason === yieldForMemory || ac.signal.reason === yieldForDisk) {
                const queued = this.update(id, r => r.state === "running" ? { state: "queued", progress: 0, reused: undefined, remainingSeconds: undefined } : undefined);
                if (queued) {
                  const reason = ac.signal.reason === yieldForDisk ? "low_disk" : ac.signal.reason === yieldForMemory ? "low_memory" : "higher_priority";
                  this.ctx.log(`[render] requeued render=${logId(id)} project=${logId(projectId)} reason=${reason}`);
                  this.ctx.bus.publish({ type: "render.updated", projectId: queued.projectId, render: queued });
                  if (ac.signal.reason === yieldForMemory) job.waitForMemory = true;
                  if (this.priority(job) === Priority.FullCache) {
                    job.restartDelay = Math.min(1_600, job.restartDelay ? job.restartDelay * 2 : 200);
                    job.rest = {};
                  }
                  this.queue.push(job);
                }
              }
            } catch (e) {
              this.ctx.log(`[render] ${id} couldn’t be released: ${errorMessage(e)}`);
            } finally {
              // Whatever the database said, the slot is free: held, nothing in this lane would render until a restart.
              this.running.delete(id);
              this.activeKeys.delete(key);
              this.pump();
            }
          }),
        projectId,
      );
    }
    // Recheck after filling the available slots, including a handoff to the next playhead.
    for (const check of this.pausedBatches) check();
  }

  private async run(job: RenderJob, signal: AbortSignal) {
    const { id } = job;
    let render = this.update(id, r => r.state === "queued" ? { state: "running", progress: 0, reused: undefined, remainingSeconds: undefined } : undefined);
    if (!render) return;
    this.ctx.bus.publish({ type: "render.updated", projectId: render.projectId, render });

    let unpublished: string | undefined;
    let read = new Set<string>();
    // The failure sentence names the sources this render read, so the project outlives the try.
    let project: Project | undefined;
    let encoding: RenderEncoding | void = undefined;
    try {
      // The keys below name this render by its source files: linked ones are looked up first without holding the engine.
      const upgrading = !render.key.endsWith(ASSEMBLY_REVISION);
      const linked = this.linkedSourceFiles(render.projectId, render.version, upgrading ? undefined : sourceWindow(render));
      const sources = linked && await statSourceFiles(linked);
      if (signal.aborted) return;
      let queuedKey: string | undefined;
      const outer = this.sources;
      if (sources) this.sources = outer ? new Map([...outer, ...sources]) : sources;
      try {
        const current = upgrading ? this.ctx.repos.projects.get(render.projectId) : this.projectFor(render);
        if (!current) throw new Error("project not found");
        project = { ...current, settings: render.projectSettings ?? current.settings };
        const previousKey = render.previewContentKey;
        const currentKey = this.contentKeyOf(render, project);
        this.assertQueuedSourceUnchanged(render, project, currentKey);
        if (upgrading || currentKey !== previousKey) {
          const rekeyed = this.update(id, r => ({ key: upgrading ? withoutOldMix(r.key) + ASSEMBLY_REVISION : r.key, previewContentKey: currentKey }));
          if (!rekeyed) return;
          render = rekeyed;
        }
        queuedKey = render.previewContentKey;
        if (render.previewContentKey) {
          const cached = this.cachedPreview(render.previewContentKey);
          if (cached) {
            this.finish(id, { state: "done", path: cached.path, durationSeconds: cached.durationSeconds ?? render.durationSeconds, progress: 1, finishedAt: now() });
            return;
          }
        }
      } finally {
        this.sources = outer;
      }
      const entry = this.version(project, render.version);
      const scope = (render.kind === "playback" || render.kind === "segment") && render.range
        ? windowRenderVersion(entry, playbackCoverage(render.playbackSection ?? render.range, project.settings.fps), project.settings, project) : entry;
      // A cut review still plans its section boundaries on the original timeline.
      const timeline = render.kind === "playback" ? scope.timeline : entry.timeline;
      read = scope.sourceIds;
      if (!render.audioOnly && !render.hdrPreview && (render.quality ?? "preview") === "preview" && render.kind !== "export" && !this.preparingOnly(id)) prepareSourceProxies(this.ctx, read);
      const dir = this.ctx.paths.renders(project.id);
      mkdirSync(dir, { recursive: true });
      const uniqueOutput = render.demandPid || render.kind === "full" || render.kind === "export" || ((render.kind === "segment" || render.kind === "playback") && render.quality === "preview");
      const file = uniqueOutput ? `${render.id}.mp4` : `${render.key}.mp4`;
      const output = join(dir, file);
      if (uniqueOutput) unpublished = output;
      let last = 0, lastBus = 0, progress = 0;
      let reused: Render["reused"];
      let remainingSeconds: number | undefined;
      const currentRender = render;
      const isPlayback = currentRender.kind === "playback";
      const dbThrottleMs = currentRender.kind === "segment" ? 150 : 500;
      const busThrottleMs = isPlayback ? 120 : dbThrottleMs;
      const publishProgress = (cachedRanges?: TimeRange[], force = false) => {
        const t = Date.now();
        if (!cachedRanges && !force && t - lastBus < busThrottleMs && progress < 1) return;
        lastBus = t;
        if (isPlayback && !cachedRanges && !force && t - last < dbThrottleMs && progress < 1) {
          if (!signal.aborted) {
            this.ctx.bus.publish({ type: "render.updated", projectId: currentRender.projectId, render: { ...currentRender, state: "running", progress } });
          }
          return;
        }
        last = t;
        quietProgress(this.ctx, `render progress (${id})`, () => {
          const upd = this.update(id, r => r.state === "running"
            ? { progress, remainingSeconds, ...(cachedRanges && { cachedRanges }), ...(reused && { reused }) }
            : undefined);
          if (upd) this.ctx.bus.publish({ type: "render.updated", projectId: upd.projectId, render: upd });
        });
      };
      const onProgress = (p: number) => { progress = Math.min(1, Math.max(0, p)); publishProgress(); };
      const onRemainingSeconds = (value: number | undefined) => {
        const cleared = remainingSeconds !== undefined && value === undefined;
        remainingSeconds = value;
        if (cleared) publishProgress(undefined, true);
      };
      const onWarning = (warning: string) => this.ctx.log(`[render] ${id} warning: ${clip(warning, 300)}`);
      const lutRoots = this.ctx.paths.lutRoots;
      const fontDirs = [this.ctx.paths.styleGuidesLibrary, this.ctx.paths.attachments(project.id)];
      const chromePath = this.ctx.options.env?.SCARLET_CHROME || undefined;
      let captionFallback = false;
      const onCaptionFallback = () => { captionFallback = true; };
      const opts = { onCaptionFallback, mediaRoot: this.ctx.paths.media(project.id), lutRoots, fontDirs, chromePath, quality: render.quality ?? "preview", height: render.height, hwaccel: render.hwaccel, onProgress, onWarning, signal,
        ...(render.audioOnly && { audioOnly: true }),
        ...(render.hdrPreview && { hdrPreview: true }),
        ...(render.temporaryLevels && { temporaryLevels: true }) } as const;
      if (render.kind === "full" || render.kind === "export") {
        const custom = render.kind === "export" ? {
          exportHeight: render.height, exportRange: render.range ?? undefined, omitCaptions: render.exportOptions?.omitCaptions,
          best: render.exportOptions?.bestQuality,
        } : {};
        const worker = this.running.get(id);
        const fullPreview = isFullPreview(render);
        // As many encoders as the computer runs with memory to spare: `acquirePictureBatch` keeps them to what it has room
        // for now. Sized to a moment when memory was short, the render kept one or two for its whole length.
        const most = renderConcurrency(this.ctx.settings());
        const fullConcurrency = fullPreview && !render.export ? Math.min(most, BACKGROUND_SLOTS) : most;
        encoding = await this.ctx.render.renderFullCached(project, timeline, this.ctx.paths.segments(project.id), output, {
          ...opts, ...custom, concurrency: fullConcurrency,
          automaticConcurrency: !this.ctx.settings().render.concurrencyChosen,
          shortPreviewRuns: this.priority(job) === Priority.FullCache && !!job.restartDelay,
          beforePictureBatch: worker ? signal => this.acquirePictureBatch(worker, fullPreview, signal) : undefined,
          // `drain` only lets go of a preview nobody keeps, whoever asked for it first. One first asked for as a file to
          // keep never heard it was let go of, and encoded on to its end with none of its encoders counted.
          stopBeforeBatch: fullPreview ? worker?.drain?.signal : undefined,
          onAssembling: fullPreview ? () => {
            if (worker) worker.assembling = true;
          } : undefined,
          onCachedRanges: render.kind === "full" && render.quality === "preview" ? publishProgress : undefined,
          // The renderer reports this just before the progress it accounts for, which saves both.
          onReused: value => { reused = value; },
          onRemainingSeconds,
        });
      } else if (render.kind === "playback" && render.range) {
        const pictures = previewPictures(opts.mediaRoot);
        const onPlaybackChunk = this.playbackReaders.get(id);
        this.playbackReaders.delete(id);
        const result = await this.ctx.render.renderPlaybackSegment(project, timeline, render.range, this.ctx.paths.segments(project.id), output, {
          ...opts,
          ...(render.playbackSection && { playbackSection: render.playbackSection }),
          ...(onPlaybackChunk && { onPlaybackChunk }),
          pictureSource: async (asset, from, to, height, stretched) => {
            const copy = await pictures(asset, from, to, height, stretched);
            // A stretched ask follows one that already missed and asked for a copy.
            if (!copy && !stretched && !signal.aborted && !this.preparingOnly(id)) wantSourceProxy(this.ctx, asset.id, "playback", from);
            return copy;
          },
        });
        if (result?.captionFallback) onCaptionFallback();
      } else {
        const range = render.range ?? { start: 0, end: timelineDuration(timeline) };
        const sections = render.kind === "segment" && (render.quality ?? "preview") === "preview" && render.range
          ? spanningSections(renderVersionSections(entry, project), range) : undefined;
        // A preview window on whole sections is assembled from the section cache: only what isn't cached is encoded.
        const assembled = sections && Math.abs(sections.start - range.start) < 1e-6 && Math.abs(sections.end - range.end) < 1e-6 &&
          await this.ctx.render.renderFullCached(project, timeline, this.ctx.paths.segments(project.id), output,
            { ...opts, exportRange: sections, sectionSources: read, concurrency: 1 }).then(() => true, (error: unknown) => {
            if (signal.aborted) throw error;
            this.ctx.log(`[render] ${id} couldn’t assemble its window from sections, rendering it whole: ${clip(errorMessage(error), 300)}`);
            rmSync(output, { force: true });
            return false;
          });
        if (!assembled) await this.ctx.render.renderRange(project, scope.timeline, range, output, { ...opts, loudnessCacheDir: this.ctx.paths.segments(project.id) });
      }
      // A cache let go of while it wound down has been cancelled already: its sections are in the cache, its file isn't wanted.
      if (signal.aborted || this.running.get(id)?.draining) return;
      if (queuedKey) {
        const done = render;
        const linkedNow = this.linkedSourceFiles(done.projectId, done.version, sourceWindow(done));
        const sourcesNow = linkedNow && await statSourceFiles(linkedNow);
        if (signal.aborted) return;
        const current = this.withStats(sourcesNow, () => {
          const latest = this.projectFor(done);
          return !!latest && this.isCurrent(done, latest);
        });
        if (!current) throw conflict("render_source_changed", "A source changed during the render. Request a new render.");
      }
      const size = statSync(output).size;
      if (size === 0) throw new Error("render produced an empty file");
      const duration = render.range ? render.range.end - render.range.start : timelineDuration(timeline);
      // Deliver the fallback to this caller, but retry the requested caption style next time.
      const fallback = captionFallback ? { key: render.key + "-fallback", previewContentKey: render.previewContentKey && render.previewContentKey + "-fallback" } : {};
      this.finish(id, { state: "done", progress: 1, path: file, durationSeconds: duration, finishedAt: now(), ...fallback });
      unpublished = undefined;
      if (encoding && isVideoExport(render)) {
        let mode: string;
        if (encoding.encoder === "copy") mode = "copied original video";
        else if (encoding.rendered === 0) mode = "assembled cached video";
        else mode = (["libx264", "libx265"].includes(encoding.encoder) ? "software encoder " : "hardware encoder ") + encoding.encoder;
        this.ctx.log(`[render] ${id} export video: ${mode}`);
      }
    } catch (e) {
      if (signal.aborted) return;
      const winding = this.running.get(id);
      if (winding?.draining) {
        if (e !== winding.drain?.signal.reason) this.ctx.log(`[render] ${id} stopped while winding down: ${clip(errorMessage(e), 300)}`);
        return;
      }
      const message = errorMessage(e);
      this.ctx.log(`[render] ${id} failed: ${message}`);
      const media = project ? this.ctx.paths.media(project.id) : "";
      const sources = (project?.media ?? []).filter(asset => read.has(asset.id))
        .map(asset => ({ name: asset.name, file: mediaFilePath(media, asset), linked: isLinkedMedia(asset) }));
      const what = render.kind === "full" || render.kind === "export" ? "the video" : "this part of the video";
      const error = renderFailure(e, sources, what);
      // ffmpeg's own words stay with the render for an agent to read, as far as they say anything the sentence doesn't.
      this.finish(id, { state: "failed", error, ...(error !== message && { errorDetail: message.slice(0, 4000) }), finishedAt: now() });
    } finally {
      if (unpublished) rmSync(unpublished, { force: true });
    }
  }
}
