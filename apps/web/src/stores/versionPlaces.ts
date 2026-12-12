import { activeDevice } from "../lib/client";
import { player } from "../lib/player";
import { usePlayerStore } from "./player";

/**
 * Per-version playhead positions for the open project.
 * Switching to a version for the first time starts its playhead at 0:00; returning to a version
 * the editor already visited picks up where they left off.
 */

export interface PendingBranchSeek {
  projectId: string;
  branch: string;
  time: number;
  /** The `<video>` element attached right before the switch, used to detect a reused element that still needs seeking. */
  prevVideo: HTMLVideoElement | null;
  seq: number;
}

interface Version { projectId: string; branch: string; branchId?: string }
interface Place { time: number; branchId?: string }

const placesByProject = new Map<string, Map<string, Place>>();
const storageKey = (projectId: string) => `scarlet.versionPlaces.v1/${activeDevice || "local"}/${projectId}`;
const pendingCreates = new Set<{ projectId: string; branch: string }>();
const pendingRenames = new Set<{ projectId: string; from: string; to: string }>();
const pendingDeletes = new Set<{ projectId: string; branch: string }>();

let cutTimeReader: (() => number | undefined) | undefined;
let openVersion: Version | undefined;
let lastRename: { projectId: string; from: string; to: string } | undefined;
let pendingSeek: PendingBranchSeek | undefined;
let switchSeq = 0;

function projectPlaces(projectId: string): Map<string, Place> {
  const key = storageKey(projectId);
  const cached = placesByProject.get(key);
  if (cached) return cached;
  const map = new Map<string, Place>();
  try {
    const saved = JSON.parse(localStorage.getItem(key) ?? "[]");
    if (Array.isArray(saved)) for (const entry of saved) {
      if (!Array.isArray(entry)) continue;
      const [branch, place] = entry;
      if (typeof branch !== "string" || !Number.isFinite(place?.time) || place.time < 0) continue;
      if (place.branchId !== undefined && typeof place.branchId !== "string") continue;
      map.set(branch, { time: place.time, branchId: place.branchId });
    }
  } catch { /* A damaged bookmark doesn't prevent opening the project. */ }
  placesByProject.set(key, map);
  return map;
}

function persist(projectId: string, places: Map<string, Place>) {
  try {
    if (places.size) localStorage.setItem(storageKey(projectId), JSON.stringify([...places]));
    else localStorage.removeItem(storageKey(projectId));
  } catch { /* The in-memory positions still work in this window. */ }
}

/** A deleted version's name can be used again. Prefer its stable identity wherever available. */
export function savedVersionTime({ projectId, branch, branchId }: Version): number {
  const places = projectPlaces(projectId);
  if (branchId) {
    for (const place of places.values()) if (place.branchId === branchId) return place.time;
    return 0;
  }
  return places.get(branch)?.time ?? 0;
}

function putPlace(places: Map<string, Place>, branch: string, time: number, branchId?: string) {
  // Another computer may have renamed the version since it was last open here.
  if (branchId) for (const [name, place] of places) {
    if (name !== branch && place.branchId === branchId) places.delete(name);
  }
  places.set(branch, { time, branchId });
}

function readLeavingTime(): number | undefined {
  const time = cutTimeReader ? cutTimeReader() : usePlayerStore.getState().time;
  return time !== undefined && Number.isFinite(time) && time >= 0 ? time : undefined;
}

/**
 * Registers the workspace's working-cut playhead reader so leaving a version while an applied cut
 * or Media clip is open records the working-cut time rather than a before-cut or source-clip time.
 */
export function registerCutTimeReader(reader: () => number | undefined, version?: Version): () => void {
  cutTimeReader = reader;
  openVersion = version;
  window.addEventListener("scarlet:bookmark-project", saveVersionPlace);
  return () => {
    if (cutTimeReader !== reader) return;
    cutTimeReader = undefined;
    openVersion = undefined;
    window.removeEventListener("scarlet:bookmark-project", saveVersionPlace);
  };
}

/** The route may already have changed on unmount. Save against the outgoing reader's own project and version. */
export function saveVersionPlace(): void {
  if (!openVersion) return;
  const { projectId, branch, branchId } = openVersion;
  const time = readLeavingTime();
  if (time === undefined) return;
  const places = projectPlaces(projectId);
  const previous = places.get(branch);
  if (previous?.time === time && previous.branchId === branchId) return;
  putPlace(places, branch, time, branchId);
  persist(projectId, places);
}

/** Marks an in-flight version creation so the new version always starts at 0:00. */
export function beginBranchCreate(projectId: string, branch: string): () => void {
  const token = { projectId, branch };
  pendingCreates.add(token);
  return () => { pendingCreates.delete(token); };
}

/** Marks an in-flight version rename so renaming the active version keeps its playhead and open workspace state. */
export function beginBranchRename(projectId: string, from: string, to: string): () => void {
  const token = { projectId, from, to };
  pendingRenames.add(token);
  return () => { pendingRenames.delete(token); };
}

/** Moves any saved playhead position when a version is renamed (idempotent). */
export function renameVersionPlace(projectId: string, from: string, to: string): void {
  if (from === to) return;
  const map = projectPlaces(projectId);
  if (!map.has(from)) return;
  const saved = map.get(from)!;
  map.delete(from);
  map.set(to, saved);
  persist(projectId, map);
}

/** Marks an in-flight version deletion so leaving a deleted version does not save its old playhead. */
export function beginBranchDelete(projectId: string, branch: string): () => void {
  const token = { projectId, branch };
  pendingDeletes.add(token);
  return () => { pendingDeletes.delete(token); };
}

/** Drops any saved playhead position for a deleted version (idempotent). */
export function deleteVersionPlace(projectId: string, branch: string): void {
  const places = projectPlaces(projectId);
  if (places.delete(branch)) persist(projectId, places);
}

/** Drop session state on close. Only an explicit project deletion also removes its saved positions. */
export function clearVersionPlaces(projectId?: string): void {
  if (projectId === undefined) {
    placesByProject.clear();
    lastRename = undefined;
    pendingSeek = undefined;
    return;
  }
  if (openVersion?.projectId === projectId) openVersion = undefined;
  placesByProject.delete(storageKey(projectId));
  persist(projectId, new Map());
  if (lastRename?.projectId === projectId) lastRename = undefined;
  if (pendingSeek?.projectId === projectId) pendingSeek = undefined;
}

/**
 * Runs synchronously before React renders a branch change on the open project:
 * - On an active version rename, preserves the playhead and workspace state.
 * - On a real switch, saves the outgoing version's playhead, pauses playback, and moves the
 *   playhead to 0:00 for a version visited for the first time (or restores its saved time).
 */
export function handleBranchTransition(projectId: string, fromBranch: string, toBranch: string, fromId?: string, toId?: string): { renamed: boolean; time?: number } {
  const identified = !!fromId && !!toId;
  if (fromBranch === toBranch && (!identified || fromId === toId)) return { renamed: false };

  // A rename from another computer has no local request. Older engines still need the request
  // to distinguish a rename from switching to another mix with the same footage.
  const rename = [...pendingRenames].find(token => token.projectId === projectId && token.from === fromBranch && token.to === toBranch);
  if (identified ? fromId === toId : rename) {
    if (rename) pendingRenames.delete(rename);
    renameVersionPlace(projectId, fromBranch, toBranch);
    lastRename = { projectId, from: fromBranch, to: toBranch };
    return { renamed: true };
  }

  lastRename = undefined;
  const map = projectPlaces(projectId);

  let deletingFrom = false;
  for (const token of pendingDeletes) {
    if (token.projectId === projectId && token.branch === fromBranch) {
      pendingDeletes.delete(token);
      deletingFrom = true;
      break;
    }
  }
  if (deletingFrom) {
    map.delete(fromBranch);
  } else {
    const leaving = readLeavingTime();
    if (leaving !== undefined) putPlace(map, fromBranch, leaving, fromId);
  }

  for (const token of pendingCreates) {
    if (token.projectId === projectId && token.branch === toBranch) {
      pendingCreates.delete(token);
      map.delete(toBranch);
      break;
    }
  }

  persist(projectId, map);
  const nextTime = savedVersionTime({ projectId, branch: toBranch, branchId: toId });
  const prevVideo = player.element();
  player.pauseAndReset(nextTime);
  pendingSeek = { projectId, branch: toBranch, time: nextTime, prevVideo, seq: ++switchSeq };
  return { renamed: false, time: nextTime };
}

/** Returns true (and consumes the marker) if `fromBranch -> toBranch` was an active version rename. */
export function consumeBranchRename(projectId: string, fromBranch: string, toBranch: string): boolean {
  if (lastRename?.projectId === projectId && lastRename.from === fromBranch && lastRename.to === toBranch) {
    lastRename = undefined;
    return true;
  }
  return false;
}

/** Consumes the pending playhead sync for `(projectId, branch)`, if one is waiting. */
export function consumePendingBranchSeek(projectId: string, branch: string): PendingBranchSeek | undefined {
  if (pendingSeek?.projectId === projectId && pendingSeek.branch === branch) {
    const found = pendingSeek;
    pendingSeek = undefined;
    return found;
  }
  return undefined;
}
