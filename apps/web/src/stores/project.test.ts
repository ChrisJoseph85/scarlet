// @vitest-environment happy-dom
import { flushSaves } from "../lib/pendingSaves";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { archivedMixName, filterBranchReview, fullRenderContext, type Learning, type ProjectDetail, type TaskEvent } from "@scarlet/shared";
import { lastStep, recordUndo, useUndoStore } from "../lib/undo";
import { api } from "../lib/client";
import * as client from "../lib/client";
import { flushAppLog, startAppLog, stopAppLog } from "../lib/appLog";
import { leaveProject, startRealtime } from "../lib/realtime";
import { buildDb, PRJ } from "../lib/mock/fixtures";
import { useModelPreferences } from "./modelPicker";
import { useUiStore } from "./ui";
import { selectHeadRender, useProjectStore, type ProjectData } from "./project";

const initial = useProjectStore.getState();
beforeEach(() => {
  vi.spyOn(api, "learnings").mockResolvedValue({ learnings: [] });
  vi.spyOn(api, "projectUsage").mockResolvedValue({ by: "task", groups: [], total: {
    runs: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0,
    totalTokens: 0, firstAt: null, lastAt: null,
  } });
});
afterEach(() => {
  useProjectStore.setState(initial, true);
  // Putting the store back closes the project, which drops the store's wait to read it again: no timer reaches the next test.
  const waiting = vi.isFakeTimers() ? vi.getTimerCount() : 0;
  vi.useRealTimers();
  vi.restoreAllMocks();
  expect(waiting).toBe(0);
});

it("moves a retired mix's loaded requests and taskless suggestions before its name is reused", () => {
  const db = buildDb();
  const project = db.projects.find(p => p.id === PRJ)!;
  const seed = db.tasks.find(t => t.projectId === PRJ && t.kind === "edit")!;
  const task = { ...seed, context: { ...seed.context, branch: "Promo" } };
  const change = { ...db.changes.find(c => c.projectId === PRJ)!, taskId: undefined, branch: "Promo" };
  useProjectStore.setState({ current: { id: PRJ, project, timeline: null, media: project.media,
    changes: [change], notes: [], tasks: [task], renders: [], taskEvents: {} } });
  recordUndo({ kind: "revision", projectId: PRJ, branch: "Promo", branchId: "old", version: "v_old" });
  expect(lastStep(useUndoStore.getState().steps, PRJ, "Promo")).toBeDefined();
  const archived = archivedMixName("Promo");
  initial.applyEvent({ type: "branch.historyMoved", projectId: PRJ, from: "Promo", to: archived, branchId: "old" });
  const current = useProjectStore.getState().current!;
  expect(lastStep(useUndoStore.getState().steps, PRJ, "Promo")).toBeUndefined();
  expect(filterBranchReview(current, "Promo")).toMatchObject({ tasks: [], changes: [] });
  expect(filterBranchReview(current, archived)).toMatchObject({ tasks: [{ id: task.id }], changes: [{ id: change.id }] });
  // A duplicate transport notification for the old name leaves newer Undo entries alone.
  recordUndo({ kind: "revision", projectId: PRJ, branch: "Promo", branchId: "replacement", version: "v_new" });
  initial.applyEvent({ type: "branch.historyMoved", projectId: PRJ, from: "Promo", to: archived, branchId: "old" });
  expect(lastStep(useUndoStore.getState().steps, PRJ, "Promo")).toMatchObject({ version: "v_new" });
  // A late orphan archive event without a branchId (e.g. from leftover pre-identity history under a reused name)
  // moves only unscoped legacy items and leaves the live mix's identified history and Undo steps intact.
  const liveTask = { ...seed, id: "task_live_short", context: { ...seed.context, branch: "Short", branchId: "promo_id" } };
  const legacyOrphan = { ...seed, id: "task_legacy_short", context: { ...seed.context, branch: "Short", branchId: undefined } };
  useProjectStore.setState(s => ({ current: s.current && { ...s.current, tasks: [liveTask, legacyOrphan] } }));
  recordUndo({ kind: "revision", projectId: PRJ, branch: "Short", branchId: "promo_id", version: "v_live" });
  const shortArchived = archivedMixName("Short");
  initial.applyEvent({ type: "branch.historyMoved", projectId: PRJ, from: "Short", to: shortArchived });
  const afterOrphan = useProjectStore.getState().current!;
  expect(filterBranchReview(afterOrphan, "Short").tasks.map(t => t.id)).toEqual(["task_live_short"]);
  expect(filterBranchReview(afterOrphan, shortArchived).tasks.map(t => t.id)).toEqual(["task_legacy_short"]);
  expect(lastStep(useUndoStore.getState().steps, PRJ, "Short")).toMatchObject({ version: "v_live" });
  useUndoStore.setState({ steps: [] });
});

it("recognizes the same mix after a missed rename event and skips its Undo after a missed deletion", () => {
  const db = buildDb();
  const project = { ...db.projects.find(p => p.id === PRJ)!, branch: "Promo", branchId: "old" };
  const current = { id: PRJ, project, timeline: null, media: project.media, changes: [], notes: [], tasks: [], renders: [], taskEvents: {} };
  useProjectStore.setState({ current });
  recordUndo({ kind: "revision", projectId: PRJ, version: "v_old" });
  try {
    useProjectStore.setState({ current: { ...current, project: { ...project, branch: "Renamed" } } });
    expect(lastStep(useUndoStore.getState().steps, PRJ)).toMatchObject({ version: "v_old" });
    useProjectStore.setState({ current: { ...current, project: { ...project, branchId: "replacement" } } });
    expect(lastStep(useUndoStore.getState().steps, PRJ)).toBeUndefined();
  } finally {
    useUndoStore.setState({ steps: [] });
  }
});

it("keeps a committed approval when the updated timeline cannot be loaded", async () => {
  const db = buildDb();
  const project = db.projects.find(p => p.id === PRJ)!;
  const prior = db.changes.find(c => c.state === "ready")!;
  useProjectStore.setState({ current: { id: PRJ, project, timeline: db.timelines[project.head!]!,
    media: project.media, changes: [prior], notes: [], tasks: [], renders: [], taskEvents: {} } });
  const approved = { change: { ...prior, state: "approved" as const }, project: { ...project, head: "new-head" }, outcome: "applied" as const };
  vi.spyOn(api, "approveChange").mockResolvedValue(approved);
  vi.spyOn(api, "workspace").mockRejectedValue(new Error("Unable to read workspace"));
  await expect(initial.approve(prior.id)).resolves.toEqual(approved);
  // The timeline that was read stays on screen until the new one is, and the conversation with it.
  expect(useProjectStore.getState().current).toMatchObject({
    project: { head: "new-head" }, changes: [approved.change], timeline: db.timelines[project.head!]!,
  });
  expect(useProjectStore.getState().current).not.toHaveProperty("reviewStatus");
});

it.each(["an undo", "a rejected edit"] as const)("keeps %s that went through when the updated timeline cannot be read at once, and reads it again", async action => {
  vi.useFakeTimers();
  const db = buildDb();
  const project = db.projects.find(p => p.id === PRJ)!;
  const prior = db.changes.find(c => c.state === "ready")!;
  useProjectStore.setState({ current: { id: PRJ, project, timeline: db.timelines[project.head!]!,
    media: project.media, changes: [prior], notes: [], tasks: [], renders: [], taskEvents: {} } });
  const moved = { ...project, head: "new-head" };
  const change = { ...prior, state: "approved" as const, toVersion: "new-head" };
  vi.spyOn(api, "historyEdit").mockResolvedValue({ project: moved, change });
  vi.spyOn(api, "rejectEdits").mockResolvedValue({ project: moved, change });
  const timeline = { ...db.timelines[project.head!]!, version: "new-head" };
  const read = vi.spyOn(api, "workspace").mockRejectedValueOnce(new Error("Unable to read workspace"))
    .mockResolvedValue({ project: moved, timeline } as never);
  if (action === "an undo") await expect(initial.historyEdit("v_old", "revert")).resolves.toBeUndefined();
  else await expect(initial.rejectEdits("thread_a", project.head!, [])).resolves.toBe("new-head");
  await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(1));
  expect(useProjectStore.getState().current).toMatchObject({ project: { head: "new-head" }, timeline: db.timelines[project.head!]! });
  // A second later the store reads the new timeline again by itself, and shows it.
  await vi.advanceTimersByTimeAsync(1000);
  expect(read).toHaveBeenCalledTimes(2);
  expect(useProjectStore.getState().current?.timeline?.version).toBe("new-head");
});

it.each(["an undo", "a rejected edit"] as const)("shows the timeline %s came back with, without reading it again", async action => {
  const db = buildDb();
  const project = db.projects.find(p => p.id === PRJ)!;
  const prior = db.changes.find(c => c.state === "ready")!;
  useProjectStore.setState({ current: { id: PRJ, project, timeline: db.timelines[project.head!]!,
    media: project.media, changes: [prior], notes: [], tasks: [], renders: [], taskEvents: {} } });
  const moved = { ...project, head: "new-head" };
  const change = { ...prior, state: "approved" as const, toVersion: "new-head" };
  const timeline = { ...db.timelines[project.head!]!, version: "new-head" };
  vi.spyOn(api, "historyEdit").mockResolvedValue({ project: moved, change, timeline });
  vi.spyOn(api, "rejectEdits").mockResolvedValue({ project: moved, change, timeline });
  const read = vi.spyOn(api, "workspace");
  if (action === "an undo") await initial.historyEdit("v_old", "revert");
  else await expect(initial.rejectEdits("thread_a", project.head!, [])).resolves.toBe("new-head");
  expect(useProjectStore.getState().current).toMatchObject({ project: { head: "new-head" }, timeline: { version: "new-head" } });
  // The engine's word that the head moved, arriving after, reads nothing either.
  initial.applyEvent({ type: "project.updated", projectId: PRJ, project: moved });
  expect(read).not.toHaveBeenCalled();
});

it.each(["switch", "delete"] as const)("refreshes the selected mix in place after %s, reading only what changed", async action => {
  const { db, project, current } = open();
  const summary = db.summaries[PRJ]!;
  const other = { ...summary, id: "other" };
  useProjectStore.setState({ list: [other, summary] });
  const next = { ...project, branch: "Fallback", updatedAt: "2026-12-05T10:30:00.000Z", settings: { ...project.settings, fps: 25 } };
  const changed = { ...next, branch: "Final", head: "new-head", settings: { ...next.settings, fps: 24 } };
  const save = (name: string) => action === "switch" ? initial.switchBranch(name) : initial.deleteBranch(name);
  const respond = action === "switch" ? vi.spyOn(api, "switchBranch") : vi.spyOn(api, "deleteBranch");
  respond.mockResolvedValueOnce({ project: next }).mockResolvedValueOnce({ project: changed });
  const branches = vi.spyOn(api, "branches").mockResolvedValue({ branches: [] });
  const renders = vi.spyOn(api, "renders").mockResolvedValue({ renders: [] });
  const workspace = vi.spyOn(api, "workspace").mockResolvedValue({
    project: changed, timeline: { ...current.timeline!, version: changed.head },
  });

  await expect(save(action === "switch" ? "Fallback" : "main")).resolves.toBe(next);
  expect(workspace).not.toHaveBeenCalled();
  expect(renders).toHaveBeenCalledTimes(1);
  expect(useProjectStore.getState().list[0]).toBe(other);
  expect(useProjectStore.getState().list[1]).toMatchObject({ settings: next.settings, updatedAt: next.updatedAt });

  await expect(save(action === "switch" ? "Final" : "Fallback")).resolves.toBe(changed);
  expect(workspace).toHaveBeenCalledTimes(1);
  expect(branches).toHaveBeenCalledTimes(2);
  expect(renders).toHaveBeenCalledTimes(1);
  expect(store().timeline?.version).toBe(changed.head);
  expect(useProjectStore.getState().list[1]).toMatchObject({ head: changed.head, settings: changed.settings });
});

it.each(["switch", "delete"] as const)("compares with the mix before %s even if the client mutates the open project", async action => {
  const { project, current } = open();
  const branches = vi.spyOn(api, "branches").mockResolvedValue({ branches: [] });
  const renders = vi.spyOn(api, "renders").mockResolvedValue({ renders: [] });
  const workspace = vi.spyOn(api, "workspace").mockImplementation(async () => ({
    project, timeline: { ...current.timeline!, version: project.head! },
  }));
  // The native demo may update the same project object before it returns a copy.
  if (action === "switch") {
    vi.spyOn(api, "switchBranch").mockImplementation(async () => {
      project.head = "other-cut";
      return { project: { ...project } };
    });
    await initial.switchBranch("Other");
    expect(workspace).toHaveBeenCalledTimes(1);
    expect(store().timeline?.version).toBe("other-cut");
    expect(renders).not.toHaveBeenCalled();
  } else {
    vi.spyOn(api, "deleteBranch").mockImplementation(async () => {
      project.settings.fps = 25;
      return { project: { ...project } };
    });
    await initial.deleteBranch("main");
    expect(renders).toHaveBeenCalledTimes(1);
    expect(workspace).not.toHaveBeenCalled();
  }
  expect(branches).toHaveBeenCalledTimes(1);
});

it.each(["cut", "edit"] as const)("returns a moved %s edge immediately and waits for the timeline when it removes the edit", async kind => {
  const { db, project, current } = open();
  const edit = { changeId: "edit", spot: 0, label: "Edit", range: { start: 1, end: 3 } };
  const cut = { ...edit, at: 1, before: { version: "base", removed: edit.range } };
  const adjust = (head: string, end: number) => kind === "cut"
    ? initial.adjustCut("thread", head, cut, { start: 1, end })
    : initial.adjustEdit("thread", head, edit, { start: 1, end });
  const moved = { ...project, head: "moved" };
  const removed = { ...project, head: "removed" };
  const change = { ...db.changes.find(c => c.projectId === PRJ)!, toVersion: "proposal", appliedVersion: moved.head };
  const save = kind === "cut" ? vi.spyOn(api, "adjustCut") : vi.spyOn(api, "adjustEdit");
  save.mockResolvedValueOnce({ project: moved, change })
    .mockResolvedValueOnce({ project: removed, change: { ...change, appliedVersion: undefined, toVersion: removed.head, rejects: true } });
  let finish!: () => void;
  const read = vi.spyOn(api, "workspace").mockImplementation(() => new Promise(resolve => {
    const project = store().project;
    finish = () => resolve({ project, timeline: { ...current.timeline!, version: project.head! } });
  }));
  await expect(adjust(project.head!, 2)).resolves.toEqual({ version: "moved", rejected: false });
  expect(read).toHaveBeenCalledTimes(1);
  expect(store().timeline).toBe(current.timeline);
  finish();
  await vi.waitFor(() => expect(store().timeline?.version).toBe("moved"));

  const done = vi.fn();
  const removal = adjust("moved", 1).then(done);
  await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(2));
  expect(done).not.toHaveBeenCalled();
  finish();
  await removal;
  expect(done).toHaveBeenCalledExactlyOnceWith({ version: "removed", rejected: true });
  expect(store().timeline?.version).toBe("removed");
});

it("reads the timeline again when a project update moved its head and the first read fails", async () => {
  vi.useFakeTimers();
  const { db, project } = open();
  const moved = { ...project, head: "new-head" };
  vi.spyOn(api, "updateProject").mockResolvedValue({ project: moved });
  const timeline = { ...db.timelines[project.head!]!, version: "new-head" };
  const read = vi.spyOn(api, "workspace").mockRejectedValueOnce(new Error("Unable to read workspace"))
    .mockResolvedValue({ project: moved, timeline } as never);
  await initial.updateProject({ mediaPaused: true });
  await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(1));
  expect(store()).toMatchObject({ project: { head: "new-head" }, timeline: db.timelines[project.head!]! });
  // A second later the store reads the new timeline again by itself, and shows it.
  await vi.advanceTimersByTimeAsync(1000);
  expect(read).toHaveBeenCalledTimes(2);
  expect(store().timeline?.version).toBe("new-head");
});

it("skips unchanged library refreshes and immediately publishes changed review counts", async () => {
  const summary = buildDb().summaries[PRJ]!;
  const other = { ...summary, id: "other" };
  const apiList = vi.spyOn(api, "projects").mockResolvedValue({ projects: [other, summary] });
  await initial.loadList();
  const before = useProjectStore.getState();
  apiList.mockResolvedValue({ projects: structuredClone([other, summary]) });
  await initial.loadList();
  expect(useProjectStore.getState()).toBe(before);
  apiList.mockResolvedValue({ projects: [{ ...summary, pendingChanges: summary.pendingChanges + 1 }, structuredClone(other)] });
  await initial.loadList();
  expect(useProjectStore.getState().list[1]).toBe(before.list[0]);
  expect(useProjectStore.getState().list[0]!.pendingChanges).toBe(summary.pendingChanges + 1);
});

it("distinguishes a pending or failed Learnings read from a confirmed empty list", async () => {
  const project = buildDb().projects.find(p => p.id === PRJ)!;
  vi.spyOn(api, "workspace").mockResolvedValue({ project, timeline: null });
  vi.spyOn(api, "changes").mockResolvedValue({ changes: [] });
  vi.spyOn(api, "notes").mockResolvedValue({ notes: [] });
  vi.spyOn(api, "tasks").mockResolvedValue({ tasks: [] });
  let fail!: () => void;
  vi.mocked(api.learnings).mockImplementationOnce(() => new Promise((_, reject) => { fail = () => reject(new Error("Offline")); }));
  await initial.load(PRJ);
  expect(store().learningsStatus).toBe("loading");
  fail();
  await vi.waitFor(() => expect(store().learningsStatus).toBe("error"));
  await initial.loadLearnings();
  expect(store().learningsStatus).toBeUndefined();
  expect(store().learnings).toEqual([]);
});

it("opens the monitor from one snapshot while preserving edits and imports that arrive during loading", async () => {
  const db = buildDb();
  const project = { ...db.projects[0]!, id: PRJ, media: [] };
  const media = { ...db.media[PRJ]![0]!, status: "ready" as const };
  const task = { ...db.tasks[0]!, projectId: PRJ };
  let readSnapshot!: (snapshot: Pick<ProjectDetail, "project" | "timeline">) => void;
  let readTasks!: (response: { tasks: typeof task[] }) => void;
  const snapshot = new Promise<Pick<ProjectDetail, "project" | "timeline">>(resolve => { readSnapshot = resolve; });
  vi.spyOn(api, "workspace").mockReturnValue(snapshot);
  const reread = vi.spyOn(api, "media");
  vi.spyOn(api, "changes").mockResolvedValue({ changes: [] });
  vi.spyOn(api, "notes").mockResolvedValue({ notes: [] });
  vi.spyOn(api, "tasks").mockImplementation(() => new Promise(resolve => { readTasks = resolve; }));
  const done = initial.load(PRJ);
  initial.applyEvent({ type: "media.updated", projectId: PRJ, media });
  initial.upsertMedia(PRJ, { ...media, status: "ingesting" });
  readSnapshot({ project, timeline: null });
  await snapshot;
  expect(useProjectStore.getState().current).toMatchObject({ media: [media], reviewStatus: "loading" });
  initial.applyEvent({ type: "task.updated", projectId: PRJ, task: { ...task, state: "done" } });
  readTasks({ tasks: [{ ...task, state: "running" }] });
  await done;
  expect(useProjectStore.getState().current?.tasks).toMatchObject([{ id: task.id, state: "done" }]);
  expect(reread).not.toHaveBeenCalled();
});

it("reads a new tab's history alongside the cut without losing updates received during the switch", async () => {
  const { db, project } = open();
  const id = "prj_next";
  const task = { ...db.tasks.find(t => t.kind === "edit")!, projectId: id };
  let finish!: (snapshot: Pick<ProjectDetail, "project" | "timeline">) => void;
  vi.spyOn(api, "workspace").mockImplementation(() => new Promise(resolve => { finish = resolve; }));
  const tasks = vi.spyOn(api, "tasks").mockResolvedValue({ tasks: [{ ...task, state: "running" }] });
  vi.spyOn(api, "changes").mockResolvedValue({ changes: [] });
  vi.spyOn(api, "notes").mockResolvedValue({ notes: [] });
  const done = initial.load(id, 0, {});
  expect(tasks).toHaveBeenCalledWith(id, undefined, "conversation");
  expect(useProjectStore.getState().current?.id).toBe(project.id);
  initial.applyEvent({ type: "task.updated", projectId: id, task: { ...task, state: "done" } });
  finish({ project: { ...project, id }, timeline: null });
  await done;
  expect(useProjectStore.getState().current).toMatchObject({ id, tasks: [{ id: task.id, state: "done" }] });
});

it("resnapshots after subscribing when the socket connects during a first project read made without one", async () => {
  let socket!: TestSocket;
  class TestSocket {
    static OPEN = 1;
    readyState = 0;
    onopen?: () => void;
    onmessage?: (event: { data: string }) => void;
    send = vi.fn();
    close = vi.fn();
    constructor() { socket = this; }
  }
  vi.stubGlobal("WebSocket", TestSocket);
  const db = buildDb();
  const project = db.projects.find(p => p.id === PRJ)!;
  let finishOld!: (value: { project: typeof project; timeline: null }) => void;
  const read = vi.spyOn(api, "workspace").mockImplementationOnce(() => new Promise(resolve => { finishOld = resolve; }))
    .mockResolvedValue({ project: { ...project, name: "After reconnect" }, timeline: null });
  vi.spyOn(api, "changes").mockResolvedValue({ changes: [] });
  vi.spyOn(api, "notes").mockResolvedValue({ notes: [] });
  vi.spyOn(api, "tasks").mockResolvedValue({ tasks: [] });
  // The read begins before there is any connection to wait for.
  const first = initial.load(PRJ);
  const stop = startRealtime();
  try {
    socket.readyState = TestSocket.OPEN;
    socket.onopen!();
    finishOld({ project, timeline: null });
    await first;
    expect(useProjectStore.getState().current).toBeNull();
    expect(read).toHaveBeenCalledTimes(1);
    socket.onmessage!({ data: JSON.stringify({ type: "project.subscribed", projectId: PRJ, found: true }) });
    await vi.waitFor(() => expect(useProjectStore.getState().current?.project.name).toBe("After reconnect"));
    expect(read).toHaveBeenCalledTimes(2);
  } finally {
    leaveProject(PRJ);
    stop();
    vi.unstubAllGlobals();
  }
});

it("reads a project opened while the socket connects once, after the engine confirms it is listening", async () => {
  let socket!: TestSocket;
  class TestSocket {
    static OPEN = 1;
    readyState = 0;
    onopen?: () => void;
    onmessage?: (event: { data: string }) => void;
    send = vi.fn();
    close = vi.fn();
    constructor() { socket = this; }
  }
  vi.stubGlobal("WebSocket", TestSocket);
  const db = buildDb();
  const project = db.projects.find(p => p.id === PRJ)!;
  const read = vi.spyOn(api, "workspace").mockResolvedValue({ project, timeline: null });
  vi.spyOn(api, "changes").mockResolvedValue({ changes: [] });
  vi.spyOn(api, "notes").mockResolvedValue({ notes: [] });
  vi.spyOn(api, "tasks").mockResolvedValue({ tasks: [] });
  const stop = startRealtime();
  try {
    const first = initial.load(PRJ);
    await Promise.resolve();
    // Nothing is read until the connection opens and the engine says it is listening.
    expect(read).not.toHaveBeenCalled();
    socket.readyState = TestSocket.OPEN;
    socket.onopen!();
    expect(socket.send).toHaveBeenCalledExactlyOnceWith(JSON.stringify({ type: "subscribe", projectId: PRJ }));
    expect(read).not.toHaveBeenCalled();
    socket.onmessage!({ data: JSON.stringify({ type: "project.subscribed", projectId: PRJ, found: true }) });
    // The initial pressure snapshot can follow the subscription before the workspace arrives.
    socket.onmessage!({ data: JSON.stringify({ type: "project.resources", projectId: PRJ, resources: { memory: "critical" } }) });
    await first;
    expect(useProjectStore.getState().current?.resources).toEqual({ memory: "critical" });
    expect(useProjectStore.getState().current?.project).toEqual(project);
    expect(read).toHaveBeenCalledTimes(1);
    expect(api.changes).toHaveBeenCalledTimes(1);
  } finally {
    leaveProject(PRJ);
    stop();
    vi.unstubAllGlobals();
  }
});

it("keeps the open computer's resource warning across reads and replaces it on recovery or a computer change", async () => {
  const { project } = open();
  vi.spyOn(api, "workspace").mockResolvedValue({ project, timeline: null });
  vi.spyOn(api, "changes").mockResolvedValue({ changes: [] });
  vi.spyOn(api, "notes").mockResolvedValue({ notes: [] });
  vi.spyOn(api, "tasks").mockResolvedValue({ tasks: [] });
  const disk = { level: "critical" as const, freeBytes: 1, criticalBytes: 1024 };
  const report = { type: "project.resources" as const, projectId: PRJ, resources: { disk, memory: "low" as const } };
  initial.applyEvent(report);
  initial.applyEvent({ ...report, projectId: "prj_elsewhere", resources: {} });
  await initial.load(PRJ);
  expect(store().resources).toEqual(report.resources);
  initial.applyEvent({ ...report, resources: { disk } });
  expect(store().resources).toEqual({ disk });
  initial.applyEvent({ ...report, resources: {} });
  expect(store().resources).toBeUndefined();
  initial.applyEvent(report);
  const saved = store();
  vi.spyOn(client, "activeDevice", "get").mockReturnValue("11111111-1111-4111-8111-111111111111");
  const read = initial.load(PRJ);
  expect(store().resources).toBeUndefined();
  await read;
  expect(store().resources).toBeUndefined();
  useProjectStore.setState({ current: null });
  const restored = initial.load(PRJ, 0, { workspace: saved });
  expect(store().resources).toBeUndefined();
  await restored;
  expect(store().resources).toBeUndefined();
  // A newer read takes over the same subscription before the earlier read has delivered its snapshot.
  const first = initial.load(PRJ);
  initial.applyEvent(report);
  await Promise.all([first, initial.load(PRJ)]);
  expect(store().resources).toEqual(report.resources);
});

it("keeps the last opened project when an earlier load or head refresh finishes late", async () => {
  const db = buildDb();
  const project = db.projects.find(p => p.id === PRJ)!;
  const detail = { project, summary: db.summaries[PRJ]!, timeline: null };
  const other = { ...detail, project: { ...project, id: "prj_other" }, summary: { ...detail.summary, id: "prj_other" } };
  const read = vi.spyOn(api, "workspace").mockResolvedValue(detail);
  vi.spyOn(api, "changes").mockResolvedValue({ changes: [] });
  vi.spyOn(api, "notes").mockResolvedValue({ notes: [] });
  vi.spyOn(api, "renders").mockResolvedValue({ renders: [] });
  vi.spyOn(api, "tasks").mockResolvedValue({ tasks: [] });
  vi.spyOn(api, "versions").mockResolvedValue({ versions: [] });
  vi.spyOn(api, "media").mockResolvedValue({ media: [] });
  await initial.load(PRJ);
  expect(api.versions).not.toHaveBeenCalled();
  expect(api.renders).not.toHaveBeenCalled();
  await initial.refreshFullRenders();
  expect(api.renders).toHaveBeenCalledExactlyOnceWith(PRJ, { kind: "full", version: "head" });
  await initial.loadVersions();
  await initial.loadVersions();
  expect(api.versions).toHaveBeenCalledExactlyOnceWith(PRJ);
  const release: Array<(response: Pick<ProjectDetail, "project" | "timeline">) => void> = [];
  read.mockImplementation(() => new Promise(resolve => release.push(resolve)));
  const refresh = initial.refreshHead();
  const reload = initial.load(PRJ);
  read.mockResolvedValue(other);
  await initial.load(other.project.id);
  for (const resolve of release) resolve(detail);
  await Promise.all([refresh, reload]);
  expect(useProjectStore.getState().current).toMatchObject({ id: other.project.id, project: other.project });
});

it("keeps a newer project update when the timeline refresh for its head finishes", async () => {
  const { current, project } = open();
  const moved = { ...project, head: "next", mediaPaused: false };
  const timeline = { ...current.timeline!, version: "next" };
  let release!: (detail: Pick<ProjectDetail, "project" | "timeline">) => void;
  const read = vi.spyOn(api, "workspace").mockImplementation(() => new Promise(resolve => { release = resolve; }));
  initial.applyEvent({ type: "project.updated", projectId: PRJ, project: moved });
  expect(read).toHaveBeenCalledExactlyOnceWith(PRJ);

  const paused = { ...moved, mediaPaused: true };
  vi.spyOn(api, "updateProject").mockImplementation(async () => {
    initial.applyEvent({ type: "project.updated", projectId: PRJ, project: paused });
    return { project: paused };
  });
  await initial.updateProject({ mediaPaused: true });
  release({ project: moved, timeline });

  await vi.waitFor(() => expect(store().timeline).toBe(timeline));
  expect(store().project).toEqual(paused);
});

it("reads a burst of new working cuts once more after the read that is out, not once each", async () => {
  const { current, project } = open();
  const release: Array<(detail: Pick<ProjectDetail, "project" | "timeline">) => void> = [];
  const read = vi.spyOn(api, "workspace").mockImplementation(() => new Promise(resolve => release.push(resolve)));
  for (const head of ["h1", "h2", "h3"]) initial.applyEvent({ type: "project.updated", projectId: PRJ, project: { ...project, head } });
  const asked = initial.refreshHead(PRJ);
  expect(read).toHaveBeenCalledTimes(1);
  release[0]!({ project: { ...project, head: "h1" }, timeline: { ...current.timeline!, version: "h1" } });
  await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(2));
  const last = { ...current.timeline!, version: "h3" };
  release[1]!({ project: { ...project, head: "h3" }, timeline: last });
  // Every caller waits for the read that began after it asked.
  await asked;
  expect(store().timeline).toBe(last);
  expect(read).toHaveBeenCalledTimes(2);
  // The burst is over: the next new working cut is read at once.
  initial.applyEvent({ type: "project.updated", projectId: PRJ, project: { ...project, head: "h4" } });
  expect(read).toHaveBeenCalledTimes(3);
  release[2]!({ project: { ...project, head: "h4" }, timeline: { ...current.timeline!, version: "h4" } });
  await vi.waitFor(() => expect(store().timeline?.version).toBe("h4"));
});

it.each([2, 3, 4])("uses the latest authoritative project when the head refresh returns revision %s", async rowRevision => {
  const { current, project } = open();
  const original = { ...project, rowRevision: 1 };
  useProjectStore.setState({ current: { ...current, project: original } });
  const read = { ...original, rowRevision, mediaPaused: rowRevision >= 3,
    settings: { ...project.settings, fps: rowRevision === 4 ? 24 : 30 } };
  const paused = { ...original, rowRevision: 3, mediaPaused: true };
  let release!: (detail: Pick<ProjectDetail, "project" | "timeline">) => void;
  vi.spyOn(api, "workspace").mockImplementation(() => new Promise(resolve => { release = resolve; }));
  const refresh = initial.refreshHead();
  initial.applyEvent({ type: "project.updated", projectId: PRJ, project: paused });
  release({ project: read, timeline: current.timeline });
  await refresh;

  const expected = rowRevision === 4 ? read : paused;
  expect(store().project).toEqual(expected);
  // A queued socket event can describe an earlier project than the GET already showed.
  initial.applyEvent({ type: "project.updated", projectId: PRJ, project: { ...original, rowRevision: 2 } });
  expect(store().project).toEqual(expected);
});

it("uses a newer workspace snapshot when a full filing event arrives during the read", async () => {
  const { current, project } = open();
  const before = { ...project, rowRevision: 1, completedThreads: {} };
  useProjectStore.setState({ current: { ...current, project: before } });
  const filed = { ...before, rowRevision: 2, completedThreads: { thread_a: "filed revision" } };
  const fetched = { ...before, rowRevision: 3, settings: { ...project.settings, fps: 24 } };
  let release!: (detail: Pick<ProjectDetail, "project" | "timeline">) => void;
  vi.spyOn(api, "workspace").mockImplementation(() => new Promise(resolve => { release = resolve; }));
  const refresh = initial.refreshHead();
  initial.applyEvent({ type: "project.updated", projectId: PRJ, project: filed });
  release({ project: fetched, timeline: current.timeline });
  await refresh;

  expect(store().project).toEqual(fetched);
});

it.each(["rename fails before refresh", "refresh finishes before rename fails"])("keeps a format read during a refused rename when %s", async order => {
  const { current, project } = open();
  const engine = { ...project, settings: { ...project.settings, fps: 24 },
    updatedAt: new Date(Date.parse(project.updatedAt!) + 1000).toISOString() };
  let release!: (detail: Pick<ProjectDetail, "project" | "timeline">) => void;
  vi.spyOn(api, "workspace").mockImplementation(() => new Promise(resolve => { release = resolve; }));
  let reject!: (err: Error) => void;
  vi.spyOn(api, "updateProject").mockImplementation(() => new Promise((_resolve, fail) => { reject = fail; }));
  const refresh = initial.refreshHead();
  const renaming = initial.updateProject({ name: "Pending name" });
  expect(store().project.name).toBe("Pending name");
  const refuse = async () => {
    reject(new Error("Rename failed"));
    await expect(renaming).rejects.toThrow("Rename failed");
  };
  if (order === "rename fails before refresh") await refuse();
  release({ project: engine, timeline: current.timeline });
  await refresh;
  if (order === "refresh finishes before rename fails") {
    expect(store().project.name).toBe("Pending name");
    await refuse();
  }
  expect(store().project).toEqual(engine);
});

it.each(["an undo", "an approval"] as const)("keeps a rename still being saved over the project %s brings, and lets it go if refused", async action => {
  const { db, project } = open();
  const prior = { ...db.changes.find(c => c.state === "ready")!, projectId: PRJ };
  useProjectStore.setState({ current: { ...store(), changes: [prior] } });
  const moved = { ...project, head: "v_moved" };
  vi.spyOn(api, "workspace").mockImplementation(async () => ({ project: moved, timeline: null }));
  vi.spyOn(api, "historyEdit").mockResolvedValue({ project: moved, change: { ...prior, toVersion: "v_moved" } });
  vi.spyOn(api, "approveChange").mockResolvedValue({ change: { ...prior, state: "approved" }, project: moved, outcome: "applied" });
  let refuse!: (err: Error) => void;
  vi.spyOn(api, "updateProject").mockImplementation(() => new Promise((_resolve, fail) => { refuse = fail; }));
  const renaming = initial.updateProject({ name: "Pending name" });
  if (action === "an undo") await initial.historyEdit("v_old", "revert");
  else await initial.approve(prior.id);
  expect(store().project).toEqual({ ...moved, name: "Pending name" });
  // Refused, the name the engine has comes back, on the project as it is now.
  refuse(new Error("Rename failed"));
  await expect(renaming).rejects.toThrow("Rename failed");
  expect(store().project).toEqual(moved);
});

it("preserves a ready media event that beats the import response", () => {
  const db = buildDb();
  const project = db.projects.find(p => p.id === PRJ)!;
  const media = db.media[PRJ]![0]!;
  useProjectStore.setState({ current: {
    id: PRJ, project, timeline: null, media: [], changes: [], notes: [],
    renders: [], tasks: [], taskEvents: {}, versions: [],
  } });
  initial.applyEvent({ type: "media.updated", projectId: PRJ, media: { ...media, status: "ready" } });
  initial.upsertMedia(PRJ, { ...media, status: "ingesting" });
  expect(useProjectStore.getState().current?.media[0]?.status).toBe("ready");
});

it("removes a finished head render the engine invalidated and keeps concurrent new completions", async () => {
  const db = buildDb();
  const project = db.projects.find(p => p.id === PRJ)!;
  const stale = db.renders.find(r => r.kind === "full")!;
  const newer = { ...stale, id: "new-render" };
  const historical = { ...stale, id: "past", version: "past-version" };
  useProjectStore.setState({ current: { id: PRJ, project, timeline: null, media: [], changes: [], notes: [],
    renders: [stale, historical], tasks: [], taskEvents: {} } });
  const keys = { context: fullRenderContext(project), preview: stale.key, delivery: "delivery" };
  vi.spyOn(api, "renders").mockResolvedValue({ renders: [], fullRenderKeys: keys });
  const lookup = initial.refreshFullRenders();
  initial.applyEvent({ type: "render.updated", projectId: PRJ, render: newer });
  await lookup;
  expect(useProjectStore.getState().current?.renders.map(r => r.id)).toEqual(["past", "new-render"]);
});

it("refreshes renders in place without undoing later completions or removals", async () => {
  const { db, current, project } = open();
  const movie = db.renders.find(r => r.kind === "full")!;
  const pending = { ...movie, state: "running" as const };
  const removed = { ...pending, id: "removed" };
  const ongoing = { ...pending, id: "ongoing" };
  const added = { ...movie, id: "added" };
  const updated = { ...movie, id: ongoing.id };
  const keys = { context: fullRenderContext(project), preview: movie.key, delivery: "delivery" };
  useProjectStore.setState({ current: { ...current, renders: [pending, removed, ongoing] } });
  vi.spyOn(api, "renders").mockResolvedValue({ renders: [added, pending, updated, removed], fullRenderKeys: keys });
  const refresh = initial.refreshFullRenders();
  initial.applyEvent({ type: "render.updated", projectId: PRJ, render: movie });
  useProjectStore.setState({ current: { ...store(), renders: store().renders.filter(r => r !== removed) } });
  await refresh;
  expect(store().renders).toEqual([movie, updated, added]);
  expect(store().renders[0]).toBe(movie);
});

it("keeps private choices on requests and out of the shared log", async () => {
  const task = buildDb().tasks[0]!;
  const choice = { agent: task.agent, model: crypto.randomUUID() };
  const send = vi.spyOn(api, "createTask").mockResolvedValue({ task });
  vi.spyOn(api, "retryTask").mockResolvedValue({ task });
  vi.spyOn(api, "answerTask").mockResolvedValue({ task });
  const lines: string[] = [];
  startAppLog(batch => { lines.push(...batch); });
  try {
    await initial.createTask(PRJ, { ...choice, kind: "edit", instruction: "Edit" });
    await initial.retryTask(task.id, choice);
    await initial.answerTask(task.id, "Yes", undefined, choice);
    flushAppLog();
    expect(send).toHaveBeenCalledWith(PRJ, expect.objectContaining(choice));
    const requests = lines.filter(line => line.startsWith("[request]"));
    expect(requests).toHaveLength(3);
    for (const line of requests) {
      expect(line).toContain(`task=${task.id}`);
      expect(line).not.toContain(choice.model);
      expect(line).not.toContain("agent=");
    }
  } finally {
    stopAppLog();
  }
});

it("keeps a first-cut task in its initiating project and preserves newer worker events", async () => {
  const db = buildDb();
  const project = db.projects.find(p => p.id === PRJ)!;
  const current = { id: PRJ, project, timeline: null, media: [], changes: [], notes: [],
    renders: [], tasks: [], taskEvents: {}, versions: [] };
  const task = { ...db.tasks[0]!, projectId: PRJ, state: "queued" as const };
  const make = () => initial.createTask(PRJ, { kind: "edit", agent: task.agent, instruction: "Make first cut" });
  const send = vi.spyOn(api, "createTask").mockResolvedValue({ task });
  useProjectStore.setState({ current });
  const first = make();
  useProjectStore.setState({ current: { ...current, id: "other-project" } });
  await first;
  expect(useProjectStore.getState().current?.tasks).toEqual([]);

  useProjectStore.setState({ current });
  const second = make();
  initial.applyEvent({ type: "task.updated", projectId: PRJ, task: { ...task, state: "running" } });
  await second;
  expect(send).toHaveBeenCalledTimes(2);
  expect(useProjectStore.getState().current?.tasks).toMatchObject([{ id: task.id, state: "running" }]);
});

it("keeps late note and optimistic rollback results in the original project", async () => {
  const db = buildDb();
  const [a, b] = db.projects;
  const data = (project: NonNullable<typeof a>): ProjectData => ({
    id: project.id, project, timeline: null, media: project.media,
    changes: [], notes: [], renders: [], tasks: [], taskEvents: {}, versions: [],
  });
  const other = data(b!);
  useProjectStore.setState({ current: data(a!) });
  const readHead = vi.spyOn(api, "workspace");
  vi.spyOn(api, "createNote").mockResolvedValue({ note: db.notes[0]! });
  vi.spyOn(api, "updateProject").mockRejectedValue(new Error("rename failed"));

  const note = initial.createNote(PRJ, { time: 0, text: "A only" });
  const failed = initial.updateProject({ name: "Pending" });
  useProjectStore.setState({ current: other });
  await Promise.all([note, expect(failed).rejects.toThrow("rename failed")]);

  expect(readHead).not.toHaveBeenCalled();
  expect(useProjectStore.getState().current).toBe(other);
});

it("keeps a transcription's place in line when the socket is ahead of the request that started it", async () => {
  const db = buildDb();
  const project = db.projects.find(p => p.id === PRJ)!;
  const created = { ...db.tasks.find(t => t.kind === "transcribe") ?? db.tasks[0]!, id: "task_transcribe_new", kind: "transcribe" as const,
    state: "running" as const, finishedAt: undefined, progress: undefined };
  // The engine has already said this one waits behind another recording.
  const waiting = { ...created, progress: { stage: "queued" as const, fraction: 0 } };
  useProjectStore.setState({ current: { id: PRJ, project, timeline: db.timelines[project.head!]!,
    media: project.media, changes: [], notes: [], tasks: [waiting], renders: [], taskEvents: {} } });
  vi.spyOn(api, "transcribe").mockResolvedValue({ task: created });
  await expect(initial.transcribe("media_1")).resolves.toBe(waiting);
  expect(useProjectStore.getState().current!.tasks).toEqual([waiting]);
});

it("doesn't put a request back in line when the answer's reply arrives after Scarlet picked it up", async () => {
  const db = buildDb();
  const project = db.projects.find(p => p.id === PRJ)!;
  const asked = { ...db.tasks.find(t => t.kind !== "transcribe")!, id: "task_asking", state: "waiting_for_user" as const, question: "Smaller by how much?", finishedAt: undefined };
  // The socket has already said the answered request is running again.
  const running = { ...asked, state: "running" as const, question: null };
  useProjectStore.setState({ current: { id: PRJ, project, timeline: db.timelines[project.head!]!,
    media: project.media, changes: [], notes: [], tasks: [running], renders: [], taskEvents: {} } });
  vi.spyOn(api, "answerTask").mockResolvedValue({ task: { ...asked, state: "queued", question: null } });
  await initial.answerTask("task_asking", "By half.");
  expect(useProjectStore.getState().current!.tasks).toEqual([running]);
  // With the socket not there yet, the reply is what the store has.
  useProjectStore.setState({ current: { ...useProjectStore.getState().current!, tasks: [asked] } });
  await initial.answerTask("task_asking", "By half.");
  expect(useProjectStore.getState().current!.tasks[0]).toMatchObject({ state: "queued", question: null });
});

it("keeps a queued request's hold, new words and early start as the engine answers, unless the socket has it running", async () => {
  const { db } = open();
  const queued = { ...db.tasks.find(t => t.kind !== "transcribe")!, id: "task_queued", projectId: PRJ, state: "queued" as const };
  const running = { ...queued, state: "running" as const };
  const held = { ...queued, heldForRewording: true } as typeof queued;
  vi.spyOn(api, "holdForRewording").mockResolvedValue({ task: held });
  vi.spyOn(api, "rewordTask").mockResolvedValue({ task: { ...queued, instruction: "Shorter" } });
  vi.spyOn(api, "startBeforeCalls").mockResolvedValue({ task: queued });
  open({ tasks: [queued] });
  await initial.holdForRewording(queued.id, true);
  expect(store().tasks).toEqual([held]);
  await initial.rewordTask(queued.id, "Shorter", ["skl_dialogue"]);
  expect(api.rewordTask).toHaveBeenCalledExactlyOnceWith(queued.id, "Shorter", ["skl_dialogue"]);
  expect(store().tasks[0]!.instruction).toBe("Shorter");
  // Scarlet picked it up before the answer came back: the answer doesn't put it back in line.
  open({ tasks: [running] });
  await initial.startBeforeCalls(queued.id);
  await initial.holdForRewording(queued.id, false);
  expect(store().tasks).toEqual([running]);
});

it("keeps a learning the editor revised or declined as the engine answers, and sends nothing with no project open", async () => {
  const { db } = open();
  const rule: Learning = { id: "lrn_1", projectId: PRJ, rule: "Leave the breath.", said: "Keep the breath.", taskId: db.tasks[0]!.id,
    skillId: "skl_dialogue", state: "suggested" };
  open({ learnings: [rule] });
  vi.spyOn(api, "reviseLearning").mockResolvedValue({ learning: { ...rule, rule: "Leave the breath before a punchline." } });
  vi.spyOn(api, "declineLearning").mockResolvedValue({ learning: { ...rule, state: "declined" } as Learning });
  await initial.reviseLearning(rule.id, "Leave the breath before a punchline.");
  expect(api.reviseLearning).toHaveBeenCalledExactlyOnceWith(PRJ, rule.id, { rule: "Leave the breath before a punchline." });
  expect(store().learnings).toEqual([{ ...rule, rule: "Leave the breath before a punchline." }]);
  await initial.declineLearning(rule.id);
  expect(api.declineLearning).toHaveBeenCalledExactlyOnceWith(PRJ, rule.id);
  expect(store().learnings).toEqual([{ ...rule, state: "declined" }]);
  useProjectStore.setState({ current: null });
  await initial.reviseLearning(rule.id, "Again");
  await initial.declineLearning(rule.id);
  expect(api.reviseLearning).toHaveBeenCalledTimes(1);
  expect(api.declineLearning).toHaveBeenCalledTimes(1);
});

/** The sample project open in the store, as a page would have it. */
function open(extra: Partial<ProjectData> = {}) {
  const db = buildDb();
  const project = db.projects.find(p => p.id === PRJ)!;
  const current: ProjectData = { id: PRJ, project, timeline: db.timelines[project.head!]!, media: project.media,
    changes: [], notes: [], tasks: [], renders: [], taskEvents: {}, ...extra };
  useProjectStore.setState({ current, status: "ready" });
  return { db, project, current };
}
const said = (id: string, second: number, text = id): TaskEvent => ({ id, type: "log", text, at: new Date(Date.UTC(2026, 9, 30, 12, 0, second)).toISOString() });
const store = () => useProjectStore.getState().current!;

it("invalidates edited previews once per audio or source change even when the timeline version stays the same", async () => {
  const { project } = open();
  const original = project.media[0]!;
  const updated = { ...original, audioTrack: 2 };
  const lookup = vi.spyOn(api, "renders").mockResolvedValue({ renders: [] });
  vi.spyOn(api, "setMediaAudioTrack").mockImplementation(async () => {
    initial.applyEvent({ type: "media.updated", projectId: PRJ, media: updated });
    return { media: updated };
  });
  await initial.setMediaAudioTrack(original.id, 2);
  expect(store().renderSettingsRevision).toBe(1);
  expect(store().sourcePreviewRevisions?.[original.id]).toBe(1);
  initial.applyEvent({ type: "media.updated", projectId: PRJ, media: { ...updated, name: "Renamed" } });
  expect(lookup).toHaveBeenCalledTimes(1);
  vi.spyOn(api, "relinkMedia").mockResolvedValue({ media: { ...updated, path: "replacement.mov" } });
  await initial.relinkMedia(original.id, "replacement.mov");
  expect(store().renderSettingsRevision).toBe(2);
  expect(lookup).toHaveBeenCalledTimes(2);
  expect(store().project.head).toBe(project.head);
});

it("rechecks links as a drive wakes up without opening Media and stops when found or closed", async () => {
  vi.useFakeTimers();
  const { project } = open();
  const clip = { ...project.media[0]!, storage: "linked" as const, path: "camera.mov", missing: true };
  vi.spyOn(api, "workspace").mockResolvedValue({ project: { ...project, media: [clip] }, timeline: null });
  vi.spyOn(api, "changes").mockResolvedValue({ changes: [] });
  vi.spyOn(api, "notes").mockResolvedValue({ notes: [] });
  vi.spyOn(api, "tasks").mockResolvedValue({ tasks: [] });
  const check = vi.spyOn(api, "mediaStatus").mockResolvedValueOnce({ media: [clip] })
    .mockResolvedValue({ media: [{ ...clip, missing: undefined }] });
  await initial.load(PRJ);
  expect(store().media[0]?.missing).toBe(true);
  await vi.advanceTimersByTimeAsync(1000);
  expect(check).toHaveBeenCalledExactlyOnceWith(PRJ, [clip.id], false, expect.any(AbortSignal));
  expect(store().media[0]?.missing).toBe(true);
  await vi.advanceTimersByTimeAsync(2000);
  expect(store().media[0]?.missing).toBeUndefined();
  await vi.advanceTimersByTimeAsync(30_000);
  expect(check).toHaveBeenCalledTimes(2);
  await initial.load(PRJ);
  useProjectStore.setState({ current: null });
  await vi.advanceTimersByTimeAsync(30_000);
  expect(check).toHaveBeenCalledTimes(2);
});

it("shares simultaneous checks and only asks for the missing links, 100 at a time", async () => {
  const { project } = open();
  const clip = { ...project.media[0]!, storage: "linked" as const, path: "camera.mov", missing: true };
  const missing = Array.from({ length: 205 }, (_, i) => ({ ...clip, id: "missing-" + i }));
  const present = { ...clip, id: "present", missing: undefined };
  const local = { ...clip, id: "local", storage: "library" as const };
  open({ media: [present, ...missing, local] });
  const all = vi.spyOn(api, "media");
  const check = vi.spyOn(api, "mediaStatus").mockImplementation(async (_, ids) => ({
    media: ids.map(id => ({ ...clip, id, missing: undefined })),
  }));
  const reads = [initial.recheckMissingMedia(), initial.recheckMissingMedia(), initial.recheckMissingMedia()];
  expect(check).toHaveBeenCalledOnce();
  const moved = { ...missing[0]!, path: "moved.mov" };
  initial.applyEvent({ type: "media.updated", projectId: PRJ, media: moved });
  await Promise.all(reads);
  expect(check.mock.calls.map(([, ids]) => ids.length)).toEqual([100, 100, 5]);
  expect(check.mock.calls.flatMap(([, ids]) => ids)).toEqual(missing.map(m => m.id));
  expect(all).not.toHaveBeenCalled();
  expect(store().media.filter(m => m.missing)).toEqual([moved, local]);
});

it("stops the current check and skips later batches when the project closes", async () => {
  const { project } = open();
  const clip = { ...project.media[0]!, storage: "linked" as const, path: "camera.mov", missing: true };
  open({ media: Array.from({ length: 101 }, (_, i) => ({ ...clip, id: "clip-" + i })) });
  const check = vi.spyOn(api, "mediaStatus").mockResolvedValue({ media: [clip] });
  const pending = initial.recheckMissingMedia();
  useProjectStore.setState({ current: null });
  await pending;
  expect(check).toHaveBeenCalledOnce();
  expect(check.mock.calls[0]![3].aborted).toBe(true);
});

it("clears a stale missing flag on a workspace read without replacing newer media or trusting an unrelated path", async () => {
  const { project } = open();
  const clip = { ...project.media[0]!, storage: "linked" as const, path: "camera.mov", missing: true };
  const media = [clip, { ...clip, id: "changed" }, { ...clip, id: "other" }, { ...clip, id: "gone" }];
  open({ media });
  const checked = media.map(m => ({ ...m, missing: undefined, path: m.id === "other" ? "elsewhere.mov" : m.path }));
  vi.spyOn(api, "workspace").mockResolvedValue({ project: { ...project, media: checked }, timeline: null });
  const pending = initial.refreshHead(PRJ);
  const newer = { ...media[1]!, transcriptId: "new-transcript" };
  initial.applyEvent({ type: "media.updated", projectId: PRJ, media: newer });
  initial.applyEvent({ type: "media.removed", projectId: PRJ, mediaId: "gone" });
  await pending;
  expect(store().media).toEqual([{ ...clip, missing: undefined }, newer, media[2]]);
});

it("doesn't put a new request back in line when the reply that made it arrives after Scarlet picked it up", async () => {
  const { db, project, current } = open();
  const queued = { ...db.tasks.find(t => t.kind !== "transcribe")!, id: "task_new", projectId: PRJ, state: "queued" as const, finishedAt: undefined };
  // The engine tells the socket before it answers: by then Scarlet has the request.
  const claimed = { ...queued, state: "claimed" as const };
  const note = { ...db.notes[0]!, id: "note_new", projectId: PRJ };
  const change = { ...db.changes.find(c => c.state === "ready")!, projectId: PRJ };
  vi.spyOn(api, "createNote").mockResolvedValue({ note, task: queued });
  // An approval that overlaps a newer edit is sent back to Scarlet, as a request of its own.
  vi.spyOn(api, "approveChange").mockResolvedValue({ change, project, outcome: "sent_back", task: queued });
  vi.spyOn(api, "workspace").mockResolvedValue({ project, timeline: current.timeline });
  const typed = () => initial.createNote(PRJ, { time: 3, text: "Tighten this" });
  const approved = () => initial.approve(change.id);
  open({ changes: [change], tasks: [claimed] });
  await typed();
  expect(store().tasks).toEqual([claimed]);
  await approved();
  expect(store().tasks).toEqual([claimed]);
  // With the socket not there yet, the reply is what the store has.
  for (const send of [typed, approved]) {
    open({ changes: [change] });
    await send();
    expect(store().tasks).toEqual([queued]);
  }
});

it("keeps a project update received while a rename is failing", async () => {
  const { project } = open();
  let fail!: (err: Error) => void;
  vi.spyOn(api, "updateProject").mockImplementation(() => new Promise((_resolve, reject) => { fail = reject; }));
  const renaming = initial.updateProject({ name: "Pending name" });
  expect(store().project.name).toBe("Pending name");
  const newer = { ...project, mediaPaused: true, name: "Name from the engine" };
  initial.applyEvent({ type: "project.updated", projectId: PRJ, project: newer });
  fail(new Error("Rename failed"));
  await expect(renaming).rejects.toThrow("Rename failed");
  expect(store().project).toBe(newer);
});

it("uses the latest project model immediately and saves rapid picks in order across live updates", async () => {
  const { project } = open();
  const first = { agent: "ollama", model: "qwen3:8b" } as const;
  const last = { agent: "codex", model: "gpt-6.1-sol", effort: "high", serviceTier: "priority" } as const;
  let release!: (response: { project: ProjectData["project"] }) => void;
  const save = vi.spyOn(api, "updateProject")
    .mockImplementationOnce(() => new Promise(resolve => { release = resolve; }))
    .mockResolvedValueOnce({ project: { ...project, chatModel: last, rowRevision: 3 } });
  const a = initial.updateProject({ chatModel: first });
  expect(store().project.chatModel).toEqual(first);
  const b = initial.updateProject({ chatModel: last });
  expect(save).toHaveBeenCalledExactlyOnceWith(PRJ, { chatModel: first });
  expect(store().project.chatModel).toEqual(last);
  const savedFirst = { ...project, chatModel: first, rowRevision: 2 };
  initial.applyEvent({ type: "project.updated", projectId: PRJ, project: savedFirst });
  expect(store().project.chatModel).toEqual(last);
  release({ project: savedFirst });
  await Promise.all([a, b]);
  expect(save).toHaveBeenLastCalledWith(PRJ, { chatModel: last });
  expect(store().project.chatModel).toEqual(last);
});

it("saves the next pick after a failed one, independently of another project", async () => {
  const { project, current, db } = open();
  const choice = { agent: "gemini", model: "gemini-4-neon" } as const;
  const other = db.projects.find(p => p.id !== PRJ)!;
  let fail!: (err: Error) => void;
  const save = vi.spyOn(api, "updateProject")
    .mockImplementationOnce(() => new Promise((_resolve, reject) => { fail = reject; }))
    .mockResolvedValueOnce({ project: { ...other, chatModel: choice } })
    .mockResolvedValueOnce({ project: { ...project, chatModel: choice } });
  const picking = initial.updateProject({ chatModel: { agent: "claude", model: "opus" } });
  const retry = initial.updateProject({ chatModel: choice });
  expect(store().project.chatModel).toEqual(choice);
  useProjectStore.setState({ current: { ...current, id: other.id, project: other } });
  await initial.updateProject({ chatModel: choice });
  expect(save).toHaveBeenNthCalledWith(2, other.id, { chatModel: choice });
  fail(new Error("Save failed"));
  await expect(picking).rejects.toThrow("Save failed");
  await retry;
  expect(save).toHaveBeenNthCalledWith(3, PRJ, { chatModel: choice });
  expect(store().project).toEqual({ ...other, chatModel: choice });
});

it("rolls back an ignored model choice to the latest project from the engine", async () => {
  const { project } = open();
  vi.spyOn(api, "updateProject").mockResolvedValue({ project });
  const saving = initial.updateProject({ chatModel: { agent: "claude", model: "opus" } });
  const newer = { ...project, mediaPaused: true };
  initial.applyEvent({ type: "project.updated", projectId: PRJ, project: newer });
  expect(store().project.chatModel?.model).toBe("opus");
  await expect(saving).rejects.toThrow("Update Scarlet");
  expect(store().project).toBe(newer);
});

it("opens completed conversations in the task snapshot and retains steps received over the socket", async () => {
  const db = buildDb();
  const project = { ...db.projects[0]!, id: "batch-project" };
  const task = { ...db.tasks.find(t => t.kind !== "transcribe")!, projectId: project.id };
  vi.spyOn(api, "workspace").mockResolvedValue({ project, timeline: null });
  vi.spyOn(api, "changes").mockResolvedValue({ changes: [] });
  vi.spyOn(api, "notes").mockResolvedValue({ notes: [] });
  vi.spyOn(api, "tasks").mockImplementation(async () => {
    initial.applyEvent({ type: "task.event", projectId: project.id, taskId: task.id, event: said("live", 2) });
    return { tasks: [task], conversation: { [task.id]: [said("saved", 1)] } };
  });
  const read = vi.spyOn(api, "task").mockResolvedValue({ task: structuredClone(task), events: [said("tool", 0), said("saved", 1)] });
  await initial.load(project.id);
  await initial.loadTaskEvents(task.id, "conversation");
  expect(read).not.toHaveBeenCalled();
  expect(store().taskEvents[task.id]?.map(e => e.id)).toEqual(["saved", "live"]);
  const tasks = store().tasks;
  await initial.loadTaskEvents(task.id, "all");
  expect(read).toHaveBeenCalledExactlyOnceWith(task.id, "all");
  expect(store().tasks).toBe(tasks);
  expect(store().taskEvents[task.id]?.map(e => e.id)).toEqual(["tool", "saved", "live"]);
});

it("reads a run's steps again after the connection comes back, so what Scarlet did meanwhile shows", async () => {
  const { db, project } = open();
  const task = { ...db.tasks.find(t => t.kind !== "transcribe")!, id: "task_run", state: "running" as const };
  open({ tasks: [task] });
  vi.spyOn(api, "workspace").mockResolvedValue({ project, timeline: null });
  vi.spyOn(api, "changes").mockResolvedValue({ changes: [] });
  vi.spyOn(api, "notes").mockResolvedValue({ notes: [] });
  vi.spyOn(api, "tasks").mockResolvedValue({ tasks: [task] });
  const read = vi.spyOn(api, "task").mockResolvedValue({ task, events: [said("e1", 1)] });
  await initial.loadTaskEvents("task_run", "conversation");
  await initial.loadTaskEvents("task_run", "all");
  expect(store().taskEvents.task_run?.map(e => e.id)).toEqual(["e1"]);
  // While the socket was down Scarlet took two more steps. Nothing but a fresh read can deliver them.
  read.mockClear();
  read.mockResolvedValue({ task, events: [said("e1", 1), said("e2", 2), said("e3", 3)] });
  await initial.load(PRJ);
  await vi.waitFor(() => expect(store().taskEvents.task_run?.map(e => e.id)).toEqual(["e1", "e2", "e3"]));
  // One read, of everything the page had asked for.
  expect(read).toHaveBeenCalledExactlyOnceWith("task_run", "all");
  expect(store().taskEventScopes).toEqual({ task_run: "all" });
});

it("takes the engine's list of learnings after the connection comes back, so a rule it saved or sent back meanwhile doesn't stay on Saving", async () => {
  // A reconnect remembers task history by project. Keep this fixture separate from the task-history tests.
  const projectId = "prj_learnings";
  const db = buildDb();
  const project = { ...db.projects.find(p => p.id === PRJ)!, id: projectId };
  const rule = (id: string, extra: Partial<Learning> = {}): Learning => ({ id, projectId, rule: "Leave the breath before a punchline.",
    said: "Keep the breath before the punchline.", taskId: db.tasks[0]!.id, skillId: "skl_dialogue", state: "saving", ...extra });
  open({ id: projectId, project, learnings: [rule("lrn_saved"), rule("lrn_back"), rule("lrn_waiting", { state: "suggested" })] });
  vi.spyOn(api, "workspace").mockResolvedValue({ project, timeline: null });
  vi.spyOn(api, "changes").mockResolvedValue({ changes: [] });
  vi.spyOn(api, "notes").mockResolvedValue({ notes: [] });
  vi.spyOn(api, "tasks").mockResolvedValue({ tasks: [] });
  let answer!: (response: { learnings: Learning[] }) => void;
  vi.spyOn(api, "learnings").mockImplementation(() => new Promise(resolve => { answer = resolve; }));
  await initial.load(projectId);
  // Until the engine's list arrives the rules read as they did.
  expect(store().learnings?.map(l => [l.id, l.state])).toEqual([["lrn_saved", "saving"], ["lrn_back", "saving"], ["lrn_waiting", "suggested"]]);
  // What happens here while the list is read is newer than the list: the editor approves a rule, and Scarlet offers another.
  initial.applyEvent({ type: "learning.updated", projectId, learning: rule("lrn_waiting") });
  initial.applyEvent({ type: "learning.updated", projectId, learning: rule("lrn_new", { state: "suggested" }) });
  // While the socket was down Scarlet saved one rule, which it no longer lists, and sent one back. No event said so.
  answer({ learnings: [rule("lrn_back", { state: "suggested", error: "It already says that." }), rule("lrn_waiting", { state: "suggested" })] });
  await vi.waitFor(() => expect(store().learnings?.map(l => [l.id, l.state, l.error])).toEqual([
    ["lrn_back", "suggested", "It already says that."], ["lrn_waiting", "saving", undefined], ["lrn_new", "suggested", undefined]]));
});

it("reads a run's steps again when the project reloaded while they were still being read", async () => {
  const { db, project } = open();
  const task = { ...db.tasks.find(t => t.kind !== "transcribe")!, id: "task_run", state: "running" as const };
  open({ tasks: [task] });
  vi.spyOn(api, "workspace").mockResolvedValue({ project, timeline: null });
  vi.spyOn(api, "changes").mockResolvedValue({ changes: [] });
  vi.spyOn(api, "notes").mockResolvedValue({ notes: [] });
  const finished = { ...task, state: "done" as const };
  vi.spyOn(api, "tasks").mockResolvedValue({ tasks: [finished] });
  const answers: ((response: { task: typeof finished | typeof task; events: TaskEvent[] }) => void)[] = [];
  const read = vi.spyOn(api, "task").mockImplementation(() => new Promise(resolve => { answers.push(resolve); }));
  const lookup = initial.loadTaskEvents("task_run", "all");
  // The socket opens and the project is read again before the steps arrive. The page won't ask twice.
  await initial.load(PRJ);
  await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(2));
  initial.applyEvent({ type: "task.event", projectId: PRJ, taskId: "task_run", event: said("e3", 3) });
  // The read from before the reload is out of date, down to its copy of the request.
  answers[0]!({ task, events: [said("e1", 1)] });
  await lookup;
  expect(store().taskEvents.task_run?.map(e => e.id)).toEqual(["e3"]);
  answers[1]!({ task: finished, events: [said("e1", 1), said("e2", 2)] });
  await vi.waitFor(() => expect(store().taskEvents.task_run?.map(e => e.id)).toEqual(["e1", "e2", "e3"]));
  expect(store().taskEventScopes).toEqual({ task_run: "all" });
  expect(store().tasks).toMatchObject([{ id: "task_run", state: "done" }]);
});

it("doesn't read another project's steps when a project is opened, only when the same one is read again", async () => {
  const { db, project } = open();
  const task = { ...db.tasks.find(t => t.kind !== "transcribe")!, id: "task_run", state: "running" as const };
  open({ tasks: [task] });
  const other = { ...project, id: "prj_other" };
  vi.spyOn(api, "workspace").mockImplementation(async id => ({ project: id === PRJ ? project : other, timeline: null }));
  vi.spyOn(api, "changes").mockResolvedValue({ changes: [] });
  vi.spyOn(api, "notes").mockResolvedValue({ notes: [] });
  vi.spyOn(api, "tasks").mockResolvedValue({ tasks: [] });
  const read = vi.spyOn(api, "task").mockResolvedValue({ task, events: [said("e1", 1)] });
  await initial.loadTaskEvents("task_run");
  await initial.load("prj_other");
  await initial.load("prj_other");
  await initial.load(PRJ);
  await new Promise(done => setTimeout(done));
  expect(read).toHaveBeenCalledTimes(1);
});

it("drops the closed project's requests for steps even when the same project opens again", async () => {
  const { db, project } = open();
  const task = db.tasks.find(t => t.kind !== "transcribe")!;
  answering(project);
  let finish!: (response: { task: typeof task; events: TaskEvent[] }) => void;
  const read = vi.spyOn(api, "task").mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }))
    .mockResolvedValue({ task, events: [said("new", 2)] });
  const old = initial.loadTaskEvents(task.id);
  useProjectStore.setState(initial, true);
  open();
  await initial.load(PRJ);
  expect(read).toHaveBeenCalledTimes(1);
  await initial.loadTaskEvents(task.id);
  finish({ task, events: [said("old", 1)] });
  await old;
  expect(store().taskEvents[task.id]?.map(event => event.id)).toEqual(["new"]);
});

it("keeps the last timeline and the conversation when the edit moved on and its new timeline can't be read, reads it again by itself, and says so only if it keeps failing", async () => {
  vi.useFakeTimers();
  const { db, project } = open();
  const last = store().timeline;
  const failed = vi.fn();
  process.on("unhandledRejection", failed);
  try {
    const read = vi.spyOn(api, "workspace").mockRejectedValue(new Error("Unable to read workspace"));
    initial.applyEvent({ type: "project.updated", projectId: PRJ, project: { ...project, head: "moved-on" } });
    await vi.advanceTimersByTimeAsync(0);
    expect(read).toHaveBeenCalledTimes(1);
    // One failed read takes nothing off screen and says nothing yet: the timeline that was read stays, as it does while
    // any new one is on its way, and the conversation isn't swapped for an error.
    expect(store()).toMatchObject({ project: { head: "moved-on" }, timeline: last });
    expect([store().reviewStatus, store().headError]).toEqual([undefined, undefined]);
    // It is read again after 1, 2, 4 and 8 seconds. Only when that last try fails too is it said, beside the conversation.
    for (const [wait, reads] of [[1000, 2], [2000, 3], [4000, 4], [8000, 5]] as const) {
      await vi.advanceTimersByTimeAsync(wait - 1);
      expect(read).toHaveBeenCalledTimes(reads - 1);
      expect(store().headError).toBeUndefined();
      await vi.advanceTimersByTimeAsync(1);
      expect(read).toHaveBeenCalledTimes(reads);
    }
    expect(store()).toMatchObject({ timeline: last, headError: "Couldn’t load the updated timeline: Unable to read workspace" });
    expect(store().reviewStatus).toBeUndefined();
    expect(vi.getTimerCount()).toBe(0);
    // The next edit's timeline is read: what was said goes with the old timeline.
    const next = { ...db.timelines[project.head!]!, version: "next" };
    read.mockResolvedValue({ project: { ...project, head: "next" }, timeline: next });
    initial.applyEvent({ type: "project.updated", projectId: PRJ, project: { ...project, head: "next" } });
    await vi.advanceTimersByTimeAsync(0);
    expect(store()).toMatchObject({ timeline: next });
    expect(store().headError).toBeUndefined();

    // A read that fails once and then works brings the new timeline in by itself, with nothing said.
    read.mockRejectedValueOnce(new Error("Unable to read workspace"));
    const after = { ...next, version: "after" };
    read.mockResolvedValue({ project: { ...project, head: "after" }, timeline: after });
    initial.applyEvent({ type: "project.updated", projectId: PRJ, project: { ...project, head: "after" } });
    await vi.advanceTimersByTimeAsync(0);
    expect(store().timeline).toBe(next);
    await vi.advanceTimersByTimeAsync(1000);
    expect(store().timeline).toEqual(after);
    expect([store().headError, vi.getTimerCount()]).toEqual([undefined, 0]);

    // A try waiting when the socket comes back gives way to its reload, which reads the timeline too.
    read.mockRejectedValueOnce(new Error("Unable to read workspace"));
    initial.applyEvent({ type: "project.updated", projectId: PRJ, project: { ...project, head: "later" } });
    await vi.advanceTimersByTimeAsync(0);
    expect(vi.getTimerCount()).toBe(1);
    const later = { ...next, version: "later" };
    read.mockResolvedValue({ project: { ...project, head: "later" }, timeline: later });
    answering({ ...project, head: "later" }).snapshot.mockResolvedValue({ project: { ...project, head: "later" }, timeline: later });
    await initial.load(PRJ);
    expect(vi.getTimerCount()).toBe(0);
    expect(store().timeline).toEqual(later);
    expect(failed).not.toHaveBeenCalled();
  } finally {
    process.off("unhandledRejection", failed);
  }
});

it("picks the newest finished render of the working edit, and one without a date last", () => {
  const { db, project } = open();
  const full = db.renders.find(r => r.kind === "full")!;
  const render = (id: string, createdAt?: string) => ({ ...full, id, projectId: PRJ, version: project.head!, state: "done" as const, range: null, key: "k", createdAt });
  const keys = { context: fullRenderContext(project), preview: "k", delivery: "other" };
  const renders = [render("undated"), render("old", "2026-10-01T00:00:00.000Z"), render("new", "2026-10-02T00:00:00.000Z")];
  expect(selectHeadRender({ ...store(), fullRenderKeys: keys, renders })?.id).toBe("new");
  const tied = { ...renders[2]!, id: "same-time" };
  expect(selectHeadRender({ ...store(), fullRenderKeys: keys, renders: [...renders, tied] })).toBe(renders[2]);
  expect(selectHeadRender({ ...store(), fullRenderKeys: keys, renders: [renders[2]!, renders[0]!, renders[1]!] })?.id).toBe("new");
});

it("reads a run's steps once, merges them with the ones the socket already delivered, and keeps the fuller read", async () => {
  const { db } = open();
  const task = { ...db.tasks.find(t => t.kind !== "transcribe")!, id: "task_run", state: "running" as const };
  open({ tasks: [task], taskEvents: { task_run: [said("e3", 3), said("live-only", 4)] } });
  let answer!: (response: { task: typeof task; events: TaskEvent[] }) => void;
  const read = vi.spyOn(api, "task").mockImplementation(() => new Promise(resolve => { answer = resolve; }));
  const first = initial.loadTaskEvents("task_run", "conversation");
  // Asked again before the answer, it is the same read.
  const again = initial.loadTaskEvents("task_run", "conversation");
  expect(read).toHaveBeenCalledExactlyOnceWith("task_run", "conversation");
  answer({ task: { ...task, summary: "From the read" }, events: [said("e1", 1), said("e3", 3)] });
  await Promise.all([first, again]);
  // History and live steps in the order they happened, each once. The request itself is the read's copy.
  expect(store().taskEvents.task_run?.map(e => e.id)).toEqual(["e1", "e3", "live-only"]);
  expect(store().taskEventScopes).toEqual({ task_run: "conversation" });
  expect(store().tasks[0]!.summary).toBe("From the read");

  // The conversation is already there: nothing to read. Every step is more, so it reads again.
  await initial.loadTaskEvents("task_run", "conversation");
  expect(read).toHaveBeenCalledTimes(1);
  read.mockResolvedValue({ task, events: [said("e1", 1), said("e2", 2), said("e3", 3)] });
  await initial.loadTaskEvents("task_run");
  expect(read).toHaveBeenLastCalledWith("task_run", "all");
  expect(store().taskEvents.task_run?.map(e => e.id)).toEqual(["e1", "e2", "e3", "live-only"]);
  expect(store().taskEventScopes).toEqual({ task_run: "all" });
  // With every step read, neither kind of read is made again.
  await initial.loadTaskEvents("task_run", "conversation");
  await initial.loadTaskEvents("task_run", "all");
  expect(read).toHaveBeenCalledTimes(2);
});

it("doesn't let a slower read of the conversation replace every step, or a read's copy of a request replace a newer one", async () => {
  const { db } = open();
  const task = { ...db.tasks.find(t => t.kind !== "transcribe")!, id: "task_run", state: "running" as const };
  open({ tasks: [task] });
  const answers: Record<string, (response: { task: typeof task; events: TaskEvent[] }) => void> = {};
  vi.spyOn(api, "task").mockImplementation((_id, scope = "all") => new Promise(resolve => { answers[scope] = resolve; }));
  const conversation = initial.loadTaskEvents("task_run", "conversation");
  const all = initial.loadTaskEvents("task_run", "all");
  // The socket says the request finished while both reads are out.
  const finished = { ...task, state: "done" as const };
  initial.applyEvent({ type: "task.updated", projectId: PRJ, task: finished });
  answers.all!({ task, events: [said("e1", 1), said("tool", 2), said("e3", 3)] });
  await all;
  answers.conversation!({ task, events: [said("e1", 1), said("e3", 3)] });
  await conversation;
  expect(store().taskEvents.task_run?.map(e => e.id)).toEqual(["e1", "tool", "e3"]);
  expect(store().taskEventScopes).toEqual({ task_run: "all" });
  expect(store().tasks).toEqual([finished]);
});

it("loads hand-off task events into taskEvents without inserting the hand-off into tasks", async () => {
  const { db } = open();
  const base = db.tasks.find(t => t.kind !== "transcribe")!;
  const parent = { ...base, id: "task_parent", state: "running" as const };
  const handOff = { ...base, id: "task_ho", kind: "hand_off" as const, state: "running" as const, context: { checksTaskId: parent.id } };
  open({ tasks: [parent], handOffs: [handOff], taskEvents: {} });
  const doneHandOff = { ...handOff, state: "done" as const, summary: "Done." };
  vi.spyOn(api, "task").mockResolvedValue({ task: doneHandOff, events: [said("h1", 1)] });
  await initial.loadTaskEvents(handOff.id, "all");
  expect(store().tasks).toEqual([parent]);
  expect(store().handOffs).toEqual([doneHandOff]);
  expect(store().taskEvents[handOff.id]?.map(e => e.id)).toEqual(["h1"]);
});

it("reads nothing with no project open, and drops steps that arrive after another project was opened", async () => {
  useProjectStore.setState({ current: null });
  const read = vi.spyOn(api, "task");
  await initial.loadTaskEvents("task_run");
  expect(read).not.toHaveBeenCalled();
  const { current } = open();
  let answer!: (response: never) => void;
  read.mockImplementation(() => new Promise(resolve => { answer = resolve; }));
  const lookup = initial.loadTaskEvents("task_run");
  const other = { ...current, id: "prj_other" };
  useProjectStore.setState({ current: other });
  answer({ task: { id: "task_run" }, events: [said("e1", 1)] } as never);
  await lookup;
  expect(useProjectStore.getState().current).toBe(other);
});

it("adds each step the socket sends once, in the order it happened", () => {
  open({ taskEvents: { other_run: [said("o1", 1)] } });
  const step = (event: TaskEvent) => initial.applyEvent({ type: "task.event", projectId: PRJ, taskId: "task_run", event });
  step(said("e1", 1));
  step(said("e3", 3));
  // Sent twice across a reconnect: once is enough.
  step(said("e3", 3));
  // One that was held up arrives after a later one.
  step(said("e2", 2));
  // A step with no id or time can't be told from another: it is kept, at the end.
  step({ type: "log", text: "no id" });
  step({ type: "log", text: "no id" });
  expect(store().taskEvents.task_run?.map(e => e.id ?? e.text)).toEqual(["e1", "e2", "e3", "no id", "no id"]);
  expect(store().taskEvents.other_run).toHaveLength(1);
});

it("applies what the socket says about the open project, and nothing about another", () => {
  const { db, project } = open();
  const note = { ...db.notes[0]!, projectId: PRJ };
  const change = { ...db.changes[0]!, projectId: PRJ };
  const usage = { runs: 1, inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, totalTokens: 15, firstAt: null, lastAt: null };
  const preview = { ...db.renders[0]!, id: "rnd_preview", projectId: PRJ, kind: "preview" as const };
  const task = { ...db.tasks[0]!, id: "task_new", projectId: PRJ };
  initial.applyEvent({ type: "note.updated", projectId: PRJ, note });
  initial.applyEvent({ type: "note.updated", projectId: PRJ, note: { ...note, text: "Edited" } });
  initial.applyEvent({ type: "change.updated", projectId: PRJ, change });
  initial.applyEvent({ type: "task.usage", projectId: PRJ, taskId: "task_new", usage });
  initial.applyEvent({ type: "media.previewReady", projectId: PRJ, mediaId: "med_1" });
  initial.applyEvent({ type: "media.previewReady", projectId: PRJ, mediaId: "med_1" });
  initial.applyEvent({ type: "render.updated", projectId: PRJ, render: preview });
  // The stream's own fragments and a request to revise a skill are not the project's to show.
  initial.applyEvent({ type: "render.updated", projectId: PRJ, render: { ...preview, id: "rnd_stream", kind: "playback" } });
  initial.applyEvent({ type: "task.updated", projectId: PRJ, task });
  initial.applyEvent({ type: "task.updated", projectId: PRJ, task: { ...task, id: "task_skill", kind: "skill_edit" } });
  initial.applyEvent({ type: "project.updated", projectId: PRJ, project: { ...project, name: "Renamed" } });
  expect(store()).toMatchObject({
    notes: [{ id: note.id, text: "Edited" }], changes: [change], taskUsage: { task_new: usage }, sourcePreviewRevisions: { med_1: 2 },
    renders: [preview], tasks: [task], project: { name: "Renamed" },
  });
  const before = store();
  initial.applyEvent({ type: "note.updated", projectId: "prj_other", note: { ...note, id: "note_other" } });
  initial.applyEvent({ type: "host.updated", host: {} as never });
  expect(store()).toBe(before);
});

it("keeps a speaker's progress as it was when the engine repeats it, so its clock isn't restarted", () => {
  open();
  vi.spyOn(Date, "now").mockReturnValue(1000);
  initial.applyEvent({ type: "media.speakerProgress", projectId: PRJ, active: { med_1: { phase: "segmenting", percent: 40 }, med_2: { phase: "audio" } } });
  const first = store().speakerProgress!;
  expect(first).toEqual({ med_1: { phase: "segmenting", percent: 40, updatedAt: 1000 }, med_2: { phase: "audio", updatedAt: 1000 } });
  vi.mocked(Date.now).mockReturnValue(5000);
  initial.applyEvent({ type: "media.speakerProgress", projectId: PRJ, active: { med_1: { phase: "segmenting", percent: 40 }, med_2: { phase: "models" } } });
  expect(store().speakerProgress!.med_1).toBe(first.med_1);
  expect(store().speakerProgress!.med_2).toEqual({ phase: "models", updatedAt: 5000 });
  // A recording that is done is no longer listed.
  initial.applyEvent({ type: "media.speakerProgress", projectId: PRJ, active: {} });
  expect(store().speakerProgress).toEqual({});
});

it("forgets the list of versions when an edit makes a new one, and keeps it for a change that doesn't", () => {
  const { db } = open();
  const change = { ...db.changes[0]!, projectId: PRJ, toVersion: "v_first" };
  open({ changes: [change], versions: [], historyRevision: 3 });
  initial.applyEvent({ type: "change.updated", projectId: PRJ, change: { ...change, description: "Reworded" } });
  expect(store()).toMatchObject({ versions: [], historyRevision: 3, changes: [{ description: "Reworded" }] });
  initial.applyEvent({ type: "change.updated", projectId: PRJ, change: { ...change, toVersion: "v_second" } });
  expect(store().versions).toBeUndefined();
  expect(store().historyRevision).toBe(4);
});

it("asks for the full renders again when the render settings change", async () => {
  const { project } = open({ renderSettingsRevision: 1 });
  const keys = { context: fullRenderContext(project), preview: "p", delivery: "d" };
  const read = vi.spyOn(api, "renders").mockResolvedValue({ renders: [], fullRenderKeys: keys });
  initial.applyEvent({ type: "render.settings.updated" });
  expect(store().renderSettingsRevision).toBe(2);
  // Until the engine answers, no render is known to match the new settings.
  expect(store().fullRenderKeys).toBeUndefined();
  await vi.waitFor(() => expect(store().fullRenderKeys).toEqual(keys));
  expect(read).toHaveBeenCalledExactlyOnceWith(PRJ, { kind: "full", version: "head" });
});

it("keeps the renders it had when the full renders can't be read, or belong to other settings", async () => {
  const { db, project } = open();
  const full = { ...db.renders.find(r => r.kind === "full")!, projectId: PRJ, version: project.head! };
  open({ renders: [full] });
  const read = vi.spyOn(api, "renders").mockRejectedValue(new Error("engine away"));
  await initial.refreshFullRenders();
  expect(store()).toMatchObject({ renders: [full], fullRenderKeys: undefined });
  read.mockResolvedValue({ renders: [], fullRenderKeys: { context: "another format", preview: "p", delivery: "d" } });
  await initial.refreshFullRenders();
  expect(store()).toMatchObject({ renders: [full], fullRenderKeys: undefined });
  // With no edit yet there is nothing to ask about.
  open({ project: { ...project, head: null } });
  await initial.refreshFullRenders();
  expect(read).toHaveBeenCalledTimes(2);
});

it("picks the render of the working edit that matches the format, done before running, and none when the format changed", () => {
  const { db, project } = open();
  const full = db.renders.find(r => r.kind === "full")!;
  const render = (id: string, extra: Partial<typeof full>) => ({ ...full, id, projectId: PRJ, version: project.head!, range: null, key: "preview-key", state: "done" as const, createdAt: "2026-10-01T00:00:00.000Z", ...extra });
  const keys = { context: fullRenderContext(project), preview: "preview-key", delivery: "delivery-key" };
  const renders = [
    render("running", { state: "running", createdAt: "2026-10-03T00:00:00.000Z" }),
    render("failed", { state: "failed", createdAt: "2026-10-04T00:00:00.000Z" }),
    render("cancelled", { state: "cancelled", createdAt: "2026-10-05T00:00:00.000Z" }),
    render("done", {}),
    render("delivery", { key: "delivery-key", state: "queued" }),
    render("part", { range: { start: 0, end: 4 } }),
    render("old-version", { version: "v_old" }),
    render("other-format", { key: "stale-key" }),
    render("other-project", { projectId: "prj_other" }),
    render("segment", { kind: "segment" }),
  ];
  const data = { ...store(), renders, fullRenderKeys: keys };
  expect(selectHeadRender(data)?.id).toBe("done");
  expect(selectHeadRender(data, "delivery")?.id).toBe("delivery");
  expect(selectHeadRender({ ...data, renders: renders.filter(r => r.id !== "done") }, "preview")?.id).toBe("running");
  expect(selectHeadRender({ ...data, renders: renders.filter(r => !["done", "running"].includes(r.id)) }, "preview")?.id).toBe("failed");
  // The keys are for another format, not read yet, or there is no edit: nothing matches.
  expect(selectHeadRender({ ...data, fullRenderKeys: { ...keys, context: "another format" } })).toBeUndefined();
  expect(selectHeadRender({ ...data, fullRenderKeys: undefined })).toBeUndefined();
  expect(selectHeadRender({ ...data, project: { ...project, head: null } })).toBeUndefined();
  expect(selectHeadRender(null)).toBeUndefined();
});

it("looks up a render it doesn't have once, and leaves a missing one out", async () => {
  const { db } = open();
  const render = { ...db.renders[0]!, id: "rnd_wanted", projectId: PRJ };
  let answer!: (response: { render: typeof render }) => void;
  const read = vi.spyOn(api, "render").mockImplementation(() => new Promise(resolve => { answer = resolve; }));
  const first = initial.ensureRender("rnd_wanted");
  await initial.ensureRender("rnd_wanted");
  expect(read).toHaveBeenCalledExactlyOnceWith("rnd_wanted");
  // The socket delivers a newer copy while the lookup is out: that one stays.
  const newer = { ...render, progress: 0.9 };
  initial.applyEvent({ type: "render.updated", projectId: PRJ, render: newer });
  answer({ render });
  await first;
  expect(store().renders).toEqual([newer]);
  // Already here: not asked for again.
  await initial.ensureRender("rnd_wanted");
  expect(read).toHaveBeenCalledTimes(1);
  read.mockRejectedValue(new Error("no such render"));
  await expect(initial.ensureRender("rnd_gone")).resolves.toBeUndefined();
  expect(store().renders).toEqual([newer]);
  // It can be asked for again later.
  read.mockResolvedValue({ render: { ...render, id: "rnd_gone" } });
  await initial.ensureRender("rnd_gone");
  expect(store().renders.map(r => r.id)).toEqual(["rnd_wanted", "rnd_gone"]);
});

it("keeps a render the socket updated over the answer to the request that started it", async () => {
  const { db } = open();
  const queued = { ...db.renders[0]!, id: "rnd_new", projectId: PRJ, state: "queued" as const };
  const running = { ...queued, state: "running" as const };
  vi.spyOn(api, "requestRender").mockImplementation(async () => {
    initial.applyEvent({ type: "render.updated", projectId: PRJ, render: running });
    return { render: queued };
  });
  await expect(initial.requestRender({ kind: "full" })).resolves.toBe(queued);
  expect(store().renders).toEqual([running]);
  useProjectStore.setState({ current: null });
  await expect(initial.requestRender({ kind: "full" })).rejects.toThrow("No project loaded");
});

it("moves to an earlier version or a restored one, and reads the timeline it now has", async () => {
  const { db, project } = open({ versions: [] });
  const change = { ...db.changes[0]!, projectId: PRJ, toVersion: "v_restored" };
  const readHead = vi.spyOn(api, "workspace").mockImplementation(async () => ({ project: useProjectStore.getState().current!.project, timeline: null }));
  const restored = { ...project, head: "v_restored" };
  vi.spyOn(api, "historyEdit").mockResolvedValue({ project: restored, change });
  await initial.historyEdit("v_old", "restore");
  expect(api.historyEdit).toHaveBeenCalledExactlyOnceWith(PRJ, "v_old", "restore", project.head, project.branch ?? "main", { branchId: project.branchId });
  expect(store()).toMatchObject({ project: restored, timeline: null, changes: [change], versions: undefined });
  expect(readHead).toHaveBeenCalledTimes(1);

  // With no edit yet there is no version to move from.
  open({ project: { ...project, head: null } });
  await initial.historyEdit("v_old", "revert");
  expect(api.historyEdit).toHaveBeenCalledTimes(1);
});

it("takes an approval back when the engine refuses it, and does nothing for a change it doesn't have", async () => {
  const { db } = open();
  const change = { ...db.changes.find(c => c.state === "ready")!, projectId: PRJ };
  open({ changes: [change] });
  const send = vi.spyOn(api, "approveChange").mockRejectedValue(new Error("The edit moved on"));
  await expect(initial.approve(change.id)).rejects.toThrow("The edit moved on");
  expect(store().changes).toEqual([change]);
  await expect(initial.approve("chg_unknown")).resolves.toBeUndefined();
  expect(send).toHaveBeenCalledTimes(1);
  // Putting cuts back shows nothing until the engine answers.
  let answer!: (response: never) => void;
  send.mockImplementation(() => new Promise(resolve => { answer = resolve; }));
  const restoring = initial.approve(change.id, undefined, [2]);
  expect(flushSaves(true)).toBe("saving");
  expect(store().changes).toEqual([change]);
  const followUp = { ...db.tasks[0]!, id: "task_follow", projectId: PRJ };
  vi.spyOn(api, "workspace").mockResolvedValue({ project: store().project, timeline: store().timeline });
  answer({ change: { ...change, state: "approved" }, project: store().project, task: followUp, outcome: "applied" } as never);
  await restoring;
  expect(flushSaves(false)).toBe("ready");
  expect(store()).toMatchObject({ changes: [{ state: "approved" }], tasks: [followUp] });
});

it("puts a revision's note and request beside the change it revises", async () => {
  const { db } = open();
  const change = { ...db.changes[0]!, projectId: PRJ };
  const note = { ...db.notes[0]!, id: "note_feedback", projectId: PRJ };
  const task = { ...db.tasks[0]!, id: "task_revise", projectId: PRJ, state: "queued" as const };
  open({ changes: [change] });
  const revised = { ...change, state: "revising" as const };
  vi.spyOn(api, "reviseChange").mockResolvedValue({ change: revised, note, task });
  await expect(initial.revise(change.id, { text: "Leave the breath in" })).resolves.toBe(task);
  expect(store()).toMatchObject({ changes: [revised], notes: [note], tasks: [task] });
  // A revision that needs no new run brings none.
  vi.mocked(api.reviseChange).mockResolvedValue({ change: revised, note: { ...note, id: "note_second" } });
  await expect(initial.revise(change.id, { text: "And the next" })).resolves.toBeUndefined();
  expect(store().tasks).toEqual([task]);
});

it("follows a request through stop, retry and finishing when its transcripts are ready", async () => {
  const { db } = open();
  const task = { ...db.tasks.find(t => t.kind !== "transcribe")!, id: "task_run", projectId: PRJ, state: "running" as const };
  open({ tasks: [task] });
  const stopped = { ...task, state: "cancelled" as const };
  vi.spyOn(api, "cancelTask").mockResolvedValue({ task: stopped });
  await initial.cancelTask(task.id);
  expect(store().tasks).toEqual([stopped]);

  // A retry is a new request, and the one it retries points at it.
  const again = { ...task, id: "task_again", state: "queued" as const };
  vi.spyOn(api, "retryTask").mockResolvedValue({ task: again });
  await initial.retryTask(task.id);
  expect(store().tasks).toEqual([{ ...stopped, retryTaskId: "task_again" }, again]);
  // The socket had the new attempt first, already running: it is not added twice or put back in line.
  const running = { ...again, state: "running" as const };
  useProjectStore.setState({ current: { ...store(), tasks: [stopped, running] } });
  await initial.retryTask(task.id);
  expect(store().tasks).toEqual([{ ...stopped, retryTaskId: "task_again" }, running]);

  const waiting = { ...stopped, continueWhenReady: true } as typeof stopped;
  const resumed = { ...task, id: "task_resumed", state: "queued" as const };
  const send = vi.spyOn(api, "continueWhenReady").mockResolvedValue({ task: waiting });
  await initial.continueWhenReady(task.id, true);
  expect(store().tasks[0]).toBe(waiting);
  send.mockResolvedValue({ task: waiting, resumed });
  await initial.continueWhenReady(task.id, true);
  expect(store().tasks.map(t => t.id)).toEqual(["task_run", "task_again", "task_resumed"]);

  // In another project by the time the answer comes: nothing here changes.
  const elsewhere = { ...store(), id: "prj_other" };
  useProjectStore.setState({ current: elsewhere });
  await initial.retryTask(task.id);
  await initial.cancelTask(task.id);
  expect(useProjectStore.getState().current).toBe(elsewhere);
});

it("copies the default at creation without changing existing projects or losing an offline model", async () => {
  const { project } = open();
  const ui = useUiStore.getState(), prefs = useModelPreferences.getState();
  const appModel = { agent: "ollama", model: "qwen3:8b" } as const;
  const next = { agent: "codex", model: "gpt-6.2-sol", effort: "high", serviceTier: "priority" } as const;
  const create = vi.spyOn(api, "createProject").mockImplementation(async body => ({
    project: { ...project, id: "prj_new", chatModel: body.chatModel },
  }));
  const sample = vi.spyOn(api, "createSampleProject").mockResolvedValue({ project });
  try {
    useUiStore.setState({ agent: appModel });
    const first = await initial.createProject({ name: "First" });
    expect(create).toHaveBeenCalledWith({ name: "First", chatModel: appModel });
    prefs.setDefaultProjectModel(next);
    await initial.createProject({ name: "Next" });
    await initial.createSampleProject();
    expect(create).toHaveBeenLastCalledWith({ name: "Next", chatModel: next });
    expect(sample).toHaveBeenCalledWith({ chatModel: next });
    expect(first.chatModel).toEqual(appModel);
    expect(store().project.chatModel).toBeUndefined();
    expect(useUiStore.getState().agent).toEqual(appModel);
  } finally {
    useUiStore.setState(ui, true);
    useModelPreferences.setState(prefs, true);
  }
});

it("puts a new project first in the library, keeps a renamed one in its place, moves one whose video changed first, and takes a deleted one out", async () => {
  const { db, project } = open();
  const summary = db.summaries[PRJ]!;
  useProjectStore.setState({ list: [summary], listStatus: "ready" });
  const made = { ...project, id: "prj_new", name: "New film" };
  vi.spyOn(api, "createProject").mockResolvedValue({ project: made });
  await expect(initial.createProject({ name: "New film" })).resolves.toBe(made);
  expect(useProjectStore.getState().list.map(p => p.id)).toEqual(["prj_new", PRJ]);
  expect(useProjectStore.getState().list[0]).toMatchObject({ name: "New film", mediaCount: 0, pendingChanges: 0, openNotes: 0, poster: null });

  const renamed = { ...project, name: "Final cut" };
  let answer!: (response: { project: typeof project }) => void;
  vi.spyOn(api, "updateProject").mockImplementation(() => new Promise(resolve => { answer = resolve; }));
  const renaming = initial.updateProject({ name: "Final cut" });
  // The new name shows before the engine answers.
  expect(store().project.name).toBe("Final cut");
  answer({ project: renamed });
  await renaming;
  // A new name isn't an edit: the engine leaves Last edited alone, and the row keeps its time and its place.
  expect(useProjectStore.getState().list).toMatchObject([{ id: "prj_new" }, { id: PRJ, name: "Final cut", updatedAt: summary.updatedAt }]);
  expect(store().project).toBe(renamed);
  // A setting that changes the video is one. The library lists the latest edit first, so the row is there at once
  // and doesn't jump when the list is next read.
  const reframed = { ...renamed, settings: { ...renamed.settings, fps: 24 }, updatedAt: "2026-10-30T13:00:00.000Z" };
  const reframing = initial.updateProject({ settings: { fps: 24 } });
  answer({ project: reframed });
  await reframing;
  expect(useProjectStore.getState().list).toMatchObject([{ id: PRJ, updatedAt: reframed.updatedAt, settings: { fps: 24 } }, { id: "prj_new" }]);

  vi.spyOn(api, "deleteProject").mockResolvedValue(undefined as never);
  await initial.deleteProject("prj_new");
  expect(useProjectStore.getState().list.map(p => p.id)).toEqual([PRJ]);
  expect(useProjectStore.getState().current).not.toBeNull();
  await initial.deleteProject(PRJ);
  expect(useProjectStore.getState()).toMatchObject({ list: [], current: null, status: "idle" });
  // With no project open there is nothing to update.
  await initial.updateProject({ name: "Nobody" });
  expect(api.updateProject).toHaveBeenCalledTimes(2);
});

it("says the library couldn't be loaded, shows loading only when asked to try again, and shares one read", async () => {
  useProjectStore.setState({ list: [], listStatus: "idle", listError: null });
  let refuse!: (error: Error) => void;
  const read = vi.spyOn(api, "projects").mockImplementation(() => new Promise((_resolve, reject) => { refuse = reject; }));
  const loading = initial.loadList();
  expect(useProjectStore.getState().listStatus).toBe("loading");
  expect(initial.loadList()).toBe(loading);
  expect(read).toHaveBeenCalledTimes(1);
  refuse(new Error("engine away"));
  await loading;
  expect(useProjectStore.getState()).toMatchObject({ listStatus: "error", listError: "engine away" });
  // A background refresh after a failure keeps the error on screen; the editor asking again shows loading.
  let answer!: (response: { projects: never[] }) => void;
  read.mockImplementation(() => new Promise(resolve => { answer = resolve; }));
  const refresh = initial.loadList();
  expect(useProjectStore.getState().listStatus).toBe("error");
  void initial.loadList(true);
  expect(useProjectStore.getState().listStatus).toBe("loading");
  expect(read).toHaveBeenCalledTimes(2);
  answer({ projects: [] });
  await refresh;
  expect(useProjectStore.getState()).toMatchObject({ listStatus: "ready", listError: null, list: [] });
});

it("reads the library again when a project was made while a read was out, so the stale answer isn't shown", async () => {
  const { db, project } = open();
  const summary = db.summaries[PRJ]!;
  useProjectStore.setState({ list: [], listStatus: "idle", listError: null });
  let answer!: (response: { projects: typeof summary[] }) => void;
  const made = { ...project, id: "prj_new", name: "New film" };
  const read = vi.spyOn(api, "projects").mockImplementationOnce(() => new Promise(resolve => { answer = resolve; }))
    .mockResolvedValue({ projects: [{ ...summary, id: "prj_new", name: "New film" }, summary] });
  vi.spyOn(api, "createProject").mockResolvedValue({ project: made });
  const loading = initial.loadList();
  await initial.createProject({ name: "New film" });
  // The read that was out answers without the new project.
  answer({ projects: [summary] });
  await loading;
  expect(read).toHaveBeenCalledTimes(2);
  expect(useProjectStore.getState().list.map(p => p.id)).toEqual(["prj_new", PRJ]);
});

it("discards a Projects read from before Stop finished, even after leaving the editor", async () => {
  const { db, project } = open();
  const task = { ...db.tasks.find(t => t.kind === "edit")!, state: "cancelled" as const };
  const summary = db.summaries[PRJ]!;
  const transcribing = { kind: "transcribing" as const, count: 1 };
  const editing = { ...summary, activity: [{ kind: "editing" as const, count: 1 }, transcribing] };
  const afterStop = { ...summary, activity: [transcribing] };
  let finishStop!: (response: Awaited<ReturnType<typeof api.stopEditing>>) => void;
  let finishRead!: (response: { projects: typeof editing[] }) => void;
  vi.spyOn(api, "stopEditing").mockImplementation(() => new Promise(resolve => { finishStop = resolve; }));
  const read = vi.spyOn(api, "projects").mockImplementationOnce(() => new Promise(resolve => { finishRead = resolve; }))
    .mockResolvedValue({ projects: [afterStop] });

  const stop = initial.stopEditing(PRJ);
  useProjectStore.setState({ current: null });
  const loading = initial.loadList();
  finishStop({ project: { ...project, editingPaused: true }, tasks: [task] });
  await stop;
  const published = vi.fn();
  const unsubscribe = useProjectStore.subscribe(state => published(state.list));
  try {
    finishRead({ projects: [editing] });
    await loading;
    expect(read).toHaveBeenCalledTimes(2);
    expect(published).toHaveBeenCalledExactlyOnceWith([afterStop]);
    expect(useProjectStore.getState().list).toEqual([afterStop]);
  } finally {
    unsubscribe();
  }
});

it("releases the queue after Stop settles and keeps newer project details", async () => {
  const { db, project } = open();
  const running = { ...db.tasks.find(t => t.kind === "edit")!, projectId: PRJ, state: "running" as const };
  const cancelled = { ...running, state: "cancelled" as const };
  const queued = { ...running, id: "tsk_waiting", state: "queued" as const };
  useProjectStore.setState({ current: { ...store(), tasks: [running, queued] } });
  let finishStop!: (response: Awaited<ReturnType<typeof api.stopEditing>>) => void;
  const paused = { ...project, editingPaused: true, rowRevision: 1 };
  vi.spyOn(api, "stopEditing").mockImplementation(() => new Promise(resolve => { finishStop = resolve; }));
  const sendResume = vi.spyOn(api, "resumeEditing").mockResolvedValue({ project: { ...project, name: "Renamed meanwhile", rowRevision: 3, editingPaused: false }, tasks: [] });
  const stop = initial.stopEditing(PRJ);
  // The engine can publish the pause before it answers the Stop request, already showing Continue.
  initial.applyEvent({ type: "project.updated", projectId: PRJ, project: { ...paused, name: "Renamed meanwhile", rowRevision: 2 } });
  const resume = initial.resumeEditing(PRJ);
  expect(sendResume).not.toHaveBeenCalled();
  finishStop({ project: paused, tasks: [cancelled] });
  await Promise.all([stop, resume]);
  expect(sendResume).toHaveBeenCalledExactlyOnceWith(PRJ);
  expect(store().project).toMatchObject({ editingPaused: false, name: "Renamed meanwhile" });
  expect(store().tasks).toEqual([cancelled, queued]);
});

it("keeps the pause when a timeline read that began before Stop finishes late", async () => {
  const { project, current } = open();
  let finishRead!: (response: Awaited<ReturnType<typeof api.workspace>>) => void;
  vi.spyOn(api, "workspace").mockImplementation(() => new Promise(resolve => { finishRead = resolve; }));
  vi.spyOn(api, "stopEditing").mockResolvedValue({ project: { ...project, editingPaused: true }, tasks: [] });
  const read = initial.refreshHead(PRJ);
  await initial.stopEditing(PRJ);
  finishRead({ project: { ...project, editingPaused: false }, timeline: current.timeline });
  await read;
  expect(store().project.editingPaused).toBe(true);
});

it("keeps a confirmed Stop when a reconnect finishes reading an older project", async () => {
  const { project, current } = open();
  const { snapshot } = answering(project);
  let finish!: (response: Awaited<ReturnType<typeof api.workspace>>) => void;
  snapshot.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  vi.spyOn(api, "stopEditing").mockResolvedValue({ project: { ...project, rowRevision: 2, editingPaused: true }, tasks: [] });
  const read = initial.load(PRJ);
  await initial.stopEditing(PRJ);
  finish({ project: { ...project, rowRevision: 1, editingPaused: false }, timeline: current.timeline });
  await read;
  expect(store().project).toMatchObject({ rowRevision: 2, editingPaused: true });
});

it.each(["reconnect", "tab return"])("merges a %s with file changes the editor made while it loaded", async mode => {
  const { project, current } = open();
  const [first, second, third] = project.media;
  const changed = { ...first!, audioTrack: 2 };
  const refreshed = { ...third!, name: "Changed elsewhere" };
  const { snapshot } = answering(project);
  let finish!: (response: Awaited<ReturnType<typeof api.workspace>>) => void;
  snapshot.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  vi.spyOn(api, "renders").mockResolvedValue({ renders: [] });
  vi.spyOn(api, "setMediaAudioTrack").mockResolvedValue({ media: changed });
  vi.spyOn(api, "removeMedia").mockResolvedValue({});
  const tab = mode === "tab return";
  if (tab) useProjectStore.setState({ current: null });
  const read = initial.load(PRJ, 0, tab ? { workspace: current } : undefined);
  await initial.setMediaAudioTrack(first!.id, 2);
  await initial.removeMedia(second!.id);
  finish({ project: { ...project, media: [first!, second!, refreshed] }, timeline: current.timeline });
  await read;
  expect(store().media.map(m => [m.id, m.audioTrack, m.name])).toEqual([changed, refreshed].map(m => [m.id, m.audioTrack, m.name]));
  expect(store().sourcePreviewRevisions?.[first!.id]).toBe(1);
});

it("keeps the continuation's newer socket state when the Stop response arrives", async () => {
  const { db, project } = open();
  const running = { ...db.tasks.find(t => t.kind === "edit")!, projectId: PRJ, state: "running" as const };
  const held = { ...running, id: "tsk_held", state: "queued" as const, resumeRootId: running.id, resumesAfterProjectStop: true };
  useProjectStore.setState({ current: { ...store(), tasks: [running] } });
  let finishStop!: (response: Awaited<ReturnType<typeof api.stopEditing>>) => void;
  vi.spyOn(api, "stopEditing").mockImplementation(() => new Promise(resolve => { finishStop = resolve; }));
  const stop = initial.stopEditing(PRJ);
  initial.applyEvent({ type: "task.updated", projectId: PRJ, task: { ...held, state: "cancelled" } });
  finishStop({ project: { ...project, editingPaused: true }, tasks: [{ ...running, state: "cancelled", retryTaskId: held.id }, held] });
  await stop;
  expect(store().tasks).toEqual([{ ...running, state: "cancelled", retryTaskId: held.id }, { ...held, state: "cancelled" }]);
});

it("says a project is in the trash when it can't be opened because it was deleted", async () => {
  useProjectStore.setState({ current: null, status: "idle" });
  const { ScarletApiError } = await import("@scarlet/shared");
  vi.spyOn(api, "workspace").mockRejectedValue(new ScarletApiError(404, "not_found", "No such project"));
  const trashed = { id: PRJ, name: "Old film", deletedAt: "2026-10-01T00:00:00.000Z", purgeAt: "2026-10-31T00:00:00.000Z" };
  const trash = vi.spyOn(api, "trash").mockResolvedValue({ projects: [trashed] } as never);
  await initial.load(PRJ);
  expect(useProjectStore.getState()).toMatchObject({ status: "error", error: "No such project", trashedProject: trashed, current: null });
  // Not in the trash either, or the trash can't be read: it is just an error.
  trash.mockRejectedValue(new Error("engine away"));
  await initial.load(PRJ);
  expect(useProjectStore.getState()).toMatchObject({ status: "error", trashedProject: null });
  // Any other failure doesn't look in the trash.
  vi.mocked(api.workspace).mockRejectedValue(new Error("engine away"));
  await initial.load(PRJ);
  expect(trash).toHaveBeenCalledTimes(2);
  expect(useProjectStore.getState()).toMatchObject({ status: "error", error: "engine away" });
});

it("keeps the open project on screen when reading it again fails, with what the socket said meanwhile", async () => {
  const { db, project } = open({ reviewStatus: "loading" });
  let refuse!: (error: Error) => void;
  vi.spyOn(api, "workspace").mockImplementation(() => new Promise((_resolve, reject) => { refuse = reject; }));
  const reloading = initial.load(PRJ);
  const media = { ...db.media[PRJ]![0]!, id: "med_during", status: "ready" as const };
  initial.applyEvent({ type: "project.updated", projectId: PRJ, project: { ...project, name: "Renamed meanwhile" } });
  initial.upsertMedia(PRJ, media);
  refuse(new Error("engine away"));
  await reloading;
  expect(useProjectStore.getState()).toMatchObject({ status: "error", error: "engine away" });
  expect(store()).toMatchObject({ project: { name: "Renamed meanwhile" }, reviewStatus: "error", reviewError: "engine away" });
  expect(store().media.map(m => m.id)).toContain("med_during");
});

/** The engine answering every read of the sample project. A test makes the read it is about fail. */
function answering(project: ProjectData["project"]) {
  const snapshot = vi.spyOn(api, "workspace").mockResolvedValue({ project, timeline: null });
  vi.spyOn(api, "changes").mockResolvedValue({ changes: [] });
  vi.spyOn(api, "notes").mockResolvedValue({ notes: [] });
  const requests = vi.spyOn(api, "tasks").mockResolvedValue({ tasks: [] });
  return { snapshot, requests };
}

it("reads the open project again by itself when reading it anew failed with nothing on screen to say so, a few times and then no more", async () => {
  vi.useFakeTimers();
  const { db, project } = open();
  const task = { ...db.tasks.find(t => t.kind !== "transcribe")!, id: "task_run", projectId: PRJ, state: "running" as const };
  open({ tasks: [task] });
  const { snapshot, requests } = answering(project);
  // The socket is back before the engine answers: the requests can't be read, and the run finished while it was away.
  requests.mockRejectedValue(new Error("engine away"));
  await initial.load(PRJ);
  // The project is on screen as it was, with no error and no Retry to press.
  expect(store().reviewStatus).toBeUndefined();
  expect(store().tasks).toMatchObject([{ id: "task_run", state: "running" }]);
  requests.mockResolvedValue({ tasks: [{ ...task, state: "done" }] });
  await vi.advanceTimersByTimeAsync(999);
  expect(snapshot).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(1);
  expect(store().tasks).toMatchObject([{ id: "task_run", state: "done" }]);
  expect(snapshot).toHaveBeenCalledTimes(2);
  // Read whole: there is nothing left to try.
  expect(vi.getTimerCount()).toBe(0);

  // An engine that stays away is asked again after 1, 2, 4 and 8 seconds, and then left alone.
  requests.mockRejectedValue(new Error("engine away"));
  snapshot.mockClear();
  await initial.load(PRJ);
  for (const [wait, reads] of [[1000, 2], [2000, 3], [4000, 4], [8000, 5]] as const) {
    await vi.advanceTimersByTimeAsync(wait - 1);
    expect(snapshot).toHaveBeenCalledTimes(reads - 1);
    await vi.advanceTimersByTimeAsync(1);
    expect(snapshot).toHaveBeenCalledTimes(reads);
  }
  expect(vi.getTimerCount()).toBe(0);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(snapshot).toHaveBeenCalledTimes(5);

  // A project that can't be read at all stays on screen the same way, and is read again the same way.
  snapshot.mockRejectedValueOnce(new Error("engine away"));
  requests.mockResolvedValue({ tasks: [{ ...task, state: "done" }] });
  await initial.load(PRJ);
  expect(useProjectStore.getState()).toMatchObject({ status: "error", error: "engine away" });
  expect(store().reviewStatus).toBeUndefined();
  await vi.advanceTimersByTimeAsync(1000);
  expect(useProjectStore.getState()).toMatchObject({ status: "ready", error: null });
  expect(vi.getTimerCount()).toBe(0);
});

it("keeps one try at reading the project again waiting at most, and drops it when anything else reads the project, another opens or it closes", async () => {
  vi.useFakeTimers();
  const { project } = open();
  const { snapshot, requests } = answering(project);
  requests.mockRejectedValue(new Error("engine away"));
  await initial.load(PRJ);
  expect(vi.getTimerCount()).toBe(1);
  // The socket comes back once more: its read drops the wait as it starts, and when it fails too it leaves its own.
  const again = initial.load(PRJ);
  expect(vi.getTimerCount()).toBe(0);
  await again;
  expect(vi.getTimerCount()).toBe(1);
  // A read that fails after a later one began is out of date: the later read's wait stays as it is, and its try goes ahead.
  let refuse!: (error: Error) => void;
  requests.mockImplementationOnce(() => new Promise((_resolve, reject) => { refuse = reject; }));
  const earlier = initial.load(PRJ);
  await vi.advanceTimersByTimeAsync(0);
  await initial.load(PRJ);
  refuse(new Error("engine away"));
  await earlier;
  expect(vi.getTimerCount()).toBe(1);
  snapshot.mockClear();
  await vi.advanceTimersByTimeAsync(1000);
  expect(snapshot).toHaveBeenCalledTimes(1);

  // Another project is opened: the first is not read again.
  requests.mockResolvedValue({ tasks: [] });
  await initial.load("prj_other");
  expect(vi.getTimerCount()).toBe(0);
  await vi.advanceTimersByTimeAsync(20_000);
  expect(snapshot).toHaveBeenLastCalledWith("prj_other");

  // The project is closed.
  requests.mockRejectedValue(new Error("engine away"));
  open();
  await initial.load(PRJ);
  expect(vi.getTimerCount()).toBe(1);
  vi.spyOn(api, "deleteProject").mockResolvedValue(undefined as never);
  await initial.deleteProject(PRJ);
  expect(vi.getTimerCount()).toBe(0);

  // A failure that is on screen has Retry beside it: trying again is the editor's.
  open({ reviewStatus: "error", reviewError: "history unavailable" });
  await initial.load(PRJ);
  expect(store().reviewStatus).toBe("error");
  expect(vi.getTimerCount()).toBe(0);
  useProjectStore.setState({ current: null, status: "idle" });
  await initial.load(PRJ);
  expect(store().reviewStatus).toBe("error");
  expect(vi.getTimerCount()).toBe(0);

  // Putting the store back, as after every test here, closes the project: no wait is left for the next test.
  open();
  await initial.load(PRJ);
  expect(vi.getTimerCount()).toBe(1);
  useProjectStore.setState(initial, true);
  expect(vi.getTimerCount()).toBe(0);
});

it("doesn't follow a project again by reading it again, so one the editor has left stays left", async () => {
  vi.useFakeTimers();
  let socket!: TestSocket;
  class TestSocket {
    static OPEN = 1;
    readyState = 0;
    onopen?: () => void;
    onmessage?: (event: { data: string }) => void;
    send = vi.fn();
    close = vi.fn();
    constructor() { socket = this; }
  }
  vi.stubGlobal("WebSocket", TestSocket);
  const { project } = open();
  const { snapshot, requests } = answering(project);
  requests.mockRejectedValue(new Error("engine away"));
  const stop = startRealtime();
  try {
    socket.readyState = TestSocket.OPEN;
    socket.onopen!();
    const reading = initial.load(PRJ);
    socket.onmessage!({ data: JSON.stringify({ type: "project.subscribed", projectId: PRJ, found: true }) });
    await reading;
    expect(socket.send).toHaveBeenCalledExactlyOnceWith(JSON.stringify({ type: "subscribe", projectId: PRJ }));
    // The editor goes back to the library while a try is waiting. The store isn't told, so the tries go on,
    // and none of them asks the engine for the project's events again.
    leaveProject(PRJ);
    socket.send.mockClear();
    await vi.advanceTimersByTimeAsync(15_000);
    expect(socket.send).not.toHaveBeenCalled();
    expect(snapshot).toHaveBeenCalledTimes(5);
  } finally {
    leaveProject(PRJ);
    stop();
    vi.unstubAllGlobals();
  }
});

it("opens with the history marked unread when it can't be read, and fills in token counts when they arrive", async () => {
  useProjectStore.setState({ current: null, status: "idle" });
  const { project } = open();
  useProjectStore.setState({ current: null });
  vi.spyOn(api, "workspace").mockResolvedValue({ project, timeline: null });
  vi.spyOn(api, "changes").mockRejectedValue(new Error("history unavailable"));
  vi.spyOn(api, "notes").mockResolvedValue({ notes: [] });
  vi.spyOn(api, "tasks").mockResolvedValue({ tasks: [] });
  const totals = { runs: 2, inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, totalTokens: 15, firstAt: null, lastAt: null };
  vi.spyOn(api, "projectUsage").mockImplementation(async () => {
    // The socket reports a newer total for one request while the totals are read.
    initial.applyEvent({ type: "task.usage", projectId: PRJ, taskId: "task_live", usage: { ...totals, runs: 9 } });
    return { groups: [{ key: "task_a", ...totals }, { key: "task_live", ...totals }, { key: "", ...totals }] } as never;
  });
  await initial.load(PRJ);
  expect(useProjectStore.getState().status).toBe("ready");
  expect(store()).toMatchObject({ reviewStatus: "error", reviewError: "history unavailable" });
  await vi.waitFor(() => expect(store().taskUsage).toEqual({ task_a: totals, task_live: { ...totals, runs: 9 } }));
});

it("marks partial usage after a failed read and recovers prices and hand-off links on reconnect", async () => {
  const { db, project } = open();
  const parent = db.tasks.find(t => t.kind === "edit")!;
  const helper = { ...parent, id: "helper", kind: "hand_off" as const, context: { checksTaskId: parent.id } };
  const totals = { runs: 1, inputTokens: 20, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0,
    totalTokens: 20, firstAt: null, lastAt: null };
  vi.spyOn(api, "workspace").mockResolvedValue({ project, timeline: null });
  vi.spyOn(api, "changes").mockResolvedValue({ changes: [] });
  vi.spyOn(api, "notes").mockResolvedValue({ notes: [] });
  vi.spyOn(api, "tasks").mockResolvedValue({ tasks: [parent], handOffs: [helper] });
  vi.mocked(api.projectUsage).mockRejectedValueOnce(new Error("History unavailable"));
  await initial.load(PRJ);
  initial.applyEvent({ type: "task.usage", projectId: PRJ, taskId: parent.id, usage: totals });
  expect(store().taskUsageStatus).toBe("error");
  vi.mocked(api.projectUsage).mockImplementationOnce(async () => {
    expect(store().handOffs).toEqual([helper]);
    return { by: "task", groups: [{ key: parent.id, ...totals, estimatedApiCostUsd: 0.01 }], total: totals };
  });
  await initial.load(PRJ);
  await vi.waitFor(() => expect(store().taskUsageStatus).toBeUndefined());
  expect(store().taskUsage?.[parent.id]?.estimatedApiCostUsd).toBe(0.01);
});

it("reads the versions once, and not into a project whose edit moved on meanwhile", async () => {
  const { project } = open();
  let answer!: (response: { versions: never[] }) => void;
  const read = vi.spyOn(api, "versions").mockImplementation(() => new Promise(resolve => { answer = resolve; }));
  const first = initial.loadVersions();
  const again = initial.loadVersions();
  expect(read).toHaveBeenCalledTimes(1);
  useProjectStore.setState({ current: { ...store(), project: { ...project, head: "moved-on" } } });
  answer({ versions: [] });
  await Promise.all([first, again]);
  expect(store().versions).toBeUndefined();
  read.mockResolvedValue({ versions: [] });
  await initial.loadVersions();
  expect(store().versions).toEqual([]);
  // Already read: not asked for again.
  await initial.loadVersions();
  expect(read).toHaveBeenCalledTimes(2);
});

it("drops a file that was taken out of the project, on the engine's answer and when the engine says so by itself", async () => {
  const db = buildDb();
  const project = db.projects.find(p => p.id === PRJ)!;
  const [first, second, third] = db.media[PRJ]!.map(m => m.id);
  useProjectStore.setState({ current: { id: PRJ, project, timeline: null, media: db.media[PRJ]!, changes: [], notes: [], tasks: [], renders: [], taskEvents: {} } });
  const files = () => useProjectStore.getState().current!.media.map(m => m.id);
  initial.applyEvent({ type: "media.removed", projectId: PRJ, mediaId: first! });
  expect(files()).toEqual([second, third]);
  // Refused, the file stays and the reason goes to whoever asked.
  const remove = vi.spyOn(api, "removeMedia").mockRejectedValueOnce(new Error("It is in the video."));
  await expect(initial.removeMedia(second!)).rejects.toThrow("It is in the video.");
  expect(files()).toEqual([second, third]);
  remove.mockResolvedValueOnce({});
  await initial.removeMedia(second!);
  expect(remove).toHaveBeenLastCalledWith(PRJ, second);
  expect(files()).toEqual([third]);
});

it("keeps the timeline it has when the project is read again and the video hasn't changed, so the player doesn't reopen its stream", async () => {
  const db = buildDb();
  const project = db.projects.find(p => p.id === PRJ)!;
  const timeline = db.timelines[project.head!]!;
  useProjectStore.setState({ status: "ready", current: { id: PRJ, project, timeline,
    media: project.media, changes: [], notes: [], tasks: [], renders: [], taskEvents: {} } });
  vi.spyOn(api, "changes").mockResolvedValue({ changes: [] });
  vi.spyOn(api, "notes").mockResolvedValue({ notes: [] });
  vi.spyOn(api, "tasks").mockResolvedValue({ tasks: [] });
  // A reconnect reads the same version again: the same content, as a new object.
  const read = vi.spyOn(api, "workspace").mockResolvedValue({ project, timeline: structuredClone(timeline) });
  await initial.load(PRJ);
  expect(useProjectStore.getState().current!.timeline).toBe(timeline);
  await initial.refreshHead(PRJ);
  expect(useProjectStore.getState().current!.timeline).toBe(timeline);
  // A new version takes its place.
  const moved = { ...structuredClone(timeline), version: "moved-on" };
  read.mockResolvedValue({ project: { ...project, head: "moved-on" }, timeline: moved });
  await initial.load(PRJ);
  expect(useProjectStore.getState().current!.timeline).toBe(moved);
});

it("restores the cut and its edits together and keeps new decisions over a late tab refresh", async () => {
  const { db, current } = open();
  const task = db.tasks.find(t => t.projectId === PRJ && t.kind === "edit")!;
  const saved = { ...current, tasks: [task], changes: db.changes.filter(c => c.projectId === PRJ), loadRevision: 0 };
  useProjectStore.setState({ current: null });
  let finish!: () => void;
  vi.spyOn(api, "workspace").mockImplementation(() => new Promise(resolve => {
    finish = () => resolve({ project: saved.project, timeline: structuredClone(saved.timeline) });
  }));
  vi.spyOn(api, "tasks").mockResolvedValue({ tasks: [task] });
  vi.spyOn(api, "changes").mockResolvedValue({ changes: saved.changes });
  vi.spyOn(api, "notes").mockResolvedValue({ notes: [] });
  const done = initial.load(PRJ, 0, { workspace: saved });
  expect(store().timeline).toBe(saved.timeline);
  expect(store().changes).toBe(saved.changes);
  expect(store().reviewStatus).toBeUndefined();
  const activation = store().loadRevision;
  const changed = { ...task, state: "done" as const, summary: "Updated during the switch" };
  initial.applyEvent({ type: "task.updated", projectId: PRJ, task: changed });
  const created = { ...task, id: "task_new" };
  vi.spyOn(api, "createTask").mockResolvedValue({ task: created });
  await initial.createTask(PRJ, { kind: "edit", agent: task.agent, instruction: "Keep this new request" });
  finish();
  await done;
  expect(store().tasks).toEqual([changed, created]);
  expect(store().timeline).toBe(saved.timeline);
  expect(store().loadRevision).toBe(activation);
});

it("refreshes changed source media without reopening an unchanged preview on a tab return", async () => {
  const { db, current } = open();
  const keys = { context: fullRenderContext(current.project), preview: "preview", delivery: "delivery" };
  const saved = { ...current, fullRenderKeys: keys, renders: db.renders, renderSettingsRevision: 4 };
  const workspace = vi.spyOn(api, "workspace");
  vi.spyOn(api, "tasks").mockResolvedValue({ tasks: [] });
  vi.spyOn(api, "changes").mockResolvedValue({ changes: [] });
  vi.spyOn(api, "notes").mockResolvedValue({ notes: [] });
  for (const changed of [false, true]) {
    useProjectStore.setState({ current: null });
    const project = structuredClone(current.project);
    if (changed) project.media[0]!.path += ".replacement";
    workspace.mockResolvedValueOnce({ project, timeline: structuredClone(current.timeline) });
    await initial.load(PRJ, 0, { workspace: saved });
    expect(store().fullRenderKeys).toBe(changed ? undefined : keys);
    expect(store().renderSettingsRevision).toBe(changed ? 5 : 4);
    expect(store().media[0]!.path).toBe(project.media[0]!.path);
  }
});

it.each(["unchanged", "renamed", "relinked", "new track", "evicted", "new settings", "new cut", "unverified"])(
  "refreshes an open project's playback without clearing a valid picture (%s)", async change => {
    const { db, current, project } = open();
    const preview = db.renders.find(r => r.kind === "full")!;
    const keys = { context: fullRenderContext(project), preview: preview.key, delivery: "delivery" };
    const renders = [preview];
    const source = project.media[0]!;
    const revisions = { [source.id]: 7 };
    useProjectStore.setState({ current: { ...current, renders, fullRenderKeys: keys, renderSettingsRevision: 4, sourcePreviewRevisions: revisions } });
    const next = structuredClone(project);
    if (change === "renamed") next.media[0]!.name = "Renamed clip";
    if (change === "relinked") next.media[0]!.path += ".replacement";
    if (change === "new track") next.media[0]!.audioTrack = 2;
    if (change === "new cut") next.head = "another-version";
    const returned = change === "evicted" ? [] : structuredClone(renders);
    const checkedKeys = change === "new settings" ? { ...keys, preview: "different-key" } : { ...keys };
    vi.spyOn(api, "workspace").mockResolvedValue({ project: next, timeline: structuredClone(current.timeline) });
    vi.spyOn(api, "tasks").mockResolvedValue({ tasks: [] });
    vi.spyOn(api, "changes").mockResolvedValue({ changes: [] });
    vi.spyOn(api, "notes").mockResolvedValue({ notes: [] });
    const check = vi.spyOn(api, "renders").mockResolvedValue({ renders: returned, fullRenderKeys: checkedKeys });
    if (change === "unverified") check.mockRejectedValue(new Error("engine unavailable"));
    const seen = new Set<string | undefined>();
    const stop = useProjectStore.subscribe(({ current }) => seen.add(selectHeadRender(current)?.id));
    try { await initial.load(PRJ); } finally { stop(); }
    expect(store().media).toEqual(next.media);
    expect(store().project.head).toBe(next.head);
    if (change === "unchanged" || change === "renamed") {
      expect(seen).toEqual(new Set([preview.id]));
      expect(store().renders).toBe(renders);
      expect(store().fullRenderKeys).toBe(keys);
      expect(store().renderSettingsRevision).toBe(4);
      expect(store().sourcePreviewRevisions).toBe(revisions);
      if (change === "unchanged") expect(store().media).toBe(current.media);
      expect(store().media[1]).toBe(current.media[1]);
    } else {
      expect(selectHeadRender(store())).toBeUndefined();
      expect(store().renderSettingsRevision).toBe(5);
      if (change === "relinked" || change === "new track") expect(store().sourcePreviewRevisions?.[source.id]).toBe(8);
    }
  },
);

it("invalidates the picture once for several source changes and keeps metadata-only previews", async () => {
  const { current, project } = open();
  const first = project.media[0]!;
  const stamp = { size: 42, mtimeMs: 1, ctimeMs: 1 };
  const media = [first, { ...first, id: "second", fingerprintStamp: stamp }, { ...first, id: "third" }];
  const revisions = { [first.id]: 4, second: 2, third: 1 };
  useProjectStore.setState({ current: { ...current, media, sourcePreviewRevisions: revisions, renderSettingsRevision: 3 } });
  const incoming = [
    { ...media[2]!, name: "Renamed" },
    { ...first, audioTrack: 2 },
    { ...media[1]!, fingerprintStamp: { ...stamp, ctimeMs: 2 } },
    { ...first, id: "added" },
  ];
  vi.spyOn(api, "workspace").mockResolvedValue({ project: { ...project, media: incoming }, timeline: current.timeline });
  vi.spyOn(api, "tasks").mockResolvedValue({ tasks: [] });
  vi.spyOn(api, "changes").mockResolvedValue({ changes: [] });
  vi.spyOn(api, "notes").mockResolvedValue({ notes: [] });

  await initial.load(PRJ);
  expect(store().media).toEqual(incoming);
  expect(store().renderSettingsRevision).toBe(4);
  expect(store().sourcePreviewRevisions).toEqual({ [first.id]: 5, second: 3, third: 1 });
  expect(revisions).toEqual({ [first.id]: 4, second: 2, third: 1 });
});

it("doesn't apply a late movie check to the next project", async () => {
  const { db, current, project } = open();
  const preview = db.renders.find(r => r.kind === "full")!;
  const keys = { context: fullRenderContext(project), preview: preview.key, delivery: "delivery" };
  useProjectStore.setState({ current: { ...current, renders: [preview], fullRenderKeys: keys } });
  const second = { ...project, id: "prj_other" };
  vi.spyOn(api, "workspace").mockResolvedValueOnce({ project, timeline: current.timeline })
    .mockResolvedValueOnce({ project: second, timeline: current.timeline });
  vi.spyOn(api, "tasks").mockResolvedValue({ tasks: [] });
  vi.spyOn(api, "changes").mockResolvedValue({ changes: [] });
  vi.spyOn(api, "notes").mockResolvedValue({ notes: [] });
  let finish!: () => void;
  vi.spyOn(api, "renders").mockImplementation(() => new Promise(resolve => {
    finish = () => resolve({ renders: [preview], fullRenderKeys: keys });
  }));
  const reload = initial.load(PRJ);
  await vi.waitFor(() => expect(finish).toBeDefined());
  await initial.load(second.id);
  finish();
  await reload;
  expect(store().id).toBe(second.id);
  expect(store().renders).toEqual([]);
  expect(store().fullRenderKeys).toBeUndefined();
});
