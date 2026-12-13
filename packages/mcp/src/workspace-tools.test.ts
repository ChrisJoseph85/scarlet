import { mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import {
  AgentId,
  exportOfferRange,
  offersExport,
  ScarletClient,
  type Skill,
  type Task,
  type WorkspaceStateResponse,
  type WorkspaceStateSummary,
} from "@scarlet/shared";
import { emptyTimeline } from "@scarlet/timeline";
import { makeState, startMockServer, type MockServer } from "./mock-server.js";
import { buildSystemPrompt, formatWorkspaceStatus } from "./prompt.js";
import { createScarletMcpServer, type ScarletMcpContext } from "./server.js";

const WORKSPACE_TOOL_NAMES = [
  "edits_list",
  "edit_manage",
  "mix_list",
  "mix_manage",
  "version_history",
  "version_restore",
  "tasks_list",
  "task_manage",
  "scarlet_status",
  "project_update",
  "media_manage",
  "note_manage",
  "learning_manage",
  "skill_manage",
  "style_guide_manage",
  "settings_update",
  "export_manage",
] as const;

let mock: MockServer;
let stderr: ReturnType<typeof vi.spyOn>;

const textOf = (r: CallToolResult) =>
  r.content.filter(c => c.type === "text").map(c => (c as { text: string }).text).join("\n");
const jsonOf = <T = Record<string, unknown>>(r: CallToolResult): T => JSON.parse(textOf(r)) as T;
const reply = (
  res: Parameters<NonNullable<MockServer["state"]["extra"]>>[1],
  body: unknown,
  status = 200,
) => {
  res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
  return true;
};

async function connect(ctx: Partial<ScarletMcpContext> = {}) {
  const server = createScarletMcpServer(new ScarletClient({ baseUrl: mock.url, token: "tok" }), {
    projectId: "prj_test",
    agent: "claude",
    author: { type: "agent", id: "claude", name: "claude", model: "opus" },
    ...ctx,
  });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  const client = new Client({ name: "workspace-tools-test", version: "0" });
  await client.connect(b);
  return client;
}

const call = async (c: Client, name: string, args: Record<string, unknown> = {}) =>
  await c.callTool({ name, arguments: args }) as CallToolResult;

const ok = async (c: Client, name: string, args: Record<string, unknown> = {}) => {
  const r = await call(c, name, args);
  expect(r.isError, textOf(r)).toBeFalsy();
  return r;
};

function sampleSummary(overrides: Partial<WorkspaceStateSummary> = {}): WorkspaceStateSummary {
  return {
    currentBranch: "main",
    activeBranchInUi: "main",
    editingPaused: false,
    mediaPaused: false,
    archived: false,
    counts: {
      needsReview: 2,
      safeEdits: 3,
      working: 1,
      done: 4,
    },
    mixes: [
      {
        name: "main",
        head: "v2",
        isCurrent: true,
        isActiveInUi: true,
        duration: 120,
        settings: { width: 1920, height: 1080, fps: 30, aspect: "16:9", background: "#000000" },
        counts: {
          needsReview: 2,
          safeEdits: 3,
          working: 1,
          done: 4,
          queuedTasks: 1,
          runningTasks: 1,
          waitingQuestions: 0,
        },
      },
      {
        name: "Short 1",
        head: "v_short1",
        isCurrent: false,
        isActiveInUi: false,
        duration: 42,
        settings: { width: 1080, height: 1920, fps: 30, aspect: "9:16", background: "#000000" },
        counts: {
          needsReview: 0,
          safeEdits: 1,
          working: 0,
          done: 2,
          queuedTasks: 0,
          runningTasks: 0,
          waitingQuestions: 0,
        },
      },
    ],
    tasks: {
      running: 1,
      queued: 1,
      waitingForAnswer: 0,
      handOffs: 0,
      transcribing: 1,
      failed: 0,
    },
    openNotes: 1,
    fileNotes: 1,
    pendingLearnings: 2,
    activeExports: 1,
    activeYoutubeUploads: 1,
    mediaProcessing: {
      total: 2,
      ready: 2,
      ingesting: 0,
      failed: 0,
      missing: 0,
      transcribing: 1,
    },
    ...overrides,
  };
}

function makeTask(overrides: Partial<Task> = {}): Task {
  return {
    id: "tsk_self",
    projectId: "prj_test",
    kind: "edit",
    agent: "claude",
    model: "claude-opus-4-6",
    effort: "high",
    instruction: "Tighten the intro",
    context: { branch: "main", message: "Tighten the intro" },
    state: "running",
    createdAt: "2026-12-01T00:00:00Z",
    updatedAt: "2026-12-01T00:00:00Z",
    ...overrides,
  } as Task;
}

beforeAll(async () => {
  mock = await startMockServer(makeState());
});
afterAll(() => mock.close());

let pristineMedia: MockServer["state"]["project"]["media"];
beforeEach(() => {
  pristineMedia = mock.state.project.media;
  mock.requests.length = 0;
  mock.state.project.head = "v2";
  mock.state.project.branch = "main";
  mock.state.timeline = { ...emptyTimeline("prj_test"), version: "v2" };
  stderr = vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  stderr.mockRestore();
  mock.state.project.media = pristineMedia;
  mock.state.extra = undefined;
  mock.state.skills = [];
  mock.state.notes = [];
});

describe("chat media import", () => {
  const task = makeTask({
    startedAt: "2026-12-10T12:00:00Z", createdBy: { type: "human", name: "Editor" },
    instruction: "Find B cam, C cam and the wave file in Downloads and clean up the interview.",
    context: { dialogueOperation: "none" },
  });
  const matchId = "d41122fb-922c-49e0-a827-fe777e3acded";
  const search = { folder: "Downloads", terms: ["B cam", "C cam", "wave file"] };

  it("offers opaque matches in an empty project, then waits for the selected recording with the same attempt", async () => {
    mock.state.project.media = [];
    const project = { project: mock.state.project, timeline: null };
    expect(buildSystemPrompt({ task, project, skills: [] })).toContain("media_find");
    const match = { matchId, name: "B-cam.mov", size: 8000, modifiedAt: task.startedAt, terms: ["B cam"] };
    const media = { id: "m_cam", name: match.name, kind: "video", path: "/private/project/original.mov" };
    mock.state.extra = (req, res) => {
      if (req.path.endsWith("/find-local")) return reply(res, { matches: [{ ...match, path: media.path }], limited: false, unreadable: 1 });
      if (req.path.endsWith("/import-match")) return reply(res, { media: { ...media, status: "ingesting" } });
      if (req.path.endsWith("/media")) return reply(res, { media: [{ ...media, status: "ready", duration: 12 }] });
      return false;
    };
    const c = await connect({ task, taskId: task.id });
    try {
      const { tools } = await c.listTools();
      const find = tools.find(t => t.name === "media_find");
      expect(find?.description).toContain("task_question");
      expect(find?.annotations?.readOnlyHint).toBe(false); // Opening a permission prompt is a side effect.
      expect(tools.find(t => t.name === "media_wait")?.inputSchema.properties).not.toHaveProperty("watch");
      expect(tools.find(t => t.name === "media_wait")?.annotations?.readOnlyHint).toBe(true);
      const fields = tools.find(t => t.name === "media_import")?.inputSchema.properties;
      expect(fields).toHaveProperty("matchIds");
      expect(fields).not.toHaveProperty("paths");
      expect(tools.some(t => t.name === "media_replace")).toBe(false);
      expect((await call(c, "media_replace", { mediaId: "m_cam", path: "/private/original.mov", align: "none" })).isError).toBe(true);
      const manage = tools.find(t => t.name === "media_manage");
      expect(JSON.stringify(manage)).not.toContain("relink");
      expect(manage?.inputSchema.properties).not.toHaveProperty("path");
      expect((await call(c, "media_manage", { action: "relink", mediaId: "m_cam", path: "/private/original.mov" })).isError).toBe(true);
      expect(jsonOf(await ok(c, "media_find", search))).toEqual({ matches: [match], limited: false, unreadable: 1 });
      expect(jsonOf(await ok(c, "media_import", { matchIds: [matchId, matchId] }))).toEqual({
        projectId: task.projectId, timedOut: false, media: [
          { mediaId: media.id, name: match.name, kind: "video", status: "ready", duration: 12 },
          { mediaId: media.id, name: match.name, kind: "video", status: "ready", duration: 12, deduplicatedFrom: media.id },
        ],
      });
      const requests = mock.requests.filter(r => r.path.startsWith("/projects/prj_test/media"));
      expect(requests.map(r => [r.method, r.path, r.body, r.query.toString()])).toEqual([
        ["POST", "/projects/prj_test/media/find-local", search, ""],
        ["POST", "/projects/prj_test/media/import-match", { matchId }, ""],
        ["GET", "/projects/prj_test/media", undefined, "mediaId=m_cam"],
      ]);
      for (const req of requests) expect(req.headers).toMatchObject({
        "x-scarlet-task": task.id, "x-scarlet-task-started-at": task.startedAt,
      });
    } finally { await c.close(); }
  });

  it("keeps media imported for this request in scope when a fresh session resumes after a question", () => {
    const media = { ...mock.state.project.media[0]!, addedAt: task.startedAt, provenance: { by: "human" as const, taskId: task.id } };
    const project = { project: { ...mock.state.project, media: [media] }, timeline: null };
    const qa = [{ question: "Which take?", answer: "Take two" }];
    expect(buildSystemPrompt({ task, project, qa, skills: [] })).not.toContain("added after this request");
    expect(buildSystemPrompt({ task: { ...task, id: "another" }, project, skills: [] })).toContain("added after this request");
  });

  it("refuses arbitrary paths, empty searches and oversized filters before contacting the engine", async () => {
    const c = await connect({ task, taskId: task.id });
    try {
      expect((await call(c, "media_import", { paths: ["/private/original.mov"] })).isError).toBe(true);
      expect((await call(c, "media_import", { matchIds: ["/private/original.mov"] })).isError).toBe(true);
      for (const terms of [[], [" "], ["x".repeat(129)], Array(13).fill("cam")]) {
        expect((await call(c, "media_find", { ...search, terms })).isError).toBe(true);
      }
      expect((await call(c, "media_find", { folder: search.folder })).isError).toBe(true);
      expect((await call(c, "media_find", { terms: search.terms })).isError).toBe(true);
      expect(mock.requests.some(r => r.path.includes("/media/"))).toBe(false);
    } finally { await c.close(); }
  });

  it("offers no chat imports outside a local editor’s active request", async () => {
    const project = { project: { ...mock.state.project, media: [] }, timeline: null };
    for (const changes of [
      { kind: "hand_off" }, { kind: "note" }, { kind: "revise" }, { state: "waiting_for_user" }, { startedAt: undefined },
      { createdBy: { type: "agent", name: "Helper" } }, { pendingHandOffs: { ids: ["t1"] } }, { stagedCutRevision: true },
      { context: { fromLinkedComputer: true } }, { context: { spawnedFromTaskId: "t1" } },
      { context: { changeId: "chg_1" } }, { context: { dialogueOperation: "local-pauses" } },
    ] satisfies Partial<Task>[]) {
      const other = { ...task, ...changes };
      expect(buildSystemPrompt({ task: other, project, skills: [] })).not.toContain("media_find");
      const c = await connect({ task: other, taskId: other.id });
      try {
        expect((await c.listTools()).tools.map(t => t.name).filter(n => /^media_(find|import|wait)$/.test(n))).toEqual([]);
      } finally { await c.close(); }
    }
    for (const ctx of [{ taskId: "unrelated" }, { taskId: task.id, taskStartedAt: "2026-12-10T12:00:01Z" }, { taskId: undefined }]) {
      const c = await connect({ ...ctx, task });
      try { expect((await c.listTools()).tools.map(t => t.name)).not.toContain("media_find"); }
      finally { await c.close(); }
    }
  });

  it("makes the local workflow discoverable to brief-tool hosts and only in an empty project’s prompt", async () => {
    const c = await connect({ task, taskId: task.id, capabilities: { images: true, audio: false, briefTools: true } });
    try {
      const help = textOf(await ok(c, "tool_help", { names: ["media_find", "media_import", "media_wait"] }));
      expect(help).toContain("matchIds");
      expect(help).toContain("task_question");
      expect(help).toContain("Confirm a misspelled folder first with a named choice such as Downloads");
      expect(help).toContain("wave file (includes .wav)");
      expect(help).toContain("continue the original edit");
      expect(help).not.toContain("Absolute file paths");
      expect(buildSystemPrompt({ task, project: { project: mock.state.project, timeline: null }, skills: [] })).not.toContain("media_find");
    } finally { await c.close(); }
  });
});

it.each(["narration_options", "narration_generate"])("passes cancellation to the engine during %s", async name => {
  const c = await connect({ allowProjectSwitch: true });
  const controller = new AbortController();
  let started = false, disconnected = false;
  let finish: (() => void) | undefined;
  mock.state.extra = (req, res) => {
    if (!req.path.startsWith("/projects/prj_test/narration/")) return false;
    res.once("close", () => { disconnected = !res.writableEnded; });
    finish = () => res.end("{}");
    started = true;
    return true;
  };
  try {
    const args = name === "narration_options" ? { list: "voices" } : { text: "A sample line." };
    const pending = c.callTool({ name, arguments: args }, undefined, { signal: controller.signal });
    await vi.waitFor(() => expect(started).toBe(true));
    controller.abort();
    await expect(pending).rejects.toBeDefined();
    await vi.waitFor(() => expect(disconnected).toBe(true));
    expect(mock.requests.filter(r => r.path.includes("/narration/"))).toHaveLength(1);
  } finally { finish?.(); await c.close(); }
});

describe("standalone media import and waiting", () => {
  const wav = { id: "m_voice", name: "Reel 1.wav", path: "/private/project/voice.wav", kind: "audio", hasAudio: true };
  const file = String.raw`C:\فیلم من\Narration\Reel 1.wav`;

  it("keeps path imports exclusive to standalone sessions, and labels only the wait as read-only", async () => {
    const task = makeTask();
    const editing = await connect({ task, taskId: task.id });
    const external = await connect({ allowProjectSwitch: true });
    try {
      const names = (await editing.listTools()).tools.map(t => t.name);
      expect(names).not.toContain("media_import");
      expect(names).not.toContain("media_wait");
      const { tools } = await external.listTools();
      expect(tools.map(t => t.name)).not.toContain("media_find");
      expect(tools.find(t => t.name === "media_import")?.inputSchema.properties).toHaveProperty("paths");
      expect(tools.find(t => t.name === "media_import")?.annotations?.readOnlyHint).toBe(false);
      expect(tools.find(t => t.name === "media_wait")?.annotations?.readOnlyHint).toBe(true);
    } finally {
      await editing.close();
      await external.close();
    }
  });

  it("waits for a new watched take and its words without disclosing paths or returning the old take", async () => {
    const c = await connect({ allowProjectSwitch: true });
    let reads = 0;
    mock.state.extra = (req, res) => {
      if (req.path === "/projects/prj_test/watched-folders") {
        const results = [{ name: wav.name, at: 40, mediaId: "m_old" }];
        if (++reads > 2) results.unshift({ name: wav.name, at: 41, mediaId: wav.id });
        return reply(res, { folders: [{ id: "f1", name: "Voice", folder: "/private/Voice", results }] });
      }
      if (req.path === "/projects/prj_test/media") return reply(res, { media: [{ ...wav, transcriptId: "t1" }] });
      return false;
    };
    try {
      const listing = await ok(c, "media_wait", { watch: {} });
      expect(textOf(listing)).not.toContain("/private");
      expect(jsonOf(listing)).toMatchObject({ folders: [{ id: "f1", name: "Voice", latestAt: 40 }] });
      const watch = { folderId: "f1", name: wav.name, after: 40 };
      const result = jsonOf(await ok(c, "media_wait", { watch, until: "transcribed", timeoutSeconds: 4 }));
      expect(result).toMatchObject({ projectId: "prj_test", timedOut: false, media: [{ mediaId: wav.id, transcribed: true }] });
      expect(reads).toBe(3);
      expect(mock.requests.every(r => r.method === "GET")).toBe(true);
    } finally { await c.close(); }
  });

  it("distinguishes a stopped folder, a failed file and a pending copy from valid media IDs", async () => {
    const c = await connect({ allowProjectSwitch: true });
    const watch = { folderId: "f1", name: wav.name };
    mock.state.extra = (req, res) => req.path === "/projects/prj_test/watched-folders" && reply(res, {
      folders: [{ id: "f1", name: "Voice", results: [{ name: wav.name, at: 42, error: "Unreadable recording" }] }],
    });
    try {
      for (const args of [{}, { watch, mediaIds: [wav.id] }, { watch: { name: wav.name } }, { watch: { ...watch, name: "../hidden" } }]) {
        expect((await call(c, "media_wait", args)).isError).toBe(true);
      }
      expect(mock.requests).toHaveLength(0);
      const stopped = await ok(c, "media_wait", { watch: { ...watch, folderId: "f2" } });
      expect(textOf(stopped)).toContain("no longer watches");
      expect(jsonOf(await ok(c, "media_wait", { watch }))).toMatchObject({
        timedOut: false, media: [{ status: "failed", reason: "Unreadable recording" }],
      });
      expect(jsonOf(await ok(c, "media_wait", { watch: { ...watch, after: 42 }, timeoutSeconds: 0.12 }))).toMatchObject({
        timedOut: true, media: [{ timedOut: true, status: "unknown" }],
      });
    } finally { await c.close(); }
  });

  it("sends paths unchanged to the authenticated project gate in sequence and preserves per-file results", async () => {
    const c = await connect({ allowProjectSwitch: true });
    let active = 0, peak = 0;
    mock.state.extra = async (req, res) => {
      if (req.path !== "/projects/prj_test/media/import-local") return false;
      peak = Math.max(peak, ++active);
      await new Promise(resolve => setTimeout(resolve, 15));
      active--;
      const { path } = req.body as { path: string };
      if (path === file) return reply(res, { media: { ...wav, status: "ingesting" } });
      if (path === "/existing.png") return reply(res, {
        media: { id: "m_still", name: "existing.png", kind: "image" }, deduplicatedFrom: "m_still",
      });
      return reply(res, { error: { code: "denied", message: "Allow this folder in Scarlet." } }, 403);
    };
    try {
      const result = jsonOf(await ok(c, "media_import", { paths: [file, "/blocked/a.wav", "/existing.png", file], wait: "none" }));
      expect(result).toEqual({ projectId: "prj_test", timedOut: false, media: [
        { mediaId: wav.id, name: wav.name, kind: "audio", status: "ingesting" },
        { status: "failed", name: "a.wav", reason: expect.stringContaining("Allow this folder") },
        { mediaId: "m_still", name: "existing.png", kind: "image", status: "ready", deduplicatedFrom: "m_still" },
        { mediaId: wav.id, name: wav.name, kind: "audio", status: "ingesting", deduplicatedFrom: wav.id },
      ] });
      expect(peak).toBe(1);
      expect(mock.requests.map(r => [r.method, r.path, r.headers.authorization, r.body])).toEqual(
        [file, "/blocked/a.wav", "/existing.png"].map(path => ["POST", "/projects/prj_test/media/import-local", "Bearer tok", { path }]),
      );
    } finally {
      await c.close();
    }
  });

  it("waits for imported IDs only, then follows the scoped transcript event until words are readable", async () => {
    const c = await connect({ allowProjectSwitch: true });
    mock.state.extra = (req, res) => {
      if (req.path.endsWith("/import-local")) return reply(res, { media: { ...wav, status: "ingesting" } });
      if (req.path === "/projects/prj_test/media") return reply(res, {
        media: [{ ...wav, duration: 9.5, status: "ready" }, { id: "ignored", status: "ingesting" }],
        transcriptions: { [wav.id]: { id: "tsk_voice", state: "running" } },
      });
      if (req.path === "/projects/prj_test/tasks/tsk_voice") return reply(res, {
        task: { state: "running", progress: { words: { fraction: 1 } } }, waited: true,
      });
      return false;
    };
    try {
      const result = jsonOf(await ok(c, "media_import", { paths: [file], wait: "transcribed", timeoutSeconds: 2 }));
      expect(result).toEqual({ projectId: "prj_test", timedOut: false, media: [
        { mediaId: wav.id, name: wav.name, kind: "audio", duration: 9.5, status: "ready", transcribed: true },
      ] });
      expect(mock.requests.map(r => [r.method, r.path, r.query.toString()])).toEqual([
        ["POST", "/projects/prj_test/media/import-local", ""],
        ["GET", "/projects/prj_test/media", "mediaId=m_voice&transcriptions=1"],
        ["GET", "/projects/prj_test/tasks/tsk_voice", "wait=transcript"],
      ]);
    } finally {
      await c.close();
    }
  });

  it("reports a resource hold at the media_wait deadline even before the first wait returns, and keeps readable words available", async () => {
    const c = await connect({ allowProjectSwitch: true });
    const held = { state: "running", progress: { stage: "queued", fraction: 0, blockedBy: "memory" } };
    mock.state.extra = (req, res) => {
      if (req.path === "/projects/prj_test/media") return reply(res, {
        media: [wav, { ...wav, id: "m_held" }, { ...wav, id: "m_ready" }],
        transcriptions: { [wav.id]: { ...held, id: "tsk_voice" }, m_held: { ...held, id: "tsk_held" }, m_ready: { ...held, id: "tsk_ready" } },
      });
      if (req.path.endsWith("/tasks/tsk_voice")) return reply(res, {
        task: { id: "tsk_voice", state: "running", progress: { stage: "queued", fraction: 0, blockedBy: "disk" } },
      });
      if (req.path.endsWith("/tasks/tsk_ready")) return reply(res, {
        task: { state: "running", progress: { stage: "aligning", blockedBy: "disk", words: { fraction: 1 } } },
      });
      return req.path.endsWith("/tasks/tsk_held");
    };
    try {
      const result = await ok(c, "media_wait", { mediaIds: [wav.id, "m_held", "m_ready"], until: "transcribed", timeoutSeconds: 0.2 });
      expect(jsonOf(result)).toMatchObject({ timedOut: true, media: [
        { mediaId: wav.id, status: "ready", transcribed: false, timedOut: true, reason: expect.stringMatching(/disk space.*resume automatically.*do not poll or retry/i) },
        { mediaId: "m_held", status: "ready", transcribed: false, timedOut: true, reason: expect.stringMatching(/memory.*resume automatically.*do not poll or retry/i) },
        { mediaId: "m_ready", status: "ready", transcribed: true },
      ] });
      expect(textOf(result)).not.toContain("Continue with media_wait");
      expect(mock.requests.filter(req => req.query.get("wait") === "transcript")).toHaveLength(3);
    } finally {
      await c.close();
    }
  });

  it("reports failures per ID without retrying failed transcription or starting paid work", async () => {
    const c = await connect({ allowProjectSwitch: true });
    mock.state.extra = (req, res) => req.path === "/projects/prj_test/media" && reply(res, {
      media: [wav, { ...wav, id: "m_bad", status: "failed", error: "Unsupported codec" },
        { ...wav, id: "m_gone", missing: true }, { ...wav, id: "m_silent", hasAudio: false },
        { ...wav, id: "m_done", transcriptId: "t_done" }, { ...wav, id: "m_off" }],
      transcriptions: { [wav.id]: { id: "tsk_failed", state: "failed", error: "Not enough memory" } },
    });
    try {
      const mediaIds = [wav.id, "m_bad", "m_gone", "m_silent", "m_done", "m_off", "m_unknown", wav.id];
      const result = jsonOf(await ok(c, "media_wait", { mediaIds, until: "transcribed", timeoutSeconds: 2 }));
      expect(result).toMatchObject({ timedOut: false, media: [
        { mediaId: wav.id, status: "failed", reason: "Not enough memory" },
        { mediaId: "m_bad", status: "failed", reason: "Unsupported codec" },
        { mediaId: "m_gone", status: "failed", reason: expect.stringMatching(/missing/i) },
        { mediaId: "m_silent", status: "failed", reason: expect.stringMatching(/no audio/i) },
        { mediaId: "m_done", status: "ready", transcribed: true },
        { mediaId: "m_off", status: "failed", reason: expect.stringContaining("media_manage") },
        { mediaId: "m_unknown", status: "failed", reason: expect.stringMatching(/project/i) },
        { mediaId: wav.id, status: "failed", reason: "Not enough memory" },
      ] });
      expect(mock.requests).toHaveLength(1);
      expect(mock.requests[0]!.query.getAll("mediaId")).toEqual([...new Set(mediaIds)]);
    } finally {
      await c.close();
    }
  });

  it("waits for ingest by default and stops querying finished files", async () => {
    const c = await connect({ allowProjectSwitch: true });
    let reads = 0;
    mock.state.extra = (req, res) => {
      if (req.path !== "/projects/prj_test/media") return false;
      return reply(res, { media: ++reads === 1
        ? [{ ...wav, status: "ingesting" }, { ...wav, id: "m_ready", duration: 2 }]
        : [{ ...wav, duration: 12, status: "ready" }] });
    };
    try {
      const result = jsonOf(await ok(c, "media_wait", { mediaIds: [wav.id, "m_ready"], timeoutSeconds: 4 }));
      expect(result).toMatchObject({ timedOut: false, media: [
        { mediaId: wav.id, status: "ready", duration: 12 },
        { mediaId: "m_ready", status: "ready", duration: 2 },
      ] });
      expect(mock.requests.map(r => r.query.toString())).toEqual(["mediaId=m_voice&mediaId=m_ready", "mediaId=m_voice"]);
    } finally {
      await c.close();
    }
  });

  it("stops submitting paths after the shared import deadline and keeps earlier successes", async () => {
    const c = await connect({ allowProjectSwitch: true });
    mock.state.extra = (req, res) => req.path.endsWith("/import-local") &&
      ((req.body as { path: string }).path === file ? reply(res, { media: wav }) : true);
    try {
      const result = jsonOf(await ok(c, "media_import", { paths: [file, "/pending.wav", "/later.wav"], timeoutSeconds: 0.2 }));
      expect(result).toMatchObject({ timedOut: true, media: [
        { mediaId: wav.id, status: "ready" },
        { name: "pending.wav", timedOut: true },
        { name: "later.wav", timedOut: true, reason: expect.stringMatching(/not attempted/i) },
      ] });
      expect(mock.requests.map(r => r.body)).toEqual([{ path: file }, { path: "/pending.wav" }]);
    } finally {
      await c.close();
    }
  }, 3000);

  it("keeps completed results and bounds the whole batch even when a transcript request never returns", async () => {
    const c = await connect({ allowProjectSwitch: true });
    mock.state.extra = (req, res) => {
      if (req.path === "/projects/prj_test/media") return reply(res, {
        media: [wav, { ...wav, id: "m_done", transcriptId: "t_done" }, { ...wav, id: "m_busy", status: "ingesting" }],
        transcriptions: { [wav.id]: { id: "tsk_voice", state: "running" } },
      });
      return req.path.endsWith("/tasks/tsk_voice");
    };
    try {
      const mediaIds = [wav.id, "m_done", "m_busy"];
      const result = jsonOf(await ok(c, "media_wait", { mediaIds, until: "transcribed", timeoutSeconds: 0.2 }));
      expect(result).toMatchObject({ timedOut: true, media: [
        { mediaId: wav.id, status: "ready", transcribed: false, timedOut: true },
        { mediaId: "m_done", status: "ready", transcribed: true },
        { mediaId: "m_busy", status: "ingesting", timedOut: true },
      ] });
      expect(mock.requests).toHaveLength(2);
      mock.state.extra = (req, res) => req.path === "/projects/prj_test/media" && reply(res, {
        media: [{ ...wav, transcriptId: "t_voice" }, { ...wav, id: "m_busy", transcriptId: "t_busy" }],
      });
      const retry = jsonOf(await ok(c, "media_wait", { mediaIds: [wav.id, "m_busy"], until: "transcribed" }));
      expect(retry).toMatchObject({ timedOut: false, media: [
        { mediaId: wav.id, transcribed: true }, { mediaId: "m_busy", transcribed: true },
      ] });
    } finally {
      await c.close();
    }
  }, 3000);
});

describe("edits_list & edit_manage", () => {
  it("forwards workspace-state query params and paginates within resultChars", async () => {
    const summary = sampleSummary();
    const items: NonNullable<WorkspaceStateResponse["edits"]>["items"] = Array.from({ length: 6 }, (_, i) => ({
      id: `chg_${i}/0`,
      section: "needs_review",
      itemType: "applied_edit",
      branch: "main",
      threadId: "thr_1",
      changeId: `chg_${i}`,
      spot: 0,
      label: `Flagged cut ${i} with plenty of detail ${"x".repeat(180)}`,
      kind: "cut",
      at: i * 10,
      check: "Listen to the join carefully",
      status: "needs_review",
    }));
    mock.state.extra = (req, res) => {
      if (req.method === "GET" && req.path === "/projects/prj_test/workspace-state") {
        const payload: WorkspaceStateResponse = {
          projectId: "prj_test",
          branch: req.query.get("branch") ?? "main",
          head: "v2",
          summary,
          edits: { total: items.length, offset: Number(req.query.get("offset") ?? 0), limit: Number(req.query.get("limit") ?? 50), counts: summary.counts, items },
        };
        return reply(res, payload);
      }
      return false;
    };

    const c = await connect({ capabilities: { resultChars: 900 } });
    try {
      const res = jsonOf<{
        branch: string;
        total: number;
        shown: number;
        remaining: number;
        nextOffset: number;
        items: unknown[];
      }>(await ok(c, "edits_list", {
        section: "needs_review",
        branch: "all",
        query: "join",
        from: 5,
        to: 60,
        limit: 10,
        offset: 0,
      }));
      expect(res.branch).toBe("all");
      expect(res.total).toBe(6);
      expect(res.shown).toBeGreaterThan(0);
      expect(res.shown).toBeLessThan(6);
      expect(res.remaining).toBe(6 - res.shown);
      expect(res.nextOffset).toBe(res.shown);

      const req = mock.requests.find(r => r.path === "/projects/prj_test/workspace-state")!;
      expect(req.query.get("branch")).toBe("all");
      expect(req.query.get("section")).toBe("needs_review");
      expect(req.query.get("query")).toBe("join");
      expect(req.query.get("from")).toBe("5");
      expect(req.query.get("to")).toBe("60");
      expect(req.query.get("include")).toBe("edits");
      await ok(c, "edits_list", { section: "safe_edits" });
      expect(mock.requests.findLast(r => r.path === req.path)?.query.get("section")).toBe("safe_edits");
    } finally {
      await c.close();
    }
  });

  it("dispatches all 10 edit_manage actions, validates required fields, and preserves needsManualEdit", async () => {
    const received: unknown[] = [];
    mock.state.extra = (req, res) => {
      if (req.method === "POST" && req.path === "/projects/prj_test/edits/action") {
        const b = req.body as { action: string; changeId?: string; edits?: Array<{ changeId: string; spot: number }> };
        received.push(b);
        if (b.action === "reject_edit" && b.edits?.[0]?.changeId === "chg_complex") {
          return reply(res, {
            action: "reject_edit",
            branch: "main",
            needsManualEdit: true,
            reason: "A later edit spans this cut.",
            manualEditGuidance: "Use timeline_get and timeline_propose to undo it.",
          });
        }
        return reply(res, { action: b.action, branch: "main", applied: b.action === "decide_calls" });
      }
      return false;
    };

    const c = await connect();
    try {
      await ok(c, "edit_manage", { action: "keep", allSafe: true, branch: "main" });
      await ok(c, "edit_manage", { action: "keep", edits: [{ changeId: "chg_1", spot: 0, threadId: "thr_1" }] });
      await ok(c, "edit_manage", { action: "unkeep", edits: [{ changeId: "chg_1", spot: 0 }] });
      const complex = jsonOf<{ needsManualEdit?: boolean; reason?: string }>(
        await ok(c, "edit_manage", { action: "reject_edit", edits: [{ changeId: "chg_complex", spot: 0 }] }),
      );
      expect(complex.needsManualEdit).toBe(true);
      expect(complex.reason).toContain("later edit");

      await ok(c, "edit_manage", { action: "adjust_cut", changeId: "chg_1", spot: 0, removedStart: 10, removedEnd: 14 });
      await ok(c, "edit_manage", { action: "adjust_edit", changeId: "chg_2", spot: 1, nextStart: 20, nextEnd: 26 });
      await ok(c, "edit_manage", { action: "approve_change", changeId: "chg_3", spots: [0, 2] });
      await ok(c, "edit_manage", { action: "reject_change", changeId: "chg_4", reason: "Not needed" });
      await ok(c, "edit_manage", { action: "unapprove_change", changeId: "chg_5" });
      await ok(c, "edit_manage", { action: "reopen_change", changeId: "chg_6" });
      await ok(c, "edit_manage", {
        action: "decide_calls",
        changeId: "chg_pass",
        choices: [{ index: 0, choice: "cut" }, { index: 1, choice: "keep" }],
        apply: true,
      });

      expect(received).toHaveLength(11);
      expect(received[0]).toEqual({ action: "keep", branch: "main", allSafe: true });
      expect(received[4]).toEqual({ action: "adjust_cut", changeId: "chg_1", spot: 0, removed: { start: 10, end: 14 } });
      expect(received[5]).toEqual({ action: "adjust_edit", changeId: "chg_2", spot: 1, nextRange: { start: 20, end: 26 } });
      expect(received[10]).toEqual({
        action: "decide_calls",
        changeId: "chg_pass",
        choices: [{ index: 0, choice: "cut" }, { index: 1, choice: "keep" }],
        apply: true,
      });

      // Validation checks
      expect((await call(c, "edit_manage", { action: "keep" })).isError).toBe(true);
      expect((await call(c, "edit_manage", { action: "unkeep" })).isError).toBe(true);
      expect((await call(c, "edit_manage", { action: "adjust_cut", changeId: "chg_1", spot: 0 })).isError).toBe(true);
      expect((await call(c, "edit_manage", { action: "decide_calls", changeId: "chg_pass" })).isError).toBe(true);
    } finally {
      await c.close();
    }
  });
});

describe("mix_list, mix_manage, version_history & version_restore", () => {
  it("lists mixes from workspace-state and falls back to /branches if workspace-state fails", async () => {
    let failWorkspaceState = false;
    mock.state.extra = (req, res) => {
      if (req.method === "GET" && req.path === "/projects/prj_test/workspace-state") {
        if (failWorkspaceState) return reply(res, { error: { code: "not_found", message: "old server" } }, 404);
        return reply(res, { projectId: "prj_test", branch: "main", head: "v2", summary: sampleSummary() });
      }
      if (req.method === "GET" && req.path === "/projects/prj_test/branches") {
        return reply(res, {
          branches: [
            { name: "main", head: "v2", duration: 120, settings: mock.state.project.settings },
            { name: "Empty Mix", head: null, duration: 0 },
          ],
        });
      }
      return false;
    };

    const c = await connect();
    try {
      const fromWs = jsonOf<{ mixes: Array<{ name: string; counts?: { needsReview: number } }> }>(await ok(c, "mix_list"));
      expect(fromWs.mixes.map(m => m.name)).toEqual(["main", "Short 1"]);
      expect(fromWs.mixes[0]!.counts?.needsReview).toBe(2);

      failWorkspaceState = true;
      const fallback = jsonOf<{ mixes: Array<{ name: string; head: string | null }> }>(await ok(c, "mix_list"));
      expect(fallback.mixes.map(m => m.name)).toEqual(["main", "Empty Mix"]);
      expect(fallback.mixes[1]!.head).toBeNull();
    } finally {
      await c.close();
    }
  });

  it("handles switch, rename, delete, update_settings, run_task, and guards", async () => {
    const branches = [
      { name: "main", head: "v2", settings: { width: 1920, height: 1080, fps: 30, aspect: "16:9", background: "#000000" } },
      { name: "Short 1", head: "v_short1", settings: { width: 1080, height: 1920, fps: 30, aspect: "9:16", background: "#000000" } },
    ];
    mock.state.skills = [{
      id: "sk_short",
      name: "short",
      description: "Make a short",
      content: "---\nname: short\n---\nCut tight",
      enabled: true,
      builtIn: true,
      version: 1,
      createdAt: "2026-12-01T00:00:00Z",
      updatedAt: "2026-12-01T00:00:00Z",
    } as Skill];
    mock.state.extra = (req, res) => {
      if (req.method === "GET" && req.path === "/projects/prj_test/workspace-state") {
        return reply(res, { projectId: "prj_test", branch: "main", head: "v2", summary: sampleSummary() });
      }
      if (req.method === "GET" && req.path === "/projects/prj_test/branches") {
        return reply(res, { branches });
      }
      if (req.method === "POST" && req.path === "/projects/prj_test/branches") {
        const b = req.body as { name: string };
        return reply(res, { project: { ...mock.state.project, branch: b.name, head: "v_short1" } });
      }
      if (req.method === "PATCH" && req.path === "/projects/prj_test/branches/Short%201") {
        const b = req.body as { name?: string; settings?: Record<string, unknown> };
        if (b.settings) Object.assign(branches[1]!.settings, b.settings);
        return reply(res, { project: { ...mock.state.project, branch: b.name ?? mock.state.project.branch } });
      }
      if (req.method === "DELETE" && req.path === "/projects/prj_test/branches/Short%201") {
        return reply(res, { project: { ...mock.state.project, branch: "main", head: "v2" } });
      }
      if (req.method === "GET" && req.path === "/skills") {
        return reply(res, { skills: mock.state.skills });
      }
      if (req.method === "POST" && req.path === "/projects/prj_test/tasks") {
        const b = req.body as { kind: string; agent: string; model?: string; instruction: string; context: Record<string, unknown> };
        return reply(res, { task: makeTask({ id: "tsk_new", ...b, state: "queued" }) }, 201);
      }
      return false;
    };

    const c = await connect({ taskId: "tsk_self", task: makeTask({ id: "tsk_self", context: { branch: "main" } }) });
    try {
      const sw = jsonOf<{ branch: string }>(await ok(c, "mix_manage", { action: "switch", name: "Short 1" }));
      expect(sw.branch).toBe("Short 1");
      const switchReq = mock.requests.find(r => r.method === "POST" && r.path === "/projects/prj_test/branches")!;
      expect(switchReq.body).toEqual({ name: "Short 1", expectedHead: "v2", expectedBranch: "main" });

      // Unknown mix fails cleanly
      expect((await call(c, "mix_manage", { action: "switch", name: "Nope" })).isError).toBe(true);

      // Rename
      await ok(c, "mix_manage", { action: "rename", name: "Short 1", newName: "Hook Clip" });
      expect(mock.requests.find(r => r.method === "PATCH" && r.path === "/projects/prj_test/branches/Short%201")?.body)
        .toEqual({ name: "Hook Clip" });

      // Update settings
      const upd = jsonOf<{ settings: { fps: number } }>(
        await ok(c, "mix_manage", { action: "update_settings", name: "Short 1", fps: 60 }),
      );
      expect(upd.settings.fps).toBe(60);

      // Refuse deleting the mix the task is running on
      const delSelf = await call(c, "mix_manage", { action: "delete", name: "main" });
      expect(delSelf.isError).toBe(true);
      expect(textOf(delSelf)).toContain("while this task is running on it");

      // Delete another mix succeeds
      const delOther = jsonOf<{ deleted: string }>(await ok(c, "mix_manage", { action: "delete", name: "Short 1" }));
      expect(delOther.deleted).toBe("Short 1");

      // run_task resolves skills and sets spawnedFromTaskId
      const queued = jsonOf<{ task: { id: string } }>(await ok(c, "mix_manage", {
        action: "run_task",
        name: "Short 1",
        instruction: "Add punchy captions",
        skills: ["short"],
      }));
      expect(queued.task.id).toBe("tsk_new");
      const createReq = mock.requests.find(r => r.method === "POST" && r.path === "/projects/prj_test/tasks")!;
      expect(createReq.body).toMatchObject({
        kind: "edit",
        agent: "claude",
        model: "claude-opus-4-6",
        context: { branch: "Short 1", version: "v_short1", skillIds: ["sk_short"], spawnedFromTaskId: "tsk_self" },
      });
    } finally {
      await c.close();
    }

    // Spawned or hand-off task cannot spawn another task via mix_manage run_task
    const spawnedClient = await connect({
      taskId: "tsk_child",
      task: makeTask({ id: "tsk_child", context: { branch: "Short 1", spawnedFromTaskId: "tsk_root" } }),
    });
    try {
      const refused = await call(spawnedClient, "mix_manage", {
        action: "run_task",
        name: "main",
        instruction: "Loop back",
      });
      expect(refused.isError).toBe(true);
      expect(textOf(refused)).toContain("cannot start new tasks");
    } finally {
      await spawnedClient.close();
    }
  });

  it("reads version_history for a named branch and restores/reverts on background branches", async () => {
    mock.state.extra = (req, res) => {
      if (req.method === "GET" && req.path === "/projects/prj_test/versions") {
        return reply(res, {
          versions: [
            { version: "unrelated", parent: "v1", description: "Another mix", isHead: false },
            { version: "v3", parent: "v2", description: "Captions", isHead: true },
            { version: "v2", parent: "v1", description: "Dialogue cut", isHead: false },
            { version: "v1", parent: null, description: "Initial", isHead: false },
          ],
        });
      }
      if (req.method === "GET" && req.path === "/projects/prj_test/branches") {
        return reply(res, {
          branches: [
            { name: "main", head: "v2" },
            { name: "Short 1", head: "v3" },
          ],
        });
      }
      if (req.method === "POST" && (req.path === "/projects/prj_test/versions/v2/restore" || req.path === "/projects/prj_test/versions/v3/revert")) {
        return reply(res, {
          project: { ...mock.state.project, head: "v4" },
          change: { id: "chg_hist", description: "Restored v2" },
          timeline: { ...emptyTimeline("prj_test"), version: "v4" },
        });
      }
      return false;
    };

    const c = await connect({ taskId: "tsk_self", task: makeTask({ context: { branch: "main" } }) });
    try {
      const hist = jsonOf<{ total: number; shown: number; remaining: number; nextOffset: number }>(
        await ok(c, "version_history", { branch: "Short 1", limit: 2, offset: 0 }),
      );
      expect(hist).toMatchObject({ total: 3, shown: 2, remaining: 1, nextOffset: 2 });
      const verReq = mock.requests.find(r => r.path === "/projects/prj_test/versions")!;
      expect(verReq.query.get("branch")).toBe("Short 1");

      const restored = jsonOf<{ action: string; branch: string; changeId: string }>(
        await ok(c, "version_restore", { action: "restore", version: "v2", branch: "Short 1" }),
      );
      expect(restored).toMatchObject({ action: "restore", branch: "Short 1", changeId: "chg_hist" });
      const restoreReq = mock.requests.find(r => r.path === "/projects/prj_test/versions/v2/restore")!;
      expect(restoreReq.body).toEqual({ expectedHead: "v3", branch: "Short 1", allowBackgroundBranch: true });

      await ok(c, "version_restore", { action: "revert", version: "v3", branch: "Short 1" });
      expect(mock.requests.find(r => r.path === "/projects/prj_test/versions/v3/revert")?.body)
        .toEqual({ expectedHead: "v3", branch: "Short 1", allowBackgroundBranch: true });
    } finally {
      await c.close();
    }
  });
});

describe("tasks_list & task_manage", () => {
  it("lists tasks & hand-offs, inspects one task, and enforces task_manage guards", async () => {
    mock.state.skills = [{
      id: "sk_cap",
      name: "captions",
      description: "Add captions",
      content: "---\nname: captions\n---\nBurn captions",
      enabled: true,
      builtIn: true,
      version: 1,
      createdAt: "2026-12-01T00:00:00Z",
      updatedAt: "2026-12-01T00:00:00Z",
    } as Skill];
    mock.state.extra = (req, res) => {
      if (req.method === "GET" && req.path === "/projects/prj_test/workspace-state") {
        return reply(res, {
          projectId: "prj_test",
          branch: "all",
          head: "v2",
          summary: sampleSummary(),
          tasks: [{ id: "tsk_q", kind: "edit", branch: "main", state: "queued", instruction: "Add B-roll", createdAt: "2026-12-01T00:00:00Z", updatedAt: "2026-12-01T00:00:00Z" }],
          handOffs: [{ id: "tsk_ho", kind: "hand_off", branch: "main", state: "running", instruction: "Draw chart", parentTaskId: "tsk_self", createdAt: "2026-12-01T00:00:00Z", updatedAt: "2026-12-01T00:00:00Z" }],
        });
      }
      if (req.method === "GET" && (req.path === "/tasks/tsk_q" || req.path === "/projects/prj_test/tasks/tsk_q")) {
        return reply(res, {
          task: makeTask({ id: "tsk_q", state: "queued" }),
          events: [{ id: 1, taskId: "tsk_q", type: "log", payload: { message: "Queued" }, createdAt: "2026-12-01T00:00:00Z" }],
        });
      }
      if (req.method === "GET" && req.path === "/skills") return reply(res, { skills: mock.state.skills });
      if (req.method === "POST" && req.path === "/projects/prj_test/tasks/tsk_q/cancel") return reply(res, { task: makeTask({ id: "tsk_q", state: "cancelled" }) });
      if (req.method === "POST" && req.path === "/projects/prj_test/tasks/tsk_q/retry") return reply(res, { task: makeTask({ id: "tsk_retry", state: "queued", agent: "gemini", model: "gemini-3-pro" }) });
      if (req.method === "POST" && req.path === "/projects/prj_test/tasks/tsk_q/reword") {
        const b = req.body as { text: string };
        return reply(res, { task: makeTask({ id: "tsk_q", state: "queued", instruction: b.text }) });
      }
      if (req.method === "POST" && req.path === "/projects/prj_test/tasks/tsk_q/start-now") return reply(res, { task: makeTask({ id: "tsk_q", startsBeforeCalls: true }) });
      if (req.method === "POST" && req.path === "/projects/prj_test/tasks/tsk_q/continue-when-ready") return reply(res, { task: makeTask({ id: "tsk_q", continueWhenReady: true }) });
      if (req.method === "POST" && req.path === "/projects/prj_test/stop-editing") {
        return reply(res, { project: { ...mock.state.project, editingPaused: true }, tasks: [makeTask({ id: "tsk_q", state: "cancelled" })] });
      }
      if (req.method === "POST" && req.path === "/projects/prj_test/resume-editing") {
        return reply(res, { project: { ...mock.state.project, editingPaused: false }, tasks: [makeTask({ id: "tsk_q", state: "queued" })] });
      }
      if (req.method === "POST" && req.path === "/projects/prj_test/tasks") {
        const b = req.body as { agent: string; instruction: string; context: Record<string, unknown> };
        return reply(res, { task: makeTask({ id: "tsk_created", state: "queued", ...b }) }, 201);
      }
      return false;
    };

    const c = await connect({ taskId: "tsk_self", task: makeTask({ id: "tsk_self" }) });
    try {
      const list = jsonOf<{ tasks: unknown[]; handOffs: unknown[] }>(await ok(c, "tasks_list"));
      expect(list.tasks).toHaveLength(1);
      expect(list.handOffs).toHaveLength(1);

      const single = jsonOf<{ task: { id: string }; events: unknown[] }>(await ok(c, "tasks_list", { taskId: "tsk_q" }));
      expect(single.task.id).toBe("tsk_q");
      expect(single.events).toHaveLength(1);

      // Self-cancel guard
      const selfCancel = await call(c, "task_manage", { action: "cancel", taskId: "tsk_self" });
      expect(selfCancel.isError).toBe(true);
      expect(textOf(selfCancel)).toContain("currently executing");

      // Cancel other task
      await ok(c, "task_manage", { action: "cancel", taskId: "tsk_q", queuedOnly: true });
      expect(mock.requests.find(r => r.path === "/projects/prj_test/tasks/tsk_q/cancel")?.query.get("queuedOnly")).toBe("1");

      // Retry, reword, start_now, continue_when_ready
      await ok(c, "task_manage", { action: "retry", taskId: "tsk_q", agent: "gemini", model: "gemini-3-pro" });
      await ok(c, "task_manage", { action: "reword", taskId: "tsk_q", text: "Add clean captions", skills: ["captions"] });
      expect(mock.requests.find(r => r.method === "POST" && r.path === "/projects/prj_test/tasks/tsk_q/reword")?.body)
        .toEqual({ text: "Add clean captions", skillIds: ["sk_cap"] });
      await ok(c, "task_manage", { action: "start_now", taskId: "tsk_q" });
      await ok(c, "task_manage", { action: "continue_when_ready", taskId: "tsk_q", on: true });

      // pause_editing passes exceptTaskId so the running task isn't retired mid-call
      const paused = jsonOf<{ editingPaused: boolean; affectedTasks: number }>(await ok(c, "task_manage", { action: "pause_editing" }));
      expect(paused).toMatchObject({ editingPaused: true, affectedTasks: 1 });
      expect(mock.requests.find(r => r.path === "/projects/prj_test/stop-editing")?.body).toEqual({ exceptTaskId: "tsk_self" });

      await ok(c, "task_manage", { action: "resume_editing" });

      // create
      const created = jsonOf<{ taskId: string }>(await ok(c, "task_manage", { action: "create", text: "Normalize audio" }));
      expect(created.taskId).toBe("tsk_created");
      const other = AgentId.options.find(id => id !== "api" && id !== makeTask().agent)!;
      await ok(c, "task_manage", { action: "create", agent: other, text: "Tighten the ending" });
      const sent = mock.requests.filter(r => r.method === "POST" && r.path === "/projects/prj_test/tasks");
      expect(sent.at(-2)?.body).toMatchObject({ model: makeTask().model });
      expect(sent.at(-1)?.body).toMatchObject({ agent: other });
      expect(sent.at(-1)?.body).not.toHaveProperty("model");
    } finally {
      await c.close();
    }

    // A hand-off reads the workspace but doesn't get its controls
    const hoClient = await connect({ taskId: "tsk_ho", task: makeTask({ id: "tsk_ho", kind: "hand_off" }) });
    try {
      const listed = (await hoClient.listTools()).tools.map(t => t.name);
      for (const name of ["edits_list", "mix_list", "version_history", "tasks_list", "scarlet_status", "note_manage"]) expect(listed).toContain(name);
      for (const name of ["edit_manage", "mix_manage", "version_restore", "task_manage", "project_update", "media_manage", "learning_manage", "skill_manage", "style_guide_manage", "settings_update", "export_manage"]) {
        expect(listed, `hand_off should not expose ${name}`).not.toContain(name);
      }
    } finally {
      await hoClient.close();
    }
  });
});

describe("scarlet_status, project_update, media_manage, note_manage, learning_manage, skill_manage & export_manage", () => {
  it("scarlet_status fetches requested sections in parallel and isolates failures", async () => {
    mock.state.extra = (req, res) => {
      if (req.path === "/projects/prj_test/workspace-state") return reply(res, { projectId: "prj_test", branch: "main", head: "v2", summary: sampleSummary() });
      if (req.path === "/projects/prj_test/renders") return reply(res, { renders: [{ id: "rnd_1", state: "done" }], currentDeliveryKey: "k1" });
      if (req.path === "/exports") return reply(res, { renders: [{ id: "rnd_2", projectId: "prj_test", state: "running" }] });
      if (req.path === "/settings/youtube") return reply(res, { status: { connected: true, channelTitle: "Scarlet TV" } });
      if (req.path === "/projects/prj_test/youtube/uploads") return reply(res, { uploads: [{ id: "yt_1", phase: "uploading" }] });
      if (req.path === "/projects/prj_test/learnings") return reply(res, { learnings: [{ id: "lrn_1", state: "suggested", rule: "Keep intro tight" }] });
      if (req.path === "/projects/prj_test/activity") return reply(res, { activity: [{ id: 1, summary: "Saved cut" }] });
      if (req.path === "/projects/prj_test/usage") return reply(res, { totals: { costUsd: 0.42 }, rows: [] });
      if (req.path === "/settings") return reply(res, { settings: { defaultAgent: "claude" } });
      if (req.path === "/settings/local-model") return reply(res, { ready: true });
      if (req.path === "/hosts") return reply(res, { hosts: [{ id: "claude", available: true }] });
      if (req.path === "/luts") return reply(res, { luts: [{ id: "l1", name: "Warm" }] });
      if (req.path === "/transitions") return reply(res, { packs: [{ id: "tp1", name: "Whip" }] });
      if (req.path === "/storage") return reply(res, { error: { code: "unavailable", message: "disk busy" } }, 503);
      if (req.path === "/projects") return reply(res, { projects: [{ id: "prj_test", name: "Test", mediaCount: 2, pendingChanges: 1, openNotes: 0 }] });
      if (req.path === "/trash") return reply(res, { projects: [{ id: "prj_old" }] });
      if (req.path === "/projects/prj_test/playback-caches") return reply(res, { caches: [{ mediaId: "m1", ready: true }] });
      return false;
    };

    const c = await connect();
    try {
      const res = jsonOf<Record<string, unknown>>(await ok(c, "scarlet_status", {
        sections: [
          "workspace", "renders", "youtube", "learnings", "activity", "usage",
          "settings", "hosts", "luts", "transitions", "storage", "projects", "media_caches",
        ],
        activityLimit: 10,
        usageBy: "model",
      }));
      expect(res.workspace).toMatchObject({ currentBranch: "main" });
      expect(res.renders).toMatchObject({ currentDeliveryKey: "k1" });
      expect(res.youtube).toEqual({ activeUploads: 1 });
      expect(mock.requests.some(r => r.path.includes("/youtube"))).toBe(false);
      expect(res.learnings).toHaveLength(1);
      expect(res.activity).toHaveLength(1);
      expect(res.usage).toMatchObject({ totals: { costUsd: 0.42 } });
      expect(res.settings).toMatchObject({ localModel: { ready: true } });
      expect(res.hosts).toHaveLength(1);
      expect(res.luts).toHaveLength(1);
      expect(res.transitions).toHaveLength(1);
      expect(res.storage).toMatchObject({ unavailable: expect.stringContaining("disk busy") });
      expect(res.projects).toMatchObject({ currentProjectId: "prj_test", trashCount: 1 });
      expect(res.media_caches).toHaveLength(1);
    } finally {
      await c.close();
    }
  });

  it("points the editor to Export instead of rendering, ending the reply with Open Export", async () => {
    const c = await connect({ taskId: "tsk_self", task: makeTask({ id: "tsk_self" }) });
    try {
      const told = textOf(await ok(c, "export_manage", { action: "open_export" }));
      expect(told).toContain("Open Export button");
      expect(told).toContain("Don't render the video yourself");
      const event = mock.state.events.find(e => e.taskId === "tsk_self" && e.data?.offer === "export");
      expect(event).toMatchObject({ type: "log", data: { kind: "editor_progress", offer: "export" } });
      expect(offersExport(event!)).toBe(true);
      // The whole video is never rendered from the chat, by either tool.
      const whole = await call(c, "render_request", { kind: "full" });
      expect(whole.isError).toBe(true);
      expect(textOf(whole)).toContain("open_export");
      expect(mock.requests.some(r => r.method === "POST" && r.path.endsWith("/renders"))).toBe(false);
    } finally {
      await c.close();
    }
  });

  it("offers Export for YouTube and leaves upload controls and channel data with the editor", async () => {
    const c = await connect({ taskId: "tsk_self", task: makeTask({ id: "tsk_self" }) });
    try {
      expect((await call(c, "export_manage", { action: "open_export", destination: "youtube", start: 1, end: 2 })).isError).toBe(true);
      const told = textOf(await ok(c, "export_manage", { action: "open_export", destination: "youtube" }));
      expect(told).toContain("Open Export");
      expect(told).toContain("YouTube");
      expect(mock.state.events.some(e => e.taskId === "tsk_self" && offersExport(e))).toBe(true);
      for (const visibility of ["private", "unlisted", "public"]) {
        expect((await call(c, "export_manage", { action: "youtube_publish", title: "My Episode", visibility })).isError).toBe(true);
      }
      expect((await call(c, "export_manage", { action: "youtube_cancel", uploadId: "yt_new" })).isError).toBe(true);
      expect(mock.requests.some(r => r.path.includes("/youtube") || r.path.endsWith("/renders"))).toBe(false);
    } finally {
      await c.close();
    }
  });

  it("carries an optional timeline range on open_export so Export opens pre-filled with it", async () => {
    const c = await connect({ taskId: "tsk_range", task: makeTask({ id: "tsk_range" }) });
    try {
      const told = textOf(await ok(c, "export_manage", { action: "open_export", start: 18.473, end: 20.977 }));
      expect(told).toContain("pre-filled with that range");
      expect(told).toContain("Don't render the video yourself");
      const event = mock.state.events.find(e => e.taskId === "tsk_range" && e.data?.offer === "export");
      expect(event).toMatchObject({ type: "log", data: { kind: "editor_progress", offer: "export", range: { start: 18.473, end: 20.977 } } });
      expect(exportOfferRange(event!)).toEqual({ start: 18.473, end: 20.977 });
      expect((await call(c, "export_manage", { action: "open_export", start: 18.473 })).isError).toBe(true);
      expect((await call(c, "export_manage", { action: "open_export", start: 20.977, end: 18.473 })).isError).toBe(true);
    } finally {
      await c.close();
    }
  });

  it("handles project_update, media_manage, note_manage, learning_manage, skill_manage, and export_manage", async () => {
    const tmpDir = await mkdtemp(join(tmpdir(), "scarlet-ws-tools-"));
    mock.state.skills = [{
      id: "sk_custom",
      name: "clean-cuts",
      description: "Clean cuts",
      content: "---\nname: clean-cuts\n---\nRemove ums",
      enabled: true,
      builtIn: false,
      version: 1,
      createdAt: "2026-12-01T00:00:00Z",
      updatedAt: "2026-12-01T00:00:00Z",
    } as Skill];
    mock.state.extra = (req, res) => {
      if (req.method === "PATCH" && req.path === "/projects/prj_test") {
        const b = req.body as Record<string, unknown>;
        return reply(res, {
          project: {
            ...mock.state.project,
            ...b,
            settings: { ...mock.state.project.settings, ...(b.settings as object | undefined) },
          },
        });
      }
      if (req.method === "POST" && req.path === "/media/m1/transcribe") {
        return reply(res, { task: makeTask({ id: "tsk_tr", kind: "transcribe", state: "queued" }) });
      }
      if (req.method === "PUT" && req.path === "/media/m1/audio-track") {
        const b = req.body as { audioTrack: number | "all" };
        return reply(res, { media: { ...mock.state.project.media[0], audioTrack: b.audioTrack } });
      }
      if (req.method === "PUT" && req.path === "/media/m1/voice-roles") {
        const b = req.body as { roles: { me: number; other: number } };
        return reply(res, { media: { ...mock.state.project.media[0], voiceRoles: b.roles } });
      }
      if (req.method === "PUT" && req.path === "/projects/prj_test/media/m1/relink") {
        return reply(res, { media: { ...mock.state.project.media[0], status: "ready", missing: false } });
      }
      if (req.method === "DELETE" && req.path === "/projects/prj_test/media/m2") {
        return reply(res, { ok: true });
      }
      if (req.method === "POST" && req.path === "/projects/prj_test/notes") {
        const b = req.body as Record<string, unknown>;
        return reply(res, { note: { id: "nt_1", projectId: "prj_test", state: "open", ...b } }, 201);
      }
      if (req.method === "POST" && req.path === "/projects/prj_test/learnings/lrn_1/approve") {
        return reply(res, { learning: { id: "lrn_1", state: "saved" } });
      }
      if (req.method === "PATCH" && req.path === "/projects/prj_test/learnings/lrn_1") {
        return reply(res, { learning: { id: "lrn_1", state: "suggested", rule: (req.body as { rule: string }).rule } });
      }
      if (req.method === "POST" && req.path === "/projects/prj_test/learnings/lrn_1/decline") {
        return reply(res, { learning: { id: "lrn_1", state: "declined" } });
      }
      if (req.method === "GET" && req.path === "/skills") return reply(res, { skills: mock.state.skills });
      if (req.method === "POST" && req.path === "/skills") {
        const b = req.body as { name: string; description?: string; content: string };
        return reply(res, { skill: { id: "sk_new", name: b.name, description: b.description ?? "", content: b.content, enabled: true, version: 1 } }, 201);
      }
      if (req.method === "PUT" && req.path === "/skills/sk_custom") {
        const b = req.body as Partial<Skill>;
        return reply(res, { skill: { ...mock.state.skills[0], ...b, version: 2 } });
      }
      if (req.method === "DELETE" && req.path === "/skills/sk_custom") return reply(res, { deleted: true });
      if (req.method === "POST" && req.path === "/skills/sk_custom/edit") return reply(res, { task: makeTask({ id: "tsk_ske", kind: "skill_edit", state: "queued" }) });
      if (req.method === "POST" && req.path === "/skills/from-change") return reply(res, { task: makeTask({ id: "tsk_skc", kind: "skill_from_change", state: "queued" }) });
      if (req.method === "GET" && req.path === "/projects/prj_test/versions/v2/export.srt") {
        res.writeHead(200, { "content-type": "text/plain; charset=utf-8" }).end("1\n00:00:00,000 --> 00:00:02,000\nHello\n");
        return true;
      }
      if (req.method === "GET" && req.path === "/projects/prj_test/youtube/chapters") {
        return reply(res, { chapters: [{ time: 0, label: "Intro" }], text: "0:00 Intro", valid: true, issues: [] });
      }
      return false;
    };

    const c = await connect({ workDir: tmpDir });
    try {
      // project_update
      expect((await call(c, "project_update", {})).isError).toBe(true);
      const pu = jsonOf<{ name: string; mediaPaused: boolean }>(
        await ok(c, "project_update", { name: "Episode 12", aspect: "9:16", fps: 60, mediaPaused: true }),
      );
      expect(pu).toMatchObject({ name: "Episode 12", mediaPaused: true });

      // media_manage
      await ok(c, "media_manage", { action: "pause_processing" });
      await ok(c, "media_manage", { action: "resume_processing" });
      await ok(c, "media_manage", { action: "transcribe", mediaId: "m1" });
      expect(jsonOf(await ok(c, "media_manage", { action: "set_audio_track", mediaId: "m1", audioTrack: "all" }))).toMatchObject({ audioTrack: "all" });
      expect(jsonOf(await ok(c, "media_manage", { action: "set_audio_track", mediaId: "m1", audioTrack: "1" }))).toMatchObject({ audioTrack: 1 });
      expect((await call(c, "media_manage", { action: "set_audio_track", mediaId: "m1", audioTrack: "-1" })).isError).toBe(true);
      expect((await call(c, "media_manage", { action: "set_voice_roles", mediaId: "m1", meInput: 1, otherInput: 1, from: 0, to: 10 })).isError).toBe(true);
      await ok(c, "media_manage", { action: "set_voice_roles", mediaId: "m1", meInput: 1, otherInput: 2, from: 5, to: 20 });
      await ok(c, "media_manage", { action: "relink", mediaId: "m1", path: "/media/talk.mp4" });
      await ok(c, "media_manage", { action: "remove", mediaId: "m2" });

      // note_manage (create raw-file note + update)
      const createdNote = jsonOf<{ note: { id: string; mediaId?: string } }>(
        await ok(c, "note_manage", { action: "create", text: "Great hook here", time: 12.5, mediaId: "m1" }),
      );
      expect(createdNote.note).toMatchObject({ id: "nt_1", mediaId: "m1" });
      mock.state.notes = [{ id: "nt_1", projectId: "prj_test", time: 12.5, text: "Great hook here", state: "open", author: { type: "user", name: "Editor" }, replies: [], createdAt: "2026-12-01T00:00:00Z" }];
      const updatedNote = jsonOf<{ note: { state: string } }>(
        await ok(c, "note_manage", { action: "update", noteId: "nt_1", state: "resolved" }),
      );
      expect(updatedNote.note.state).toBe("resolved");

      // learning_manage
      await ok(c, "learning_manage", { action: "approve", learningId: "lrn_1" });
      await ok(c, "learning_manage", { action: "revise", learningId: "lrn_1", rule: "Keep intro under 15s" });
      await ok(c, "learning_manage", { action: "decline", learningId: "lrn_1" });

      // skill_manage
      expect((await call(c, "skill_manage", { action: "create", name: "Bad Name", content: "Do X" })).isError).toBe(true);
      await ok(c, "skill_manage", { action: "create", name: "tight-intro", description: "Tight intro", content: "Cut first pause." });
      const createSkillReq = mock.requests.find(r => r.method === "POST" && r.path === "/skills")!;
      expect((createSkillReq.body as { content: string }).content).toContain("---\nname: tight-intro");
      await ok(c, "skill_manage", { action: "update", skillId: "clean-cuts", description: "Updated" });
      expect((await call(c, "skill_manage", { action: "update", skillId: "clean-cuts", name: "Invalid Slug" })).isError).toBe(true);
      await ok(c, "skill_manage", { action: "toggle", skillId: "clean-cuts" });
      await ok(c, "skill_manage", { action: "edit_with_agent", skillId: "clean-cuts", prompt: "Also trim long breaths" });
      await ok(c, "skill_manage", { action: "from_change", changeId: "chg_1", name: "learned-look" });
      await ok(c, "skill_manage", { action: "delete", skillId: "clean-cuts" });

      // export_manage: with no task to end a reply, Scarlet names where Export is and renders nothing.
      expect((await call(c, "export_manage", { action: "render_video" })).isError).toBe(true);
      expect(textOf(await ok(c, "export_manage", { action: "open_export" }))).toContain("open Export from the ⋯ menu");
      expect(mock.requests.some(r => r.method === "POST" && r.path.endsWith("/renders"))).toBe(false);

      const cap = jsonOf<{ path: string; format: string; preview: string }>(
        await ok(c, "export_manage", { action: "export_captions", format: "srt" }),
      );
      expect(cap.format).toBe("srt");
      expect(cap.preview).toContain("Hello");
      // Exports come back by the folder's real path: /private/var on macOS, the long name of a short one on Windows.
      expect(cap.path.startsWith(await realpath(tmpDir))).toBe(true);
      expect(await readFile(cap.path, "utf8")).toContain("Hello");

      expect(jsonOf(await ok(c, "export_manage", { action: "youtube_chapters" }))).toMatchObject({ valid: true });
      expect((await call(c, "export_manage", { action: "youtube_publish", title: "My Episode", visibility: "unlisted" })).isError).toBe(true);
      expect(textOf(await ok(c, "export_manage", { action: "open_export", destination: "youtube" }))).toContain("YouTube");
      expect(mock.requests.some(r => r.method === "POST" && r.path.includes("/youtube"))).toBe(false);
    } finally {
      await c.close();
      await rm(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("project_get enrichment, skills_list includeDisabled, prompt formatting & tool scoping", () => {
  it("enriches project_get with workspace summary and media metadata while keeping otherVersions", async () => {
    mock.state.project.media = [
      {
        ...mock.state.project.media[0]!,
        status: "ready",
        missing: false,
        audioStreams: [{ index: 0, channels: 2 }, { index: 1, channels: 1 }],
        audioTrack: 1,
        voiceRoles: { me: 1, other: 2 },
        source: "recorded",
      },
    ];
    mock.state.extra = (req, res) => {
      if (req.method === "GET" && req.path === "/projects/prj_test/workspace-state") {
        return reply(res, { projectId: "prj_test", branch: "main", head: "v2", summary: sampleSummary() });
      }
      if (req.method === "GET" && req.path === "/projects/prj_test/branches") {
        return reply(res, {
          branches: [
            { name: "main", head: "v2", duration: 120, settings: mock.state.project.settings },
            { name: "Short 1", head: "v_short1", duration: 42, settings: { width: 1080, height: 1920, fps: 30, aspect: "9:16", background: "#000000" } },
          ],
        });
      }
      return false;
    };

    const c = await connect();
    try {
      const info = jsonOf<{
        workspace?: WorkspaceStateSummary;
        otherVersions?: Array<{ name: string; version: string }>;
        media: Array<{ audioTrack?: unknown; voiceRoles?: unknown; source?: string; audioStreams?: unknown[] }>;
      }>(await ok(c, "project_get"));
      expect(info.workspace?.counts.needsReview).toBe(2);
      expect(info.otherVersions).toEqual([expect.objectContaining({ name: "Short 1", version: "v_short1" })]);
      expect(info.media[0]).toMatchObject({ audioTrack: 1, voiceRoles: { me: 1, other: 2 }, source: "recorded" });
      expect(info.media[0]!.audioStreams).toHaveLength(2);
    } finally {
      await c.close();
    }
  });

  it("skills_list hides disabled skills by default and shows them with includeDisabled: true", async () => {
    mock.state.skills = [
      { id: "sk_1", name: "enabled-one", description: "On", content: "---\nname: enabled-one\n---\nA", enabled: true, builtIn: false, version: 1, createdAt: "", updatedAt: "" } as Skill,
      { id: "sk_2", name: "disabled-one", description: "Off", content: "---\nname: disabled-one\n---\nB", enabled: false, builtIn: false, version: 1, createdAt: "", updatedAt: "" } as Skill,
    ];
    mock.state.extra = (req, res) => req.method === "GET" && req.path === "/skills" && reply(res, { skills: mock.state.skills });

    const c = await connect();
    try {
      const def = textOf(await ok(c, "skills_list"));
      expect(def).toContain("enabled-one");
      expect(def).not.toContain("disabled-one");

      const all = textOf(await ok(c, "skills_list", { includeDisabled: true }));
      expect(all).toContain("enabled-one");
      expect(all).toContain("disabled-one");
      expect(all).toContain("disabled)");
    } finally {
      await c.close();
    }
  });

  it("formats compact workspace status in buildSystemPrompt", () => {
    const summary = sampleSummary({ editingPaused: true, mediaPaused: true });
    const block = formatWorkspaceStatus(summary);
    expect(block).toContain("2 in Needs review");
    expect(block).not.toContain("Safe edits");
    expect(block).toContain("1 Working");
    expect(block).toContain("4 Done");
    expect(block).toContain("Short 1");
    expect(block).toContain("editing paused");
    expect(block).toContain("2 pending learnings");

    const prompt = buildSystemPrompt({
      project: { project: mock.state.project, timeline: mock.state.timeline },
      skills: [],
      workspace: summary,
    });
    expect(prompt).toContain("edits_list");
    expect(prompt).toContain("mix_list");
    expect(prompt).toContain("2 in Needs review");
  });

  it("excludes workspace tools from side-check task kinds and restricts writes in localPauses/passWide", async () => {
    const sideChecks = ["learning_check", "area_check", "listen_check", "skill_edit", "style_guide_edit", "skill_from_change"] as const;
    for (const kind of sideChecks) {
      const c = await connect({ task: makeTask({ kind }), capabilities: { audio: true, images: true } });
      try {
        const listed = (await c.listTools()).tools.map(t => t.name);
        for (const name of WORKSPACE_TOOL_NAMES) {
          expect(listed, `${kind} should not expose ${name}`).not.toContain(name);
        }
      } finally {
        await c.close();
      }
    }

    // local-pauses dialogueOperation refuses write workspace tools at call time while allowing reads
    mock.state.extra = (req, res) => {
      if (req.method === "GET" && req.path === "/projects/prj_test/workspace-state") {
        return reply(res, { projectId: "prj_test", branch: "main", head: "v2", summary: sampleSummary(), edits: { total: 0, offset: 0, limit: 50, counts: sampleSummary().counts, items: [] } });
      }
      return false;
    };
    const lp = await connect({
      taskId: "tsk_lp",
      task: makeTask({ id: "tsk_lp", kind: "edit", context: { dialogueOperation: "local-pauses" } as Task["context"] }),
    });
    try {
      await ok(lp, "edits_list");
      await ok(lp, "mix_list");
      for (const blocked of ["edit_manage", "mix_manage", "task_manage", "export_manage"] as const) {
        const res = await call(lp, blocked, blocked === "mix_manage" ? { action: "switch", name: "main" } : blocked === "export_manage" ? { action: "youtube_chapters" } : { action: blocked === "edit_manage" ? "keep" : "pause_editing" });
        expect(res.isError, `${blocked} should be refused in local-pauses`).toBe(true);
        expect(textOf(res)).toContain("local pauses");
      }
    } finally {
      await lp.close();
    }
  });
});

describe("style_guide_manage & settings_update", () => {
  const now = "2026-12-01T00:00:00.000Z";
  const brand = () => ({
    id: "sg_ff", name: "ff-style", description: "Forward Future", instructions: "Keep titles small.", isDefault: false, assets: [],
    transitions: [{ id: "tr_dip", name: "Dip", type: "dip", duration: 0.5, direction: "left", usageRule: "", isDefault: true }],
    graphics: [],
    sounds: [{ id: "sfx_pop", name: "Pop", source: "builtin", builtInId: "subtle-pop", volumeDb: -14, usageRule: "" }],
    createdAt: now, updatedAt: now,
  });

  it("saves a transition made in the request into a named style, keeping everything else in it", async () => {
    let guide: Record<string, unknown> = brand();
    mock.state.extra = (req, res) => {
      if (req.method === "GET" && req.path === "/style-guides") return reply(res, { styleGuides: [guide] });
      if (req.method === "PUT" && req.path === "/style-guides/sg_ff") {
        guide = { ...guide, ...(req.body as Record<string, unknown>) };
        return reply(res, { styleGuide: guide });
      }
      return false;
    };
    const c = await connect({ taskId: "tsk_self", task: makeTask() });
    try {
      const swipe = { id: "tr_swipe", name: "Swipe", type: "wipe", duration: 0.35, direction: "right", soundId: "builtin:airy-slide", usageRule: "Between sections", isDefault: true };
      const saved = jsonOf<{ saved: string[]; styleGuide: { transitions: Array<{ id: string; isDefault?: boolean }> } }>(
        await ok(c, "style_guide_manage", { action: "update", styleGuideId: "@ff-style", transitions: [swipe] }),
      );
      expect(saved.saved).toEqual(["transitions"]);
      const put = mock.requests.find(r => r.method === "PUT" && r.path === "/style-guides/sg_ff")!.body as { transitions: Array<Record<string, unknown>>; sounds?: unknown };
      // The dip stays, no longer the default; the swipe is added with its exact settings; sounds aren't touched.
      expect(put.transitions).toEqual([
        expect.objectContaining({ id: "tr_dip", isDefault: false }),
        expect.objectContaining({ id: "tr_swipe", type: "wipe", duration: 0.35, direction: "right", soundId: "builtin:airy-slide", isDefault: true }),
      ]);
      expect(put.sounds).toBeUndefined();

      // Replacing by id changes that one in place; a paragraph is added after the written rules.
      mock.requests.length = 0;
      await ok(c, "style_guide_manage", { action: "update", styleGuideId: "ff-style", transitions: [{ ...swipe, duration: 0.3 }], addInstructions: "Swipes travel right." });
      const second = mock.requests.find(r => r.method === "PUT")!.body as { transitions: Array<{ id: string; duration: number }>; instructions: string };
      expect(second.transitions.map(t => [t.id, t.duration])).toEqual([["tr_dip", 0.5], ["tr_swipe", 0.3]]);
      expect(second.instructions).toBe("Keep titles small.\n\nSwipes travel right.");

      // Removing a sound unpairs untouched transitions pointing to it, and captionStyle: null clears captions.
      guide = {
        ...brand(),
        captionStyle: { fontFamily: "Inter" },
        transitions: [{ id: "tr_dip", name: "Dip", type: "dip", duration: 0.5, direction: "left", soundId: "sfx_pop", usageRule: "", isDefault: true }],
      };
      mock.requests.length = 0;
      await ok(c, "style_guide_manage", { action: "update", styleGuideId: "ff-style", removeSoundIds: ["sfx_pop"], captionStyle: null });
      const third = mock.requests.find(r => r.method === "PUT")!.body as { sounds: unknown[]; transitions: Array<{ id: string; soundId?: string }>; captionStyle: null };
      expect(third.sounds).toEqual([]);
      expect(third.transitions).toHaveLength(1);
      expect(third.transitions[0]!.id).toBe("tr_dip");
      expect(third.transitions[0]!.soundId).toBeUndefined();
      expect(third.captionStyle).toBeNull();

      // Adding a reusable HTML sting graphic + sting transition works, and removing the graphic cleans up the sting transition.
      mock.requests.length = 0;
      await ok(c, "style_guide_manage", {
        action: "update", styleGuideId: "ff-style",
        graphics: [{ id: "gfx_sting", name: "Brand Sting", kind: "sting", html: "<html><body>Sting</body></html>", editableText: false, usageRule: "Between chapters" }],
        transitions: [{ id: "tr_sting", name: "Sting", type: "sting", duration: 0.8, direction: "left", graphicId: "gfx_sting", usageRule: "", isDefault: true }],
      });
      const withSting = mock.requests.find(r => r.method === "PUT")!.body as { graphics: Array<{ id: string }>; transitions: Array<{ id: string; isDefault: boolean }> };
      expect(withSting.graphics.map(g => g.id)).toEqual(["gfx_sting"]);
      expect(withSting.transitions.map(t => [t.id, t.isDefault])).toEqual([["tr_dip", false], ["tr_sting", true]]);
      mock.requests.length = 0;
      await ok(c, "style_guide_manage", { action: "update", styleGuideId: "ff-style", removeGraphicIds: ["gfx_sting"] });
      const afterRemoveGfx = mock.requests.find(r => r.method === "PUT")!.body as { graphics: unknown[]; transitions: Array<{ id: string; isDefault: boolean }> };
      expect(afterRemoveGfx.graphics).toEqual([]);
      expect(afterRemoveGfx.transitions).toEqual([expect.objectContaining({ id: "tr_dip", isDefault: true })]);

      // Missing sounds, unknown built-in sounds, unattached assets, missing removals, or unknown guides are refused with what to do.
      expect(textOf(await call(c, "style_guide_manage", { action: "update", styleGuideId: "ff-style", transitions: [{ id: "tr_bad_sting", name: "Sting", type: "sting", duration: 0.8, direction: "left", graphicId: "gfx_missing", usageRule: "", isDefault: false }] }))).toContain("graphics first");
      expect(textOf(await call(c, "style_guide_manage", { action: "update", styleGuideId: "ff-style", graphics: [{ id: "gfx_file", name: "Logo", kind: "overlay", assetId: "as_missing", editableText: false, usageRule: "" }] }))).toContain("attach_file");
      expect(textOf(await call(c, "style_guide_manage", { action: "update", styleGuideId: "ff-style", transitions: [{ ...swipe, soundId: "sfx_missing" }] }))).toContain("doesn't have");
      expect(textOf(await call(c, "style_guide_manage", { action: "update", styleGuideId: "ff-style", transitions: [{ ...swipe, soundId: "builtin:not-real" }] }))).toContain("unknown built-in sound");
      expect(textOf(await call(c, "style_guide_manage", { action: "update", styleGuideId: "ff-style", sounds: [{ id: "sfx_bad", name: "Bad", source: "builtin", builtInId: "not-real", volumeDb: -14, usageRule: "" }] }))).toContain("builtInId");
      expect(textOf(await call(c, "style_guide_manage", { action: "update", styleGuideId: "ff-style", sounds: [{ id: "sfx_file", name: "File", source: "asset", assetId: "as_missing", volumeDb: -14, usageRule: "" }] }))).toContain("attach_file");
      expect(textOf(await call(c, "style_guide_manage", { action: "update", styleGuideId: "ff-style", colorLook: { name: "Warm", notes: "", lutAssetId: "as_missing", adjustments: {} } }))).toContain("attach_file");
      expect((await call(c, "style_guide_manage", { action: "update", styleGuideId: "ff-style", removeSoundIds: ["sfx_nope"] })).isError).toBe(true);
      expect(textOf(await call(c, "style_guide_manage", { action: "update", styleGuideId: "@nope", description: "x" }))).toContain("No style guide");
      expect((await call(c, "style_guide_manage", { action: "update", styleGuideId: "ff-style" })).isError).toBe(true);
    } finally {
      await c.close();
    }
  });

  it("attaches a project file to a style by ID without reading or resubmitting its local path", async () => {
    const c = await connect({ allowProjectSwitch: true });
    mock.state.extra = (req, res) => {
      if (req.path === "/style-guides") return reply(res, { styleGuides: [brand()] });
      if (req.path === "/style-guides/sg_ff/assets") return reply(res, { asset: { id: "as_1", name: "brief.txt" } }, 201);
      return false;
    };
    try {
      const saved = await ok(c, "style_guide_manage", { action: "attach_file", styleGuideId: "ff-style", attachmentId: "att_brief" });
      expect(jsonOf(saved)).toMatchObject({ assetId: "as_1", name: "brief.txt" });
      expect(mock.requests.map(r => [r.path, r.body])).toEqual([
        ["/style-guides", undefined],
        ["/style-guides/sg_ff/assets", { projectId: "prj_test", attachmentId: "att_brief" }],
      ]);
    } finally {
      await c.close();
    }
  });

  it("creates a style, attaches a project sound or LUT to it and hands a redesign to Scarlet", async () => {
    const guide = brand();
    mock.state.project.media = [{ id: "m_whoosh", name: "whoosh.wav", kind: "audio", path: "whoosh.wav", duration: 0.8, status: "ready" } as never];
    mock.state.extra = (req, res) => {
      if (req.method === "POST" && req.path === "/style-guides") return reply(res, { styleGuide: { ...brand(), id: "sg_new", ...(req.body as object) } }, 201);
      if (req.method === "GET" && req.path === "/style-guides") return reply(res, { styleGuides: [guide] });
      if (req.method === "POST" && req.path === "/style-guides/sg_ff/assets") {
        const b = req.body as { mediaId?: string; lutFile?: string };
        return reply(res, { asset: { id: b.lutFile ? "as_lut" : "as_1", name: b.lutFile ? "Warm.cube" : "whoosh.wav", size: 4 }, styleGuide: guide, ...(b.mediaId && { duration: 0.8 }) }, 201);
      }
      if (req.method === "POST" && req.path === "/style-guides/sg_ff/edit") return reply(res, { task: { id: "tsk_sg", state: "queued" } }, 201);
      return false;
    };
    const c = await connect({ taskId: "tsk_self", task: makeTask() });
    try {
      expect((await call(c, "style_guide_manage", { action: "create", name: "Bad Name" })).isError).toBe(true);
      // create refuses broken references and keeps only one default transition
      expect(textOf(await call(c, "style_guide_manage", {
        action: "create", name: "bad-ref",
        transitions: [{ id: "tr_1", name: "Push", type: "push", duration: 0.4, direction: "left", soundId: "sfx_missing", usageRule: "", isDefault: true }],
      }))).toContain("doesn't have");
      const created = jsonOf<{ styleGuide: { name: string } }>(await ok(c, "style_guide_manage", {
        action: "create", name: "shorts-style", description: "For shorts",
        transitions: [
          { id: "tr_1", name: "Push", type: "push", duration: 0.4, direction: "left", usageRule: "", isDefault: true },
          { id: "tr_2", name: "Wipe", type: "wipe", duration: 0.3, direction: "right", usageRule: "", isDefault: true },
        ],
      }));
      expect(created.styleGuide.name).toBe("shorts-style");
      const createBody = mock.requests.find(r => r.method === "POST" && r.path === "/style-guides")!.body as { transitions: Array<{ id: string; isDefault: boolean }> };
      expect(createBody.transitions.map(t => [t.id, t.isDefault])).toEqual([["tr_1", true], ["tr_2", false]]);

      const attached = jsonOf<{ assetId: string; duration: number }>(await ok(c, "style_guide_manage", { action: "attach_file", styleGuideId: "ff-style", mediaId: "m_whoosh" }));
      expect(attached).toMatchObject({ assetId: "as_1", duration: 0.8 });
      expect(mock.requests.find(r => r.path === "/style-guides/sg_ff/assets")?.body).toEqual({ mediaId: "m_whoosh" });
      const attachedLut = jsonOf<{ assetId: string; name: string }>(await ok(c, "style_guide_manage", { action: "attach_file", styleGuideId: "ff-style", lutFile: "looks/Warm-0123456789.cube" }));
      expect(attachedLut).toMatchObject({ assetId: "as_lut", name: "Warm.cube" });
      expect(mock.requests.filter(r => r.path === "/style-guides/sg_ff/assets").at(-1)?.body).toEqual({ projectId: "prj_test", lutFile: "looks/Warm-0123456789.cube" });
      expect((await call(c, "style_guide_manage", { action: "attach_file", styleGuideId: "ff-style" })).isError).toBe(true);
      const started = jsonOf<{ taskId: string }>(await ok(c, "style_guide_manage", { action: "edit_with_agent", styleGuideId: "ff-style", prompt: "Make the lower thirds bolder" }));
      expect(started.taskId).toBe("tsk_sg");
      expect(mock.requests.find(r => r.path === "/style-guides/sg_ff/edit")?.body).toMatchObject({ prompt: "Make the lower thirds bolder" });
    } finally {
      await c.close();
    }
  });

  it("changes only the preferences it names, and adds to Talking to you without losing what is there", async () => {
    let settings = { defaultAgent: "claude", talkingToYou: "Be brief.", checkIn: "balanced", learningChecks: true };
    mock.state.extra = (req, res) => {
      if (req.method === "GET" && req.path === "/settings") return reply(res, { settings });
      if (req.method === "PATCH" && req.path === "/settings") {
        settings = { ...settings, ...(req.body as object) };
        return reply(res, { settings });
      }
      return false;
    };
    const c = await connect({ taskId: "tsk_self", task: makeTask() });
    try {
      await ok(c, "settings_update", { addToTalkingToYou: "Give times as m:ss.", checkIn: "less" });
      expect(mock.requests.find(r => r.method === "PATCH")?.body).toEqual({ checkIn: "less", talkingToYou: "Be brief.\nGive times as m:ss." });
      expect((await call(c, "settings_update", {})).isError).toBe(true);
      expect((await call(c, "settings_update", { talkingToYou: "x", addToTalkingToYou: "y" })).isError).toBe(true);
      // Nothing outside the named preferences can be set this way.
      expect((await call(c, "settings_update", { defaultAgent: "codex" } as Record<string, unknown>)).isError).toBe(true);
      expect((await call(c, "settings_update", { cutsAsItGoes: false } as Record<string, unknown>)).isError).toBe(true);
    } finally {
      await c.close();
    }
  });
});
