// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";
import { buildDb, PRJ } from "../lib/mock/fixtures";
import { usePlayerStore } from "./player";
import { beginBranchRename, consumeBranchRename } from "./versionPlaces";
import { useProjectStore, type ProjectData } from "./project";
import { applyOps } from "@scarlet/timeline";
import {
  SETTLE_MS,
  hasHeldBackUpdate,
  registerLivePlayer,
  setLiveFileWaiting,
  setPlaybackScope,
  takeUpLatest,
  useCaughtUpStore,
  useShownCutStore,
} from "./shownCut";

const initialProject = useProjectStore.getState();
const initialPlayer = usePlayerStore.getState();
let unregisterLive: (() => void) | undefined;
afterEach(() => {
  unregisterLive?.();
  unregisterLive = undefined;
  setLiveFileWaiting(false);
  setPlaybackScope("review");
  useCaughtUpStore.setState({ caughtUp: undefined, waiting: false });
  useProjectStore.setState(initialProject, true);
  usePlayerStore.setState(initialPlayer, true);
  vi.useRealTimers();
});

function open() {
  const db = buildDb();
  const project = db.projects.find(p => p.id === PRJ)!;
  const timeline = db.timelines[project.head!]!;
  const current = { id: PRJ, project, timeline, media: project.media, changes: [], notes: [], tasks: [], renders: [], taskEvents: {} } as unknown as ProjectData;
  useProjectStore.setState({ current });
  return { project, timeline };
}

function save(version: string) {
  const cur = useProjectStore.getState().current!;
  useProjectStore.setState({ current: { ...cur, project: { ...cur.project, head: version } } });
  const moved = useProjectStore.getState().current!;
  useProjectStore.setState({ current: { ...moved, timeline: { ...moved.timeline!, version } } });
}

it("follows the working cut while the video is paused", () => {
  open();
  save("v2");
  expect(useShownCutStore.getState()).toMatchObject({ head: "v2", timeline: { version: "v2" } });
});

it("holds the working cut a pass saves while the video plays, and takes up the latest once it stops", () => {
  vi.useFakeTimers();
  const { project, timeline } = open();
  usePlayerStore.getState().setPlaying(true);
  for (const version of ["v2", "v3", "v4"]) save(version);
  expect(useShownCutStore.getState()).toMatchObject({ head: project.head, timeline });
  // A player swapped mid-listen stops for a moment and goes on: the cut on screen stays.
  usePlayerStore.getState().setPlaying(false);
  vi.advanceTimersByTime(SETTLE_MS / 2);
  usePlayerStore.getState().setPlaying(true);
  vi.advanceTimersByTime(SETTLE_MS * 2);
  expect(useShownCutStore.getState().head).toBe(project.head);
  usePlayerStore.getState().setPlaying(false);
  vi.advanceTimersByTime(SETTLE_MS);
  expect(useShownCutStore.getState()).toMatchObject({ head: "v4", timeline: { version: "v4" } });
});

it("takes up the latest working cut while the video plays when asked to, as for the open edit's own revision", () => {
  const { project } = open();
  usePlayerStore.getState().setPlaying(true);
  save("v2");
  expect(useShownCutStore.getState().head).toBe(project.head);
  takeUpLatest();
  expect(useShownCutStore.getState()).toMatchObject({ head: "v2", timeline: { version: "v2" } });
  expect(useCaughtUpStore.getState().waiting).toBe(false);
  // Later saves hold again while it plays.
  save("v3");
  expect(useShownCutStore.getState().head).toBe("v2");
});

it("doesn't hold a working cut whose timeline is still being read", () => {
  open();
  const cur = useProjectStore.getState().current!;
  useProjectStore.setState({ current: { ...cur, project: { ...cur.project, head: "v2" } } });
  usePlayerStore.getState().setPlaying(true);
  save("v3");
  expect(useShownCutStore.getState()).toMatchObject({ head: "v3", timeline: { version: "v3" } });
});

it("shows another project at once", () => {
  open();
  usePlayerStore.getState().setPlaying(true);
  useProjectStore.setState({ current: null });
  expect(useShownCutStore.getState()).toMatchObject({ projectId: undefined, head: null, timeline: null });
});

it("says what it caught up with once it stops, and keeps the playhead on the footage it was on", () => {
  vi.useFakeTimers();
  const { timeline } = open();
  setPlaybackScope("working");
  usePlayerStore.getState().setTime(20);
  usePlayerStore.getState().setPlaying(true);
  // A pass takes out two seconds before the playhead while the video plays.
  const cur = useProjectStore.getState().current!;
  const cut = { ...applyOps(timeline, [{ op: "rippleDelete" as const, start: 5, end: 7 }]), version: "v2" };
  useProjectStore.setState({ current: { ...cur, project: { ...cur.project, head: "v2" }, timeline: cut } });
  expect(useCaughtUpStore.getState()).toMatchObject({ caughtUp: undefined, waiting: true });
  usePlayerStore.getState().setPlaying(false);
  vi.advanceTimersByTime(SETTLE_MS);
  expect(useCaughtUpStore.getState()).toMatchObject({ caughtUp: { from: timeline, to: cut }, waiting: false });
  expect(usePlayerStore.getState().time).toBeCloseTo(18, 3);
});

it.each(["playback", "scrubbing"])("keeps the same footage when a save's timeline arrives after %s stops", action => {
  vi.useFakeTimers();
  const { project, timeline } = open();
  setPlaybackScope("working");
  usePlayerStore.getState().setTime(20);
  if (action === "playback") usePlayerStore.getState().setPlaying(true);
  else usePlayerStore.setState({ scrubGesture: new AbortController().signal });
  const cur = useProjectStore.getState().current!;
  const updated = { ...cur, project: { ...project, head: "v2" } };
  useProjectStore.setState({ current: updated });
  expect(useCaughtUpStore.getState().waiting).toBe(true);
  usePlayerStore.setState({ playing: false, scrubGesture: undefined });
  vi.advanceTimersByTime(SETTLE_MS);
  expect(useShownCutStore.getState()).toMatchObject({ head: project.head, timeline });
  expect(useCaughtUpStore.getState().waiting).toBe(false); // Already paused.

  // A later save overtakes this read. Don't briefly map to the superseded timeline.
  const v2 = { ...applyOps(timeline, [{ op: "rippleDelete", start: 5, end: 6 }]), version: "v2" };
  const latest = { ...updated, project: { ...project, head: "v3" } };
  useProjectStore.setState({ current: { ...latest, timeline: v2 } });
  expect(useShownCutStore.getState().head).toBe(project.head);
  const v3 = { ...applyOps(timeline, [{ op: "rippleDelete", start: 5, end: 7 }]), version: "v3" };
  useProjectStore.setState({ current: { ...latest, timeline: v3 } });
  expect(useShownCutStore.getState()).toMatchObject({ head: "v3", timeline: v3 });
  expect(useCaughtUpStore.getState()).toMatchObject({ waiting: false, caughtUp: { from: timeline, to: v3 } });
  expect(usePlayerStore.getState().time).toBeCloseTo(18, 3);
});

it("says nothing of a working cut that came in while the video was paused", () => {
  open();
  save("v2");
  expect(useCaughtUpStore.getState().caughtUp).toBeUndefined();
  expect(useCaughtUpStore.getState().waiting).toBeFalsy();
});

it("stops saying edits are ready when the working cut goes back to the one on screen", () => {
  const { project, timeline } = open();
  usePlayerStore.getState().setPlaying(true);
  save("v2");
  expect(useCaughtUpStore.getState().waiting).toBe(true);
  const cur = useProjectStore.getState().current!;
  useProjectStore.setState({ current: { ...cur, project: { ...cur.project, head: project.head }, timeline } });
  expect(useCaughtUpStore.getState().waiting).toBe(false);
});

it.each(["linked", "local legacy"])("keeps a saved edit waiting through a %s mix rename, then maps the playhead on pause", source => {
  vi.useFakeTimers();
  const { project, timeline } = open();
  const branchId = source === "linked" ? "original" : undefined;
  const current = useProjectStore.getState().current!;
  useProjectStore.setState({ current: { ...current, project: { ...project, branch: "main", branchId } } });
  setPlaybackScope("working");
  usePlayerStore.getState().setTime(20);
  usePlayerStore.getState().setPlaying(true);
  const cut = { ...applyOps(timeline, [{ op: "rippleDelete", start: 5, end: 7 }]), version: "v2" };
  const saved = { ...current, project: { ...project, branch: "main", branchId, head: "v2" }, timeline: cut };
  useProjectStore.setState({ current: saved });
  expect(hasHeldBackUpdate()).toBe(true);
  const end = source === "local legacy" ? beginBranchRename(PRJ, "main", "Renamed") : undefined;
  try {
    useProjectStore.setState({ current: { ...saved, project: { ...saved.project, branch: "Renamed" } } });
  } finally { end?.(); }
  expect(consumeBranchRename(PRJ, "main", "Renamed")).toBe(true);
  expect(useShownCutStore.getState()).toMatchObject({ branch: "Renamed", branchId, head: project.head, timeline });
  expect(useCaughtUpStore.getState().waiting).toBe(true);
  expect(usePlayerStore.getState()).toMatchObject({ playing: true, time: 20 });
  usePlayerStore.getState().setPlaying(false);
  vi.advanceTimersByTime(SETTLE_MS);
  expect(useShownCutStore.getState()).toMatchObject({ branch: "Renamed", head: "v2", timeline: cut });
  expect(usePlayerStore.getState().time).toBeCloseTo(18, 3);
  expect(consumeBranchRename(PRJ, "main", "Renamed")).toBe(false);
});

it("clears caught-up state instead of cross-mapping when switching to another version while a save was held", () => {
  const { timeline } = open();
  setPlaybackScope("working");
  usePlayerStore.getState().setTime(20);
  usePlayerStore.getState().setPlaying(true);
  save("v2");
  expect(useCaughtUpStore.getState().waiting).toBe(true);
  const cur = useProjectStore.getState().current!;
  const shortTl = { ...timeline, version: "short-v1" };
  useProjectStore.setState({ current: { ...cur, project: { ...cur.project, branch: "short 1", head: "short-v1" }, timeline: shortTl } });
  expect(useShownCutStore.getState()).toMatchObject({ branch: "short 1", head: "short-v1", timeline: shortTl });
  expect(useCaughtUpStore.getState().waiting).toBe(false);
  expect(useCaughtUpStore.getState().caughtUp).toBeUndefined();
});

it("holds background saves during an active timeline drag/scrub and catches up with fromTime + noticeAt on release", () => {
  vi.useFakeTimers();
  const { project, timeline } = open();
  setPlaybackScope("working");
  usePlayerStore.getState().setTime(15);
  usePlayerStore.setState({ scrubGesture: new AbortController().signal });
  const cur = useProjectStore.getState().current!;
  const cut = { ...applyOps(timeline, [{ op: "rippleDelete" as const, start: 2, end: 4 }]), version: "v2" };
  useProjectStore.setState({ current: { ...cur, project: { ...cur.project, head: "v2" }, timeline: cut } });
  // Held while dragging even though paused.
  expect(useShownCutStore.getState().head).toBe(project.head);
  expect(useCaughtUpStore.getState().waiting).toBe(true);
  // Once the drag ends, it catches up cleanly and records both fromTime and shifted time.
  usePlayerStore.setState({ scrubGesture: undefined });
  vi.advanceTimersByTime(SETTLE_MS);
  expect(useShownCutStore.getState().head).toBe("v2");
  expect(useCaughtUpStore.getState().waiting).toBe(false);
  expect(useCaughtUpStore.getState().caughtUp).toMatchObject({ fromTime: 15, noticeAt: expect.any(Number) });
  expect(useCaughtUpStore.getState().caughtUp!.time).toBeCloseTo(13, 3);
});

it.each(["source", "draft"] as const)("applies working-cut saves immediately without waiting when playing in %s scope", scope => {
  open();
  setPlaybackScope(scope);
  usePlayerStore.getState().setPlaying(true);
  save("v2");
  expect(useShownCutStore.getState()).toMatchObject({ head: "v2", timeline: { version: "v2" } });
  expect(useCaughtUpStore.getState().waiting).toBeFalsy();
  expect(useCaughtUpStore.getState().caughtUp).toBeUndefined();
});

it("applies seamless live saves without flashing the pause reminder during the head-before-timeline gap", () => {
  const { project, timeline } = open();
  setPlaybackScope("working");
  const tryLiveUpdate = vi.fn(() => true);
  unregisterLive = registerLivePlayer({ tryLiveUpdate });
  usePlayerStore.getState().setPlaying(true);

  // Head notification arrives before its timeline finishes fetching: stay silent (no pill flash).
  const cur = useProjectStore.getState().current!;
  useProjectStore.setState({ current: { ...cur, project: { ...project, head: "v2" } } });
  expect(useShownCutStore.getState().head).toBe(project.head);
  expect(useCaughtUpStore.getState().waiting).toBeFalsy();
  expect(hasHeldBackUpdate()).toBe(true);
  expect(tryLiveUpdate).not.toHaveBeenCalled();

  // Timeline arrives and live player accepts it seamlessly: applied immediately with no pause pill.
  const v2 = { ...timeline, version: "v2" };
  useProjectStore.setState({ current: { ...useProjectStore.getState().current!, timeline: v2 } });
  expect(tryLiveUpdate).toHaveBeenCalledWith(timeline, v2);
  expect(useShownCutStore.getState()).toMatchObject({ head: "v2", timeline: v2 });
  expect(useCaughtUpStore.getState().waiting).toBeFalsy();
  expect(hasHeldBackUpdate()).toBe(false);
});

it("holds back and shows the pause reminder only when the live player reports an interruption", () => {
  vi.useFakeTimers();
  const { project } = open();
  setPlaybackScope("working");
  let allow = false;
  const tryLiveUpdate = vi.fn(() => allow);
  unregisterLive = registerLivePlayer({ tryLiveUpdate });
  usePlayerStore.getState().setPlaying(true);

  save("v2");
  expect(tryLiveUpdate).toHaveBeenCalledTimes(1);
  expect(useShownCutStore.getState().head).toBe(project.head);
  expect(useCaughtUpStore.getState().waiting).toBe(true);
  expect(hasHeldBackUpdate()).toBe(true);

  // Pausing catches up cleanly.
  usePlayerStore.getState().setPlaying(false);
  vi.advanceTimersByTime(SETTLE_MS);
  expect(useShownCutStore.getState().head).toBe("v2");
  expect(useCaughtUpStore.getState().waiting).toBe(false);

  // During reverse shuttle, hold back without asking the forward live player to absorb it.
  allow = true;
  tryLiveUpdate.mockClear();
  usePlayerStore.setState({ playing: true, shuttleRate: -2 });
  save("v3");
  expect(tryLiveUpdate).not.toHaveBeenCalled();
  expect(useShownCutStore.getState().head).toBe("v2");
  expect(useCaughtUpStore.getState().waiting).toBe(true);
});

it("keeps live-file waiting reminder independent of held-back sync updates", () => {
  open();
  setLiveFileWaiting(true);
  expect(useCaughtUpStore.getState().waiting).toBe(true);
  // An unrelated project store update with the same head must not wipe out the live-file reminder.
  const cur = useProjectStore.getState().current!;
  useProjectStore.setState({ current: { ...cur } });
  expect(useCaughtUpStore.getState().waiting).toBe(true);
  setLiveFileWaiting(false);
  expect(useCaughtUpStore.getState().waiting).toBe(false);
});
