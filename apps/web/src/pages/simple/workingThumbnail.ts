import type { Task, TaskEvent } from "@scarlet/shared";
import type { Clip, MediaAsset, Project, Timeline } from "@scarlet/timeline";
import { attachmentKind, attachmentUrl } from "../../lib/attachmentKinds";
import { api } from "../../lib/client";
import { inputMediaIds, toolInput } from "../../lib/taskActivity";
import { cutFrameUrl, timelineFrameUrl } from "../../components/review/thumbs";

export interface WorkingThumbnailSource {
  project: Project;
  timeline: Timeline | null | undefined;
  cutDuration: number | null | undefined;
  media: readonly MediaAsset[];
}

function isUsablePicture(asset?: MediaAsset): asset is MediaAsset {
  return !!asset && asset.kind !== "audio" && asset.status !== "failed" && !asset.missing;
}

function isVisualFootage(asset?: MediaAsset): asset is MediaAsset {
  return !!asset && (asset.kind === "video" || asset.kind === "image")
    && asset.status !== "failed" && !asset.missing;
}

/** Matches the project card poster offset: ~2 s in to clear fade-ins, or halfway on short clips. */
function posterTime(duration?: number): number {
  return Math.min(2, (duration ?? 4) / 2);
}

function clampTime(time: number, duration?: number, fps = 30): number {
  const floored = Math.max(0, time);
  if (duration === undefined || duration <= 0) return floored;
  return Math.min(floored, Math.max(0, duration - 1 / fps));
}

function assetFrameUrl(asset: MediaAsset, time?: number): string {
  const sample = asset.kind === "image"
    ? 0
    : clampTime(time ?? posterTime(asset.duration), asset.duration, asset.fps || 30);
  return timelineFrameUrl(api.frameUrl(asset.id, sample, 160))!;
}

function clipSpan(clip: Clip): { start: number; end: number } {
  const start = clip.timelineIn;
  if (clip.kind === "media") {
    const duration = Math.max(0, (clip.sourceOut - clip.sourceIn) / (clip.speed || 1));
    return { start, end: start + duration };
  }
  return { start, end: Math.max(start, clip.timelineOut) };
}

function isVisualClip(clip: Clip, mediaById: ReadonlyMap<string, MediaAsset>): boolean {
  if (clip.enabled === false) return false;
  if (clip.kind !== "media") return true;
  const asset = mediaById.get(clip.mediaId);
  return !asset || isUsablePicture(asset);
}

function visualSpans(timeline: Timeline, mediaById: ReadonlyMap<string, MediaAsset>): { start: number; end: number }[] {
  const spans: { start: number; end: number }[] = [];
  for (const track of timeline.tracks) {
    if (track.hidden || track.kind === "audio") continue;
    for (const clip of track.clips) {
      if (!isVisualClip(clip, mediaById)) continue;
      spans.push(clipSpan(clip));
    }
  }
  return spans;
}

function targetedClipTime(timeline: Timeline, clipIds: readonly string[], mediaById: ReadonlyMap<string, MediaAsset>): number | undefined {
  const wanted = new Set(clipIds);
  let fallback: { start: number; end: number } | undefined;
  for (const track of timeline.tracks) {
    if (track.hidden) continue;
    for (const clip of track.clips) {
      if (clip.enabled === false || !wanted.has(clip.id)) continue;
      const span = clipSpan(clip);
      if (track.kind !== "audio" && isVisualClip(clip, mediaById)) {
        return span.start + posterTime(span.end - span.start);
      }
      fallback ??= span;
    }
  }
  return fallback ? fallback.start + posterTime(fallback.end - fallback.start) : undefined;
}

function defaultCutTime(spans: readonly { start: number; end: number }[], cutDuration: number): number {
  const target = posterTime(cutDuration);
  if (spans.some(span => target >= span.start && target < span.end)) return target;
  const first = spans.reduce((best, span) => (span.start < best.start ? span : best));
  return first.start + posterTime(first.end - first.start);
}

/** Latest visual recording referenced by a running task's tool calls or media waits. */
export function latestVisualMediaId(
  events: readonly TaskEvent[] | undefined,
  media: readonly MediaAsset[],
): string | undefined {
  if (!events?.length || !media.length) return undefined;
  const byId = new Map(media.map(asset => [asset.id, asset]));
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i]!;
    if (event.type === "tool") {
      for (const id of inputMediaIds(toolInput(event))) {
        const asset = byId.get(id);
        if (isVisualFootage(asset)) return asset.id;
      }
    } else if (event.type === "log" && typeof event.data?.mediaId === "string") {
      const asset = byId.get(event.data.mediaId);
      if (isVisualFootage(asset)) return asset.id;
    }
  }
  return undefined;
}

/**
 * Guess a representative video/image thumbnail for a Working row with no single timeline timestamp
 * (whole-video requests like a skill run, or requests aimed at a raw file). Returns undefined when
 * no visual footage or image attachment is available so the row keeps its placeholder icon.
 */
export function guessWorkingThumbnail(
  source: WorkingThumbnailSource,
  task?: Task,
  inspectedMediaId?: string,
): string | undefined {
  const { project, timeline, cutDuration, media } = source;
  const mediaById = new Map(media.map(asset => [asset.id, asset]));
  const context = task?.context;

  // 1. Explicitly targeted raw file (e.g. from Notes mode or Media).
  const rawMediaId = context?.markedRange?.mediaId ?? context?.mediaId;
  if (rawMediaId) {
    const asset = mediaById.get(rawMediaId);
    if (isUsablePicture(asset)) {
      const time = context?.markedRange?.mediaId === asset.id
        ? context.markedRange.start
        : context?.mediaId === asset.id
          ? context.time
          : undefined;
      return assetFrameUrl(asset, time);
    }
  }

  // 2. Project media dragged into the request.
  if (context?.mediaIds?.length) {
    for (const id of context.mediaIds) {
      const asset = mediaById.get(id);
      if (isUsablePicture(asset)) return assetFrameUrl(asset);
    }
  }

  // 3. Attached image file (reference image or marked-up picture).
  if (context?.attachments?.length) {
    const image = context.attachments.find(att => attachmentKind(att.name, att.mime) === "image");
    if (image) return attachmentUrl(project.id, image.id);
  }

  // 4. Current cut frame (matching a targeted clip if any, else ~2 s into the cut).
  if (timeline && cutDuration && cutDuration > 0) {
    const spans = visualSpans(timeline, mediaById);
    if (spans.length > 0) {
      const fps = project.settings.fps || 30;
      const rawTime = (context?.clipIds?.length ? targetedClipTime(timeline, context.clipIds, mediaById) : undefined)
        ?? defaultCutTime(spans, cutDuration);
      return timelineFrameUrl(cutFrameUrl(project, timeline, clampTime(rawTime, cutDuration, fps), true));
    }
  }

  // 5. Before a cut exists: prefer the visual clip Scarlet is currently inspecting, else main video/image.
  if (inspectedMediaId) {
    const inspected = mediaById.get(inspectedMediaId);
    if (isVisualFootage(inspected)) return assetFrameUrl(inspected);
  }

  const mainVideo = media.find(asset => asset.kind === "video" && asset.status !== "failed" && !asset.missing);
  if (mainVideo) return assetFrameUrl(mainVideo);

  const mainImage = media.find(asset => asset.kind === "image" && asset.status !== "failed" && !asset.missing);
  if (mainImage) return assetFrameUrl(mainImage);

  return undefined;
}
