/** One picture plan shared by the Metal and Direct3D renderers. No audio, file encoding or cache policy here. */
import { eased, parseColor, pictureOrder, planTransitions, type Effect, type MediaAsset, type MediaClip, type Project,
  type Timeline, type TransformKeyframe, type TransitionMotion } from "@scarlet/timeline";
import { resolveMediaFileAsync } from "./assetPath.js";
import { hasVisibleCaptions } from "./captionCues.js";
import { effectKind } from "./effects.js";
import { even, fnum } from "./exec.js";
import type { GraphOptions } from "./graph.js";
import { overlayWindow, sectionPictureClock } from "./graphOptimize.js";
import { clipPlacement, colorToRgba, fillsFrames, fittedLayerSize, hasAnimatedCrop, holdsFrame, pictureEase, previewCopyHeight, proxyHeightForClip,
  resolveTransform, roundedCanvasAspect, smoothWorkingSize, usesCanvasStage, wholeFrameShift, type AnimatedTransform,
  type FrameAspect } from "./graphTransform.js";
import { hexDump, isStillAsset, parseRate, plainStill, probeMedia, sampleAspectRatio, singleLayerHevc, storedAsShown,
  type FfprobeOutput, type ProbeResult } from "./probe.js";

export interface NativeLayer {
  path: string;
  /** Nearest PTS by default. With seek, advance step source pictures from the first PTS at or after time. */
  time: number;
  seek?: boolean;
  step?: number;
  /** A leading gap some platform decoders remove from movie timestamps. */
  sourceStart?: number;
  /** The source interval in the selected file. Check actual sample timestamps at the cut. */
  sourceIn?: number;
  sourceOut?: number;
  /** Destination pixels, then source texture coordinates. Both origins are top left. */
  x: number; y: number; w: number; h: number;
  sx: number; sy: number; sw: number; sh: number;
  opacity: number;
  radius: number;
  shadow: boolean;
  border?: number;
  borderRGBA?: [number, number, number, number];
  /** Horizontal and vertical offset, sigma in pixels, opacity and straight RGB. */
  shadowStyle?: [number, number, number, number, number, number, number];
}

export interface NativeRequest {
  width: number;
  height: number;
  fps: number;
  format: "jpeg" | "bgra";
  frames: NativeLayer[][];
  /** An exact-size AVC source exists. The worker checks each potential copy independently. */
  hasAvcSource?: boolean;
}

export interface NativePlanOptions extends Pick<GraphOptions, "mediaRoot" | "pictureSource" | "signal" | "transitions"> {
  start: number;
  count: number;
  width: number;
  height: number;
  format: NativeRequest["format"];
  /** A paused seek uses the source picture on screen at start. A playback section starts a new decode there. */
  singleFrame?: boolean;
  /** The first unsupported feature in this section. Never include media or project identifiers. */
  onFallback?: (reason: string) => void;
}

const clamp = (x: number) => Math.max(0, Math.min(1, x));
const precision = (n: number) => Number(fnum(n));
const overlayPixel = (n: number) => 2 * Math.floor(Math.trunc(n) / 2);
const changesPicture = (effect: Effect) => effect.enabled !== false && effectKind(effect.type) !== "audio";

/** Compute the segment and eased progress once for all properties, including the mask. */
function sampler(keys: TransformKeyframe[]) {
  const curve = keys.map(key => pictureEase(key.ease));
  const time = keys.map(key => precision(key.time));
  return (at: number) => {
    const next = time.findIndex(t => t > at);
    const i = next < 0 ? keys.length - 1 : Math.max(0, next - 1);
    const a = keys[i], b = next > 0 ? keys[next] : undefined;
    const duration = a && b ? precision(b.time - a.time) : 0;
    const mix = duration ? curve[i]!((at - time[i]!) / duration) : 0;
    return (get: (key: TransformKeyframe) => number, base: number) => {
      if (!a) return base;
      const start = get(a);
      return precision(start) + (b && mix ? precision(get(b) - start) * mix : 0);
    };
  };
}

/** Trim without moving what remains (animated crop, or a rectangular mask in canvas coordinates). */
function intersect(layer: NativeLayer, left: number, top: number, right: number, bottom: number) {
  const x = Math.max(left, layer.x), y = Math.max(top, layer.y);
  const w = Math.min(right, layer.x + layer.w) - x, h = Math.min(bottom, layer.y + layer.h) - y;
  if (w <= 0 || h <= 0) { layer.opacity = 0; return; }
  layer.sx += layer.sw * ((x - layer.x) / layer.w);
  layer.sy += layer.sh * ((y - layer.y) / layer.h);
  layer.sw = Math.min(1 - layer.sx, layer.sw * (w / layer.w));
  layer.sh = Math.min(1 - layer.sy, layer.sh * (h / layer.h));
  Object.assign(layer, { x, y, w, h });
}

function layout(tf: AnimatedTransform, clip: MediaClip, source: ProbeResult, W: number, H: number, aspect?: FrameAspect) {
  const base = tf.base;
  const keys = [...clip.keyframes ?? []].sort((a, b) => a.time - b.time);
  const poseAt = sampler(keys.filter(k => !k.mask || Object.keys(k.transform).length));
  const maskAt = sampler(keys.filter(k => k.mask));
  const animatedCrop = hasAnimatedCrop(tf);
  const smooth = usesCanvasStage(tf);
  const { width, height } = source;
  // The reference crop rounds the width and origin down to whole chroma samples before scaling.
  const [dx, dy] = /420/.test(source.pixFmt ?? "") ? [2, 2] : /422/.test(source.pixFmt ?? "") ? [2, 1] : [1, 1];
  const crop = (n: number, v: number, d: number) => d * Math.floor(n * precision(v) / d);
  const iw = animatedCrop ? width : crop(width, Math.max(.01, 1 - base.cropLeft - base.cropRight), dx);
  const ih = animatedCrop ? height : crop(height, Math.max(.01, 1 - base.cropTop - base.cropBottom), dy);
  if (!iw || !ih) return;
  const sx = animatedCrop ? 0 : Math.min(width - iw, crop(width, base.cropLeft, dx)) / width;
  const sy = animatedCrop ? 0 : Math.min(height - ih, crop(height, base.cropTop, dy)) / height;
  const working = smooth ? smoothWorkingSize(W, H, tf.maxScale, { width: iw, height: ih }) : { width: W, height: H, sRel: 1 };
  const border = base.borderWidth ? Math.max(1, Math.round(base.borderWidth * H / 1080)) : 0;
  const stroke = colorToRgba(base.borderColor ?? "#ffffff");
  const shadow = typeof base.shadow === "object" ? base.shadow : undefined;
  const tint = colorToRgba(shadow?.color ?? "#000000", [0, 0, 0]);
  const fitted = fittedLayerSize(iw, ih, working.width, working.height, smooth ? working.sRel : base.scale, aspect);
  return (at: number, opacity: number, moves: TransitionMotion[], time: number): NativeLayer => {
    const pose = poseAt(at);
    const value = (key: keyof TransformKeyframe["transform"]) =>
      pose(k => k.transform[key] ?? base[key], base[key]);
    const scale = smooth ? Math.max(.001, value("scale")) / working.sRel : 1;
    const w = fitted.w * scale * W / working.width, h = fitted.h * scale * H / working.height;
    let x = (W - w) / 2 + (smooth ? value("x") : precision(base.x)) * W;
    let y = (H - h) / 2 + (smooth ? value("y") : precision(base.y)) * H;
    // FFmpeg perspective maps integer pixel indices, while both GPUs interpolate
    // from pixel centers. Convert the half-texel difference through the zoom and
    // the intermediate working size before translating to output coordinates.
    if (smooth) {
      x += (1 - scale) * .5 * W / working.width;
      y += (1 - scale) * .5 * H / working.height;
    }
    for (const motion of moves) {
      if (time < motion.start || time >= motion.end) continue;
      const progress = eased("easeInOut", (time - motion.start) / (motion.end - motion.start));
      if (motion.type === "dissolve" && motion.role === "in") opacity *= progress;
      if (motion.type === "push") {
        const distance = (motion.role === "in" ? 1 : 0) - progress;
        if (motion.direction === "left" || motion.direction === "right") x += (motion.direction === "left" ? 1 : -1) * W * distance;
        else y += (motion.direction === "up" ? 1 : -1) * H * distance;
      }
    }
    // A border sits outside the image. The reference overlay snaps the outer origin to chroma pixels.
    const layer: NativeLayer = { path: source.path, time: 0,
      x: smooth ? x : overlayPixel(x - border) + border, y: smooth ? y : overlayPixel(y - border) + border,
      w, h, sx, sy, sw: iw / width, sh: ih / height, opacity, radius: 0, shadow: !!base.shadow };
    if (border) {
      layer.border = border;
      layer.borderRGBA = [stroke.r / 255, stroke.g / 255, stroke.b / 255, stroke.alpha];
    }
    if (shadow) layer.shadowStyle = [Math.round((shadow.offsetX ?? 0) * H / 1080), Math.round((shadow.offsetY ?? 10) * H / 1080),
      Math.max(.5, (shadow.blur ?? 18) * H / 1080), (shadow.opacity ?? .45) * tint.alpha, tint.r / 255, tint.g / 255, tint.b / 255];
    if (animatedCrop) intersect(layer, x + w * clamp(value("cropLeft")), y + h * clamp(value("cropTop")),
      x + w * (1 - clamp(value("cropRight"))), y + h * (1 - clamp(value("cropBottom"))));
    layer.radius = (base.cornerRadius ?? 0) * Math.min(layer.w, layer.h);
    if (clip.mask) {
      const mask = maskAt(at);
      const field = (key: "x" | "y" | "width" | "height", fallback: number) => {
        const def = clip.mask![key] ?? fallback;
        return mask(k => k.mask?.[key] ?? def, def);
      };
      const cx = field("x", .5) * W, cy = field("y", .5) * H;
      const rx = clamp(field("width", 1) / 2) * W, ry = clamp(field("height", 1) / 2) * H;
      intersect(layer, cx - rx, cy - ry, cx + rx, cy + ry);
    }
    return layer;
  };
}

async function picture(asset: MediaAsset, clip: MediaClip, opts: NativePlanOptions, from: number, duration: number, single: boolean) {
  const still = isStillAsset(asset);
  let proxy;
  if (opts.pictureSource && !still && !(single && clip.freezeFrame)) {
    const needed = proxyHeightForClip(clip, asset, opts.width, opts.height);
    if (needed !== undefined) {
      proxy = await opts.pictureSource(asset, from, from + duration, needed);
      const less = previewCopyHeight(needed);
      if (!proxy && !single && less < needed) proxy = await opts.pictureSource(asset, from, from + duration, less, true);
      if (proxy && (proxy.start > from + 1e-6 || (clip.freezeFrame && proxy.start !== 0))) proxy = undefined;
    }
  }
  const file = proxy?.file ?? await resolveMediaFileAsync(opts.mediaRoot, asset, opts.signal);
  if (!file || !(still ? /\.(png|jpe?g|bmp)$/i : /\.(mov|mp4|m4v)$/i).test(file)) return;
  const source = await probeMedia(file, { signal: opts.signal, imported: proxy ? undefined : asset })
    .catch(() => { opts.signal?.throwIfAborted(); return undefined; });
  if (!source || !source.width || !source.height || source.videoStreamCount !== 1 || still !== source.isStillImage ||
      source.color?.hdr || source.color?.log || source.displayMatrix || source.rotation) return;
  if (still) {
    if (!await plainStill(file, opts.signal).catch(() => { opts.signal?.throwIfAborted(); return false; })) return;
  } else {
    // The movie workers decode 4:2:0 SDR and, on Metal, ProRes 4444 with its alpha intact.
    const proRes = process.platform === "darwin" && source.videoCodec === "prores" &&
      (source.videoCodecTag === "ap4h" || source.videoCodecTag === "ap4x");
    const stream = (source.raw as FfprobeOutput).streams?.find(s => s.codec_type === "video");
    if (!stream || (stream.field_order && !["progressive", "unknown"].includes(stream.field_order)) ||
        (stream.color_space && stream.color_space !== "bt709") || (stream.color_range && stream.color_range !== "tv") ||
        source.color?.primaries || source.color?.transfer || source.color?.gamut || (asset.hasAlpha && !source.hasAlpha)) return;
    if (!proRes) {
      if (source.hasAlpha || source.pixFmt !== "yuv420p") return;
      if (source.videoCodec === "hevc") {
        if (!singleLayerHevc(hexDump(stream.extradata))) return;
      } else if (source.videoCodec !== "h264") return;
    }
    // A step counts source pictures, so don't guess their timing across variable-rate recordings.
    if (Math.abs(parseRate(stream.r_frame_rate) - source.fps) >= .001) return;
    if (!storedAsShown(source) || sampleAspectRatio(source) !== 1 || source.videoStart === undefined || source.videoStart < 0 ||
        source.videoStartPts === undefined || !(source.fps > 0 && source.fps < 500) || !source.videoTimeBase ||
        Math.abs(source.videoStart - source.videoStartPts * parseRate(source.videoTimeBase)) > 1e-6) return;
  }
  const end = source.videoDuration && source.videoDuration > 0 ? (source.videoStart ?? 0) + source.videoDuration : Infinity;
  return { source, offset: proxy?.start ?? 0, proxy: !!proxy, end };
}

/** Return nothing for the whole request when even one visible frame needs the reference compositor. */
export async function nativePlan(project: Project, timeline: Timeline, opts: NativePlanOptions): Promise<NativeRequest | undefined> {
  const { fps, sampleRate } = project.settings;
  const { start, count, format } = opts;
  const single = opts.singleFrame ?? count === 1;
  const fallback = (reason: string) => { opts.onFallback?.(reason); return undefined; };
  if (!Number.isSafeInteger(count) || count <= 0 || count > 4096 || (single && count !== 1) ||
      !Number.isFinite(start) || start < 0 || !Number.isFinite(fps) || fps <= 0 ||
      ![opts.width, opts.height].every(n => Number.isFinite(n) && n > 0 && n <= 8192)) return fallback("request bounds");
  const width = even(opts.width), height = even(opts.height);
  if (width * height > 36_000_000) return fallback("canvas size");
  const aspect = roundedCanvasAspect(width, height, project.settings);
  const range = { start, end: start + count / fps };
  const background = parseColor(timeline.background);
  if (!background || background.alpha !== 1 || !["black", "0x000000"].includes(background.color)) return fallback("background");
  if (hasVisibleCaptions(timeline, range, fps, sampleRate)) return fallback("captions");
  opts.signal?.throwIfAborted();
  const media = new Map(project.media.map(asset => [asset.id, asset]));
  const plan = opts.transitions ? { ...opts.transitions, timeline } : planTransitions(timeline, media, fps);
  const frames = Array.from({ length: count }, (): NativeLayer[] => []);
  const covered = new Uint8Array(count);
  let hasAvcSource = false;
  // Walk top down, so a genuine opaque cover can spare an entire 4K decode underneath it.
  for (const track of plan.timeline.tracks.toReversed()) {
    if (track.kind !== "video" || track.hidden) continue;
    for (const clip of pictureOrder(track.clips).toReversed()) {
      if (clip.enabled === false) continue;
      // A flash or imported overlay is drawn above the whole track. Its own
      // clip may be transparent, covered, or outside this half of the join.
      const moves = (plan.motions.get(clip.id) ?? []).filter(m => m.end > start && m.start < range.end);
      if (moves.some(m => m.type !== "dissolve" && m.type !== "push")) return fallback("transition");
      const p = clipPlacement(clip, range, .5 / sampleRate);
      if (!p || !holdsFrame(p, fps)) continue;
      const bounds = overlayWindow(p);
      const first = Math.max(0, Math.ceil(Number(bounds.start) * fps)), last = Math.min(count, Math.ceil(Number(bounds.end) * fps));
      if (last <= first || !covered.subarray(first, last).includes(0)) continue;
      if (plan.layers.has(clip.id) && !moves.length) return fallback("transition layer");
      if (clip.kind !== "media") return fallback("generated layer");
      const asset = media.get(clip.mediaId);
      if (!asset) return fallback("missing asset");
      if (asset.kind === "audio" || clip.opacity === 0) continue;
      const still = isStillAsset(asset), held = still || !!clip.freezeFrame;
      if (!holdsFrame(p, fps, held)) continue;
      if (clip.reverse || clip.speedKeyframes?.length) return fallback("reverse or speed ramp");
      if (clip.blendMode && clip.blendMode !== "normal") return fallback("blend mode");
      const effect = clip.effects.find(changesPicture) ?? track.effects?.find(changesPicture);
      if (effect) return fallback(effect.type === "spotBlur" ? "spotBlur" : "picture effect");
      if (asset.color?.hdr || asset.color?.log) return fallback("HDR or log");
      if (!still && !asset.fps) return fallback("unknown frame rate");
      const tf = resolveTransform(clip);
      const { base } = tf;
      if (base.flipX || base.flipY || base.rotation || tf.rotation ||
          (usesCanvasStage(tf) && (base.borderWidth || base.shadow)) ||
          (tf.mask && (clip.mask?.shape !== "rect" || tf.mask.invert || tf.mask.feather !== 0 || tf.mask.cornerRadius !== 0 ||
            base.cornerRadius || base.shadow))) return fallback("transform or mask");
      // A push moves the cropped canvas after an animated transform. Moving the underlying
      // image instead would reveal pixels that were clipped out of the shot.
      if (usesCanvasStage(tf) && moves.some(m => m.type === "push")) return fallback("transition");
      const rate = asset.fps ?? fps;
      const t = still ? 0 : clip.sourceIn + (held ? 0 : p.local0 * clip.speed);
      const hold = !single && !held && asset.kind === "graphic" && p.vis >= 4 / fps - 1e-8 &&
        asset.graphic?.holds?.some(h => h.end - h.start >= 4 / rate &&
          t >= (h.start <= 1e-6 ? 0 : h.start + 1 / rate + 1e-6) &&
          t + p.vis * clip.speed <= (asset.duration && h.end >= asset.duration - .5 / rate ? h.end + 1e-6 : h.end - 1 / rate - 1e-6));
      const clock = single || held || hold ? undefined : sectionPictureClock(clip, asset, p, fps, track.effects);
      const sourceAt = (origin: number) => single ? origin + Math.floor(Math.max(0, t - origin) * rate + 1e-7) / rate
        : clock ? clock.start / rate : t;
      let from = sourceAt(asset.previewClock?.videoStart ?? 0);
      const duration = held || hold ? Math.max(.5, 4 / rate) : clock ? (clock.end + 1 - clock.start) / rate : p.vis * clip.speed;
      let input = await picture(asset, clip, opts, from, duration, single);
      // A preview copy can end early. Its missing pictures say nothing about the original.
      const through = single || held || hold ? from : Math.min(clip.sourceOut, t + p.vis * clip.speed);
      if (input?.proxy && (from - input.offset >= input.end || through - input.offset > input.end + 1e-6)) {
        input = await picture(asset, clip, { ...opts, pictureSource: undefined }, from, duration, single);
      }
      if (!input) return fallback("source unavailable or unsupported");
      const { source, offset } = input;
      // An edit can outlast the file's picture track. A read starting past EOF
      // contributes no layer, including when it would have covered the canvas.
      if (from - offset >= input.end) {
        if (!single && !held && !hold && source.previewClock?.startPts === 0 && source.videoFrameCount &&
            Math.abs(input.end * source.fps - source.videoFrameCount) <= .001 && from - offset > input.end + 1e-6) continue;
        return fallback("source ends during playback");
      }
      if (!clock && !held && !hold && source.videoCodec === "h264" && source.width === width && source.height === height)
        hasAvcSource = true;
      // A translucent logo casts its own silhouette, not a rounded-rectangle shadow.
      if (source.hasAlpha && (base.shadow || (base.borderWidth && base.cornerRadius))) return fallback("alpha styling");
      const origin = source.videoStart ?? 0;
      if (origin) {
        if (t < origin || offset || clock) return fallback("source start");
        from = sourceAt(origin);
      }
      const draw = layout(tf, clip, source, width, height, aspect);
      if (!draw) return fallback("empty crop");
      const tick = parseRate(source.videoTimeBase);
      const seek = still ? 0 : Math.round(precision(Math.max(0, from - offset)) / tick) * tick;
      // A generated animation can end just before the edit. An ordinary
      // overlay passes through to the layer below at EOF. Do this before
      // marking coverage, even for opaque graphics. Compare source ticks
      // because the first sample can be rounded onto the seek timestamp.
      const firstSample = still ? 0 : Math.max(0, Math.ceil((seek - origin - tick / 2 - 1e-7) * source.fps));
      const available = !still && !clock && source.videoFrameCount
        ? source.videoFrameCount - firstSample : Infinity;
      // Animated clips resample before placement. A regular, retimed clip
      // resamples after placement, so its fractional phase matters. Cameras
      // measured just off the project rate use the graph’s one-time rounding.
      const looped = held || hold;
      const shift = looped ? Math.round(precision(p.pos) * fps)
        : usesCanvasStage(tf) ? Math.floor(p.pos * fps + .001)
        : fillsFrames(clip, asset, fps) ? wholeFrameShift(clip, asset, p, fps) ?? p.pos * fps
        : Math.round(p.pos * fps);
      // A loop is trimmed after fps, rounding its duration to whole canvas
      // ticks. A fractional overlay window can stay open past the loop's EOF.
      const end = looped ? Math.min(last, shift + Math.round(precision(p.vis) * fps)) : last;
      for (let i = first; i < end; i++) {
        if (covered[i]) continue;
        const elapsed = Math.max(0, i - shift) / fps;
        const local = looped ? Math.max(0, start + i / fps - clip.timelineIn) : p.local0 + elapsed;
        let opacity = clip.opacity;
        if (clip.videoFadeIn) opacity *= clamp(local / clip.videoFadeIn);
        if (clip.videoFadeOut) opacity *= clamp((p.clipDur - local) / clip.videoFadeOut);
        const layer = draw(local, opacity, moves, start + i / fps);
        if (layer.opacity <= 0) continue;
        if (clock) {
          // fps rounds each source PTS to the nearest canvas tick, taking the last one that maps to this tick.
          // A fade runs in clip time before the placement shift. Undo both
          // shifts to find the source tick, then respect the trim on both sides.
          let index: number;
          if (clock.origin !== undefined) {
            index = clock.origin + Math.ceil((i - clock.shift + .5) * rate / fps - 1e-7) - 1;
          } else {
            const phase = clock.clipOffset !== undefined
              ? clock.clipOffset + clock.segmentShift : clock.graphicOffset ?? clock.offset;
            index = Math.ceil(((i + .5) / fps - phase) * clip.speed * rate - 1e-7) - 1;
          }
          const sourceFrame = Math.max(clock.minStart ?? clock.origin ?? clock.start, Math.min(index, clock.end - 1));
          layer.time = Math.max(0, sourceFrame / rate - offset);
          // A read spanning EOF can need a final repeated picture for the fps filter.
          // Let that filter resolve its phase before starting any native work.
          if (layer.time >= input.end) return fallback("source ends during playback");
        } else if (!still) {
          layer.time = seek;
          if (origin) layer.sourceStart = origin;
          layer.seek = true;
          // Anchor once, then advance in source pictures. At a fractional local start,
          // moving to clip time and back in whole ticks can skip a frame and duplicate the last.
          layer.step = looped || single ? 0 : Math.max(0, Math.ceil((i - shift + .5) * clip.speed * rate / fps - 1e-7) - 1);
          if (layer.step >= available) {
            if (asset.kind === "graphic") continue;
            return fallback("source ends during playback");
          }
          // Even at a constant rate, a camera or animated overlay can have
          // rounded timestamps. Check the actual sample against the clip trim.
          if (!single && !held) {
            layer.sourceIn = Math.max(0, clip.sourceIn - offset);
            layer.sourceOut = clip.sourceOut - offset;
          }
          if (layer.step > 4096) return fallback("source step limit");
        }
        if (frames[i]!.length >= 64) return fallback("layer limit");
        frames[i]!.push(layer);
        if (!source.hasAlpha && layer.opacity === 1 && !layer.radius && layer.x <= 0 && layer.y <= 0 &&
            layer.x + layer.w >= width && layer.y + layer.h >= height) covered[i] = 1;
      }
    }
  }
  return { width, height, fps, format, frames: frames.map(frame => frame.reverse()), hasAvcSource };
}
