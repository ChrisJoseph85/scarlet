/**
 * Cut list → ffmpeg filter graph.
 *
 * One range of the timeline becomes: a `color` canvas at the project size and
 * frame rate, every visible video/colour clip overlaid bottom track first,
 * captions drawn on top with drawtext, and every audible clip trimmed,
 * positioned with adelay and summed with amix. Each media clip is its own
 * `-ss/-t` input so long sources are only decoded where they are used.
 *
 * Time 0 of the output is `range.start`. Clip-local effects (fades, keyframes)
 * are evaluated in clip time by shifting PTS so that a clip's first visible
 * frame carries the timestamp it would have had if the clip were not trimmed.
 *
 * The graph is written to a temp file and passed with `-/filter_complex`
 * (ffmpeg >= 7; `-filter_complex_script` before that) to stay clear of the
 * Windows command-line length limit.
 */
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  mediaSourceWindow,
  pictureOrder,
  parseColor,
  speedAt,
  speedRampSlices,
  type BlendMode,
  type Clip,
  type ColorClip,
  type Effect,
  type MediaAsset,
  type MediaClip,
  type Project,
  type SourceWindow,
  type SpeedRampSlice,
  type Timeline,
  type TimeRange,
  type TransitionPlan,
} from "@scarlet/timeline";
import { moviePcm, planAudioSeek } from "./audioSeek.js";
import { audioMixStreamsFilter, resolveAudioTrack, type ResolvedAudioTrack } from "./audioTrack.js";
import { AbortError, INDEXED_MP4_INPUT, LOCAL_MEDIA_INPUT, SOURCE_AUDIO_CLOCK, even, failureReason, ffmpegMajor, fnum, logReason, logRender, requireDrawtext, threadedAvcPreview } from "./exec.js";
import { seekInput } from "./matroskaSeek.js";
import { packedGraphicPath, restoreGraphicFile } from "./graphicRestore.js";
import { checkedGraphicFile } from "./graphicKey.js";
import { audioEffectDelay, effectFilters, effectKind, hasAlphaVaryingEffect, hasSdrGrade, logConversionFilters, staticOnStill } from "./effects.js";
import { convertTransfer, transferTag } from "./hdrConversion.js";
import { canZscale, toneMapChain, type HdrTransfer, type SdrLook } from "./hdr.js";
import { clipSoundContext, masterSoundEffects, samplePlacement, sectionMixSpan, sourceSampleOverride, usesRampAudio } from "./masterSound.js";
import { clipLogConversion } from "./logConversion.js";
import type { FontOptions } from "./fonts.js";
import { hasVisibleCaptions } from "./captionCues.js";
import { renderChromeCaptions, resolveCaptionRenderer, type CaptionRendererMode } from "./chromeCaptions.js";
import { buildCaptionDrawtexts, wrapText } from "./graphCaptions.js";
import { adjacentPictureReads, checkCoverEdges, collectCanvasCovers, directExportPicture, onCanvasClock, opaqueCanvasSource, opaqueOriginal, overlayWindow, sectionPictureClock } from "./graphOptimize.js";
import {
  FRAME_CLOCKED,
  FRAME_SLACK,
  applyCanvasMask,
  atempoFactors,
  canPerspective,
  clipPlacement,
  ffColor,
  fillsFrames,
  holdsFrame,
  holdsSample,
  isAnimatedTransform,
  keyframeExpr,
  needsPerspectiveStage,
  needsTrimTail,
  opaqueCanvasWindow,
  overlayPosition,
  previewCopyHeight,
  proxyHeightForClip,
  resolveTransform,
  roundedCanvasAspect,
  signed,
  smoothTransformStages,
  speedRampPtsExpr,
  transformChain,
  usesCanvasStage,
  videoClockStart,
  wholeFrameShift,
  type AnimatedTransform,
  type Placement,
} from "./graphTransform.js";
import { CUDA_FRAMES_INPUT } from "./mediaInput.js";
import { isPlatformDecoder, platformDecodeArgs, type PlatformDecoder } from "./platformDecode.js";
import { cudaDecodes, hasIndexedAvc, hasIndexedClock, isQuickTimeAvc, verifiedQuickTimeIndex, isStillAsset, probeMedia, sampleAspectRatio, storedAsShown, type ProbeResult } from "./probe.js";
import { applyJoinOverlays, applyLayerMotions, motionOffsets, motionsIn, planTransitions, type TransitionMotion } from "./transitions.js";

/**
 * The preview copy a layer reads: one as tall as it needs, else, for a moving preview, a whole copy up to a third
 * smaller (`previewCopyHeight`) rather than the original. A still is read at the size it's shown.
 */
async function previewCopy(source: NonNullable<GraphOptions["pictureSource"]>, asset: MediaAsset, from: number, to: number, needed: number, still: boolean) {
  const copy = await source(asset, from, to, needed);
  const smaller = previewCopyHeight(needed);
  return copy ?? (still || smaller >= needed ? undefined : await source(asset, from, to, smaller, true));
}

export {
  atempoFactors,
  clipPlacement,
  directExportPicture,
  ffColor,
  fillsFrames,
  holdsFrame,
  holdsSample,
  keyframeExpr,
  proxyHeightForClip,
  videoClockStart,
  wrapText,
};

export interface GraphOptions extends FontOptions {
  /** Fixed for every segment of a 10-bit Original quality export. */
  outputHdr?: HdrTransfer;
  /** Only a caller that checks coversComplete after decoding may omit layers behind untimed recordings. */
  verifyCoverEdges?: boolean;
  /** The caller can retry with ordinary overlays if a source changes shape during decoding. */
  copyOpaque?: boolean;
  decoder?: "videotoolbox" | "videotoolbox-hevc" | "cuda" | PlatformDecoder;
  /** Look for an original picture the delivery encoder can read directly. */
  directPicture?: boolean;
  /** When the timeline was sliced after planning, use the original transitions and picture-only layers. */
  transitions?: Pick<TransitionPlan, "motions" | "layers">;
  /** Map of imported custom transition pack id -> absolute video path on disk. */
  transitionPacks?: Readonly<Record<string, string>>;
  /** Reuse probed movie headers for seeks when the caller supports discovery fallback. */
  indexedInputs?: boolean;
  /**
   * A short read the editor waits on: an HEVC original with wavefront rows or tiles (`ProbeResult.rowParallel`) that
   * decodes on the CPU uses slice threads, which decode each picture's rows at once, instead of frame threads.
   */
  rowThreads?: boolean;
  signal?: AbortSignal;
  /** `stretched`: no copy as tall as the layer needs was found, and a moving preview asks again for a smaller whole one. */
  pictureSource?: (asset: MediaAsset, from: number, to: number, minimumHeight: number, stretched?: boolean) => Promise<{ file: string; start: number } | undefined>;
  /** Program mixes supply their own pre-roll. "range" auditions the exact mix of a standalone video preview. */
  audioOnly?: boolean | "range";
  /** Exact sample count for a lossless delivery mix segment. */
  audioSamples?: number;
  /** Filters on the finished sound, after the master effects and the exact length: a pre-roll dropped, a measurement. */
  audioFilter?: string;
  pictureOnly?: boolean;
  /** Internal analysis filters applied to the completed picture, before the output map. */
  pictureFilter?: string;
  /** Absolute directory that relative `MediaAsset.path`s resolve against. */
  mediaRoot: string;
  /** Optional extra trusted directories (such as library-wide style guides) for `.cube`/`.3dl` LUTs. */
  lutRoots?: readonly string[];
  /** Output canvas; defaults to the project settings. Previews pass a smaller size. */
  width?: number;
  height?: number;
  fps?: number;
  /** Sample a single picture at range.start, without decoding audio. */
  singleFrame?: boolean;
  /** Where the filter script and caption text files are written (default os.tmpdir()). */
  tempDir?: string;
  /** Probe cache keyed by media id, consulted when an asset lacks `hasAudio`. */
  probes?: Map<string, ProbeResult>;
  ffprobePath?: string;
  ffmpegPath?: string;
  /** Explicit Chrome/chrome-headless-shell path for Chrome caption rendering. */
  chromePath?: string;
  /** Caption renderer mode: "auto" (default: Chrome with drawtext fallback), "chrome", or "drawtext". */
  captionRenderer?: CaptionRendererMode;
}

export interface FilterGraph {
  copiedOpaque?: boolean;
  /** If any cover ended early, render again without verifyCoverEdges before publishing this output. */
  coversComplete?: () => Promise<boolean>;
  /** A candidate for direct encoding. The encoder must verify its decoded frame clock before publishing. */
  directPicture?: { file: string; start: number; frames: number };
  /** ffmpeg argv after the binary: inputs, the filter script option and output maps. */
  args: string[];
  /** Input files in `-i` order (one per media clip). */
  inputs: string[];
  warnings: string[];
  /** The filter graph text (also written to `scriptPath`). */
  graph: string;
  scriptPath: string;
  videoLabel: string;
  audioLabel: string;
  /** False when the audio output is generated silence. */
  hasAudio: boolean;
  width: number;
  height: number;
  fps: number;
  duration: number;
  range: TimeRange;
  /** Chrome was to draw the captions and couldn't, so FFmpeg's text drew them. */
  captionFallback?: true;
  /** Remove the temp directory holding the script and caption files. */
  cleanup: () => Promise<void>;
}

/** How a media clip's picture enters the graph. */
interface MediaPicture {
  copyOpaque: ReturnType<typeof opaqueCanvasWindow>;
  still: boolean;
  /** Shrink the CUDA frames on the GPU before they come back to memory. */
  cudaScale: boolean;
  /** Where the clip's first frame is in an input it shares with the clips beside it. */
  sharedStart?: number;
  clock?: ReturnType<typeof sectionPictureClock>;
  /** A still read once and repeated in the graph. */
  held: boolean;
  /** A moving graphic whose visible window stays inside one recorded static hold, decoded once and repeated. */
  heldStatic?: boolean;
  /** One picture on every project frame (`fillsFrames`). */
  filled: boolean;
  /** Clamp unclocked mid-clip seeks by `trim=end` rather than `trim=duration` so a late seek never reads past `sourceOut`. */
  trimByEnd?: boolean;
  /** Read from a file whose clock ticks once a frame (`FRAME_CLOCKED`). */
  countsFrames: boolean;
  toneMap: string[];
  sourceHdr?: HdrTransfer;
  /** Fully opaque until its corners are rounded (a picture without alpha and no effect that could give it some), over several frames. */
  opaque: boolean;
  /** Resolved transform (computed once so input setup and filter graph agree on smooth animation). */
  tf: AnimatedTransform;
  /** Render animated scale/x/y via subpixel `perspective` instead of integer `scale:eval=frame` + `overlay`. */
  smooth: boolean;
  /** Source metadata used for smooth working-size and canvas-coverage checks. */
  source?: { width?: number; height?: number; hasAlpha?: boolean; sar?: number };
  /** Merged clip + track effects. */
  effects: Effect[];
  /** Exact source window `[start, end]` read for this visible placement. */
  sourceWindow?: SourceWindow;
  /** Precomputed speed-ramp slices when `clip.speedKeyframes` is active. */
  rampSlices?: SpeedRampSlice[];
}

export async function buildFilterGraph(
  project: Project,
  timeline: Timeline,
  range: TimeRange,
  opts: GraphOptions,
): Promise<FilterGraph> {
  const tmp = await fs.mkdtemp(path.join(opts.tempDir ?? os.tmpdir(), "scarlet-graph-"));
  const cleanup = () => fs.rm(tmp, { recursive: true, force: true });
  try {
    return await writeFilterGraph(project, timeline, range, opts, tmp, cleanup);
  } catch (e) {
    await cleanup();
    throw e;
  }
}

async function writeFilterGraph(
  project: Project, timeline: Timeline, range: TimeRange, opts: GraphOptions,
  tmp: string, cleanup: () => Promise<void>,
): Promise<FilterGraph> {
  const settings = project.settings;
  const hdrOutput = opts.outputHdr;
  const overlayFormat = hdrOutput ? ":format=yuv420p10" : "";
  const hdrTags = hdrOutput ? "setparams=range=tv:colorspace=bt2020nc:color_primaries=bt2020:color_trc=" + transferTag(hdrOutput) : "";
  const W = even(opts.width ?? settings.width);
  const H = even(opts.height ?? settings.height);
  const frameAspect = roundedCanvasAspect(W, H, settings);
  const fps = opts.fps ?? settings.fps;
  const SR = settings.sampleRate;
  const layout = settings.audioChannels === 1 ? "mono" : "stereo";
  const R0 = range.start;
  const R1 = range.end;
  const D = R1 - R0;
  if (!(D > 0)) throw new Error(`empty render range ${R0}..${R1}`);

  const warnings: string[] = [];
  const warn = (m: string) => {
    if (!warnings.includes(m)) warnings.push(m);
  };
  let labelN = 0;
  const label = (p: string) => `[${p}${labelN++}]`;
  const media = new Map(project.media.map((m) => [m.id, m]));
  const probes = opts.probes ?? new Map<string, ProbeResult>();
  const effectCtx = { mediaRoot: opts.mediaRoot, lutRoots: opts.lutRoots, nextLabel: (p: string) => `${p}${labelN++}`, sampleRate: SR, warn };
  // Transitions add picture-only layers around their joins and move the clips either side.
  const transitions = opts.transitions
    ? { timeline, motions: opts.transitions.motions, layers: opts.transitions.layers }
    : planTransitions(timeline, media, fps);
  timeline = transitions.timeline;
  const motionsOf = (id: string): TransitionMotion[] => motionsIn(transitions.motions.get(id), R0, R1);

  // Lazy fallback resolver for imported global transition packs when callers didn't pass `transitionPacks` explicitly.
  let libraryPacks: Map<string, string> | undefined;
  const packFileFor = async (packId: string | undefined): Promise<string | undefined> => {
    if (!packId) return undefined;
    if (opts.transitionPacks && packId in opts.transitionPacks) return opts.transitionPacks[packId];
    if (!libraryPacks) {
      libraryPacks = new Map();
      const txDir = path.resolve(opts.mediaRoot, "../../../transitions");
      const raw = await fs.readFile(path.join(txDir, "index.json"), "utf8").catch(() => "");
      if (raw) {
        try {
          const parsed = JSON.parse(raw) as Array<{ id?: string; path?: string }>;
          if (Array.isArray(parsed)) {
            for (const item of parsed) {
              if (typeof item?.id === "string" && typeof item?.path === "string") {
                libraryPacks.set(item.id, path.join(txDir, item.path));
              }
            }
          }
        } catch { /* ignore invalid manifest */ }
      }
    }
    return libraryPacks.get(packId);
  };
  const packDurations = new Map<string, number>();
  const packDurationFor = async (file: string): Promise<number | undefined> => {
    if (packDurations.has(file)) return packDurations.get(file);
    try {
      const probed = await probeMedia(file, { ffprobePath: opts.ffprobePath, signal: opts.signal });
      if (probed.duration && probed.duration > 0) {
        packDurations.set(file, probed.duration);
        return probed.duration;
      }
    } catch { /* fallback to join duration */ }
    return undefined;
  };
  const packStreamCache = new Map<string, string>();
  const preparePackStream = async (m: TransitionMotion, mode: "alpha" | "screen" | "luma"): Promise<string | undefined> => {
    const file = await packFileFor(m.packId);
    if (!file) return undefined;
    const cacheKey = `${mode}:${m.packId}:${fnum(m.start)}:${fnum(m.end)}`;
    // A matte is read by each layer it reveals, the picture's lead-in before the join and the clip itself after it,
    // and a stream can be read once: the second layer to name it was given the first input's picture as its matte.
    // So each layer has a matte of its own, off the one input.
    const shared = mode !== "luma";
    if (shared && packStreamCache.has(cacheKey)) return packStreamCache.get(cacheKey);
    const joinDur = Math.max(1 / fps, m.end - m.start);
    const packDur = (await packDurationFor(file)) ?? joinDur;
    const visStart = Math.max(0, m.start);
    const visEnd = Math.min(D, m.end);
    if (visEnd <= visStart) return undefined;
    const speedRatio = packDur / joinDur;
    const seekPack = Math.max(0, (visStart - m.start) * speedRatio);
    const readPack = Math.max(1 / fps, Math.min(packDur - seekPack, (visEnd - visStart) * speedRatio + 1 / fps));
    const idx = addInput([...(seekPack > 0 ? ["-ss", fnum(seekPack)] : []), "-t", fnum(readPack)], file);
    const fmt = mode === "alpha" ? "yuva444p" : mode === "luma" ? "gray" : "gbrp";
    const out = label("pk");
    const padFilters: string[] = [];
    if (mode === "screen") {
      // `blend` pairs inputs from t=0; pad with black before visStart and after visEnd so screen blend stays aligned on any segment.
      const lead = visStart > 0 ? `start_duration=${fnum(visStart)}:start_mode=add:` : "";
      const tail = D - visEnd > 0 ? `stop_duration=${fnum(D - visEnd)}:stop_mode=add:` : "";
      if (lead || tail) padFilters.push(`tpad=${lead}${tail}color=black`);
      lines.push(
        `[${idx}:v]scale=${W}:${H}:force_original_aspect_ratio=increase:flags=bicubic,crop=${W}:${H},setpts=(PTS-STARTPTS)*${fnum(1 / speedRatio)},fps=${fnum(fps)}${padFilters.length ? `,${padFilters.join(",")}` : ""},format=${fmt}${out}`,
      );
    } else {
      const shiftExpr = visStart > 0 ? `+${fnum(visStart)}/TB` : "";
      lines.push(
        `[${idx}:v]scale=${W}:${H}:force_original_aspect_ratio=increase:flags=bicubic,crop=${W}:${H},setpts=(PTS-STARTPTS)*${fnum(1 / speedRatio)}${shiftExpr},fps=${fnum(fps)},format=${fmt}${out}`,
      );
    }
    if (shared) packStreamCache.set(cacheKey, out);
    return out;
  };

  const inputs: string[] = [];
  const inputArgs: string[][] = [];
  const opened = new Map<string, number>();
  const addInput = (pre: string[], file: string, source: string[] = [...LOCAL_MEDIA_INPUT, "-i", file]): number => {
    const key = JSON.stringify([file, pre]);
    const previous = opened.get(key);
    if (previous !== undefined) return previous;
    opened.set(key, inputs.length);
    inputArgs.push([...pre, ...source]);
    inputs.push(file);
    return inputs.length - 1;
  };

  const lines: string[] = [];

  const mediaPath = (asset: MediaAsset) =>
    path.isAbsolute(asset.path) ? asset.path : path.join(opts.mediaRoot, asset.path);

  // A successful probe already opened the original. With saved metadata, even a complete
  // export can bypass that probe, so check those graphics once when they are actually read.
  const checkedGraphics = new Set<string>();
  const probeAsset = async (asset: MediaAsset) => {
    const cached = probes.get(asset.id);
    if (cached) return cached;
    const result = await probeMedia(mediaPath(asset), { ffprobePath: opts.ffprobePath, signal: opts.signal, imported: asset });
    if (asset.kind === "graphic") checkedGraphics.add(asset.id);
    probes.set(asset.id, result);
    return result;
  };

  const hasAudio = async (asset: MediaAsset, file: string): Promise<boolean> => {
    if (asset.kind === "audio") return true;
    if (asset.kind === "image") return false;
    if (asset.hasAudio !== undefined) return asset.hasAudio;
    if (isStillAsset(asset, file)) return false;
    try { return (await probeAsset(asset)).hasAudio; }
    catch (e) {
      opts.signal?.throwIfAborted();
      warn(`could not probe ${asset.path}: ${(e as Error).message.split("\n")[0]}`);
      return false;
    }
  };

  // Canvas.
  if (!opts.audioOnly) {
    const background = ffColor(timeline.background);
    const canvas = !hdrOutput ? "" : /^(black|0x000000|#000000)$/i.test(background)
      ? ",format=yuv420p10le," + hdrTags : "," + convertTransfer("sdr", hdrOutput).join(",");
    lines.push(`color=c=${background}:s=${W}x${H}:r=${fnum(fps)}:d=${fnum(D)}${canvas}[base]`);
  }
  let stack = "[base]";
  // Only the initial stack of plain pictures has a known, opaque canvas beneath it.
  const copyCanvas = !!opts.copyOpaque && !!opts.pictureOnly && !opts.singleFrame && !hdrOutput && !frameAspect &&
    parseColor(timeline.background)?.alpha === 1;
  let opaqueStack = stack;
  const audioLabels: string[] = [];
  const includeAudio = !opts.singleFrame && !opts.pictureOnly;
  // Standalone range renders need the same surrounding mix as playback. Program mixes
  // already supply their expanded range and trim it themselves. Never widen the picture.
  const firstSample = Math.round(R0 * SR), lastSample = Math.round(R1 * SR);
  const span = includeAudio && opts.audioOnly !== true
    ? sectionMixSpan(firstSample, lastSample, masterSoundEffects(timeline), SR) : undefined;
  const mixRange = span && (span.from < firstSample || span.to > lastSample)
    ? { start: span.from / SR, end: span.to / SR } : range;
  let directPicture: FilterGraph["directPicture"];

  const BLEND_MODE_FFMPEG: Record<Exclude<BlendMode, "normal">, string> = {
    screen: "screen",
    multiply: "multiply",
    overlay: "overlay",
    add: "addition",
  };

  /** Lay `layer` over the stack where its transform, at `localT`, and its transition `moves` put it. */
  const overlay = (layer: string, pos: { x: string; y: string }, moves: TransitionMotion[], p: Placement, blendMode?: BlendMode) => {
    directPicture = undefined;
    const moved = motionOffsets(moves, W, H);
    const x = moved.x ? (pos.x === "0" ? moved.x : `${pos.x}+${moved.x}`) : pos.x;
    const y = moved.y ? (pos.y === "0" ? moved.y : `${pos.y}+${moved.y}`) : pos.y;
    const { enable } = overlayWindow(p);
    const out = label("s");
    if (blendMode && blendMode !== "normal") {
      const ffMode = BLEND_MODE_FFMPEG[blendMode];
      const tb = label("bt");
      const topRgb = label("blr");
      const topA = label("bla");
      const topC = label("blc");
      const alphaM = label("blm");
      const botOrig = label("bo");
      const botC0 = label("bc0");
      const botC = label("bc");
      const blended = label("bm");
      const blendedA = label("bma");
      lines.push(`color=c=black@0:s=${W}x${H}:r=${fnum(fps)}:d=${fnum(D)},format=rgba${tb}`);
      lines.push(`${tb}${layer}overlay=x='${x}':y='${y}':eof_action=pass:enable='${enable}':format=auto,split=2${topRgb}${topA}`);
      lines.push(`${topRgb}format=gbrp${topC}`);
      lines.push(`${topA}alphaextract${alphaM}`);
      lines.push(`${stack}split=2${botOrig}${botC0}`);
      lines.push(`${botC0}format=gbrp${botC}`);
      lines.push(`${botC}${topC}blend=all_mode=${ffMode}:enable='${enable}',format=yuva420p${blended}`);
      lines.push(`${blended}${alphaM}alphamerge${blendedA}`);
      lines.push(`${botOrig}${blendedA}overlay=0:0:eof_action=pass:enable='${enable}'${overlayFormat}${out}`);
      stack = out;
      return;
    }
    // Every layer shares the same half-open `[pos - FRAME_SLACK, pos + vis - FRAME_SLACK)` window, so two clips
    // meeting at a cut — even a fraction of a millisecond past a frame — hand off cleanly on the exact same frame.
    lines.push(
      `${stack}${layer}overlay=x='${x}':y='${y}':eof_action=pass:enable='${enable}'${overlayFormat}${out}`,
    );
    stack = out;
  };

  const videoForMedia = async (clip: MediaClip, idx: number, p: Placement, { copyOpaque, still, cudaScale, sharedStart, clock, held, heldStatic, filled, trimByEnd, countsFrames, toneMap, sourceHdr, tf, smooth, source, opaque, effects: clipEffects, sourceWindow, rampSlices }: MediaPicture) => {
    const speed = clip.speed ?? 1;
    const tenBit = !!hdrOutput && !!sourceHdr;
    const freeze = Boolean(clip.freezeFrame) || Boolean(heldStatic);
    const reversed = Boolean(clip.reverse) && !freeze;
    const ramped = !freeze && Boolean(rampSlices?.length);
    const srcDur = sourceWindow?.duration ?? (still ? p.vis : p.vis * speed);
    const moves = motionsOf(clip.id);
    const chain: string[] = [];
    const div = speed !== 1 && !still ? `/${fnum(speed)}` : "";
    const localStart = videoClockStart(clip, p.local0, clipEffects);
    const pictureFilters = effectFilters(clipEffects, "video", {
      ...effectCtx, constantAlpha: opaque && !still && !freeze && staticOnStill(clipEffects),
    });
    // A still's clock ticks once a frame and setpts drops the fraction, so 0.033333 s would land a frame early.
    // A take's clock can tick once a frame too: its file's own does (`countsFrames`), or it has been put on the
    // project's frames (`fps`) before it is moved, as an animated or speed-ramped take is. A time written to six
    // places is a hair under a whole number of such ticks as often as over it, and the take then played a frame
    // early, with nothing on its last frame. There, a thousandth of a tick of give keeps a whole tick whole. A shift
    // that is truly between two ticks still drops to the one before, as it did, so a frame is never later than its
    // time. On a finer clock the fraction dropped is far inside a frame, and the shift is written as it was.
    let framed = countsFrames;
    // Footage put on the project's frames ends on the last frame whose time is before its end. FFmpeg's `fps` ended it
    // on the frame nearest its end, so a take that ran a few milliseconds into a frame had no picture there, and the
    // take after it on the track, which starts past that frame's time, isn't drawn on it either: the frame showed what
    // was under them. The overlay's window still takes off a frame the take only touches (`FRAME_SLACK`).
    const onFrames = `fps=${fnum(fps)}:eof_action=pass`;
    // Undo the exact whole ticks added to enter clip time. Subtracting the
    // fractional offset from each PTS instead truncates 0 and 1 to the same
    // output tick, skipping the second picture and advancing the entire shot.
    const offset = (seconds: number) => (still || freeze) ? `${seconds < 0 ? "-" : "+"}round(${fnum(Math.abs(seconds))}/TB)`
      : framed && !p.pos && seconds < 0 ? `-floor(${fnum(-seconds)}/TB+0.001)`
      : `${signed(seconds, "/TB")}${framed && seconds !== 0 ? "+0.001" : ""}`;
    const shift = p.pos - localStart;
    // A still's output clock rounds `p.pos` to the nearest frame tick; carry that same fractional offset into
    // `perspective`'s clip-local start time so segments stitch cleanly even when `timelineIn` is off-grid.
    const smoothStart = (still || freeze) && !opts.singleFrame
      ? localStart + (Math.round(p.pos * fps) / fps - p.pos)
      : localStart;

    if (smooth && (still || freeze)) {
      // Static image or freeze frame: prepare frame 0 once (toneMap, effects, crop, pre-scale, pad).
      // When neither transform nor mask animates, finish the static transform and mask on frame 0
      // before looping so perspective and mask run once instead of on every output frame.
      const staticStill = !isAnimatedTransform(tf);
      const stages = smoothTransformStages(tf, W, H, {
        tenBit,
        fps,
        startTime: smoothStart,
        source,
        frameAspect,
        constantAlpha: opaque,
        singleFrame: opts.singleFrame || staticStill,
        nextName: () => `tf${labelN++}`,
      });
      chain.push("trim=end_frame=1");
      chain.push(...toneMap);
      chain.push(...pictureFilters);
      // A still's pixel-aspect tag is ignored as image viewers do, so the fit and the cover check agree.
      if (still) chain.push("setsar=1");
      chain.push(...stages.prepare);
      if (staticStill) chain.push(...stages.animate);
      chain.push("loop=loop=-1:size=1:start=0", "settb=AVTB", `setpts=N/${fnum(fps)}/TB`, `fps=${fnum(fps)}`);
      chain.push(`trim=duration=${fnum(p.vis)}`);
      chain.push(`setpts=(PTS-STARTPTS)${localStart > 0 ? offset(localStart) : ""}`);
      if (!staticStill) chain.push(...stages.animate);
    } else if (smooth) {
      // Video clip with animated zoom/pan: normalize to project frame rate before `perspective` so `on` advances
      // smoothly by `1/fps` per frame even for VFR, non-project-fps, or slow-motion sources.
      const stages = smoothTransformStages(tf, W, H, {
        tenBit,
        fps,
        startTime: smoothStart,
        source,
        frameAspect,
        constantAlpha: opaque,
        singleFrame: opts.singleFrame,
        nextName: () => `tf${labelN++}`,
      });
      if (cudaScale) chain.push(`scale_cuda=w=${W}:h=${H}:force_original_aspect_ratio=decrease:force_divisible_by=2:format=yuv420p:interp_algo=bicubic`, "hwdownload", "format=yuv420p");
      if (opts.singleFrame && (reversed || ramped)) {
        chain.push("trim=end_frame=1", "setpts=PTS-STARTPTS");
      } else {
        chain.push(sharedStart === undefined ? (trimByEnd ? `trim=end=${fnum(srcDur)}` : `trim=duration=${fnum(srcDur)}`)
          : `trim=start=${fnum(sharedStart)}:end=${fnum(sharedStart + p.vis)}`);
        if (reversed) chain.push("setpts=PTS-STARTPTS", "reverse", "setpts=PTS-STARTPTS");
        if (ramped && rampSlices) chain.push(`setpts='(${speedRampPtsExpr(rampSlices)})/TB'`);
        else chain.push(`setpts=(PTS-STARTPTS)${div}`);
        if (!opts.singleFrame) {
          chain.push(onFrames);
          if (ramped) chain.push(`trim=duration=${fnum(p.vis)}`);
          framed = true;
        }
      }
      if (localStart > 0) chain.push(`setpts=PTS${offset(localStart)}`);
      chain.push(...toneMap);
      chain.push(...pictureFilters);
      chain.push(...stages.prepare);
      chain.push(...stages.animate);
    } else if (freeze) {
      // Freeze frame without animated zoom: process frame 0 once, then repeat for the clip's visible duration.
      chain.push("trim=end_frame=1");
      chain.push(...toneMap);
      chain.push(...pictureFilters);
      // As for a photo, fit the held frame once. Fades and transitions still run on the clip's clock below.
      const fittedOnce = (opaque || Boolean(heldStatic)) && !tf.base.shadow && !tf.base.borderWidth && !tf.mask && !isAnimatedTransform(tf);
      const fit = transformChain(tf, W, H, { tenBit, opaque, singleFrame: opts.singleFrame || fittedOnce, name: () => `round${labelN++}` }, frameAspect);
      if (fittedOnce) chain.push(...fit);
      if (!opts.singleFrame) {
        chain.push("loop=loop=-1:size=1:start=0", "settb=AVTB", `setpts=N/${fnum(fps)}/TB`, `fps=${fnum(fps)}`, `trim=duration=${fnum(p.vis)}`);
      }
      chain.push(`setpts=(PTS-STARTPTS)${localStart > 0 ? offset(localStart) : ""}`);
      if (!fittedOnce) chain.push(...fit);
    } else {
      // Filter and fit a stationary photo once. Fades still run on the clock below. Keep shadows on
      // every frame because FFmpeg can draw them differently on a layer with see-through edges.
      const fittedOnce = held && !cudaScale && !reversed && !ramped && sharedStart === undefined && !tf.mask && !tf.base.shadow &&
        !isAnimatedTransform(tf) && staticOnStill(clipEffects);
      const repeat = ["loop=loop=-1:size=1:start=0", "settb=AVTB", `setpts=N/${fnum(fps)}/TB`, `fps=${fnum(fps)}`];
      // Repeat the first picture on the clock the image demuxer's loop gives a still: one tick a frame.
      if (held && !fittedOnce) chain.push(...repeat);
      // Download only the preview-sized picture for the CPU compositor.
      if (cudaScale) chain.push(`scale_cuda=w=${W}:h=${H}:force_original_aspect_ratio=decrease:force_divisible_by=2:format=yuv420p:interp_algo=bicubic`, "hwdownload", "format=yuv420p");
      // Source → clip-local time (speed applied, shifted so the first visible frame
      // sits at local0, which keeps fades and keyframes in clip time).
      const clipTime: string[] = [];
      if (opts.singleFrame && (reversed || ramped)) {
        chain.push("trim=end_frame=1", `setpts=(PTS-STARTPTS)${localStart > 0 ? offset(localStart) : ""}`);
      } else if (reversed || ramped) {
        chain.push(`trim=duration=${fnum(srcDur)}`, "setpts=PTS-STARTPTS");
        if (reversed) chain.push("reverse", "setpts=PTS-STARTPTS");
        if (ramped && rampSlices) {
          chain.push(`setpts='(${speedRampPtsExpr(rampSlices)})/TB'`, onFrames, `trim=duration=${fnum(p.vis)}`);
          framed = true;
        } else {
          chain.push(`setpts=(PTS-STARTPTS)${div}`);
        }
        if (localStart > 0) chain.push(`setpts=PTS${offset(localStart)}`);
      } else if (clock && ("graphicOffset" in clock || "offset" in clock || "clipOffset" in clock)) {
        // Bound the source before extending its final frame: a trim must never pull in the
        // next picture (or a picture before `sourceIn`). One extra tick supplies the fps
        // filter's lookahead at EOF, including at slow speeds. The overlay window still owns
        // the exact end, and alpha is preserved.
        const trimSpec = "minStart" in clock ? `start_pts=${clock.minStart}:end_pts=${clock.end}` : `end_pts=${clock.end}`;
        const ptsOffset = "graphicOffset" in clock ? clock.graphicOffset : "offset" in clock ? clock.offset : clock.clipOffset;
        clipTime.push(`settb=1/${fnum(clock.rate, 12)}`, `setpts=PTS+${clock.start}`,
          `trim=${trimSpec}`, "tpad=stop_mode=clone:stop=1", "settb=AVTB",
          `setpts=PTS${div}${ptsOffset ? signed(ptsOffset, "/TB") : ""}`);
      } else if (clock) {
        // Recover the source tick from each timestamp, including millisecond-rounded recordings
        // and their finer-clocked preview copies. Never count decoded frames across a gap.
        clipTime.push(`settb=1/${fnum(clock.rate, 12)}`, `setpts=PTS${signed(clock.start - clock.origin)}`,
          `trim=start_pts=0:end_pts=${clock.end - clock.origin}`);
      } else {
        const trimDur = fnum(still ? p.vis : p.vis * speed);
        clipTime.push(sharedStart === undefined ? (trimByEnd ? `trim=end=${trimDur}` : `trim=duration=${trimDur}`)
          : `trim=start=${fnum(sharedStart)}:end=${fnum(sharedStart + p.vis)}`);
        clipTime.push(`setpts=(PTS-STARTPTS)${div}${localStart > 0 ? offset(localStart) : ""}`);
      }
      if (!fittedOnce) chain.push(...clipTime);
      // Standard outputs work in SDR. Original quality keeps the source's HDR signal through the transform, unless the
      // clip has a grade (`sdrGraded` below).
      chain.push(...toneMap);
      chain.push(...pictureFilters);
      // A still's pixel-aspect tag is ignored as image viewers do, so the fit and the cover check agree.
      if (still) chain.push("setsar=1");
      chain.push(...transformChain(tf, W, H, { tenBit, opaque, copyOpaque: !!copyOpaque, singleFrame: opts.singleFrame || fittedOnce, name: () => `round${labelN++}` }, frameAspect));
      if (copyOpaque?.crop) chain.push(copyOpaque.crop);
      if (fittedOnce) chain.push(...repeat, ...clipTime);
    }

    if (clip.videoFadeIn > 0) chain.push(`fade=t=in:st=0:d=${fnum(clip.videoFadeIn)}:alpha=1`);
    if (clip.videoFadeOut > 0) {
      chain.push(`fade=t=out:st=${fnum(Math.max(0, p.clipDur - clip.videoFadeOut))}:d=${fnum(clip.videoFadeOut)}:alpha=1`);
    }
    if (clip.opacity < 1) chain.push(tenBit
      ? `lut=a='val*${fnum(clip.opacity)}'`
      : `format=rgba,colorchannelmixer=aa=${fnum(clip.opacity)},format=yuva420p`);
    if (hdrOutput) chain.push(...convertTransfer(sourceHdr ?? "sdr", hdrOutput, true));
    // Overlay shows a layer's last picture for one project frame, however long its source showed it, and of two
    // pictures that land on one frame it shows the first. Filled, the layer has one picture on every frame: each
    // held until the next, and the last to the end of its stream.
    const onCanvasFrames = (filled || Boolean(clock)) && !smooth && !(ramped && !opts.singleFrame);
    // Convert the unshifted timestamps first so real gaps are preserved. The overlay
    // still owns the exact cut. When rounding down, it can need one last picture.
    const frameShift = onCanvasFrames && !clock ? wholeFrameShift(clip, media.get(clip.mediaId), p, fps) : undefined;
    if (frameShift !== undefined) {
      chain.push(onFrames, `setpts=PTS+${frameShift}`);
      if (frameShift < (p.pos - FRAME_SLACK) * fps) chain.push("tpad=stop_mode=clone:stop=1");
    } else {
      if (clock && "segmentShift" in clock && clock.segmentShift) chain.push(`setpts=PTS${signed(clock.segmentShift, "/TB")}`);
      else if (!clock && shift !== 0) chain.push(`setpts=PTS${offset(shift)}`);
      if (onCanvasFrames) chain.push(onFrames);
    }
    if (clock) {
      if ("shift" in clock && clock.shift !== undefined) chain.push(`setpts=PTS${signed(clock.shift)}`);
      chain.push("trim=start_pts=0");
    }
    // The trim can run out before the last tick owned by this layer. Repeat
    // only its final in-range picture, after all timing and motion filters.
    // The overlay window still ends it exactly at the cut, including on a gap.
    if (!opts.singleFrame && sourceWindow && needsTrimTail(clip, media.get(clip.mediaId), p, sourceWindow, fps)) {
      chain.push("tpad=stop_mode=clone:stop=2");
    }
    const check = onCanvasFrames ? coverChecks.get(clip) : undefined;
    const rawLbl = label("v");
    if (check) {
      const edges = label("edges");
      lines.push(`[${idx}:v]${chain.join(",")},split=2${rawLbl}${edges}`, `${edges}${check.filter}`);
    } else {
      lines.push(`[${idx}:v]${chain.join(",")}${rawLbl}`);
    }
    if (copyOpaque) {
      // With zero weight on the canvas, blend copies the second picture without making or
      // compositing a full alpha plane. As in overlay, the first input still supplies every
      // output tick, its tags and the picture outside the window or after an early EOF.
      const { enable } = overlayWindow(p);
      const out = label("s");
      lines.push(`${stack}${rawLbl}blend=all_mode=normal:all_opacity=0:eof_action=pass:enable='${enable}'${out}`);
      directPicture = undefined;
      opaqueStack = stack = out;
      return;
    }
    // Prepare any luma matte pack masks needed by incoming clips on this layer.
    const lumaMasks = new Map<TransitionMotion, string>();
    for (const m of moves) {
      if (m.type === "pack" && m.role === "in" && m.packMode === "luma") {
        const mask = await preparePackStream(m, "luma");
        if (mask) lumaMasks.set(m, mask);
      }
    }
    const lbl = applyLayerMotions(rawLbl, moves, W, H, c => ffColor(c), label, lines, m => lumaMasks.get(m));
    const pos = smooth ? { x: "0", y: "0" } : overlayPosition(tf, shift ? `(t${signed(-shift)})` : "t");
    overlay(lbl, pos, moves, p, clip.blendMode);
  };

  const videoForColor = (clip: ColorClip, p: Placement, trackEffects?: Effect[]) => {
    const tf = resolveTransform({ id: clip.id, transform: clip.transform, mask: clip.mask }, warn);
    // Pin an alpha format right at the source so the colour's alpha survives negotiation.
    const identity = !tf.base.x && !tf.base.y && tf.base.scale === 1 && !tf.base.rotation &&
      !tf.base.cropLeft && !tf.base.cropRight && !tf.base.cropTop && !tf.base.cropBottom &&
      !tf.base.cornerRadius && !tf.base.flipX && !tf.base.flipY && !tf.base.borderWidth && !tf.base.shadow;
    const constantAlpha = !opts.singleFrame && !hasAlphaVaryingEffect(trackEffects, true);
    let body: string[];
    let canvasAligned = false;
    if (tf.mask && identity) {
      body = [applyCanvasMask(tf.mask, W, H, {
        constantAlpha,
        tenBit: false,
        singleFrame: opts.singleFrame,
        nextName: () => `mask${labelN++}`,
      })];
      canvasAligned = true;
    } else if (tf.mask) {
      const stages = smoothTransformStages(tf, W, H, {
        fps,
        startTime: 0,
        source: { width: W, height: H, hasAlpha: true },
        constantAlpha,
        singleFrame: opts.singleFrame,
        nextName: () => `tf${labelN++}`,
      });
      body = [...stages.prepare, ...stages.animate];
      canvasAligned = true;
    } else {
      body = transformChain(tf, W, H, { opaque: constantAlpha, singleFrame: opts.singleFrame, name: () => `round${labelN++}` });
    }
    // A colour clip has no keyframes. Fit and mask it once, leaving any motion at its join
    // on the output clock. Shadows and time-varying track effects still need every frame.
    const effects = trackEffects?.length ? effectFilters(trackEffects, "video", effectCtx) : [];
    const once = !opts.singleFrame && p.vis * fps > 1 && (!identity || tf.mask || effects.length) &&
      !tf.base.shadow && staticOnStill(trackEffects ?? []);
    const chain = [
      `color=c=${ffColor(clip.color, clip.opacity)}:s=${W}x${H}:r=${fnum(fps)}:d=${fnum(p.vis)}`,
      "format=yuva420p",
      ...(once ? ["trim=end_frame=1"] : []),
      ...effects,
      ...body,
      ...(hdrOutput ? convertTransfer("sdr", hdrOutput, true) : []),
    ];
    if (once) {
      // Keep the colour source's exact stopping rule on its own frame clock: a tick
      // rounded to microseconds must precede the duration, even at a fractional cut.
      const micros = Math.round(Number(fnum(p.vis)) * 1e6);
      chain.push(`tpad=stop_mode=clone:stop=${Math.ceil(p.vis * fps)}`, `select='lt(round(t*1000000),${micros})'`);
    }
    if (p.pos > 0) chain.push(`setpts=PTS+round(${fnum(p.pos)}/TB)`);
    // A colour can be the picture a transition leaves: it fades, dips or moves on the output clock as footage does.
    const moves = motionsOf(clip.id);
    const rawLbl = label("c");
    lines.push(`${chain.join(",")}${rawLbl}`);
    const lbl = applyLayerMotions(rawLbl, moves, W, H, c => ffColor(c), label, lines);
    overlay(lbl, canvasAligned ? { x: "0", y: "0" } : overlayPosition(tf, "t"), moves, p, clip.blendMode);
  };

  const stretchRamp = (srcPad: string, prep: string[], srcDur: number, late: number, rampSlices: SpeedRampSlice[]) => {
    // atempo needs more than a short ramp slice to find matching waveforms. Let it see the following
    // sound from this clip, then keep exactly the output samples between successive timeline boundaries.
    // Overlap the extra few milliseconds at each join so independently stretched waves meet smoothly.
    const ordered = label("aro");
    const lookahead = Math.ceil(SR * 0.08);
    const crossfade = Math.max(1, Math.round(SR * 0.005));
    // A slow final slice may have only a few samples left. Extend the last waveform inside the
    // filter's lookahead without reading past the chosen source edge into the following take.
    const size = Math.max(1, Math.round(srcDur * SR));
    const tail = Math.min(size, lookahead);
    prep.push(`aloop=loop=${Math.ceil(lookahead / tail)}:size=${tail}:start=${size - tail}`);
    lines.push(`${srcPad}${prep.join(",")}${ordered}`);
    const slices = rampSlices.map(s => ({
      ...s, samples: Math.round(s.outEnd * SR) - Math.round(s.outStart * SR),
    })).filter(s => s.samples > 0);
    const inputs = slices.map(() => label("ars"));
    lines.push(`${ordered}asplit=${inputs.length}${inputs.join("")}`);
    let joined = "", overlap = 0;
    for (const [i, s] of slices.entries()) {
      const next = slices[i + 1];
      const extra = next ? Math.min(crossfade, s.samples, next.samples) : Math.round(late * SR);
      const samples = s.samples + extra;
      const offset = Math.round(s.srcStart * SR);
      const read = Math.ceil(samples * s.speed + lookahead * Math.max(1, s.speed));
      const out = label("art");
      const chain = [`atrim=start_sample=${offset}:end_sample=${offset + read}`, "asetpts=PTS-STARTPTS",
        `apad=whole_len=${read}`, ...atempoFactors(s.speed).map(f => `atempo=${fnum(f)}`),
        `apad=whole_len=${samples}`, `atrim=end_sample=${samples}`, "asetpts=N/SR/TB"];
      lines.push(`${inputs[i]}${chain.join(",")}${out}`);
      if (joined) {
        const pair = label("arc");
        lines.push(`${joined}${out}acrossfade=ns=${overlap}${pair}`);
        joined = pair;
      } else joined = out;
      overlap = extra;
    }
    return joined;
  };

  const audioForMedia = (
    clip: MediaClip,
    idx: number,
    p: Placement,
    skip: number,
    track: ResolvedAudioTrack,
    inputFilters: string[] | undefined,
    explicitTrack: boolean,
    clipEffects: Effect[],
    srcDur: number,
    trim: { skip: number; samples: number } | undefined,
    rampSlices?: SpeedRampSlice[],
  ) => {
    const speed = clip.speed ?? 1;
    const reversed = Boolean(clip.reverse);
    const ramped = Boolean(rampSlices?.length);
    // Keep a delayed microphone on the input seek clock. Fill its leading
    // silence before trimming, changing speed or mixing it with other clips.
    // An effect that plays the sound late reads that much more of it, and the late start is dropped after it.
    const late = audioEffectDelay(clipEffects);
    let srcPad: string;
    if (track.mode === "mix") {
      const mixed = `amix_${labelN++}`;
      lines.push(audioMixStreamsFilter(idx, track.count, {
        sampleRate: SR,
        channelLayout: layout,
        inputFilters,
        outLabel: mixed,
        prefix: `as_${labelN++}_`,
      }));
      srcPad = `[${mixed}]`;
    } else {
      srcPad = track.stream === 0 && !explicitTrack ? `[${idx}:a]` : `[${idx}:a:${track.stream}]`;
    }
    const clock = track.mode === "single" && inputFilters ? inputFilters[0] + "," + SOURCE_AUDIO_CLOCK : SOURCE_AUDIO_CLOCK;

    const postChain: string[] = [];
    // The late effect is given the clip's sound and that much more to play it out. A clip played backwards or in one
    // steady stretch of a ramp has already read the extra from its source, so only what is missing is silence:
    // padding the whole delay on top of it played the clip that much past its end, over the next one.
    if (late && (reversed || ramped)) postChain.push(`apad=whole_dur=${fnum(p.vis + late)}`);
    postChain.push(...effectFilters(clipEffects, "audio", effectCtx));
    if (late) postChain.push(`atrim=start=${fnum(late)}`, "asetpts=PTS-STARTPTS");
    postChain.push(...levelFilters(clip, p.local0));
    if (clip.audioFadeIn > 0 || clip.audioFadeOut > 0) {
      if (p.local0 > 0) postChain.push(`asetpts=PTS+${fnum(p.local0)}/TB`);
      if (clip.audioFadeIn > 0) postChain.push(`afade=t=in:st=0:d=${fnum(clip.audioFadeIn)}`);
      if (clip.audioFadeOut > 0) {
        postChain.push(`afade=t=out:st=${fnum(Math.max(0, p.clipDur - clip.audioFadeOut))}:d=${fnum(clip.audioFadeOut)}`);
      }
      postChain.push("asetpts=PTS-STARTPTS");
    }
    postChain.push(`aformat=sample_rates=${SR}:channel_layouts=${layout}`);
    // Drop the neighboring samples only after the filters, fades and resampling have used them.
    if (trim) postChain.push(`atrim=start_sample=${trim.skip}:end_sample=${trim.skip + trim.samples}`, "asetpts=N/SR/TB");
    if (p.pos > 0) postChain.push(`adelay=${Math.round(p.pos * SR)}S:all=1`);
    const lbl = label("a");

    if (rampSlices?.length && usesRampAudio(clip)) {
      const prep = [clock, `atrim=start=${fnum(skip)}:duration=${fnum(srcDur)}`, "asetpts=PTS-STARTPTS", `aresample=${SR}`];
      if (reversed) prep.push("areverse", "asetpts=PTS-STARTPTS");
      const joined = stretchRamp(srcPad, prep, srcDur, late, rampSlices);
      lines.push(`${joined}${postChain.join(",")}${lbl}`);
    } else {
      const effectiveSpeed = ramped && rampSlices?.length === 1 ? rampSlices[0]!.speed : speed;
      const trimDur = reversed || ramped ? srcDur : (p.vis + late) * speed;
      const chain: string[] = [clock, `atrim=start=${fnum(skip)}:duration=${fnum(trimDur)}`, "asetpts=PTS-STARTPTS"];
      if (reversed) chain.push("areverse", "asetpts=PTS-STARTPTS");
      for (const f of atempoFactors(effectiveSpeed)) chain.push(`atempo=${fnum(f)}`);
      chain.push(...postChain);
      lines.push(`${srcPad}${chain.join(",")}${lbl}`);
    }
    audioLabels.push(lbl);
  };

  // An opaque picture that fills the canvas hides every lower layer for as long as it is
  // shown. Those layers still contribute sound, but their pictures need no decode.
  const verifiedProbe = async (asset: MediaAsset) => {
    try { return await probeAsset(asset); }
    catch { opts.signal?.throwIfAborted(); return; }
  };
  // CUDA keeps a clip's frames on the GPU, where a clip stored sideways is not turned, and only in a format it reads:
  // one it failed on goes to the CPU (`cudaDecodes`).
  const assetOnCuda = async (asset: MediaAsset) => {
    const probe = await verifiedProbe(asset);
    return !!probe && storedAsShown(probe) && cudaDecodes(probe);
  };
  // Older imports may predate colour detection.
  const colorOf = async (asset: MediaAsset) => asset.color ?? (await verifiedProbe(asset))?.color;
  let hasHdrSource = false;
  let zscale: Promise<boolean> | undefined;
  let perspectiveOk: Promise<boolean> | undefined;
  const toneMapFor = async (hdr: HdrTransfer | undefined, look: SdrLook | undefined) =>
    hdr ? toneMapChain(hdr, await (zscale ??= canZscale(opts.ffmpegPath)), look) : [];
  const coverChecks = new Map<MediaClip, ReturnType<typeof checkCoverEdges>>();
  const covers = opts.audioOnly
    ? []
    : await collectCanvasCovers(timeline, range, media, W, H, fps, motionsOf, verifiedProbe, frameAspect,
      opts.verifyCoverEdges && !opts.singleFrame && !opts.pictureSource);
  const covered = (trackIndex: number, p: Placement, clip?: Clip) =>
    covers.some(c => {
      if (c.track <= trackIndex || c.start > p.pos + 1e-6 || c.end < p.pos + p.vis - 1e-6) return false;
      if (!c.check) return true;
      // Both layers must use the same enabled frame window, including the rounding at each cut.
      if (clip?.kind !== "media" || motionsOf(clip.id).length || timeline.tracks[trackIndex]!.effects?.length ||
          !onCanvasClock(clip, media.get(clip.mediaId), fps) ||
          overlayWindow(p).enable !== overlayWindow(c.check.placement).enable) return false;
      const top = c.check.clip;
      if (!coverChecks.has(top)) {
        const file = path.join(tmp, `cover-${coverChecks.size}.txt`);
        coverChecks.set(top, checkCoverEdges(c.check.placement, W, H, file));
      }
      return true;
    });

  // The high-core Mac policy uses software for AVC and hardware for HEVC.
  // Nearby AVC cuts can still share their source read under that policy.
  // Choose the picture once, before grouping original reads. A copy can finish while
  // this graph is being built, so remember misses as well as hits for this graph only.
  const selected = new Map<MediaClip, { file: string; start: number } | undefined>();
  const sharedReads = opts.indexedInputs && opts.pictureOnly && !opts.singleFrame &&
    (!opts.decoder || opts.decoder.endsWith("-hevc")) && W * H <= 1920 * 1080
    ? await adjacentPictureReads(timeline, range, media, fps, covered, verifiedProbe, async (clip, asset, p, effects) => {
      if (motionsOf(clip.id).length) return false;
      if (hdrOutput || !opts.pictureSource) return true;
      // The analyzer only passes normal-speed, matching-rate shots. A delayed
      // video track needs its actual visible window calculated below instead.
      const first = asset.previewClock?.videoStart ?? (await verifiedProbe(asset))?.videoStart;
      if (first !== 0 || clip.sourceIn < 0) return false;
      const needed = proxyHeightForClip(clip, asset, W, H, effects);
      if (needed === undefined) return true;
      const win = mediaSourceWindow(clip, p.local0, p.vis);
      const proxy = await previewCopy(opts.pictureSource, asset, win.start, win.start + win.duration, needed, false);
      selected.set(clip, proxy);
      return !proxy;
    }) : undefined;
  // Video and audio tracks, bottom first so later tracks composite on top.
  for (const [trackIndex, track] of timeline.tracks.entries()) {
    if (track.kind === "caption") continue;
    for (const clip of pictureOrder(track.clips)) {
      if (clip.enabled === false) continue;
      // Half a sample places a clip, so the sound of a sliver at the range's edge stays. Its picture needs a frame to be on.
      const picture = clipPlacement(clip, range, 0.5 / SR);
      const heard = !opts.pictureOnly && clip.kind === "media" ? samplePlacement(clip, mixRange, SR) : undefined;
      const p = picture ?? heard;
      if (!p) continue;
      const showVideo = !!picture && !opts.audioOnly && track.kind === "video" && !track.hidden && holdsFrame(p, fps) && !covered(trackIndex, p, clip);

      if (clip.kind === "color") {
        if (showVideo) videoForColor(clip, p, track.effects);
        continue;
      }
      if (clip.kind !== "media") continue;

      const asset = media.get(clip.mediaId);
      if (!asset) {
        warn(`clip ${clip.id}: media ${clip.mediaId} not in project; skipped`);
        continue;
      }
      const file = mediaPath(asset);
      const still = isStillAsset(asset, file);
      const freeze = Boolean(clip.freezeFrame);
      const reversed = Boolean(clip.reverse) && !freeze;
      const ramped = !freeze && Boolean(clip.speedKeyframes?.length);
      const clipEffects = track.effects?.length ? [...clip.effects, ...track.effects] : clip.effects;
      const wantVideo = showVideo && asset.kind !== "audio" && holdsFrame(p, fps, still || freeze);
      const speed = clip.speed ?? 1;
      const win = mediaSourceWindow(clip, p.local0, p.vis);
      const audioWindow = heard && heard !== p ? mediaSourceWindow(clip, heard.local0, heard.vis) : win;
      const audioSrcDur = !heard || still || freeze ? 0 : audioWindow.duration;
      const wantAudio = includeAudio && !freeze && !track.muted && clip.volume > 0 && !transitions.layers.has(clip.id) && holdsSample(audioSrcDur, SR) && (await hasAudio(asset, file));
      if (!wantVideo && !wantAudio) continue;

      const srcStart = freeze ? clip.sourceIn : win.start;
      const firstPicture = still || asset.kind === "audio" ? 0 :
        asset.previewClock?.videoStart ?? (await verifiedProbe(asset))?.videoStart ?? 0;
      // A timeline frame can land between source frames, including just past the
      // last source frame's timestamp. Seek to the frame displayed at that time.
      const singleTarget = opts.singleFrame && reversed
        ? Math.max(clip.sourceIn, win.end - (asset.fps ? 1 / asset.fps : 0))
        : srcStart;
      const seek = opts.singleFrame && asset.fps && singleTarget >= firstPicture
        ? firstPicture + Math.floor((singleTarget - firstPicture) * asset.fps + 1e-7) / asset.fps : singleTarget;
      const color = wantVideo && !still ? await colorOf(asset) : undefined;
      const hdr = color?.hdr;
      if (hdr) hasHdrSource = true;
      // Camera Log converted to ordinary colour before the clip's own effects: the file's curve, or the clip's own
      // `fromLog` (`clipLogConversion`). The effect itself is taken out of the list, so it isn't drawn twice.
      const ownLog = clipEffects.find(e => e.type === "fromLog");
      const logConversion = wantVideo && !still && !hdr ? clipLogConversion(color, clipEffects) : undefined;
      if (wantVideo && ownLog && ownLog.enabled !== false && !logConversion && !still && !hdr) {
        warn(`clip ${clip.id}: fromLog with a curve or gamut Scarlet doesn't know, or on a file that names none, ignored`);
      }
      const pictureEffects = ownLog ? clipEffects.filter(e => e.type !== "fromLog") : clipEffects;
      // An HDR output keeps an HDR clip's own signal, except under a grade or a look (`hasSdrGrade`): those were made on,
      // and approved in, the SDR picture every preview and other export shows, and on HDR values they come out another
      // colour. Such a clip is tone-mapped first, as there, and goes into the HDR output as an SDR clip does.
      const sdrGraded = !!hdrOutput && !!hdr && hasSdrGrade(pictureEffects);
      // A verified, zero-based PCM movie needs no scan of its opening pictures to mix sound.
      // The required seek inspection below handles sample selection even if this optional probe fails.
      const sound = wantAudio && opts.audioOnly && opts.indexedInputs &&
        (asset.originalPlaybackType?.includes("pcm_") ?? /\.(mov|mp4|m4v)$/i.test(file)) ? await verifiedProbe(asset) : undefined;
      const indexedSound = sound?.audioStreams?.length === 1 && moviePcm(sound.formatName, sound.audioCodec) &&
        sound.videoStart === 0 && sound.audioStart === 0;
      const shared = sharedReads?.get(clip);
      const indexedPicture = opts.indexedInputs && !includeAudio;
      let indexedOriginal = !!asset.previewClock && hasIndexedAvc(asset);
      // Use the same decoder arguments for the picture and sound so matching reads share one input.
      let originalDecode: readonly string[] = [];
      const open = async (input: string, start: number, duration = p.vis * speed) => addInput([
        ...(indexedSound || (indexedPicture && (input !== file || shared || indexedOriginal)) ? INDEXED_MP4_INPUT : []),
        ...originalDecode,
        ...(start > 0 ? ["-ss", fnum(start)] : []), "-t", fnum(duration),
      ], input, await seekInput(input, start, opts));
      const pictureDelay = (still || freeze || reversed || ramped) ? 0 : Math.max(0, firstPicture - srcStart) / speed;
      if (wantVideo && pictureDelay < p.vis) {
        const visible = pictureDelay > 0 ? { ...p, local0: p.local0 + pictureDelay, pos: p.pos + pictureDelay, vis: p.vis - pictureDelay } : p;
        const visWin = pictureDelay > 0 ? mediaSourceWindow(clip, visible.local0, visible.vis) : win;
        const rampSlices = ramped ? speedRampSlices(clip, visible.local0, visible.vis) : undefined;
        // A section lying completely inside a moving graphic's recorded static hold decodes one frame and repeats it.
        const graphicHold = !opts.singleFrame && !still && !freeze && !reversed && !ramped && !shared &&
          asset.kind === "graphic" && asset.fps && firstPicture === 0 && visible.vis >= 4 / fps &&
          !pictureEffects.some(e => e.enabled !== false && effectKind(e.type) === "video")
          ? asset.graphic?.holds?.find(h => {
            const step = 1 / asset.fps!;
            const left = h.start <= 1e-6 ? 0 : h.start + step + 1e-6;
            const atEnd = asset.duration !== undefined && h.end >= asset.duration - 0.5 * step;
            const right = atEnd ? h.end + 1e-6 : h.end - step - 1e-6;
            return h.end - h.start >= 4 * step && visWin.start >= left && visWin.end <= right;
          })
          : undefined;
        const heldStatic = Boolean(graphicHold);
        const clock = opts.singleFrame || heldStatic || shared ? undefined : sectionPictureClock(clip, asset, visible, fps, track.effects);
        const holdSeek = graphicHold
          ? Math.max(graphicHold.start + (graphicHold.start <= 1e-6 ? 0 : 0.5 / asset.fps!), Math.min(visWin.start, graphicHold.end - 1.5 / asset.fps!))
          : undefined;
        const pictureSeek = holdSeek ?? (clock ? clock.start / clock.rate : Math.max(seek, firstPicture));
        const pictureDuration = freeze || heldStatic ? Math.max(0.5, 4 / (asset.fps || fps))
          : clock ? (clock.end + 1 - clock.start) / clock.rate : visWin.duration;
        let proxy: { file: string; start: number } | undefined;
        if (!hdrOutput && opts.pictureSource && !still && !(freeze && opts.singleFrame) && !reversed && !ramped) {
          const needed = proxyHeightForClip(clip, asset, W, H, track.effects);
          // A moving preview may stretch a copy a little; a still is read at the size it's shown.
          if (needed !== undefined) proxy = selected.has(clip) ? selected.get(clip)
            : await previewCopy(opts.pictureSource, asset, pictureSeek, pictureSeek + pictureDuration, needed, !!opts.singleFrame);
          // A chunk that begins after the requested read cannot supply its clock origin.
          if (clock && proxy && proxy.start > pictureSeek + 1e-6) proxy = undefined;
          // A held picture needs the recording's own time origin, not a partial copy's offset.
          if ((freeze || heldStatic) && proxy && proxy.start !== 0) proxy = undefined;
        }
        // Import records carry the probed video codec in their playback MIME type.
        const codec = /\bcodecs="(avc1|hvc1)[.,"]/i.exec(asset.originalPlaybackType ?? "")?.[1]?.toLowerCase();
        // Matroska's playback MIME type does not name its codec. Let the selected
        // hardware decoder handle supported originals here too, with the same CPU retry.
        // Don't initiate a full duration scan just to choose a decoder for an old import.
        const mkvCodec = !proxy && !codec && opts.decoder && /\.mkv$/i.test(file) &&
          (probes.has(asset.id) || (asset.fingerprintStamp && asset.duration))
          ? (await verifiedProbe(asset))?.videoCodec : undefined;
        const hardwareCodec = codec ?? (mkvCodec === "hevc" ? "hvc1" : mkvCodec === "h264" ? "avc1" : undefined);
        const accelerate = !proxy && opts.decoder && asset.kind === "video" && hardwareCodec &&
          (!opts.decoder.endsWith("-hevc") || hardwareCodec === "hvc1");
        // The last test reads the file: these frames stay on the GPU, where a clip stored sideways is not turned.
        const cudaScale = !!accelerate && opts.decoder === "cuda" && !frameAspect && asset.hasAlpha === false &&
          !!asset.width && !!asset.height && asset.height > H && asset.width * H === asset.height * W &&
          !clip.transform && !clip.mask && !clip.keyframes?.length && !clipEffects.length && !freeze && !heldStatic && !reversed && !ramped &&
          (!clip.blendMode || clip.blendMode === "normal") && !hdr && !logConversion && await assetOnCuda(asset);
        const rowThreads = !proxy && !!opts.rowThreads && !still && codec === "hvc1" && (await verifiedProbe(asset))?.rowParallel === true;
        if (indexedPicture && !proxy && isQuickTimeAvc(asset)) {
          indexedOriginal = verifiedQuickTimeIndex(asset, await verifiedProbe(asset));
        }
        // A still needs just one output frame. Limit AVC frame-thread lookahead on high-core
        // Macs so a 4K original doesn't decode extra pictures after the requested frame.
        const shortAvc = !proxy && opts.singleFrame && threadedAvcPreview && !accelerate && indexedOriginal &&
          (asset.width ?? 0) * (asset.height ?? 0) >= 3840 * 2160;
        originalDecode = cudaScale ? CUDA_FRAMES_INPUT :
          accelerate && isPlatformDecoder(opts.decoder) ? platformDecodeArgs(opts.decoder) :
          accelerate && opts.decoder !== "cuda" ? ["-hwaccel", "videotoolbox"] :
          rowThreads ? ["-thread_type", "slice"] : shortAvc ? ["-threads", "8"] : [];
        // Older imports lack a saved picture clock. Validate the current file once
        // before allowing header-only seeks for stills. Probe results follow file changes.
        if (opts.singleFrame && indexedPicture && !asset.previewClock && !proxy && hasIndexedAvc(asset)) {
          const source = await verifiedProbe(asset);
          indexedOriginal = hasIndexedClock(source, asset.fps) && source.rotation === 0 && source.pixFmt === "yuv420p" &&
            source.width === asset.width && source.height === asset.height;
        }
        const tf = resolveTransform(clip, warn);
        const smooth = usesCanvasStage(tf) && (!needsPerspectiveStage(tf) || await (perspectiveOk ??= canPerspective(opts.ffmpegPath)));
        // Every still is read and decoded once and repeated in the graph. The image demuxer's own loop (`-loop 1`)
        // read and decoded the file again for every frame, to the same picture. A GIF, a HEIC or AVIF photo and a movie
        // holding one picture have no such loop anyway.
        const held = still;
        const readDur = opts.singleFrame && (reversed || ramped)
          ? Math.max(0.2, 4 / (asset.fps || fps))
          : pictureDuration;
        if (!proxy && asset.kind === "graphic" && checkedGraphicFile(asset) !== file &&
            !checkedGraphics.has(asset.id) && packedGraphicPath(opts.mediaRoot, asset)) {
          await fs.access(file).catch(async (error: NodeJS.ErrnoException) => {
            if (error.code === "ENOENT") await restoreGraphicFile(opts.mediaRoot, asset, opts.signal);
          });
          checkedGraphics.add(asset.id);
        }
        const idx = held ? addInput(["-t", fnum(p.vis)], file)
          : shared ? await open(file, shared.start / fps, (shared.end - shared.start) / fps)
          : await open(proxy?.file ?? file, Math.max(0, pictureSeek - (proxy?.start ?? 0)), readDur);
        const firstLayer = stack === "[base]";
        const visibleCanvas = copyCanvas && stack === opaqueStack && !accelerate && !proxy && !still && !hdr && !logConversion &&
          !smooth && asset.width === W && asset.height === H && !motionsOf(clip.id).length && opaqueOriginal(clip, asset, track.effects)
          ? opaqueCanvasWindow(tf.base, W, H) : undefined;
        await videoForMedia(clip, idx, visible, {
          copyOpaque: visibleCanvas && opaqueCanvasSource(await verifiedProbe(asset), W, H) ? visibleCanvas : undefined,
          still,
          cudaScale,
          clock,
          sharedStart: shared ? pictureSeek - shared.start / fps : undefined,
          held,
          heldStatic,
          // A single frame already seeks to the picture shown at its time.
          filled: !opts.singleFrame && fillsFrames(clip, asset, fps),
          trimByEnd: !opts.singleFrame && !still && !freeze && !heldStatic && !reversed && !ramped && !shared && !clock &&
            firstPicture === 0 && pictureSeek > 0 && pictureDuration > (asset.fps ? 1.5 / asset.fps : 0.08) &&
            Math.abs(pictureSeek * (asset.fps || fps) - Math.round(pictureSeek * (asset.fps || fps))) > 1e-4,
          // A preview copy is an MP4, on a fine clock whatever its original's.
          countsFrames: !proxy && FRAME_CLOCKED.test(file),
          // A preview copy of an HDR file is SDR already. One of a Log file is as shot, as the file is.
          sourceHdr: sdrGraded ? undefined : hdr,
          toneMap: [...(proxy || (hdrOutput && !sdrGraded) ? [] : await toneMapFor(hdr, color?.sdrLook)), ...logConversionFilters(logConversion)],
          tf,
          smooth,
          source: { width: asset.width, height: asset.height, hasAlpha: asset.hasAlpha, sar: smooth && !still ? sampleAspectRatio(await verifiedProbe(asset)) : 1 },
          // A single frame has no frames to share a mask with. Audio, disabled, and opaque-preserving video effects keep alpha fixed.
          opaque: !opts.singleFrame && asset.hasAlpha === false && !hasAlphaVaryingEffect(pictureEffects, false),
          effects: pictureEffects,
          sourceWindow: visWin,
          rampSlices,
        });
        if (opts.directPicture && opts.pictureOnly && !opts.pictureFilter && !opts.singleFrame && firstLayer && !shared && !proxy && !still && !logConversion && !motionsOf(clip.id).length &&
            directExportPicture(clip, visible, asset, await verifiedProbe(asset), W, H, fps, D, track.effects)) {
          directPicture = { file, start: pictureSeek, frames: Math.round(D * fps) };
        }
      }
      if (wantAudio && heard) {
        // Seeking before a movie's first video keyframe can discard earlier
        // audio packets. Read that prefix from the beginning and trim by PTS.
        const selectedTrack = clip.audioTrack ?? asset.audioTrack;
        const streamCount = asset.audioStreams?.length
          ?? (selectedTrack !== undefined ? (await verifiedProbe(asset))?.audioStreams?.length : undefined);
        // An effect that plays the sound late reads that much more of it (`audioForMedia`), so the input runs on too.
        const late = audioEffectDelay(clipEffects);
        const context = clipSoundContext(heard, clipEffects, SR);
        const audio = context ? { ...heard, local0: Math.max(0, heard.local0 - context.before / SR),
          vis: heard.vis + (context.before + context.after) / SR } : heard;
        const sound = context ? mediaSourceWindow(clip, audio.local0, audio.vis) : audioWindow;
        const audioRampSlices = ramped ? speedRampSlices(clip, audio.local0, audio.vis) : undefined;
        const endSpeed = ramped ? speedAt(clip, audio.local0 + audio.vis) : speed;
        const lateSrc = late * endSpeed;
        const sample = sourceSampleOverride(clip, audio, SR);
        // Use the same microsecond value for the input seek and the relative trim after any preroll.
        const audioSeek = reversed ? Math.max(0, sound.start - lateSrc) : sample === undefined ? Number(fnum(sound.start)) : sample / SR;
        const audioTrack = resolveAudioTrack(selectedTrack, streamCount);
        const input = await planAudioSeek(file, audioTrack, audioSeek, firstPicture,
          { sampleRate: SR, ffprobePath: opts.ffprobePath, signal: opts.signal });
        const readAudioDur = reversed
          ? sound.end - audioSeek
          : ramped
            ? sound.duration + lateSrc
            : (audio.vis + late) * speed;
        // The graph trims the exact source span after restoring the clock and resampling.
        const inputDuration = readAudioDur + (audioSeek - input.start) + (input.readAhead ?? 0);
        const index = await open(file, input.start, inputDuration);
        // Add stream-specific flags to the shared input so a matching picture still reads it just once.
        for (const stream of input.pcmStreams ?? []) {
          const flag = `-flags2:a:${stream}`;
          if (!inputArgs[index]!.includes(flag)) inputArgs[index]!.unshift(flag, "+skip_manual");
        }
        audioForMedia(
          clip,
          index,
          audio,
          input.skip,
          audioTrack,
          input.filters,
          selectedTrack !== undefined,
          clipEffects,
          readAudioDur,
          context && { skip: context.before, samples: Math.round(heard.vis * SR) },
          audioRampSlices,
        );
      }
    }
    // Join-level transition overlays on this track (light leaks, film burns, alpha/screen imported packs).
    if (!opts.audioOnly && track.kind === "video" && !track.hidden) {
      const seenJoins = new Set<string>();
      const trackOverlays: TransitionMotion[] = [];
      for (const clip of track.clips) {
        if (clip.enabled === false) continue;
        for (const m of motionsOf(clip.id)) {
          if (m.role !== "in") continue;
          if (m.type !== "light" && m.type !== "burn" && !(m.type === "pack" && (m.packMode === "alpha" || m.packMode === "screen"))) continue;
          const k = `${m.type}:${fnum(m.start)}:${fnum(m.end)}:${m.packId ?? ""}:${m.packMode ?? ""}`;
          if (seenJoins.has(k)) continue;
          seenJoins.add(k);
          trackOverlays.push(m);
        }
      }
      if (trackOverlays.length) {
        directPicture = undefined;
        const packStreams = new Map<TransitionMotion, { label: string; mode: "alpha" | "screen" }>();
        for (const m of trackOverlays) {
          if (m.type === "pack" && (m.packMode === "alpha" || m.packMode === "screen")) {
            const streamLbl = await preparePackStream(m, m.packMode);
            if (streamLbl) packStreams.set(m, { label: streamLbl, mode: m.packMode });
          }
        }
        stack = applyJoinOverlays(stack, trackOverlays, W, H, label, lines, m => packStreams.get(m));
      }
    }
  }

  // Graphics and captions use SDR white, even over HDR video.
  function captionLayer(input: string) {
    if (!hdrOutput) return input;
    const converted = label("hdrCaption");
    lines.push(`${input}${convertTransfer("sdr", hdrOutput, true).join(",")}${converted}`);
    return converted;
  }

  // Captions, always above video.
  let hasCaptionLayer = false;
  let captionFallback = false;
  if (!opts.audioOnly && hasVisibleCaptions(timeline, range, fps, SR)) {
    const resolved = resolveCaptionRenderer({ captionRenderer: opts.captionRenderer, chromePath: opts.chromePath });
    const chromeCaptions = resolved.renderer === "chrome" && resolved.chromePath
      ? await renderChromeCaptions({
        timeline,
        range,
        settings,
        width: W,
        height: H,
        fps,
        sampleRate: SR,
        tmp,
        fontOpts: opts,
        chromePath: resolved.chromePath,
        singleFrame: !!opts.singleFrame,
        signal: opts.signal,
        warn,
      }).catch((error: unknown) => {
        // A Chrome that is there but won't start, exits or stops answering: unless it was asked for by name, the
        // captions are drawn as they are with no Chrome at all, and the render says so. A stop is not a failure.
        if (!resolved.orDrawtext || opts.signal?.aborted || error instanceof AbortError) throw error;
        logRender(() => `[captions] Chrome could not draw the captions, so FFmpeg's text drew them: ${logReason(error)}`, "caption-fallback");
        warn(`Chrome could not draw the captions (${failureReason(error)}); drew them with FFmpeg's text instead.`);
        captionFallback = true;
        return undefined;
      })
      : undefined;
    if (chromeCaptions) {
      if (chromeCaptions.clipCount > 0) {
        hasCaptionLayer = true;
        // Frosted-glass backdrop blur layers sit directly beneath the caption foreground pills.
        for (const blur of chromeCaptions.blurs) {
          // alphamerge holds its last mask, so decode the PNG once on the same clock as before.
          const maskPre = opts.singleFrame ? [] : ["-framerate", fnum(fps)];
          const maskIdx = addInput(maskPre, blur.maskFile);
          const mainLbl = label("gm");
          const srcLbl = label("gs");
          const blurLbl = label("gb");
          const maskLbl = label("gk");
          const pillLbl = label("gp");
          const outLbl = label("s");
          const enable = `between(t,${fnum(blur.start - FRAME_SLACK)},${fnum(blur.end - FRAME_SLACK)})`;
          lines.push(`${stack}split=2${mainLbl}${srcLbl}`);
          lines.push(`${srcLbl}format=rgba,crop=${blur.box.width}:${blur.box.height}:${blur.box.x}:${blur.box.y},gblur=sigma=${fnum(blur.sigma)}:steps=2:enable='${enable}'${blurLbl}`);
          lines.push(`[${maskIdx}:v]format=rgba,alphaextract${maskLbl}`);
          lines.push(`${blurLbl}${maskLbl}alphamerge${pillLbl}`);
          lines.push(`${mainLbl}${pillLbl}overlay=x=${blur.box.x}:y=${blur.box.y}:eof_action=pass:enable='${enable}'${overlayFormat}${outLbl}`);
          stack = outLbl;
        }
        // Direct cropped PNG overlays (fast path for normal segments and single frames).
        for (const ov of chromeCaptions.overlays) {
          const idx = addInput([], ov.file);
          const out = label("s");
          lines.push(
            `${stack}${captionLayer(`[${idx}:v]`)}overlay=x=${ov.x}:y=${ov.y}:eof_action=repeat:enable='between(t,${fnum(ov.start - FRAME_SLACK)},${fnum(ov.end - FRAME_SLACK)})'${overlayFormat}${out}`,
          );
          stack = out;
        }
        // Frame-aligned ffconcat tracks (prevents hitting open-file limits on long unsegmented ranges).
        for (const ct of chromeCaptions.concatTracks) {
          const idx = inputs.length;
          inputArgs.push(["-f", "concat", "-safe", "0", "-i", ct.concatFile]);
          inputs.push(ct.concatFile);
          const capLbl = label("cc");
          const out = label("s");
          lines.push(`[${idx}:v]fps=${fnum(fps)},format=rgba${capLbl}`);
          lines.push(`${stack}${captionLayer(capLbl)}overlay=x=${ct.x}:y=${ct.y}:eof_action=pass${overlayFormat}${out}`);
          stack = out;
        }
      }
    } else {
      const drawtexts = await buildCaptionDrawtexts({ timeline, range, settings, width: W, height: H, fps, sampleRate: SR, tmp, fontOpts: opts, warn });
      if (drawtexts.length) {
        hasCaptionLayer = true;
        // Before any work: a build without drawtext fails the whole render, and FFmpeg's words don't say what to do.
        await requireDrawtext("draw the video’s captions", opts.ffmpegPath);
        const out = label("s");
        if (hdrOutput) {
          const text = label("text");
          lines.push(`color=c=black@0:s=${W}x${H}:r=${fnum(fps)}:d=${fnum(D)},format=rgba,${drawtexts.join(",")}${text}`);
          lines.push(`${stack}${captionLayer(text)}overlay=0:0:eof_action=pass${overlayFormat}${out}`);
        } else lines.push(`${stack}${drawtexts.join(",")}${out}`);
        stack = out;
      }
    }
  }

  if (!opts.audioOnly) {
    // The canvas supplies the final stream's tags. Restore the transfer and primaries lost when overlaying on black.
    const output = hdrOutput ? "format=yuv420p10le," + hdrTags : hasHdrSource
      ? "format=yuv420p,setparams=range=tv:colorspace=bt709:color_primaries=bt709:color_trc=bt709" : "format=yuv420p";
    lines.push(`${stack}trim=duration=${fnum(D)},setpts=PTS-STARTPTS,${output}${opts.pictureFilter ? "," + opts.pictureFilter : ""}[vout]`);
  }

  // Audio mix, padded/trimmed to the exact duration, with optional master bus effects.
  if (includeAudio) {
    const masterAudioFilters = effectFilters(timeline.audioEffects, "audio", effectCtx);
    const masterLate = audioEffectDelay(timeline.audioEffects);
    if (span && mixRange !== range) {
      const skip = firstSample - span.from;
      const keep = opts.audioSamples ?? lastSample - firstSample;
      const trim = `atrim=start_sample=${skip}:end_sample=${skip + keep},asetpts=N/SR/TB`;
      const length = Math.max(span.to - span.from, skip + keep);
      lines.push(audioMixLine(audioLabels, SR, layout, length / SR, length, masterAudioFilters, masterLate,
        opts.audioFilter ? `${trim},${opts.audioFilter}` : trim));
    } else {
      lines.push(audioMixLine(audioLabels, SR, layout, D, opts.audioSamples, masterAudioFilters, masterLate, opts.audioFilter));
    }
  }

  const graph = lines.join(";\n") + "\n";
  const scriptPath = path.join(tmp, "graph.txt");
  await fs.writeFile(scriptPath, graph, "utf8");

  const major = await ffmpegMajor(opts.ffmpegPath).catch(() => undefined);
  const flag = (major ?? 7) >= 7 ? "-/filter_complex" : "-filter_complex_script";

  return {
    copiedOpaque: opaqueStack !== "[base]",
    directPicture: hasCaptionLayer || coverChecks.size ? undefined : directPicture,
    coversComplete: coverChecks.size ? async () => {
      for (const check of coverChecks.values()) if (!await check.complete()) return false;
      return true;
    } : undefined,
    args: [...inputArgs.flat(), flag, scriptPath, ...(opts.audioOnly ? [] : ["-map", "[vout]"]), ...(includeAudio ? ["-map", "[aout]"] : [])],
    inputs,
    warnings,
    graph,
    scriptPath,
    videoLabel: "[vout]",
    audioLabel: "[aout]",
    hasAudio: audioLabels.length > 0,
    width: W,
    height: H,
    fps,
    duration: D,
    range: { start: R0, end: R1 },
    ...(captionFallback ? { captionFallback: true as const } : {}),
    cleanup,
  };
}

/**
 * The line that sums the clips' sound (`labels`) into `[aout]`, applies optional master bus effects once across the
 * combined mix, and pads/trims to `duration`, or to exactly `samples` samples when given. Silence when no clip sounds.
 */
function audioMixLine(
  labels: string[],
  sampleRate: number,
  layout: string,
  duration: number,
  samples: number | undefined,
  masterEffects: string[] = [],
  masterLate = 0,
  after?: string,
): string {
  // Recompute monotonic sample timestamps with NB_CONSUMED_SAMPLES/SR/TB: adelay leading silence can emit AV_NOPTS_VALUE through amix.
  const tail = (samples !== undefined ? `apad,atrim=end_sample=${samples},asetpts=NB_CONSUMED_SAMPLES/SR/TB` : `apad=whole_dur=${fnum(duration)},atrim=duration=${fnum(duration)},asetpts=PTS-STARTPTS`) +
    (after ? `,${after}` : "") + "[aout]";
  if (labels.length === 0) {
    return samples === undefined ? `anullsrc=r=${sampleRate}:cl=${layout}:d=${fnum(duration)}${after ? `,${after}` : ""}[aout]` : `anullsrc=r=${sampleRate}:cl=${layout},${tail}`;
  }
  const bus: string[] = [];
  if (masterEffects.length) {
    // A delayed first input can give amix an invalid first timestamp. Count from
    // the mixed samples before the time-based trim can discard the whole section.
    bus.push("asetpts=N/SR/TB", `apad=whole_dur=${fnum(duration + masterLate)}`, `atrim=duration=${fnum(duration + masterLate)}`);
    bus.push(...masterEffects);
    if (masterLate > 0) bus.push(`atrim=start=${fnum(masterLate)}`, "asetpts=PTS-STARTPTS");
    bus.push(`aformat=sample_rates=${sampleRate}:channel_layouts=${layout}`);
  }
  const suffix = [...bus, tail].join(",");
  if (labels.length === 1) return `${labels[0]}${suffix}`;
  return `${labels.join("")}amix=inputs=${labels.length}:normalize=0:duration=longest:dropout_transition=0,${suffix}`;
}

/**
 * The clip's level: its volume, and where its volume keyframes move it, the level they give each moment of the clip.
 * `local0` is where in the clip the placement starts, the clip's own second at the filter's t = 0. The level is worked
 * out every 256 samples, so a dip moves smoothly rather than in steps a frame of audio long.
 */
export function levelFilters(clip: Pick<MediaClip, "volume" | "volumeKeyframes">, local0: number): string[] {
  const keys = [...clip.volumeKeyframes ?? []].sort((a, b) => a.time - b.time);
  if (!keys.length || keys.every(k => k.db === keys[0]!.db)) {
    const gain = clip.volume * Math.pow(10, (keys[0]?.db ?? 0) / 20);
    return gain !== 1 ? [`volume=${fnum(gain)}`] : [];
  }
  const db = keyframeExpr(keys.map(k => ({ time: k.time, value: k.db, ease: k.ease })), local0 ? `(t+${fnum(local0)})` : "t");
  return ["asetnsamples=n=256:p=0", `volume='${clip.volume !== 1 ? `${fnum(clip.volume)}*` : ""}pow(10,(${db})/20)':eval=frame`];
}
