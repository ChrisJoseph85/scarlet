import os from "node:os";
import { beginRevision, harnessResumes, isLayerCheck, planText, questionChoicesOf, taskNeedsTranscripts, taskPlan, taskRecoveryAction, type CompleteTaskRequest, type FailureReason, type RunChoice, type Task } from "@scarlet/shared";
import { processIsAlive, type Ctx } from "../context.js";
import { now } from "../db.js";
import { fromLinkedComputer } from "../devices/origin.js";
import { badRequest, conflict, notFound } from "../errors.js";
import { logId } from "../logText.js";
import { recordTaskFinished } from "../telemetry/events.js";
import { taskFailureReason } from "../telemetry/failureReason.js";
import { getTranscriptionProvider, presetLabel } from "../transcribe/index.js";
import { errorMessage } from "../util.js";
import { latestTranscription, startTranscription, transcribeForDialogue } from "./transcription.js";
import { transcriptionInterruption } from "./transcriptionWork.js";
import { checkSpokenInstructions } from "./instructionCheck.js";
import type { ReviewProjection } from "./reviewProjection.js";
import { checkWatchReviews } from "./watchReviewCheck.js";
import { saveLayers } from "./layerCheck.js";
import { recoverOrphanedLearnings, skillEditEnded, startLearningCheck } from "./learnings.js";
import { runAttempts, runRoot } from "./runAttempts.js";
import { recoveryInstruction, savedChanges } from "./taskRecap.js";
import { claimInputs } from "./taskQueue.js";
import { latestAttempt } from "./changes/common.js";
import { assertSelectedModelsAvailable, hostsWithOnline } from "./modelValidation.js";
import { appendTaskEvent, cancelTask, completeTask, createTask, dropOrphanedChecks, dropWaitingLooks, FINISHED_TASK, hasTranscript, PROJECT_EDIT_KINDS, recordWorkThrough, returnRulesLeftWithQuestions, saveTask, settleHandOffs } from "./tasks.js";

/** A run that keeps losing its worker stops carrying on by itself after this many attempts, and waits for the editor. */
const LOST_WORKER_ATTEMPTS = 3;
/**
 * A run waiting for its transcripts that can't be resumed stops waiting after this many tries, so the editor can ask
 * again or carry on, instead of being tried and logged every half minute for as long as Scarlet is open.
 */
const READY_RESUME_ATTEMPTS = 3;
const readyResumeFailures = new WeakMap<Ctx, Map<string, number>>();
const wakeupTimers = new WeakMap<Ctx, Map<string, { at: number; timer: ReturnType<typeof setTimeout> }>>();

/** Wake waiting claim polls right when a queued task's `retryAfter` or `rewordingUntil` window expires. */
export function scheduleTaskWakeup(ctx: Ctx, taskId: string, projectId: string, untilIso: string): void {
  if (ctx.shutdown.aborted) return;
  const at = Date.parse(untilIso);
  if (!Number.isFinite(at)) return;
  const delay = at - Date.now();
  if (delay <= 0) return;
  let map = wakeupTimers.get(ctx);
  if (!map) {
    map = new Map();
    wakeupTimers.set(ctx, map);
    ctx.shutdown.addEventListener("abort", () => {
      for (const entry of map!.values()) clearTimeout(entry.timer);
      map!.clear();
    }, { once: true });
  }
  const existing = map.get(taskId);
  if (existing && existing.at === at) return;
  if (existing) clearTimeout(existing.timer);
  const timer = setTimeout(() => {
    map!.delete(taskId);
    if (!ctx.shutdown.aborted) ctx.bus.taskQueued({ taskId, projectId });
  }, Math.min(delay + 25, 2_147_483_647));
  timer.unref();
  map.set(taskId, { at, timer });
}

function schedulePendingTaskWakeups(ctx: Ctx): void {
  const current = now();
  const delayed = ctx.db.prepare(`SELECT id, project_id,
      json_extract(json, '$.retryAfter') AS retryAfter,
      json_extract(json, '$.rewordingUntil') AS rewordingUntil
    FROM tasks
    WHERE state = 'queued'
      AND (json_extract(json, '$.retryAfter') > ? OR json_extract(json, '$.rewordingUntil') > ?)`)
    .all(current, current) as Array<{ id: string; project_id: string; retryAfter: string | null; rewordingUntil: string | null }>;
  for (const row of delayed) {
    const target = [row.retryAfter, row.rewordingUntil].filter((v): v is string => !!v && v > current).sort().at(-1);
    if (target) scheduleTaskWakeup(ctx, row.id, row.project_id, target);
  }
}

/** Whether a hand-off's parent request is still active so an interrupted or dropped hand-off can resume automatically. */
function handOffParentActive(ctx: Ctx, task: Task): boolean {
  if (task.kind !== "hand_off" || !task.context.checksTaskId) return false;
  const parent = ctx.repos.tasks.get(task.context.checksTaskId);
  return !!parent && (parent.state === "claimed" || parent.state === "running");
}

const AUTO_RETRY_DROP_KINDS: ReadonlySet<Task["kind"]> = new Set([
  "edit",
  "note",
  "revise",
  "skill_edit",
  "skill_from_change",
  "style_guide_edit",
  "learn_from_video",
]);

/** How long a run whose connection to its model dropped waits before each try of its own. After the last, the editor has Retry. */
const CONNECTION_RETRY_MS = [10_000, 60_000, 180_000];
/**
 * The failures a run is tried again for: its model couldn't be reached, or answered that it was too busy. A request
 * the provider refused as sent (`request_rejected`) would be refused again, and a limit or a sign-in waits on the editor.
 */
const DROPPED_REASONS: ReadonlySet<FailureReason> = new Set(["network", "provider_error"]);
/** agy's (Gemini's) own words when its model couldn't be reached. */
const AGY_DROP = /(?:There was a network issue connecting to the server|Our servers are experiencing high traffic|The model API is currently overloaded|Agent execution terminated due to error)[^\n]*/;
/**
 * agy says them as a last line of the model's own words and ends the turn as if the work were done (2026-12-03: three
 * edits read as finished with nothing saved). A host that reads them there reports the run failed with them instead.
 */
const AGY_DROPPED = new RegExp(String.raw`(?:^|\n)\s*⚠\uFE0F?\s*(${AGY_DROP.source})\s*$`);
const AGY_FAILED = new RegExp(String.raw`^\s*(?:⚠\uFE0F?\s*)?${AGY_DROP.source}\s*$`);

/** What agy said when a Gemini run ended because its model couldn't be reached, however the host reported the run. */
function agyDropped(task: Task, body: CompleteTaskRequest): string | undefined {
  if (task.agent !== "gemini") return;
  if (body.state === "done") return AGY_DROPPED.exec(body.summary ?? "")?.[1];
  if (body.state === "failed" && AGY_FAILED.test(body.error ?? "")) return body.error!.trim();
}

function completedTranscriptAfter(ctx: Ctx, projectId: string, mediaId: string, since: string) {
  return ctx.repos.transcripts.select(
    "media_id = ? AND project_id = ? AND created_at > ? AND json_extract(json, '$.speakerAnalysis') IS NULL AND json_extract(json, '$.aligning') IS NULL",
    [mediaId, projectId, since],
    "created_at DESC LIMIT 1",
  )[0];
}

function runChoiceOverride(choice: RunChoice) {
  return choice.agent ? { agent: choice.agent, model: choice.model, effort: choice.effort, fast: choice.fast, serviceTier: choice.serviceTier } : {};
}

/**
 * Called with the write lock held, after the worker has stopped or surrendered the job. Scarlet stopped, not the
 * run, so the run carries on by itself and neither a quit nor a lost worker costs the editor a pass.
 * `quit`: Scarlet closed or was found closed. Otherwise the worker went missing while Scarlet stayed open, which
 * can repeat, so those are counted.
 */
function reconcileTask(ctx: Ctx, task: Task, unstarted: boolean, quit: boolean, lastSeen?: string | null): Task {
  let saved = settleTask(ctx, task, unstarted, quit, lastSeen);
  if (FINISHED_TASK.has(saved.state)) dropWaitingLooks(ctx, saved);
  const attempts = runAttempts(task.projectId, runRoot(task));
  // Only the attempts that lost their worker count (`settleTask` marks them). A pass that came through three quits, or
  // that the editor resumed by hand, still carries on by itself the first time its worker goes missing.
  const lost = quit ? 0 : ctx.repos.tasks.count(`${attempts.where} AND json_extract(json, '$.lostWorker') = 1`, attempts.params);
  const again = quit || lost < LOST_WORKER_ATTEMPTS;
  let carriesOn = false;
  // A learning check cut short isn't run again: its request has moved on, and the next message is read anyway.
  const resumableHandOff = saved.kind === "hand_off" && handOffParentActive(ctx, saved);
  if (again && saved.state === "failed" && saved.interrupted && (resumableHandOff || (saved.kind !== "transcribe" && saved.kind !== "learning_check" && saved.kind !== "area_check" && saved.kind !== "listen_check" && saved.kind !== "image_generate" && saved.kind !== "instruction_check" && saved.kind !== "watch_review_check" && saved.kind !== "layer_check" && saved.kind !== "batch_summary" && saved.kind !== "hand_off"))) {
    try {
      // All of the next attempt or none of it: one left half made would run beside a run that still offers Resume.
      ctx.db.savepoint(() => resumeTask(ctx, saved, {}));
      carriesOn = true;
    } catch (err) {
      ctx.log(`[task] ${task.id} couldn’t resume by itself: ${errorMessage(err)}`);
    }
  }
  // A learning check reads one message and edits nothing, so one cut short by a quit starts again as it first did,
  // unless it had already offered its rule. Otherwise a rule said just before quitting would never reach Learnings.
  // One that lost its worker isn't: the next message is read anyway.
  if (quit && saved.kind === "learning_check" && saved.state === "failed" && saved.interrupted && !saved.retryTaskId) {
    const asked = saved.context.checksTaskId ? ctx.repos.tasks.get(saved.context.checksTaskId) : null;
    if (asked && asked.projectId === saved.projectId
      && !ctx.repos.learnings.count("project_id = ? AND json_extract(json, '$.taskId') = ?", [asked.projectId, asked.id])) {
      // A check that read the editor's decisions reads them again, with its own words and model: the request's words
      // may be just a skill's name, which a check of the words doesn't read.
      const again = saved.context.readsDecisions ? restartDecisionCheck(ctx, saved, asked) : startLearningCheck(ctx, asked);
      if (again) saved = saveTask(ctx, { ...saved, retryTaskId: again.id });
    }
  }
  // After a quit the request is read again. A check that lost its worker with Scarlet open could go on losing it.
  if (saved.kind === "instruction_check") checkSpokenInstructions(ctx, saved);
  if (saved.kind === "watch_review_check") checkWatchReviews(ctx, saved);
  if (!quit && isLayerCheck(saved)) saveLayers(ctx, saved);
  // A rule the editor approved was being saved by this run. An attempt that carries on is still saving it, so the
  // rule stays with that attempt and the skill's next rule waits for it: a skill's edits run one at a time.
  if (!carriesOn) skillEditEnded(ctx, saved);
  const outcome = carriesOn ? "resumed" : saved.retryTaskId ? "retried" : !again ? "retry_limit" : saved.state;
  ctx.db.afterCommit(() => ctx.log(`[task] recovery task=${logId(task.id)} project=${logId(task.projectId)} ` +
    `state=${saved.state} outcome=${outcome} reason=${quit ? "engine_stopped" : "worker_lost"} attempts=${lost}`));
  return saved;
}

/**
 * Called with the write lock held, with how a host says a run ended. A request whose connection to its model dropped
 * carries on by itself in its CLI session after a wait, so the editor isn't left to notice and ask again.
 */
export function finishRun(ctx: Ctx, task: Task, body: CompleteTaskRequest, prepared?: ReviewProjection): Task {
  if (task.pendingHandOffs) return task;
  if (body.sessionId && !task.session && harnessResumes(task.agent)) {
    task = saveTask(ctx, { ...task, session: { agent: task.agent, id: body.sessionId } });
  }
  const notice = agyDropped(task, body);
  if (notice && body.state === "done") body = { ...body, state: "failed", error: notice, summary: undefined };
  const stalled = body.state === "failed" && !!body.interrupted && /^stalled\b/i.test(body.error ?? "");
  const dropped = (body.state === "failed" && !body.interrupted
    && (!!notice || DROPPED_REASONS.has(taskFailureReason({ kind: task.kind, error: body.error }))))
    || stalled;
  const autoRetryable = AUTO_RETRY_DROP_KINDS.has(task.kind) || handOffParentActive(ctx, task);
  if (!dropped || !autoRetryable || FINISHED_TASK.has(task.state)) return completeTask(ctx, task, body, undefined, prepared);
  // The tries made by itself since the editor last started the run: their own Retry or Resume gets the waits afresh.
  const drops = task.reconnects ?? 0;
  const wait = CONNECTION_RETRY_MS[drops];
  if (wait !== undefined) {
    try {
      return ctx.db.savepoint(() => {
        const settled = settleTask(ctx, task, false, true);
        // It had already asked the editor something, saved its skill/style, or holds an answer to carry on with.
        if (settled.state !== "failed") {
          if (settled.state === "done") skillEditEnded(ctx, settled);
          return settled;
        }
        dropWaitingLooks(ctx, settled);
        const next = resumeTask(ctx, saveTask(ctx, { ...settled, ...(!stalled && { connectionLost: true }), error: body.error }), {});
        const retryAfter = new Date(Date.now() + wait).toISOString();
        saveTask(ctx, { ...next, retryAfter, reconnects: drops + 1 });
        ctx.db.afterCommit(() => scheduleTaskWakeup(ctx, next.id, next.projectId, retryAfter));
        ctx.log(`[task] ${task.id} ${stalled ? "stalled" : "lost its connection"}; trying again as ${next.id} in ${wait / 1000} s (${drops + 1} of ${CONNECTION_RETRY_MS.length})`);
        // As saved with the next attempt: the host keeps the CLI session it carries on in.
        return ctx.repos.tasks.get(task.id)!;
      });
    } catch (err) {
      ctx.log(`[task] ${task.id} couldn’t try again by itself: ${errorMessage(err)}`);
    }
  }
  const ended = completeTask(ctx, task, body);
  return stalled ? ended : saveTask(ctx, { ...ended, connectionLost: true });
}

function restartDecisionCheck(ctx: Ctx, check: Task, asked: Task): Task | undefined {
  try {
    return createTask(ctx, {
      projectId: check.projectId, kind: "learning_check", agent: check.agent, model: check.model,
      effort: check.effort, fast: check.fast, serviceTier: check.serviceTier,
      instruction: check.instruction, context: { checksTaskId: asked.id, readsDecisions: true }, createdBy: check.createdBy,
    });
  } catch (err) {
    ctx.log(`[learning] the decisions on ${asked.id} weren’t read again for a rule: ${errorMessage(err)}`);
  }
}

/** Retire the workers' attempts and leave their requests at the front of the project's held queue. */
export function holdProjectEditing(ctx: Ctx, projectId: string, opts: { exceptTaskId?: string } = {}) {
  return ctx.db.transaction(() => ctx.bus.asSaved(() => {
    const previous = ctx.repos.projects.header(projectId);
    if (!previous) throw notFound("project");
    ctx.repos.projects.setEditingPaused(projectId, true);
    const project = ctx.repos.projects.get(projectId)!;
    if (!previous.editingPaused) ctx.bus.publish({ type: "project.updated", projectId, project });

    const exceptTask = opts.exceptTaskId ? ctx.repos.tasks.get(opts.exceptTaskId) : undefined;
    const exceptRoot = exceptTask ? runRoot(exceptTask) : opts.exceptTaskId;

    // Only a run at work is retired. One waiting on the editor's answer, or back in line after it, holds no worker:
    // it keeps its question, its answer and its CLI session, and the paused queue keeps it from starting.
    const active = ctx.repos.tasks.select(`project_id = ? AND kind IN ${PROJECT_EDIT_KINDS} AND state IN ('claimed','running')`,
      [projectId], "created_at, rowid")
      .filter(task => !exceptRoot || (task.id !== opts.exceptTaskId && runRoot(task) !== exceptRoot));
    const tasks = active.flatMap(task => {
      const next = resumeTask(ctx, task, { afterProjectStop: true });
      return [ctx.repos.tasks.get(task.id)!, next];
    });
    // A hand-off still at work for a request that isn't (it asked the editor something meanwhile) would go on saving
    // edits: it stops, as one does whose request was retired above. What it saved stays the request's, and the
    // request hears it was stopped when it next asks after it.
    for (const run of ctx.repos.tasks.select("project_id = ? AND kind = 'hand_off' AND state IN ('claimed','running')", [projectId], "created_at, rowid")) {
      if (opts.exceptTaskId && run.id === opts.exceptTaskId) continue;
      cancelTask(ctx, run);
    }
    return { project, tasks };
  }), "immediate")();
}

/** Release the queue under the same lock as claims. */
export function resumeProjectEditing(ctx: Ctx, projectId: string, choice: RunChoice = {}) {
  if (choice.agent === "api") throw badRequest("agent_unavailable", "Choose an available model to run this request.");
  return ctx.db.transaction(() => {
    const previous = ctx.repos.projects.header(projectId);
    if (!previous) throw notFound("project");
    ctx.repos.projects.setEditingPaused(projectId, false);
    const project = ctx.repos.projects.get(projectId)!;
    if (previous.editingPaused) ctx.bus.publish({ type: "project.updated", projectId, project });
    const waiting = ctx.repos.tasks.select(`project_id = ? AND state = 'queued' AND kind IN ${PROJECT_EDIT_KINDS}`, [projectId], "created_at, rowid");
    if (!previous.editingPaused && !waiting.some(task => task.heldAfterFailures)) return { project, tasks: [] };
    // The editor may have made decisions while editing was stopped, or switched models before clicking Resume.
    // Each attempt put back in line is told where its run stands as it starts (`taskPrompt`), so it reads them.
    const tasks = waiting
      .filter(task => task.heldAfterFailures || (previous.editingPaused && task.resumesAfterProjectStop && !task.startedAt))
      .map(task => {
        const switched = choice.agent && (choice.agent !== task.agent || choice.model !== task.model);
        const tuned = choice.agent && (switched || choice.effort !== task.effort || choice.fast !== task.fast || choice.serviceTier !== task.serviceTier);
        if (!tuned && !task.heldAfterFailures) return task;
        // A check queued before a failure hold still names the old model. Resume can choose a new one.
        if (switched && task.heldAfterFailures) {
          for (const check of ctx.repos.tasks.select("project_id = ? AND kind = 'layer_check' AND state = 'queued' AND json_extract(json, '$.context.checksTaskId') = ?", [projectId, task.id])) cancelTask(ctx, check);
        }
        const updated = saveTask(ctx, {
          ...task,
          heldAfterFailures: undefined,
          ...runChoiceOverride(choice),
          ...(switched && { session: undefined, sessionWorkspaceId: undefined }),
        });
        if (switched && task.resumeRootId) {
          // The prior attempt's CLI session belonged to the old model and won't be resumed.
          const prior = ctx.repos.tasks.select("project_id = ? AND json_extract(json, '$.retryTaskId') = ?", [projectId, task.id])[0];
          if (prior?.sessionCarriesOn) saveTask(ctx, { ...prior, sessionCarriesOn: undefined });
          ctx.log(`[task] ${task.id} changed selection on resume`);
        }
        return updated;
      });
    if (waiting[0]) ctx.bus.taskQueued({ taskId: waiting[0].id, projectId });
    return { project, tasks };
  }, "immediate")();
}

function settleTask(ctx: Ctx, task: Task, unstarted: boolean, quit: boolean, lastSeen?: string | null): Task {
  const finishedAt = now();
  const finish = (saved: Partial<Task>) => {
    // A run cut short while Scarlet stayed open lost its worker. It's marked before it's reported, so it's reported as a crash.
    const lostWorker = !quit && saved.state === "failed" && saved.interrupted;
    const finished = saveTask(ctx, { ...task, hostId: null, finishedAt, ...saved, ...(lostWorker && { lostWorker: true }) });
    recordTaskFinished(ctx, finished);
    return finished;
  };
  if (task.kind === "transcribe") {
    // Older engines could stop between saving the transcript, linking the media and finishing the job.
    // Transcribing takes longer than a millisecond, so a transcript saved in the millisecond the task was created is an earlier run's.
    // The copy that speaker analysis saves with its labels never counts, however new: its words are those of the transcript it labelled.
    // Nor does one whose word alignment the run hadn't finished: it is saved when Whisper ends, and the run starts again to finish it.
    const media = task.context.mediaId && ctx.repos.projects.getMedia(task.context.mediaId);
    if (media && media.projectId === task.projectId) {
      const transcript = completedTranscriptAfter(ctx, media.projectId, media.id, task.createdAt ?? now());
      if (transcript) {
        const lastTranscription = { completedAt: transcript.createdAt, model: transcript.modelLabel ?? presetLabel(transcript.localModel) };
        const updated = ctx.repos.projects.putMedia(media.projectId, { ...media, transcriptId: transcript.id, lastTranscription }, media.status, media.error);
        ctx.bus.publish({ type: "media.updated", projectId: media.projectId, media: updated });
        return finish({ state: "done", summary: `${transcript.segments.length} segments` });
      }
    }
    return finish({ state: "failed", ...transcriptionInterruption(ctx, task) });
  }

  const changeIds = savedChanges(ctx, [task]).map(c => c.id);
  const lastEvent = ctx.db.prepare(`SELECT json_extract(json, '$.type') AS type, json_extract(json, '$.text') AS text, at,
    json_extract(json, '$.data.choices') AS choices
    FROM task_events WHERE task_id = ? ORDER BY at DESC, rowid DESC LIMIT 1`)
    .get(task.id) as { type: string; text: string; at: string; choices: string | null } | undefined;
  // An interrupt reported by a live worker stops now. A lost worker is measured through its latest activity.
  const observed = [task.startedAt, lastSeen, lastEvent?.at].filter((at): at is string => !!at && at <= finishedAt).sort().at(-1);
  const { workedMs } = recordWorkThrough(task, lastSeen === undefined ? finishedAt : observed ?? finishedAt);
  if (task.resultSkillId) return finish({ state: "done", changeIds, workedMs, summary: "The skill was saved before the interruption." });
  if (task.resultStyleGuideId) return finish({ state: "done", changeIds, workedMs, summary: "The style was updated before the interruption." });
  if (lastEvent?.type === "question") return saveTask(ctx, { ...recordWorkThrough(task, lastEvent.at),
    changeIds, state: "waiting_for_user", question: lastEvent.text, questionAt: lastEvent.at, questionChoices: lastEvent.choices ? questionChoicesOf({ choices: JSON.parse(lastEvent.choices) }) : undefined, hostId: null });
  // Preserve the answer and task workspace of requests stranded by the old host protocol.
  const pendingAnswer = task.state === "running" && lastEvent?.type === "answer" && lastEvent.at >= (task.startedAt ?? "");
  if ((unstarted && !changeIds.length) || pendingAnswer) {
    return saveTask(ctx, { ...task, workedMs: pendingAnswer ? task.workedMs : workedMs, changeIds, state: "queued", hostId: null, question: null, questionAt: undefined, questionChoices: undefined });
  }
  return finish({ state: "failed", interrupted: true, changeIds, workedMs, error: changeIds.length
    ? "The agent was interrupted after saving changes." : "The editing request was interrupted before a result was saved." });
}

/** `quit`: Scarlet is quitting. Otherwise the run's engine went away while Scarlet stayed open, which counts as a lost worker. */
export function interruptTask(ctx: Ctx, taskId: string, ifStartedAt?: string, quit = true): Task {
  return ctx.db.transaction(() => {
    const task = ctx.repos.tasks.get(taskId);
    if (!task) throw notFound("task");
    if (task.pendingHandOffs || (ifStartedAt && task.startedAt !== ifStartedAt)) return task;
    // A question, editor cancellation or completion may already have won the race with shutdown.
    if (task.state !== "claimed" && task.state !== "running") return task;
    const worker = ctx.db.prepare("SELECT worker_pid FROM tasks WHERE id = ?").get(taskId) as { worker_pid: number | null };
    // The host reports this only when it shuts down with the run still going, or for the engine before this one.
    const saved = reconcileTask(ctx, task, task.state === "claimed" && worker.worker_pid !== null, quit);
    ctx.bus.taskQueued({ taskId, projectId: task.projectId });
    return saved;
  }, "immediate")();
}

/** Native workers have a local PID. Standalone hosts confirm individual tasks in their 30 s heartbeat. */
export function recoverTasks(ctx: Ctx, starting = false, inherited = false): void {
  const cutoff = new Date(Date.now() - 90_000).toISOString();
  // A minute's margin for a clock set since.
  const booted = new Date(Date.now() - os.uptime() * 1000 - 60_000).toISOString();
  ctx.db.transaction(() => {
    const renew = ctx.db.prepare("UPDATE tasks SET worker_seen_at = ? WHERE id = ?");
    for (const id of ctx.transcriptions.keys()) renew.run(now(), id);
    const workers = ctx.db.prepare(`SELECT id, worker_pid, worker_seen_at FROM tasks WHERE
      (state IN ('claimed','running') OR (kind = 'transcribe' AND state = 'queued'))
      AND (worker_pid IS NOT NULL OR worker_seen_at IS NULL OR worker_seen_at <= ?)
      AND json_extract(json, '$.pendingHandOffs') IS NULL`)
      .all(cutoff) as Array<{ id: string; worker_pid: number | null; worker_seen_at: string | null }>;
    for (const { id, worker_pid: pid, worker_seen_at: seen } of workers) {
      // A worker last heard from before the computer started, or whose PID was reused by this engine after a crash, is gone.
      const alive = pid !== null && !(inherited && pid === process.pid) && processIsAlive(pid) && !(seen && seen < booted);
      if (starting && (alive || (pid === null && seen))) {
        // A surviving worker gets a heartbeat window after restart or system sleep.
        // Even a reused PID will expire if no worker actually confirms this job.
        renew.run(now(), id);
        continue;
      }
      if (alive && seen && seen > cutoff) continue;
      // Each run is settled by itself: one that can't be leaves the others their recovery, and is tried again in
      // the next round.
      try {
        ctx.db.savepoint(() => {
          const task = ctx.repos.tasks.get(id)!;
          // Found dead at startup: Scarlet was closed or crashed mid-run.
          reconcileTask(ctx, task, pid !== null && !alive && task.state === "claimed", starting, seen);
          ctx.bus.taskQueued({ taskId: id, projectId: task.projectId });
        });
      } catch (err) {
        ctx.log(`[task] ${id} couldn’t be recovered and will be tried again: ${errorMessage(err)}`);
      }
    }
    // The request's own host already reported completion. Only the delegated workers need recovery.
    for (const task of ctx.repos.tasks.select("state = 'running' AND host_id IS NULL AND json_extract(json, '$.pendingHandOffs') IS NOT NULL")) {
      try {
        ctx.db.savepoint(() => {
          // A parent that has returned its result no longer polls hand_off. Only an explicit scan can
          // distinguish an unavailable specialist from a busy slot or a host still starting up.
          const hosts = hostsWithOnline(ctx).filter(h => h.online);
          for (const id of task.pendingHandOffs!.ids) {
            const child = latestAttempt(ctx, id);
            if (child?.kind !== "hand_off" || child.projectId !== task.projectId || child.context.checksTaskId !== task.id ||
                child.state !== "queued" || (child.retryAfter && child.retryAfter > now())) continue;
            if (!hosts.some(h => h.agents.some(a => a.id === child.agent)) || hosts.some(h => claimInputs(h, child))) continue;
            // Cancellation settles the parent once all its other specialists are finished, preserving their saves.
            cancelTask(ctx, child);
          }
          const current = ctx.repos.tasks.get(task.id);
          if (current?.pendingHandOffs) settleHandOffs(ctx, current);
        });
      } catch (err) {
        ctx.log(`[task] ${task.id} couldn’t settle delegated work: ${errorMessage(err)}`);
      }
    }
    if (starting) {
      try {
        ctx.db.savepoint(() => returnRulesLeftWithQuestions(ctx));
      } catch (err) {
        ctx.log(`[task] couldn’t return the rules left with questions: ${errorMessage(err)}`);
      }
      try {
        ctx.db.savepoint(() => dropOrphanedChecks(ctx));
      } catch (err) {
        ctx.log(`[task] couldn’t put away the checks left waiting for runs that are over: ${errorMessage(err)}`);
      }
      try {
        ctx.db.savepoint(() => recoverOrphanedLearnings(ctx));
      } catch (err) {
        ctx.log(`[task] couldn’t resume approved rules waiting to save: ${errorMessage(err)}`);
      }
    }
  }, "immediate")();
  try {
    schedulePendingTaskWakeups(ctx);
  } catch (err) {
    ctx.log(`[task] couldn’t schedule wakeups for delayed runs: ${errorMessage(err)}`);
  }
  try {
    resumeTranscriptions(ctx);
  } catch (err) {
    ctx.log(`[task] couldn’t continue interrupted transcriptions: ${errorMessage(err)}`);
  }
}

/** A worker still stopping keeps its claim until cleanup. Check its transcription again then. */
export function resumeProjectTranscriptions(ctx: Ctx, projectId: string): void {
  const running = ctx.repos.tasks.runningTranscriptions(projectId);
  for (const task of running) {
    const worker = ctx.transcriptions.get(task.id);
    const mediaId = task.context.mediaId;
    if (!worker?.controller.signal.aborted || !mediaId) continue;
    void ctx.track(worker.done.catch(() => {
      if (!ctx.shutdown.aborted) resumeTranscriptions(ctx, projectId, mediaId);
    }).catch(err => {
      ctx.log(`[task] ${task.id} couldn’t check whether its transcription should start again: ${errorMessage(err)}`);
    }), projectId);
  }
  resumeTranscriptions(ctx, projectId);
}

/**
 * A transcription runs inside the engine, so quitting Scarlet stops it. Continue from its last committed audio chunk or alignment turn
 * when the engine is back, or when the project's media processing resumes. Only an interruption restarts:
 * a transcription that failed by itself waits for the editor.
 */
const transcriptionRetryTimers = new WeakMap<Ctx, Map<string, { at: number; timer: ReturnType<typeof setTimeout> }>>();

function scheduleTranscriptionWakeup(ctx: Ctx, projectId: string, mediaId: string, untilIso: string): void {
  if (ctx.shutdown.aborted) return;
  const at = Date.parse(untilIso);
  if (!Number.isFinite(at)) return;
  const delay = at - Date.now();
  if (delay <= 0) return;
  let map = transcriptionRetryTimers.get(ctx);
  if (!map) {
    map = new Map();
    transcriptionRetryTimers.set(ctx, map);
    ctx.shutdown.addEventListener("abort", () => {
      for (const entry of map!.values()) clearTimeout(entry.timer);
      map!.clear();
    }, { once: true });
  }
  const key = `${projectId}:${mediaId}`;
  const existing = map.get(key);
  if (existing && existing.at === at) return;
  if (existing) clearTimeout(existing.timer);
  const timer = setTimeout(() => {
    map!.delete(key);
    if (!ctx.shutdown.aborted) {
      try {
        resumeTranscriptions(ctx, projectId, mediaId);
      } catch (err) {
        ctx.log(`[task] couldn’t continue transcription of ${mediaId}: ${errorMessage(err)}`);
      }
    }
  }, Math.min(delay + 25, 2_147_483_647));
  timer.unref();
  map.set(key, { at, timer });
}

function resumeTranscriptions(ctx: Ctx, projectId?: string, mediaId?: string): void {
  const interrupted = ctx.repos.tasks.select(`kind = 'transcribe' AND state = 'failed' AND json_extract(json, '$.interrupted') = 1
    AND (? IS NULL OR project_id = ?) AND (? IS NULL OR json_extract(json, '$.context.mediaId') = ?)
    AND NOT EXISTS (SELECT 1 FROM tasks later WHERE later.kind = 'transcribe' AND later.project_id = tasks.project_id
      AND json_extract(later.json, '$.context.mediaId') = json_extract(tasks.json, '$.context.mediaId')
      AND (later.created_at, later.rowid) > (tasks.created_at, tasks.rowid))`, [projectId ?? null, projectId ?? null, mediaId ?? null, mediaId ?? null], "created_at, rowid");
  for (const task of interrupted) {
    try {
      const media = task.context.mediaId && ctx.repos.projects.getMedia(task.context.mediaId);
      const header = task.projectId ? ctx.repos.projects.header(task.projectId) : undefined;
      if (!media || media.projectId !== task.projectId || media.status !== "ready" || !header) continue;
      // An archived project is put away. Its cut-off transcriptions wait until a launch after it is taken out again.
      if (media.kind === "image" || media.hasAudio === false || header.mediaPaused || header.archived) continue;
      if (task.retryAfter && Date.parse(task.retryAfter) > Date.now()) {
        scheduleTranscriptionWakeup(ctx, task.projectId, media.id, task.retryAfter);
        continue;
      }
      // The interrupted run may have been a second transcript the editor asked for, with a provider chosen for it.
      // It starts again as it was asked, unless its transcript was saved just before the interruption. A transcript the
      // recording already had doesn't count, even one saved in the millisecond the run was created, and neither does the
      // copy of it that speaker analysis saved with its labels while the run worked.
      const chosen = task.context.transcriptionProvider;
      const provider = getTranscriptionProvider(ctx, chosen);
      if (!provider) continue;
      // A cloud service is sent the recording. A cut-off run starts again with one only when that is the service it ran
      // with, so a recording transcribed on this computer isn't uploaded because the setting changed since. A run saved
      // before the service was recorded starts again as it always did.
      const ranWith = task.context.transcribedWith;
      if (provider.name !== "whispercpp" && ranWith && ranWith !== provider.name) {
        ctx.log(`[task] ${task.id} was interrupted; ${media.id} ran with ${ranWith} and is left for Retry, since ${provider.name} is selected now`);
        // It won't start again by itself, so it is no longer an interruption: a run that waits for this transcript
        // stops waiting (continueReadyRuns), and this is said once, not every half minute.
        ctx.db.transaction(() => saveTask(ctx, { ...task, interrupted: undefined }), "immediate")();
        continue;
      }
      if (completedTranscriptAfter(ctx, task.projectId, media.id, task.createdAt ?? "")) continue;
      const { task: restarted, done } = startTranscription(ctx, task.projectId, media, chosen, "interrupt", { interrupted: task });
      // The restarted run logs its own failure ("[transcribe] … failed"); this only keeps the rejection from going unhandled.
      ctx.track(done.catch(() => null), task.projectId);
      if (restarted.state === "running") ctx.log(`[task] ${task.id} was interrupted; continuing transcription of ${media.id} as ${restarted.id}`);
    } catch (err) {
      ctx.log(`[task] ${task.id} couldn’t restart its transcription: ${errorMessage(err)}`);
    }
  }
}

/**
 * Retry or resume a run. The editor's Retry and Resume send the model picked now, which runs the next attempt, so a
 * run on a model that stopped working can go again on another. Scarlet's own resumes keep the run's model.
 */
export function retryTask(ctx: Ctx, id: string, choice: RunChoice = {}, projectId?: string): Task {
  return ctx.db.transaction(() => {
    const task = ctx.repos.tasks.get(id);
    if (!task || (projectId !== undefined && task.projectId !== projectId)) throw notFound("task");
    return resumeTask(ctx, task, { choice, byEditor: true });
  }, "immediate")();
}

/**
 * Called with the write lock held. `afterProjectStop`: a pause of the project's editing put the run back in line.
 * `byEditor`: the editor's own Retry or Resume, which starts an ordinary run of the request.
 */
function resumeTask(ctx: Ctx, task: Task, opts: { choice?: RunChoice; afterProjectStop?: boolean; byEditor?: boolean }): Task {
  const { choice = {}, afterProjectStop = false, byEditor = false } = opts;
  const id = task.id;
  if (task.retryTaskId) return ctx.repos.tasks.get(task.retryTaskId)!;
  // Retry and Resume pick up the run, never a closing check: since 2026-11-21 a dialogue pass that says it is done is
  // done, and its repeat check is evidence the model reads in its own run. Until then Retry on a finished pass whose
  // check couldn't run sent it back for the check alone, and Resume of a pass stopped for findings outstanding finished
  // checking it.
  const action = afterProjectStop ? "resume" : taskRecoveryAction(task, savedChanges(ctx, [task]).length > 0);
  if (!action) throw conflict("not_retryable", "This request cannot be retried.");
  const resumeRootId = action === "resume" ? task.resumeRootId ?? id : undefined;
  // A new id fences off late events, proposals and completions from the previous worker.
  const run = runChoiceOverride(choice);
  if (byEditor) {
    assertSelectedModelsAvailable(ctx, {
      agent: (run.agent ?? task.agent),
      model: "model" in run ? run.model : task.model,
      kind: task.kind,
      allowUnavailableHelpers: task.context.allowUnavailableHelpers,
      fromLinkedComputer: task.context.fromLinkedComputer,
      sample: task.context.sample,
    });
  }
  let retry = createTask(ctx, {
    ...task, ...run, state: "queued", instruction: recoveryInstruction(ctx, task, resumeRootId), resumeRootId,
    resumesAfterProjectStop: afterProjectStop || undefined, wordsRead: true,
    // Only the editor's own Retry or Resume starts the connection retry budget afresh.
    reconnects: byEditor ? undefined : task.reconnects,
    context: { ...task.context, threadId: task.context.threadId ?? id, message: task.context.message ?? task.instruction },
  });
  // The pass's closing words, and what its repeat check last measured, go on with the run however it stopped: a quit
  // once lost the pass's words. The editor's own Retry or Resume starts an ordinary run, so the marks of a closing check
  // an engine before 2026-11-21 sent the pass back for stay behind, and the window doesn't name the run that check.
  // Scarlet's own resume after a quit or a pause keeps them, and an engine that starts finishes a check left waiting in
  // line that way (`settleClosingChecks`).
  const audit = task.repeatAudit && (byEditor ? { ...task.repeatAudit, returns: 0, totalReturns: undefined, queuedAt: undefined, failed: undefined } : task.repeatAudit);
  // A request the editor started ahead of their calls was at work: it isn't put behind those calls again.
  if (task.startsBeforeCalls || audit || task.reply) {
    retry = saveTask(ctx, { ...retry, startsBeforeCalls: task.startsBeforeCalls, repeatAudit: audit, reply: task.reply });
  }
  const proposal = task.kind === "revise" && task.context.changeId && ctx.repos.changes.get(task.context.changeId);
  // The revision begins again on the proposal it names while that one stands. A pass a later revision has replaced stays
  // put away: marked as revising it would read as the pass this request revises, and its cut would be moved there
  // instead of in the pass that waits now (passToRevise).
  if (proposal && proposal.projectId === task.projectId && proposal.state !== "approved" && proposal.state !== "revising" && !proposal.replacedBy) {
    const change = ctx.repos.changes.put({ ...beginRevision(proposal, retry), updatedAt: now() });
    ctx.bus.publish({ type: "change.updated", projectId: change.projectId, change });
  }
  // A run its host cut short, or one a pause of the project's editing put back in line, kept its CLI session, so the
  // next attempt on the same model carries on in it instead of starting cold: started afresh, a pass spent 120 more
  // turns and 13.7M tokens finding its place again. On another model it starts a session of its own, and a run the
  // editor stopped ends its session with it. The host keeps the session's files for the attempt that carries on.
  const sameModel = retry.agent === task.agent && retry.model === task.model;
  const carriesOn = action === "resume" && (afterProjectStop || !!task.interrupted) && !!task.session && harnessResumes(task.agent) && sameModel;
  const prior = { ...task, retryTaskId: retry.id, ...(carriesOn && { sessionCarriesOn: true }) };
  if (afterProjectStop) cancelTask(ctx, prior);
  else saveTask(ctx, prior);
  ctx.log(`[task] ${id} ${action === "resume" ? "resumed" : "retried"} as ${retry.id}${carriesOn ? " in its CLI session" : ""}`);
  if (carriesOn) {
    const resumed = saveTask(ctx, {
      ...retry,
      session: task.session,
      ...(task.sessionWorkspaceId && { sessionWorkspaceId: task.sessionWorkspaceId }),
    });
    // The session still holds the plan it was working to, and reports it again only when a step changes. Until then
    // the plan stands as it was left, so the editor sees it where it stopped (2026-11-09: a plan of four steps was
    // gone after a restart while the run carried on).
    const steps = taskPlan(ctx.repos.taskEvents.list(id, "lastPlanOrAnswer"));
    if (steps) appendTaskEvent(ctx, resumed, { type: "plan", text: planText(steps), data: { steps } });
    return resumed;
  }
  return retry;
}

/**
 * The editor asked to finish a run that ended without its transcripts once they're ready, or stopped waiting.
 * Transcripts that aren't being made yet start now. A run whose transcripts are already ready resumes at once.
 */
export function continueWhenReady(ctx: Ctx, id: string, on: boolean, projectId?: string): { task: Task; resumed?: Task } {
  const before = ctx.repos.tasks.get(id);
  if (!before || (projectId !== undefined && before.projectId !== projectId)) throw notFound("task");
  if (on && taskNeedsTranscripts(before)) {
    // Starting a transcription takes its own write lock.
    for (const mediaId of before.needsTranscripts!) {
      if (hasTranscript(ctx, mediaId) || ctx.repos.tasks.hasActiveTranscription(before.projectId, mediaId)) continue;
      const media = ctx.repos.projects.getMedia(mediaId);
      if (!media || media.projectId !== before.projectId || !transcribeForDialogue(ctx, before.projectId, media)) {
        throw conflict("transcription_unavailable", `Scarlet can’t transcribe ${media?.name ?? mediaId} now. Check Transcription in Settings, and that caching isn’t paused.`);
      }
    }
  }
  const task = ctx.db.transaction(() => {
    const task = ctx.repos.tasks.get(id);
    if (!task || task.projectId !== before.projectId) throw notFound("task");
    if (task.retryTaskId) return task;
    if (!taskNeedsTranscripts(task)) throw conflict("not_waiting", "This edit isn’t waiting for a transcript.");
    // The editor's own ask starts the tries afresh.
    if (on) readyResumeFailures.get(ctx)?.delete(id);
    if (!!task.continueWhenReady === on) return task;
    ctx.log(`[task] ${id} ${on ? "will resume when its transcripts are ready" : "no longer waits for its transcripts"}`);
    // The transcript can arrive after this request ends, on a local recovery sweep.
    return saveTask(ctx, { ...task, continueWhenReady: on || undefined,
      ...(on && fromLinkedComputer() && { context: { ...task.context, fromLinkedComputer: true } }) });
  }, "immediate")();
  if (task.retryTaskId) return { task, resumed: ctx.repos.tasks.get(task.retryTaskId) ?? undefined };
  const resumed = on ? continueReadyRuns(ctx, task.projectId).find(r => r.resumeRootId === (task.resumeRootId ?? task.id)) : undefined;
  return { task: ctx.repos.tasks.get(id)!, ...(resumed && { resumed }) };
}

/**
 * Resume each run the editor asked to finish once its transcripts are ready. A run whose transcript stopped
 * without being saved stops waiting, so the editor can ask again or carry on.
 */
export function continueReadyRuns(ctx: Ctx, projectId?: string): Task[] {
  const armed = ctx.repos.tasks.select(`state = 'done' AND json_extract(json, '$.continueWhenReady') = 1 AND json_extract(json, '$.retryTaskId') IS NULL${projectId ? " AND project_id = ?" : ""}`,
    projectId ? [projectId] : [], "created_at, rowid");
  const check = ctx.db.transaction((id: string) => {
    // Another engine can finish the request or receive Don't wait after this sweep listed it.
    const task = ctx.repos.tasks.get(id);
    if (!task?.continueWhenReady || !taskNeedsTranscripts(task)) return;
    const pending = task.needsTranscripts!.filter(id => !hasTranscript(ctx, id));
    if (!pending.length) return resumeTask(ctx, task, { byEditor: true });
    // A transcription cut short by a quit or a pause starts again when Scarlet or the project's media is back, so the run keeps waiting for it.
    const restarts = (id: string) => {
      const last = latestTranscription(ctx, task.projectId, id);
      return last?.state === "failed" && !!last.interrupted;
    };
    const stopped = pending.filter(id => !restarts(id) && !ctx.repos.tasks.hasActiveTranscription(task.projectId, id));
    if (stopped.length) {
      ctx.log(`[task] ${task.id} stopped waiting: the transcript of ${stopped.join(", ")} ended without being saved`);
      saveTask(ctx, { ...task, continueWhenReady: undefined });
    }
  }, "immediate");
  const stopWaiting = ctx.db.transaction((id: string, tries: number) => {
    const task = ctx.repos.tasks.get(id);
    if (!task?.continueWhenReady || task.retryTaskId) return;
    ctx.log(`[task] ${task.id} stopped waiting: it couldn’t resume after ${tries} tries`);
    saveTask(ctx, { ...task, continueWhenReady: undefined });
  }, "immediate");
  const resumed: Task[] = [];
  for (const { id } of armed) {
    try {
      const retry = check(id);
      if (retry) resumed.push(retry);
    } catch (err) {
      ctx.log(`[task] ${id} couldn’t check its transcripts: ${errorMessage(err)}`);
      const failures = readyResumeFailures.get(ctx) ?? new Map<string, number>();
      readyResumeFailures.set(ctx, failures);
      const tries = (failures.get(id) ?? 0) + 1;
      if (tries < READY_RESUME_ATTEMPTS) {
        failures.set(id, tries);
        continue;
      }
      failures.delete(id);
      try {
        stopWaiting(id, tries);
      } catch (err) {
        ctx.log(`[task] ${id} couldn’t stop waiting: ${errorMessage(err)}`);
      }
    }
  }
  return resumed;
}

/** A transcription that finishes may complete what a run is waiting for. The 30 s recovery sweep catches the rest. */
export function wireContinueWhenReady(ctx: Ctx) {
  ctx.bus.on("ws", event => {
    if (event.type !== "task.updated" || event.task.kind !== "transcribe" || !FINISHED_TASK.has(event.task.state)) return;
    if (event.task.state === "failed" && event.task.interrupted && event.task.retryAfter && event.task.context.mediaId) {
      scheduleTranscriptionWakeup(ctx, event.projectId, event.task.context.mediaId, event.task.retryAfter);
    }
    try {
      continueReadyRuns(ctx, event.projectId);
    } catch (err) {
      ctx.log(`[task] couldn’t check runs waiting for transcripts: ${errorMessage(err)}`);
    }
  });
}
