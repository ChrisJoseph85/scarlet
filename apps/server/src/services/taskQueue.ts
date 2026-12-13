import { canHear, heldForFiles, isAsideTask, mapSpotAcrossTimelines, modelInputModalities, PROJECT_EDIT_TASK_KINDS, queueBlocker, SIDE_CHECK_KINDS, taskCapabilities, type AgentHost, type QueueChange, type Task, type TaskKind } from "@scarlet/shared";
import { filesOnTheWay } from "./filesOnTheWay.js";
import type { Change, Timeline } from "@scarlet/timeline";
import type { Ctx } from "../context.js";
import { now } from "../db.js";
import { conflict } from "../errors.js";
import { logId, since, throttledLog } from "../logText.js";
import { startLayerChecks } from "./layerCheck.js";
import { effectiveRenderLimits } from "./machine.js";
import { editsDialogue, FINISHED_TASK, pausedWork, saveTask } from "./tasks.js";

const queueLogs = new WeakMap<Ctx, ReturnType<typeof throttledLog>>();
const SIDE_CHECKS = `(${SIDE_CHECK_KINDS.map(kind => `'${kind}'`).join(",")})`;
/** What a pause of the project's editing holds back: its requests, and the reads of their words, which run on Resume. */
const HELD_WHILE_PAUSED = `(${[...PROJECT_EDIT_TASK_KINDS, "learning_check", "instruction_check", "watch_review_check", "layer_check"].map(kind => `'${kind}'`).join(",")})`;

export function claimInputs(host: AgentHost, task: Task): Pick<Task, "hostDefaultModel" | "inputModalities"> | undefined {
  const agent = host.agents.find(a => a.id === task.agent && a.installed && a.loggedIn !== false);
  if (!agent) return undefined;
  if (task.model && agent.models && !agent.models.includes(task.model) && agent.model !== task.model) return undefined;
  const options = agent.modelOptions?.[task.model ?? agent.model ?? ""];
  if (task.effort && !options?.efforts.some(o => o.id === task.effort)) return undefined;
  if (task.serviceTier && !options?.speeds.some(o => o.id === task.serviceTier)) return undefined;
  const inputs = { hostDefaultModel: task.model ? undefined : agent.model, inputModalities: modelInputModalities([agent], task.agent, task.model) };
  if (task.kind === "listen_check") {
    const caps = taskCapabilities({ agent: task.agent, model: task.model, ...inputs });
    if (task.context.watchCheck ? !caps.videoFiles && !caps.sampledVision : !canHear(caps)) return undefined;
  }
  return inputs;
}

/** Lazy version-to-version spot mapper for a project's queue snapshot. Reads timelines only when versions differ. */
export function projectSpotMapper(ctx: Ctx, projectId: string) {
  let mapper: ReturnType<typeof mapSpotAcrossTimelines> | undefined;
  const cache = new Map<string, Timeline | undefined>();
  const read = (version: string) => {
    if (!cache.has(version)) cache.set(version, ctx.repos.versions.get(projectId, version)?.timeline);
    return cache.get(version);
  };
  return (range: { start: number; end: number }, fromVersion: string, toVersion: string) => {
    mapper ??= mapSpotAcrossTimelines(read, ctx.repos.projects.header(projectId)?.settings.fps ?? 30);
    return mapper(range, fromVersion, toVersion);
  };
}

/** What the queue reads to decide which requests a host can start. */
function projectQueueSnapshot(ctx: Ctx, projectId: string) {
  // Only the columns the queue reads: an open pass's cut reasons are counted in SQL, never parsed, and an edit's
  // lineage and ranges are read lazily when needed to check concurrent edit/spot overlap.
  const lineage = ctx.db.prepare("SELECT json_extract(json, '$.timelineEdits') AS edits, json_extract(json, '$.toVersion') AS version, json_extract(json, '$.ranges') AS ranges, json_array_length(json_extract(json, '$.cutReasons')) AS cuts FROM changes WHERE id = ?");
  const changes = (ctx.db.prepare(`SELECT id, project_id AS projectId, state, json_extract(json, '$.intent') AS intent,
      json_extract(json, '$.taskId') AS taskId, json_extract(json, '$.threadId') AS threadId,
      json_array_length(json_extract(json, '$.cutReasons')) AS cuts
    FROM changes WHERE project_id = ? AND state IN ('ready', 'revising')
      AND json_extract(json, '$.intent') = 'suggestion' AND json_array_length(json_extract(json, '$.cutReasons')) > 0`)
    .all(projectId) as (Omit<QueueChange, "cutReasons" | "taskId" | "threadId"> & { taskId: string | null; threadId: string | null; cuts: number })[])
    .map(({ cuts, taskId, threadId, ...change }): QueueChange =>
      ({ ...change, taskId: taskId ?? undefined, threadId: threadId ?? undefined, cutReasons: { length: cuts } }));
  const tasks = ctx.repos.tasks.queue(projectId, changes.flatMap(change => change.taskId ? [change.taskId] : []));
  const edits = new Map<string, (Pick<Change, "id" | "timelineEdits" | "toVersion"> & { ranges?: Change["ranges"]; cutReasons?: { readonly length: number } }) | undefined>();
  const lookup = (id: string) => {
    if (!edits.has(id)) {
      const row = lineage.get(id) as { edits: string | null; version: string; ranges: string | null; cuts: number | null } | undefined;
      edits.set(id, row ? {
        id, toVersion: row.version,
        ...(row.edits && { timelineEdits: JSON.parse(row.edits) }),
        ...(row.ranges && { ranges: JSON.parse(row.ranges) }),
        ...(row.cuts ? { cutReasons: { length: row.cuts } } : {}),
      } : undefined);
    }
    return edits.get(id);
  };
  return { tasks, changes, lookup, mapSpot: projectSpotMapper(ctx, projectId) };
}

/**
 * Claim the oldest queued task this host can run (or a specific one). Null when none.
 *
 * `freeAgents` are the runtimes with a free request slot. A host that runs side checks in slots of their own also sends
 * `checkAgents`, the runtimes with a free check slot: requests then go only to `freeAgents` and side checks only to
 * `checkAgents`. A host that sends no `checkAgents` claims every kind from `freeAgents`, as before.
 */
export function claimTask(ctx: Ctx, host: AgentHost, taskId?: string, freeAgents?: string[], desktopPid?: number, checkAgents?: string[]): Task | null {
  return ctx.db.transaction(() => claimNext(ctx, host, taskId, freeAgents, desktopPid, checkAgents), "immediate")();
}

function claimNext(ctx: Ctx, host: AgentHost, taskId?: string, freeAgents?: string[], desktopPid?: number, checkAgents?: string[]): Task | null {
  if (taskId) {
    const target = ctx.repos.tasks.get(taskId);
    if (!target) return null;
    if (target.state !== "queued") throw conflict("not_queued", `task is ${target.state}`);
    if (!claimInputs(host, target)) throw conflict("agent_unavailable", `host has no usable "${target.agent}" agent`);
  }
  const usable = (free?: string[]) => host.agents.filter(a => a.installed && a.loggedIn !== false && (!free || free.includes(a.id))).map(a => a.id);
  const agents = usable(freeAgents);
  const checkers = checkAgents && usable(checkAgents);
  if (!taskId && !agents.length && !checkers?.length) return null;
  const filter = taskId ? "q.id = ?" : checkers
    ? `q.kind != 'transcribe' AND ((q.kind NOT IN ${SIDE_CHECKS} AND q.agent IN (SELECT value FROM json_each(?)))
      OR (q.kind IN ${SIDE_CHECKS} AND q.agent IN (SELECT value FROM json_each(?))))`
    : "q.kind != 'transcribe' AND q.agent IN (SELECT value FROM json_each(?))";
  const filterArgs = taskId ? [taskId] : checkers ? [JSON.stringify(agents), JSON.stringify(checkers)] : [JSON.stringify(agents)];
  // Include only tasks this host can claim in the candidate scan. The shared queue still sees
  // requests for other hosts and requests being reworded, since they can hold up later work. A look at a frame or a
  // listen serves the run that asked for it, and starts only while that run is at work.
  const checkedAt = now();
  const rows = ctx.db.prepare(`SELECT q.id, q.project_id, q.kind, q.json, q.created_at, p.editing_paused,
    coalesce(json_extract(q.json, '$.rewordingUntil') > ?, 0) AS rewording,
    coalesce(json_extract(q.json, '$.retryAfter') > ?, 0) AS reconnecting FROM tasks q JOIN projects p ON p.id = q.project_id
    LEFT JOIN tasks root ON root.id = json_extract(q.json, '$.resumeRootId')
    LEFT JOIN tasks asker ON q.kind IN ('area_check', 'listen_check', 'image_generate', 'hand_off', 'layer_check', 'learning_check') AND asker.id = json_extract(q.json, '$.context.checksTaskId')
    WHERE p.deleted_at IS NULL AND q.state = 'queued' AND ${filter}
    AND (p.editing_paused = 0 OR q.kind NOT IN ${HELD_WHILE_PAUSED})
    AND coalesce(json_extract(q.json, '$.heldAfterFailures'), 0) = 0
    AND coalesce(json_extract(asker.json, '$.heldAfterFailures'), 0) = 0
    AND (q.kind NOT IN ('area_check', 'listen_check', 'image_generate', 'hand_off') OR asker.state IN ('claimed', 'running')) AND q.kind NOT IN ('broll_make', 'batch_summary')
    ORDER BY coalesce(q.kind NOT IN ('layer_check', 'learning_check') AND asker.state IN ('claimed', 'running'), 0) DESC,
      coalesce(root.created_at, q.created_at), coalesce(root.rowid, q.rowid), q.rowid`)
    .iterate(checkedAt, checkedAt, ...filterArgs) as Iterable<{
      id: string; project_id: string; kind: TaskKind; json: string; created_at: string; editing_paused: number; rewording: number; reconnecting: number;
    }>;
  function readQueue(projectId: string, editingPaused: boolean) {
    const { tasks: snapshot, changes, lookup, mapSpot } = projectQueueSnapshot(ctx, projectId);
    const tasks = editingPaused ? snapshot.filter(task => !editsDialogue(task.kind) || FINISHED_TASK.has(task.state)) : snapshot;
    return { blocker: queueBlocker(tasks, editingPaused ? [] : changes, lookup, mapSpot),
      byId: new Map(tasks.map(task => [task.id, task])) };
  }
  const queues = new Map<string, ReturnType<typeof readQueue>>();
  const takingTurns = new Set<ReturnType<typeof readQueue>>();
  let learningCheckActive: boolean | undefined;
  const hasActiveLearningCheck = () =>
    learningCheckActive ??= ctx.repos.tasks.count("kind = 'learning_check' AND state IN ('claimed', 'running')") > 0;
  const logBlocked = (row: { id: string; project_id: string; created_at: string }, reason: string, blocker?: string) => {
    const wait = Date.parse(checkedAt) - Date.parse(row.created_at);
    if (!(wait >= 30_000)) return;
    let write = queueLogs.get(ctx);
    if (!write) queueLogs.set(ctx, write = throttledLog(ctx.log, 60_000, 5000));  // One key per blocked queued request.
    write(`${row.id}/${reason}/${blocker ?? ""}`, `[task] claim_blocked task=${logId(row.id)} project=${logId(row.project_id)} reason=${reason} wait_ms=${wait}` +
      (blocker ? ` blocker=${logId(blocker)}` : ""));
  };
  for (const row of rows) {
    if (row.rewording) {
      logBlocked(row, "rewording");
      continue;
    }
    // Its connection dropped: it waits a little before it tries again.
    if (row.reconnecting) {
      logBlocked(row, "reconnecting");
      continue;
    }
    // Learning checks read rules and decisions across projects, so run one at a time: each check then sees what earlier ones offered.
    if (row.kind === "learning_check" && hasActiveLearningCheck()) {
      logBlocked(row, "learning_check_running");
      continue;
    }
    // A host that can't run the request never reads the project's queue for it.
    const task = ctx.repos.tasks.parse(row.json);
    const inputs = claimInputs(host, task);
    if (!inputs) {
      logBlocked(row, "capability");
      continue;
    }
    // Both a screen-area check and a watch need the project's picture reader.
    // Keep their place without occupying a model slot while decoding is paused.
    const needsPictures = task.kind === "area_check" || (task.context.watchCheck && !task.context.watchCheck.learnVideoId);
    if (needsPictures && effectiveRenderLimits(ctx.settings()).lowMemory) {
      logBlocked(row, "low_memory");
      continue;
    }
    if (!isAsideTask({ kind: row.kind })) {
      if (heldForFiles({ ...task, createdAt: task.createdAt ?? row.created_at }, filesOnTheWay(ctx, row.project_id)).length) {
        logBlocked(row, "files_on_the_way");
        continue;
      }
      const queue = queues.get(row.project_id) ?? readQueue(row.project_id, row.editing_paused === 1);
      queues.set(row.project_id, queue);
      const candidate = queue.byId.get(row.id)!;
      const blocker = queue.blocker(candidate);
      if (blocker) {
        logBlocked(row, blocker.reason, blocker.id);
        if (blocker.reason !== "review") takingTurns.add(queue);
        continue;
      }
    }
    const createdAt = task.createdAt ?? row.created_at;
    const seenAt = now();
    const startedAt = task.startedAt && task.startedAt >= seenAt ? new Date(Date.parse(task.startedAt) + 1).toISOString() : seenAt;
    ctx.db.prepare("UPDATE tasks SET worker_pid = ?, worker_seen_at = ? WHERE id = ?").run(desktopPid, seenAt, task.id);
    const waited = since(createdAt, Date.parse(seenAt));
    ctx.log(`[task] ${task.id} claimed by ${logId(host.id)}${waited ? ` after ${waited} in the queue` : ""}`);
    // Under way, it no longer waits to reconnect: an answer that puts it in line again later starts it as any answer does.
    return saveTask(ctx, { ...task, ...inputs, createdAt, state: "claimed", hostId: host.id, startedAt, workedMs: pausedWork(ctx, task) ?? 0, sessionRevokedFor: undefined, retryAfter: undefined });
  }
  // An agent is free and only another request's turn holds these: they could start now if they change other parts of the video.
  const started = !taskId && checkers ? [...takingTurns].filter(queue => startLayerChecks(ctx, [...queue.byId.values()])) : [];
  return started.length ? claimNext(ctx, host, taskId, freeAgents, desktopPid, checkAgents) : null;
}
