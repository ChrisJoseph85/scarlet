import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { createProject } from "@scarlet/timeline";
import { createTask } from "../services/tasks.js";
import type { WsEvent } from "@scarlet/shared";
import { createApp, type ScarletApp } from "../app.js";
import { accessToken } from "../auth.js";

let dataDir: string;
let app: ScarletApp;
let told: WsEvent[];

beforeEach(async () => {
  dataDir = await mkdtemp(join(tmpdir(), "scarlet-hosts-"));
  app = createApp({ dataDir, skillsSeedDir: join(dataDir, "none"), env: {}, log: () => {} });
  told = [];
  app.ctx.bus.on("ws", event => { if (event.type === "host.updated") told.push(event); });
});
afterEach(async () => {
  await app.ctx.close();
  await rm(dataDir, { recursive: true, force: true });
});

async function post<T>(path: string, body: unknown): Promise<T> {
  const res = await app.app.request(`/api${path}`, {
    method: "POST", headers: { Authorization: `Bearer ${accessToken(app.ctx)}`, "content-type": "application/json" }, body: JSON.stringify(body),
  });
  expect(res.status).toBeLessThan(300);
  return res.json() as Promise<T>;
}

it("tells the window of a heartbeat only when the host's assistants change or it comes back online", async () => {
  const agents = [{ id: "claude", installed: true }];
  const { host } = await post<{ host: { id: string } }>("/hosts/register", { name: "Mac", platform: "darwin", agents });
  expect(told).toHaveLength(1);

  // The same assistants, still online: saved, and nothing sent.
  await post(`/hosts/${host.id}/heartbeat`, { agents, running: [] });
  await post(`/hosts/${host.id}/heartbeat`, { running: [] });
  expect(told).toHaveLength(1);
  expect(Date.now() - Date.parse(app.ctx.repos.hosts.get(host.id)!.lastSeenAt!)).toBeLessThan(5_000);

  // A new model list is something the window shows.
  await post(`/hosts/${host.id}/heartbeat`, { agents: [{ id: "claude", installed: true, models: ["sonnet"] }], running: [] });
  expect(told).toHaveLength(2);

  // A host silent long enough to read as offline is announced as online again.
  const saved = app.ctx.repos.hosts.get(host.id)!;
  app.ctx.repos.hosts.put({ ...saved, lastSeenAt: new Date(Date.now() - 10 * 60_000).toISOString() });
  await post(`/hosts/${host.id}/heartbeat`, { running: [] });
  expect(told).toHaveLength(3);
  expect(told.at(-1)).toMatchObject({ host: { id: host.id, online: true } });
});

it("lists and re-registers a saved host that also reported a newer provider", async () => {
  const agents = [{ id: "codex", installed: true }];
  const body = { name: "Editor", platform: "win32", agents };
  const { host } = await post<{ host: { id: string } }>("/hosts/register", body);
  app.ctx.db.prepare("UPDATE agent_hosts SET json = json_insert(json, '$.agents[#]', json(?)) WHERE id = ?")
    .run(JSON.stringify({ id: "future-provider", installed: true }), host.id);
  const response = await app.app.request("/api/hosts", { headers: { Authorization: `Bearer ${accessToken(app.ctx)}` } });
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({ hosts: [{ id: host.id, agents }] });
  await post("/hosts/" + host.id + "/heartbeat", { running: [] });
  const row = app.ctx.db.prepare("SELECT json FROM agent_hosts WHERE id = ?").get(host.id) as { json: string };
  expect(JSON.parse(row.json).agents[1].id).toBe("future-provider");
  expect(await post("/hosts/register", body)).toMatchObject({ host: { id: host.id, agents } });
});

it("keeps new providers usable while saving a list that older editors can read", async () => {
  const agents = [{ id: "custom", installed: true, models: ["my-model"] }, { id: "codex", installed: true }];
  const { host } = await post<{ host: { id: string } }>("/hosts/register", { name: "Editor", platform: "win32", agents });
  const row = app.ctx.db.prepare("SELECT json FROM agent_hosts WHERE id = ?").get(host.id) as { json: string };
  expect(JSON.parse(row.json).agents).toEqual([agents[1]]);
  expect(app.ctx.repos.hosts.get(host.id)?.agents).toEqual(agents);
});

it("makes offline hosts from earlier releases readable when a library reopens", async () => {
  const agents = [{ id: "custom", installed: true }, { id: "codex", installed: true }, { id: "future-provider", installed: false }];
  const { host } = await post<{ host: { id: string } }>("/hosts/register", { name: "Offline PC", platform: "win32", agents: [agents[1]] });
  app.ctx.db.prepare("UPDATE agent_hosts SET json = json_set(json, '$.agents', json(?)) WHERE id = ?").run(JSON.stringify(agents), host.id);
  await app.ctx.close();
  app = createApp({ dataDir, skillsSeedDir: join(dataDir, "none"), env: {}, log: () => {} });
  const row = app.ctx.db.prepare("SELECT json FROM agent_hosts WHERE id = ?").get(host.id) as { json: string };
  const saved = JSON.parse(row.json);
  expect(saved.agents).toEqual([agents[1]]);
  expect(saved.extraAgents).toEqual([{ index: 0, agent: agents[0] }, { index: 2, agent: agents[2] }]);
  expect(app.ctx.repos.hosts.get(host.id)?.agents).toEqual(agents.slice(0, 2));
});

it("leaves an edit in line when the host disconnected before its first claim", async () => {
  const { host } = await post<{ host: { id: string } }>("/hosts/register", {
    name: "Mac", platform: "darwin", agents: [{ id: "claude", installed: true }],
  });
  const project = app.ctx.repos.projects.insert(createProject("Interrupted claim"));
  const task = createTask(app.ctx, { projectId: project.id, kind: "edit", agent: "claude", instruction: "Add a title",
    createdBy: { type: "human", name: "Editor" } });
  const path = `/hosts/${host.id}/claim`;
  const body = { agents: ["claude"], checkAgents: [] };
  await app.app.request(`/api${path}?wait=5`, {
    method: "POST", signal: AbortSignal.abort(), body: JSON.stringify(body),
    headers: { Authorization: `Bearer ${accessToken(app.ctx)}`, "content-type": "application/json" },
  });
  expect(app.ctx.repos.tasks.get(task.id)?.state).toBe("queued");
  expect(await post(path, body)).toMatchObject({ task: { id: task.id, state: "claimed" } });
});
