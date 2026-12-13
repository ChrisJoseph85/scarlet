import { nativePictureKey } from "@scarlet/render";
import { conflict, notFound } from "../errors.js";
import { nameCutRowsByWords } from "../services/cutRowWords.js";
import { readReview } from "../services/reviewProjection.js";
import { reviewForList } from "../services/reviewOnLatest.js";
import { cancelTask } from "../services/tasks.js";
import { resumeImportsInBackground } from "../services/ingest.js";
import { annotateMissingMedia, withAvailablePoster } from "../services/mediaPath.js";
import { holdTranscriptions } from "../services/transcription.js";
import { recoverSourcePreviews } from "../services/sourcePreviews.js";
import { withActivity } from "../services/projectActivity.js";
import { withProjectSizes } from "../services/projectSize.js";
import { prepareWorkspaceGraphics } from "../services/graphicArchive.js";
import { holdProjectEditing, resumeProjectEditing, resumeProjectTranscriptions } from "../services/taskRecovery.js";
import { Hono } from "hono";
import { z } from "zod/v3";
import { EditActionRequest, EditReviewRequest, RunChoice, listForThread, THREADS_PER_EDIT_REQUEST, threadTimelineSteps, type EditRef, type Thread, type KeptCallRanges, type ThreadEdit, threadRevision, ThreadDisposition, CreateProjectRequest, UpdateProjectRequest, WorkspaceEditSection, type ProjectDetail } from "@scarlet/shared";
import { awaitingVideoFormat } from "../services/filesOnTheWay.js";
import { createProject, hasInitialTimeline } from "@scarlet/timeline";
import type { AppEnv } from "../auth.js";
import { PEER_HEADER, peerMediaValue } from "../devices/origin.js";
import { linkedDevices } from "../devices/links.js";
import type { Ctx } from "../context.js";
import { resolveTimeline, reviewTimelines } from "../services/timeline.js";
import { branchForAttempt, publishBranches, resolveBranchHeader, resolveBranchProject, saveBranchSettings } from "../services/branches.js";
import { requestAttempt, requireProjectLocalPauseTarget } from "../services/taskAttempt.js";
import { createSampleProject } from "../services/sampleProject.js";
import { jsonBody, optionalNumberParam, requireProject, requireProjectHeader } from "./util.js";
import { actorFor, logActivity, quote } from "../services/activity.js";
import { computeWorkspaceState, performEditAction } from "../services/workspaceState.js";

export function projectRoutes(ctx: Ctx) {
  const r = new Hono<AppEnv>();

  r.post("/projects/:id/edit-reviews", async c => {
    const review = await jsonBody(c, EditReviewRequest, 1024);
    const projectId = c.req.param("id");
    if (ctx.telemetry.active) {
      const change = ctx.db.prepare("SELECT 1 FROM changes WHERE project_id = ? AND id = ?").get(projectId, review.changeId);
      if (!change) throw notFound("reviewed edit");
      ctx.telemetry.recordEditReview(projectId, review);
    }
    return c.body(null, 204);
  });

  r.get("/projects", async (c) => {
    const summaries = await withProjectSizes(ctx, await withActivity(ctx, await ctx.repos.projects.librarySummaries()), "library");
    return c.json({ projects: await Promise.all(summaries.map(summary => withAvailablePoster(ctx, summary))) });
  });

  r.post("/projects", async (c) => {
    const body = await jsonBody(c, CreateProjectRequest);
    const project = ctx.repos.projects.insert(createProject(body.name, body.settings, body.chatModel), !!body.settings && Object.keys(body.settings).length > 0);
    ctx.paths.ensureProject(project.id);
    ctx.bus.publish({ type: "project.updated", projectId: project.id, project });
    return c.json({ project }, 201);
  });

  r.post("/projects/sample", async (c) => {
    const { chatModel } = await jsonBody(c, CreateProjectRequest.pick({ chatModel: true }));
    const project = await createSampleProject(ctx, c.get("user"), chatModel);
    return c.json({ project }, 201);
  });

  r.post("/projects/:id/stop-editing", async c => {
    const body = await jsonBody(c, z.object({ exceptTaskId: z.string().min(1).optional() }));
    return c.json(holdProjectEditing(ctx, c.req.param("id"), body));
  });

  r.post("/projects/:id/resume-editing", async c => c.json(resumeProjectEditing(ctx, c.req.param("id"), await jsonBody(c, RunChoice))));

  r.get("/projects/:id/workspace-state", async c => {
    const id = c.req.param("id");
    const callerBranch = branchForAttempt(ctx, id, requestAttempt(c.req.raw));
    const branch = c.req.query("branch") || undefined;
    const rawSection = c.req.query("section");
    const section = rawSection ? WorkspaceEditSection.parse(rawSection) : undefined;
    const summaryOnly = c.req.query("summary") === "1" || c.req.query("summary") === "true";
    const rawInclude = c.req.query("include");
    const include = rawInclude
      ? new Set(rawInclude.split(",").map(s => s.trim()).filter((s): s is "edits" | "tasks" | "handOffs" =>
        s === "edits" || s === "tasks" || s === "handOffs"))
      : undefined;
    const query = c.req.query("query") || undefined;
    const from = optionalNumberParam(c.req.query("from"), "from");
    const to = optionalNumberParam(c.req.query("to"), "to");
    const limit = optionalNumberParam(c.req.query("limit"), "limit");
    const offset = optionalNumberParam(c.req.query("offset"), "offset");
    const taskState = c.req.query("taskState") || undefined;

    const project = requireProjectHeader(ctx, id);
    const annotatedMedia = await annotateMissingMedia(ctx, project.id, ctx.repos.projects.listMedia(project.id));
    const missingMediaIds = new Set(annotatedMedia.filter(m => m.missing).map(m => m.id));

    return c.json(computeWorkspaceState(ctx, project.id, {
      branch,
      callerBranch,
      section,
      summaryOnly,
      include,
      query,
      from,
      to,
      limit,
      offset,
      taskState,
      missingMediaIds,
    }));
  });

  r.post("/projects/:id/edits/action", async c => {
    const id = c.req.param("id");
    const body = await jsonBody(c, EditActionRequest);
    const attempt = requestAttempt(c.req.raw);
    return c.json(await performEditAction(ctx, c.var.user, id, body, { callerBranch: branchForAttempt(ctx, id, attempt), attempt }));
  });

  r.get("/projects/:id", async (c) => {
    const id = c.req.param("id");
    const view = c.req.query("view");
    const branch = branchForAttempt(ctx, id, requestAttempt(c.req.raw));
    if (view === "header") {
      const { head, settings } = resolveBranchHeader(ctx, id, branch);
      return c.json({ project: { id, head, settings } });
    }
    if (view === "project") {
      const project = resolveBranchProject(ctx, id, branch);
      return c.json({ project: { ...project, media: await annotateMissingMedia(ctx, id, project.media) } });
    }
    if (view === "workspace") {
      const snapshot = ctx.db.transaction(() => {
        const header = resolveBranchHeader(ctx, id, branch);
        const project = { ...header, media: ctx.repos.projects.listMedia(id) };
        const timeline = project.head ? ctx.repos.versions.timelineJson(id, project.head) : "null";
        if (timeline === null) throw notFound(`version ${project.head}`);
        return { project, timeline };
      })();
      prepareWorkspaceGraphics(ctx, id, snapshot.project.media, snapshot.timeline);
      const project = { ...snapshot.project, media: await annotateMissingMedia(ctx, id, snapshot.project.media, { retryMissing: true }) };
      // This fast path sends the saved timeline directly and bypasses the normal JSON responder.
      const shown = JSON.stringify(project, c.req.header(PEER_HEADER) === "1" ? peerMediaValue : undefined);
      // The first drag can land before any playback response arrives. An older or
      // software-only engine keeps the original section protocol.
      const windows = process.platform === "darwin" && nativePictureKey("", { hwaccel: ctx.settings().render.hwaccel });
      return c.body(`{"project":${shown},"timeline":${snapshot.timeline}${windows ? ',"playbackWindows":true' : ""}}`, 200, { "Content-Type": "application/json" });
    }
    const project = resolveBranchProject(ctx, id, branch);
    const annotated = { ...project, media: await annotateMissingMedia(ctx, id, project.media) };
    const [sized] = await withProjectSizes(ctx, [ctx.repos.projects.summaries(project.id)[0]!]);
    const detail: ProjectDetail = {
      project: annotated,
      summary: await withAvailablePoster(ctx, sized!),
      timeline: project.head ? resolveTimeline(ctx, project, "head") : null,
    };
    return c.json(detail);
  });

  function projectThread(projectId: string, id: string) {
    const thread = ctx.repos.projects.threads(projectId).find(t => t.id === id);
    if (!thread) throw notFound("thread");
    return thread;
  }

  /** Read the project's history once for every requested thread, then project each list on its own turn so
   * playback and frame requests run between long histories. A list that fails to project fails alone. */
  const projections = new WeakMap<Thread, { version: string; fps: number; edits: ThreadEdit[]; calls: KeptCallRanges }>();
  async function editLists(projectId: string, ids: string[], before?: "list" | EditRef) {
    const { project, threads, projectChanges, head, links, media } = ctx.db.transaction(() => {
      const project = requireProjectHeader(ctx, projectId);
      const wanted = new Set(ids);
      const allThreads = ctx.repos.projects.threads(projectId);
      const threads = allThreads.filter(thread => wanted.has(thread.id));
      const projectChanges = allThreads.flatMap(thread => thread.changes);
      const head = project.head ? ctx.repos.versions.get(projectId, project.head)?.timeline : undefined;
      return { project, threads, projectChanges, head, links: head ? ctx.repos.versions.links(projectId) : [], media: head ? ctx.repos.projects.listMedia(projectId) : [] };
    })();
    // Saved versions are immutable, so reading them after the snapshot sees the same history.
    const read = reviewTimelines(ctx, projectId, head);
    const lists: [string, ThreadEdit[]][] = [];
    const keptCalls: [string, KeptCallRanges][] = [];
    const failed: [string, Error][] = [];
    for (const [i, thread] of threads.entries()) {
      if (i) await new Promise(resolve => setImmediate(resolve));
      try {
        if (!head) { lists.push([thread.id, []]); continue; }
        const fps = project.settings.fps;
        // ProjectsRepo shares a Thread only until the project's review revision changes. Keep its small
        // row list, never the decoded timelines, so opening a cut can reuse the projection just displayed.
        let projected = projections.get(thread);
        if (!projected || projected.version !== head.version || projected.fps !== fps) {
          const calls: KeptCallRanges = {};
          const edits = await readReview(threadTimelineSteps(thread, head, links, read, fps, media, projectChanges, calls));
          projected = { version: head.version, fps, edits, calls };
          projections.set(thread, projected);
        }
        const { edits, calls } = projected;
        lists.push([thread.id, reviewForList(ctx, projectId, head, fps, nameCutRowsByWords(ctx, projectId, edits, read), read, before)]);
        if (Object.keys(calls).length) keptCalls.push([thread.id, calls]);
      } catch (error) {
        failed.push([thread.id, error instanceof Error ? error : new Error(String(error))]);
      }
    }
    return { version: project.head, lists: Object.fromEntries(lists), keptCalls: Object.fromEntries(keptCalls), failed: new Map(failed) };
  }

  r.get("/projects/:id/threads/:threadId/edits", async c => {
    const id = c.req.param("threadId");
    const changeId = c.req.query("changeId");
    const spot = optionalNumberParam(c.req.query("spot"), "spot");
    const before = changeId && spot !== undefined ? { changeId, spot } : c.req.query("before") === "list" ? "list" : undefined;
    const result = await editLists(c.req.param("id"), [id], before);
    const error = result.failed.get(id);
    if (error) throw error;
    const list = listForThread(result, id);
    if (!list) throw notFound("thread");
    return c.json(list);
  });

  r.post("/projects/:id/thread-edits", async c => {
    const { threads, before } = await jsonBody(c, z.object({ threads: z.array(z.string()).min(1).max(THREADS_PER_EDIT_REQUEST), before: z.literal("list").optional() }));
    const { version, lists, keptCalls, failed } = await editLists(c.req.param("id"), threads, before);
    for (const [id, error] of failed) ctx.log(`[error] edit list for thread ${id}: ${error.stack ?? error.message}`);
    return c.json({ version, lists, ...(Object.keys(keptCalls).length && { keptCalls }), ...(failed.size > 0 && { failed: Object.fromEntries([...failed].map(([id, error]) => [id, error.message || "internal error"])) }) });
  });

  r.post("/projects/:id/threads/:threadId/disposition", async c => {
    const { done, revision } = await jsonBody(c, ThreadDisposition);
    const result = ctx.db.transaction(() => {
      const project = requireProjectHeader(ctx, c.req.param("id"));
      const thread = projectThread(project.id, c.req.param("threadId"));
      if (threadRevision(thread) !== revision || (done && (thread.active || thread.question || thread.status === "working")))
        throw conflict("thread_changed", "This thread is still changing. Try again when Scarlet finishes.");
      const completed = { ...project.completedThreads };
      if (done) completed[thread.id] = revision;
      else delete completed[thread.id];
      ctx.repos.projects.saveCompletedThreads(project.id, completed);
      const saved = requireProject(ctx, project.id);
      ctx.bus.publish({ type: "project.updated", projectId: project.id, project: saved });
      return { completedThreads: completed, project: saved };
    }, "immediate")();
    return c.json(result);
  });

  r.patch("/projects/:id", async (c) => {
    const { expectedFormat, ...body } = await jsonBody(c, UpdateProjectRequest);
    const project = ctx.db.transaction(() => {
      const previous = requireProjectHeader(ctx, c.req.param("id"));
      const caller = requireProjectLocalPauseTarget(ctx, requestAttempt(c.req.raw), previous.id);
      const target = caller
        ? resolveBranchHeader(ctx, previous.id, caller.context.branch, caller.context.branchId)
        : previous;
      const background = target.branch !== previous.branch;
      if (expectedFormat) {
        const sameHead = previous.head === expectedFormat.head || (expectedFormat.head === null && hasInitialTimeline(previous));
        if (ctx.repos.projects.formatSet(previous.id, true) || awaitingVideoFormat(ctx, previous.id) || !sameHead || JSON.stringify(previous.settings) !== JSON.stringify(expectedFormat.settings))
          return requireProject(ctx, previous.id);
      }
      // Project-wide fields still belong to the library entry. Format belongs to the request's mix,
      // even if the editor switched to another mix while the request was running.
      if (background && body.settings) saveBranchSettings(ctx, previous.id, target.branch!, target.settings, body.settings, false);
      const updated = ctx.repos.projects.update(previous.id, background ? { ...body, settings: undefined } : body);
      if (body.settings && caller) publishBranches(ctx, previous.id);
      ctx.bus.publish({ type: "project.updated", projectId: updated.id, project: updated });
      if (body.mediaPaused !== undefined && body.mediaPaused !== previous.mediaPaused) ctx.db.afterCommit(() => {
        if (body.mediaPaused) {
          ctx.stopMedia(updated.id);
          ctx.renders.stopProject(updated.id, true);
          holdTranscriptions(ctx, updated.id);
        } else {
          recoverSourcePreviews(ctx, updated.id);
          resumeProjectTranscriptions(ctx, updated.id);
        }
      });
      // Unpaused or unarchived: its imports go on. Ones still held by a pause stay held.
      if ((previous.mediaPaused && !updated.mediaPaused) || (previous.archived && !updated.archived)) {
        ctx.db.afterCommit(() => {
          resumeImportsInBackground(ctx, updated.id);
          if (previous.archived && !updated.archived && !updated.mediaPaused) {
            recoverSourcePreviews(ctx, updated.id);
            resumeProjectTranscriptions(ctx, updated.id);
          }
        });
      }
      const what = [
        body.name && body.name !== previous.name ? `renamed it to ${quote(body.name)}` : null,
        body.settings ? "changed the video settings" : null,
        body.archived === undefined ? null : body.archived ? "archived the project" : "unarchived the project",
      ].filter(Boolean);
      if (what.length) logActivity(ctx, { projectId: previous.id, actor: actorFor(c.var.user), type: "project.updated", summary: `${c.var.user.name} ${what.join(", ")}`, data: body });
      return background ? resolveBranchProject(ctx, previous.id, target.branch) : updated;
    }, "immediate")();
    return c.json({ project });
  });

  // Deleting moves the project to the trash; it is purged for good after 30 days.
  r.delete("/projects/:id", (c) => {
    // Trashing, its cancellations and its activity entries commit together.
    ctx.db.transaction(() => {
      const project = requireProjectHeader(ctx, c.req.param("id"));
      ctx.repos.projects.softDelete(project.id);
      // Abort listeners run synchronously and may write; let them see the committed trash.
      ctx.db.afterCommit(() => {
        ctx.stopMedia(project.id, true);
        ctx.renders.stopProject(project.id);
        const links = linkedDevices(ctx);
        links?.moves.cancelProject(project.id);
        links?.videoRequests.cancelProject(project.id);
      });
      // The project's own requests that haven't started wait for Restore. A skill's edit, or a style guide's, only borrows the project to run
      // in, and no host takes a request in the trash: left waiting there, it would hold its skill or guide until the project came back.
      // A transcription isn't cancelled: that would be final, keeping rough word times or no transcript at all. The
      // project's signal stops it as interrupted instead, and it starts again from its saved chunks after Restore.
      for (const task of ctx.repos.tasks.select(`project_id = ? AND ((state IN ('claimed','running') AND kind <> 'transcribe')
          OR (kind IN ('skill_edit','style_guide_edit','learn_from_video') AND state IN ('queued','waiting_for_user')))`, [project.id])) {
        cancelTask(ctx, task);
      }
      logActivity(ctx, { projectId: project.id, actor: actorFor(c.var.user), type: "project.deleted", summary: `${c.var.user.name} moved the project to the trash` });
      logActivity(ctx, { projectId: null, actor: actorFor(c.var.user), type: "project.deleted", summary: `${c.var.user.name} moved ${quote(project.name)} to the trash`, data: { projectId: project.id } });
    }, "immediate")();
    return c.json({});
  });

  return r;
}
