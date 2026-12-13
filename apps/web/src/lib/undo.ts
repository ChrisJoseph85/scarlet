import { create } from "zustand";
import { useProjectStore } from "../stores/project";
import { mergeSinceLoad } from "../stores/projectHelpers";
import { ScarletApiError, type EditRef, type Task } from "@scarlet/shared";
import type { Change, TimeRange } from "@scarlet/timeline";
import { appLog, errorName } from "./appLog";
import { api, errorMessage } from "./client";
import { editKey, unkeepEdits, type KeptRef } from "./keptEdits";
import { failureReason } from "./threads";
import { recordRevisionReceipt } from "./revisionNotices";
import { isActiveTask } from "./taskRun";

/**
 * What ⌘Z takes back, newest last: the editor's Keeps, calls, and the revisions they sent, in this
 * window's session. Each ⌘Z takes back one, so several in a row walk back through them.
 */
export type UndoStep = {
  id: number;
  projectId: string;
  branch?: string;
  branchId?: string;
  /** The cut or edit it was about, as its tag reads ("Cut at 2:05", "Cut 2"). */
  name?: string;
} & ({
  kind: "keep";
  /** Restore the card opened from a red mark, including the part of a grouped edit that was clicked. */
  reviewBar?: { part?: TimeRange };
  /** "Keep", or "Done" for a spot marked for the editor. */
  word: "Keep" | "Done";
  threadId: string;
  refs: KeptRef[];
  /** Interrupted revisions whose rows this Keep moved to Done. */
  stoppedRevisions?: string[];
  /** Additional threads' edits kept together when a row combines edits across requests. */
  extraParts?: { threadId: string; refs: KeptRef[] }[];
  /** The edit the card was on, opened again once its Keep is taken back. */
  edit: EditRef & { single?: boolean };
} | {
  kind: "revision";
  /** "Reject" for a Reject edit, "Add" for a to-do's Add, "Adjust" for a direct cut-edge drag on the timeline. */
  word?: "Reject" | "Add" | "Adjust";
  /** The request the revision went out as. */
  taskId?: string;
  /** Stop can reach an automatic retry before the window knows about it. Keep that boundary if a read fails. */
  stopped?: Pick<Task, "id" | "changeIds">;
  /** The version a rejection or direct cut adjustment made with no request: ⌘Z takes that version out. */
  version?: string;
  /** The edit the card went on from (Reject edit moves on as Keep does), opened again once it is taken back. */
  threadId?: string;
  edit?: EditRef & { single?: boolean };
} | {
  /** Keep or Reject on a call of a pass that waits on the editor. */
  kind: "call";
  word: "Keep" | "Reject";
  /** The pass the call was made on, and which of its cuts. */
  changeId: string;
  index: number;
  /** What the call was decided as before, when this changed a decision already made: taken back, it is that again. */
  was?: "keep" | "cut";
} | {
  /** Direct edge drag on a call of a pass that waits on the editor. */
  kind: "callAdjust";
  word: "Adjust";
  /** The replacement pass made by the drag, the prior pass it replaced, and the cut's index. */
  changeId: string;
  replacedId: string;
  index: number;
});

/** A call's step, as the page that holds the pass takes it back. */
export type CallStep = Extract<UndoStep, { kind: "call" }>;

/** A step as it is recorded, before it has its place in the list. */
type NewStep = UndoStep extends infer S ? S extends UndoStep ? Omit<S, "id"> : never : never;

/**
 * What the player says while ⌘Z takes a step back ("Undoing reject…") and for a moment once it has ("Undid reject"),
 * with the cut or edit it was about. `restored` is the edit or call it put back (`editKey`, or `call:<index>`), whose
 * card lights for that moment.
 */
export interface UndoNotice {
  id: number;
  projectId: string;
  branch?: string;
  /** The step taken back. None while a Reject still on its way is waited for. */
  stepId?: number;
  phase: "undoing" | "done";
  /** What is taken back, as a word: "reject", "keep", "keep all"… */
  word: string;
  name?: string;
  restored?: string;
}

interface UndoState {
  steps: UndoStep[];
  /** The step being taken back now. */
  undoing?: number;
  /** Why the last Undo or edge drag failed, and when (`at`): it goes `UNDO_ERROR_MS` later (`liveUndoError`). */
  error?: { projectId: string; branch?: string; text: string; failedDrag?: true; at: number };
  notice?: UndoNotice;
}

/** A request or drag whose undo step is still being saved. */
interface PendingStep { word: "Reject" | "Add" | "Adjust"; name?: string; done: Promise<void>; recorded?: number; claimed?: boolean }

/** Enough to walk back a long review, and no more than a session's worth. */
const LIMIT = 100;
/** How long why a ⌘Z or a drag failed stays: once it has gone, the next ⌘Z goes on as if it had never been. */
export const UNDO_ERROR_MS = 10_000;
/** How long a notice whose card never opens waits before it says the step was taken back anyway. */
const NOTICE_HOLD_MS = 1500;
let ids = 0;
let notices = 0;
/**
 * The saves still on their way in each mix, oldest first: a Reject, an Add, an edge drag. Each keeps its own place, so
 * a drag started while ⌘Z waits for a Reject never takes the Reject's place and ⌘Z still takes that one back.
 */
const pending = new Map<string, PendingStep[]>();
/** The newest save still on its way in a mix: what ⌘Z takes back first. */
const newestPending = (key: string) => pending.get(key)?.at(-1);
/** The Reject or Add whose step is being recorded now (`beginPendingUndo`'s `recording`). */
let recordingFor: PendingStep | undefined;

export const useUndoStore = create<UndoState>(() => ({ steps: [] }));

function currentBranch(projectId: string) {
  const current = useProjectStore.getState().current;
  return current?.id === projectId ? current.project.branch ?? "main" : "main";
}
function visibleBranchId(projectId: string, branch: string) {
  const current = useProjectStore.getState().current;
  if (current?.id !== projectId) return;
  return (current.project.branch ?? "main") === branch ? current.project.branchId : current.branches?.find(b => b.name === branch)?.branchId;
}
const sameMix = (scope: { projectId: string; branch?: string }, projectId: string, branch: string) =>
  scope.projectId === projectId && (scope.branch ?? "main") === branch;
const pendingKey = (projectId: string, branch: string, branchId = visibleBranchId(projectId, branch)) =>
  JSON.stringify(branchId ? [projectId, "id", branchId] : [projectId, "name", branch]);

/** Keep session undo history with its mix when it is renamed, or forget it when it is deleted. */
export function moveUndoHistory(projectId: string, branch: string, nextBranch?: string, branchId?: string, opts?: { onlyUnscoped?: boolean }) {
  const matches = (step: { projectId: string; branch?: string; branchId?: string }) =>
    sameMix(step, projectId, branch) && (opts?.onlyUnscoped ? !step.branchId : !(branchId && step.branchId && branchId !== step.branchId));
  useUndoStore.setState(s => ({
    steps: s.steps.flatMap(step => !matches(step) ? [step] : nextBranch ? [{ ...step, branch: nextBranch }] : []),
    notice: s.notice && sameMix(s.notice, projectId, branch) && !opts?.onlyUnscoped ? undefined : s.notice,
    error: s.error && sameMix(s.error, projectId, branch) && !opts?.onlyUnscoped ? undefined : s.error,
  }));
}

/** The editor did something ⌘Z can take back. */
export function recordUndo(step: NewStep) {
  saveStep(step);
}

function saveStep(step: NewStep, drag?: PendingStep) {
  const branch = step.branch ?? currentBranch(step.projectId);
  const branchId = step.branchId ?? visibleBranchId(step.projectId, branch);
  const next = { ...step, branch, ...(branchId && { branchId }), id: ++ids } as UndoStep;
  // A drag is tied to its own save, and a Reject or Add to the one recording it, or else to the oldest of its kind still
  // on its way: they land in the order they were pressed.
  const waiting = drag || step.kind !== "revision" ? undefined : recordingFor?.word === step.word ? recordingFor
    : pending.get(pendingKey(step.projectId, branch, branchId))?.find(entry => entry.word !== "Adjust" && entry.word === step.word && entry.recorded === undefined);
  if (drag) drag.recorded = next.id;
  else if (waiting) waiting.recorded = next.id;
  useUndoStore.setState(s => ({
    steps: [...s.steps.filter(other => !sameMix(other, step.projectId, branch)), ...s.steps.filter(other => sameMix(other, step.projectId, branch)).slice(-(LIMIT - 1)), next],
    error: s.error && sameMix(s.error, step.projectId, branch) ? undefined : s.error,
    notice: s.notice?.phase === "done" && sameMix(s.notice, step.projectId, branch) ? undefined : s.notice,
  }));
}

function reserveUndo(key: string, info: Pick<PendingStep, "word" | "name">) {
  let finish!: () => void;
  const entry: PendingStep = { ...info, done: new Promise<void>(resolve => { finish = resolve; }) };
  pending.set(key, [...pending.get(key) ?? [], entry]);
  const settled = () => {
    const rest = pending.get(key)?.filter(other => other !== entry) ?? [];
    if (rest.length) pending.set(key, rest);
    else pending.delete(key);
    finish();
  };
  return { entry, settled };
}

/**
 * A Reject or Add was pressed and its step is recorded once its request is in. ⌘Z pressed meanwhile waits for it and
 * takes back that one, not the step before it. Call what this returns once the request is in or has failed. Its
 * `recording` runs what records the step, so the step is this press's whatever else is on its way.
 */
export function beginPendingUndo(projectId: string, info: { word: "Reject" | "Add"; name?: string }): (() => void) & { recording<T>(record: () => T): T } {
  const { entry, settled } = reserveUndo(pendingKey(projectId, currentBranch(projectId)), info);
  return Object.assign(settled, {
    recording<T>(record: () => T): T {
      const outer = recordingFor;
      recordingFor = entry;
      try { return record(); } finally { recordingFor = outer; }
    },
  });
}

/** A drag can turn into an adjustment, a rejection, or a replacement pass. Tie Undo to that exact save. */
export function beginEdgeUndo(projectId: string, branch: string, branchId?: string, name?: string) {
  const key = pendingKey(projectId, branch, branchId);
  const { entry, settled } = reserveUndo(key, { word: "Adjust", name });
  const previous = lastStep(useUndoStore.getState().steps, projectId, branch);
  return {
    settled,
    get claimed() { return !!entry.claimed; },
    record(step: NewStep) { saveStep(step, entry); },
    failed(error: unknown) {
      // Undo during the save already consumed this drag. A later action also takes priority.
      if (entry.claimed || newestPending(key) !== entry || lastStep(useUndoStore.getState().steps, projectId, branch) !== previous) return;
      useUndoStore.setState({ error: { projectId, ...(branch !== "main" && { branch }), text: errorMessage(error), failedDrag: true, at: Date.now() } });
    },
  };
}

/**
 * Why a ⌘Z or a drag failed, while it still stands. It goes by its time, not by what shows it: the timeline's bottom row
 * isn't on screen in full screen, and a reason kept there would hold the next ⌘Z minutes later with nothing to see.
 */
export function liveUndoError(error: UndoState["error"], now = Date.now()) {
  return error && now - error.at < UNDO_ERROR_MS ? error : undefined;
}

/** While the failed drag's alert is up, one Undo dismisses it without reaching an older edit. */
function failedDrag(state: UndoState, projectId: string, branch: string) {
  const error = liveUndoError(state.error);
  return error?.failedDrag && sameMix(error, projectId, branch);
}

export function hasPendingUndo(projectId: string) {
  const branch = currentBranch(projectId);
  return pending.has(pendingKey(projectId, branch)) || !!failedDrag(useUndoStore.getState(), projectId, branch);
}

/** The step was taken back and what it put back is on screen: the notice says so, and goes a moment later. */
export function finishUndoNotice(stepId: number, restored?: string) {
  useUndoStore.setState(s => s.notice?.stepId !== stepId || s.notice.phase === "done" ? s
    : { notice: { ...s.notice, id: ++notices, phase: "done", ...(restored && { restored }) } });
}

export function dismissUndoNotice(id: number) {
  useUndoStore.setState(s => s.notice?.id === id ? { notice: undefined } : s);
}

const noticeWord = (word: string) => word.toLowerCase();

/** What ⌘Z says of a step: while it takes it back, once it has, and when it couldn't. */
export interface UndoPhrases { doing: string; done: string; failed: string }
const PHRASES: Record<string, UndoPhrases> = {
  keep: { doing: "Undoing keep…", done: "Undid keep", failed: "Couldn’t undo keep" },
  reject: { doing: "Undoing reject…", done: "Undid reject", failed: "Couldn’t undo reject" },
  done: { doing: "Undoing done…", done: "Undid done", failed: "Couldn’t undo done" },
  adjust: { doing: "Putting the edge back…", done: "Put the edge back", failed: "Couldn’t put the edge back" },
  add: { doing: "Taking back Add…", done: "Took back Add", failed: "Couldn’t take back Add" },
  revision: { doing: "Taking back the revision…", done: "Took back the revision", failed: "Couldn’t take back the revision" },
};
/** The words for a step's kind ("reject", "adjust"…), whatever its case. One not listed reads "Undoing keep all…". */
export function undoPhrases(word: string): UndoPhrases {
  const plain = noticeWord(word);
  return PHRASES[plain] ?? { doing: `Undoing ${plain}…`, done: `Undid ${plain}`, failed: `Couldn’t undo ${plain}` };
}
/** The edit or call a step puts back on its card. */
const restoredBy = (step: UndoStep) => step.kind === "keep" ? editKey(step.edit)
  : step.kind === "revision" && step.edit ? editKey(step.edit)
  : step.kind === "call" ? `call:${step.index}` : undefined;
const stepName = (step: UndoStep) => step.name;

export interface UndoOptions {
  branch?: string;
  /** The project as it is now, read again after waiting for a Reject on its way or stopping a request. */
  getProject?(): { changes: readonly Change[]; tasks: readonly Task[]; handOffs?: readonly Task[] } | undefined;
  /** A request stopped by ⌘Z, shown stopped at once rather than once the engine's event arrives. */
  onTaskUpdated?(task: Task): void;
  /** The page opens what this step puts back and calls `finishUndoNotice` once its card is up: until then it says Undoing…. */
  holdNotice?(step: UndoStep): boolean;
}

/**
 * No pass waits on the editor any more: a pass that went in holds every cut of it, so none of the calls made on it can
 * be taken back. ⌘Z says so once, and goes on to what came before them.
 */
export function forgetCalls(projectId: string, branch = currentBranch(projectId)) {
  useUndoStore.setState(s => ({ steps: s.steps.filter(step => !sameMix(step, projectId, branch) || (step.kind !== "call" && step.kind !== "callAdjust")) }));
}

/** The step the next ⌘Z takes back in this project. */
export function lastStep(steps: readonly UndoStep[], projectId: string, branch = currentBranch(projectId)) {
  const branchId = visibleBranchId(projectId, branch);
  return steps.findLast(step => branchId && step.branchId
    ? step.projectId === projectId && step.branchId === branchId : sameMix(step, projectId, branch));
}

const stepWord = (step: UndoStep) => step.word ?? "revision";

/**
 * Take back the newest step in this project. A Keep is taken back here and on the engine, and the edit waits on the
 * editor again. A revision still waiting or under way is
 * stopped; one that landed is taken out again: an applied version is reverted, and a new version of a pass that waits
 * is put away for the one it replaced. A call's Keep or Reject edit is taken back by the page that holds its pass
 * (`uncall`), which throws the reason when it can't be. Says what it took back, or nothing when there was nothing to
 * take back.
 */
export async function undoLast(projectId: string, project: { changes: readonly Change[]; tasks: readonly Task[] },
  revert: (version: string) => Promise<void>, uncall?: (step: CallStep) => void | Promise<void>, options: UndoOptions = {}): Promise<UndoStep | undefined> {
  const state = useUndoStore.getState();
  if (state.undoing !== undefined) { appLog("action", "undo-skipped", { project: projectId, reason: "busy" }); return; }
  let found: UndoStep | undefined;
  const branch = options.branch ?? currentBranch(projectId);
  const waiting = newestPending(pendingKey(projectId, branch));
  if (waiting) {
    // Wait for this exact action. A failed save must never fall through to the previous step.
    waiting.claimed = true;
    const id = ++notices;
    useUndoStore.setState({ undoing: -1, error: undefined, notice: { id, projectId, branch, phase: "undoing", word: noticeWord(waiting.word), name: waiting.name } });
    await waiting.done;
    found = waiting.recorded === undefined ? undefined : useUndoStore.getState().steps.find(s => s.id === waiting.recorded);
    const now = options.getProject?.();
    if (!found || (options.getProject && !now)) {
      appLog("action", "undo-skipped", { project: projectId, reason: found ? "mix-changed" : "pending-failed" });
      useUndoStore.setState(s => ({ undoing: s.undoing === -1 ? undefined : s.undoing, notice: s.notice?.id === id ? undefined : s.notice }));
      return;
    }
    project = now ?? project;
  } else if (failedDrag(state, projectId, branch)) {
    useUndoStore.setState({ error: undefined });
    appLog("action", "undo-skipped", { project: projectId, reason: "drag-failed" });
    return;
  } else {
    found = lastStep(state.steps, projectId, branch);
    if (!found) { appLog("action", "undo-skipped", { project: projectId, reason: "empty" }); return; }
  }
  const step = found;
  const noticeId = ++notices;
  useUndoStore.setState({ undoing: step.id, error: undefined,
    notice: { id: noticeId, projectId, branch, stepId: step.id, phase: "undoing", word: noticeWord(stepWord(step)), name: stepName(step), restored: restoredBy(step) } });
  try {
    if (step.kind === "keep") {
      for (const id of step.stoppedRevisions ?? []) recordRevisionReceipt(projectId, id, { keptAfterStop: false });
      if (step.refs.length) unkeepEdits(projectId, step.threadId, step.refs);
      for (const part of step.extraParts ?? []) if (part.refs.length) unkeepEdits(projectId, part.threadId, part.refs);
    }
    else if (step.kind === "call") {
      if (!uncall) throw new Error("its pass isn’t open here.");
      await uncall(step);
    }
    else if (step.kind === "callAdjust") {
      const made = project.changes.find(c => c.id === step.changeId);
      if (made?.state === "approved") throw new Error("its pass has been applied since.");
      if (made && (made.state === "ready" || made.state === "revising" || made.state === "failed")) {
        await api.rejectChange(made.id, "Taken back with Undo.");
      }
      const prior = project.changes.find(c => c.id === step.replacedId);
      if (prior?.state === "rejected") await api.reopenChange(prior.id);
    }
    else if (step.version) await revert(step.version);
    else if (step.taskId && await undoRevision(step, project, revert, options) === "mix-changed") {
      // Cancellation was sent, but we can only undo its saves back on the original mix.
      appLog("action", "undo-skipped", { project: projectId, reason: "mix-changed" });
      useUndoStore.setState(s => s.notice?.id === noticeId ? { notice: undefined } : s);
      return;
    }
    appLog("action", "undo", { project: projectId, kind: step.kind, ...(step.kind === "keep" && { change: step.edit.changeId }) });
    useUndoStore.setState(s => ({ steps: s.steps.filter(other => other.id !== step.id) }));
    // A step that opens its edit again says it is done once that edit's card is up (or after a moment regardless).
    if (options.holdNotice?.(step)) setTimeout(() => finishUndoNotice(step.id), NOTICE_HOLD_MS);
    else finishUndoNotice(step.id);
    return step;
  } catch (error) {
    appLog("action", "undo-failed", { project: projectId, kind: step.kind, name: errorName(error) }, { level: "warn" });
    // Keep the step on the stack if the engine dropped out mid-undo so pressing ⌘Z once Scarlet is back still works.
    // Permanent refusals drop the step so the next ⌘Z moves on to the step before it.
    const transient = error instanceof UndoReadError || error instanceof TypeError
      || (error instanceof ScarletApiError && (error.status === 502 || error.status === 503 || error.status === 504));
    useUndoStore.setState(s => ({
      steps: transient ? s.steps : s.steps.filter(other => other.id !== step.id),
      notice: s.notice?.id === noticeId ? undefined : s.notice,
      error: { projectId, ...(branch !== "main" && { branch }), text: failedText(stepWord(step), error), at: Date.now() },
    }));
  } finally {
    useUndoStore.setState(s => s.undoing === step.id ? { undoing: undefined } : s);
  }
}

class UndoReadError extends Error {
  constructor() { super("Scarlet couldn’t confirm all the saved edits. Try Undo again."); }
}

function revisionAttempts(taskId: string, tasks: readonly Task[], through?: string) {
  const attempts = new Map<string, Task>();
  let task = tasks.find(t => t.id === taskId);
  while (task && !attempts.has(task.id)) {
    attempts.set(task.id, task);
    const next = task.retryTaskId;
    if (task.id === through || !next) break;
    task = tasks.find(t => t.id === next);
  }
  return attempts;
}

async function undoRevision(step: Extract<UndoStep, { kind: "revision" }>, project: { changes: readonly Change[]; tasks: readonly Task[] }, revert: (version: string) => Promise<void>,
  options: UndoOptions): Promise<"mix-changed" | void> {
  const { projectId, taskId } = step;
  if (!taskId) return;
  let stopped = step.stopped;
  let attempts = revisionAttempts(taskId, project.tasks, stopped?.id);
  const first = attempts.get(taskId);
  if (!first && stopped) throw new UndoReadError();
  if (!first) throw new Error("that revision isn’t in this project any more.");
  const latest = [...attempts.values()].at(-1)!;
  if (!stopped && latest.retryTaskId) throw new UndoReadError();
  // Reverting an applied replacement would remove the entire pass. Check both before stopping the
  // request and after it stops, since a pass can land while the stop is in flight.
  const undoableChanges = (changes: readonly Change[]) => {
    const made = changes.filter(c => c.taskId && attempts.has(c.taskId))
      .sort((a, b) => (b.createdAt ?? "").localeCompare(a.createdAt ?? ""));
    const named = first.context.changeId ? changes.find(c => c.id === first.context.changeId) : undefined;
    if (named && named.state !== "approved" && made.some(c => c.state === "approved")) throw new Error("the version it made has been applied since.");
    return made;
  };
  let made = undoableChanges(project.changes);
  // Taken back, the request's words are withdrawn: the check reading them for a rule stops too, which Stop doesn't do.
  let cancelled = false;
  const listening = options.getProject?.()?.handOffs?.find(h => h.kind === "listen_check" && h.context.checksTaskId === latest.id
    && h.context.listenCheck?.version && isActiveTask(h.state));
  if (!stopped && isActiveTask(latest.state)) {
    const result = await api.cancelTask(latest.id, false, true);
    cancelled = result.task.state === "cancelled";
    stopped = { id: result.task.id, changeIds: result.task.changeIds };
    // A second Undo after an interrupted read must not stop a later retry the editor started.
    useUndoStore.setState(s => ({ steps: s.steps.map(item => item.id === step.id ? { ...item, stopped } : item) }));
    options.onTaskUpdated?.(stopped.id === latest.id ? { ...latest, ...result.task } : result.task);
    const now = options.getProject?.();
    if (options.getProject && !now) return "mix-changed";
    if (now) {
      project = now;
      made = undoableChanges(project.changes);
    }
  }
  // Stop can outrun the events carrying its saves, or even reach a later automatic attempt.
  // Confirm every save before reverting any, and stop at the exact attempt returned by the engine.
  const missingSave = () => {
    // A run can also report an edit another request owns. Confirm its presence, but only undo our own.
    const known = new Set(project.changes.map(c => c.id));
    return [...attempts.values(), stopped].some(t => t?.changeIds?.some(id => !known.has(id)));
  };
  // The engine publishes a new pass before retiring its predecessor. Stop can arrive between
  // those events even when every id is present. Skip drafts made by this same revision.
  const replacedPass = () => project.changes.find(c => c.state === "rejected" && !!c.replacedBy
    && (!c.taskId || !attempts.has(c.taskId)) && made.some(m => m.id === c.replacedBy && m.state !== "approved"));
  const missingLink = stopped && first.context.changeId && made.some(c => c.state === "ready") && !replacedPass();
  const missingAttempt = stopped && stopped.id !== latest.id;
  if (missingAttempt || missingSave() || missingLink) {
    const [history, runs] = await Promise.all([api.changes(projectId), missingAttempt ? api.tasks(projectId) : undefined])
      .catch(() => { throw new UndoReadError(); });
    const live = options.getProject?.();
    if (options.getProject && !live) return "mix-changed";
    if (runs && stopped) {
      attempts = revisionAttempts(taskId, runs.tasks, stopped.id);
      if (!attempts.has(stopped.id)) throw new UndoReadError();
      for (const attempt of attempts.values()) if (attempt.id !== stopped.id) options.onTaskUpdated?.(attempt);
    }
    // A pass can be applied or replaced over the socket while the read is in flight.
    const changes = live && live.changes !== project.changes
      ? mergeSinceLoad(history.changes, [...project.changes], [...live.changes]) : history.changes;
    project = { ...project, changes };
    made = undoableChanges(project.changes);
    if (missingSave()) throw new UndoReadError();
  }
  // Newest first, so each revert lands on the version it was made on.
  for (const change of made) {
    if (change.state === "approved") {
      try {
        await revert(change.appliedVersion ?? change.toVersion);
      } catch (error) {
        // Only a confirmed conflict leaves this save intact. A lost response is ambiguous.
        if (cancelled && error instanceof ScarletApiError && error.code === "revert_conflict" && error.message.endsWith("The edit is unchanged.")) {
          const check = listening?.context.listenCheck;
          const after = options.getProject?.()?.handOffs?.find(h => h.id === listening?.id);
          const audio = check && (!after || after.state === "cancelled" || isActiveTask(after.state))
            ? { from: check.from, to: check.to } : undefined;
          recordRevisionReceipt(projectId, latest.id, {
            read: false, conflict: { changeId: change.id, timing: error.message.includes("depends on the timing"), audio },
          });
        }
        throw error;
      }
    }
    else if (change.state === "ready" || change.state === "revising" || change.state === "failed") await api.rejectChange(change.id, "Taken back with Undo.");
  }
  // The version of a pass or suggestion that a landed revision replaced waits for the editor again. It may be a later
  // version than the one the revision was sent about, when another revision landed ahead of it.
  const replaced = replacedPass();
  if (replaced) await api.reopenChange(replaced.id);
}

/** "Couldn’t undo reject: its pass has been applied since." With no reason that reads as a sentence, the first part alone. */
function failedText(word: string, error: unknown) {
  const said = undoPhrases(word).failed;
  // A command, a path or a code says nothing to the editor, so it isn't shown.
  const why = failureReason(errorMessage(error));
  if (!why) return `${said}.`;
  // The reason follows a colon, so it starts small. A name keeps its capital.
  return `${said}: ${why.startsWith("Scarlet") ? why : why.charAt(0).toLowerCase() + why.slice(1)}`;
}
