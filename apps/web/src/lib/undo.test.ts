// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ScarletApiError, type Task } from "@scarlet/shared";
import type { Change } from "@scarlet/timeline";
import { flushAppLog, startAppLog, stopAppLog } from "./appLog";
import { api } from "./client";
import { beginEdgeUndo, beginPendingUndo, finishUndoNotice, forgetCalls, hasPendingUndo, lastStep, recordUndo, undoLast, undoPhrases, useUndoStore } from "./undo";

beforeEach(() => {
  vi.spyOn(api, "cancelTask").mockImplementation(async id => ({ task: { id } as Task }));
  vi.spyOn(api, "rejectChange").mockImplementation(async id => ({ change: { id } as Change }));
  vi.spyOn(api, "reopenChange").mockImplementation(async id => ({ change: { id } as Change }));
  vi.spyOn(api, "unkeepEdits").mockResolvedValue(undefined);
});
afterEach(() => {
  useUndoStore.setState({ steps: [], undoing: undefined, error: undefined, notice: undefined });
  vi.restoreAllMocks();
  localStorage.clear();
});

const task = (id: string, state: Task["state"], context: Task["context"] = {}, more: Partial<Task> = {}) =>
  ({ id, state, context, ...more }) as Task;
const change = (id: string, state: Change["state"], more: Partial<Change> = {}) =>
  ({ id, state, toVersion: `ver_${id}`, createdAt: "2026-11-18T10:00:00Z", ...more }) as Change;
const noRevert = () => { throw new Error("Nothing should be reverted."); };

it("leaves a pending rejection available on its mix if the editor switches during Undo", async () => {
  const done = beginPendingUndo("prj", { word: "Reject" });
  const revert = vi.fn().mockResolvedValue(undefined);
  const pending = undoLast("prj", { changes: [], tasks: [] }, revert, undefined, { branch: "main", getProject: () => undefined });
  recordUndo({ projectId: "prj", branch: "main", kind: "revision", word: "Reject", version: "v1" });
  done();
  expect(await pending).toBeUndefined();
  expect(revert).not.toHaveBeenCalled();
  expect(lastStep(useUndoStore.getState().steps, "prj", "main")).toMatchObject({ version: "v1" });
});

it("keeps identical timeline versions on two mixes separate for Undo", async () => {
  recordUndo({ kind: "revision", word: "Adjust", projectId: "prj", branch: "main", version: "v1" });
  const revert = vi.fn().mockResolvedValue(undefined);
  expect(await undoLast("prj", { changes: [], tasks: [] }, revert, undefined, { branch: "Short" })).toBeUndefined();
  expect(revert).not.toHaveBeenCalled();
  await undoLast("prj", { changes: [], tasks: [] }, revert, undefined, { branch: "main" });
  expect(revert).toHaveBeenCalledExactlyOnceWith("v1");
});

it("takes back the newest step first, one per press, and only in its own project", async () => {
  recordUndo({ kind: "revision", projectId: "prj", taskId: "task_a" });
  recordUndo({ kind: "revision", projectId: "other", taskId: "task_x" });
  recordUndo({ kind: "keep", word: "Keep", projectId: "prj", threadId: "thr", refs: [{ changeId: "chg", spot: 1 }], edit: { changeId: "chg", spot: 1 }, name: "Cut at 0:09" });
  const steps = () => useUndoStore.getState().steps;
  expect(lastStep(steps(), "prj")).toMatchObject({ kind: "keep", word: "Keep" });
  expect(await undoLast("prj", { changes: [], tasks: [] }, noRevert)).toMatchObject({ kind: "keep" });
  expect(api.unkeepEdits).toHaveBeenCalledWith("prj", { threadId: "thr", edits: [{ changeId: "chg", spot: 1 }] });
  expect(lastStep(steps(), "prj")).toMatchObject({ kind: "revision", taskId: "task_a" });
  expect(await undoLast("prj", { changes: [], tasks: [task("task_a", "queued")] }, noRevert)).toMatchObject({ taskId: "task_a" });
  expect(api.cancelTask).toHaveBeenCalledWith("task_a", false, true);
  expect(lastStep(steps(), "prj")).toBeUndefined();
  expect(lastStep(steps(), "other")).toMatchObject({ taskId: "task_x" });
});

it("stops a revision under way, and takes out what it already put in the video, newest first", async () => {
  recordUndo({ kind: "revision", projectId: "prj", taskId: "task_r" });
  const revert = vi.fn(async () => {});
  const changes = [change("first", "approved", { taskId: "task_r", appliedVersion: "ver_1" }),
    change("second", "approved", { taskId: "task_r2", appliedVersion: "ver_2", createdAt: "2026-11-18T10:05:00Z" }),
    change("edit", "approved", { taskId: "task_other" })];
  // It was picked up again as a second attempt, which is still running.
  const tasks = [task("task_r", "failed", { changeId: "edit" }, { retryTaskId: "task_r2" }), task("task_r2", "running", { changeId: "edit" })];
  await undoLast("prj", { changes, tasks }, revert);
  expect(api.cancelTask).toHaveBeenCalledWith("task_r2", false, true);
  expect(revert.mock.calls).toEqual([["ver_2"], ["ver_1"]]);
});

it("puts away the new version a call's revision made, and the pass it replaced waits for the editor again", async () => {
  recordUndo({ kind: "revision", projectId: "prj", taskId: "task_call" });
  const changes = [change("pass", "rejected", { replacedBy: "pass_v2" }), change("pass_v2", "ready", { taskId: "task_call" })];
  await undoLast("prj", { changes, tasks: [task("task_call", "done", { changeId: "pass", cutIndex: 3 })] }, noRevert);
  expect(api.cancelTask).not.toHaveBeenCalled();
  expect(api.rejectChange).toHaveBeenCalledWith("pass_v2", "Taken back with Undo.");
  expect(api.reopenChange).toHaveBeenCalledWith("pass");
});

it("keeps Scarlet's capital in the reason an undo failed, and starts any other reason small after the colon", async () => {
  const said = async (error: Error) => {
    recordUndo({ kind: "revision", word: "Reject", projectId: "prj", version: "ver_1" });
    await undoLast("prj", { changes: [], tasks: [] }, async () => { throw error; });
    return useUndoStore.getState().error?.text;
  };
  expect(await said(new TypeError("Failed to fetch"))).toBe("Couldn’t undo reject: Scarlet isn’t responding right now.");
  expect(await said(new Error("The video changed since."))).toBe("Couldn’t undo reject: the video changed since.");
});

it("says why a revision can't be taken back once the pass it made went in, and moves on to the step before", async () => {
  recordUndo({ kind: "keep", word: "Keep", projectId: "prj", threadId: "thr", refs: [{ changeId: "chg", spot: 0 }], edit: { changeId: "chg", spot: 0 } });
  recordUndo({ kind: "revision", projectId: "prj", taskId: "task_call" });
  const changes = [change("pass", "rejected", { replacedBy: "pass_v2" }), change("pass_v2", "approved", { taskId: "task_call" })];
  expect(await undoLast("prj", { changes, tasks: [task("task_call", "done", { changeId: "pass", cutIndex: 3 })] }, noRevert)).toBeUndefined();
  expect(useUndoStore.getState().error).toEqual({ projectId: "prj", text: "Couldn’t take back the revision: the version it made has been applied since.", at: expect.any(Number) });
  expect(api.rejectChange).not.toHaveBeenCalled();
  expect(lastStep(useUndoStore.getState().steps, "prj")).toMatchObject({ kind: "keep" });
  // The next press takes back the Keep, and the reason goes.
  await undoLast("prj", { changes, tasks: [] }, noRevert);
  expect(useUndoStore.getState().error).toBeUndefined();
});

it("leaves a revision still at work running when its version has been applied since and it can't be taken back", async () => {
  recordUndo({ kind: "revision", projectId: "prj", taskId: "task_call" });
  const changes = [change("pass", "rejected", { replacedBy: "pass_v2" }), change("pass_v2", "approved", { taskId: "task_call" })];
  expect(await undoLast("prj", { changes, tasks: [task("task_call", "running", { changeId: "pass", cutIndex: 3 })] }, noRevert)).toBeUndefined();
  expect(useUndoStore.getState().error?.text).toBe("Couldn’t take back the revision: the version it made has been applied since.");
  expect(api.cancelTask).not.toHaveBeenCalled();
});

it.each(["ready", "approved"] as const)("checks a replacement pass that becomes %s while Undo stops the revision", async state => {
  recordUndo({ kind: "revision", projectId: "prj", taskId: "task_call" });
  const revert = vi.fn(async () => {});
  const tasks = [task("task_call", "running", { changeId: "pass", cutIndex: 3 })];
  let changes = [change("pass", "revising")];
  vi.mocked(api.cancelTask).mockImplementationOnce(async id => {
    changes = [change("pass", "rejected", { replacedBy: "pass_v2" }), change("pass_v2", state, { taskId: id })];
    return { task: task(id, "cancelled") };
  });
  const step = await undoLast("prj", { changes, tasks }, revert, undefined, { getProject: () => ({ changes, tasks }) });
  expect(revert).not.toHaveBeenCalled();
  if (state === "approved") {
    expect(step).toBeUndefined();
    expect(useUndoStore.getState().error?.text).toContain("has been applied since");
    expect(api.rejectChange).not.toHaveBeenCalled();
    expect(api.reopenChange).not.toHaveBeenCalled();
  } else {
    expect(step).toMatchObject({ taskId: "task_call" });
    expect(api.rejectChange).toHaveBeenCalledWith("pass_v2", "Taken back with Undo.");
    expect(api.reopenChange).toHaveBeenCalledWith("pass");
  }
});

it("restores the prior pass when its replacement arrives before the link to it", async () => {
  recordUndo({ kind: "revision", projectId: "prj", taskId: "run" });
  const original = change("pass", "revising");
  const successor = change("next", "ready", { taskId: "run" });
  const run = task("run", "running", { changeId: original.id, cutIndex: 3 }, { changeIds: [successor.id] });
  const project = { changes: [original, successor], tasks: [run] };
  vi.mocked(api.cancelTask).mockResolvedValueOnce({ task: { ...run, state: "cancelled" } });
  vi.spyOn(api, "changes").mockResolvedValue({ changes: [
    successor, { ...original, state: "rejected", replacedBy: successor.id },
  ] });
  expect(await undoLast("prj", project, noRevert, undefined, { getProject: () => project })).toMatchObject({ taskId: "run" });
  expect(api.rejectChange).toHaveBeenCalledWith("next", "Taken back with Undo.");
  expect(api.reopenChange).toHaveBeenCalledExactlyOnceWith("pass");
});

it("reopens the pass from before the request when the same revision saved twice", async () => {
  recordUndo({ kind: "revision", projectId: "prj", taskId: "run" });
  const changes = [
    change("next", "ready", { taskId: "run" }),
    change("intermediate", "rejected", { taskId: "run", replacedBy: "next" }),
    change("pass", "rejected", { replacedBy: "intermediate" }),
  ];
  const tasks = [task("run", "done", { changeId: "pass" }, { changeIds: ["intermediate", "next"] })];
  expect(await undoLast("prj", { changes, tasks }, noRevert)).toMatchObject({ taskId: "run" });
  expect(api.rejectChange).toHaveBeenCalledExactlyOnceWith("next", "Taken back with Undo.");
  expect(api.reopenChange).toHaveBeenCalledExactlyOnceWith("pass");
});

it("leaves a revision available to undo if the editor changes mixes while stopping it", async () => {
  recordUndo({ kind: "revision", projectId: "prj", taskId: "task_r" });
  const project = { changes: [change("old", "approved", { taskId: "task_r" })], tasks: [task("task_r", "running")] };
  const revert = vi.fn(async () => {});
  let here = true;
  vi.mocked(api.cancelTask).mockImplementationOnce(async id => {
    here = false;
    return { task: task(id, "cancelled") };
  });
  expect(await undoLast("prj", project, revert, undefined, { getProject: () => here ? project : undefined })).toBeUndefined();
  expect(revert).not.toHaveBeenCalled();
  expect(lastStep(useUndoStore.getState().steps, "prj")).toMatchObject({ taskId: "task_r" });
  expect(useUndoStore.getState().notice).toBeUndefined();
  expect(useUndoStore.getState().undoing).toBeUndefined();
});

it("takes a call's Keep back through the page that holds its pass, not the Keep before it, and says the page's reason when it can't", async () => {
  recordUndo({ kind: "keep", word: "Keep", projectId: "prj", threadId: "thr", refs: [{ changeId: "chg", spot: 0 }], edit: { changeId: "chg", spot: 0 } });
  recordUndo({ kind: "call", word: "Keep", projectId: "prj", changeId: "pass", index: 2 });
  const uncall = vi.fn();
  expect(await undoLast("prj", { changes: [], tasks: [] }, noRevert, uncall)).toMatchObject({ kind: "call", changeId: "pass", index: 2 });
  expect(uncall.mock.calls).toEqual([[expect.objectContaining({ changeId: "pass", index: 2 })]]);
  expect(api.unkeepEdits).not.toHaveBeenCalled();
  // A Reject edit on a call whose pass has gone in since: the reason shows, and the Keep before it is left alone.
  recordUndo({ kind: "call", word: "Reject", projectId: "prj", changeId: "pass", index: 1, was: "cut" });
  uncall.mockImplementation(() => { throw new Error("Its pass has been applied since."); });
  expect(await undoLast("prj", { changes: [], tasks: [] }, noRevert, uncall)).toBeUndefined();
  expect(useUndoStore.getState().error).toEqual({ projectId: "prj", text: "Couldn’t undo reject: its pass has been applied since.", at: expect.any(Number) });
  expect(api.unkeepEdits).not.toHaveBeenCalled();
  expect(lastStep(useUndoStore.getState().steps, "prj")).toMatchObject({ kind: "keep" });
  // Once no pass waits, the calls made on it go from the list together, in this project only.
  recordUndo({ kind: "call", word: "Keep", projectId: "prj", changeId: "pass", index: 0 });
  recordUndo({ kind: "call", word: "Keep", projectId: "other", changeId: "pass_other", index: 0 });
  recordUndo({ kind: "call", word: "Keep", projectId: "prj", changeId: "pass", index: 1 });
  forgetCalls("prj");
  expect(lastStep(useUndoStore.getState().steps, "prj")).toMatchObject({ kind: "keep" });
  expect(lastStep(useUndoStore.getState().steps, "other")).toMatchObject({ kind: "call", changeId: "pass_other" });
});

it("takes back a direct cut-edge adjustment on a waiting call by rejecting the new pass and reopening the prior pass", async () => {
  recordUndo({ kind: "callAdjust", word: "Adjust", projectId: "prj", changeId: "pass_v2", replacedId: "pass", index: 1, name: "Cut at 0:09" });
  const changes = [change("pass", "rejected", { replacedBy: "pass_v2" }), change("pass_v2", "ready")];
  expect(await undoLast("prj", { changes, tasks: [] }, noRevert)).toMatchObject({ kind: "callAdjust", changeId: "pass_v2", replacedId: "pass", index: 1 });
  expect(api.rejectChange).toHaveBeenCalledWith("pass_v2", "Taken back with Undo.");
  expect(api.reopenChange).toHaveBeenCalledWith("pass");
  // Once the adjusted pass has been applied, ⌘Z explains why and leaves the pass alone.
  recordUndo({ kind: "callAdjust", word: "Adjust", projectId: "prj", changeId: "pass_v3", replacedId: "pass_v2", index: 1 });
  expect(await undoLast("prj", { changes: [change("pass_v3", "approved")], tasks: [] }, noRevert)).toBeUndefined();
  expect(useUndoStore.getState().error).toEqual({ projectId: "prj", text: "Couldn’t put the edge back: its pass has been applied since.", at: expect.any(Number) });
  // forgetCalls drops pending callAdjust entries too.
  recordUndo({ kind: "callAdjust", word: "Adjust", projectId: "prj", changeId: "pass_v4", replacedId: "pass_v3", index: 0 });
  forgetCalls("prj");
  expect(lastStep(useUndoStore.getState().steps, "prj")).toBeUndefined();
});

it("logs a ⌘Z that had nothing to take back, or came while another was still under way", async () => {
  const lines: string[] = [];
  startAppLog(batch => lines.push(...batch));
  expect(await undoLast("prj", { changes: [], tasks: [] }, noRevert)).toBeUndefined();
  recordUndo({ kind: "revision", projectId: "prj", taskId: "task_a" });
  useUndoStore.setState({ undoing: 1 });
  expect(await undoLast("prj", { changes: [], tasks: [] }, noRevert)).toBeUndefined();
  flushAppLog();
  stopAppLog();
  expect(lines).toEqual([expect.stringMatching(/^\[action\] .* undo-skipped project=prj reason=empty$/), expect.stringMatching(/^\[action\] .* undo-skipped project=prj reason=busy$/)]);
  expect(lastStep(useUndoStore.getState().steps, "prj")).toMatchObject({ taskId: "task_a" });
});

it("says on the picture that it is taking a step back from the press, then that it has, and holds that until the card is up", async () => {
  recordUndo({ kind: "revision", word: "Reject", projectId: "prj", version: "ver_back", threadId: "thr", edit: { changeId: "chg", spot: 1 }, name: "Cut 0:25" });
  let landed!: () => void;
  const revert = vi.fn(() => new Promise<void>(resolve => { landed = resolve; }));
  const running = undoLast("prj", { changes: [], tasks: [] }, revert, undefined, { holdNotice: () => true });
  expect(useUndoStore.getState().notice).toMatchObject({ projectId: "prj", phase: "undoing", word: "reject", name: "Cut 0:25", restored: "chg/1" });
  landed();
  const step = await running;
  // Taken back, it still says Undoing… until the page has the edit's card up again.
  expect(useUndoStore.getState().notice?.phase).toBe("undoing");
  finishUndoNotice(step!.id);
  expect(useUndoStore.getState().notice).toMatchObject({ phase: "done", word: "reject", restored: "chg/1" });
  // A step that opens nothing says it is done as soon as it is.
  recordUndo({ kind: "revision", word: "Adjust", projectId: "prj", name: "Trim intro", version: "ver_adjust" });
  const putBack = vi.fn(async () => {});
  await undoLast("prj", { changes: [], tasks: [] }, putBack);
  expect(putBack).toHaveBeenCalledWith("ver_adjust");
  expect(useUndoStore.getState().notice).toMatchObject({ phase: "done", word: "adjust", name: "Trim intro" });
});

it("takes back a Reject still on its way when ⌘Z is pressed before it is in, never the step before it", async () => {
  recordUndo({ kind: "keep", word: "Keep", projectId: "prj", threadId: "thr", refs: [{ changeId: "chg", spot: 0 }], edit: { changeId: "chg", spot: 0 } });
  const revert = vi.fn(async () => {});
  const settled = beginPendingUndo("prj", { word: "Reject" });
  expect(hasPendingUndo("prj")).toBe(true);
  const running = undoLast("prj", { changes: [], tasks: [] }, revert);
  expect(useUndoStore.getState().notice).toMatchObject({ phase: "undoing", word: "reject" });
  // The rejection lands: its step is recorded, then the press takes it back.
  recordUndo({ kind: "revision", word: "Reject", projectId: "prj", version: "ver_back", threadId: "thr", edit: { changeId: "chg", spot: 1 } });
  settled();
  expect(await running).toMatchObject({ kind: "revision", version: "ver_back" });
  expect(revert).toHaveBeenCalledExactlyOnceWith("ver_back");
  expect(api.unkeepEdits).not.toHaveBeenCalled();
  expect(lastStep(useUndoStore.getState().steps, "prj")).toMatchObject({ kind: "keep" });
  // One that never went through takes nothing back, and its notice goes.
  const failed = beginPendingUndo("prj", { word: "Reject" });
  const nothing = undoLast("prj", { changes: [], tasks: [] }, revert);
  failed();
  expect(await nothing).toBeUndefined();
  expect(useUndoStore.getState().notice).toBeUndefined();
  expect(api.unkeepEdits).not.toHaveBeenCalled();
  expect(lastStep(useUndoStore.getState().steps, "prj")).toMatchObject({ kind: "keep" });
});

it("still takes back the Reject ⌘Z waits for when an edge is dragged before the Reject is in", async () => {
  recordUndo({ kind: "keep", word: "Keep", projectId: "prj", threadId: "thr", refs: [{ changeId: "chg", spot: 0 }], edit: { changeId: "chg", spot: 0 } });
  const revert = vi.fn(async () => {});
  const settled = beginPendingUndo("prj", { word: "Reject" });
  const running = undoLast("prj", { changes: [], tasks: [] }, revert);
  expect(useUndoStore.getState().notice).toMatchObject({ phase: "undoing", word: "reject" });
  // An edge drag starts saving meanwhile, and its save lands after the rejection's.
  const drag = beginEdgeUndo("prj", "main");
  recordUndo({ kind: "revision", word: "Reject", projectId: "prj", version: "ver_back", threadId: "thr", edit: { changeId: "chg", spot: 1 } });
  settled();
  expect(await running).toMatchObject({ kind: "revision", word: "Reject", version: "ver_back" });
  expect(revert).toHaveBeenCalledExactlyOnceWith("ver_back");
  drag.record({ kind: "revision", word: "Adjust", projectId: "prj", branch: "main", version: "ver_drag" });
  drag.settled();
  // The drag is the next step ⌘Z takes back, and the Keep before it after that.
  expect(lastStep(useUndoStore.getState().steps, "prj")).toMatchObject({ word: "Adjust", version: "ver_drag" });
  expect(hasPendingUndo("prj")).toBe(false);
});

it("ties each Reject on its way to its own press, so ⌘Z takes back the newest", async () => {
  const revert = vi.fn(async () => {});
  const first = beginPendingUndo("prj", { word: "Reject" });
  const second = beginPendingUndo("prj", { word: "Reject" });
  const running = undoLast("prj", { changes: [], tasks: [] }, revert);
  // The second lands first, then the first.
  second.recording(() => recordUndo({ kind: "revision", word: "Reject", projectId: "prj", version: "ver_second" }));
  second();
  first.recording(() => recordUndo({ kind: "revision", word: "Reject", projectId: "prj", version: "ver_first" }));
  first();
  expect(await running).toMatchObject({ version: "ver_second" });
  expect(revert).toHaveBeenCalledExactlyOnceWith("ver_second");
  expect(lastStep(useUndoStore.getState().steps, "prj")).toMatchObject({ version: "ver_first" });
});

it("lets a failed drag's reason hold ⌘Z for 10 s only, whether or not it is on screen", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    recordUndo({ kind: "keep", word: "Keep", projectId: "prj", threadId: "thr", refs: [{ changeId: "chg", spot: 0 }], edit: { changeId: "chg", spot: 0 } });
    const drag = beginEdgeUndo("prj", "main");
    drag.failed(new Error("The video changed."));
    drag.settled();
    // Its reason shows, and the next ⌘Z only puts it away.
    expect(hasPendingUndo("prj")).toBe(true);
    // Nothing shows it (the editor went full screen): minutes later the next ⌘Z goes on to the Keep before it.
    vi.setSystemTime(Date.now() + 10_001);
    expect(hasPendingUndo("prj")).toBe(false);
    expect(await undoLast("prj", { changes: [], tasks: [] }, noRevert)).toMatchObject({ kind: "keep" });
    expect(api.unkeepEdits).toHaveBeenCalledOnce();
  } finally {
    vi.useRealTimers();
  }
});

it("takes back the drag ⌘Z waits for when a Reject is pressed while the drag saves", async () => {
  const revert = vi.fn(async () => {});
  const drag = beginEdgeUndo("prj", "main");
  const running = undoLast("prj", { changes: [], tasks: [] }, revert);
  const settled = beginPendingUndo("prj", { word: "Reject" });
  drag.record({ kind: "revision", word: "Adjust", projectId: "prj", branch: "main", version: "ver_drag" });
  drag.settled();
  expect(await running).toMatchObject({ word: "Adjust", version: "ver_drag" });
  expect(revert).toHaveBeenCalledExactlyOnceWith("ver_drag");
  // The Reject is still on its way: ⌘Z waits for it next.
  expect(hasPendingUndo("prj")).toBe(true);
  recordUndo({ kind: "revision", word: "Reject", projectId: "prj", version: "ver_back" });
  settled();
  expect(hasPendingUndo("prj")).toBe(false);
});

it("shows a request ⌘Z stopped as stopped at once, and takes out what it saved while it was being stopped", async () => {
  recordUndo({ kind: "revision", word: "Reject", projectId: "prj", taskId: "task_r" });
  const revert = vi.fn(async () => {});
  const onTaskUpdated = vi.fn();
  let changes: Change[] = [];
  vi.mocked(api.cancelTask).mockImplementationOnce(async id => {
    changes = [change("late", "approved", { taskId: "task_r", appliedVersion: "ver_late" })];
    return { task: task(id, "cancelled") };
  });
  await undoLast("prj", { changes: [], tasks: [task("task_r", "running")] }, revert, undefined,
    { getProject: () => ({ changes, tasks: [] }), onTaskUpdated });
  expect(onTaskUpdated).toHaveBeenCalledWith(expect.objectContaining({ id: "task_r", state: "cancelled" }));
  expect(revert).toHaveBeenCalledExactlyOnceWith("ver_late");
});

it("recovers a save reported by Stop before it arrives over the live connection", async () => {
  recordUndo({ kind: "revision", projectId: "prj", taskId: "run" });
  const revert = vi.fn(async () => {});
  const project = { changes: [], tasks: [task("run", "running")] };
  vi.mocked(api.cancelTask).mockResolvedValueOnce({ task: task("run", "cancelled", {}, { changeIds: ["late"] }) });
  vi.spyOn(api, "changes").mockResolvedValue({ changes: [
    change("unrelated", "approved", { taskId: "other" }), change("late", "approved", { taskId: "run" }),
  ] });
  expect(await undoLast("prj", project, revert, undefined, { getProject: () => project })).toMatchObject({ taskId: "run" });
  expect(revert).toHaveBeenCalledExactlyOnceWith("ver_late");
});

it("undoes only the finished revision’s own saves when it also reported another request’s edit", async () => {
  recordUndo({ kind: "revision", projectId: "prj", taskId: "run" });
  const own = change("mine", "approved", { taskId: "run" });
  const shared = change("shared", "approved", { taskId: "other" });
  const project = { changes: [own], tasks: [task("run", "done", {}, { changeIds: ["mine", "shared"] })] };
  vi.spyOn(api, "changes").mockResolvedValue({ changes: [shared, own] });
  const revert = vi.fn(async () => {});
  expect(await undoLast("prj", project, revert)).toMatchObject({ taskId: "run" });
  expect(revert).toHaveBeenCalledExactlyOnceWith("ver_mine");
  expect(lastStep(useUndoStore.getState().steps, "prj")).toBeUndefined();
});

it("keeps a pass that was applied while Undo recovered a missing save", async () => {
  recordUndo({ kind: "revision", projectId: "prj", taskId: "run" });
  const original = change("pass", "rejected", { replacedBy: "late" });
  const tasks = [task("run", "running", { changeId: original.id })];
  const pending = change("late", "ready", { taskId: "run" });
  let project = { changes: [original], tasks };
  vi.mocked(api.cancelTask).mockResolvedValueOnce({ task: task("run", "cancelled", {}, { changeIds: ["late"] }) });
  vi.spyOn(api, "changes").mockImplementationOnce(async () => {
    project = { changes: [original, { ...pending, state: "approved" }], tasks };
    return { changes: [original, pending] };
  });
  expect(await undoLast("prj", project, noRevert, undefined, { getProject: () => project })).toBeUndefined();
  expect(api.rejectChange).not.toHaveBeenCalled();
  expect(api.reopenChange).not.toHaveBeenCalled();
  expect(useUndoStore.getState().error?.text).toContain("has been applied since");
});

it("takes back saves through the automatic attempt Stop reached, leaving later retries alone", async () => {
  recordUndo({ kind: "revision", projectId: "prj", taskId: "run" });
  const project = { changes: [], tasks: [task("run", "running")] };
  const stopped = task("last", "cancelled", {}, { resumeRootId: "run", reconnects: 2, changeIds: ["second"] });
  vi.mocked(api.cancelTask).mockResolvedValueOnce({ task: stopped });
  vi.spyOn(api, "tasks").mockResolvedValue({ tasks: [
    task("run", "failed", {}, { retryTaskId: "middle" }),
    task("middle", "failed", {}, { resumeRootId: "run", reconnects: 1, retryTaskId: "last", changeIds: ["first"] }),
    { ...stopped, retryTaskId: "manual" }, task("manual", "running"),
  ] });
  vi.spyOn(api, "changes").mockResolvedValue({ changes: [
    change("first", "approved", { taskId: "middle" }),
    change("second", "approved", { taskId: "last", createdAt: "2026-11-18T10:05:00Z" }),
    change("new", "approved", { taskId: "manual" }),
  ] });
  const revert = vi.fn(async () => {});
  const onTaskUpdated = vi.fn();
  await undoLast("prj", project, revert, undefined, { getProject: () => project, onTaskUpdated });
  expect(revert.mock.calls).toEqual([["ver_second"], ["ver_first"]]);
  expect(api.cancelTask).toHaveBeenCalledExactlyOnceWith("run", false, true);
  expect(onTaskUpdated).toHaveBeenCalledWith(stopped);
});

it("keeps Undo available until all reported saves can be recovered, even after cancellation", async () => {
  recordUndo({ kind: "revision", projectId: "prj", taskId: "run" });
  const saved = change("known", "approved", { taskId: "run" });
  const project = { changes: [saved], tasks: [task("run", "running")] };
  vi.mocked(api.cancelTask).mockResolvedValueOnce({ task: task("run", "cancelled", {}, { changeIds: ["known", "late"] }) });
  const read = vi.spyOn(api, "changes").mockResolvedValueOnce({ changes: [saved] })
    .mockRejectedValueOnce(new Error("Offline")).mockResolvedValueOnce({ changes: [
      saved, change("late", "approved", { taskId: "run", createdAt: "2026-11-18T10:05:00Z" }),
    ] });
  const revert = vi.fn(async () => {});
  const undo = () => undoLast("prj", project, revert, undefined, {
    getProject: () => project, onTaskUpdated: t => { project.tasks = [t]; },
  });
  for (let i = 0; i < 2; i++) {
    expect(await undo()).toBeUndefined();
    expect(revert).not.toHaveBeenCalled();
    expect(lastStep(useUndoStore.getState().steps, "prj")).toMatchObject({ taskId: "run" });
    expect(useUndoStore.getState().notice).toBeUndefined();
  }
  expect(await undo()).toMatchObject({ taskId: "run" });
  expect(read).toHaveBeenCalledTimes(3);
  expect(api.cancelTask).toHaveBeenCalledTimes(1);
  expect(revert.mock.calls).toEqual([["ver_late"], ["ver_known"]]);
});

it("says each kind of step in its own words, while it is taken back and once it has been", () => {
  const said = (word: string) => [undoPhrases(word).doing, undoPhrases(word).done];
  expect(said("Keep")).toEqual(["Undoing keep…", "Undid keep"]);
  expect(said("Reject")).toEqual(["Undoing reject…", "Undid reject"]);
  expect(said("Done")).toEqual(["Undoing done…", "Undid done"]);
  expect(said("Adjust")).toEqual(["Putting the edge back…", "Put the edge back"]);
  expect(said("Add")).toEqual(["Taking back Add…", "Took back Add"]);
  expect(said("revision")).toEqual(["Taking back the revision…", "Took back the revision"]);
  expect(said("Keep all")).toEqual(["Undoing keep all…", "Undid keep all"]);
});

it("leaves out a reason that is a command, a path or a code when an undo fails", async () => {
  recordUndo({ kind: "revision", word: "Reject", projectId: "prj", version: "ver_9" });
  await undoLast("prj", { changes: [], tasks: [] }, async () => { throw new Error("ENOENT: no such file or directory, open '/Users/x/lib.db'"); });
  expect(useUndoStore.getState().error?.text).toBe("Couldn’t undo reject.");
});

it("keeps an undo step on the stack when a transient disconnect interrupts it so the next ⌘Z succeeds", async () => {
  recordUndo({ kind: "revision", word: "Reject", projectId: "prj", version: "ver_keep" });
  const revert = vi.fn()
    .mockRejectedValueOnce(new TypeError("Failed to fetch"))
    .mockRejectedValueOnce(new ScarletApiError(503, "unavailable", "Engine restarting"))
    .mockResolvedValueOnce(undefined);
  expect(await undoLast("prj", { changes: [], tasks: [] }, revert)).toBeUndefined();
  expect(lastStep(useUndoStore.getState().steps, "prj")).toMatchObject({ version: "ver_keep" });
  expect(await undoLast("prj", { changes: [], tasks: [] }, revert)).toBeUndefined();
  expect(lastStep(useUndoStore.getState().steps, "prj")).toMatchObject({ version: "ver_keep" });
  expect(await undoLast("prj", { changes: [], tasks: [] }, revert)).toMatchObject({ version: "ver_keep" });
  expect(lastStep(useUndoStore.getState().steps, "prj")).toBeUndefined();
});
