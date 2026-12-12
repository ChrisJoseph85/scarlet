/** Frame placement and style inheritance shared by both caption renderers and the picture cache. */
import { CaptionStyle as CaptionStyleSchema, type CaptionStyle, type Timeline, type TimeRange } from "@scarlet/timeline";
import { clipPlacement, holdsFrame } from "./graphTransform.js";

/** Scripts the fallback Latin fonts have no glyphs for. */
export const NEEDS_WIDE_FONT = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Thai}]/u;

export interface CaptionRange {
  timeline: Timeline;
  range: TimeRange;
  fps: number;
  sampleRate: number;
}

export function mergeCaptionStyle(
  ...layers: Array<Partial<CaptionStyle> | undefined>
): CaptionStyle {
  const merged: Record<string, unknown> = {};
  for (const layer of layers) {
    if (!layer) continue;
    for (const [k, v] of Object.entries(layer)) if (v !== undefined) merged[k] = v;
  }
  return CaptionStyleSchema.parse(merged);
}

/** Count unhidden caption tracks in drawing order, including tracks with no cue in this range. */
function* visibleClips({ timeline, range, fps, sampleRate }: CaptionRange) {
  let trackIndex = 0;
  for (const track of timeline.tracks) {
    if (track.kind !== "caption" || track.hidden) continue;
    for (const clip of track.clips) {
      if (clip.kind !== "caption" || clip.enabled === false) continue;
      const placement = clipPlacement(clip, range, 0.5 / sampleRate);
      if (placement && holdsFrame(placement, fps)) yield { trackIndex, track, clip, placement };
    }
    trackIndex++;
  }
}

/** Preflight stops at the first visible clip without parsing styles or looking up fonts. */
export function hasVisibleCaptions(timeline: Timeline, range: TimeRange, fps: number, sampleRate: number): boolean {
  return !visibleClips({ timeline, range, fps, sampleRate }).next().done;
}

export function* captionCues(opts: CaptionRange) {
  for (const { trackIndex, track, clip, placement } of visibleClips(opts)) {
    const style = mergeCaptionStyle(opts.timeline.captionStyle, track.captionStyle, clip.style);
    const text = style.uppercase ? clip.text.toUpperCase() : clip.text;
    yield { trackIndex, clip, placement, style, text, wide: NEEDS_WIDE_FONT.test(text) };
  }
}

/** An outline under 1 is a fraction of the font size. Larger values are pixels at project resolution. */
export function captionPixels(style: CaptionStyle, height: number, projectHeight: number) {
  const fontSizePx = Math.max(1, Math.round(style.fontSize * height));
  const outlinePx = style.outlineWidth > 0
    ? Math.max(1, Math.round(style.outlineWidth < 1 ? style.outlineWidth * fontSizePx : (style.outlineWidth * height) / projectHeight))
    : 0;
  return { fontSizePx, outlinePx };
}
