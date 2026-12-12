/**
 * Cache short picture sections independently of their sound. A level change keeps
 * the picture, and a cut can reuse footage that moved earlier. Assembly copies
 * the encoded streams.
 */
import { randomUUID } from "node:crypto";
import { PlaybackMux, playbackTracks } from "./playbackMux.js";
import { constants as fsConstants } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { isPlaybackWindow, mergeRanges, planPlaybackSegments, planSegments, sourceClockAnchors, timelineDuration, TimelinePlanningError } from "@scarlet/timeline";
import type { Clip, Project, Timeline, TimeRange } from "@scarlet/timeline";
import { hdrEncoder } from "./hdrExport.js";
import { withRenderEncoder, type VideoEncoder } from "./encoder.js";
import { hasVisibleCaptions } from "./captionCues.js";
import { captionRendererKind } from "./chromeCaptions.js";
import { FfmpegError, LOCAL_MEDIA_INPUT, failureReason, logElapsed, logRender, requireDrawtext, runFfmpeg, runFields, sampleCount, spawnObserver } from "./exec.js";
import { copyOriginalPicture, wholeOriginalPicture } from "./pictureCopy.js";
import { deliveryRuns, nativeMovie, nativePictureKey, nativeUhdDelivery, pictureConcurrency } from "./nativeMovie.js";
import { renderProgramAudio, renderSectionSound } from "./programAudio.js";
import { outputSize, renderRange, type RenderOptions } from "./render.js";
import { RenderEtaEstimator, segmentComplexity } from "./renderEta.js";
import {
  CAPTION_RENDER_REVISION,
  DELIVERY_AUDIO_REVISION,
  MOTION_TRANSFORM_REVISION,
  PROXY_CLOCK_REVISION,
  RENDER_REVISION,
  SMOOTH_TRANSFORM_REVISION,
  TRANSITION_RENDER_REVISION,
  captionFonts,
  lutFileStamps,
  pictureTimeline,
  segmentInfo,
  segmentKey,
  usesRevisedProxyClock,
  type SegmentInfo,
  type SegmentKeyOptions,
} from "./segmentKey.js";
import {
  concatFile,
  exportSegments,
  fileHasContent,
  publishRenderFile,
  renderBatch,
  segmentTimelines,
  withStagedFile,
  withTempDir,
} from "./segmentUtils.js";
import { planTransitions } from "./transitions.js";

export type { PreviousMix } from "./segmentKey.js";

export {
  CAPTION_RENDER_REVISION,
  DELIVERY_AUDIO_REVISION,
  MOTION_TRANSFORM_REVISION,
  PROXY_CLOCK_REVISION,
  RENDER_REVISION,
  SMOOTH_TRANSFORM_REVISION,
  TRANSITION_RENDER_REVISION,
  lutFileStamps,
  segmentKey,
  usesRevisedProxyClock,
  type SegmentInfo,
  type SegmentKeyOptions,
};

export interface AssembleOptions {
  /** Estimate front index space from the video and AAC packet counts for previews and exports. */
  deliveryFps?: number;
  /** Frame-snapped section lengths. Container audio padding must not move a later picture. */
  pictureDurations?: number[];
  /** Completed gapless AAC program. Keep its MP4 priming edit intact during remux. */
  completedAudio?: { file: string; pictureDurations: number[]; sampleRate: number };
  ffmpegPath?: string;
  signal?: AbortSignal;
  tempDir?: string;
}

/** Concatenate identically-encoded mp4 segments without re-encoding. */
export async function assembleSegments(files: string[], output: string, opts: AssembleOptions = {}): Promise<void> {
  if (!files.length) throw new Error("no segments to assemble");
  await withTempDir(opts.tempDir, "scarlet-concat-", async tmp => {
    const audio = opts.completedAudio;
    const durations = audio?.pictureDurations ?? opts.pictureDurations;
    if (durations && durations.length !== files.length) throw new Error("Picture duration count differs.");
    const list = files.map((file, i) => {
      const entry = concatFile(file);
      return durations ? entry + "\nduration " + durations[i]!.toFixed(9) : entry;
    });
    const listPath = path.join(tmp, "segments.txt");
    await fs.writeFile(listPath, list.join("\n") + "\n");
    await fs.mkdir(path.dirname(path.resolve(output)), { recursive: true });
    const input = ["-f", "concat", "-safe", "0", "-i", listPath];
    const streams = audio
      ? [...input, ...LOCAL_MEDIA_INPUT, "-i", audio.file, "-map", "0:v:0", "-map", "1:a:0", "-movie_timescale", String(audio.sampleRate)]
      : input;
    // The concat demuxer exposes AAC priming before zero. Rebasing that first
    // packet to zero would delay every picture of an assembled preview by 1024 samples.
    const mux = (index: string[]) => runFfmpeg(
      ["-y", "-copyts", ...streams, "-map_chapters", "-1", "-avoid_negative_ts", "disabled", "-c", "copy", ...index, output],
      { ffmpegPath: opts.ffmpegPath, signal: opts.signal });
    if (audio && opts.deliveryFps) {
      // Leave space for MP4 sample sizes, offsets, timing and sync tables. This saves moving
      // the entire video a second time. The tables vary with interleaving and B frames.
      const seconds = audio.pictureDurations.reduce((sum, d) => sum + d, 0);
      const bytes = Math.ceil(8192 + seconds * (32 * opts.deliveryFps + 12 * audio.sampleRate / 1024));
      if (bytes > 0 && bytes <= 64 * 1024 * 1024) {
        try {
          return await mux(["-moov_size", String(bytes)]);
        } catch (error) {
          if (opts.signal?.aborted || !(error instanceof FfmpegError) || !/moov_size/i.test(error.stderr)) throw error;
          // A larger index or an older muxer needs the normal two-pass layout.
        }
      }
    }
    await mux(["-movflags", "+faststart"]);
  });
}

export interface CachedRenderOptions extends RenderOptions {
  /** Publish the first sections sooner when resuming a preemptible preview. */
  shortPreviewRuns?: boolean;
  /** Let interactive work go first between batches, before acquiring any shared segment. May return a release callback run when the batch finishes. */
  beforePictureBatch?(signal: AbortSignal): void | (() => void) | Promise<void | (() => void)>;
  /**
   * Once aborted, start no more batches but let the ones encoding finish, so the sections they publish stay in the cache
   * for the next version; then the render rejects with this signal's reason. A cache let go of mid-way (each Keep,
   * Reject or undo makes a new version) used to kill its encoders and throw their half-done sections away.
   */
  stopBeforeBatch?: AbortSignal;
  /** Both sound and picture are complete. The final copy needs no encoder. */
  onAssembling?(): void;
  onCachedRanges?: (ranges: TimeRange[]) => void;
  /**
   * Called once, before encoding, when some sections were already encoded: their length in seconds and the progress
   * they account for (on the onProgress scale), so a head start can be shown as reused rather than as fast work.
   */
  onReused?: (reused: { seconds: number; progress: number }) => void;
  /**
   * Estimated seconds left to finish encoding the uncached picture sections, or undefined while warming up,
   * resetting on an encoder fallback, or once picture encoding has finished.
   */
  onRemainingSeconds?: (seconds: number | undefined) => void;
  exportRange?: TimeRange;
  omitCaptions?: boolean;
  segmentSeconds?: number;
  /** Segments rendered at once (default 1; ffmpeg is already multi-threaded). */
  concurrency?: number;
  /** The desktop chose its worker count from this machine. An explicit limit always wins. */
  automaticConcurrency?: boolean;
}

export interface CachedRenderResult {
  output: string;
  duration: number;
  segments: SegmentInfo[];
  rendered: number;
  reused: number;
  encoder: string;
  warnings: string[];
  /** At least one section used simpler captions. Do not reuse the assembly as a normal render. */
  captionFallback?: true;
}

interface SegmentWrite {
  warnings: string[];
  /** FFmpeg's text drew the captions Chrome was to draw, and the section was kept in its drawtext place. */
  drawtext?: true;
}

/** Captions FFmpeg's text drew when Chrome couldn't are kept as a drawtext render, so Chrome draws them next time. */
function keepAsDrawtext(segment: SegmentInfo): void {
  if (segment.drawtext) Object.assign(segment, segment.drawtext);
}

async function writeSegment(project: Project, timeline: Timeline, segment: SegmentInfo, opts: RenderOptions): Promise<SegmentWrite> {
  // A long export plans all its segments up front. Playback may have filled this one since then.
  if (await fileHasContent(segment.file)) {
    segment.cached = true;
    return { warnings: [] };
  }
  return withStagedFile(segment.file, "part.mp4", async temp => {
    const result = await renderRange(project, timeline, segment.range, temp, { ...opts, cacheIntermediate: true });
    const drawtext = result.captionFallback ? segment.drawtext : undefined;
    await publishRenderFile(temp, drawtext?.file ?? segment.file, "cache", opts.signal);
    return { warnings: result.warnings, ...(drawtext && { drawtext: true as const }) };
  });
}

/** Bounds for one multi-part encode: decoders opened together and work lost to a cancellation. */
const RUN_PARTS = 8;
const RUN_SECONDS = 40;
const RUN_MEDIA_CLIPS = 6;

type PendingSegment = readonly [SegmentInfo, number];

/** Group adjacent missing segments so one decode of their sources serves all of them. */
function planRuns(todo: readonly PendingSegment[], parts: Timeline[], maxParts: number, shortRuns = 0): PendingSegment[][] {
  const runs: PendingSegment[][] = [];
  let run: PendingSegment[] = [];
  let clips = new Set<Clip>();
  for (const entry of todo) {
    const [segment, index] = entry;
    const own = parts[index]!.tracks.flatMap(track => track.clips.filter(clip => clip.kind === "media"));
    const merged = new Set([...clips, ...own]);
    const last = run.at(-1);
    const limit = runs.length < shortRuns ? Math.min(2, maxParts) : maxParts;
    if (last && last[1] === index - 1 && run.length < limit && merged.size <= RUN_MEDIA_CLIPS &&
        segment.range.end - run[0]![0].range.start <= RUN_SECONDS + 1e-6) {
      run.push(entry);
      clips = merged;
    } else {
      if (run.length) runs.push(run);
      run = [entry];
      clips = new Set(own);
    }
  }
  if (run.length) runs.push(run);
  return runs;
}

/** Encode adjacent segments from one decode. Undefined when another writer owns one of them. */
async function writeRun(project: Project, timeline: Timeline, segments: SegmentInfo[], opts: RenderOptions): Promise<string[] | undefined> {
  for (const segment of segments) {
    if (writingSegments.has(path.resolve(segment.file)) || await fileHasContent(segment.file)) return undefined;
  }
  const range = { start: segments[0]!.range.start, end: segments.at(-1)!.range.end };
  const [part] = segmentTimelines(timeline, [range]);
  const temps = segments.map(segment => `${segment.file}.${randomUUID()}.part.mp4`);
  try {
    const split = { ...opts, cacheIntermediate: true,
      splits: segments.map((segment, k) => ({ range: segment.range, output: temps[k]! })) };
    // An unsupported delivery run goes back through the original individual
    // sections. Never build a different FFmpeg graph across their cut points.
    const result = opts.quality === "delivery"
      ? await nativeMovie(project, part!, range, temps[0]!,
          outputSize(project.settings, opts.quality, opts.height, opts.exportHeight), split, [])
      : await renderRange(project, part!, range, temps[0]!, { ...split, onProgress: undefined });
    if (!result) return;
    for (const [k, segment] of segments.entries()) {
      if (result.captionFallback) keepAsDrawtext(segment);
      await publishRenderFile(temps[k]!, segment.file, "cache", opts.signal);
    }
    return result.warnings;
  } finally {
    await Promise.all(temps.map(temp => fs.rm(temp, { force: true })));
  }
}

interface SegmentJob {
  controller: AbortController;
  readers: Map<(fraction: number) => void, (() => boolean) | undefined>;
  result: Promise<SegmentWrite>;
}

const writingSegments = new Map<string, SegmentJob>();

async function fillSegment(project: Project, timeline: Timeline, segment: SegmentInfo, opts: RenderOptions): Promise<string[]> {
  const signal = opts.signal;
  signal?.throwIfAborted();
  if (segment.cached) return [];
  const file = path.resolve(segment.file);
  const priority = spawnObserver.priority;
  const report = (fraction: number) => opts.onProgress?.(fraction);
  let job = writingSegments.get(file);
  if (!job || job.controller.signal.aborted) {
    const controller = new AbortController();
    const readers: SegmentJob["readers"] = new Map([[report, priority?.current()]]);
    // A player joining an in-flight cache write needs that encoder at normal speed.
    // Each reader can itself change priority while subscribed. Unmarked work is foreground.
    const background = () => {
      for (const stillBackground of readers.values()) if (!stillBackground?.()) return false;
      return true;
    };
    const write = () => writeSegment(project, timeline, segment, {
      ...opts, signal: controller.signal, onProgress: fraction => { for (const notify of readers.keys()) notify(fraction); },
    });
    const result = (priority ? priority.run(background, write) : write()).finally(() => {
      if (writingSegments.get(file)?.controller === controller) writingSegments.delete(file);
    });
    job = { controller, readers, result };
    writingSegments.set(file, job);
  } else {
    segment.cached = true;
    job.readers.set(report, priority?.current());
    priority?.check();
  }

  // An export and a player can need the same bytes. Each can leave independently.
  let abort: (() => void) | undefined;
  try {
    const cancelled = signal && new Promise<never>((_, reject) => {
      abort = () => reject(signal.reason);
      signal.addEventListener("abort", abort, { once: true });
    });
    const written = await (cancelled ? Promise.race([job.result, cancelled]) : job.result);
    if (written.drawtext) keepAsDrawtext(segment);
    return written.warnings;
  } finally {
    if (abort) signal?.removeEventListener("abort", abort);
    job.readers.delete(report);
    if (job.readers.size && signal?.aborted) priority?.check();
    if (!job.readers.size && signal?.aborted) {
      job.controller.abort();
      // The last subscriber owns shutdown. A still-active viewer can leave without waiting.
      await job.result.catch(() => undefined);
    }
  }
}

export interface PlaybackSegmentResult {
  /** What the render skipped, replaced or fell back from. No render warnings when the section was already cached. */
  warnings: string[];
  captionFallback?: true;
}

/** Normally run sound and picture in parallel. On a failure or cancellation, drain both before returning. */
async function renderWithSound(signal: AbortSignal | undefined, picture: (signal: AbortSignal) => Promise<void>,
  mix: (signal: AbortSignal) => Promise<string>, serial = false): Promise<string> {
  let sound!: string;
  await renderBatch(2, serial ? 1 : 2, signal, async (phase, workerSignal) => {
    if (phase === 0) await picture(workerSignal);
    else sound = await mix(workerSignal);
  });
  return sound;
}

/**
 * Reuse the same encoded range as a full preview. Copy the video and package independently decodable audio for streaming.
 * Resolves with the render's warnings. The type leaves room for a stand-in that resolves with nothing.
 */
export async function renderPlaybackSegment(project: Project, timeline: Timeline, range: TimeRange, cacheDir: string, output: string, opts: RenderOptions): Promise<PlaybackSegmentResult | void> {
  const quality = "preview";
  const size = outputSize(project.settings, quality, opts.height, opts.exportHeight);
  // A hardware encoder that fails here retries the section with the next one, and finally with x264.
  if (!opts.videoEncoder) {
    return withRenderEncoder({ ...size, fps: project.settings.fps }, { ...opts, quality },
      attempt => renderPlaybackSegment(project, timeline, range, cacheDir, output, attempt) as Promise<PlaybackSegmentResult>);
  }
  const warnings: string[] = [];
  const videoEncoder = opts.videoEncoder;
  const { fps, sampleRate } = project.settings;
  const section = opts.playbackSection ?? range;
  if (opts.playbackSection && !isPlaybackWindow(section, range, fps)) throw new Error("Invalid playback window");
  // Key windows by the entire section's inputs and their relative frames. The same
  // source at a different edit position can still reuse the picture.
  const skip = sampleCount(section.start, range.start, sampleRate);
  const windowKey = opts.playbackSection
    ? `-window-${Math.round((range.start - section.start) * fps)}-${Math.round((range.end - section.start) * fps)}` : "";
  const encoder = nativePictureKey(videoEncoder.cacheKey, opts) + windowKey;
  await fs.mkdir(cacheDir, { recursive: true });
  const media = new Map(project.media.map(asset => [asset.id, asset]));
  const transitions = planTransitions(pictureTimeline(project, timeline), media, project.settings.fps);
  const [part] = segmentTimelines(transitions.timeline, [section]);
  const captionRenderer = captionRendererKind({ captionRenderer: opts.captionRenderer, chromePath: opts.chromePath });
  const seg = segmentInfo(project, part!, section, cacheDir, { quality, height: size.height, encoder, pictureOnly: true, allowProxy: !!opts.pictureSource, captionRenderer }, opts.mediaRoot, media, transitions, opts.lutRoots, captionFonts(opts));
  seg.range = range;
  seg.cached = await fileHasContent(seg.file);
  if (!seg.cached && captionRenderer === "drawtext" && hasVisibleCaptions(part!, section, fps, sampleRate)) {
    await requireDrawtext("draw the video’s captions", opts.ffmpegPath);
  }
  // A level or soundtrack change can reuse the picture, including one made by a full preview.
  const wasCached = seg.cached;
  const samples = sampleCount(range.start, range.end, project.settings.sampleRate);
  const live = !wasCached && opts.onPlaybackChunk && videoEncoder.name === "h264_videotoolbox"
    ? new PlaybackMux(samples, opts, skip) : undefined;
  const sound = await renderWithSound(opts.signal, async signal => {
    warnings.push(...await fillSegment(project, part!, seg, {
      ...opts, signal, transitions, videoEncoder, quality, pictureOnly: true, editorWaiting: true, playbackMux: live,
      onProgress: opts.onProgress ? fraction => opts.onProgress!(Math.min(0.92, Math.max(0, fraction) * 0.92)) : undefined,
    }));
  }, async signal => {
    const file = await renderSectionSound(project, timeline, section, cacheDir, { ...opts, signal, onMixWarning: warning => warnings.push(warning) });
    live?.mixed(file);
    return file;
  }).catch(error => { live?.cancel(); throw error; });
  const streamed = await live?.finish();
  const result: PlaybackSegmentResult = { warnings: [...new Set(warnings)], ...(seg.key === seg.drawtext?.key && { captionFallback: true }) };
  // `seg.file` is where the section was kept: its drawtext place when FFmpeg's text drew captions Chrome was to draw.
  const remux = playbackRemuxFile(seg.file, samples, sound, skip);
  // The same section of footage at a new place on the timeline (every one after a cut) is the same bytes: they
  // are made once beside the section and handed out from there.
  if (!streamed && await fileHasContent(remux) && await placeFile(remux, output).then(() => true, () => false)) return result;
  opts.onProgress?.(wasCached ? 0.55 : 0.95);
  await withStagedFile(remux, "part.mp4", async staged => {
    if (streamed) await fs.writeFile(staged, streamed, { signal: opts.signal });
    else await remuxForPlayback(seg.file, samples, staged, opts, sound, skip);
    // A copy that can't be kept beside the section (one being cleared, a name in use on Windows) still serves this render.
    const kept = await publishRenderFile(staged, remux, "cache", opts.signal).then(() => true, (error: Error) => {
      opts.signal?.throwIfAborted();
      logRender(`[render] playback copy of ${path.basename(seg.file)} not kept: ${error.message.split("\n")[0]}`);
      return false;
    });
    if (!kept) return placeFile(staged, output);
    // Cleared the moment it was kept: made again for this render alone.
    await placeFile(remux, output).catch(async () => {
      await fs.rm(output, { force: true });
      await remuxForPlayback(seg.file, samples, output, opts, sound, skip);
    });
  });
  return result;
}

/**
 * Where a cached section's playback copy is kept: beside the section, named by the section, the samples it is cut
 * to and the section's sound (`renderSectionSound`, named by what it is mixed from), which is
 * all its bytes depend on. Change the name if `remuxForPlayback`'s arguments change.
 */
export function playbackRemuxFile(sectionFile: string, samples: number, sound: string, skip = 0): string {
  return `${sectionFile}.flac-${samples}${skip ? "-" + skip : ""}.${path.basename(sound, path.extname(sound))}.mp4`;
}

/**
 * Copy the picture and package its lossless mix as FLAC in fragmented MP4. FLAC has no encoder delay,
 * so appending the next fragment neither drops nor repeats audio at the join.
 */
async function remuxForPlayback(sectionFile: string, samples: number, output: string, opts: Pick<RenderOptions, "ffmpegPath" | "signal">,
  sound: string, skip: number): Promise<void> {
  await runFfmpeg(["-y", "-i", sectionFile, "-i", sound, ...playbackTracks(samples, skip), output],
    { ffmpegPath: opts.ffmpegPath, signal: opts.signal });
}

/**
 * Put `source`'s bytes at `output` without copying them where the disk allows: a clone (copy-on-write, on APFS,
 * Btrfs or XFS), else a hard link, else a plain copy. Whatever was at `output` is removed first, never written
 * through, so a render can't change the cached file from there.
 */
export async function placeFile(source: string, output: string): Promise<void> {
  await fs.rm(output, { force: true });
  try {
    await fs.copyFile(source, output, fsConstants.COPYFILE_FICLONE_FORCE);
    return;
  } catch { /* This disk can't clone. */ }
  try {
    await fs.rm(output, { force: true });
    await fs.link(source, output);
  } catch {
    await fs.copyFile(source, output);
  }
}

/**
 * Remux a delivery that is one whole, untouched original: its picture copied losslessly, with the mixed program
 * sound. False when the timeline is anything else or the copy doesn't check out; the edit is rendered then.
 */
async function copyWholeOriginal(project: Project, timeline: Timeline, picture: Timeline, duration: number,
  size: { width: number; height: number }, cacheDir: string, output: string, opts: CachedRenderOptions,
  probes: NonNullable<RenderOptions["probes"]>, warn: (message: string) => void): Promise<boolean> {
  const original = await wholeOriginalPicture(project, picture, duration, size, opts);
  if (!original) return false;
  const audio = await renderProgramAudio(project, timeline, cacheDir, { ...opts, probes, onMixWarning: warn });
  await fs.mkdir(path.dirname(path.resolve(output)), { recursive: true });
  return withStagedFile(output, "assembly.mp4", async staged => {
    const ok = await copyOriginalPicture(original, audio, staged, project.settings, opts).catch((error: unknown) => {
      opts.signal?.throwIfAborted();
      if (!(error instanceof FfmpegError)) throw error;
      warn(`Could not copy the original picture (${failureReason(error)}); rendered the edit instead.`);
      return false;
    });
    if (!ok) return false;
    opts.signal?.throwIfAborted();
    await publishRenderFile(staged, output, "output", opts.signal);
    return true;
  });
}

/**
 * Keep delivery sections on the same source frames after an earlier cut moves them. Explicit section
 * lengths retain their requested grid. The extra grid is optional for unusually dense timelines.
 */
export function exportPictureRanges(project: Project, picture: Timeline, duration: number, seconds?: number): TimeRange[] {
  if (seconds === undefined) {
    const spacing = 10;
    try {
      return planSegments(project, picture, spacing, duration, sourceClockAnchors(picture, spacing));
    } catch (error) {
      if (!(error instanceof TimelinePlanningError)) throw error;
    }
  }
  return planSegments(project, picture, seconds, duration);
}

/** Render only the segments missing from `cacheDir`, then concatenate everything into `output`. */
export async function renderFullCached(
  project: Project,
  timeline: Timeline,
  cacheDir: string,
  output: string,
  opts: CachedRenderOptions,
): Promise<CachedRenderResult> {
  const quality = opts.quality ?? "preview";
  const exporting = quality === "delivery" || opts.exportHeight !== undefined;
  let last = opts;
  const start = async (options: CachedRenderOptions, recovering = false): Promise<CachedRenderResult> => {
    const render = (selected: CachedRenderOptions & { videoEncoder: VideoEncoder }) => {
      last = selected;
      return renderSections(project, timeline, cacheDir, output, selected, recovering);
    };
    if (options.videoEncoder) return render({ ...options, videoEncoder: options.videoEncoder });
    const hdr = await hdrEncoder(project, timeline, options, options.exportRange);
    if (hdr) {
      try {
        return await render({ ...options, videoEncoder: hdr, pictureSource: undefined });
      } catch (error) {
        if (!hdr.name.startsWith("hevc_") || options.signal?.aborted || !(error instanceof FfmpegError)) throw error;
        const retry = await start({ ...options, hwaccel: "none" });
        retry.warnings.unshift("Hardware HDR preview failed. Retried in software.");
        return retry;
      }
    }
    const size = outputSize(project.settings, quality, options.height, options.exportHeight);
    return withRenderEncoder({ ...size, fps: project.settings.fps }, options, render);
  };
  try {
    return await start(opts);
  } catch (error) {
    // Let the normal encoder fallbacks finish first. A Windows access violation can also end a
    // short audio, probe or assembly pass. These jobs only publish complete files, and both
    // workers have drained here. Keep the last encoder and its completed sections on the retry.
    if (!exporting || opts.signal?.aborted || opts.stopBeforeBatch?.aborted || !(error instanceof FfmpegError) ||
        !error.started || error.code === null || (error.code >>> 0) !== 0xc0000005) throw error;
    const tool = /ffprobe/i.test(path.basename(error.bin)) ? "ffprobe" : "ffmpeg";
    const stage = tool === "ffprobe" ? "probe" : error.args.includes("-copyts") ? "assembly"
      : error.args.includes("-c:v") ? "picture" : error.args.includes("-c:a") ? "audio" : "other";
    logRender(() => `[render] export-retry tool=${tool} stage=${stage} exitCode=${error.code} ${runFields(tool, error.args)}`);
    try {
      const retry = await start({ ...last, concurrency: 1, softwareDecode: true, indexedInputs: false }, true);
      logRender("[render] export-retry outcome=done");
      retry.warnings.unshift("A media tool stopped during export. Scarlet retried one step at a time.");
      return retry;
    } catch (failure) {
      logRender(`[render] export-retry outcome=${opts.signal?.aborted ? "cancelled" : "failed"}`);
      throw failure;
    }
  }
}

async function renderSections(project: Project, timeline: Timeline, cacheDir: string, output: string,
  opts: CachedRenderOptions & { videoEncoder: VideoEncoder }, recovering: boolean): Promise<CachedRenderResult> {
  const quality = opts.quality ?? "preview";
  const size = outputSize(project.settings, quality, opts.height, opts.exportHeight);
  const exporting = quality === "delivery" || opts.exportHeight !== undefined;
  const started = Date.now();
  const visible = opts.omitCaptions ? { ...timeline, tracks: timeline.tracks.filter(t => t.kind !== "caption") } : timeline;
  const picture = pictureTimeline(project, visible);
  const ranges = exportSegments(!exporting && !opts.omitCaptions && opts.segmentSeconds === undefined
    ? planPlaybackSegments(project, timeline)
    : exportPictureRanges(project, picture, timelineDuration(timeline), opts.segmentSeconds), opts.exportRange);
  if (!ranges.length) throw new Error("timeline is empty");
  const warnings: string[] = [];
  const warn = (message: string) => { if (!warnings.includes(message)) warnings.push(message); };
  const encoder = opts.videoEncoder.name;
  await fs.mkdir(cacheDir, { recursive: true });

  const captionRenderer = captionRendererKind({ captionRenderer: opts.captionRenderer, chromePath: opts.chromePath });
  const format = { quality, height: size.height, encoder: nativePictureKey(opts.videoEncoder.cacheKey, opts), pictureOnly: true, allowProxy: !exporting && !!opts.pictureSource, captionRenderer };
  const media = new Map(project.media.map(asset => [asset.id, asset]));
  const transitions = planTransitions(picture, media, project.settings.fps);
  const parts = segmentTimelines(transitions.timeline, ranges);
  const fonts = captionFonts(opts);
  const segments = ranges.map((range, i) => segmentInfo(project, parts[i]!, range, cacheDir, format, opts.mediaRoot, media, transitions, opts.lutRoots, fonts));
  for (let i = 0; i < segments.length; i += 32) {
    await Promise.all(segments.slice(i, i + 32).map(async seg => { seg.cached = await fileHasContent(seg.file); }));
  }

  const total = ranges.reduce((s, r) => s + (r.end - r.start), 0);
  let published = mergeRanges(segments.filter(s => s.cached).map(s => s.range));
  opts.onCachedRanges?.(published);
  const progress: number[] = segments.map((s) => (s.cached ? 1 : 0));
  let completed = segments.reduce((sum, s, i) => sum + progress[i]! * (s.range.end - s.range.start), 0);
  const report = (i: number, fraction: number) => {
    if (!opts.onProgress || fraction === progress[i]) return;
    const { start, end } = ranges[i]!;
    completed += (fraction - progress[i]!) * (end - start);
    progress[i] = fraction;
    opts.onProgress(Math.min(0.97, completed / total * 0.97));
  };
  opts.onRemainingSeconds?.(undefined);
  if (completed > 0) opts.onReused?.({ seconds: completed, progress: completed / total * 0.97 });
  opts.onProgress?.(completed / total * 0.97);

  const todo = segments.map((s, i) => [s, i] as const).filter(([s]) => !s.cached);
  // Picture and sound start together. Check uncached captions before either can write a file.
  if (captionRenderer === "drawtext" && todo.some(([seg, i]) =>
    hasVisibleCaptions(parts[i]!, seg.range, project.settings.fps, project.settings.sampleRate))) {
    await requireDrawtext("draw the video’s captions", opts.ffmpegPath);
  }
  // Software x264 is already multi-threaded and buffers much more memory per process than hardware encoders.
  const requestedConcurrency = pictureConcurrency(Math.max(1, opts.concurrency ?? 1), !!opts.automaticConcurrency, size, opts);
  const concurrency = encoder === "libx264" ? Math.min(requestedConcurrency, 2) : requestedConcurrency;
  const probes = opts.probes ?? new Map();
  // Never replace reusable encoded sections. A whole, untouched picture with a cold cache can instead be remuxed losslessly.
  if (!opts.videoEncoder.hdr && quality === "delivery" && todo.length === segments.length && !opts.exportRange && !opts.extraArgs?.length && !opts.splits?.length &&
      await copyWholeOriginal(project, timeline, picture, total, size, cacheDir, output, opts, probes, warn)) {
    opts.onProgress?.(1);
    return { output, duration: total, segments: [], rendered: 0, reused: 0, encoder: "copy", warnings };
  }
  const eta = opts.onRemainingSeconds && todo.length > 0
    ? new RenderEtaEstimator(
        todo.map(([seg, i]) => ({
          index: i,
          duration: seg.range.end - seg.range.start,
          complexity: segmentComplexity(parts[i]!, seg.range, media, transitions, {
            fps: project.settings.fps,
            sampleRate: project.settings.sampleRate,
            encoder,
            best: opts.best,
            captionRenderer,
          }),
        })),
        concurrency,
      )
    : undefined;
  // Previews are short sections of long-GOP sources. Decoding each from its keyframe
  // in its own process costs more than the encode, so adjacent sections share one.
  // When multiple workers run in parallel, keep each multi-part pass to 4 outputs so
  // concurrent hardware encoder sessions and per-process frame buffers stay bounded.
  // After an interruption, publish two sections per worker before returning to larger, more
  // efficient batches. A second interruption then loses less work without slowing the whole job.
  const maxRunParts = exporting ? 1 : concurrency > 1 ? Math.min(4, RUN_PARTS) : RUN_PARTS;
  const batchDelivery = nativeUhdDelivery(size, opts) && !opts.extraArgs?.length && !opts.splits?.length;
  const runs = batchDelivery ? deliveryRuns(todo, project.settings.fps, concurrency)
    : planRuns(todo, parts, maxRunParts, opts.shortPreviewRuns ? concurrency : 0);
  const complete = (seg: SegmentInfo, i: number, messages: string[]) => {
    if (opts.onCachedRanges) {
      published = mergeRanges([...published, seg.range]);
      opts.onCachedRanges(published);
    }
    report(i, 1);
    messages.forEach(warn);
  };
  const encodePictures = async (signal: AbortSignal) => {
    const stop = opts.stopBeforeBatch;
    await renderBatch(runs.length, concurrency, signal, async (index, workerSignal) => {
      const run = runs[index]!;
      const partOpts = { ...opts, transitions, signal: workerSignal, probes, quality, pictureOnly: true };
      if (run.length > 1) {
        const onProgress = batchDelivery ? (fraction: number) => {
          const start = run[0]![0].range.start;
          const position = start + fraction * (run.at(-1)![0].range.end - start);
          for (const [{ range }, i] of run) {
            if (position <= range.start) break;
            const done = Math.min(1, (position - range.start) / (range.end - range.start));
            if (done <= progress[i]!) continue;
            if (eta) opts.onRemainingSeconds?.(eta.update(i, done));
            report(i, done);
          }
        } : undefined;
        const release = await opts.beforePictureBatch?.(workerSignal);
        let messages: string[] | undefined;
        try {
          workerSignal.throwIfAborted();
          stop?.throwIfAborted();
          for (const [, i] of run) eta?.markStarted(i);
          messages = await writeRun(project, transitions.timeline, run.map(([seg]) => seg), { ...partOpts, onProgress }).catch((error: unknown) => {
            // A driver can refuse several encoder sessions in one process. Encode the parts one at a time.
            if (workerSignal.aborted || !(error instanceof FfmpegError)) throw error;
            warn(`${run.length} sections could not be encoded in one pass (${failureReason(error)}); encoded them one at a time.`);
            return undefined;
          });
        } finally {
          release?.();
        }
        if (messages) {
          if (eta) opts.onRemainingSeconds?.(eta.completeBatch(run.map(([, i]) => i)));
          for (const [seg, i] of run) {
            complete(seg, i, messages);
          }
          return;
        }
      }
      for (const [seg, i] of run) {
        const release = await opts.beforePictureBatch?.(workerSignal);
        let messages: string[];
        try {
          workerSignal.throwIfAborted();
          stop?.throwIfAborted();
          eta?.markStarted(i);
          messages = await fillSegment(project, parts[i]!, seg, {
            ...partOpts,
            onProgress: fraction => {
              if (eta) opts.onRemainingSeconds?.(eta.update(i, fraction));
              report(i, Math.max(progress[i]!, fraction));
            },
          });
        } finally {
          release?.();
        }
        if (eta) opts.onRemainingSeconds?.(seg.cached ? eta.markCachedMidRun(i) : eta.complete(i, true));
        complete(seg, i, messages);
      }
    }, stop);
    opts.onRemainingSeconds?.(undefined);
  };
  // One continuous AAC encode keeps priming and frame padding out of interior joins.
  // When winding down (`stopBeforeBatch`), abort the whole-program audio mix immediately:
  // only in-flight video sections are kept in the cache, and the final MP4 will not be assembled.
  let soundReady = 0;
  const sound = await renderWithSound(opts.signal, encodePictures, async signal => {
    const mixSignal = opts.stopBeforeBatch ? AbortSignal.any([signal, opts.stopBeforeBatch]) : signal;
    try {
      const file = await renderProgramAudio(project, timeline, cacheDir, {
        ...opts,
        onMixWarning: warn,
        exportRange: opts.exportRange ? { start: ranges[0]!.start, end: ranges.at(-1)!.end } : undefined,
        probes,
        quality,
        concurrency: 1,
        signal: mixSignal,
      });
      soundReady = Date.now() - started;
      return file;
    } catch (error) {
      if (opts.stopBeforeBatch?.aborted && !signal.aborted) return "";
      throw error;
    }
  }, recovering);
  opts.stopBeforeBatch?.throwIfAborted();

  opts.onAssembling?.();
  const assembling = Date.now();
  await withStagedFile(output, "assembly.mp4", async assembled => {
    const pictureDurations = ranges.map(r => r.end - r.start);
    await assembleSegments(segments.map(s => s.file), assembled, {
      ffmpegPath: opts.ffmpegPath, signal: opts.signal, tempDir: opts.tempDir,
      // Use the standard two-pass index layout on recovery instead of reserving space up front.
      deliveryFps: recovering ? undefined : project.settings.fps,
      completedAudio: { file: sound, pictureDurations, sampleRate: project.settings.sampleRate },
    });
    await publishRenderFile(assembled, output, "output", opts.signal);
  });
  opts.onProgress?.(1);

  const reused = segments.filter(segment => segment.cached).length;
  logRender(() => `[render] ${quality} ${exporting ? "export" : "render"} of ${segments.length} section${segments.length === 1 ? "" : "s"}` +
    ` assembled in ${logElapsed(Date.now() - started)}: ${segments.length - reused} encoded with ${encoder}${runs.length < todo.length ? ` in ${runs.length} runs` : ""},` +
    ` ${reused} reused from the cache, sound ready after ${logElapsed(soundReady)}, final copy in ${logElapsed(Date.now() - assembling)}`);
  return {
    output,
    duration: total,
    segments,
    rendered: segments.length - reused,
    reused,
    encoder,
    warnings,
    ...(segments.some(s => s.key === s.drawtext?.key) && { captionFallback: true as const }),
  };
}
