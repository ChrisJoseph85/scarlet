import { fullRenderContext, type FullRenderKeys, type Render } from "@scarlet/shared";
import type { MediaAsset } from "@scarlet/timeline";
import { parseTimestamp } from "../lib/format";
import type { ProjectData } from "./project";
import { mergeSinceLoad, reuseRows, upsert } from "./projectHelpers";

function playbackSourceChanged(prior: MediaAsset, media: MediaAsset) {
  return (prior.audioTrack ?? 0) !== (media.audioTrack ?? 0) ||
    prior.path !== media.path || (prior.hash && media.hash && prior.hash !== media.hash) ||
    (prior.fingerprintStamp && media.fingerprintStamp && (
      prior.fingerprintStamp.size !== media.fingerprintStamp.size ||
      prior.fingerprintStamp.mtimeMs !== media.fingerprintStamp.mtimeMs ||
      prior.fingerprintStamp.ctimeMs !== media.fingerprintStamp.ctimeMs));
}

// A track change or relink can leave the timeline version untouched. Invalidate the
// open comparisons and the working cut once, even if both the socket and the save report it.
export function playbackOnMediaUpdate(current: ProjectData, item: MediaAsset) {
  const media = upsert(current.media, item);
  const prior = current.media.find(m => m.id === item.id);
  if (!prior || !playbackSourceChanged(prior, item)) return { media };
  return {
    media, fullRenderKeys: undefined, renderSettingsRevision: (current.renderSettingsRevision ?? 0) + 1,
    sourcePreviewRevisions: { ...current.sourcePreviewRevisions, [item.id]: (current.sourcePreviewRevisions?.[item.id] ?? 0) + 1 },
  };
}

function sourceChanges(previous: ProjectData | null, media: MediaAsset[]) {
  if (!previous || media === previous.media) return { changed: false };
  const old = new Map(previous.media.map(m => [m.id, m]));
  let changed = media.length !== previous.media.length;
  let revisions: Record<string, number> | undefined;
  for (const item of media) {
    const prior = old.get(item.id);
    if (!prior) changed = true;
    else if (playbackSourceChanged(prior, item)) {
      changed = true;
      revisions ??= { ...previous.sourcePreviewRevisions };
      revisions[item.id] = (revisions[item.id] ?? 0) + 1;
    }
  }
  return { changed, revisions };
}

interface MovieCheck {
  movieId: string;
  keys?: FullRenderKeys;
  result?: { renders: Render[]; fullRenderKeys?: FullRenderKeys };
}

/** A restored tab can reuse its movie. On reconnect, keep it only if the engine
 * verified the same file and no newer update replaced the keys during that read. */
export function playbackOnLoad(
  previous: ProjectData | null,
  { id, project, media: incoming }: Pick<ProjectData, "id" | "project" | "media">,
  { restored, before }: { restored?: ProjectData; before: ProjectData | null },
  check?: MovieCheck,
) {
  // Track changes and removals can land while a tab or reconnect is loading. Preserve those
  // rows before checking playback, and pick up changes to other files from the new snapshot.
  const base = (restored ?? before)?.media;
  const media = previous && base ? reuseRows(previous.media, mergeSinceLoad(incoming, base, previous.media)) : incoming;
  const sources = sourceChanges(previous, media);
  let renders: Render[] = [];
  let fullRenderKeys: FullRenderKeys | undefined;
  const keys = previous?.fullRenderKeys;
  if (!sources.changed && previous && keys && keys.context === fullRenderContext(project)) {
    if (restored) {
      renders = previous.renders;
      fullRenderKeys = keys;
    } else if (check?.keys === keys && check.result?.fullRenderKeys?.context === keys.context) {
      renders = reuseRows(previous.renders, check.result.renders);
      fullRenderKeys = JSON.stringify(check.result.fullRenderKeys) === JSON.stringify(keys) ? keys : check.result.fullRenderKeys;
    }
  }
  const verified = check && selectHeadRender({ id, project, renders, fullRenderKeys });
  const invalidated = sources.changed || (check && (verified?.state !== "done" || verified.id !== check.movieId));
  return {
    media, renders, fullRenderKeys,
    sourcePreviewRevisions: sources.revisions ?? previous?.sourcePreviewRevisions,
    renderSettingsRevision: invalidated ? (previous?.renderSettingsRevision ?? 0) + 1 : previous?.renderSettingsRevision,
  };
}

/** Retire missing movies for this cut only. Any socket update during the lookup takes precedence. */
export function mergeFullRenders(before: ProjectData, live: ProjectData, renders: Render[], keys: FullRenderKeys) {
  const original = new Map(before.renders.map(r => [r.id, r]));
  const incoming = new Map(renders.map(r => [r.id, r]));
  const merged: Render[] = [];
  for (const render of live.renders) {
    const update = incoming.get(render.id);
    incoming.delete(render.id);
    if (original.get(render.id) !== render) merged.push(render);
    else if (update) merged.push(update);
    else if (render.state !== "done" || render.version !== before.project.head || render.kind !== "full" ||
      (render.key !== keys.preview && render.key !== keys.delivery)) merged.push(render);
  }
  // Append new rows in response order without reviving anything removed during the read.
  for (const render of incoming.values()) if (!original.has(render.id)) merged.push(render);
  return merged;
}

export function selectRender(d: ProjectData | null, id: string | null | undefined): Render | undefined {
  if (!d || !id) return undefined;
  return d.renders.find((r) => r.id === id);
}

function renderRank(render: Render) {
  return render.state === "done" ? 0 : render.state === "running" || render.state === "queued" ? 1 : 2;
}

export function selectHeadRender(d: Pick<ProjectData, "id" | "project" | "fullRenderKeys" | "renders"> | null, quality?: Render["quality"]): Render | undefined {
  if (!d || !d.project.head) return undefined;
  const keys = d.fullRenderKeys;
  if (!keys || keys.context !== fullRenderContext(d.project)) return undefined;
  // Prefer done renders, then running, newest first. Keep the first match on ties.
  let best: Render | undefined;
  for (const r of d.renders) {
    if (r.projectId !== d.id || r.version !== d.project.head || r.kind !== "full" || r.range || r.state === "cancelled") continue;
    if (quality ? r.key !== keys[quality] : r.key !== keys.preview && r.key !== keys.delivery) continue;
    if (!best || renderRank(r) < renderRank(best) ||
        (renderRank(r) === renderRank(best) && parseTimestamp(r.createdAt) > parseTimestamp(best.createdAt))) best = r;
  }
  return best;
}
