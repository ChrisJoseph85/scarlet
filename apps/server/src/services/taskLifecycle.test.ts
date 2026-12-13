import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createProject, timelineFromKeepRanges, type Change, type Project } from "@scarlet/timeline";
import { ATTEMPT_HEADER, TASK_HEADER, type Task, type TaskPrompt } from "@scarlet/shared";
import { createApp, type ScarletApp } from "../app.js";
import { accessToken } from "../auth.js";
import { appendTaskEvent, createTask, saveTask } from "./tasks.js";
import { storeVersion } from "./timeline.js";
import * as machine from "./machine.js";

let dataDir: string;
let app: ScarletApp;
let project: Project;
let hostId: string;
const editor = { type: "human", name: "Editor" } as const;
const scarlet = { type: "scarlet", name: "Scarlet" } as const;

beforeEach(async () => {
  // These tests can claim a frame check before macOS has returned its first memory sample.
  vi.spyOn(machine, "effectiveRenderLimits").mockReturnValue({ concurrency: 2, burst: 0, lowMemory: false });
  dataDir = await mkdtemp(join(tmpdir(), "scarlet-lifecycle-"));
  app = createApp({ dataDir, env: {}, log: () => {} });
  project = app.ctx.repos.projects.insert(createProject("Lifecycle fixture"));
  hostId = (await api<{ host: { id: string } }>("POST", "/hosts/register", { name: "test", platform: "test",
    agents: ["claude", "codex", "gemini"].map(id => ({ id, installed: true })) })).body.host.id;
});
afterEach(async () => {
  vi.restoreAllMocks();
  await app.ctx.close();
  await rm(dataDir, { recursive: true, force: true });
});

async function api<T = unknown>(method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<{ status: number; body: T }> {
  const all = new Headers({ Authorization: `Bearer ${accessToken(app.ctx)}`, ...headers });
  if (body !== undefined) all.set("Content-Type", "application/json");
  const res = await app.app.request("/api" + path, { method, headers: all, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: res.status, body: await res.json().catch(() => null) as T };
}

it("tells the editor in plain words when their answer has nothing to go to", async () => {
  const task = createTask(app.ctx, { projectId: project.id, kind: "edit", agent: "claude", instruction: "Tighten the intro", createdBy: editor });
  const answer = async () => (await api<{ error: { code: string; message: string } }>("POST", `/tasks/${task.id}/answer`, { text: "The first." })).body.error;
  // In line, and asking nothing.
  expect(await answer()).toEqual({ code: "no_question", message: "Scarlet isn’t waiting for an answer any more." });
  await api("POST", `/tasks/${task.id}/cancel`);
  expect(await answer()).toEqual({ code: "task_finished", message: "This request has already stopped." });
  saveTask(app.ctx, { ...app.ctx.repos.tasks.get(task.id)!, state: "done" });
  expect(await answer()).toEqual({ code: "task_finished", message: "This request has already finished." });
  // An event from a host for the same request keeps the engine's own wording: it isn't the editor's to read.
  expect(() => appendTaskEvent(app.ctx, app.ctx.repos.tasks.get(task.id)!, { type: "log", text: "late" })).toThrow("task is already done");
});

it("preserves a follow-up question when a delayed answer arrives for a previous question on the same task", async () => {
  const task = await request();
  const question = "Which take?";
  await api("POST", `/tasks/${task.id}/question`, { startedAt: task.startedAt, text: question });
  // The first question dates from before this run, even when both HTTP requests finish in one clock tick.
  saveTask(app.ctx, { ...get(task.id), questionAt: "2025-01-01T12:00:00.000Z" });
  const first = get(task.id);
  const answer = (expectedQuestion: { question: string; questionAt?: string }) =>
    api<{ error?: { code: string } }>("POST", `/tasks/${task.id}/answer`, { text: "The first.", expectedQuestion });
  expect((await answer({ question, questionAt: first.questionAt })).status).toBe(200);

  const resumed = await claim(task.id);
  await api("POST", `/tasks/${task.id}/question`, { startedAt: resumed!.startedAt, text: question });
  const next = get(task.id);
  expect(next.questionAt).toBeDefined();
  expect(next.questionAt).not.toBe(first.questionAt);
  for (const stale of [{ question, questionAt: first.questionAt }, { question: "Use a caption?" }]) {
    const result = await answer(stale);
    expect(result.status).toBe(409);
    expect(result.body.error?.code).toBe("question_changed");
  }
  expect(get(task.id)).toMatchObject({ state: "waiting_for_user", question, questionAt: next.questionAt });
  expect((await answer({ question, questionAt: next.questionAt })).status).toBe(200);
});

/** The host's claim of one queued task, or null when it can't be claimed now. */
const claim = async (id: string) => (await api<{ task: Task | null }>("POST", `/hosts/${hostId}/claim`, { taskId: id })).body.task ?? null;
const prompt = async (id: string, fresh = false) => (await api<TaskPrompt>("GET", `/tasks/${id}/prompt${fresh ? "?fresh=1" : ""}`)).body;
const get = (id: string) => app.ctx.repos.tasks.get(id)!;
const attemptOf = (task: Task) => ({ [TASK_HEADER]: task.id, [ATTEMPT_HEADER]: task.startedAt! });
const checksOf = (task: Task, kind: "learning_check" | "area_check") =>
  app.ctx.repos.tasks.select("kind = ? AND json_extract(json, '$.context.checksTaskId') = ?", [kind, task.id], "created_at, rowid");
const quit = (task: Task) => api("POST", `/tasks/${task.id}/complete`, { state: "cancelled", interrupted: true, ifStartedAt: task.startedAt });

/** A request the editor sent, claimed by the host. */
async function request(instruction = "Tighten the intro", agent = "claude", context: Task["context"] = {}) {
  const task = createTask(app.ctx, { projectId: project.id, kind: "edit", agent: agent as Task["agent"], instruction, context, createdBy: editor });
  return (await claim(task.id))!;
}
const dialoguePass = (agent = "claude") => request("Cut the dialogue tight", agent, { dialogueOperation: "first-cut" });

/** A look at one frame that a request asked for. */
const look = (asker: Task, at: number) => createTask(app.ctx, { projectId: asker.projectId, kind: "area_check", agent: asker.agent,
  instruction: `What viewers may see at ${at} s`, context: { checksTaskId: asker.id, areaCheck: { mediaId: "screen", at } }, createdBy: scarlet });

/** A head that plays a recording's sound, as a pass's edit does. */
function audibleHead() {
  app.ctx.repos.projects.putMedia(project.id, { id: "cam", name: "Camera", kind: "video", path: "cam.mov", duration: 30 }, "ready");
  const { version } = storeVersion(app.ctx, project.id, timelineFromKeepRanges(project.id, "cam", [{ start: 0, end: 20 }]), { parent: null });
  app.ctx.repos.projects.update(project.id, { head: version });
  return version;
}

it("finishes a pass that says it is done as done, with what its repeat check left on record, and sends it back for nothing", async () => {
  const version = audibleHead();
  const task = await dialoguePass();
  // The pass's last check of the video as it plays still lists two findings, and one recording it couldn't read.
  const receipt = { version, remaining: 2, noFindings: false, unavailable: ["Couldn’t check cam: no transcript"], returns: 0 };
  saveTask(app.ctx, { ...get(task.id), state: "running", repeatAudit: receipt });
  const finished = (await api<{ task: Task }>("POST", `/tasks/${task.id}/complete`, { state: "done", summary: "Tightened the dialogue.", ifStartedAt: task.startedAt })).body.task;
  expect(finished).toMatchObject({ state: "done", summary: "Tightened the dialogue.", repeatAudit: receipt });
  expect(finished.error).toBeUndefined();
  expect(finished.interrupted).toBeUndefined();
  // Nothing was queued to check it again: no host is handed the request.
  expect(await claim(task.id)).toBeNull();
  expect(get(task.id).state).toBe("done");
});

it("resumes a stopped pass as an ordinary run, told the recap and never a closing check, and finishes it when it says done", async () => {
  const version = audibleHead();
  const task = await dialoguePass();
  saveTask(app.ctx, { ...get(task.id), state: "running", reply: "Tightened the dialogue.", repeatAudit: { version, remaining: 1, returns: 0 } });
  // Scarlet quit while the pass worked: the attempt that carries on keeps the pass's words and its receipt.
  await quit(get(task.id));
  const resumed = get(get(task.id).retryTaskId!);
  expect(resumed).toMatchObject({ state: "queued", resumeRootId: task.id, reply: "Tightened the dialogue.", repeatAudit: { version, remaining: 1, returns: 0 } });
  await claim(resumed.id);
  const told = await prompt(resumed.id, true);
  expect(told.instruction).toContain("Resume this interrupted request.");
  expect(told.instruction).not.toMatch(/closing check|nothing outstanding/);
  // Said done with the finding still listed, it is done.
  const done = (await api<{ task: Task }>("POST", `/tasks/${resumed.id}/complete`, { state: "done", ifStartedAt: get(resumed.id).startedAt })).body.task;
  expect(done).toMatchObject({ state: "done", repeatAudit: { version, remaining: 1 } });
  expect(await claim(resumed.id)).toBeNull();

  // The editor's own Resume of a pass an earlier engine stopped for findings outstanding is an ordinary run too: the
  // marks of that engine's closing check stay behind, and what the check measured goes on.
  const stopped = createTask(app.ctx, { projectId: project.id, kind: "edit", agent: "claude", instruction: "Cut the dialogue tight",
    context: { dialogueOperation: "first-cut" }, createdBy: editor });
  saveTask(app.ctx, { ...get(stopped.id), state: "failed", interrupted: true, finishedAt: new Date().toISOString(), reply: "Tightened the dialogue.",
    error: "The final audio check still has repeats, silences or divided sentences to resolve. Resume to finish checking the saved edit.",
    repeatAudit: { version, remaining: 2, returns: 2, totalReturns: 4, queuedAt: new Date().toISOString() } });
  const again = (await api<{ task: Task }>("POST", `/tasks/${stopped.id}/retry`, {})).body.task;
  expect(again).toMatchObject({ state: "queued", resumeRootId: stopped.id, reply: "Tightened the dialogue.", repeatAudit: { version, remaining: 2, returns: 0 } });
  expect(again.repeatAudit!.totalReturns).toBeUndefined();
  expect(again.repeatAudit!.queuedAt).toBeUndefined();
  await claim(again.id);
  expect((await prompt(again.id)).instruction).toContain("Resume this interrupted request.");

  // A finished pass whose closing check couldn't run under an earlier engine isn't sent back for it.
  const checked = createTask(app.ctx, { projectId: project.id, kind: "edit", agent: "claude", instruction: "Cut the dialogue tight",
    context: { dialogueOperation: "first-cut" }, createdBy: editor });
  saveTask(app.ctx, { ...get(checked.id), state: "done", finishedAt: new Date().toISOString(), reply: "Tightened the dialogue.",
    repeatAudit: { version, returns: 1, failed: "unexpected status 401 Unauthorized" } });
  expect((await api("POST", `/tasks/${checked.id}/retry`, {})).status).toBe(409);
  expect(get(checked.id)).toMatchObject({ state: "done" });
  expect(get(checked.id).retryTaskId).toBeUndefined();
});

it("finishes the closing checks an earlier engine left waiting when Scarlet starts, and lets one that asked the editor carry on", async () => {
  const version = "ver_played";
  const earlier = new Date(Date.now() - 60_000).toISOString();
  // Each in a project of its own, so none waits in line behind another.
  const passOfItsOwn = async () => {
    const own = app.ctx.repos.projects.insert(createProject("Closing check"));
    const task = createTask(app.ctx, { projectId: own.id, kind: "edit", agent: "claude", instruction: "Cut the dialogue tight",
      context: { dialogueOperation: "first-cut" }, createdBy: editor });
    return (await claim(task.id))!;
  };
  const sentBack = (over: Partial<Task> = {}) => (task: Task) => saveTask(app.ctx, { ...task, state: "queued", hostId: null, session: undefined, finishedAt: undefined,
    reply: "Tightened the dialogue.", repeatAudit: { version, remaining: 2, returns: 1, totalReturns: 1, queuedAt: new Date().toISOString() }, ...over });
  // Sent back after the pass said done, and not started.
  const waiting = sentBack()(await passOfItsOwn());
  // Sent back, then cut short by a quit while it checked: the attempt that carries on waits in line.
  const cut = sentBack()(await passOfItsOwn());
  await quit((await claim(cut.id))!);
  const carried = get(get(cut.id).retryTaskId!);
  expect(carried).toMatchObject({ state: "queued", repeatAudit: { returns: 1 } });
  // Sent back, and the check asked the editor a question they have answered: it carries on with the answer.
  const answered = sentBack()(await passOfItsOwn());
  const asking = (await claim(answered.id))!;
  await api("POST", `/tasks/${answered.id}/question`, { startedAt: asking.startedAt, text: "Cut the second restart?", sessionId: "check-session" });
  await api("POST", `/tasks/${answered.id}/answer`, { text: "Cut it" });
  // Sent back, and still asking.
  const asked = sentBack()(await passOfItsOwn());
  const asks = (await claim(asked.id))!;
  await api("POST", `/tasks/${asked.id}/question`, { startedAt: asks.startedAt, text: "Keep the cold open?" });
  // Finished, with a closing check that couldn't run.
  const failed = await passOfItsOwn();
  saveTask(app.ctx, { ...get(failed.id), state: "done", startedAt: earlier, finishedAt: new Date().toISOString(), reply: "Saved a tighter cut.",
    repeatAudit: { version, remaining: 1, returns: 1, failed: "unexpected status 401 Unauthorized" } });
  // Another request waiting its turn is no closing check.
  const other = createTask(app.ctx, { projectId: project.id, kind: "edit", agent: "claude", instruction: "Add a music bed", createdBy: editor });

  // Scarlet starts again on the same library.
  await app.ctx.close();
  app = createApp({ dataDir, env: {}, log: () => {} });
  for (const id of [waiting.id, carried.id]) {
    expect(get(id)).toMatchObject({ state: "done", reply: "Tightened the dialogue.", repeatAudit: { version, remaining: 2, returns: 1 } });
    expect(get(id).finishedAt).toBeDefined();
  }
  expect(get(answered.id)).toMatchObject({ state: "queued", session: { id: "check-session" } });
  expect(get(asked.id)).toMatchObject({ state: "waiting_for_user", question: "Keep the cold open?" });
  expect(get(failed.id)).toMatchObject({ state: "done", repeatAudit: { version, remaining: 1 } });
  expect(get(failed.id).repeatAudit!.failed).toBeUndefined();
  expect(get(other.id).state).toBe("queued");
  // The answered check resumes its own session with the answer, as any answered run does.
  hostId = (await api<{ host: { id: string } }>("POST", "/hosts/register", { name: "test", platform: "test",
    agents: ["claude", "codex", "gemini"].map(id => ({ id, installed: true })) })).body.host.id;
  await claim(answered.id);
  expect(await prompt(answered.id)).toMatchObject({ resumeSession: "check-session", instruction: 'The editor answered: "Cut it"\nContinue the task with that answer.' });
});

it("holds a request's read for a rule while editing is paused, and runs it on Resume", async () => {
  const asked = createTask(app.ctx, { projectId: project.id, kind: "edit", agent: "claude", instruction: "Always cut the ums", createdBy: editor });
  const [check] = checksOf(asked, "learning_check");
  await api("POST", `/projects/${project.id}/stop-editing`);
  expect(await claim(check!.id)).toBeNull();
  await api("POST", `/projects/${project.id}/resume-editing`);
  expect((await claim(check!.id))?.state).toBe("claimed");
});

it("stops the read for a rule of words the editor took back, under way or not, and keeps it for a request they stopped", async () => {
  // Taken back with ⌘Z while it ran: the check reading it stops, and can offer nothing after.
  const withdrawn = await request("Always cut the ums");
  const check = (await claim(checksOf(withdrawn, "learning_check")[0]!.id))!;
  expect((await api("POST", `/tasks/${withdrawn.id}/cancel?withdrawn=1`)).status).toBe(200);
  expect(get(check.id).state).toBe("cancelled");
  const skill = app.ctx.repos.skills.select("1=1", [], "name ASC").find(s => s.enabled)!;
  const offered = await api("POST", `/projects/${project.id}/tasks/${check.id}/learnings`, { rule: "Cut every um.", skill: skill.name }, attemptOf(check));
  expect(offered.status).toBe(409);
  expect(app.ctx.repos.learnings.count("project_id = ?", [project.id])).toBe(0);
  // Stopped with Stop this edit while it ran: the words stand, and the check reading them carries on.
  const stopped = await request("Keep my pauses under a second");
  const kept = (await claim(checksOf(stopped, "learning_check")[0]!.id))!;
  expect((await api("POST", `/tasks/${stopped.id}/cancel`)).status).toBe(200);
  expect(get(kept.id).state).toBe("claimed");
});

it("reads a request's words for a rule once, not again for its Retry or Resume", async () => {
  const failed = await request("Always cut the ums");
  await api("POST", `/tasks/${failed.id}/complete`, { state: "failed", error: "stalled", ifStartedAt: failed.startedAt });
  const retried = (await api<{ task: Task }>("POST", `/tasks/${failed.id}/retry`, {})).body.task;
  expect(retried.resumeRootId).toBeUndefined();
  expect(checksOf(failed, "learning_check")).toHaveLength(1);
  expect(checksOf(retried, "learning_check")).toHaveLength(0);
  await quit((await claim(retried.id))!);
  expect(checksOf(get(get(retried.id).retryTaskId!), "learning_check")).toHaveLength(0);
});

it("ends the looks a request asked for with it: stopped, paused or finished, and starts a look only while its request works", async () => {
  // Stopped: its looks stop, waiting or under way.
  const stopped = await request("Frame the demo");
  const [waiting, underWay] = [look(stopped, 30), look(stopped, 400)];
  expect((await claim(underWay.id))?.state).toBe("claimed");
  await api("POST", `/tasks/${stopped.id}/cancel`);
  expect([get(waiting.id).state, get(underWay.id).state]).toEqual(["cancelled", "cancelled"]);
  // A look stopped with its request can't set what it found.
  app.ctx.repos.projects.putMedia(project.id, { id: "screen", name: "Screen", kind: "video", path: "screen.mov", duration: 600 }, "ready");
  const set = await api<{ error: { code: string } }>("POST", `/projects/${project.id}/media/screen/show-area`, { set: [{ at: 400, area: [0, 0, 1, 1] }] }, attemptOf(get(underWay.id)));
  expect(set).toMatchObject({ status: 409, body: { error: { code: "inactive_task_attempt" } } });

  // Paused: the same.
  const paused = await request("Frame the demo");
  const pausedLook = look(paused, 30);
  await api("POST", `/projects/${project.id}/stop-editing`);
  expect(get(pausedLook.id).state).toBe("cancelled");
  // A request stopped or put back in line asks for no more looks.
  const asked = await api<{ error: { code: string } }>("POST", `/projects/${project.id}/media/screen/show-area/ask`, { seconds: [30], taskId: paused.id }, attemptOf(paused));
  expect(asked).toMatchObject({ status: 409, body: { error: { code: "inactive_task_attempt" } } });
  await api("POST", `/projects/${project.id}/resume-editing`);
  await api("POST", `/tasks/${get(paused.id).retryTaskId}/cancel`);

  // A look whose request is waiting its turn, or on the editor, doesn't start until the request works again.
  const queued = createTask(app.ctx, { projectId: project.id, kind: "edit", agent: "claude", instruction: "Frame the demo", createdBy: scarlet });
  const early = look(queued, 30);
  expect(await claim(early.id)).toBeNull();
  const working = (await claim(queued.id))!;
  expect((await claim(early.id))?.state).toBe("claimed");
  const later = look(working, 300);
  await api("POST", `/tasks/${queued.id}/question`, { startedAt: working.startedAt, text: "Which window?" });
  expect(await claim(later.id)).toBeNull();
  // Finished, it leaves no look waiting to start; one under way finishes, since what it finds is kept.
  await api("POST", `/tasks/${queued.id}/answer`, { text: "The browser" });
  const back = (await claim(queued.id))!;
  await api("POST", `/tasks/${queued.id}/complete`, { state: "done", ifStartedAt: back.startedAt });
  expect([get(early.id).state, get(later.id).state]).toEqual(["claimed", "cancelled"]);
});

it("keeps the answers a question offers until it is answered, from whichever process hands it over first", async () => {
  const task = createTask(app.ctx, { projectId: project.id, kind: "edit", agent: "claude", instruction: "Tighten the intro", createdBy: editor });
  const asking = (await claim(task.id))!;
  const choices = ["Keep the cold open", "Cut it"];
  // The MCP process hands it over with the answers to pick; the host's copy after it changes nothing.
  await api("POST", `/tasks/${task.id}/question`, { startedAt: asking.startedAt, text: "Keep the cold open?", choices });
  await api("POST", `/tasks/${task.id}/question`, { startedAt: asking.startedAt, text: "Keep the cold open?", sessionId: "s1" });
  expect(get(task.id)).toMatchObject({ state: "waiting_for_user", question: "Keep the cold open?", questionChoices: choices });
  expect(get(task.id).questionAt).toEqual(expect.any(String));
  // Answered, the question goes with its answers and question timestamp.
  await api("POST", `/tasks/${task.id}/answer`, { text: "Cut it" });
  expect([get(task.id).question, get(task.id).questionAt, get(task.id).questionChoices]).toEqual([null, undefined, undefined]);
  // The host hands the next one over first, without them: the MCP process's copy adds them.
  const again = (await claim(task.id))!;
  await api("POST", `/tasks/${task.id}/question`, { startedAt: again.startedAt, text: "Which take?", sessionId: "s1" });
  expect(get(task.id).questionChoices).toBeUndefined();
  await api("POST", `/tasks/${task.id}/question`, { startedAt: again.startedAt, text: "Which take?", choices: ["The first", "The second"] });
  expect(get(task.id).questionChoices).toEqual(["The first", "The second"]);
  // One answer alone, or more than four, isn't a choice: the question is refused as it came.
  expect((await api("POST", `/tasks/${task.id}/question`, { startedAt: again.startedAt, text: "Which take?", choices: ["The first"] })).status).toBe(400);
});

it("tells a resumed attempt where its run stands when it starts, not when it was put back in line", async () => {
  const task = await request("Mark the chapters");
  const ts = new Date().toISOString();
  const change = { id: "chg_chapters", projectId: project.id, fromVersion: "ver_a", toVersion: "ver_b", description: "Chapter markers",
    author: { type: "agent", name: "Claude" }, noteIds: [], timelineEdits: [], ranges: [], state: "ready", renders: [], taskId: task.id, createdAt: ts, updatedAt: ts };
  app.ctx.repos.changes.put(change as unknown as Change);
  await quit(task);
  const resumed = get(get(task.id).retryTaskId!);
  expect(resumed.instruction).toContain("Saved change chg_chapters [ready]");
  // While it waited its turn, the editor approved what the run had saved.
  app.ctx.repos.changes.put({ ...app.ctx.repos.changes.get(change.id)!, state: "approved" });
  await claim(resumed.id);
  const told = await prompt(resumed.id, true);
  expect(told.instruction).toContain("Saved change chg_chapters [approved]");
  expect(told.instruction).not.toContain("[ready]");
});

it("carries a paused run on in its CLI session on the same model, and a run the editor stopped in none", async () => {
  const task = await request("Tighten the intro");
  await api("POST", `/tasks/${task.id}/events`, { startedAt: task.startedAt, type: "log", text: "Claude Code session started", data: { kind: "init", sessionId: "session-1" } });
  const ts = new Date().toISOString();
  app.ctx.repos.changes.put({ id: "chg_intro", projectId: project.id, fromVersion: "ver_a", toVersion: "ver_b", description: "Tighter intro",
    author: { type: "agent", name: "Claude" }, noteIds: [], timelineEdits: [], ranges: [], state: "ready", renders: [], taskId: task.id,
    createdAt: ts, updatedAt: ts } as unknown as Change);
  const stopped = (await api<{ tasks: Task[] }>("POST", `/projects/${project.id}/stop-editing`)).body.tasks;
  const prior = stopped.find(t => t.id === task.id)!;
  const next = stopped.find(t => t.resumeRootId === task.id)!;
  // The host keeps the session's files for the attempt that carries on in it.
  expect(prior).toMatchObject({ state: "cancelled", retryTaskId: next.id, sessionCarriesOn: true });
  expect(next).toMatchObject({ state: "queued", resumesAfterProjectStop: true, session: { agent: "claude", id: "session-1" } });
  // While editing was paused, the editor kept what the run had saved.
  app.ctx.repos.changes.put({ ...app.ctx.repos.changes.get("chg_intro")!, state: "approved" });
  await api("POST", `/projects/${project.id}/resume-editing`);
  await claim(next.id);
  const resumed = await prompt(next.id);
  expect(resumed.resumeSession).toBe("session-1");
  // The session carries on, told of the pause and only what changed since: the session holds the request and its own
  // work, and never had the editor's decision on what it saved.
  expect(resumed.instruction).toMatch(/^The editor paused editing while you were working on this request, and has resumed it\.[^\n]*\n\nSince you stopped:\n/);
  expect(resumed.instruction).toContain("Saved change chg_intro [approved]");
  for (const held of ["Tighten the intro", "Resume this interrupted request."]) expect(resumed.instruction).not.toContain(held);
  // Its system prompt stays identical to the static prefix of the session's first prompt, with no volatile recap.
  expect(resumed.systemPrompt).not.toContain("Resume this interrupted request.");
  expect(resumed.systemPrompt).toContain("# You are editing a video in Scarlet");
  // The host found no such session: the recap goes to a fresh one.
  expect((await prompt(next.id, true)).instruction).toContain("Resume this interrupted request.");

  // Stop this edit ends the run and its session, and Resume starts a session of its own.
  await api("POST", `/tasks/${next.id}/cancel`);
  expect(get(next.id).sessionCarriesOn).toBeUndefined();
  const afterStop = (await api<{ task: Task }>("POST", `/tasks/${next.id}/retry`, {})).body.task;
  expect(afterStop.session).toBeUndefined();
  expect(get(next.id).sessionCarriesOn).toBeUndefined();
  await api("POST", `/tasks/${afterStop.id}/cancel`);

  // Cut short by a quit, a run carries on in its session as after a pause.
  const cutShort = await request("Trim the outro");
  saveTask(app.ctx, { ...get(cutShort.id), session: { agent: "claude", id: "session-2" } });
  await quit(cutShort);
  expect(get(cutShort.id).sessionCarriesOn).toBe(true);
  expect(get(get(cutShort.id).retryTaskId!).session).toEqual({ agent: "claude", id: "session-2" });
  await api("POST", `/tasks/${get(cutShort.id).retryTaskId}/cancel`);
  // Picked up on another model, a run starts a session of its own, and the one it left isn't kept for it.
  const quitAgain = await request("Add a title");
  saveTask(app.ctx, { ...get(quitAgain.id), session: { agent: "claude", id: "session-3" } });
  saveTask(app.ctx, { ...get(quitAgain.id), state: "failed", interrupted: true, finishedAt: new Date().toISOString() });
  const opus = (await api<{ task: Task }>("POST", `/tasks/${quitAgain.id}/retry`, { agent: "claude", model: "opus" })).body.task;
  expect(opus).toMatchObject({ model: "opus" });
  expect(opus.session).toBeUndefined();
  expect(get(quitAgain.id).sessionCarriesOn).toBeUndefined();

  // A Gemini run carries on in its agy session too.
  await api("POST", `/tasks/${opus.id}/cancel`);
  const gemini = await request("Add captions", "gemini");
  saveTask(app.ctx, { ...get(gemini.id), session: { agent: "gemini", id: "session-4" } });
  await quit(gemini);
  expect(get(gemini.id).sessionCarriesOn).toBe(true);
  expect(get(get(gemini.id).retryTaskId!).session).toEqual({ agent: "gemini", id: "session-4" });
  expect((await prompt(get(gemini.id).retryTaskId!)).resumeSession).toBe("session-4");
});

it("tells a look at a frame nothing of the video's timeline or skills, and a request about one staged cut no whole diff", async () => {
  const { version } = storeVersion(app.ctx, project.id, timelineFromKeepRanges(project.id, "cam", [{ start: 0, end: 20 }]), { parent: null });
  app.ctx.repos.projects.update(project.id, { head: version });
  const asker = await request("Frame the demo");
  const frame = look(asker, 30);
  await claim(frame.id);
  const versions = vi.spyOn(app.ctx.repos.versions, "get");
  const skills = vi.spyOn(app.ctx.repos.skills, "select");
  expect((await prompt(frame.id)).instruction).toContain("30");
  expect(versions).not.toHaveBeenCalled();
  expect(skills).not.toHaveBeenCalled();

  // A staged cut's revision isn't shown the pass's whole diff, so it is never laid out for it.
  const ts = new Date().toISOString();
  app.ctx.repos.changes.put({ id: "chg_staged", projectId: project.id, fromVersion: "ver_gone", toVersion: "ver_gone_too", description: "Dialogue pass",
    author: { type: "agent", name: "Claude" }, noteIds: [], timelineEdits: [], ranges: [], state: "ready", renders: [], createdAt: ts, updatedAt: ts } as unknown as Change);
  const lines: string[] = [];
  app.ctx.log = line => lines.push(line);
  const revision = createTask(app.ctx, { projectId: project.id, kind: "revise", agent: "claude", instruction: "Later",
    context: { changeId: "chg_staged", cutIndex: 0, time: 12 }, createdBy: scarlet });
  expect((await prompt(revision.id)).instruction).toContain("Change chg_staged [ready]");
  expect(versions.mock.calls.some(([, version]) => version === "ver_gone" || version === "ver_gone_too")).toBe(false);
  expect(lines.filter(line => line.includes("without its diff"))).toEqual([]);
});

it("launches every request with its harness's own tools, a dialogue pass included, and a side check without", async () => {
  const OUTSIDE = "Scarlet refused {tool}: it reaches outside your task folder. Keep your files in the task folder, and read the project's footage and the video through Scarlet's tools. Carry on.";
  for (const agent of ["gemini", "claude", "codex"] as const) {
    for (const context of [{}, { dialogueOperation: "first-cut" as const }]) {
      const task = createTask(app.ctx, { projectId: project.id, kind: "edit", agent, instruction: "Show the article where I mention it", context, createdBy: scarlet });
      const launched = await api<TaskPrompt>("GET", `/tasks/${task.id}/prompt?workDir=${encodeURIComponent("/work/t/artifacts")}`).then(r => r.body);
      expect([launched.workspace, launched.refusedTool], agent).toEqual([true, OUTSIDE]);
      // The prompt says what the run has, and that B-roll and graphics are the editor's to ask for.
      expect(launched.systemPrompt).toContain("a shell, sandboxed to this task's folder");
      expect(launched.systemPrompt).toContain("B-roll and graphics are made when the editor asked for them, in their words or in a skill of theirs, never on your own initiative.");
    }
  }
  const asker = createTask(app.ctx, { projectId: project.id, kind: "edit", agent: "gemini", instruction: "Frame the demo", createdBy: scarlet });
  const aside = await prompt(look(asker, 4).id);
  expect([aside.workspace, aside.refusedTool]).toEqual([undefined,
    "Scarlet refused {tool}: only Scarlet's own tools (the scarlet MCP server) run here, with no shell or file tools. Carry on with the request using Scarlet's tools."]);
  expect(aside.systemPrompt).not.toContain("sandboxed");
});

it("hands off silently when switching models on an answer or on resume-editing, and carries thread Q&A and changes into follow-ups", async () => {
  // 1. Switch model when answering a question: clears old CLI session and gives the new model the structured work recap + Q&A.
  const asking = await request("Tighten the opening and clean up repeats");
  saveTask(app.ctx, { ...get(asking.id), session: { agent: "claude", id: "sess-claude" } });
  const ts = new Date().toISOString();
  app.ctx.repos.changes.put({
    id: "chg_part1", projectId: project.id, taskId: asking.id, threadId: asking.id,
    fromVersion: "ver_0", toVersion: "ver_1", description: "Trimmed opening false start",
    author: { type: "agent", name: "Claude" }, noteIds: [], timelineEdits: [], ranges: [], state: "ready", renders: [], createdAt: ts, updatedAt: ts,
  } as unknown as Change);
  appendTaskEvent(app.ctx, get(asking.id), { type: "log", text: "Dialogue scan · cam.mp4", data: { kind: "editor_progress", scanPage: { mediaId: "cam", from: 0, to: 120, end: 300 } } });
  appendTaskEvent(app.ctx, get(asking.id), { type: "log", text: "Trimmed the opening false start.", data: { kind: "editor_progress" } });
  appendTaskEvent(app.ctx, get(asking.id), { type: "question", text: "Should I keep the sigh at 1:12?" });

  const answered = (await api<{ task: Task }>("POST", `/tasks/${asking.id}/answer`, {
    text: "Cut the sigh too.", agent: "codex", model: "gpt-5.4", effort: "high",
  })).body.task;
  expect(answered).toMatchObject({ agent: "codex", model: "gpt-5.4", effort: "high", state: "queued" });
  expect(answered.session).toBeUndefined();

  const handoff = await prompt(asking.id);
  expect(handoff.resumeSession).toBeUndefined();
  expect(handoff.instruction).toContain("Continue this request after the editor’s answer.");
  expect(handoff.instruction).toContain("Trimmed the opening false start.");
  expect(handoff.instruction).toContain("Scanned source seconds on cam: 0–120");
  expect(handoff.instruction).toContain("Saved change chg_part1 [ready]");
  expect(handoff.instruction).toContain("Should I keep the sigh at 1:12?");
  expect(handoff.instruction).toContain("Cut the sigh too.");
  await api("POST", `/tasks/${asking.id}/cancel`);

  // Same-model answer (even with effort change) keeps the CLI session intact.
  const sameModel = await request("Clean up pauses");
  saveTask(app.ctx, { ...get(sameModel.id), model: "opus", session: { agent: "claude", id: "sess-keep" } });
  appendTaskEvent(app.ctx, get(sameModel.id), { type: "question", text: "Tight or natural?" });
  const kept = (await api<{ task: Task }>("POST", `/tasks/${sameModel.id}/answer`, {
    text: "Natural.", agent: "claude", model: "opus", effort: "high",
  })).body.task;
  expect(kept.session).toEqual({ agent: "claude", id: "sess-keep" });
  expect(kept.effort).toBe("high");
  expect((await prompt(sameModel.id)).resumeSession).toBe("sess-keep");
  await api("POST", `/tasks/${sameModel.id}/cancel`);

  // 2. Switch model when resuming paused project editing: updates paused task, clears old session + prior sessionCarriesOn.
  const running = await request("Color match B-cam");
  saveTask(app.ctx, { ...get(running.id), model: "opus", session: { agent: "claude", id: "sess-paused" } });
  await api("POST", `/projects/${project.id}/stop-editing`);
  const pausedId = get(running.id).retryTaskId!;
  expect(get(running.id).sessionCarriesOn).toBe(true);
  expect(get(pausedId).session).toEqual({ agent: "claude", id: "sess-paused" });

  const resumed = (await api<{ tasks: Task[] }>("POST", `/projects/${project.id}/resume-editing`, { agent: "codex", model: "gpt-5.4" })).body.tasks;
  expect(resumed[0]).toMatchObject({ id: pausedId, agent: "codex", model: "gpt-5.4" });
  expect(resumed[0]!.session).toBeUndefined();
  expect(get(running.id).sessionCarriesOn).toBeUndefined();
  expect((await prompt(pausedId)).resumeSession).toBeUndefined();
  await api("POST", `/tasks/${pausedId}/cancel`);

  // 3. Thread follow-up carries prior Q&A decisions, distinct editorial reply, and multiple recent changes across models.
  const first = createTask(app.ctx, { projectId: project.id, kind: "edit", agent: "claude", model: "opus", instruction: "Remove dead air", createdBy: scarlet });
  appendTaskEvent(app.ctx, get(first.id), { type: "question", text: "Keep music bed?" });
  appendTaskEvent(app.ctx, get(first.id), { type: "answer", text: "Yes, keep music bed." });
  saveTask(app.ctx, { ...get(first.id), state: "done", summary: "Removed 4 pauses.", reply: "Left breath pauses around the punchline intact.", finishedAt: ts });
  app.ctx.repos.changes.put({
    id: "chg_f0", projectId: project.id, taskId: first.id, threadId: first.id,
    fromVersion: "ver_0", toVersion: "ver_0b", description: "Early draft of opening cut",
    author: { type: "agent", name: "Claude" }, noteIds: [], timelineEdits: [], ranges: [], state: "rejected", replacedBy: "chg_f1", renders: [], createdAt: "2026-11-22T00:00:00Z", updatedAt: ts,
  } as unknown as Change);
  app.ctx.repos.changes.put({
    id: "chg_f1", projectId: project.id, taskId: first.id, threadId: first.id,
    fromVersion: "ver_0", toVersion: "ver_1", description: "Cut opening dead air",
    author: { type: "agent", name: "Claude" }, noteIds: [], timelineEdits: [], ranges: [], state: "approved", renders: [], createdAt: "2026-11-22T00:00:01Z", updatedAt: ts,
  } as unknown as Change);
  app.ctx.repos.changes.put({
    id: "chg_f2", projectId: project.id, taskId: first.id, threadId: first.id,
    fromVersion: "ver_1", toVersion: "ver_2", description: "Cut mid-roll dead air",
    author: { type: "agent", name: "Claude" }, noteIds: [], timelineEdits: [], ranges: [], state: "ready", renders: [], createdAt: "2026-11-22T00:00:02Z", updatedAt: ts,
  } as unknown as Change);

  const followUp = (await api<{ task: Task }>("POST", `/projects/${project.id}/tasks`, {
    kind: "edit", agent: "codex", model: "gpt-5.4", instruction: "Now tighten the outro too", context: { threadId: first.id },
  })).body.task;
  expect(followUp.instruction).toContain("Asked editor: Keep music bed?");
  expect(followUp.instruction).toContain("Editor answered: Yes, keep music bed.");
  expect(followUp.instruction).toContain("You replied: Removed 4 pauses.");
  expect(followUp.instruction).toContain("Your reply to the editor: Left breath pauses around the punchline intact.");
  expect(followUp.instruction).toContain('Earlier change: "Early draft of opening cut" (replaced by chg_f1, which holds its cuts now; the editor made no decision on it).');
  expect(followUp.instruction).toContain('Earlier change: "Cut opening dead air" (approved).');
  expect(followUp.instruction).toContain('Latest change: "Cut mid-roll dead air" (ready).');
  await api("POST", `/tasks/${followUp.id}/cancel`);

  // 4. Late /question callback from the previous model's host cannot reattach its old session after an answer switches models.
  const raced = createTask(app.ctx, { projectId: project.id, kind: "edit", agent: "claude", model: "opus", instruction: "Trim pauses", createdBy: scarlet });
  const racedStarted = "2026-11-22T01:00:00.000Z";
  saveTask(app.ctx, { ...get(raced.id), state: "running", startedAt: racedStarted });
  // MCP asks first without a sessionId.
  await api("POST", `/tasks/${raced.id}/question`, { startedAt: racedStarted, text: "Keep intro?" });
  expect(get(raced.id).state).toBe("waiting_for_user");
  // Editor rejects api agent, then answers while switching to Codex before Claude's host sends its sessionId.
  expect((await api("POST", `/tasks/${raced.id}/answer`, { text: "Yes", agent: "api" })).status).toBe(400);
  expect((await api("POST", `/tasks/${raced.id}/answer`, { text: "Yes", agent: "codex", model: "gpt-5.4" })).status).toBe(200);
  expect(get(raced.id)).toMatchObject({ state: "queued", agent: "codex", model: "gpt-5.4" });
  expect(get(raced.id).session).toBeUndefined();
  // Claude's host finishes and posts its sessionId with the old startedAt; it must not be attached to Codex.
  await api("POST", `/tasks/${raced.id}/question`, { startedAt: racedStarted, text: "Keep intro?", sessionId: "claude-stale-sess" });
  expect(get(raced.id).session).toBeUndefined();
  expect((await prompt(raced.id)).resumeSession).toBeUndefined();
  await api("POST", `/tasks/${raced.id}/cancel`);

  // 5. Resuming a paused project rejects agent "api" without unpausing editing.
  await api("POST", `/projects/${project.id}/stop-editing`);
  expect((await api("POST", `/projects/${project.id}/resume-editing`, { agent: "api" })).status).toBe(400);
  expect(app.ctx.repos.projects.header(project.id)!.editingPaused).toBe(true);
  expect((await api("POST", `/projects/${project.id}/resume-editing`, {})).status).toBe(200);
});

it("cancels and suppresses learning checks when the chosen assistant is broken or rate-limited", async () => {
  // When an edit fails because the assistant itself is broken, its open learning_check is cancelled immediately.
  const broken = await request("Always tighten the pauses");
  const [firstCheck] = checksOf(broken, "learning_check");
  expect(firstCheck?.state).toBe("queued");
  await api("POST", `/tasks/${broken.id}/complete`, { state: "failed", error: "claude CLI not found on PATH", ifStartedAt: broken.startedAt });
  expect(get(firstCheck!.id).state).toBe("cancelled");

  // Another request on that broken assistant does not queue a doomed learning_check.
  const second = createTask(app.ctx, { projectId: project.id, kind: "edit", agent: "claude", instruction: "Never leave awkward silences", createdBy: editor });
  expect(checksOf(second, "learning_check")).toHaveLength(0);

  // Once a task on that assistant succeeds again, learning_check resumes normally.
  const claimed = (await claim(second.id))!;
  await api("POST", `/tasks/${second.id}/complete`, { state: "done", summary: "Done.", ifStartedAt: claimed.startedAt });
  const recovered = createTask(app.ctx, { projectId: project.id, kind: "edit", agent: "claude", instruction: "Keep jump cuts tight", createdBy: editor });
  expect(checksOf(recovered, "learning_check")).toHaveLength(1);
  const ok = (await claim(recovered.id))!;
  await api("POST", `/tasks/${recovered.id}/complete`, { state: "done", summary: "Done.", ifStartedAt: ok.startedAt });

  // Built-in button labels ("Reject edit" and "Add it") carry no editor prose and never spawn a learning_check.
  const rejected = createTask(app.ctx, {
    projectId: project.id, kind: "edit", agent: "claude", instruction: "The editor rejected the edit at 0:10.",
    context: { message: "Reject edit" }, createdBy: editor,
  });
  const added = createTask(app.ctx, {
    projectId: project.id, kind: "edit", agent: "claude", instruction: "The editor asked you to add what this to-do asks for.",
    context: { message: "Add it" }, createdBy: editor,
  });
  expect(checksOf(rejected, "learning_check")).toHaveLength(0);
  expect(checksOf(added, "learning_check")).toHaveLength(0);
  await api("POST", `/tasks/${rejected.id}/cancel`);
  await api("POST", `/tasks/${added.id}/cancel`);

  // A burst of queued requests whose agent then hits a rate limit cancels EVERY queued learning_check for that agent.
  const burst1 = createTask(app.ctx, { projectId: project.id, kind: "edit", agent: "claude", instruction: "Trim breath before intros", createdBy: editor });
  const burst2 = createTask(app.ctx, { projectId: project.id, kind: "edit", agent: "claude", instruction: "Tighten every outro", createdBy: editor });
  const [check1] = checksOf(burst1, "learning_check");
  const [check2] = checksOf(burst2, "learning_check");
  expect(check1?.state).toBe("queued");
  expect(check2?.state).toBe("queued");
  const claimedBurst = (await claim(burst1.id))!;
  await api("POST", `/tasks/${burst1.id}/complete`, { state: "failed", error: "5-hour limit reached", ifStartedAt: claimedBurst.startedAt });
  expect(get(check1!.id).state).toBe("cancelled");
  expect(get(check2!.id).state).toBe("cancelled");
});

it("stops background work when OpenCode asks the editor to sign in again", async () => {
  hostId = (await api<{ host: { id: string } }>("POST", "/hosts/register", { name: "OpenCode host", platform: "test",
    agents: [{ id: "opencode", installed: true, loggedIn: true }] })).body.host.id;
  const edit = await request("Always trim the intro", "opencode");
  const [check] = checksOf(edit, "learning_check");
  expect(check?.state).toBe("queued");
  // This is the safe instruction both hosts send in place of the provider's raw sign-in error.
  const error = "Run opencode auth login in a terminal, then refresh models in Scarlet.";
  await api("POST", `/tasks/${edit.id}/complete`, { state: "failed", error, ifStartedAt: edit.startedAt });
  expect(get(check!.id).state).toBe("cancelled");
  expect(app.ctx.repos.hosts.get(hostId)?.agents[0]?.loggedIn).toBe(false);
  const next = createTask(app.ctx, { projectId: project.id, kind: "edit", agent: "opencode", instruction: "Trim the intro", createdBy: editor });
  expect(checksOf(next, "learning_check")).toHaveLength(0);
});

it("does not give a waiting host another edit on a sign-in that failed during the wait", async () => {
  const edit = await request();
  const [check] = checksOf(edit, "learning_check");
  expect((await claim(check!.id))?.state).toBe("claimed");
  const poll = api<{ task: Task | null }>("POST", `/hosts/${hostId}/claim?wait=3`, { agents: ["claude", "codex"], checkAgents: [] });
  await vi.waitFor(() => expect(app.ctx.bus.listenerCount("task.queued")).toBeGreaterThan(0));

  await api("POST", `/tasks/${edit.id}/complete`, { state: "failed", error: "Not logged in · Please run /login", ifStartedAt: edit.startedAt });
  expect(get(check!.id).state).toBe("cancelled");
  expect(get(edit.id).retryTaskId).toBeUndefined();
  const next = createTask(app.ctx, { projectId: project.id, kind: "edit", agent: "claude", instruction: "Trim pauses", createdBy: editor });
  expect(checksOf(next, "learning_check")).toHaveLength(0);
  const other = app.ctx.repos.projects.insert(createProject("Other project"));
  const ready = createTask(app.ctx, { projectId: other.id, kind: "edit", agent: "codex", instruction: "Cut the intro", createdBy: editor });
  expect((await poll).body.task?.id).toBe(ready.id);
  expect(get(next.id).state).toBe("queued");
});

/** The host's report that a run ended. */
const end = (task: Task, body: object) => api<{ task: Task }>("POST", `/tasks/${task.id}/complete`, { ifStartedAt: task.startedAt, ...body });

it("holds the remaining edits after a burst of immediate failures and resumes them on the chosen model", async () => {
  const queue = (n: number, agent: Task["agent"] = "claude", projectId = project.id) => createTask(app.ctx, {
    projectId, kind: "edit", agent, instruction: `Edit ${n}`, createdBy: editor, wordsRead: true,
  });
  const edits = Array.from({ length: 6 }, (_, i) => queue(i));
  const otherModel = queue(8, "codex");
  const otherProject = queue(9, "claude", app.ctx.repos.projects.insert(createProject("Elsewhere")).id);
  for (const task of edits.slice(0, 3)) {
    const active = (await claim(task.id))!;
    expect(active.state).toBe("claimed");
    expect((await end(active, { state: "failed", error: "Couldn’t finish." })).status).toBe(200);
  }
  for (const task of edits.slice(3)) {
    expect(await claim(task.id)).toBeNull();
    expect(get(task.id)).toMatchObject({ state: "queued", heldAfterFailures: true, instruction: task.instruction, changeIds: [] });
  }
  expect(get(otherModel.id).heldAfterFailures).toBeUndefined();
  expect((await claim(otherProject.id))?.state).toBe("claimed");
  const resume = () => api<{ tasks: Task[] }>("POST", `/projects/${project.id}/resume-editing`, { agent: "gemini" });
  expect((await resume()).body.tasks.map(t => t.id)).toEqual(edits.slice(3).map(t => t.id));
  expect((await resume()).body.tasks).toEqual([]);
  expect(get(otherModel.id).agent).toBe("codex");
  for (const task of edits.slice(3)) {
    const active = (await claim(task.id))!;
    expect(active.heldAfterFailures).toBeUndefined();
    expect(active.agent).toBe("gemini");
    await end(active, { state: "done" });
  }
  expect((await claim(otherModel.id))?.agent).toBe("codex");
});

it("keeps a hold across restart, leaves other model choices alone and resumes the original queue without a switch", async () => {
  const queue = (model?: string) => createTask(app.ctx, {
    projectId: project.id, kind: "edit", agent: "claude", model, instruction: "Trim this clip", createdBy: editor, wordsRead: true,
  });
  const edits = Array.from({ length: 4 }, () => queue("first"));
  const other = queue("second");
  for (const edit of edits.slice(0, 3)) await end((await claim(edit.id))!, { state: "failed", error: "Couldn’t start." });
  const last = edits.at(-1)!;
  expect(get(other.id).heldAfterFailures).toBeUndefined();
  expect((await api("POST", `/tasks/${other.id}/cancel`)).status).toBe(200);
  expect((await api("GET", "/under-way")).body).toMatchObject({ queued: 0 });
  await app.ctx.close();
  app = createApp({ dataDir, env: {}, log: () => {} });
  expect(get(last.id).heldAfterFailures).toBe(true);
  expect(await claim(last.id)).toBeNull();
  const result = await api<{ tasks: Task[] }>("POST", `/projects/${project.id}/resume-editing`, {});
  expect(result.body.tasks).toEqual([last]);
  expect((await claim(last.id))?.model).toBe("first");
});

it("does not hold edits after unrelated failures, slow runs, saved work or a success", async () => {
  const queue = (agent: Task["agent"] = "claude") => createTask(app.ctx, {
    projectId: project.id, kind: "edit", agent, instruction: "Try this edit", createdBy: editor, wordsRead: true,
  });
  const edits = [queue(), queue("codex"), queue(), queue(), queue(), queue(), queue(), queue(), queue(), queue(), queue()];
  for (const [i, task] of edits.entries()) {
    const active = (await claim(task.id))!;
    expect(active?.state).toBe("claimed");
    if (i === 3) saveTask(app.ctx, { ...active, workedMs: 60_000 });
    if (i === 6) saveTask(app.ctx, { ...active, changeIds: ["saved-change"] });
    await end(active, i === 9 ? { state: "done" } : { state: "failed", error: "Couldn’t finish." });
  }
});

it("resumes a limited request once on the chosen provider and carries its saved work forward", async () => {
  const task = await request("Tighten this section", undefined, { time: 12, end: 24 });
  const at = new Date().toISOString();
  app.ctx.repos.changes.put({
    id: "chg_opening", projectId: project.id, taskId: task.id, threadId: task.id,
    fromVersion: "ver_a", toVersion: "ver_b", description: "Trimmed opening",
    author: { type: "agent", name: "Assistant" }, noteIds: [], timelineEdits: [], ranges: [], state: "ready", renders: [],
    createdAt: at, updatedAt: at,
  } as unknown as Change);
  const failed = (await end(task, { state: "failed", error: "Usage limit reached" })).body.task;
  expect(failed.retryTaskId).toBeUndefined();
  const other = app.ctx.repos.hosts.get(hostId)!.agents.find(a => a.id !== task.agent)!;
  const retry = async () => (await api<{ task: Task }>("POST", `/tasks/${task.id}/retry`, { agent: other.id })).body.task;
  const resumed = await retry();
  expect(resumed).toMatchObject({ state: "queued", agent: other.id, resumeRootId: task.id,
    context: { threadId: task.id, time: 12, end: 24, message: task.instruction } });
  expect(resumed.instruction).toContain("Saved change chg_opening [ready]");
  expect((await retry()).id).toBe(resumed.id);
  expect(get(task.id).retryTaskId).toBe(resumed.id);
});

it("tries a request again by itself when its connection drops, then leaves it to the editor's Retry", async () => {
  const notice = "There was a network issue connecting to the server, please try again.";
  let task = await request("Show the price dropping", "gemini");
  for (let drop = 0; drop < 3; drop++) {
    saveTask(app.ctx, { ...get(task.id), session: { agent: "gemini", id: "session-1" } });
    // agy ends the turn as if it were done, and says the connection dropped as the last line of the model's words.
    const ended = (await end(task, { state: "done", summary: `Designing the chart.\n⚠ ${notice}` })).body.task;
    // The host is told to keep the session the next attempt carries on in.
    expect(ended).toMatchObject({ state: "failed", connectionLost: true, error: notice, sessionCarriesOn: true });
    const next = get(ended.retryTaskId!);
    expect(next).toMatchObject({ state: "queued", session: { agent: "gemini", id: "session-1" } });
    expect(next.connectionLost).toBeUndefined();
    // It waits a little first.
    expect(Date.parse(next.retryAfter!)).toBeGreaterThan(Date.now());
    expect(await claim(next.id)).toBeNull();
    saveTask(app.ctx, { ...next, retryAfter: new Date(Date.now() - 1000).toISOString() });
    task = (await claim(next.id))!;
    // Under way again, it no longer waits to reconnect.
    expect(task.retryAfter).toBeUndefined();
    expect((await prompt(task.id)).instruction).toMatch(/^Your connection dropped/);
  }
  // Still no connection: it has failed, and the editor can retry it.
  const lost = "Couldn’t reach Gemini: check your internet connection, then try again.";
  const failed = (await end(task, { state: "failed", error: lost })).body.task;
  expect(failed).toMatchObject({ state: "failed", connectionLost: true });
  expect(failed.retryTaskId).toBeUndefined();
  const retried = (await api<{ task: Task }>("POST", `/tasks/${failed.id}/retry`, {})).body.task;
  expect(retried.retryAfter).toBeUndefined();
  // The editor's Retry starts the tries afresh: a drop after it is tried again by itself, after the first wait.
  const droppedAgain = (await end((await claim(retried.id))!, { state: "failed", error: lost })).body.task;
  expect(droppedAgain).toMatchObject({ state: "failed", connectionLost: true });
  const again = get(droppedAgain.retryTaskId!);
  expect(Date.parse(again.retryAfter!) - Date.now()).toBeLessThanOrEqual(10_000);
  saveTask(app.ctx, { ...again, retryAfter: new Date(Date.now() - 1000).toISOString() });
  await end((await claim(again.id))!, { state: "done", summary: "Added the chart." });

  // Words about a network issue are only words, and a failure that trying again wouldn't fix isn't tried again.
  const done = await request("Trim the outro", "gemini");
  expect((await end(done, { state: "done", summary: "Cut the part about a network issue." })).body.task.state).toBe("done");
  const signedOut = await request("Trim the intro", "gemini");
  expect((await end(signedOut, { state: "failed", error: "Not signed in to Gemini." })).body.task.retryTaskId).toBeUndefined();
});

it("doesn't try again by itself a request its model's provider refused as sent, which it would refuse the same way again", async () => {
  for (const error of [
    "API Error: 400 {\"type\":\"error\",\"error\":{\"type\":\"invalid_request_error\",\"message\":\"prompt is too long: 215204 tokens > 200000 maximum\"},\"request_id\":\"req_011CVx3Lw4\"}",
    "API Error: 400 {\"type\":\"error\",\"error\":{\"type\":\"invalid_request_error\",\"message\":\"messages.41.content.1.image.source.base64: image exceeds 5 MB maximum: 7340032 bytes > 5242880 bytes\"}}",
    "API Error: 413 {\"type\":\"error\",\"error\":{\"type\":\"request_too_large\",\"message\":\"Request exceeds the maximum size\"}}",
  ]) {
    const ended = (await end(await request(), { state: "failed", error })).body.task;
    expect(ended).toMatchObject({ state: "failed", error });
    expect(ended.retryTaskId).toBeUndefined();
    expect(ended.connectionLost).toBeUndefined();
  }
  // A provider too busy to answer is tried again.
  const overloaded = "API Error: 529 {\"type\":\"error\",\"error\":{\"type\":\"overloaded_error\",\"message\":\"Overloaded\"}}";
  const busy = (await end(await request(), { state: "failed", error: overloaded })).body.task;
  expect(busy).toMatchObject({ state: "failed", connectionLost: true });
  expect(get(busy.retryTaskId!).retryAfter).toBeDefined();
});

it("tries a Gemini request again by itself when agy says its model couldn't be reached and the host reports the run failed", async () => {
  for (const error of ["Our servers are experiencing high traffic right now, please try again in a minute.", "Agent execution terminated due to error."]) {
    const ended = (await end(await request("Show the price dropping", "gemini"), { state: "failed", error })).body.task;
    expect(ended).toMatchObject({ state: "failed", connectionLost: true, error });
    expect(get(ended.retryTaskId!).retryAfter).toBeDefined();
    await api("POST", `/tasks/${ended.retryTaskId}/cancel`);
  }
  // Another agent saying the same is only words.
  const claude = (await end(await request(), { state: "failed", error: "Agent execution terminated due to error." })).body.task;
  expect(claude.retryTaskId).toBeUndefined();
});

it("honors Stop sent just as a dropped request was put back in line to reconnect", async () => {
  const first = await request();
  const dropped = (await end(first, { state: "failed", error: "There was a network issue connecting to the server, please try again." })).body.task;
  const next = get(dropped.retryTaskId!);
  expect(next).toMatchObject({ state: "queued", resumeRootId: first.id, reconnects: 1 });
  const stop = `/projects/${project.id}/tasks/${first.id}/cancel`;
  // Removing a queue entry that already started must never stop a run.
  await api("POST", stop + "?queuedOnly=1");
  expect(get(next.id).state).toBe("queued");
  expect((await api("POST", stop)).body).toMatchObject({ task: { id: next.id, state: "cancelled" } });
  expect(get(next.id).state).toBe("cancelled");
  expect(get(first.id).state).toBe("failed");
});

it("stops the current automatic attempt even after it has reconnected more than once", async () => {
  const first = await request();
  let active = first;
  for (let drop = 0; drop < 2; drop++) {
    const ended = (await end(active, { state: "failed", error: "There was a network issue connecting to the server, please try again." })).body.task;
    const next = get(ended.retryTaskId!);
    saveTask(app.ctx, { ...next, retryAfter: new Date(Date.now() - 1000).toISOString() });
    active = (await claim(next.id))!;
    expect(active.state).toBe("claimed");
  }
  await api("POST", `/tasks/${first.id}/cancel`);
  expect(get(active.id).state).toBe("cancelled");
});

it("leaves a fresh retry alone if a late Stop arrives for an earlier run", async () => {
  const first = await request();
  await end(first, { state: "failed", error: "Usage limit reached" });
  const retry = (await api<{ task: Task }>("POST", `/tasks/${first.id}/retry`, {})).body.task;
  await api("POST", `/tasks/${first.id}/cancel`);
  expect(get(retry.id).state).toBe("queued");
});

it("no longer says a run is reconnecting once it is back, so its question's answer puts it in line as any answer does", async () => {
  const first = await request("Show the price dropping", "gemini");
  saveTask(app.ctx, { ...get(first.id), session: { agent: "gemini", id: "session-1" } });
  const dropped = (await end(first, { state: "failed", error: "There was a network issue connecting to the server, please try again." })).body.task;
  saveTask(app.ctx, { ...get(dropped.retryTaskId!), retryAfter: new Date(Date.now() - 1000).toISOString() });
  const task = (await claim(dropped.retryTaskId!))!;
  await api("POST", `/tasks/${task.id}/question`, { startedAt: task.startedAt, text: "Which price?" });
  expect((await api("POST", `/tasks/${task.id}/answer`, { text: "The second." })).status).toBe(200);
  const answered = get(task.id);
  expect(answered.state).toBe("queued");
  expect(answered.retryAfter).toBeUndefined();
  expect((await prompt((await claim(task.id))!.id)).instruction).toMatch(/^The editor answered: "The second\."/);
});

it("persists sessionId on completion and auto-retries a host-stalled run with backoff", async () => {
  const first = await request("Tighten the intro", "claude");
  const stalled = (await end(first, {
    state: "failed",
    interrupted: true,
    error: "stalled: the agent wrote nothing for 10 minutes",
    sessionId: "sess_stall_1",
  })).body.task;
  expect(stalled).toMatchObject({
    state: "failed",
    interrupted: true,
    sessionCarriesOn: true,
    session: { agent: "claude", id: "sess_stall_1" },
  });
  expect(stalled.retryTaskId).toBeDefined();
  const retry = get(stalled.retryTaskId!);
  expect(retry).toMatchObject({
    state: "queued",
    session: { agent: "claude", id: "sess_stall_1" },
  });
  expect(Date.parse(retry.retryAfter!)).toBeGreaterThan(Date.now());
});

it("auto-retries skill_edit, style_guide_edit, learn_from_video, and active hand_off runs on transient network drops, and cancels superseded tasks on heartbeat", async () => {
  const networkError = "There was a network issue connecting to the server, please try again.";
  for (const kind of ["skill_edit", "style_guide_edit", "learn_from_video"] as const) {
    const t = createTask(app.ctx, { projectId: project.id, kind, agent: "gemini", instruction: "Update it", createdBy: editor });
    const claimed = (await claim(t.id))!;
    const ended = (await end(claimed, { state: "failed", error: networkError })).body.task;
    expect(ended.retryTaskId).toBeDefined();
    const retry = get(ended.retryTaskId!);
    expect(retry.state).toBe("queued");
    await api("POST", `/tasks/${retry.id}/cancel`);
  }

  // An active parent task's hand_off retries on transient drop; once parent ends, a superseded task is returned on heartbeat.
  const parent = await request("Add a lower third", "claude");
  const handOff = createTask(app.ctx, {
    projectId: project.id,
    kind: "hand_off",
    agent: "gemini",
    instruction: "Build lower third",
    context: { checksTaskId: parent.id },
    createdBy: scarlet,
  });
  const claimedHandOff = (await claim(handOff.id))!;
  const droppedHandOff = (await end(claimedHandOff, { state: "failed", error: networkError })).body.task;
  expect(droppedHandOff.retryTaskId).toBeDefined();
  expect(get(droppedHandOff.retryTaskId!).state).toBe("queued");

  // Heartbeat tells a reconnecting host to stop any task the server already marked failed or done.
  const hb = await api<{ cancelled: string[] }>("POST", `/hosts/${hostId}/heartbeat`, {
    agents: ["claude", "codex", "gemini"].map(id => ({ id, installed: true })),
    running: [droppedHandOff.id, parent.id],
  });
  expect(hb.status).toBe(200);
  expect(hb.body.cancelled).toEqual([droppedHandOff.id]);
});
