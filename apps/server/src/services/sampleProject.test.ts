import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createApp, type ScarletApp } from "../app.js";
import { accessToken } from "../auth.js";
import { resolveTimeline } from "./timeline.js";
import { openSampleProject } from "./sampleProject.js";

const sampleDir = resolve(dirname(fileURLToPath(import.meta.url)), "../../../../samples/first-project");
let directory: string;
let workspace: ScarletApp;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "scarlet-sample-test-"));
  workspace = createApp({ dataDir: directory, skillsSeedDir: join(directory, "empty-seed"), sampleDir, env: {}, log: () => {} });
});
afterEach(async () => {
  await workspace.ctx.close();
  rmSync(directory, { recursive: true, force: true });
});

it("makes the sample once: its clip transcribed, on the timeline, and one finished request whose cuts are applied", async () => {
  const { ctx } = workspace;
  const recorded = vi.spyOn(ctx.telemetry, "record");
  const { project, threadId } = await openSampleProject(ctx);
  expect(recorded.mock.calls.filter(([event]) => event === "task.requested")).toHaveLength(0);
  expect(project.name).toBe("Sample: Scott Kelly on bullying");
  expect(project.settings).toMatchObject({ width: 1280, height: 720 });
  const [media] = ctx.repos.projects.listMedia(project.id);
  expect(media).toMatchObject({ status: "ready", kind: "video", name: "Scott Kelly on bullying.mp4", previewMode: "on-demand" });
  expect(ctx.repos.transcripts.get(media!.transcriptId!)?.segments.flatMap(s => s.words).length).toBeGreaterThan(100);

  // The request is done, its one save applied, and nothing is left for a model to pick up.
  const tasks = ctx.repos.tasks.select("project_id = ?", [project.id]);
  expect(tasks).toHaveLength(1);
  expect(tasks[0]).toMatchObject({ id: threadId, state: "done", instruction: "Make it about 30 seconds" });
  const [change] = ctx.repos.changes.select("project_id = ?", [project.id]);
  expect(change).toMatchObject({ state: "approved", taskId: threadId });
  expect(change!.ops).toHaveLength(4);
  expect(change!.timelineEdits?.map(e => e.label)).toEqual(["Silence before the first word", "The awareness-month date",
    "A line that repeats the point", "The web address at the end"]);
  const head = resolveTimeline(ctx, ctx.repos.projects.header(project.id)!);
  const clips = head.tracks.find(t => t.id === "v1")!.clips;
  expect(clips).toHaveLength(3);
  const length = Math.max(...clips.map(c => c.timelineIn + (c.kind === "media" ? c.sourceOut - c.sourceIn : 0)));
  expect(length).toBeGreaterThan(30);
  expect(length).toBeLessThan(33);
  expect(tasks[0]!.summary).toContain(`from ${Math.round(media!.duration!)} to ${Math.floor(length)} seconds`);
  expect(tasks[0]!.summary).toContain("Open a cut in Done to compare Before and After");
  expect(tasks[0]!.summary).not.toMatch(/\bkeep\b/i);
  expect(ctx.repos.projects.threads(project.id).find(t => t.id === threadId)?.status).toBe("done");

  // Asked again it opens the same one, also once archived, and makes a new one after it went to the trash.
  ctx.repos.projects.update(project.id, { archived: true });
  const again = await openSampleProject(ctx);
  expect(again).toMatchObject({ project: { id: project.id, archived: false }, threadId });
  ctx.repos.projects.softDelete(project.id);
  expect((await openSampleProject(ctx)).project.id).not.toBe(project.id);
});

it("takes the starting chat model only when the sample is first created", async () => {
  const { app, ctx } = workspace;
  const open = (agent: string) => app.request("/api/projects/sample", {
    method: "POST", headers: { Authorization: `Bearer ${accessToken(ctx)}`, "Content-Type": "application/json" },
    body: JSON.stringify({ chatModel: { agent } }),
  }).then(r => r.json());
  const { project } = await open("gemini");
  expect(project.chatModel).toEqual({ agent: "gemini" });
  expect(await open("codex")).toMatchObject({ project: { id: project.id, chatModel: { agent: "gemini" } } });
});

it("opens the sample over the API, and says so when this copy has none", async () => {
  const { app, ctx } = workspace;
  const headers = { Authorization: `Bearer ${accessToken(ctx)}` };
  const [first, second] = await Promise.all([1, 2].map(() => app.request("/api/projects/sample", { method: "POST", headers })));
  expect(first!.status).toBe(201);
  const a = await first!.json() as { project: { id: string } };
  const b = await second!.json() as { project: { id: string } };
  expect(a.project.id).toBe(b.project.id);
  const [{ id: threadId }] = ctx.repos.tasks.select("project_id = ?", [a.project.id]);
  expect(ctx.repos.projects.summaries()).toHaveLength(1);
  // Each of the four is a cut on its own join, with the footage it took out.
  const list = await app.request(`/api/projects/${a.project.id}/threads/${threadId}/edits`, { headers });
  const { edits } = await list.json() as { edits: Array<{ label: string; kind?: string; beforeCut?: { removed: { start: number; end: number } } }> };
  expect(edits.map(e => [e.label, e.kind, !!e.beforeCut?.removed])).toEqual([["Silence before the first word", "cut", true], ["The awareness-month date", "cut", true],
    ["A line that repeats the point", "cut", true], ["The web address at the end", "cut", true]]);

  const bare = createApp({ dataDir: mkdtempSync(join(tmpdir(), "scarlet-sample-none-")), skillsSeedDir: join(directory, "empty-seed"), env: {}, log: () => {} });
  try {
    const res = await bare.app.request("/api/projects/sample", { method: "POST", headers: { Authorization: `Bearer ${accessToken(bare.ctx)}` } });
    expect(res.status).toBe(404);
    expect(await res.json()).toMatchObject({ error: { code: "sample_missing" } });
    expect(bare.ctx.repos.projects.summaries()).toHaveLength(0);
  } finally {
    await bare.ctx.close();
    rmSync(bare.ctx.paths.root, { recursive: true, force: true });
  }
});
