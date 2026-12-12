import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Task } from "@scarlet/shared";
import { packSeekableGraphic, seekableGraphicsSupported } from "@scarlet/render";
import { createProject } from "@scarlet/timeline";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createApp, type ScarletApp } from "../app.js";
import { accessToken } from "../auth.js";
import { persistUrlImport, releaseUrlImport } from "../services/ingest.js";
import { continueReadyRuns, continueWhenReady, retryTask } from "../services/taskRecovery.js";
import { transcribeMedia } from "../services/transcription.js";
import { OpenAIProvider } from "../transcribe/openai.js";
import { findLocalMatches } from "./existingMedia.js";
import { digest } from "./files.js";
import { quickFingerprint } from "./fileFingerprints.js";
import { askedFrom } from "./origin.js";
import { installRows, manifestForPeer, projectRows, snapshot, type Manifest } from "./projectSnapshot.js";

let dir: string, source: ScarletApp, receiver: ScarletApp, task: Task;
const engine = (name: string, env = {}) => createApp({ dataDir: join(dir, name), env, log: () => {} });
const install = (manifest: Manifest, names: Record<string, string> = {}) =>
  receiver.ctx.db.transaction(() => installRows(receiver.ctx, manifest, names))();

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "scarlet-transfer-history-"));
  source = engine("source");
  receiver = engine("receiver");
  const { ctx } = source;
  const project = ctx.repos.projects.insert(createProject("Interview"));
  ctx.paths.ensureProject(project.id);
  const now = new Date().toISOString();
  task = ctx.repos.tasks.put({
    id: "tsk_edit", projectId: project.id, kind: "edit", agent: "codex", instruction: "Sort the clips",
    createdBy: { type: "human", name: "Editor" }, state: "done", createdAt: now, context: { fromLinkedComputer: false },
    hostId: "hst_sender", session: { agent: "codex", id: "fixture" }, sessionWorkspaceId: "tsk_workspace",
    sessionCarriesOn: true, sessionWarmUntil: now, sessionRevokedFor: now, changeIds: [], question: null, summary: "Sorted",
    needsTranscripts: ["med_camera"], continueWhenReady: true,
  });
});

afterEach(async () => {
  await Promise.all([source.ctx.close(), receiver.ctx.close()]);
  vi.restoreAllMocks();
  await rm(dir, { recursive: true, force: true });
});

it("keeps separate media entries attached to their own copies when the same linked file moves twice", async () => {
  const { ctx } = source;
  const { projectId } = task;
  const path = join(dir, "interview.mov");
  await writeFile(path, "footage");
  for (const id of ["med_first", "med_second"]) {
    ctx.repos.projects.putMedia(projectId, { id, name: "Interview.mov", kind: "video", storage: "linked", path }, "ready");
  }
  const { manifest, revision } = await snapshot(ctx, projectId);
  expect(revision).toBe(digest(JSON.stringify(projectRows(ctx, projectId))));
  const serialized = manifestForPeer(manifest);
  expect(serialized).not.toContain(path);
  install(JSON.parse(serialized), { med_second: "med_returning" });
  for (const id of ["med_first", "med_returning"]) {
    expect(receiver.ctx.repos.projects.getMedia(id)?.path).toBe(id + ".mov");
  }
});

it("keeps active and interrupted downloads on the source and excludes abandoned partial files", async () => {
  const { ctx } = source;
  const { projectId } = task;
  const importId = crypto.randomUUID();
  const partial = ".url-" + importId + ".part";
  await writeFile(join(ctx.paths.media(projectId), partial), "abcdef");
  persistUrlImport(ctx, { projectId, importId, url: "https://example.org/recording.mp4" });
  await expect(snapshot(ctx, projectId)).rejects.toMatchObject({ code: "project_busy" });
  releaseUrlImport(ctx, importId);
  await expect(snapshot(ctx, projectId)).rejects.toMatchObject({ code: "project_busy" });
  ctx.db.prepare("DELETE FROM url_imports WHERE id=?").run(importId);
  const { files, manifest } = await snapshot(ctx, projectId);
  expect(files.map(file => file.name)).not.toContain("media/" + partial);
  expect(manifest.files.map(file => file.name)).not.toContain("media/" + partial);
});

it.skipIf(!seekableGraphicsSupported())("keeps graphics packed during reuse searches and sends original movies to older peers", async () => {
  const { ctx } = source;
  const { projectId } = task;
  const movie = join(ctx.paths.media(projectId), "med_title.mov");
  const bytes = Buffer.alloc(16_384, 42);
  await writeFile(movie, bytes);
  const { size, quickHash } = await quickFingerprint(movie);
  const packed = await packSeekableGraphic(movie, movie + ".zst");
  expect(packed).toBeDefined();
  await rm(movie);
  ctx.repos.projects.putMedia(projectId, {
    id: "med_title", name: "Title", kind: "graphic", path: "med_title.mov", hash: packed!.hash,
    provenance: { by: "agent" }, graphic: { source: "graphics/gfx_title/index.html" },
  }, "ready");

  expect(await findLocalMatches(ctx, [{ size, quickHash, sha256: packed!.hash }])).toEqual([{ status: "missing" }]);
  await expect(readFile(movie)).rejects.toMatchObject({ code: "ENOENT" });
  const { manifest, files } = await snapshot(ctx, projectId);
  expect(manifest.files.filter(f => f.name.startsWith("media/"))).toEqual([{ name: "media/med_title.mov", size }]);
  expect(files.find(f => f.isMedia)?.file).toBe(movie);
  expect(await readFile(movie)).toEqual(bytes);
  install(manifest);
  expect(receiver.ctx.repos.projects.getMedia("med_title")).toMatchObject({ path: "med_title.mov", hash: packed!.hash });

  // An interrupted restore may leave both files. The transfer still needs only the playable one.
  await packSeekableGraphic(movie, movie + ".zst");
  const retry = await snapshot(ctx, projectId);
  expect(retry.files.map(f => f.name)).not.toContain("media/med_title.mov.zst");
  expect(retry.manifest.files).toEqual(manifest.files);
});

async function recording() {
  const { projectId } = task;
  receiver.ctx.repos.settings.update({ transcription: { provider: "openai" } });
  const { revision } = receiver.ctx.repos.settings.transcriptionPolicy();
  for (const { ctx } of [source, receiver]) {
    ctx.paths.ensureProject(projectId);
    await writeFile(join(ctx.paths.media(projectId), "clip.wav"), "fixture");
  }
  source.ctx.repos.projects.putMedia(projectId, { id: "med_audio", kind: "audio", path: "clip.wav", name: "Recording",
    duration: 1, hasAudio: true, transcriptionOnImport: "openai", transcriptionRevisionOnImport: revision, transcriptionWorkspaceOnImport: "old-session" }, "ready");
  return (await snapshot(source.ctx, projectId)).manifest;
}

it("requires a new transcription request even when the receiver uses the same provider and revision", async () => {
  const provider = vi.spyOn(OpenAIProvider.prototype, "transcribe").mockResolvedValue({ segments: [] });
  install(await recording());
  await receiver.ctx.close();
  receiver = engine("receiver", { OPENAI_API_KEY: "fixture" });
  const { ctx } = receiver;
  while (ctx.pending.size) await Promise.allSettled([...ctx.pending]);
  const received = ctx.repos.projects.getMedia("med_audio")!;
  expect(received.transcriptionOnImport).toBeUndefined();
  expect(received.transcriptionRevisionOnImport).toBeUndefined();
  expect(received.transcriptionWorkspaceOnImport).toBeUndefined();
  expect(provider).not.toHaveBeenCalled();
  await transcribeMedia(ctx, task.projectId, received);
  expect(provider).toHaveBeenCalledTimes(1);
});

it("rejects active imports and accepts a paused recording left without a worker", async () => {
  const manifest = await recording();
  const row = manifest.rows.media![0]!;
  row.status = "ingesting";
  expect(() => install(manifest)).toThrow(/media is being prepared/);
  manifest.rows.projects![0]!.media_paused = 1;
  row.ingest_pid = 42;
  expect(() => install(manifest)).toThrow(/media is being prepared/);
  row.ingest_pid = null;
  install(manifest);
  const received = receiver.ctx.repos.projects.getMedia("med_audio")!;
  expect(received.status).toBe("ingesting");
  expect(received.transcriptionOnImport).toBeUndefined();
  expect(received.transcriptionRevisionOnImport).toBeUndefined();
  expect(received.transcriptionWorkspaceOnImport).toBeUndefined();
});

it("keeps moved history inert across startup and resumes only the local request automatically", async () => {
  source.ctx.repos.tasks.put({ ...task, id: "tsk_transcribe", kind: "transcribe", agent: "api", state: "failed",
    context: { mediaId: "med_camera", transcriptionWorkspace: "old-session" }, interrupted: true, retryAfter: new Date().toISOString() });
  const { manifest } = await snapshot(source.ctx, task.projectId);
  const moved = install(manifest, { [task.projectId]: "prj_returned", [task.id]: "tsk_returned" });
  for (const [app, projectId] of [[source, task.projectId], [receiver, moved]] as const) {
    app.ctx.repos.transcripts.put({ id: "tr_camera", projectId, mediaId: "med_camera", segments: [] });
  }
  await receiver.ctx.close();
  receiver = engine("receiver");
  const { ctx } = receiver;
  expect(continueReadyRuns(ctx)).toEqual([]);
  expect(ctx.repos.tasks.count("state = 'queued'")).toBe(0);
  const received = ctx.repos.tasks.get("tsk_returned")!;
  expect(received).toMatchObject({ state: "done", projectId: moved, hostId: null, summary: task.summary,
    needsTranscripts: ["med_camera"], context: { fromLinkedComputer: true } });
  for (const key of ["continueWhenReady", "session", "sessionWorkspaceId", "sessionCarriesOn", "sessionWarmUntil", "sessionRevokedFor"]) {
    expect(received).not.toHaveProperty(key);
  }
  const transcription = ctx.repos.tasks.get("tsk_transcribe")!;
  expect(transcription.context.transcriptionWorkspace).toBeUndefined();
  expect(transcription.interrupted).toBeUndefined();
  expect(transcription.retryAfter).toBeUndefined();
  const retry = retryTask(ctx, received.id);
  expect(retry).toMatchObject({ state: "queued", resumeRootId: received.id, context: { fromLinkedComputer: true } });
  expect(retry.session).toBeUndefined();
  expect(continueReadyRuns(source.ctx)).toMatchObject([{ state: "queued", context: { fromLinkedComputer: false } }]);
  expect(source.ctx.repos.tasks.get(task.id)?.session).toEqual(task.session);
});

it("keeps questions answerable without resuming a sender's CLI session", async () => {
  source.ctx.repos.tasks.put({ ...task, state: "waiting_for_user", question: "Which clip?", context: {} });
  install((await snapshot(source.ctx, task.projectId)).manifest);
  const response = await receiver.app.request("/api/tasks/" + task.id + "/answer", { method: "POST",
    headers: { Authorization: "Bearer " + accessToken(receiver.ctx), "Content-Type": "application/json" },
    body: JSON.stringify({ text: "The first." }) });
  expect(response.status).toBe(200);
  const answered = receiver.ctx.repos.tasks.get(task.id)!;
  expect(answered).toMatchObject({ state: "queued", context: { fromLinkedComputer: true } });
  expect(answered.session).toBeUndefined();
});

it("returns an unfinished skill approval to the editor before recovery can queue a skill edit", async () => {
  const learning = source.ctx.repos.learnings.put({ id: "lrn_rule", projectId: task.projectId, taskId: task.id,
    skillId: "skl_sound", state: "saving", approvedBy: task.createdBy, rule: "Retain ambient sound.", said: "Keep the ambience." });
  source.ctx.repos.learnings.put({ ...learning, id: "lrn_saved", state: "saved" });
  receiver.ctx.repos.skills.put({ id: learning.skillId, name: "sound", description: "Sound", content: "# Sound",
    scope: "team", ownerId: null, projectId: null, agents: [], enabled: true, version: 1 });
  install((await snapshot(source.ctx, task.projectId)).manifest);
  await receiver.ctx.close();
  receiver = engine("receiver");
  const { repos } = receiver.ctx;
  expect(repos.tasks.count("kind = 'skill_edit'")).toBe(0);
  expect(repos.learnings.get(learning.id)).toMatchObject({ rule: learning.rule, state: "suggested" });
  expect(repos.learnings.get(learning.id)?.approvedBy).toBeUndefined();
  expect(repos.learnings.get("lrn_saved")?.state).toBe("saved");
});

it("rejects invalid, inconsistent or out-of-project task references after all replacements", async () => {
  const { manifest } = await snapshot(source.ctx, task.projectId);
  const row = manifest.rows.tasks![0]!;
  for (const invalid of [{ id: "tsk_other" }, { projectId: "prj_other" }, { kind: "transcribe" }, { agent: "claude" },
    { state: "cancelled" }, { instruction: undefined }, { resumeRootId: "tsk_other" }, { retryTaskId: "tsk_other" }]) {
    row.json = JSON.stringify({ ...task, ...invalid });
    expect(() => install(manifest)).toThrow(/invalid task record/i);
  }
  row.json = JSON.stringify(task);
  manifest.external[task.id] = "tsk_other";
  expect(() => install(manifest)).toThrow(/invalid task record/i);
  manifest.external = { done: "queued" };
  expect(() => install(manifest)).toThrow(/active or queued/i);
  expect(receiver.ctx.repos.projects.header(task.projectId)).toBeFalsy();
});

it("remembers who asked for a deferred continuation after the linked request returns", async () => {
  const { ctx } = source;
  ctx.repos.tasks.put({ ...task, continueWhenReady: undefined });
  ctx.repos.tasks.put({ ...task, id: "tsk_camera", kind: "transcribe", agent: "api", state: "running", context: { mediaId: "med_camera" } });
  const { resumed } = await askedFrom(true, async () => continueWhenReady(ctx, task.id, true));
  expect(resumed).toBeUndefined();
  ctx.repos.transcripts.put({ id: "tr_camera", projectId: task.projectId, mediaId: "med_camera", segments: [] });
  expect(continueReadyRuns(ctx)).toMatchObject([{ state: "queued", context: { fromLinkedComputer: true } }]);
});
