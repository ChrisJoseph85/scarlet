import { Hono } from "hono";
import { checkAttachments } from "../services/graphics.js";
import { findStyleGuideAsset } from "../services/styleGuides.js";
import { z } from "zod/v3";
import { Id } from "@scarlet/timeline";
import { CompleteTaskRequest, CreateTaskRequest, ExpectedQuestion, matchesExpectedQuestion, QuestionChoices, questionChoicesOf, EDITING_TOOL_GROUPS, isHandOff, isStyleGuideEdit, PictureMarks, queueWaits, RecordTaskUsageRequest, RepeatAuditRequest, RewordTaskRequest, RunChoice, TaskAttachment, TaskEvent, TaskState, UsageGroupBy, type Task } from "@scarlet/shared";
import type { AppEnv } from "../auth.js";
import type { Ctx } from "../context.js";
import { fromLinkedComputer } from "../devices/origin.js";
import { badRequest, conflict } from "../errors.js";
import { waitFor } from "../events.js";
import { appendTaskEvent, cancelTask, createTask, FINISHED_TASK, holdForRewording, PROJECT_EDIT_KINDS, rewordTask, saveTask, startBeforeCalls } from "../services/tasks.js";
import { projectSpotMapper } from "../services/taskQueue.js";
import { resolveBranchHeader } from "../services/branches.js";
import { now } from "../db.js";
import { isEditReply } from "../services/editConversation.js";
import { followUpInstruction, hostTaskPrompt } from "../services/taskPrompts.js";
import { currentProjection } from "../services/reviewProjection.js";
import { prepareWatchCompletion, warmWatchReviewChecks } from "../services/watchReviewCheck.js";
import { readPassRepeats } from "../services/passRepeats.js";
import { callSentBack, prepareNextDecision } from "../services/changes.js";
import { jsonBody, requireProjectHeader, requireScoped } from "./util.js";
import { actorFor, agentName, logActivity, quote } from "../services/activity.js";
import { continueWhenReady, finishRun, interruptTask, retryTask } from "../services/taskRecovery.js";
import { listenerFor, watcherFor } from "../services/listening.js";
import { imageGeneratorFor } from "../services/imageGeneration.js";
import { assertSelectedModelsAvailable } from "../services/modelValidation.js";
import { handOffTypes } from "../services/taskModels.js";
import { requestAttempt, requireActiveAttempt } from "../services/taskAttempt.js";

// `tool_help` reads the rest of a tool's description to a harness given only each tool's first sentence (Gemini's).
const diagnosticTools = new Set<string>([...EDITING_TOOL_GROUPS.flatMap(group => [...group.tools]), "tool_help"]);
const ToolDiagnostic = z.object({
  tool: z.string().refine(name => diagnosticTools.has(name)),
  outcome: z.enum(["ok", "failed", "refused", "preparing", "degraded"]),
  elapsedMs: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
  evidenceMisses: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
  // How much the tool gave back to the model: the characters of its text and how many pictures or sounds. Never the content.
  resultChars: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional(),
  resultMedia: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional(),
}).strict();

/** One line for a compaction a host reported: the task, what set it off and the context's size before and after, as the harness gave them. */
function compactionLine(task: Task, data: Record<string, unknown>) {
  const figure = (v: unknown) => typeof v === "number" && Number.isFinite(v) ? ` ${Math.round(v)}` : undefined;
  const trigger = typeof data.trigger === "string" && /^[a-z_-]{1,20}$/.test(data.trigger) ? ` trigger=${data.trigger}` : "";
  const before = figure(data.preTokens), after = figure(data.postTokens);
  return `[task] compacted task=${task.id}${trigger}${before ? ` tokensBefore=${before.trim()}` : ""}${after ? ` tokensAfter=${after.trim()}` : ""}`;
}

function usageGroupBy(value: string | undefined, fallback: UsageGroupBy): UsageGroupBy {
  if (value === undefined || value === "") return fallback;
  const parsed = UsageGroupBy.safeParse(value);
  if (!parsed.success) throw badRequest("invalid_group", `by must be one of ${UsageGroupBy.options.join(", ")}`);
  return parsed.data;
}

export function taskRoutes(ctx: Ctx) {
  const r = new Hono<AppEnv>();

  const requireTask = (taskId: string, projectId?: string) => requireScoped(ctx.repos.tasks, "task", taskId, projectId);
  const checkMediaIds = (projectId: string, raw: readonly string[] | undefined): string[] | undefined => {
    if (!raw?.length) return undefined;
    const ids = [...new Set(raw)];
    const has = ctx.db.prepare("SELECT 1 FROM media WHERE id = ? AND project_id = ?");
    for (const id of ids) {
      if (!has.get(id, projectId)) throw badRequest("unknown_media", "The selected footage does not belong to this project.");
    }
    return ids;
  };

  r.post("/projects/:id/tasks", async (c) => {
    const project = requireProjectHeader(ctx, c.req.param("id"));
    const body = await jsonBody(c, CreateTaskRequest);
    if (body.kind === "skill_from_change") throw badRequest("use_skill_from_change", "Create this task from an approved change with /skills/from-change");
    if (body.kind === "skill_edit") throw badRequest("use_skill_edit", "Ask for a change to a skill with /skills/:skillId/edit");
    if (body.kind === "style_guide_edit") throw badRequest("use_style_guide_edit", "Ask for a change to a style guide with /style-guides/:styleGuideId/edit");
    if (body.kind === "learn_from_video") throw badRequest("use_learn_run", "Run Learn mode studies with /learn/:learnId/run");
    if (body.kind === "learning_check") throw badRequest("not_a_request", "Scarlet starts this check itself, with each request.");
    if (body.kind === "area_check") throw badRequest("not_a_request", "Scarlet starts this check itself, when a save needs it.");
    if (body.kind === "listen_check") throw badRequest("not_a_request", "Scarlet starts this itself, when a request asks to hear a passage.");
    if (body.kind === "image_generate") throw badRequest("not_a_request", "Scarlet starts this itself, when a request generates an image.");
    if (body.kind === "instruction_check") throw badRequest("not_a_request", "Scarlet checks spoken instructions after editing.");
    if (body.kind === "watch_review_check") throw badRequest("not_a_request", "Scarlet checks watch-through findings after editing.");
    if (body.kind === "layer_check") throw badRequest("not_a_request", "Scarlet starts this check itself, when requests could run at once.");
    if (body.kind === "hand_off") throw badRequest("not_a_request", "Scarlet starts this itself, when a request hands work to the model chosen for it.");
    if (body.kind === "broll_make" || body.kind === "batch_summary") throw badRequest("not_a_request", "This kind of run is retired.");
    const { mediaId, version } = body.context ?? {};
    const branch = body.context?.branch ?? project.branch;
    // Save the identity before attachment validation yields. A new branch can reuse both the name and the timeline.
    const expectedBranchId = body.context?.branchId ?? (branch === project.branch ? project.branchId : undefined);
    const submissionBranch = expectedBranchId ?? resolveBranchHeader(ctx, project.id, branch).branchId;
    if (mediaId && !ctx.db.prepare("SELECT 1 FROM media WHERE id = ? AND project_id = ?").get(mediaId, project.id)) {
      throw badRequest("unknown_media", "The selected footage does not belong to this project.");
    }
    const mediaIds = checkMediaIds(project.id, body.context?.mediaIds);
    if (version && version !== "head" && !ctx.repos.versions.exists(project.id, version)) {
      throw badRequest("unknown_version", "The selected edit version does not belong to this project.");
    }
    // Each attached file must be one the editor attached in this project; the stored name and size are what the agent is told.
    const attachments = await checkAttachments(ctx, project.id, body.context?.attachments);
    // The picture of a marked frame is one of the message's own files.
    const drawn = body.context?.pictureMarks;
    if (drawn && !attachments?.some(a => a.id === drawn.attachmentId)) {
      throw badRequest("unknown_attachment", "The marked frame's picture isn't attached to this message. Mark the frame again.");
    }
    const user = c.var.user;
    const threadId = body.context?.threadId;
    const { changeId, cutIndex } = body.context ?? {};
    // A request about one staged cut is told that cut as its prompt is built, from the pass that waits then, and its
    // words are kept apart as for a follow-up.
    const aboutCut = !!changeId && cutIndex !== undefined && body.context?.time !== undefined && ctx.repos.changes.get(changeId)?.projectId === project.id;
    // Edit replies get their own history when they run, after any earlier reply has finished.
    const instruction = threadId && !isEditReply(body.context) ? followUpInstruction(ctx, project.id, threadId, body.instruction) : body.instruction;
    // What the person said is the request itself, unless the app sent their words apart from what it asks of the
    // agent: Undo edit, pressed on an edit's card, reads "Undo" in the chat and tells the agent which edit to put back.
    // What was asked is then kept too, for the thread's later requests: "Undo" alone doesn't say which edit.
    const said = body.context?.message ?? body.instruction;
    // The request, the pass that now waits for it and the note of it are saved together: a request saved alone
    // would leave its pass to apply over the call it sends back.
    const result = ctx.db.transaction(() => {
      const note = body.fromNoteId ? requireScoped(ctx.repos.notes, "note", body.fromNoteId, project.id) : undefined;
      if (note) {
        const previous = note.convertedToTaskId && ctx.repos.tasks.get(note.convertedToTaskId);
        if (previous) return { task: previous, note };
        if (body.kind !== "edit" || note.state !== "open" || !note.mediaId || note.mediaId !== mediaId) {
          throw conflict("note_changed", "That file note is no longer available to send as an edit.");
        }
      }
      for (const id of body.context?.noteIds ?? []) requireScoped(ctx.repos.notes, "note", id, project.id);
      assertSelectedModelsAvailable(ctx, {
        agent: body.agent,
        model: body.model,
        kind: body.kind,
        allowUnavailableHelpers: body.context?.allowUnavailableHelpers,
        fromLinkedComputer: fromLinkedComputer() || body.context?.fromLinkedComputer,
        sample: body.context?.sample,
      });
      const target = resolveBranchHeader(ctx, project.id, branch, submissionBranch);
      const task = createTask(ctx, {
        projectId: project.id,
        kind: body.kind,
        agent: body.agent,
        model: body.model,
        effort: body.effort,
        fast: body.fast,
        serviceTier: body.serviceTier,
        instruction,
        context: { ...(body.context ?? {}), branch: target.branch, branchId: target.branchId, ...(body.context?.time !== undefined && (!version || version === "head") && { version: target.head ?? undefined }), attachments, ...(mediaIds ? { mediaIds } : {}), ...(threadId || aboutCut ? { message: said, asked: said === body.instruction ? undefined : body.instruction } : {}) },
        createdBy: actorFor(user),
      });
      // A pass set to apply when Scarlet finishes waits for a call the editor sends back, instead of applying over it.
      if (changeId && cutIndex !== undefined) {
        const pass = callSentBack(ctx, task);
        // The editor moves on to the next call while Scarlet revises this one: it plays at once too.
        prepareNextDecision(ctx, pass.changeId, pass.index);
      }
      logActivity(ctx, {
        projectId: project.id,
        actor: actorFor(user),
        type: "request.created",
        summary: `${user.name} asked ${agentName(task.agent)}: ${quote(task.context.message ?? body.instruction, 120)}${threadId ? " (follow-up)" : ""}`,
        data: { taskId: task.id, threadId: task.context.threadId },
      });
      if (!note) return { task };
      const dismissed = ctx.repos.notes.put({ ...note, state: "dismissed", convertedToTaskId: task.id, updatedAt: now() });
      ctx.bus.publish({ type: "note.updated", projectId: project.id, note: dismissed });
      return { task, note: dismissed };
    }, "immediate")();
    return c.json(result, 201);
  });

  r.get("/projects/:id/tasks", (c) => {
    const project = requireProjectHeader(ctx, c.req.param("id"));
    const state = c.req.query("state");
    // A skill edit and a learning check only borrow the project to run in. Neither is part of its conversation, and a
    // hand-off's edits are the request's that handed it the work.
    const tasks = ctx.repos.tasks.select("project_id = ? AND kind NOT IN ('skill_edit', 'style_guide_edit', 'learn_from_video', 'learning_check', 'area_check', 'listen_check', 'image_generate', 'instruction_check', 'watch_review_check', 'layer_check', 'batch_summary', 'hand_off', 'broll_make')" + (state ? " AND state = ?" : ""),
      state ? [project.id, TaskState.parse(state)] : [project.id], "created_at DESC");
    // Keep hand-offs with the project so active models show live steps and finished hand-offs stay in progress history.
    // Brief helper checks (listen/watch/image generation) are only needed while running.
    const handOffs = state ? undefined
      : ctx.repos.tasks.select(`project_id = ? AND (kind = 'hand_off' OR
        (kind IN ('listen_check', 'image_generate') AND state IN ('queued', 'claimed', 'running', 'waiting_for_user')))`, [project.id], "created_at");
    const conversation = c.req.query("events") === "conversation"
      ? ctx.repos.taskEvents.conversations([
          ...tasks.filter(t => t.kind !== "transcribe").map(t => t.id),
          ...(handOffs ?? []).filter(t => t.kind === "hand_off").map(t => t.id),
        ])
      : undefined;
    return c.json({ tasks, conversation, ...(handOffs && { handOffs }) });
  });

  r.on("GET", ["/tasks/:taskId", "/projects/:projectId/tasks/:taskId"], async (c) => {
    const id = c.req.param("taskId");
    const task = requireTask(id, c.req.param("projectId"));
    if (c.req.query("wait") === "transcript") {
      // The transcript is saved once it has its words, while the task goes on to align them. A reader waits for the words.
      const readable = (t: Task) => (t.progress?.words?.fraction ?? 0) >= 1;
      if (task.kind === "transcribe" && task.state === "running" && !readable(task) && ctx.transcriptions.has(id)) {
        await waitFor(ctx.bus, "ws", 10_000, e => e.type === "task.updated" && e.task.id === id && (e.task.state !== "running" || readable(e.task)),
          AbortSignal.any([ctx.shutdown, c.req.raw.signal]));
        return c.json({ task: requireTask(id, c.req.param("projectId")), waited: true });
      }
      return c.json({ task });
    }
    const view = c.req.query("events");
    const events = view === "none" ? [] : ctx.repos.taskEvents.list(task.id, view === "conversation" ? "conversation" : "all");
    // A request whose model can't hear is told which model listens for it, if one is signed in (its `listen` tool).
    const listener = listenerFor(ctx, task);
    // And one whose model can't watch video, which model watches for it (its `watch` tool).
    const watcher = watcherFor(ctx, task);
    // And which helper generates or edits images for it (its `image_generate` tool).
    const imageGenerator = imageGeneratorFor(ctx, task);
    // A request is told the kinds of work the editor gave other models, signed in now (its `hand_off` tool).
    const taskModels = handOffTypes(ctx, task).map(({ id, name, description, by }) => ({ id, name, description, by }));
    return c.json({ task, checksTaskAttempts: true, events, ...(listener && { listener }), ...(watcher && { watcher }), ...(imageGenerator && { imageGenerator }), ...(taskModels.length && { taskModels }) });
  });

  // Called by agent hosts before each run. workDir is the task artifact directory on the host; timeLimit is the run's
  // limit in minutes; shell=0 is for a run its host relaunched without its harness's shell (Codex where Windows has no
  // MXC sandbox), whose prompt mustn't say it has one.
  r.on("GET", ["/tasks/:taskId/prompt", "/projects/:projectId/tasks/:taskId/prompt"], async (c) => {
    const { workDir, fresh, timeLimit, shell } = z.object({ workDir: z.string().max(4096).regex(/^[^\r\n]*$/).optional(), fresh: z.enum(["1", "true"]).optional(),
      timeLimit: z.coerce.number().int().positive().max(24 * 60).optional(), shell: z.enum(["0", "false"]).optional() })
      .parse({ workDir: c.req.query("workDir") || undefined, fresh: c.req.query("fresh") || undefined, timeLimit: c.req.query("timeLimit") || undefined,
        shell: c.req.query("shell") || undefined });
    const task = requireTask(c.req.param("taskId"), c.req.param("projectId"));
    if (task.kind === "watch_review_check") await warmWatchReviewChecks(ctx, task);
    return c.json(await hostTaskPrompt(ctx, task, { workDir, fresh: !!fresh, timeLimitMinutes: timeLimit, ...(shell && { shell: false }) }));
  });

  // `withdrawn`: the editor took the request back with ⌘Z, and nothing is learned from its words. Stop this edit sends
  // no such word: the request ends and what the editor said stands.
  r.on("POST", ["/tasks/:taskId/cancel", "/projects/:projectId/tasks/:taskId/cancel"], (c) => {
    return c.json(ctx.db.transaction(() => {
      let task = requireTask(c.req.param("taskId"), c.req.param("projectId"));
      const queuedOnly = c.req.query("queuedOnly") === "1";
      if (queuedOnly && !FINISHED_TASK.has(task.state) && (task.state !== "queued" || task.startedAt || (task.resumeRootId && !task.resumesAfterProjectStop))) {
        throw conflict("already_started", "Scarlet has already started on this request.");
      }
      // A connection drop can put the run back in line while Stop is on its way.
      // Follow only its automatic reconnect, never a retry the editor started later.
      while (!queuedOnly && task.state === "failed" && task.retryTaskId) {
        const next = ctx.repos.tasks.get(task.retryTaskId);
        if (next?.projectId !== task.projectId || next.resumeRootId !== (task.resumeRootId ?? task.id) ||
            next.reconnects !== (task.reconnects ?? 0) + 1) break;
        task = next;
      }
      return { task: cancelTask(ctx, task, { withdrawn: c.req.query("withdrawn") === "1" }) };
    }, "immediate")());
  });

  // The editor is changing the words of a request still waiting its turn: it doesn't start until they're saved.
  r.post("/tasks/:taskId/hold", async (c) => {
    const { on } = await jsonBody(c, z.object({ on: z.boolean() }));
    return c.json(ctx.db.transaction(() => ({ task: holdForRewording(ctx, requireTask(c.req.param("taskId")), on) }), "immediate")());
  });

  // The editor starts a request the calls of a dialogue pass hold back, without making those calls first.
  r.on("POST", ["/tasks/:taskId/start-now", "/projects/:projectId/tasks/:taskId/start-now"], (c) => {
    return c.json(ctx.db.transaction(() => ({
      task: startBeforeCalls(ctx, c.var.user, requireTask(c.req.param("taskId"), c.req.param("projectId"))),
    }), "immediate")());
  });

  r.on("POST", ["/tasks/:taskId/reword", "/projects/:projectId/tasks/:taskId/reword"], async (c) => {
    const { text, skillIds, styleGuideIds } = await jsonBody(c, RewordTaskRequest);
    return c.json(ctx.db.transaction(() => ({
      task: rewordTask(ctx, c.var.user, requireTask(c.req.param("taskId"), c.req.param("projectId")), text, skillIds, styleGuideIds),
    }), "immediate")());
  });

  r.on("POST", ["/tasks/:taskId/retry", "/projects/:projectId/tasks/:taskId/retry"], async (c) =>
    c.json({ task: retryTask(ctx, c.req.param("taskId"), await jsonBody(c, RunChoice), c.req.param("projectId")) }));

  r.on("POST", ["/tasks/:taskId/continue-when-ready", "/projects/:projectId/tasks/:taskId/continue-when-ready"], async (c) => {
    const { on } = await jsonBody(c, z.object({ on: z.boolean() }));
    return c.json(continueWhenReady(ctx, c.req.param("taskId"), on, c.req.param("projectId")));
  });

  r.post("/tasks/:taskId/answer", async (c) => {
    const body = await jsonBody(c, RunChoice.extend({
      expectedQuestion: ExpectedQuestion.optional(),
      text: z.string().trim().max(8000).default(""),
      skillIds: z.array(z.string().min(1)).optional(),
      attachments: z.array(TaskAttachment).max(20).optional(),
      mediaIds: z.array(Id).max(20).optional(),
      pictureMarks: PictureMarks.optional(),
    }).refine(
      b => b.text.length > 0 || (b.attachments?.length ?? 0) > 0 || (b.mediaIds?.length ?? 0) > 0,
      { message: "Write an answer or attach a file.", path: ["text"] },
    ));
    if (body.agent === "api") throw badRequest("agent_unavailable", "Choose Claude, Codex or Gemini to run this request.");
    // Files and project media sent with an answer are kept with the request as its own are, so the run is told of them the same way.
    const answering = (body.attachments?.length || body.mediaIds?.length) ? requireTask(c.req.param("taskId")) : undefined;
    let attached: TaskAttachment[] | undefined;
    if (answering && body.attachments?.length) {
      if (isStyleGuideEdit(answering) && answering.context.styleGuideId) {
        const found = await Promise.all(body.attachments.map(a => findStyleGuideAsset(ctx, answering.context.styleGuideId!, a.id)));
        const missing = body.attachments.filter((_, i) => !found[i]);
        if (missing.length) throw badRequest("unknown_attachment", `${missing.map(a => quote(a.name)).join(", ")} isn't attached to this style.`);
        attached = found.map((f, i) => ({ id: f!.asset.id, name: f!.asset.name, size: f!.asset.size, ...(body.attachments![i]!.mime || f!.asset.mime ? { mime: body.attachments![i]!.mime ?? f!.asset.mime } : {}) }));
      } else {
        attached = await checkAttachments(ctx, answering.projectId, body.attachments);
      }
    }
    const referencedMediaIds = answering && body.mediaIds?.length ? checkMediaIds(answering.projectId, body.mediaIds) : undefined;
    if (body.pictureMarks && !attached?.some(a => a.id === body.pictureMarks!.attachmentId)) {
      throw badRequest("unknown_attachment", "The marked frame's picture isn't attached to this message. Mark the frame again.");
    }
    // The answer, any model switch, the requeue and its activity entry land together, after the state check.
    const updated = ctx.db.transaction(() => {
      const task = requireTask(c.req.param("taskId"));
      // Only the editor answers here, so these read as the chat does. Events from a host keep the engine's own wording.
      if (FINISHED_TASK.has(task.state)) throw conflict("task_finished", task.state === "done" ? "This request has already finished." : "This request has already stopped.");
      if (task.state !== "waiting_for_user") throw conflict("no_question", "Scarlet isn’t waiting for an answer any more.");
      if (body.expectedQuestion && !matchesExpectedQuestion(task, body.expectedQuestion)) {
        throw conflict("question_changed", "Scarlet is asking a different question now. Your answer is still in the box.");
      }
      const switched = body.agent !== undefined && (body.agent !== task.agent || body.model !== task.model);
      const tuned = body.agent !== undefined && (switched || body.effort !== task.effort || body.fast !== task.fast || body.serviceTier !== task.serviceTier);
      const prepared: Task = tuned ? {
        ...task,
        agent: body.agent!,
        model: body.model,
        effort: body.effort,
        fast: body.fast,
        serviceTier: body.serviceTier,
      } : { ...task };
      // A saved session has a frozen skill library and only receives the reply text and media references.
      // Rebuild the full request (including prior saves and Q&A) when the editor supplies new instructions or files.
      // Revoke even before the host reports its session id, so a late question callback can't undo this.
      if (switched || attached?.length || body.skillIds?.some(id => !task.context.skillIds?.includes(id))) {
        prepared.session = undefined;
        prepared.sessionWorkspaceId = undefined;
        prepared.sessionRevokedFor = task.startedAt;
      }
      if (fromLinkedComputer()) prepared.context = { ...prepared.context, fromLinkedComputer: true };
      if (body.skillIds?.length) prepared.context = { ...prepared.context, skillIds: [...new Set([...(prepared.context.skillIds ?? []), ...body.skillIds])] };
      if (attached) {
        const kept = prepared.context.attachments ?? [];
        const files = [...kept, ...attached.filter(a => !kept.some(k => k.id === a.id))];
        if (files.length > 20) throw badRequest("too_many_attachments", "This request already has as many files as it can take. Take some off and answer again.");
        // The request's own marked frame stays the one described. A frame marked for the answer is one of its files, with the marks drawn on it.
        prepared.context = { ...prepared.context, attachments: files, ...(body.pictureMarks && !prepared.context.pictureMarks && { pictureMarks: body.pictureMarks }) };
      }
      if (referencedMediaIds) {
        const kept = prepared.context.mediaIds ?? [];
        const merged = [...kept, ...referencedMediaIds.filter(id => !kept.includes(id))];
        if (merged.length > 20) throw badRequest("too_many_attachments", "This request already references as many media assets as it can take.");
        prepared.context = { ...prepared.context, mediaIds: merged };
      }
      const answerText = body.text
        || (attached?.length ? `Attached ${attached.map(a => a.name).join(", ")}.` : "")
        || (referencedMediaIds?.length ? `Referenced ${referencedMediaIds.length} project media ${referencedMediaIds.length === 1 ? "asset" : "assets"}.` : "");
      const data = {
        ...(referencedMediaIds && { mediaIds: referencedMediaIds }),
        ...(attached?.length && { attachmentIds: attached.map(a => a.id) }),
        ...(body.pictureMarks && { pictureMarks: body.pictureMarks }),
      };
      const { task: updated } = appendTaskEvent(ctx, prepared, { type: "answer", text: answerText, ...(Object.keys(data).length && { data }) });
      if (switched) ctx.log(`[task] ${task.id} changed selection on answer`);
      logActivity(ctx, { projectId: task.projectId, actor: actorFor(c.var.user), type: "question.answered", summary: `${c.var.user.name} answered ${agentName(updated.agent)}: ${quote(answerText, 120)}`, data: { taskId: task.id, threadId: task.context.threadId, question: task.question } });
      return updated;
    }, "immediate")();
    return c.json({ task: updated });
  });

  // Called by agent hosts
  r.on("POST", ["/tasks/:taskId/question", "/projects/:projectId/tasks/:taskId/question"], async (c) => {
    const { startedAt, text, sessionId, choices } = await jsonBody(c, z.object({ startedAt: z.string().datetime().optional(), text: z.string().min(1),
      sessionId: z.string().min(1).max(200).nullable().optional(), choices: QuestionChoices.optional() }));
    const waiting = ctx.db.transaction(() => {
      let task = requireTask(c.req.param("taskId"), c.req.param("projectId"));
      // A lost response may be retried by the MCP process or its host, even after an answer and a new claim.
      if (task.startedAt !== startedAt || task.pendingHandOffs) return false;
      if (task.state === "claimed" || task.state === "running") task = appendTaskEvent(ctx, task, { type: "question", text, ...(choices && { data: { choices } }) }).task;
      // The host may hand the question over before the MCP process does, without the answers it offers: they join it.
      else if (choices && task.state === "waiting_for_user" && task.question === text && !task.questionChoices) task = saveTask(ctx, { ...task, questionChoices: questionChoicesOf({ choices }) });
      const waiting = task.state === "waiting_for_user";
      // Only the host knows the CLI session that asked; the MCP server's copy leaves it alone.
      // An answer may already have re-queued this claim, and may have switched models: that attempt's session is not kept.
      if (sessionId !== undefined && (waiting || task.state === "queued") && (!startedAt || task.sessionRevokedFor !== startedAt) && task.session?.id !== (sessionId ?? undefined)) {
        saveTask(ctx, { ...task, session: sessionId ? { agent: task.agent, id: sessionId } : undefined });
      }
      return waiting;
    }, "immediate")();
    return c.json({ waiting });
  });

  r.on("POST", ["/tasks/:taskId/events", "/projects/:projectId/tasks/:taskId/events"], async (c) => {
    const { startedAt, ...body } = await jsonBody(c, TaskEvent.extend({ startedAt: z.string().datetime().optional() }));
    // An event can change the task's state; write both against the task as it is now.
    ctx.db.transaction(() => {
      const task = requireTask(c.req.param("taskId"), c.req.param("projectId"));
      requireActiveAttempt(ctx, requestAttempt(c.req.raw) ?? { taskId: task.id, startedAt }, task.projectId, task.id);
      // Live compaction notices drive the 1-line status while only a finished compaction is written to the engine log.
      // None of them enter the conversation view.
      if (body.type === "log" && body.data?.kind === "compaction") {
        if (typeof body.data.active !== "boolean") ctx.log(compactionLine(task, body.data));
        appendTaskEvent(ctx, task, body);
        return;
      }
      appendTaskEvent(ctx, task, body);
    }, "immediate")();
    return c.json({});
  });

  // Diagnostics can arrive after the tool asked a question or the host ended its claim. Match the
  // claim identity without reopening the task or writing a conversation event.
  r.post("/projects/:projectId/tasks/:taskId/tool-diagnostic", async c => {
    const body = await jsonBody(c, ToolDiagnostic, 1024);
    const task = requireTask(c.req.param("taskId"), c.req.param("projectId"));
    const attempt = requestAttempt(c.req.raw);
    if (!attempt?.startedAt || attempt.taskId !== task.id || attempt.startedAt !== task.startedAt) return c.body(null, 204);
    ctx.log(`[mcp] tool-finished task=${task.id} attempt=${attempt.startedAt} tool=${body.tool} outcome=${body.outcome} elapsedMs=${body.elapsedMs} evidenceMisses=${body.evidenceMisses}` +
      (body.resultChars === undefined ? "" : ` resultChars=${body.resultChars}`) + (body.resultMedia ? ` resultMedia=${body.resultMedia}` : ""));
    return c.body(null, 204);
  });

  // Reported once per run, whatever its outcome, so pauses for a question and failures still count.
  r.on("POST", ["/tasks/:taskId/usage", "/projects/:projectId/tasks/:taskId/usage"], async (c) => {
    const { startedAt, ...usage } = await jsonBody(c, RecordTaskUsageRequest);
    const task = requireTask(c.req.param("taskId"), c.req.param("projectId"));
    // A report is one claim's total so far, and the claim is how a later report replaces it. Without one, each snapshot
    // of a run was counted beside the others as a run of its own.
    if (!startedAt) throw badRequest("missing_claim", "Send startedAt, the start of the claim these tokens were used in.");
    if (startedAt !== task.startedAt && !ctx.repos.usage.reported(task.id, startedAt)) {
      throw conflict("unknown_claim", "These tokens name no claim of this task.");
    }
    ctx.repos.usage.record(task, usage, startedAt);
    // A run reports its totals as it goes. Each report is logged, so the log shows how its context grew between the
    // tool results around it: a pass that read 53.7 million cached tokens left one total and no way to say on what (2026-11-16).
    ctx.log(`[task] usage task=${task.id} input=${usage.inputTokens} cacheRead=${usage.cacheReadTokens} ` +
      `cacheWrite=${usage.cacheWriteTokens} output=${usage.outputTokens} reasoning=${usage.reasoningTokens}`);
    ctx.bus.publish({ type: "task.usage", projectId: task.projectId, taskId: task.id, usage: ctx.repos.usage.taskTotals(task.id) });
    // A hand-off's tokens count on the request that handed it the work, which is the one the chat shows.
    const asker = isHandOff(task) ? task.context.checksTaskId : undefined;
    if (asker) ctx.bus.publish({ type: "task.usage", projectId: task.projectId, taskId: asker, usage: ctx.repos.usage.taskTotals(asker) });
    return c.json({});
  });

  r.get("/projects/:id/usage", (c) => {
    const project = requireProjectHeader(ctx, c.req.param("id"));
    return c.json(ctx.repos.usage.summary(usageGroupBy(c.req.query("by"), "thread"), project.id));
  });

  r.get("/usage", (c) => {
    const by = usageGroupBy(c.req.query("by"), "project");
    const includeRuns = by === "project" && c.req.query("includeRuns") === "1";
    if (by === "project" && c.req.query("report") === "1") return c.json(ctx.repos.usage.report(includeRuns));
    const summary = ctx.repos.usage.summary(by);
    if (includeRuns) return c.json({ ...summary, ...ctx.repos.usage.entries() });
    return c.json(summary);
  });

  r.post("/projects/:projectId/tasks/:taskId/repeat-audit", async c => {
    const task = requireTask(c.req.param("taskId"), c.req.param("projectId"));
    const body = await jsonBody(c, RepeatAuditRequest);
    requireActiveAttempt(ctx, requestAttempt(c.req.raw) ?? { taskId: task.id, startedAt: body.startedAt }, task.projectId, task.id);
    return c.json(await readPassRepeats(ctx, task, body, c.req.raw.signal));
  });

  // What quitting would stop, in every project out of the trash: the desktop app asks before it closes on any of it.
  r.get("/under-way", (c) => {
    const count = (sql: string) => (ctx.db.prepare(sql).get() as { n: number }).n;
    const live = "project_id IN (SELECT id FROM projects WHERE deleted_at IS NULL)";
    const requests = `kind IN ${PROJECT_EDIT_KINDS} AND project_id IN (SELECT id FROM projects WHERE deleted_at IS NULL AND editing_paused = 0)`;
    // Quitting stops a skill Scarlet writes or revises too, and it carries on at the next launch as a request does.
    // A learning check isn't run again, and the request it reads is counted already.
    const runs = `kind IN ('edit','note','revise','skill_edit','style_guide_edit','learn_from_video','skill_from_change') AND ${live}`;
    // A request held for Continue, an answer or calls will wait for the editor after a quit too.
    const queued = ctx.repos.tasks.select(`state = 'queued' AND ${requests}`).filter(task => !task.heldAfterFailures);
    let waiting = 0;
    for (const projectId of new Set(queued.map(t => t.projectId))) {
      const tasks = ctx.repos.tasks.select("project_id = ?", [projectId], "created_at, rowid");
      const changes = ctx.repos.changes.select("project_id = ?", [projectId]);
      const wait = queueWaits(tasks, changes, projectSpotMapper(ctx, projectId));
      waiting += queued.filter(t => t.projectId === projectId && !["question", "review"].includes(wait(t)?.kind ?? "")).length;
    }
    // An export that has rendered and is still being saved to its file is one too: its owner lets go once it is saved.
    // An active YouTube upload (rendering or uploading chunks) also resumes automatically across restart.
    return c.json({
      edits: count(`SELECT count(*) AS n FROM tasks WHERE ${runs} AND state IN ('claimed','running')`),
      queued: waiting,
      exports: count(`SELECT count(*) AS n FROM renders WHERE ${live} AND state IN ('queued','running','done') AND json_extract(json, '$.export.owner') IS NOT NULL`)
        + count(`SELECT count(*) AS n FROM youtube_uploads WHERE ${live} AND state IN ('queued','rendering','uploading')`),
    });
  });

  r.post("/tasks/:taskId/complete", async (c) => {
    const body = await jsonBody(c, CompleteTaskRequest);
    const id = c.req.param("taskId");
    if (body.state === "cancelled" && body.interrupted) return c.json({ task: interruptTask(ctx, id, body.ifStartedAt, !body.engineLost) });
    const candidate = body.state === "done" ? requireTask(id) : undefined;
    const prepared = candidate?.kind === "watch_review_check" && !FINISHED_TASK.has(candidate.state)
      && (!body.ifStartedAt || candidate.startedAt === body.ifStartedAt)
      ? await prepareWatchCompletion(ctx, candidate, body.summary) : undefined;
    const updated = ctx.db.transaction(() => {
      const task = requireTask(id);
      if (body.ifStartedAt && (task.startedAt !== body.ifStartedAt || !["claimed", "running"].includes(task.state))) return task;
      return finishRun(ctx, task, body, currentProjection(ctx, prepared));
    }, "immediate")();
    return c.json({ task: updated });
  });

  return r;
}
