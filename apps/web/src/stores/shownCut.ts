import { create } from "zustand";
import { useShallow } from "zustand/react/shallow";
import { makeTimeMap, type Timeline } from "@scarlet/timeline";
import { useProjectStore } from "./project";
import { player } from "../lib/player";
import { usePlayerStore } from "./player";
import { clearVersionPlaces, handleBranchTransition } from "./versionPlaces";

/**
 * The working cut the window shows: its version and its timeline. While the video plays, a newer working cut only waits
 * when applying it would genuinely interrupt what is currently being watched (for example, edits touching the playhead
 * or imminent playback window, global changes, active scrubs, or pinned edit reviews). Edits that don't disturb what's
 * playing — or edits arriving while watching a raw clip in Notes mode or a draft preview — apply silently without
 * pausing. A player swapped while it plays stops for a moment and goes on, so a stop with no video attached counts only
 * after `SETTLE_MS`.
 *
 * Only what is shown waits. Anything sent to the engine goes by the project's own head.
 */
export interface ShownCut {
  projectId?: string;
  branch?: string;
  branchId?: string;
  head: string | null;
  timeline: Timeline | null;
}

/** Which view the monitor currently plays, determining whether working-cut saves can interrupt it. */
export type PlaybackScope = "working" | "working-review" | "source" | "draft" | "review";

/** Active player capable of absorbing non-interrupting working-cut saves in place while playing. */
export interface LivePlayerBridge {
  /** Try to apply `next` over `shown` without interrupting playback. Returns `false` if playback would be disturbed. */
  tryLiveUpdate(shown: Timeline, next: Timeline): boolean;
}

export const SETTLE_MS = 300;

function latest(): ShownCut {
  const cur = useProjectStore.getState().current;
  return { projectId: cur?.id, branch: cur?.project.branch ?? "main", branchId: cur?.project.branchId, head: cur?.project.head ?? null, timeline: cur?.timeline ?? null };
}

export const useShownCutStore = create<ShownCut>(() => latest());

/**
 * The working cut the window caught up with when playback stopped, after holding back newer ones while it played:
 * `from` was on screen, `to` is. `frame` is the picture that was on screen as it stopped, held over the new player
 * until its own picture is in, so the change doesn't flash black. `id` tells one catch-up from the next.
 */
export interface CaughtUp {
  id: number;
  from: Timeline;
  to: Timeline;
  time: number;
  /** Playhead timestamp before catching up, so the monitor can note if earlier cuts shifted the clock. */
  fromTime?: number;
  /** Timestamp when this catch-up landed, driving a brief confirmation pill on the monitor. */
  noticeAt?: number;
  frame?: { canvas: HTMLCanvasElement; video: HTMLVideoElement };
}
/** `waiting`: newer edits are saved and held back while the video plays. They come in when it stops. */
export const useCaughtUpStore = create<{ caughtUp?: CaughtUp; waiting?: boolean }>(() => ({}));

let settle: ReturnType<typeof setTimeout> | undefined;
/** Which view is currently playing on the monitor. */
let scope: PlaybackScope = "review";
/** Active live-update bridge for the working-cut player, when one is mounted and eligible. */
let livePlayer: LivePlayerBridge | undefined;
/** Whether a newer working cut is waiting behind the one on screen. */
let heldBack = false;
/** Whether `heldBack` is actively asking the editor to pause. */
let heldBackWaiting = false;
/** Whether a locked pre-rendered file is approaching an upcoming edit boundary and asking to pause. */
let liveFileWaiting = false;
let catchUps = 0;

function publishWaiting() {
  const combined = heldBackWaiting || liveFileWaiting;
  if (useCaughtUpStore.getState().waiting !== combined) useCaughtUpStore.setState({ waiting: combined });
}

function setHeldWaiting(next: boolean) {
  heldBackWaiting = next;
  publishWaiting();
}

/** The picture the video shows now, copied so it can stay up while the next player loads. */
function stillOf(video: HTMLVideoElement | undefined) {
  if (!video || video.readyState < 2 || !video.videoWidth) return;
  const canvas = document.createElement("canvas");
  canvas.width = video.videoWidth;
  canvas.height = video.videoHeight;
  try { canvas.getContext("2d")?.drawImage(video, 0, 0); } catch { return; }
  return { canvas, video };
}

function sync(force = false) {
  const shown = useShownCutStore.getState();
  const now = latest();
  // A linked computer can delete and recreate a mix under the same name and even the same cut.
  const replaced = !!now.branchId && !!shown.branchId && now.branchId !== shown.branchId;
  const sameProject = now.projectId === shown.projectId;
  let sameBranch = sameProject && now.branch === shown.branch && !replaced;
  if (sameProject && !sameBranch && now.projectId && shown.branch && now.branch) {
    sameBranch = handleBranchTransition(now.projectId, shown.branch, now.branch, shown.branchId, now.branchId).renamed;
    // A rename takes effect immediately, even if the new cut must wait for playback to stop.
    if (sameBranch) useShownCutStore.setState({ branch: now.branch, branchId: now.branchId });
  }
  if (sameBranch && now.branchId === shown.branchId && now.head === shown.head && now.timeline === shown.timeline) {
    // The working cut went back to the one on screen, as when an edit saved meanwhile was undone: nothing waits.
    heldBack = false;
    setHeldWaiting(false);
    return;
  }
  // Watching a raw source clip (Notes mode) or a pinned draft suggestion never reads the working cut for playback.
  const independentView = scope === "source" || scope === "draft";
  // Only hold a complete cut. The save notification can arrive before its timeline. If playback stops in
  // that gap, drop the pause reminder but keep the old clock until we can map directly to the latest footage.
  if (!force && !independentView && sameBranch && shown.head && shown.timeline?.version === shown.head &&
      (now.head !== shown.head || now.timeline?.version !== shown.head)) {
    const { playing, scrubGesture, shuttleRate } = usePlayerStore.getState();
    const timelineReady = !!now.head && now.timeline?.version === now.head;
    const canTryLive = scope === "working" && playing && !scrubGesture && shuttleRate >= 0 && !!livePlayer;
    if (canTryLive) {
      if (!timelineReady) {
        // Wait silently for the new timeline to finish loading before deciding whether playback would be interrupted.
        heldBack = true;
        return;
      }
      if (livePlayer!.tryLiveUpdate(shown.timeline, now.timeline!)) {
        heldBack = false;
        setHeldWaiting(false);
        useShownCutStore.setState(now, true);
        return;
      }
      heldBack = true;
      setHeldWaiting(true);
      return;
    }
    const waiting = playing || !!scrubGesture;
    if (waiting || (heldBack && now.head && now.timeline?.version !== now.head)) {
      heldBack = true;
      setHeldWaiting(waiting);
      return;
    }
  }
  const caughtUp = !independentView && heldBack && sameBranch && shown.timeline && now.timeline && now.timeline.version !== shown.timeline.version
    ? { id: ++catchUps, from: shown.timeline, to: now.timeline, time: usePlayerStore.getState().time } : undefined;
  heldBack = false;
  if (!sameBranch) liveFileWaiting = false;
  setHeldWaiting(false);
  // Another project's or version's catch-up isn't this one's.
  if (!sameBranch && useCaughtUpStore.getState().caughtUp) useCaughtUpStore.setState({ caughtUp: undefined });
  if (!sameProject) clearVersionPlaces();
  if (caughtUp) {
    // On the working cut's own clock, keep the playhead on the footage it was on, wherever the edits since put it.
    const fps = useProjectStore.getState().current?.project.settings.fps ?? 30;
    const time = usePlayerStore.getState().time;
    const onWorkingClock = scope === "working" || scope === "working-review";
    const map = onWorkingClock ? makeTimeMap(caughtUp.from, caughtUp.to, fps) : undefined;
    const at = map ? map(time, "right") ?? map(time, "left") : null;
    if (at !== null && Math.abs(at - time) > 1e-6) usePlayerStore.getState().setTime(at);
    useCaughtUpStore.setState({ caughtUp: { ...caughtUp, fromTime: time, time: usePlayerStore.getState().time, noticeAt: Date.now(), frame: stillOf(player.element() ?? undefined) } });
  }
  useShownCutStore.setState(now, true);
}

useProjectStore.subscribe(() => sync());
usePlayerStore.subscribe((now, was) => {
  if (now.playing === was.playing && now.scrubGesture === was.scrubGesture) return;
  clearTimeout(settle);
  settle = undefined;
  if (now.playing || now.scrubGesture) return;
  // Paused and not actively dragging on the timeline: the newest working cut comes up at once. A player being swapped
  // has let go of its video and is about to take up the next.
  // After the player has read where its video stopped, which a pause does once it says it has stopped.
  if (player.element()) queueMicrotask(() => sync());
  else settle = setTimeout(() => { settle = undefined; sync(); }, SETTLE_MS);
});

/**
 * Takes up the newest working cut now, also while the video plays: it holds the open edit's own revision, which the
 * editor asked for and its card comes back on. Anything else that landed meanwhile comes up with it.
 */
export function takeUpLatest() {
  sync(true);
}

/** Declare which playback view is active so saves that can't disturb it apply right away. */
export function setPlaybackScope(next: PlaybackScope) {
  if (scope === next) return;
  scope = next;
  if ((next === "source" || next === "draft") && heldBack) sync();
}

/** Register the active working-cut player that can absorb non-interrupting edits in place. */
export function registerLivePlayer(bridge: LivePlayerBridge): () => void {
  livePlayer = bridge;
  return () => {
    if (livePlayer === bridge) livePlayer = undefined;
  };
}

/** Whether a newer working cut is currently held back waiting for playback to stop. */
export function hasHeldBackUpdate(): boolean {
  return heldBack;
}

/** Show or clear the pause reminder when a locked cached file approaches a future edit boundary. */
export function setLiveFileWaiting(waiting: boolean) {
  if (liveFileWaiting === waiting) return;
  liveFileWaiting = waiting;
  publishWaiting();
}

/**
 * Hold the current decoded frame over the monitor while a live-shifted or locked player resyncs cleanly
 * on pause, avoiding any black flash. Optionally shows the brief "Timeline updated" notice once swapped.
 */
export function holdFrameForResync(timeline: Timeline, time: number, showNotice = false) {
  if (heldBack) return;
  const frame = stillOf(player.element() ?? undefined);
  if (!frame && !showNotice) return;
  useCaughtUpStore.setState({
    caughtUp: {
      id: ++catchUps,
      from: timeline,
      to: timeline,
      time,
      ...(showNotice && { noticeAt: Date.now() }),
      frame,
    },
  });
}

/** The held picture has been replaced by the new player's own. */
export function dropCaughtUpFrame(id: number) {
  const { caughtUp } = useCaughtUpStore.getState();
  if (caughtUp?.id === id && caughtUp.frame) useCaughtUpStore.setState({ caughtUp: { ...caughtUp, frame: undefined } });
}

/** Clear the brief confirmation pill once it has faded out. */
export function clearCaughtUpNotice(id: number) {
  const { caughtUp } = useCaughtUpStore.getState();
  if (caughtUp?.id === id && caughtUp.noticeAt !== undefined) useCaughtUpStore.setState({ caughtUp: { ...caughtUp, noticeAt: undefined } });
}

/** The working cut on screen: the project's own, except while the video plays. */
export function useShownCut(): ShownCut {
  return useShownCutStore(useShallow(s => s));
}
