/**
 * Content-addressed segment cache keying and external LUT fingerprinting.
 */
import { createHash } from "node:crypto";
import { statSync } from "node:fs";
import path from "node:path";
import { mediaSourceWindow, pictureOrder, previewPixelHeight, sha256, SOURCE_PREVIEW_SECONDS, stableStringify } from "@scarlet/timeline";
import type { Clip, MediaAsset, Project, Timeline, TimeRange, Track, TransitionPlan } from "@scarlet/timeline";
import { audioEffectDelay, effectKind, hasPixelSizedEffect, hasRevisedSound, resolveLutFile } from "./effects.js";
import { captionCues } from "./captionCues.js";
import { captionRendererKind } from "./chromeCaptions.js";
import { resolveFontFile, resolveWebFontFile, type CaptionFontWeight, type FontOptions } from "./fonts.js";
import { clipSoundContext, delayedMixClock, samplePlacement, sectionSoundKey, sourceSampleOverride, usesRampAudio } from "./masterSound.js";
import { toneMapRevision } from "./hdr.js";
import { renderSourceHash } from "./graphicKey.js";
import { clipLogConversion, LOG_CONVERSION_REVISION } from "./logConversion.js";
import { fnum } from "./exec.js";
import { FRAME_CLOCKED, clipPlacement, endsJustPastFrame, endsWithinFrameSlack, fillsFrames, hasAnimatedTransform, holdsFrame, holdsSample, needsTrimTail, previewCopyHeight, proxyHeightForClip, usesExtendedMotion, videoClockStart, wholeFrameShift } from "./graphTransform.js";
import { sectionPictureClock } from "./graphOptimize.js";
import { isMovingAsset, isStillAsset } from "./probe.js";
import { outputSize, type RenderQuality } from "./render.js";
import { motionsIn, planTransitions, type TransitionMotion } from "./transitions.js";

export const RENDER_REVISION = 5;
export const PROXY_CLOCK_REVISION = 3;
export const DELIVERY_AUDIO_REVISION = 7;
/** Historical source fingerprints used only to verify interrupted jobs before rendering them again. */
export type PreviousMix = 4 | 5 | "5-before-clock";
export const TRANSITION_RENDER_REVISION = 3;
export const SMOOTH_TRANSFORM_REVISION = 1;
export const CAPTION_RENDER_REVISION = 1;
export const MOTION_TRANSFORM_REVISION = 2;

export interface SegmentKeyOptions {
  quality: RenderQuality;
  /** Preview canvas height actually used. */
  height?: number;
  encoder?: string;
  pictureOnly?: boolean;
  /** Reconstruct the source fingerprint of a job interrupted before the section mix upgrade. Never used to reuse bytes. */
  previousMix?: PreviousMix;
  /** Only for verifying sources of interrupted jobs from before fractional placement was corrected. */
  previousPlacement?: boolean;
  /** Only for verifying sources of interrupted jobs from before overlay end windows became half-open. */
  previousOverlayEnd?: boolean;
  /** Verify a queued job from before the native worker and animation clock correction. */
  previousPictureClock?: boolean;
  /** Verify a queued job from before the last picture was held through a fractional cut. */
  previousTrimTail?: boolean;
  /** A whole program is split into picture sections after this fingerprint is taken. */
  assembled?: boolean;
  /** Verify interrupted jobs from before ramp audio was aligned by sample. */
  previousRampAudio?: boolean;
  /** Keep proxy-eligible previews separate from renders which require original pictures. */
  allowProxy?: boolean;
  /** Caption renderer used for caption tracks in this segment. */
  captionRenderer?: "chrome" | "drawtext";
}

export interface SegmentInfo {
  range: TimeRange;
  key: string;
  file: string;
  /** True when the segment was already in the cache. */
  cached: boolean;
  /** Where it is kept when Chrome was to draw its captions and FFmpeg's text drew them: a drawtext render's place. */
  drawtext?: { key: string; file: string };
}

/** Old cache entries did not record whether the graph selected a proxy. Only
 * version windows where it could have selected one with a different origin. */
export function usesRevisedProxyClock(project: Project, timeline: Timeline, range: TimeRange, height?: number,
  assets = new Map(project.media.map(asset => [asset.id, asset]))): boolean {
  const size = outputSize(project.settings, "preview", height);
  return timeline.tracks.some(track => track.kind === "video" && !track.hidden && track.clips.some(clip => {
    if (clip.kind !== "media" || clip.enabled === false) return false;
    // Those renderers always read the original for these layers. Their cached pictures
    // cannot have the old proxy timing error, even though they can use a copy today.
    if (clip.effects.length || clip.freezeFrame || clip.transform?.borderWidth || clip.transform?.shadow) return false;
    const asset = assets.get(clip.mediaId);
    if (!asset || asset.hasAlpha !== false || !asset.fps || !asset.height || !isMovingAsset(asset)) return false;
    const placement = clipPlacement(clip, range, 0.5 / project.settings.fps);
    if (!placement) return false;
    const needed = proxyHeightForClip(clip, asset, size.width, size.height, track.effects);
    // A moving preview may stretch a whole copy a little (`previewCopyHeight`), never a short one.
    if (needed === undefined || previewCopyHeight(needed) > previewPixelHeight(asset, 720)) return false;
    // Stored absolute PTS alone cannot rule out leading audio in an older file.
    if (asset.previewClock?.videoStart !== 0) return true;
    const framesPerChunk = asset.fps * SOURCE_PREVIEW_SECONDS;
    const sourceEnd = clip.sourceIn + (placement.local0 + placement.vis) * clip.speed;
    return asset.previewClock.startPts === 0 && needed <= previewPixelHeight(asset, 480) &&
      Math.abs(framesPerChunk - Math.round(framesPerChunk)) > 1e-6 && sourceEnd > SOURCE_PREVIEW_SECONDS;
  }));
}

function mediaFingerprint(asset: MediaAsset | undefined, format: SegmentKeyOptions) {
  if (!asset) return null;
  // Prefer the content hash; fall back to the path (then edits in place go unnoticed).
  const hash = renderSourceHash(asset);
  return {
    hash: hash ?? null,
    path: hash ? undefined : asset.path,
    kind: asset.kind,
    hasAudio: format.pictureOnly ? undefined : asset.hasAudio,
    ...(format.pictureOnly || asset.audioTrack === undefined ? {} : { audioTrack: asset.audioTrack }),
    sourceAlpha: format.pictureOnly || format.allowProxy ? asset.hasAlpha : undefined,
    proxyGeometry: format.allowProxy ? [asset.width, asset.height, asset.fps, asset.previewClock] : undefined,
    // An HDR source depends on the colour conversion revision. Absent for every other source, so their keys stay as they were.
    sdr: asset.color?.hdr ? toneMapRevision(asset.color.hdr) : undefined,
    sdrLook: asset.color?.hdr ? asset.color.sdrLook : undefined,
  };
}

/** Fingerprint times at the precision passed to FFmpeg. Include sample offsets
 * separately: adelay rounds to samples before formatting its argument. */
function segmentClip(clip: Clip, range: TimeRange, media: Map<string, MediaAsset>, settings: Project["settings"], track: Pick<Track, "kind" | "hidden" | "muted" | "effects">, format: SegmentKeyOptions,
  motions?: readonly TransitionMotion[], chromeCaptions = false) {
  const samples = clip.kind === "media" && !format.pictureOnly && !format.previousMix
    ? samplePlacement(clip, range, settings.sampleRate) : undefined;
  const p = clipPlacement(clip, range, 0.5 / settings.sampleRate) ?? samples;
  if (!p) return undefined;
  const audio = format.previousMix ? p : samples;
  // A transition's movement in this section, on the section's own clock. Absent for every clip none moves, so their
  // part of the key is as it was.
  // Two movements were drawn wrong, and saying so on them sets just their sections apart from the ones cached then,
  // with every other transition's as they were. A dip that began before its section moved its footage or colour a
  // tick early from there to the section's end, which on a clock that counts frames is a frame, with nothing on the
  // last one. A luma matte pack made a see-through picture solid inside its matte, and where the join was inside
  // the section it gave the clip after the join the wrong matte.
  const moving = motionsIn(motions, range.start, range.end).map(m => ({ ...m, start: fnum(m.start), end: fnum(m.end),
    ...(m.type === "dip" && Number(fnum(m.start)) < 0 && (clip.kind === "media" || clip.kind === "color") ? { wholeTicks: true } : {}),
    ...(m.type === "pack" && m.packMode === "luma" && m.role === "in" && clip.kind === "media" ? { ownMatte: true } : {}) }));
  const motion = moving.length ? moving : undefined;
  const source = clip.kind === "media" ? media.get(clip.mediaId) : undefined;
  const still = !!source && isStillAsset(source);
  const freeze = clip.kind === "media" && Boolean(clip.freezeFrame);
  const win = clip.kind === "media" ? mediaSourceWindow(clip, p.local0, p.vis) : undefined;
  const audioWin = clip.kind === "media" && audio ? mediaSourceWindow(clip, audio.local0, audio.vis) : undefined;
  // As the graph places it: a clip is in a section for a frame of its picture or, with less than that, for a sample
  // of sound that is heard, from a file that has some.
  const heard = clip.kind === "media" && !freeze && !format.pictureOnly && !track.muted && clip.volume > 0 && !!source && !still &&
    (source.kind === "audio" || source.hasAudio !== false) && !!audioWin && holdsSample(audioWin.duration, settings.sampleRate);
  if (track.kind !== "audio" && !holdsFrame(p, settings.fps, still || freeze) && !heard) return undefined;
  const { id: _id, label: _label, timelineIn, ...rest } = clip;
  const placement = { start: fnum(p.pos), end: fnum(p.pos + p.vis), duration: fnum(p.vis) };
  if (rest.kind !== "media") {
    const { timelineOut: _out, ...visual } = rest;
    if (visual.kind === "caption" && chromeCaptions) {
      const words = visual.words?.filter(w => w.end >= range.start - 0.5 && w.start <= range.end + 0.5)
        .map(w => ({ text: w.text, start: fnum(w.start - range.start), end: fnum(w.end - range.start) }));
      return { ...visual, ...(words ? { words } : {}), local0: fnum(p.local0), clipDur: fnum(p.clipDur), placement, motion };
    }
    // Drawtext draws the whole caption in one colour. Its picture is independent of word times,
    // which move with the caption when a cut earlier in the video shifts this section.
    if (format.pictureOnly && visual.kind === "caption") return { ...visual, words: undefined, placement, motion };
    const endSlack = (!format.previousMix && !format.previousPlacement && !format.previousOverlayEnd &&
      visual.kind === "color" && !track.hidden && endsWithinFrameSlack(p, settings.fps)) || undefined;
    return { ...visual, placement, motion, ...(endSlack ? { endSlack } : {}) };
  }
  // The transition into a clip is drawn from `motion`, where it shows; elsewhere it changes nothing.
  delete (rest as Partial<typeof rest> & { transitionIn?: unknown }).transitionIn;
  const asset = media.get(rest.mediaId);
  const mergedEffects = track.effects?.length ? [...rest.effects, ...track.effects] : rest.effects;
  // Footage off the project's frames is drawn filled to them. Saying so here sets its sections apart from the ones
  // cached before it was, and leaves every other clip's part of the key as it has been.
  const frameFill = (track.kind === "video" && !track.hidden && !!asset && fillsFrames(rest, asset, settings.fps)) || undefined;
  // A sound an effect plays late used to end that much early in each section. Saying so sets these sections apart
  // from the ones cached then, and leaves every other clip's part of the key as it has been. Played backwards or at
  // a ramped speed it then ran that much past its clip's end, so those sections are set apart once more.
  const lateTail = heard && audioEffectDelay(mergedEffects) > 0 ? (rest.reverse || rest.speedKeyframes?.length ? 2 : true) : undefined;
  // A limiter and a pan (`hasRevisedSound`), on the clip or its track.
  const soundContext = heard && audio && format.previousMix !== 4 ? clipSoundContext(audio, mergedEffects, settings.sampleRate) : undefined;
  // Moving a clip and its window together can still change their relative position by one sample.
  // Keep the picture reusable and distinguish just the samples that are actually played.
  const moved = audio && (Math.abs(audio.local0 - p.local0) > 1e-9 || Math.abs(audio.pos - p.pos) > 1e-9 ||
    Math.abs(audio.vis - p.vis) > 1e-9 || (rest.audioFadeOut && Math.abs(audio.clipDur - p.clipDur) > 1e-9));
  const sourceSample = heard && audio && clip.kind === "media" && !format.previousMix
    ? sourceSampleOverride(clip, audio, settings.sampleRate) : undefined;
  const sampleWindow = heard && (moved || sourceSample !== undefined) && audio && audioWin ? {
    sourceSample,
    start: fnum(audioWin.start), length: Math.round(audio.vis * settings.sampleRate),
    delay: Math.round(audio.pos * settings.sampleRate),
    local: rest.audioFadeIn || rest.audioFadeOut || rest.volumeKeyframes?.length || rest.speedKeyframes?.length ? fnum(audio.local0) : undefined,
    duration: rest.audioFadeOut ? fnum(audio.clipDur) : undefined,
  } : undefined;
  const rampAudio = (heard && !format.previousMix && !format.previousRampAudio && usesRampAudio(rest)) || undefined;
  const revisedSound = (heard && hasRevisedSound(mergedEffects)) || undefined;
  // A track's blur, grain or sharpening was drawn on a preview's small copy of the footage, several times too strong.
  // Previews that may read a copy are set apart from the ones cached then; the footage itself is read for them now.
  const fullPicture = (format.allowProxy && track.kind === "video" && !track.hidden && hasPixelSizedEffect(track.effects)) || undefined;
  // Animated transforms render with subpixel `perspective` instead of integer `scale:eval=frame` + `overlay`.
  // Tagging only clips that actually animate invalidates previously cached shaky segments without disturbing others.
  // Clips using animated crop/rotation, masks, or extended easing use MOTION_TRANSFORM_REVISION so old cached renders never collide.
  const smoothTransform = track.kind === "video" && !track.hidden
    ? (usesExtendedMotion(rest) ? MOTION_TRANSFORM_REVISION : hasAnimatedTransform(rest) ? SMOOTH_TRANSFORM_REVISION : undefined)
    : undefined;
  // A take on a clock that counts frames, moved onto the section's clock, landed a frame early at about every third
  // place it could start, with nothing on its last frame: a take from a file with such a clock (`FRAME_CLOCKED`), and
  // an animated or speed-ramped take of any file, which is put on the project's frames before it is moved. Such takes
  // are set apart from the ones cached then. One that starts with its section and has no clock of its own to keep was
  // not moved, and is left, as is a held frame, which was already moved by whole ticks.
  const pictureClock = clip.kind === "media" && !format.previousMix && track.kind === "video" && !track.hidden
    ? sectionPictureClock(clip, asset, p, settings.fps, track.effects) ??
      (format.previousPlacement ? undefined : wholeFrameShift(clip, asset, p, settings.fps)) : undefined;
  const videoStart = videoClockStart(rest, p.local0, track.effects);
  const countsFrames = track.kind === "video" && !track.hidden && !!asset && isMovingAsset(asset) && !freeze &&
    (FRAME_CLOCKED.test(asset.path) || smoothTransform !== undefined || !!rest.speedKeyframes?.length);
  // The full job is keyed before splitting. A later section can enter the
  // clip partway through a tick even when the full job begins on a tick.
  const usesClipClock = countsFrames && (videoStart > 0 ||
    (format.assembled && videoClockStart(rest, 1, track.effects) > 0));
  const frameClock = usesClipClock && !format.previousPictureClock && !format.previousMix &&
    !format.previousPlacement && !format.previousOverlayEnd ? "whole-tick-return" :
    (countsFrames && (Number(fnum(p.pos - videoStart)) !== 0 || videoStart > 0 ||
      // Read from before its file's first picture, a take is moved to where that picture is.
      (!rest.reverse && !rest.speedKeyframes?.length && (asset.previewClock?.videoStart ?? 0) > win!.start))) || undefined;
  // Footage put on the project's frames (filled, or drawn with a smooth transform) ended on the frame nearest its end,
  // so a take that ran less than half a frame into its last frame had nothing there and the frame showed what was under
  // it. The sections where a take ends so are set apart from the ones cached then; every other clip's key is as it was.
  const lastFrame = (track.kind === "video" && !track.hidden && !!asset && isMovingAsset(asset) && !freeze &&
    (frameFill || smoothTransform !== undefined) && endsJustPastFrame(p, settings.fps)) || undefined;
  // Unfilled overlays (such as a camera inset at project fps) used to keep their raw end without `- FRAME_SLACK`,
  // and filled ones used an inclusive `between`, leaving a layer drawn for one extra frame when its end landed
  // inside `FRAME_SLACK` past a frame tick. Set only those affected sections apart from previously cached renders.
  const endSlack = (!format.previousMix && !format.previousPlacement && !format.previousOverlayEnd &&
    track.kind === "video" && !track.hidden && endsWithinFrameSlack(p, settings.fps)) || undefined;
  const trimTail = (!format.previousTrimTail && track.kind === "video" && !track.hidden &&
    clip.kind === "media" && needsTrimTail(clip, asset, p, win!, settings.fps)) || undefined;
  // Camera Log footage converted to ordinary colour (`clipLogConversion`): the conversion and its maths' revision.
  // Absent for every other clip, so their keys stay as they were.
  const conversion = track.kind === "video" && !track.hidden && !!asset && isMovingAsset(asset) ? clipLogConversion(asset.color, mergedEffects) : undefined;
  const fromLog = conversion && { ...conversion, revision: LOG_CONVERSION_REVISION };
  if (!renderSourceHash(asset) || mergedEffects.some(effect => effect.enabled && effect.type === "lut")) {
    // Pending/legacy sources and external LUTs retain the old placement-sensitive identity.
    return { ...rest, timelineIn, range, media: mediaFingerprint(asset, format), pictureClock, frameFill, lastFrame, endSlack, trimTail, lateTail, rampAudio, revisedSound, soundContext, sampleWindow, fullPicture, frameClock, motion, smoothTransform, fromLog };
  }
  const { sourceIn, sourceOut: _out, ...input } = rest;
  const audioStart = rest.audioFadeIn || rest.audioFadeOut || rest.volumeKeyframes?.length ? p.local0 : 0;
  // Two parts of a ramp can cover the same source span at different speeds along the way.
  // Both picture and sound use the speed curve on the clip's own clock.
  const rampStart = format.previousMix !== 4 && !freeze && rest.speedKeyframes?.some((k, _, keys) => k.speed !== keys[0]!.speed) ? fnum(p.local0) : undefined;
  const fadeStart = (duration: number) => {
    const start = Math.max(0, p.clipDur - duration);
    return duration > 0 && start <= p.local0 + p.vis + 1 / settings.fps ? fnum(start) : undefined;
  };
  return { ...input, placement, media: mediaFingerprint(asset, format),
    seek: fnum(freeze ? sourceIn : win!.start), sourceDuration: fnum(freeze ? p.vis : win!.duration),
    videoStart: fnum(videoStart), audioStart: fnum(audioStart), rampStart, shift: fnum(p.pos - videoStart), delaySamples: format.pictureOnly ? undefined : Math.round(p.pos * settings.sampleRate),
    pictureClock, videoFadeStart: fadeStart(rest.videoFadeOut), audioFadeStart: fadeStart(rest.audioFadeOut), frameFill, lastFrame, endSlack, trimTail, lateTail, rampAudio, revisedSound, soundContext, sampleWindow, fullPicture, frameClock, motion, smoothTransform, fromLog };
}

/** Fingerprint the rendered window independently of its absolute timeline position. */
export function segmentKey(
  project: Project,
  timeline: Timeline,
  range: TimeRange,
  quality: RenderQuality | SegmentKeyOptions,
  media = new Map(project.media.map(asset => [asset.id, asset])),
  legacyTransitions = false,
): string {
  // As the graph draws it: transitions add layers around their joins and move the clips either side.
  const transitions = planTransitions(timeline, media, project.settings.fps);
  const format = typeof quality === "string" ? { quality } : quality;
  const key = plannedSegmentKey(project, transitions.timeline, range, format, media, transitions, legacyTransitions);
  // What the section plays: with effects on the whole mix, its sound also depends on the sound before it, and a
  // loudness on the whole video's (`renderSectionSound`). The encoded section itself is keyed without it.
  const sound = format.pictureOnly ? undefined : sectionSoundKey(project, timeline, range, media,
    format.previousMix ?? (format.previousRampAudio ? "before-ramp-audio" : undefined));
  return sound ? sha256(stableStringify([key, sound])) : key;
}

function plannedSegmentKey(project: Project, timeline: Timeline, range: TimeRange, o: SegmentKeyOptions,
  media: Map<string, MediaAsset>, transitions: TransitionPlan, legacyTransitions = false): string {
  const useChromeCaptions = (o.captionRenderer ?? captionRendererKind()) === "chrome";
  const tracks = timeline.tracks
    .map((t) => {
      // Hash in drawing order too, so a section encoded with a split background on top
      // misses the cache while unaffected sections keep their original keys.
      const clips = pictureOrder(t.clips).filter(c => c.enabled !== false)
        .map(c => segmentClip(c, range, media, project.settings, t, o,
          legacyTransitions && c.kind !== "media" ? undefined : transitions.motions.get(c.id), useChromeCaptions)).filter(c => c !== undefined);
      const trackEffects = t.effects?.length
        ? (o.pictureOnly ? t.effects.filter(e => effectKind(e.type) !== "audio") : t.effects)
        : [];
      return { kind: t.kind, muted: t.muted, hidden: t.hidden, captionStyle: t.captionStyle, ...(trackEffects.length ? { effects: trackEffects } : {}), clips };
    })
    .filter((t) => t.clips.length > 0);
  const hasVisibleCaption = tracks.some(track => track.kind === "caption" && !track.hidden && track.clips.length > 0);
  const masterAudioEffects = !o.pictureOnly && timeline.audioEffects?.length
    ? timeline.audioEffects.filter(e => e.enabled !== false && effectKind(e.type) === "audio")
    : [];
  // On an even-rounded canvas whose pixel aspect differs slightly from the project's (such as 406x720 or 304x540
  // for 9:16), clips now fit the project's aspect mapped onto the canvas instead of leaving a 2px edge sliver.
  // Tagging only those rounded-canvas renders expires their stale cache entries while keeping exact-aspect caches warm.
  const canvasSize = outputSize(project.settings, o.quality, o.height, o.height);
  const roundedCanvas = canvasSize.width * project.settings.height !== canvasSize.height * project.settings.width;
  return createHash("sha256").update(stableStringify({
    v: RENDER_REVISION,
    ...(roundedCanvas ? { projectAspectFit: 1 } : {}),
    captions: hasVisibleCaption && useChromeCaptions ? CAPTION_RENDER_REVISION : undefined,
    transitions: !legacyTransitions && tracks.some(track => track.clips.some(clip => clip.motion)) ? TRANSITION_RENDER_REVISION : undefined,
    proxyClock: o.allowProxy && o.quality === "preview" && usesRevisedProxyClock(project, timeline, range, o.height, media) ? PROXY_CLOCK_REVISION : undefined,
    pictureOnly: o.pictureOnly || undefined,
    allowProxy: o.allowProxy || undefined,
    settings: o.pictureOnly ? { width: project.settings.width, height: project.settings.height, fps: project.settings.fps } : project.settings,
    background: timeline.background,
    // Restyling captions leaves sections without a caption unchanged. Keep the original
    // style in the combined picture and sound keys used to verify interrupted jobs.
    captionStyle: o.pictureOnly && !hasVisibleCaption ? null : timeline.captionStyle ?? null,
    ...(masterAudioEffects.length ? { audioEffects: masterAudioEffects, mixClock: o.previousMix && o.previousMix !== 5 ? undefined : delayedMixClock(timeline, range, media) } : {}),
    // A limiter on the whole mix opened every section with a gap as long as its attack (`hasRevisedSound`).
    ...(hasRevisedSound(masterAudioEffects) ? { revisedSound: true } : {}),
    quality: o.quality,
    height: o.height ?? null,
    encoder: o.encoder ?? null,
    duration: fnum(range.end - range.start),
    tracks,
  })).digest("hex");
}

/** Plan and key preview and export pictures independently of audio cuts, gain, channel routing and fades. */
export function pictureTimeline(project: Project, timeline: Timeline): Timeline {
  const audioAssets = new Set(project.media.filter(asset => asset.kind === "audio").map(asset => asset.id));
  const tracks = timeline.tracks
    .filter(track => track.kind !== "audio" && !track.hidden)
    .map(track => {
      const clips = track.clips
        .filter(clip => clip.enabled !== false && (clip.kind !== "media" || !audioAssets.has(clip.mediaId)))
        .map(clip => clip.kind !== "media" ? clip : {
          ...clip, audioTrack: undefined, volume: 0, volumeKeyframes: undefined, audioFadeIn: 0, audioFadeOut: 0,
          effects: clip.effects.filter(effect => effectKind(effect.type) !== "audio"),
        });
      const effects = track.effects?.filter(effect => effectKind(effect.type) !== "audio");
      return { ...track, muted: false, ...(track.effects !== undefined ? { effects } : {}), clips };
    });
  return { ...timeline, audioEffects: undefined, tracks };
}

/** A LUT is an external file rather than an immutable media row. Include its current identity in cached pictures. */
export function lutFileStamps(timeline: Timeline, mediaRoot: string, lutRoots?: readonly string[]) {
  const names = new Set<string>();
  const collect = (effects: readonly { type: string; enabled?: boolean; params: Record<string, unknown> }[] | undefined) => {
    for (const effect of effects ?? []) {
      if (effect.type !== "lut" || effect.enabled === false) continue;
      const name = typeof effect.params.file === "string" ? effect.params.file : effect.params.path;
      if (typeof name === "string") names.add(name);
    }
  };
  for (const track of timeline.tracks) {
    collect(track.effects);
    for (const clip of track.clips) {
      if (clip.kind !== "media" || clip.enabled === false) continue;
      collect(clip.effects);
    }
  }
  return [...names].sort().map(name => {
    const file = resolveLutFile(name, mediaRoot, lutRoots);
    const info = file && statSync(file, { throwIfNoEntry: false });
    return [name, info ? [file, info.size, info.mtimeMs, info.ctimeMs] : null];
  });
}

/** The font file a caption's style finds for each renderer, and its identity, looked up once for a plan's sections. */
export type CaptionFonts = (style: { fontFamily: string; fontWeight?: CaptionFontWeight }, wide: boolean, renderer: "chrome" | "drawtext") => unknown;

export function captionFonts(opts: FontOptions = {}): CaptionFonts {
  const found = new Map<string, unknown>();
  return ({ fontFamily, fontWeight }, wide, renderer) => {
    const key = JSON.stringify([fontFamily, fontWeight, renderer === "drawtext" && wide, renderer]);
    if (!found.has(key)) {
      const file = renderer === "chrome" ? resolveWebFontFile(fontFamily, opts, fontWeight) : resolveFontFile(fontFamily, opts, wide, fontWeight)?.file;
      const info = file && statSync(file, { throwIfNoEntry: false });
      found.set(key, file ? [file, info ? [info.size, info.mtimeMs, info.ctimeMs] : null] : undefined);
    }
    return found.get(key);
  };
}

/** A face a caption asks for: its family and weight, and whether its words need a font with wide scripts (CJK, Thai). */
export interface CaptionFace {
  fontFamily: string;
  fontWeight?: CaptionFontWeight;
  wide: boolean;
}

/** The faces the visible captions in `range` ask for, each once. */
export function captionFaces(timeline: Timeline, range: TimeRange, settings: Project["settings"]): CaptionFace[] {
  const faces = new Map<string, CaptionFace>();
  for (const { style, wide } of captionCues({ timeline, range, fps: settings.fps, sampleRate: settings.sampleRate })) {
    const face = { fontFamily: style.fontFamily, fontWeight: style.fontWeight, wide };
    faces.set(JSON.stringify(face), face);
  }
  return [...faces.values()];
}

/**
 * The font files `faces` (`captionFaces`) are drawn in by `renderer`, and their identity: a style guide's or a
 * project's font can arrive after a section was cached. A face no font file is found for adds nothing.
 */
export function captionFontStamps(faces: readonly CaptionFace[], renderer: "chrome" | "drawtext", fonts: CaptionFonts): unknown[] {
  const stamps = new Map<string, unknown>();
  for (const face of faces) {
    const stamp = fonts(face, face.wide, renderer);
    if (stamp) stamps.set(stableStringify(stamp), stamp);
  }
  return [...stamps.keys()].sort().map(key => stamps.get(key));
}

export function segmentInfo(project: Project, timeline: Timeline, range: TimeRange, cacheDir: string, format: SegmentKeyOptions,
  mediaRoot: string, media: Map<string, MediaAsset>, transitions: TransitionPlan, lutRoots?: readonly string[], fonts = captionFonts()): SegmentInfo {
  const luts = lutFileStamps(timeline, mediaRoot, lutRoots);
  const renderer = format.captionRenderer ?? captionRendererKind();
  const faces = captionFaces(timeline, range, project.settings);
  const place = (captionRenderer: "chrome" | "drawtext") => {
    let key = plannedSegmentKey(project, timeline, range, { ...format, captionRenderer }, media, transitions);
    if (luts.length) key = sha256(stableStringify([key, luts]));
    // Only a section with captions in a font file found: every other key stays as it was.
    const fontFiles = captionFontStamps(faces, captionRenderer, fonts);
    if (fontFiles.length) key = sha256(stableStringify([key, fontFiles]));
    return { key, file: path.join(cacheDir, `${key}.mp4`) };
  };
  return { range, ...place(renderer), cached: false, ...(faces.length > 0 && renderer === "chrome" && { drawtext: place("drawtext") }) };
}
