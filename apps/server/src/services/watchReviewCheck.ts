import { BRIEF_PICTURE_SECONDS, briefPictures, type BriefPicture, type RecordingCut } from "@scarlet/mcp/brief-pictures";
import { stripFrontmatter, type WatchReviewCheckContext } from "@scarlet/mcp/prompt";
import { CLEAR_HEARD_MOST, CLOSING_LEFTOVERS_MOST, editFlagGroup, FLAG_CHECK_MOST, FlagEditRequest, finishReview, inspectSelectedModels, isProjectEditTask, namedTimelineEdits, requestText, threadTimelineSteps, type AgentId, type ClosingLeftover, type Task } from "@scarlet/shared";
import { clipEnd, historyLineage, makeTimeMap, mergeRanges, newId, sourceAt, subtractRanges, timelineDuration, type Marker, type MediaClip, type Project, type Timeline } from "@scarlet/timeline";
import { z } from "zod/v3";
import type { Ctx } from "../context.js";
import { HttpError } from "../errors.js";
import { resolveBranchHeader, resolveBranchProject } from "./branches.js";
import { projectReview, projectedRows, readReview, type ReviewProjection } from "./reviewProjection.js";
import { queueRepairs, REVIEW_HANDLE, type Repairs } from "./reviewRepair.js";
import { flagsForReview } from "./changes/editReviews.js";
import { persistProposal } from "./changes/propose.js";
import { helperAnswer, reviewerFor, watcherFor } from "./listening.js";
import { computerNameForModelStatus, hostsWithOnline, recordHelperUnavailable } from "./modelValidation.js";
import { HEARD_AROUND, versionJoins } from "./joinsHeard.js";
import { cachedPictureCuts, warmTimelinePictureCuts } from "./pictureCuts.js";
import { taskSkillContext } from "./skills.js";
import { resolvePromptStyleGuides } from "./styleGuides.js";
import { requestAnswers, runAttemptIds, runAttempts, runRoot } from "./runAttempts.js";
import { logActivity } from "./activity.js";
import { createTask, saveTask } from "./tasks.js";
import { resolveTimeline, reviewTimelines, reviewTodosSince } from "./timeline.js";
import { taskFailureReason } from "../telemetry/failureReason.js";

const seconds = (n: number) => +n.toFixed(3);

/** Completed edit watch-throughs (not raw-source watches) requested by this run, its earlier attempts, or its hand-offs. */
export function editWatchIdsFor(ctx: Ctx, task: Task): string[] {
  const watches = ctx.repos.tasks.select(
    `project_id = ? AND kind = 'listen_check' AND state = 'done'
      AND json_extract(json, '$.context.checksTaskId') IN (SELECT value FROM json_each(?))`,
    [task.projectId, JSON.stringify(runTaskIds(ctx, task))],
    "created_at ASC, rowid ASC",
  );
  return watches
    .filter(w => Boolean(w.context.watchCheck?.version) && "answer" in helperAnswer(ctx, w))
    .map(w => w.id);
}

/** The hand-offs the request's run made. */
function runHandOffs(ctx: Ctx, task: Task): Task[] {
  const attempts = runAttemptIds(task.projectId, runRoot(task));
  return ctx.repos.tasks.select(
    `project_id = ? AND kind = 'hand_off' AND json_extract(json, '$.context.checksTaskId') IN (${attempts.sql})`,
    [task.projectId, ...attempts.params],
  );
}

/** The ids of every attempt of the request's run and of the hand-offs it made. */
function runTaskIds(ctx: Ctx, task: Task): string[] {
  return [...ctx.repos.tasks.select(runAttempts(task.projectId, runRoot(task)).where, runAttempts(task.projectId, runRoot(task)).params).map(t => t.id),
    ...runHandOffs(ctx, task).map(h => h.id)];
}

/**
 * Where the request's hand-off briefs ask for a graphic by an id none of its styles has, in the brief's own words. A
 * brief asked for `gfx_mb_split`, a layout the style ruled out, half the graphics were made in it, and the final
 * review passed them (2026-12-05).
 */
function askedOffStyle(ctx: Ctx, task: Task, known: ReadonlySet<string>): Array<{ graphic: string; asked: string[] }> {
  const asks = new Map<string, string[]>();
  for (const handOff of runHandOffs(ctx, task)) {
    const sentences = handOff.instruction.split(/(?<=[.;!?])\s+|\n+/).map(s => s.trim()).filter(Boolean);
    for (const id of new Set(handOff.instruction.match(/\bgfx_[A-Za-z0-9_-]+/g) ?? [])) {
      if (known.has(id)) continue;
      const said = asks.get(id) ?? [];
      for (const s of sentences) if (s.includes(id) && said.length < 4 && !said.includes(s)) said.push(s.length > 240 ? `${s.slice(0, 239)}…` : s);
      asks.set(id, said);
    }
  }
  return [...asks].map(([graphic, asked]) => ({ graphic, asked }));
}

/** Delivery events from older hosts, a different version or a different reviewer cannot clear this review. */
function confirmedPlayback(ctx: Ctx, check: Task, version: string) {
  const rows = ctx.db.prepare(`SELECT json_extract(json,'$.data') AS data FROM task_events
    WHERE task_id = ? AND json_extract(json,'$.data.kind') IN ('edit_heard','edit_watched')
      AND json_extract(json,'$.data.confirmed') = 1 AND json_extract(json,'$.data.version') = ?`).all(check.id, version) as { data: string }[];
  return rows.flatMap(row => {
    const { kind, from, to, watched } = JSON.parse(row.data);
    return Number.isFinite(from) && Number.isFinite(to) && from >= 0 && to > from
      ? [{ from: seconds(from), to: seconds(to), heard: kind === "edit_heard", watched: watched === true }] : [];
  });
}

/** Keep separate gaps for picture and sound. Silent or slowed playback cannot cover a listen. */
function reportPlayback(ctx: Ctx, task: Task, version: string, scope: ReturnType<typeof reviewScope>, playback: ReturnType<typeof confirmedPlayback>) {
  if (!scope.length) return;
  const gaps = (channel: "heard" | "watched") => subtractRanges(scope,
    playback.filter(p => p[channel]).map(p => ({ start: p.from, end: p.to })));
  const unheard = gaps("heard"), unwatched = gaps("watched");
  const none = !playback.some(p => (p.heard || p.watched) && scope.some(r => p.from < r.end && p.to > r.start));
  const status = none ? "unverified" : unheard.length || unwatched.length ? "partial" : "complete";
  const reviewPlayback = { version, status, unheard, unwatched } satisfies NonNullable<Task["reviewPlayback"]>;
  saveTask(ctx, { ...task, reviewPlayback });
  if (status !== "complete") logActivity(ctx, {
    projectId: task.projectId, actor: { type: "scarlet", name: "Scarlet" }, type: "request.review_incomplete",
    summary: none ? "Scarlet couldn’t verify playback of this edit." : "Scarlet verified only part of this edit’s playback.",
    data: { taskId: task.id, ...reviewPlayback },
  });
}

/** Whether close listens hold a stretch with a little sound either side, read together. */
export function heardClose(listens: ReadonlyArray<{ from: number; to: number }>, at: { start: number; end: number }, duration: number) {
  let from = Math.max(0, at.start - HEARD_AROUND);
  const to = Math.min(duration, at.end + HEARD_AROUND);
  for (const l of [...listens].sort((a, b) => a.from - b.from)) {
    if (l.from > from) break;
    if (l.to > from) from = l.to;
    if (from >= to) return true;
  }
  return from >= to;
}

/** The changes the request's run saved, its hand-offs' included. */
function runChanges(ctx: Ctx, task: Task) {
  const ids = runTaskIds(ctx, task);
  return ctx.repos.changes.select(`project_id = ? AND json_extract(json, '$.taskId') IN (SELECT value FROM json_each(?))`, [task.projectId, JSON.stringify(ids)]);
}

/** What the pass's closing check left, the latest reading of the run, where it plays on `head`; what a later edit took out is gone. */
function closingLeftOn(ctx: Ctx, task: Task, head: Timeline, fps: number): ClosingLeftover[] {
  // A completed check with no findings supersedes earlier findings too. Break timestamp ties by attempt.
  const attempts = runAttempts(task.projectId, runRoot(task));
  const audit = ctx.repos.tasks.select(attempts.where, attempts.params,
    "json_extract(json, '$.repeatAudit.checkedAt') DESC, created_at DESC, rowid DESC").find(t => t.repeatAudit?.checkedAt)?.repeatAudit;
  if (!audit?.left?.length) return [];
  const read = audit.version === head.version ? head : ctx.repos.versions.get(task.projectId, audit.version)?.timeline;
  if (!read) return [];
  const map = read === head ? undefined : makeTimeMap(read, head, fps);
  return audit.left.flatMap(item => {
    if (!map) return [item];
    const start = map(item.start, "right") ?? map(item.start, "left"), end = map(item.end, "left") ?? map(item.end, "right");
    return start === null || end === null || end < start ? [] : [{ ...item, start: seconds(start), end: seconds(end) }];
  });
}

/** Picture or repeat ids the editing run explicitly kept with a reason during its closing checks. */
function keptClosingIds(ctx: Ctx, task: Task): Set<string> {
  const attempts = runAttempts(task.projectId, runRoot(task));
  const ids = ctx.repos.tasks.select(attempts.where, attempts.params).map(t => t.id);
  if (!ids.length) return new Set();
  const rows = ctx.db.prepare(`SELECT json_extract(json,'$.data') AS data FROM task_events
    WHERE task_id IN (SELECT value FROM json_each(?)) AND json_extract(json,'$.data.kind') = 'repeat_kept'`).all(JSON.stringify(ids)) as { data: string }[];
  const kept = new Set<string>();
  for (const row of rows) {
    const data = JSON.parse(row.data);
    if (Array.isArray(data.ids)) for (const id of data.ids) if (typeof id === "string") kept.add(id);
  }
  return kept;
}

/** Shots on screen for less than this between two others are checked by every final review: about nine frames. */
const QUICK_SWITCH_SECONDS = 0.3;

/** The edit before this request's first applied save on the reviewed branch, including any earlier attempt. */
function beforeRequest(ctx: Ctx, task: Task, head: Timeline) {
  const applied = new Map(runChanges(ctx, task).filter(c => c.state === "approved")
    .map(c => [c.appliedVersion ?? c.toVersion, c.appliedOnto ?? c.fromVersion]));
  const { lineage, undone } = historyLineage(ctx.repos.versions.links(task.projectId), head.version);
  // Lineage walks from the head back to the first version.
  const first = [...lineage].findLast(v => applied.has(v) && !undone.has(v));
  const version = first && applied.get(first);
  return version ? ctx.repos.versions.get(task.projectId, version)?.timeline : undefined;
}

/** Identify the actual shots and their source frames at both boundaries. Moving the sequence as a whole
 * leaves it unchanged, while another use of the same recording or a new cut next to it is a different flash. */
function flashIdentity(timeline: Timeline, map?: ReturnType<typeof makeTimeMap>) {
  const clips = new Map(timeline.tracks.flatMap(t => t.clips.map(c => [c.id, c] as const)));
  const frame = (ids: string[], at: number) => ids.map(id => {
    const clip = clips.get(id);
    return clip?.kind === "media" ? [clip.mediaId, seconds(sourceAt(clip, at))] : id;
  });
  return (b: BriefPicture) => {
    const middle = (b.from + b.to) / 2;
    const at = map ? map(middle) : middle;
    return JSON.stringify([at === null ? null : seconds(at), b.seconds, b.throughFade,
      frame(b.before, b.from), frame(b.shows, b.from), frame(b.shows, b.to), frame(b.after, b.to)]);
  };
}

/**
 * Brief pictures / quick scene switches measured directly on `head` within `scope`, including any recording scene
 * cuts already cached on disk. Catches 1–2 frame flashes, brief camera glimpses, fade dips, and quick scene switches
 * on every finished edit request even when `dialogue_check_repeats` never ran.
 */
function briefPictureLeftovers(
  ctx: Ctx,
  task: Task,
  project: Project,
  head: Timeline,
  scope: ReadonlyArray<{ start: number; end: number }>,
  existingLeft: readonly ClosingLeftover[],
) {
  const direct: ClosingLeftover[] = [], leads: ClosingLeftover[] = [];
  if (!scope.length) return { direct, leads };
  const usedVideo = new Set(head.tracks.flatMap(t => t.kind === "video" && !t.hidden
    ? t.clips.flatMap(c => c.kind === "media" && c.enabled !== false ? [c.mediaId] : []) : []));
  const cutsMap = new Map<string, readonly RecordingCut[]>();
  for (const asset of project.media) {
    if (asset.kind !== "video" || !usedVideo.has(asset.id)) continue;
    const cached = cachedPictureCuts(ctx, { ...asset, projectId: project.id });
    if (cached?.length) cutsMap.set(asset.id, cached);
  }
  const measure = (tl: Timeline) => briefPictures(tl, project.media, project.settings, BRIEF_PICTURE_SECONDS, cutsMap.size ? cutsMap : undefined);
  const found = measure(head);
  if (!found.length) return { direct, leads };
  const clips = new Map(head.tracks.flatMap(t => t.clips.filter((c): c is MediaClip => c.kind === "media").map(c => [c.id, c] as const)));
  // The picture check already limits graphic-to-graphic fades. Even a second of bare footage
  // between them can interrupt the sequence. Keep the shorter flash limit for ordinary shots.
  const graphics = new Map(project.media.filter(m => m.kind === "graphic").map(m => [m.id, m.name]));
  const graphicFades = new Map<BriefPicture, string>();
  for (const b of found) {
    if (!b.throughFade) continue;
    const name = (ids: string[]) => {
      const clip = clips.get(ids.find(id => !b.shows.includes(id)) ?? "");
      const title = clip && graphics.get(clip.mediaId)?.replace(/\.(mov|mp4|webm|png)$/i, "");
      // Keep both names within the 120-character review note.
      return title && title.length > 26 ? `${title.slice(0, 25)}…` : title;
    };
    const out = name(b.before), into = name(b.after);
    if (out && into) graphicFades.set(b, b.seconds === 0
      ? `A fade reveals the shot beneath where “${out}” meets “${into}”`
      : `A fade reveals the shot beneath in the ${b.seconds.toFixed(2)} s gap between “${out}” and “${into}”`);
  }
  const needsReview = (b: BriefPicture) => b.seconds < QUICK_SWITCH_SECONDS || graphicFades.has(b);
  const less = ctx.settings().checkIn === "less";
  const before = less && found.some(b => needsReview(b) && b.recordingCuts?.length !== 2)
    ? beforeRequest(ctx, task, head) : undefined;
  const previous = before && new Set(measure(before).map(flashIdentity(before, makeTimeMap(before, head, project.settings.fps))));
  const identity = previous && flashIdentity(head);
  const kept = keptClosingIds(ctx, task);
  const occurrences = new Map<string, number>();
  for (const b of found) {
    // Number repeated source frames in the same order as pictureFindings, before filtering by scope or duration.
    const clip = clips.get(b.shows[0] ?? "");
    const at = (b.from + b.to) / 2;
    const key = clip && at >= clip.timelineIn && at <= clipEnd(clip)
      ? `${clip.mediaId}@${(clip.sourceIn + (at - clip.timelineIn) * (clip.speed ?? 1)).toFixed(1)}`
      : `${b.from.toFixed(1)}`;
    const baseId = `picture-brief:${key}`;
    const n = (occurrences.get(baseId) ?? 0) + 1;
    occurrences.set(baseId, n);
    const id = n === 1 ? baseId : `${baseId}:${n}`;
    if (kept.has(id) || !needsReview(b)) continue;
    if (!scope.some(r => b.from <= r.end && b.to >= r.start)) continue;
    if (!graphicFades.has(b) && existingLeft.some(l => l.kind === "picture" && l.start <= b.to + 0.05 && l.end >= b.from - 0.05)) continue;
    // Two boundaries inside the recording can be ordinary screen activity. One can be the tail
    // of a scene exposed by a trim. Keep new edit boundaries and overlay gaps in the fallback.
    const sourceOnly = less && b.recordingCuts?.length === 2;
    const what = graphicFades.get(b) ?? (sourceOnly ? `The recording itself changes twice in ${b.seconds.toFixed(2)} s`
      : b.recordingCuts?.length
        ? `A scene flashes for ${b.seconds.toFixed(2)} s at a cut inside the clip`
        : b.throughFade
          ? (b.seconds <= 0.001 ? "A fade dips briefly through the shot beneath" : `A fade briefly reveals the shot beneath for ${b.seconds.toFixed(2)} s`)
          : `A shot shows for only ${b.seconds.toFixed(2)} s before switching`);
    const target = sourceOnly || (identity && previous.has(identity(b))) ? leads : direct;
    target.push({ id, kind: "picture", start: seconds(b.from), end: seconds(b.to), what });
  }
  return { direct, leads };
}

/** Combine closing-check leftovers with quick-scene switches measured directly on `head` in `scope`. */
function combinedClosingLeft(
  ctx: Ctx,
  task: Task,
  project: Project,
  head: Timeline,
  scope: ReadonlyArray<{ start: number; end: number }>,
  purpose: "review" | "fallback",
): ClosingLeftover[] {
  const less = ctx.settings().checkIn === "less";
  const fromAudit = closingLeftOn(ctx, task, head, project.settings.fps);
  const byTime = (a: ClosingLeftover, b: ClosingLeftover) => a.start - b.start;
  if (less) {
    // A framing hint can overlap an actual flash. Measure flashes independently and keep the stable id so
    // a close watch can clear the same occurrence. Reserve room for these and for direct sound evidence.
    const audit = fromAudit.filter(l => scope.some(r => l.start <= r.end && l.end >= r.start));
    const flashes = briefPictureLeftovers(ctx, task, project, head, scope, []);
    const direct = [...audit.filter(l => l.kind === "join" || l.kind === "readBack"), ...flashes.direct].sort(byTime);
    if (purpose === "fallback") return direct.slice(0, CLOSING_LEFTOVERS_MOST);
    // The reviewer still sees the other observations. Only the problems it reports go to the editor.
    const prioritized = new Map(direct.map(l => [l.id, l]));
    for (const hint of [...flashes.leads, ...audit].sort(byTime)) {
      if (!prioritized.has(hint.id)) prioritized.set(hint.id, hint);
    }
    return [...prioritized.values()].slice(0, CLOSING_LEFTOVERS_MOST).sort(byTime);
  }
  const inScope = (t: number) => scope.some(r => r.start <= t && t <= r.end);
  const auditItems = purpose === "review" ? fromAudit.filter(l => inScope(l.start) || inScope(l.end)) : fromAudit;
  const { direct: briefItems } = briefPictureLeftovers(ctx, task, project, head, scope, fromAudit);
  if (!briefItems.length) return auditItems;
  // Use the measured graphic names and gap in place of the closing check's generic brief-picture note.
  const measuredIds = new Set(briefItems.map(l => l.id));
  return [...auditItems.filter(l => !measuredIds.has(l.id)), ...briefItems].sort(byTime).slice(0, CLOSING_LEFTOVERS_MOST);
}

function roundedRange(range: { start: number; end: number }) {
  return { start: seconds(range.start), end: seconds(range.end) };
}

function reviewScope(ranges: Array<{ start: number; end: number }>, duration: number) {
  const touched = mergeRanges(ranges.map(r => ({ start: Math.max(0, r.start - REVIEW_HANDLE), end: Math.min(duration, r.end + REVIEW_HANDLE) })));
  const covered = touched.reduce((sum, r) => sum + r.end - r.start, 0);
  return covered > duration * WHOLE_WHEN ? [{ start: 0, end: seconds(duration) }] : touched.map(roundedRange);
}

/** Compute the timeline stretches on `head` that `task`'s final review covers. */
function reviewScopeOn(ctx: Ctx, task: Task, project: Project, head: Timeline, prepared?: ReviewProjection) {
  const made = new Set(runChanges(ctx, task).map(c => c.id));
  const projection = projectedRows(prepared, project, head.version) ? prepared! : finishReview(projectReview(ctx, project, head, made));
  const duration = timelineDuration(head);
  const ranges = [...projection.rows.values()].flatMap(edits => edits.filter(e => made.has(e.changeId)).map(e => e.range));
  // Picture checks use the exact times. Playback is verified against the millisecond times the reviewer received.
  return { projection, scope: reviewScope(ranges, duration), playbackScope: () => reviewScope(ranges.map(roundedRange), duration) };
}

/** Do the expensive, read-only part before taking the host completion lock. A change to this snapshot
 * invalidates the result, and the synchronous completion path still works for recovery and local callers. */
export async function prepareWatchCompletion(ctx: Ctx, check: Task, summary?: string) {
  if (check.kind !== "watch_review_check" || !check.context.finalReview || !check.context.version) return;
  try {
    const task = request(ctx, check);
    const project = resolveBranchProject(ctx, task.projectId, check.context.branch ?? task.context.branch);
    if (project.head !== check.context.version) return;
    const head = resolveTimeline(ctx, project, project.head);
    const findings = parseFindings(summary ?? check.summary)?.findings ?? [];
    // A range can match another request. For named edits, read only their conversations and this request's own.
    const wanted = findings.some(f => !f.changeId || f.spot === undefined) ? undefined :
      new Set([...runChanges(ctx, task).map(c => c.id), ...findings.map(f => f.changeId!)]);
    return await readReview(projectReview(ctx, project, head, wanted));
  } catch { /* The authoritative completion will handle a moved project or missing request. */ }
}

/** Pre-warm cached picture-cut readings for a final review task before building its prompt. */
export async function warmWatchReviewChecks(ctx: Ctx, check: Task, waitMs = 4000): Promise<void> {
  if (check.kind !== "watch_review_check" || !check.context.finalReview || !check.context.version) return;
  try {
    const task = request(ctx, check);
    const project = resolveBranchProject(ctx, task.projectId, check.context.branch ?? task.context.branch);
    const head = resolveTimeline(ctx, project, check.context.version);
    const prepared = await readReview(projectReview(ctx, project, head, new Set(runChanges(ctx, task).map(c => c.id))));
    if (ctx.shutdown.aborted) return;
    const { scope } = reviewScopeOn(ctx, task, project, head, prepared);
    await warmTimelinePictureCuts(ctx, project, head, { waitMs, scope });
  } catch { /* Non-fatal: final review still proceeds with any cached cuts. */ }
}

function finalReviews(ctx: Ctx, task: Task) {
  return ctx.repos.tasks.select(
    `project_id = ? AND kind = 'watch_review_check' AND json_extract(json, '$.context.checksTaskId') = ? AND json_extract(json, '$.context.finalReview') = 1`,
    [task.projectId, task.id],
  );
}

/**
 * Starts the request's final review: a model that didn't make the edit watches and hears what the request changed on
 * the finished video, checks it against the editor's words, skills, style and notes, and accounts for what the closing
 * check left. A pass with calls still waiting on the editor isn't finished: its review starts once it goes in.
 */
function start(ctx: Ctx, task: Task, watchCheckIds: string[], again = false) {
  if (task.agent === "api" || task.createdBy.type !== "human" || task.needsTranscripts?.length) return;
  if (!again && finalReviews(ctx, task).length) return;
  const changes = runChanges(ctx, task);
  if (changes.some(c => c.state === "ready")) return;
  if (!watchCheckIds.length && !changes.some(c => c.state === "approved")) return;
  const project = resolveBranchHeader(ctx, task.projectId, task.context.branch, task.context.branchId);
  if (!project.head) return;
  const by = reviewerFor(ctx, task);
  // If Vision was expected for the final review but couldn't run because the chosen Vision model or provider is signed out,
  // record a visible note on the request instead of silently falling back to a non-vision model.
  if (by.agent === task.agent && by.model === task.model && !watcherFor(ctx, task) && ctx.settings().watching !== "off") {
    const report = inspectSelectedModels({
      hosts: hostsWithOnline(ctx),
      main: { agent: task.agent, ...(task.model && { model: task.model }) },
      settings: ctx.settings(),
      computerName: computerNameForModelStatus(ctx, task.context.fromLinkedComputer),
    });
    const visionIssue = report.activeHelperIssues.find((i) => i.role === "vision");
    if (visionIssue) recordHelperUnavailable(ctx, task, "vision", visionIssue.message);
  }
  const check = createTask(ctx, {
    projectId: task.projectId,
    kind: "watch_review_check",
    agent: by.agent as AgentId,
    model: by.model,
    effort: by.effort,
    serviceTier: by.serviceTier,
    fast: !by.serviceTier && by.agent === task.agent && by.model === task.model ? task.fast : undefined,
    instruction: "Review the finished edit using the available evidence against the editor’s request, replies, skills, style and notes. Return what plays wrong and isn't already flagged as JSON.",
    context: {
      checksTaskId: task.id,
      watchCheckIds,
      finalReview: true,
      branch: project.branch,
      branchId: project.branchId,
      version: project.head,
      ...(again && { recheckingWatchReview: true }),
    },
    createdBy: { type: "scarlet", name: "Scarlet" },
  });
  // The edit can finish and release the next request before warming its review.
  ctx.db.afterCommit(() => {
    if (!ctx.shutdown.aborted) void ctx.track(warmWatchReviewChecks(ctx, check, 0), task.projectId);
  });
}

/** A pass that waited on the editor's calls went in: its request's final review starts now. */
export function reviewAppliedPass(ctx: Ctx, change: { projectId: string; taskId?: string }) {
  try {
    const task = change.taskId ? ctx.repos.tasks.get(change.taskId) : undefined;
    const root = task && (ctx.repos.tasks.get(runRoot(task)) ?? task);
    const done = root && ctx.repos.tasks.select(runAttempts(root.projectId, root.id).where, runAttempts(root.projectId, root.id).params)
      .filter(t => t.state === "done" && isProjectEditTask(t) && !t.retryTaskId).at(-1);
    if (done) start(ctx, done, editWatchIdsFor(ctx, done));
  } catch (error) {
    ctx.log(`[watch-review] couldn't start the review after ${change.taskId}'s pass went in: ${error}`);
  }
}

function request(ctx: Ctx, check: Task) {
  const task = ctx.repos.tasks.get(check.context.checksTaskId ?? "");
  if (!task || task.projectId !== check.projectId || !isProjectEditTask(task) || task.state !== "done") {
    throw new Error("Missing completed request");
  }
  return task;
}

export function watchReviewCheckContext(ctx: Ctx, check: Task): WatchReviewCheckContext {
  return finishReview(watchReviewCheckSteps(ctx, check));
}

export function* watchReviewCheckSteps(ctx: Ctx, check: Task): Generator<void, WatchReviewCheckContext> {
  const task = request(ctx, check);
  const project = resolveBranchProject(ctx, task.projectId, check.context.branch ?? task.context.branch);
  const head = resolveTimeline(ctx, project, check.context.version);
  const read = reviewTimelines(ctx, task.projectId, head);
  const branch = project.branch ?? "main";
  const allThreads = ctx.repos.projects.threads(task.projectId);
  const branchOf = (thread: (typeof allThreads)[number]) =>
    thread.tasks.find(t => t.kind !== "transcribe")?.context.branch ?? "main";
  const threads = allThreads.filter(t => branchOf(t) === branch);
  const projectChanges = threads.flatMap(t => t.changes);
  const approvedChanges = projectChanges.filter(c => c.state === "approved");
  const scope = threads.filter(t => t.changes.some(c => c.state === "approved"));
  const links = scope.length ? ctx.repos.versions.links(task.projectId) : [];

  const watches: WatchReviewCheckContext["watches"] = [];
  for (const id of check.context.watchCheckIds ?? []) {
    const w = ctx.repos.tasks.get(id);
    const wc = w?.context.watchCheck;
    if (!w || w.projectId !== task.projectId || !wc?.version) continue;
    const heard = helperAnswer(ctx, w);
    if (!("answer" in heard)) continue;
    const watchedTl = read(wc.version);
    const map = watchedTl ? makeTimeMap(watchedTl, head, project.settings.fps) : undefined;
    const mappedFrom = map ? map(wc.from, "right") ?? map(wc.from, "left") : null;
    const mappedTo = map ? map(wc.to, "left") ?? map(wc.to, "right") : null;
    const after = approvedChanges
      .filter(c => (c.createdAt ?? "") >= (w.createdAt ?? "") && c.toVersion !== wc.version)
      .slice(-30)
      .map(c => ({
        changeId: c.id,
        description: c.description,
        ranges: c.ranges.map(r => ({ start: seconds(r.start), end: seconds(r.end) })),
      }));
    watches.push({
      id: w.id,
      watchedVersion: wc.version,
      from: seconds(wc.from),
      to: seconds(wc.to),
      mappedFrom: mappedFrom === null ? null : seconds(mappedFrom),
      mappedTo: mappedTo === null ? null : seconds(mappedTo),
      question: wc.question,
      seen: heard.answer,
      editsAfterWatch: after,
    });
  }

  const changeById = new Map(approvedChanges.map(c => [c.id, c]));
  const less = ctx.settings().checkIn === "less";
  const appliedEdits: WatchReviewCheckContext["appliedEdits"] = [];
  for (const thread of scope) {
    const edits = yield* threadTimelineSteps({ ...thread, flagged: undefined }, head, links, read, project.settings.fps, project.media, projectChanges);
    for (const edit of edits) {
      if (edit.elsewhere) continue;
      const change = changeById.get(edit.changeId);
      const named = change ? namedTimelineEdits(change)?.[edit.spot] ?? change.timelineEdits?.[edit.spot] : undefined;
      const group = change ? editFlagGroup(change, edit.spot, () => true) : { flags: [], kept: false };
      const kept = Boolean(change?.kept?.some(k => k.spot === edit.spot));
      // A Keep can settle several flags on the card at once. Give the reviewer what the editor actually
      // accepted, without treating an automatic keep or an older decision as approval of a new problem.
      const keptChecks = new Set<string>();
      if (less && kept) {
        for (const k of change?.kept ?? []) {
          if (k.spot !== edit.spot || k.automatic) continue;
          if (k.check) keptChecks.add(k.check);
          if (named?.check) keptChecks.add(named.check);
          if (k.recheck) {
            for (const f of change?.flags ?? []) {
              if (f.spot === edit.spot && f.at <= k.recheck) keptChecks.add(f.check);
            }
          }
        }
      }
      const checks: string[] = [];
      if (named?.check && !kept) checks.push(named.check);
      if (!group.kept) for (const f of group.flags) checks.push(f.check);
      appliedEdits.push({
        changeId: edit.changeId,
        spot: edit.spot,
        label: edit.label,
        range: roundedRange(edit.range),
        ...(edit.at !== undefined && { at: seconds(edit.at) }),
        needsReview: checks.length > 0,
        ...(checks.length > 0 && { checks }),
        ...(keptChecks.size > 0 && { keptChecks: [...keptChecks] }),
      });
    }
  }
  appliedEdits.sort((a, b) => a.range.start - b.range.start || a.range.end - b.range.end);

  const root = ctx.repos.tasks.get(runRoot(task)) ?? task;
  const duration = timelineDuration(head);
  const final = check.context.finalReview === true;
  // What the request changed, where it plays now, with a few seconds either side to hear each join and see each graphic
  // land; the whole video once that is most of it.
  const made = new Set(final ? runChanges(ctx, task).map(c => c.id) : []);
  const reviewed = reviewScope(appliedEdits.filter(e => made.has(e.changeId)).map(e => e.range), duration);
  const inScope = (t: number) => reviewed.some(r => r.start <= t && t <= r.end);
  const { skills, styleSkills } = final ? taskSkillContext(ctx, task) : { skills: [], styleSkills: [] };
  const usedMedia = new Set(head.tracks.flatMap(t => t.clips.flatMap(c => c.kind === "media" ? [c.mediaId] : [])));
  const styles = final ? resolvePromptStyleGuides(ctx, task, styleSkills) : [];
  const mediaById = new Map(project.media.map(m => [m.id, m]));
  // Each graphic the review watches, as it plays: the review sets its layout beside the style's.
  const graphics = final ? head.tracks.filter(t => !t.hidden).flatMap(t => t.clips.flatMap(c => {
    const media = c.kind === "media" ? mediaById.get(c.mediaId) : undefined;
    if (c.kind !== "media" || media?.kind !== "graphic") return [];
    const start = c.timelineIn, end = clipEnd(c);
    if (!reviewed.some(r => r.start < end && start < r.end)) return [];
    return [{ start: seconds(start), end: seconds(end), name: media.name.replace(/\.(mov|mp4|webm|png)$/i, ""),
      ...(media.graphic?.graphicId && { fromStyle: media.graphic.graphicId }) }];
  })).sort((a, b) => a.start - b.start) : [];
  // Each video B-roll / overlay insert in scope so the review can inspect its exact entry and exit frames for 1–2 frame scene flashes.
  const visibleVideoTracks = head.tracks.filter(t => t.kind === "video" && !t.hidden);
  const baseCameraIds = new Set(
    (visibleVideoTracks[0]?.clips ?? [])
      .filter(c => c.kind === "media" && c.enabled !== false && !mediaById.get(c.mediaId)?.source?.url)
      .map(c => c.kind === "media" ? c.mediaId : ""),
  );
  const broll = final ? visibleVideoTracks.flatMap((t, idx) => t.clips.flatMap(c => {
    if (c.kind !== "media" || c.enabled === false) return [];
    const media = mediaById.get(c.mediaId);
    if (media?.kind !== "video") return [];
    if (idx === 0 && !media.source?.url) return [];
    if (baseCameraIds.has(c.mediaId)) return [];
    const start = c.timelineIn, end = clipEnd(c);
    if (!reviewed.some(r => r.start < end && start < r.end)) return [];
    return [{ start: seconds(start), end: seconds(end), name: media.name.replace(/\.(mov|mp4|webm|mkv)$/i, "") }];
  })).sort((a, b) => a.start - b.start) : [];
  const offStyle = final ? askedOffStyle(ctx, task, new Set(styles.flatMap(g => g.graphics.map(gr => gr.id)))) : [];
  return {
    asked: root.context.asked ?? requestText(root),
    ...(final && { answers: requestAnswers(ctx, task) }),
    version: head.version,
    duration: seconds(duration),
    watches,
    appliedEdits,
    todos: head.markers.filter(m => m.kind === "todo").map(({ id, time, text, resolved }) => ({ id, time: seconds(time), text, resolved })),
    ...(final && {
      final: {
        scope: reviewed,
        joins: [...new Set(versionJoins(head).filter(j => inScope(j.at)).map(j => seconds(j.at)))].sort((a, b) => a - b),
        madeByRequest: [...new Set(appliedEdits.filter(e => made.has(e.changeId)).map(e => e.changeId))],
        closingCheckLeft: combinedClosingLeft(ctx, task, project, head, reviewed, "review"),
        skills: skills.map(skill => ({ name: skill.name, text: stripFrontmatter(skill.content).trim() })),
        styles: styles.map(g => ({
          name: g.name,
          instructions: g.instructions,
          graphics: g.graphics.map(gr => ({ id: gr.id, name: gr.name, kind: gr.kind, ...(gr.placement && { placement: gr.placement }), ...(gr.usageRule && { use: gr.usageRule }) })),
          transitions: g.transitions.map(t => ({ name: t.name, type: t.type, ...(t.usageRule && { use: t.usageRule }) })),
        })),
        editorNotes: ctx.repos.notes.select("project_id = ? AND state = 'open' AND json_extract(json, '$.mediaId') IS NOT NULL", [task.projectId])
          .map(n => ({ mediaId: n.mediaId!, time: seconds(n.time), text: n.text })),
        graphics,
        ...(broll.length && { broll }),
        ...(offStyle.length && { askedOffStyle: offStyle }),
        // Every recording the editor added, played or not: a screen recording the edit only took captures from can
        // still carry the editor's outline.
        recordings: project.media.filter(m => m.kind === "video" || m.kind === "audio")
          .map(m => ({ mediaId: m.id, name: m.name, kind: m.kind, ...(m.duration && { duration: seconds(m.duration) }), plays: usedMedia.has(m.id) })),
      },
    }),
  };
}

/** Past this share of the video, the final review watches and hears all of it. */
const WHOLE_WHEN = 0.5;

const Finding = z.object({
  start: z.number().finite().min(0),
  end: z.number().finite().min(0).optional(),
  changeId: z.string().trim().min(1).optional(),
  spot: z.number().int().nonnegative().optional(),
  check: z.string().trim().min(1).max(600),
  left: z.string().trim().min(1).optional(),
  needsInput: z.boolean().optional(),
});
/** A closing-check finding the review heard or saw play right. */
const Cleared = z.object({ left: z.string().trim().min(1), fine: z.string().trim().min(1).max(600) });

function parseFindings(summary: string | null): { findings: z.infer<typeof Finding>[]; cleared: z.infer<typeof Cleared>[] } | null {
  try {
    const cleaned = (summary ?? "").trim().replace(/^`{3}(?:json)?\s*|\s*`{3}$/gi, "");
    const value: unknown = JSON.parse(cleaned);
    if (!Array.isArray(value)) return null;
    const findings: z.infer<typeof Finding>[] = [], cleared: z.infer<typeof Cleared>[] = [];
    for (const item of value) {
      const found = Finding.safeParse(item);
      if (found.success) { findings.push(found.data); continue; }
      const fine = Cleared.safeParse(item);
      if (fine.success) cleared.push(fine.data);
    }
    return { findings, cleared };
  } catch {
    return null;
  }
}

type Flaggable = z.infer<typeof Finding>;

/** A note that runs past what an edit's card holds, ended at a word so the rest of it still reaches the editor. */
export function fitCheck(check: string) {
  const text = check.trim().replace(/\s+/g, " ");
  if (text.length <= FLAG_CHECK_MOST) return text;
  const cut = text.slice(0, FLAG_CHECK_MOST - 1);
  const word = cut.lastIndexOf(" ");
  return `${(word > FLAG_CHECK_MOST / 2 ? cut.slice(0, word) : cut).replace(/[\s,;:–—-]+$/, "")}…`;
}

/** Compare full findings before any shortening for display. Reviewers can differ by a few frames. */
function hasReviewTodo(markers: readonly Marker[], text: string, time: number): boolean {
  const normalized = text.trim().replace(/\s+/g, " ");
  return markers.some(m => Math.abs(m.time - time) < 0.5 && m.text.trim().replace(/\s+/g, " ") === normalized);
}

/** A shortened card alone cannot distinguish two instructions with the same opening words. */
export function reviewLeftTodo(ctx: Ctx, task: Task, version: string, added: readonly Marker[], text: string, time: number) {
  if (!added.length) return false;
  if (hasReviewTodo(added, text, time)) return true;
  const short = fitCheck(text);
  if (!hasReviewTodo(added, short, time)) return false;
  return finalReviews(ctx, task).some(review => review.state === "done" && review.context.version === version &&
    parseFindings(review.summary)?.findings.some(f => Math.abs(f.start - time) < 0.5 &&
      f.check.replace(/\s+/g, " ") === text.trim().replace(/\s+/g, " ")));
}

/**
 * Attach questions to the responsible edit when possible. Only an explicit request for the editor's input can
 * become a To do. If the reviewer failed, an unmatched measurement stays in the audit.
 */
function bringToEditor(ctx: Ctx, task: Task, by: Pick<Task, "agent" | "model">, branch: { branch?: string; branchId?: string }, items: readonly Flaggable[],
  description: string, retry: () => void, excludeFromRange?: ReadonlySet<string>, prepared?: ReviewProjection): { flagged: number; todos: number } {
  const project = resolveBranchHeader(ctx, task.projectId, branch.branch, branch.branchId);
  if (!project.head || !items.length) return { flagged: 0, todos: 0 };
  const head = resolveTimeline(ctx, project, project.head);
  const duration = timelineDuration(head);
  const existingTodos = head.markers.filter(m => m.kind === "todo");
  const user = (task.createdBy.id && ctx.repos.users.get(task.createdBy.id)) || ctx.repos.users.primary() || { id: "editor", name: task.createdBy.name };
  let flagged = 0;
  const fallbackMarkers: Marker[] = [];
  // A host's finish is one transaction already (`POST /tasks/:id/complete`): the flags are a part of it, which a
  // failure undoes by itself, or a transaction of their own when nothing is open.
  ctx.db.savepoint(() => {
    const current = resolveBranchHeader(ctx, task.projectId, branch.branch, branch.branchId);
    if (current.head !== project.head) return retry();
    const flag = flagsForReview(ctx, task.projectId, task, excludeFromRange, prepared);
    for (const item of items) {
      const check = fitCheck(item.check);
      const startTime = Math.max(0, Math.min(duration, item.start));
      const endTime = Math.max(startTime, Math.min(duration, item.end ?? startTime));
      const range = { start: seconds(startTime), end: seconds(endTime) };
      const tries = [
        ...(item.changeId !== undefined && item.spot !== undefined ? [{ changeId: item.changeId, spot: item.spot }] : []),
        {},
      ];
      let done = false;
      for (const named of tries) {
        try {
          flag(FlagEditRequest.parse({ ...named, range, version: project.head, check }));
          done = true;
          flagged++;
          break;
        } catch (error) {
          // A note the edit can't take (a range outside it, a field it refuses) goes to the next try, then a To do.
          if (!(error instanceof HttpError) && !(error instanceof z.ZodError)) throw error;
        }
      }
      if (done || !item.needsInput) continue;
      // A To do can hold the full finding. Keep it when short cards would lose the distinction.
      const text = check !== item.check && items.some(other => other.check !== item.check && fitCheck(other.check) === check)
        ? item.check : check;
      const dup = hasReviewTodo([...existingTodos, ...fallbackMarkers], text, range.start);
      if (!dup) fallbackMarkers.push({ id: newId("mk"), kind: "todo", text, time: range.start, resolved: false });
    }
    if (fallbackMarkers.length) {
      persistProposal(ctx, user, task.projectId, {
        taskId: task.id,
        fromVersion: project.head!,
        intent: "requested",
        description,
        author: { type: "agent", name: by.agent, id: by.agent, model: by.model },
        ops: fallbackMarkers.map(marker => ({ op: "addMarker", marker })),
        skipRender: true,
      }, undefined, undefined, { fold: true });
    }
  });
  return { flagged, todos: fallbackMarkers.length };
}

/**
 * Send the unresolved findings covered by the editor’s setting when the final review could not run or be read.
 */
function flagLeftovers(ctx: Ctx, task: Task, branch: { branch?: string; branchId?: string }, left: readonly ClosingLeftover[], retry: () => void = () => {}) {
  if (!left.length) return;
  const { flagged, todos } = bringToEditor(ctx, task, task, branch, left.map(l => ({ start: l.start, end: l.end, check: l.what })),
    "Flagged what the closing check found", retry);
  ctx.log(`[watch-review] ${task.id}: flagged ${flagged} and left ${todos} To do${todos === 1 ? "" : "s"} for what the closing check found`);
}

function finish(ctx: Ctx, check: Task, prepared?: ReviewProjection) {
  const task = request(ctx, check);
  const branch = { branch: check.context.branch, branchId: check.context.branchId };
  const project = resolveBranchHeader(ctx, task.projectId, branch.branch, branch.branchId);
  if (!project.head || task.retryTaskId) return;
  const final = check.context.finalReview === true;
  const retry = () => {
    if (!check.context.recheckingWatchReview) start(ctx, task, check.context.watchCheckIds ?? [], true);
  };
  let scopeReviewed: ReturnType<typeof reviewScope> = [];
  const leftOn = (version: string, playback?: ReturnType<typeof confirmedPlayback>) => {
    if (!final) return [];
    const full = resolveBranchProject(ctx, task.projectId, project.branch);
    const tl = resolveTimeline(ctx, full, version);
    const { scope, playbackScope, projection } = reviewScopeOn(ctx, task, full, tl, prepared);
    prepared = projection;
    scopeReviewed = playbackScope();
    const left = combinedClosingLeft(ctx, task, full, tl, scope, "fallback");
    if (playback) reportPlayback(ctx, task, tl.version, scopeReviewed, playback);
    return left;
  };
  const version = check.context.version;
  const added = project.head === version ? [] : final && reviewTodosSince(ctx, task, version, project.head);
  if (!version || !added) {
    if (check.context.recheckingWatchReview) flagLeftovers(ctx, task, branch, leftOn(project.head));
    return retry();
  }
  const read = parseFindings(check.summary);
  if (read === null) {
    ctx.log(`[watch-review] unreadable check output for ${task.id}`);
    if (check.context.recheckingWatchReview && final) {
      flagLeftovers(ctx, task, branch, leftOn(version, []));
    }
    return retry();
  }
  // Apply the fallback only to findings the review neither reported nor verifiably cleared.
  // A finding is cleared only once the review heard it close up: a long passage of the edit reads as the transcript does.
  // What the picture does is cleared by a close watch instead: no listen shows a picture that flashes by.
  const playback = confirmedPlayback(ctx, check, version);
  const left = leftOn(version, playback);
  const close = playback.filter(p => p.to - p.from <= CLEAR_HEARD_MOST + 0.01);
  const listens = close.filter(p => p.heard), watches = close.filter(p => p.watched);
  const duration = timelineDuration(resolveTimeline(ctx, project, project.head));
  const fine = new Set(read.cleared.map(c => c.left));
  const attempted = left.filter(l => fine.has(l.id));
  const cleared = attempted.filter(l => heardClose(l.kind === "picture" ? watches : listens, l, duration));
  const accounted = new Set([...read.findings.flatMap(f => f.left ? [f.left] : []), ...cleared.map(l => l.id)]);
  const unsaid = left.filter(l => !accounted.has(l.id));
  if (cleared.length) ctx.log(`[watch-review] ${task.id}: heard ${cleared.length} closing-check finding${cleared.length === 1 ? "" : "s"} play right`);
  if (attempted.length > cleared.length) ctx.log(`[watch-review] ${task.id}: ${attempted.length - cleared.length} cleared without a close listen or watch, still unverified`);
  // An observation can span the same passage as another one. Keep the evidence together without making
  // several requests or deciding which words to remove. A parallel spoken-instruction check may have acted first.
  const findings = read.findings.filter(item => !hasReviewTodo(added, item.check, item.start));
  const questions = findings.filter(item => !final || item.needsInput);
  const { flagged, todos } = bringToEditor(ctx, task, check, branch, questions,
    final ? "Flagged what the final review found" : "Flagged unfixed watch-through findings", retry,
    added.length ? new Set(added.map(m => m.changeId)) : undefined, prepared);
  if (flagged || todos) ctx.log(`[watch-review] ${task.id}: flagged ${flagged} edits, added ${todos} To dos`);
  if (!final) return;
  const repairs: Repairs = [
    ...findings.filter(item => !item.needsInput),
    ...unsaid.map(l => ({ start: l.start, end: l.end, check: l.what, unverified: true as const })),
  ];
  // An imprecise report spanning the edge of a local review cannot expand the original scope.
  queueRepairs(ctx, task, check, repairs.flatMap(item => scopeReviewed.flatMap(range => {
    const start = Math.max(item.start, range.start), end = Math.min(item.end ?? item.start, range.end);
    return start <= end ? [{ ...item, start, ...(item.end !== undefined && { end }) }] : [];
  })));
}

/**
 * Runs after a finished edit request: its final review, which also reads any edit watch-throughs. A failure never rolls
 * back the editor's work. The same check-in preference applies whether or not the review runs.
 */
export function checkWatchReviews(ctx: Ctx, task: Task, prepared?: ReviewProjection) {
  try {
    if (task.kind === "watch_review_check" && task.state === "failed") {
      const req = request(ctx, task);
      const reason = taskFailureReason(task);
      if ((task.interrupted || reason === "network" || reason === "provider_error") && !task.context.recheckingWatchReview) {
        return start(ctx, req, task.context.watchCheckIds ?? [], true);
      }
      if (task.context.finalReview) {
        const project = resolveBranchProject(ctx, req.projectId, task.context.branch ?? req.context.branch);
        if (project.head) {
          const checked = task.context.version;
          const same = checked && reviewTodosSince(ctx, req, checked, project.head);
          const tl = resolveTimeline(ctx, project, same ? checked : project.head);
          const { scope, playbackScope } = reviewScopeOn(ctx, req, project, tl);
          if (same) reportPlayback(ctx, req, tl.version, playbackScope(), []);
          flagLeftovers(ctx, req, { branch: task.context.branch, branchId: task.context.branchId },
            combinedClosingLeft(ctx, req, project, tl, scope, "fallback"));
        }
      }
      return;
    }
    if (task.state !== "done") return;
    if (isProjectEditTask(task)) {
      // The repair verifies its own saves. Never start another review or recycle its measurements as new work.
      if (task.context.reviewRepair) return;
      const before = ctx.repos.tasks.select(`project_id = ? AND kind = 'watch_review_check' AND json_extract(json, '$.context.checksTaskId') = ?`, [task.projectId, task.id]).length;
      start(ctx, task, editWatchIdsFor(ctx, task));
      const started = ctx.repos.tasks.select(`project_id = ? AND kind = 'watch_review_check' AND json_extract(json, '$.context.checksTaskId') = ?`, [task.projectId, task.id]).length > before;
      // A pass still waiting on the editor's calls is reviewed once it goes in; one no review will read is flagged now.
      if (!started && !finalReviews(ctx, task).length && !runChanges(ctx, task).some(c => c.state === "ready")) {
        const project = resolveBranchProject(ctx, task.projectId, task.context.branch);
        if (project.head) {
          const tl = resolveTimeline(ctx, project, project.head);
          flagLeftovers(ctx, task, { branch: task.context.branch, branchId: task.context.branchId },
            combinedClosingLeft(ctx, task, project, tl, reviewScopeOn(ctx, task, project, tl).scope, "fallback"));
        }
      }
    } else if (task.kind === "watch_review_check") {
      finish(ctx, task, prepared);
    }
  } catch (error) {
    ctx.log(`[watch-review] couldn't check ${task.id}: ${error}`);
  }
}
