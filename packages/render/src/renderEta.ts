/**
 * Render time-remaining estimation for segmented cached renders and exports.
 *
 * Measures throughput strictly on newly encoded segments (ignoring cached/reused
 * sections and mid-run cache hits), weights each segment by its filter/layer/caption
 * complexity, calibrates the complexity multiplier online as segments complete, and
 * blends cumulative and recent sliding-window pace with zero-lag decay smoothing.
 */
import type { MediaAsset, Timeline, TimeRange, TransitionPlan } from "@scarlet/timeline";
import { hasVisibleCaptions } from "./captionCues.js";
import { effectKind } from "./effects.js";
import { clipPlacement, hasAnimatedTransform, usesExtendedMotion } from "./graphTransform.js";
import { clipLogConversion } from "./logConversion.js";
import { motionsIn } from "./transitions.js";

const HEAVY_VIDEO_EFFECTS = new Set([
  "blur",
  "spotBlur",
  "videoDenoise",
  "grain",
  "lut",
  "pixelate",
  "sharpen",
  "chromaKey",
]);

/** Minimum wall-clock seconds before reporting an estimate. */
const MIN_ELAPSED_SECONDS = 4;
/** Minimum fraction of newly encoded video seconds before reporting without a completed segment. */
const MIN_DONE_FRACTION = 0.02;
/** Minimum newly encoded video seconds before reporting without a completed segment. */
const MIN_DONE_SECONDS = 1.5;
/** Sliding window bounds (seconds) for recent throughput measurement. */
const RECENT_MIN_WINDOW_SEC = 15;
const SHORT_PACE_WINDOW_SEC = 45;
const LONG_PACE_WINDOW_SEC = 180;
const RECENT_SAMPLE_INTERVAL_MS = 1000;
const MAX_RECENT_WEIGHT = 0.6;
/** Prior pseudo-count (segments per tier) for online complexity calibration. */
const CALIBRATION_PRIOR_WEIGHT = 2;
/** Smoothing time constant (seconds) for predict-then-update display smoothing. */
const MIN_SMOOTH_SEC = 3;
const MAX_SMOOTH_SEC = 120;

const clamp = (value: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, value));

export interface SegmentComplexityOptions {
  fps: number;
  sampleRate?: number;
  encoder?: string;
  best?: boolean;
  captionRenderer?: "chrome" | "drawtext";
}

export interface SegmentWorkItem {
  index: number;
  duration: number;
  /** Relative cost per output second (>= 1.0, where 1.0 is plain single-clip video). */
  complexity: number;
}

/**
 * Estimate a segment's relative per-second encoding complexity from its timeline slice.
 * Bounded to [1.0, 5.0]; online calibration refines the excess above 1.0 during the run.
 */
export function segmentComplexity(
  part: Timeline,
  range: TimeRange,
  media: Map<string, MediaAsset>,
  transitions: Pick<TransitionPlan, "motions">,
  opts: SegmentComplexityOptions,
): number {
  const minSpan = 0.5 / Math.max(1, opts.fps);
  let visibleVideoTracks = 0;
  let mediaClipCount = 0;
  let hasAlphaOrBlend = false;
  let hasTransition = false;
  let hasAnimated = false;
  let hasPerPixelAlpha = false;
  let hasReverseOrRamp = false;
  let maxSpeed = 1;
  let heavyEffectCount = 0;
  let lightEffectCount = 0;
  let hasColorSpacePass = false;

  for (const track of part.tracks) {
    if (track.kind !== "video" || track.hidden) continue;
    let trackActive = false;
    const trackEffects = track.effects ?? [];
    for (const clip of track.clips) {
      if (clip.enabled === false) continue;
      if (!clipPlacement(clip, range, minSpan)) continue;
      trackActive = true;

      if (motionsIn(transitions.motions.get(clip.id), range.start, range.end).length > 0) {
        hasTransition = true;
      }

      if (clip.kind !== "caption") {
        if (clip.blendMode && clip.blendMode !== "normal") hasAlphaOrBlend = true;
        if (clip.mask || (clip.transform?.cornerRadius ?? 0) > 0 || clip.transform?.shadow) {
          hasPerPixelAlpha = true;
        }
      }

      if (clip.kind === "media") {
        mediaClipCount++;
        const asset = media.get(clip.mediaId);
        if (asset?.hasAlpha) hasAlphaOrBlend = true;
        if (hasAnimatedTransform(clip) || usesExtendedMotion(clip)) hasAnimated = true;
        if (clip.reverse || clip.speedKeyframes?.length) hasReverseOrRamp = true;
        if (clip.speed > maxSpeed) maxSpeed = clip.speed;

        const mergedEffects = trackEffects.length ? [...clip.effects, ...trackEffects] : clip.effects;
        for (const effect of mergedEffects) {
          if (effect.enabled === false || effectKind(effect.type) !== "video") continue;
          if (HEAVY_VIDEO_EFFECTS.has(effect.type)) heavyEffectCount++;
          else lightEffectCount++;
        }
        if (asset?.color?.hdr || (asset && clipLogConversion(asset.color, mergedEffects))) {
          hasColorSpacePass = true;
        }
      }
    }
    if (trackActive) visibleVideoTracks++;
  }

  let filterExcess = 0;
  if (visibleVideoTracks > 1) filterExcess += Math.min(1.4, 0.35 * (visibleVideoTracks - 1));
  if (mediaClipCount > 1) filterExcess += 0.08 * Math.min(8, mediaClipCount - 1);
  if (hasAlphaOrBlend) filterExcess += 0.35;
  if (hasTransition) filterExcess += 0.45;
  if (hasAnimated) filterExcess += 0.65;
  if (hasPerPixelAlpha) filterExcess += 0.5;
  if (hasReverseOrRamp) filterExcess += 0.5;
  if (maxSpeed > 1.25) filterExcess += Math.min(0.8, (maxSpeed - 1) * 0.25);
  if (heavyEffectCount > 0) filterExcess += Math.min(1.05, heavyEffectCount * 0.35);
  if (lightEffectCount > 0) filterExcess += Math.min(0.36, lightEffectCount * 0.12);
  if (hasColorSpacePass) filterExcess += 0.25;

  let chromeCaptionExcess = 0;
  if (hasVisibleCaptions(part, range, opts.fps, opts.sampleRate ?? 48_000)) {
    if (opts.captionRenderer === "chrome") chromeCaptionExcess += 0.75;
    else filterExcess += 0.2;
  }

  // On slow software encoding (Original quality x264), the encoder itself dominates CPU time
  // so filter-graph overhead adds a smaller relative share than on fast hardware encoders.
  const encoderScale = opts.best ? 0.45 : opts.encoder === "libx264" ? 0.65 : 1.0;
  return clamp(1 + filterExcess * encoderScale + chromeCaptionExcess, 1, 5);
}

interface TrackedSegment {
  duration: number;
  excess: number;
  isComplex: boolean;
  fraction: number;
  excluded: boolean;
  completed: boolean;
  startedAtMs?: number;
}

interface ProgressSample {
  atMs: number;
  doneRaw: number;
  doneExcess: number;
}

export class RenderEtaEstimator {
  private readonly segments = new Map<number, TrackedSegment>();
  private readonly concurrency: number;
  private readonly now: () => number;

  private totalRaw = 0;
  private totalExcess = 0;
  private doneRaw = 0;
  private doneExcess = 0;
  private activeCount = 0;
  private completedCount = 0;

  private firstStartMs?: number;
  private kappa = 1;
  private plainCount = 0;
  private plainDurationSum = 0;
  private plainWallSum = 0;
  private complexCount = 0;
  private complexDurationSum = 0;
  private complexWallSum = 0;
  private complexExcessDurationSum = 0;

  private readonly samples: ProgressSample[] = [];
  private smoothedSeconds?: number;
  private lastEstimateMs?: number;

  constructor(items: readonly SegmentWorkItem[], concurrency = 1, now: () => number = () => performance.now()) {
    this.concurrency = Math.max(1, concurrency);
    this.now = now;
    for (const item of items) {
      if (!(item.duration > 0)) continue;
      const complexity = clamp(item.complexity, 1, 5);
      const excess = complexity - 1;
      this.segments.set(item.index, {
        duration: item.duration,
        excess,
        isComplex: excess > 0.15,
        fraction: 0,
        excluded: false,
        completed: false,
      });
      this.totalRaw += item.duration;
      this.totalExcess += item.duration * excess;
      this.activeCount++;
    }
  }

  /** Record when a segment actually begins encoding. */
  markStarted(index: number): void {
    const seg = this.segments.get(index);
    if (!seg || seg.excluded || seg.completed) return;
    const t = this.now();
    this.firstStartMs ??= t;
    seg.startedAtMs = t;
  }

  /**
   * Exclude a segment that turned out to be cached mid-run (e.g. filled concurrently by playback)
   * so it contributes neither fake encoding speed nor remaining work.
   */
  markCachedMidRun(index: number): number | undefined {
    const seg = this.segments.get(index);
    if (!seg || seg.excluded) return this.estimate();
    const prevRemWork = Math.max(0, this.totalRaw - this.doneRaw) + this.kappa * Math.max(0, this.totalExcess - this.doneExcess);
    if (!seg.completed) this.activeCount = Math.max(0, this.activeCount - 1);
    else this.completedCount = Math.max(0, this.completedCount - 1);
    this.totalRaw = Math.max(0, this.totalRaw - seg.duration);
    this.totalExcess = Math.max(0, this.totalExcess - seg.duration * seg.excess);
    this.doneRaw = Math.max(0, this.doneRaw - seg.duration * seg.fraction);
    this.doneExcess = Math.max(0, this.doneExcess - seg.duration * seg.excess * seg.fraction);
    seg.excluded = true;
    seg.fraction = 1;
    seg.completed = true;
    // Drop the skipped segment's share from the smoothed estimate immediately so we don't keep counting removed work.
    if (this.smoothedSeconds !== undefined && prevRemWork > 0) {
      const nextRemWork = Math.max(0, this.totalRaw - this.doneRaw) + this.kappa * Math.max(0, this.totalExcess - this.doneExcess);
      this.smoothedSeconds = nextRemWork > 0 ? this.smoothedSeconds * (nextRemWork / prevRemWork) : undefined;
    }
    return this.estimate();
  }

  /** Update a segment's completion fraction in [0, 1] and return the current ETA in seconds. */
  update(index: number, fraction: number): number | undefined {
    const seg = this.segments.get(index);
    if (!seg || seg.excluded || seg.completed) return this.estimate();
    const clamped = clamp(fraction, seg.fraction, 1);
    const t = this.now();
    if (clamped > 0) {
      this.firstStartMs ??= t;
      seg.startedAtMs ??= t;
    }
    const delta = clamped - seg.fraction;
    if (delta > 0) {
      seg.fraction = clamped;
      this.doneRaw += seg.duration * delta;
      this.doneExcess += seg.duration * seg.excess * delta;
    }
    return this.estimate(t);
  }

  /** The sections in one encoder pass share a finish time and have no individual timings. */
  completeBatch(indices: readonly number[]): number | undefined {
    const t = this.now();
    for (const index of indices) this.finishSegment(index, t, false);
    return this.estimate(t);
  }

  complete(index: number, calibrate = true): number | undefined {
    const t = this.now();
    this.finishSegment(index, t, calibrate);
    return this.estimate(t);
  }

  private finishSegment(index: number, t: number, calibrate: boolean): void {
    const seg = this.segments.get(index);
    if (!seg || seg.excluded || seg.completed) return;
    this.firstStartMs ??= t;
    const delta = 1 - seg.fraction;
    if (delta > 0) {
      this.doneRaw += seg.duration * delta;
      this.doneExcess += seg.duration * seg.excess * delta;
    }
    seg.fraction = 1;
    seg.completed = true;
    this.activeCount = Math.max(0, this.activeCount - 1);
    this.completedCount++;

    if (calibrate && seg.startedAtMs !== undefined) {
      const wallSec = (t - seg.startedAtMs) / 1000;
      if (wallSec >= 0.05) {
        if (seg.isComplex) {
          this.complexCount++;
          this.complexDurationSum += seg.duration;
          this.complexWallSum += wallSec;
          this.complexExcessDurationSum += seg.duration * seg.excess;
        } else {
          this.plainCount++;
          this.plainDurationSum += seg.duration;
          this.plainWallSum += wallSec;
        }
        this.recalibrate();
      }
    }
  }

  /** Current calibrated complexity-excess scale factor (exposed for tests and diagnostics). */
  get complexityScale(): number {
    return this.kappa;
  }

  private recalibrate(): void {
    if (this.plainCount < 1 || this.complexCount < 1) return;
    if (this.plainDurationSum <= 0 || this.complexDurationSum <= 0) return;
    const plainRate = this.plainWallSum / this.plainDurationSum;
    const complexRate = this.complexWallSum / this.complexDurationSum;
    const avgExcess = this.complexExcessDurationSum / this.complexDurationSum;
    if (plainRate <= 0 || avgExcess <= 0.05) return;
    const empirical = clamp((complexRate / plainRate - 1) / avgExcess, 0.1, 3.0);
    const n = Math.min(this.plainCount, this.complexCount);
    this.kappa = (CALIBRATION_PRIOR_WEIGHT * 1.0 + n * empirical) / (CALIBRATION_PRIOR_WEIGHT + n);
  }

  private recordSample(atMs: number): void {
    const last = this.samples.at(-1);
    if (!last || atMs - last.atMs >= RECENT_SAMPLE_INTERVAL_MS) {
      this.samples.push({ atMs, doneRaw: this.doneRaw, doneExcess: this.doneExcess });
    }
    const cutoff = atMs - LONG_PACE_WINDOW_SEC * 1000;
    while (this.samples.length > 2 && this.samples[1]!.atMs < cutoff) {
      this.samples.shift();
    }
  }

  /** Compute the current smoothed remaining time in whole seconds, or undefined when not ready / finished. */
  estimate(nowMs = this.now()): number | undefined {
    const remRaw = Math.max(0, this.totalRaw - this.doneRaw);
    const remExcess = Math.max(0, this.totalExcess - this.doneExcess);
    if (this.firstStartMs === undefined || this.totalRaw <= 0 || remRaw <= 1e-6 || this.activeCount === 0) {
      return undefined;
    }

    const elapsedSec = (nowMs - this.firstStartMs) / 1000;
    if (elapsedSec > 0) this.recordSample(nowMs);

    const doneFraction = this.doneRaw / this.totalRaw;
    if (
      elapsedSec < MIN_ELAPSED_SECONDS ||
      (this.completedCount < 1 && (doneFraction < MIN_DONE_FRACTION || this.doneRaw < MIN_DONE_SECONDS))
    ) {
      return undefined;
    }

    const doneWork = this.doneRaw + this.kappa * this.doneExcess;
    const remWork = remRaw + this.kappa * remExcess;
    if (doneWork <= 0 || remWork <= 0) return undefined;

    const overallRate = doneWork / elapsedSec;
    let rate = overallRate;

    // A slow section is more representative of the next minute than of the next half-hour.
    const overallRemaining = remWork / overallRate;
    const paceWindowSec = clamp(overallRemaining * 0.15, SHORT_PACE_WINDOW_SEC, LONG_PACE_WINDOW_SEC);
    const ref = this.findWindowSample(nowMs, paceWindowSec);
    if (ref) {
      const windowSec = (nowMs - ref.atMs) / 1000;
      const deltaWork = (this.doneRaw - ref.doneRaw) + this.kappa * (this.doneExcess - ref.doneExcess);
      if (windowSec >= RECENT_MIN_WINDOW_SEC && deltaWork >= 0) {
        const recentRate = deltaWork / windowSec;
        const recentWeight = clamp(
          MAX_RECENT_WEIGHT * ((windowSec - RECENT_MIN_WINDOW_SEC) / (paceWindowSec - RECENT_MIN_WINDOW_SEC)),
          0,
          MAX_RECENT_WEIGHT,
        );
        rate = (1 - recentWeight) * overallRate + recentWeight * recentRate;
      }
    }

    if (!(rate > 0)) return undefined;
    let rawRemaining = remWork / rate;

    // When only <= concurrency segments remain, do not predict finishing earlier than
    // the slowest currently-encoding segment on its own pace.
    if (this.activeCount <= this.concurrency) {
      for (const seg of this.segments.values()) {
        if (seg.excluded || seg.completed || seg.startedAtMs === undefined) continue;
        if (seg.fraction < 0.15 || seg.fraction >= 1) continue;
        const segElapsed = (nowMs - seg.startedAtMs) / 1000;
        if (segElapsed >= 2) {
          const segRemaining = segElapsed * (1 - seg.fraction) / seg.fraction;
          if (segRemaining > rawRemaining) rawRemaining = segRemaining;
        }
      }
    }

    if (this.smoothedSeconds === undefined || this.lastEstimateMs === undefined) {
      this.smoothedSeconds = rawRemaining;
    } else {
      const dt = Math.max(0, (nowMs - this.lastEstimateMs) / 1000);
      const predicted = Math.max(0, this.smoothedSeconds - dt);
      // Correct the predicted finish gradually. Only elapsed time gives a new observation weight,
      // so several workers reporting together cannot amplify a short burst.
      // Near the final minute, or while the initial pace is still settling, adapt more quickly.
      const horizon = Math.max(predicted, rawRemaining);
      const smoothingSec = clamp(Math.min(elapsedSec, (horizon - 60) * 0.1), MIN_SMOOTH_SEC, MAX_SMOOTH_SEC);
      const alpha = -Math.expm1(-dt / smoothingSec);
      this.smoothedSeconds = predicted + alpha * (rawRemaining - predicted);
    }
    this.lastEstimateMs = nowMs;

    return Math.max(1, Math.round(this.smoothedSeconds));
  }

  private findWindowSample(nowMs: number, paceWindowSec: number): ProgressSample | undefined {
    if (this.samples.length < 2) return undefined;
    const minCutoff = nowMs - paceWindowSec * 1000;
    let best: ProgressSample | undefined;
    for (const sample of this.samples) {
      if (sample.atMs >= minCutoff) {
        best = sample;
        break;
      }
    }
    if (!best) best = this.samples[0];
    return best && nowMs - best.atMs >= RECENT_MIN_WINDOW_SEC * 1000 ? best : undefined;
  }
}
