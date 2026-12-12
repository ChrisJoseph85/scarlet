import { randomUUID } from "node:crypto";
import { EventEmitter, once } from "node:events";
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { afterAll, beforeAll, describe, expect, it, onTestFinished, vi } from "vitest";
import { WebSocketServer, type WebSocket } from "ws";
import { type AddressInfo } from "node:net";
import { ScarletApiError, ScarletClient, type Task, type TaskEvent } from "@scarlet/shared";
import * as mock from "@scarlet/mcp/mock";
import { AgentHost, type HostOptions } from "./host.js";
import type { AgentConfig } from "./config.js";
import { promptTimeLimit, stalledReason, timedOutReason } from "./runLimits.js";
import { claudeConfigDir, claudeProjectDir, claudeProjectDirs, pruneTaskDirs, removeClaudeSessions, removeControlFiles } from "./taskDirs.js";
import { humanDuration } from "./logText.js";
import { codexHomeDir } from "./runners/codex.js";
import { DEFAULT_STALL_MS } from "./runners/types.js";
import type { RunAgentFn, RunAgentOptions } from "./runners/types.js";

const task: Task = {
  id: "task_1",
  projectId: "prj_test",
  kind: "edit",
  agent: "claude",
  model: "opus",
  instruction: "Make the first cut",
  context: {},
  state: "queued",
  createdBy: { type: "human", name: "Matt" },
  hostId: null,
  changeIds: [],
  question: null,
  summary: null,
};

interface Srv {
  server: Awaited<ReturnType<typeof mock.startMockServer>>;
  events: EventEmitter;
  taskEvents: TaskEvent[];
  completes: unknown[];
  claims: unknown[];
  queue: Task[];
  prompts: Array<Record<string, string>>;
  questions: Array<Record<string, unknown>>;
  /** CLI session the engine holds for the pending question. */
  session?: string;
  /** Holds a posted event before the engine stores and acknowledges it. */
  eventGate?: (ev: TaskEvent) => Promise<void>;
  /** Holds a claim open, as the engine's long poll does. */
  claimGate?: () => Promise<void>;
  /** One-off failures: the next request to the named route answers with this status. */
  failNext: Partial<Record<"heartbeat" | "claim" | "prompt" | "complete", number>>;
  /** What the engine says the task's state is. */
  taskState: Task["state"];
  /** The engine hands this attempt's CLI session to a later attempt (`sessionCarriesOn`), as a pause of editing does. */
  carriesOn?: boolean;
  /** The engine's words for a refused tool, in the prompt it builds. */
  refusedTool?: string;
  /** The engine launches this run with the harness's own tools (`workspace`). */
  workspace?: boolean;
  /** Optional custom prompt response hook for multi-task host tests. */
  onPrompt?: (id: string, query: Record<string, string>) => unknown;
  /** Optional custom complete response hook for multi-task host tests. */
  onComplete?: (id: string, body: { state?: Task["state"] }) => unknown;
}

async function startServer(questionFailures = 0): Promise<Srv> {
  const state = mock.makeState();
  state.skills = [
    { id: "s1", name: "first-cut-dialogue", description: "First cut", content: "---\nname: first-cut-dialogue\n---\n# First cut\nDo it.", scope: "team", ownerId: null, projectId: null, agents: [], enabled: true, version: 1 },
  ];
  const srv: Srv = { server: null!, events: new EventEmitter(), taskEvents: [], completes: [], claims: [], queue: [{ ...task }], prompts: [], questions: [], failNext: {}, taskState: "running" };
  state.extra = (req, res) => {
    const send = (status: number, body: unknown) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
      return true;
    };
    const failed = (route: keyof Srv["failNext"]) => {
      const status = srv.failNext[route];
      if (!status) return false;
      delete srv.failNext[route];
      return send(status, { error: { code: status === 404 ? "not_found" : "unavailable", message: `${route} refused` } });
    };
    if (req.method === "POST" && req.path === "/hosts/register") {
      return send(200, { host: { id: "host_1", userId: "u1", name: (req.body as { name: string }).name, platform: "test", agents: (req.body as { agents: unknown }).agents, online: true } });
    }
    if (req.method === "POST" && /^\/hosts\/host_1\/heartbeat$/.test(req.path)) return failed("heartbeat") || send(200, {});
    if (req.method === "POST" && req.path === "/projects/prj_test/tasks") return send(201, { task: { ...task, state: "queued" } });
    if (req.method === "POST" && /^\/hosts\/host_1\/claim$/.test(req.path)) {
      srv.claims.push({ query: Object.fromEntries(req.query), body: req.body });
      srv.events.emit("claim");
      if (failed("claim")) return true;
      const answer = () => {
        const t = srv.queue.shift() ?? null;
        if (t) t.state = "claimed";
        return send(200, { task: t });
      };
      return srv.claimGate ? srv.claimGate().then(answer) : answer();
    }
    if (req.method === "GET" && ["/tasks/task_1", "/tasks/resumed"].includes(req.path)) {
      return send(200, { task: { ...task, id: req.path.split("/").pop(), state: srv.taskState, ...(srv.carriesOn && { sessionCarriesOn: true }) }, events: srv.taskEvents });
    }
    const prompt = /^\/tasks\/([^/]+)\/prompt$/.exec(req.path);
    if (req.method === "GET" && prompt) {
      if (failed("prompt")) return true;
      // The engine builds the prompt (see apps/server taskPrompt). The host passes it through.
      const query = Object.fromEntries(req.query);
      srv.prompts.push({ id: prompt[1]!, ...query });
      if (srv.onPrompt) return send(200, srv.onPrompt(prompt[1]!, query));
      const last = srv.taskEvents.filter((e) => e.type === "question" || e.type === "answer").at(-1);
      const resumeSession = !query.fresh && last?.type === "answer" ? srv.session : undefined;
      const words = { ...(srv.refusedTool && { refusedTool: srv.refusedTool }), ...(srv.workspace && { workspace: true }) };
      return send(200, resumeSession
        ? { systemPrompt: `SYS ${query.workDir}`, instruction: `The editor answered: "${last!.text}"`, resumeSession, ...words }
        : { systemPrompt: `SYS ${query.workDir}`, instruction: task.instruction, ...words });
    }
    const eventsRoute = /^\/tasks\/([^/]+)\/events$/.exec(req.path);
    if (req.method === "POST" && eventsRoute && (eventsRoute[1] === "task_1" || srv.onComplete)) {
      const store = () => {
        srv.taskEvents.push(req.body as TaskEvent);
        return send(200, {});
      };
      return srv.eventGate ? srv.eventGate(req.body as TaskEvent).then(store) : store();
    }
    if (req.method === "POST" && req.path === "/tasks/task_1/question") {
      if (questionFailures-- > 0) return send(503, { error: { message: "temporarily unavailable" } });
      const body = req.body as { text: string; sessionId?: string | null };
      srv.questions.push(body);
      if (body.sessionId !== undefined) srv.session = body.sessionId ?? undefined;
      srv.taskEvents.push({ type: "question", text: body.text });
      res.once("finish", () => srv.events.emit("question"));
      return send(200, { waiting: true });
    }
    const completeRoute = /^\/tasks\/([^/]+)\/complete$/.exec(req.path);
    if (req.method === "POST" && completeRoute && (["task_1", "resumed"].includes(completeRoute[1]!) || srv.onComplete)) {
      if (failed("complete")) return true;
      srv.completes.push(req.body);
      res.once("finish", () => srv.events.emit("complete"));
      if (srv.onComplete) return send(200, srv.onComplete(completeRoute[1]!, req.body as { state?: Task["state"] }));
      // The engine keeps the ids of the changes the run's events named, and answers with them.
      const changeIds = srv.taskEvents.flatMap((e) => (e.type === "change" ? [String(e.data?.changeId)] : []));
      return send(200, { task: { ...task, state: (req.body as { state: string }).state, changeIds, ...(srv.carriesOn && { sessionCarriesOn: true }) } });
    }
    return false;
  };
  srv.server = await mock.startMockServer(state);
  onTestFinished(() => srv.server.close());
  return srv;
}

let workRoot: string;
beforeAll(async () => {
  workRoot = await mkdtemp(join(tmpdir(), "scarlet-host-"));
});
afterAll(async () => {
  await rm(workRoot, { recursive: true, force: true });
});

function makeHost(srv: Srv, runner: RunAgentFn, wsUrl?: string, options: Partial<HostOptions> = {}) {
  const client = new ScarletClient({ baseUrl: srv.server.url, token: "agent-token" });
  if (wsUrl) client.wsUrl = () => wsUrl;
  const saved: unknown[] = [];
  const host = new AgentHost({
    client,
    config: { server: srv.server.url, token: "agent-token", name: "test-host" },
    saveConfig: async (c) => void saved.push(c),
    runner,
    detect: async () => [
      { id: "claude", installed: true, loggedIn: true, version: "2.1.0", models: ["opus"] },
      { id: "codex", installed: false },
      { id: "gemini", installed: false },
    ],
    workRoot,
    mcpCliPath: "C:/fake/mcp/cli.js",
    ws: Boolean(wsUrl),
    heartbeatMs: 60_000,
    claimWaitSeconds: 1,
    idlePollMs: 50,
    log: () => undefined,
    ...options,
  });
  return { host, saved, client };
}

// Three runs, each making its task folder owner-only: on Windows that goes through icacls and takes seconds.
it("records the engine's resulting state and a question that no longer pauses the task", async () => {
  const startedAt = "2026-11-16T16:45:00.000Z";
  const claimed = { ...task, state: "claimed" as const, startedAt };
  const lines: string[] = [];
  const requests: string[] = [];
  let completion = { ...claimed, state: "queued", changeIds: [] };
  const client = new ScarletClient({
    baseUrl: "https://fixture.test",
    fetch: async input => {
      const { pathname } = new URL(String(input));
      requests.push(pathname);
      if (pathname.endsWith("/prompt")) return Response.json({ systemPrompt: "SYS", instruction: "Edit this" });
      if (pathname.endsWith("/complete")) return Response.json({ task: completion });
      if (pathname.endsWith("/question")) return Response.json({ waiting: false });
      return Response.json({ task: claimed, events: [] });
    },
  });
  const host = (runner: RunAgentFn) => new AgentHost({
    client, config: { server: "https://fixture.test", token: "fixture" }, workRoot,
    mcpCliPath: "fixture-mcp", runner, log: line => lines.push(line),
  });
  const result = async () => ({ ok: true, summary: "Private edit" });
  await host(result).runTask(claimed, new AbortController().signal);
  completion = { ...completion, state: "done", startedAt: "2026-11-16T16:46:00.000Z" };
  await host(result).runTask(claimed, new AbortController().signal);
  await host(async () => ({ ok: true, summary: "", question: "Private question" })).runTask(claimed, new AbortController().signal);
  expect(lines).toContainEqual(expect.stringMatching(/requested=done state=queued outcome=changed/));
  expect(lines).toContainEqual(expect.stringMatching(/requested=done state=done outcome=superseded/));
  expect(lines).toContain(`[host] question task=${task.id} attempt=${startedAt} outcome=not_waiting`);
  expect(lines).toContainEqual(expect.stringMatching(new RegExp(`^task ${task.id}: \\w+ ended \\(exit code none\\) after \\d+m?s; 0 tool calls, 0 errors$`)));
  expect(requests.filter(path => path.endsWith("/complete"))).toHaveLength(2);
  expect(lines.join("\n")).not.toContain("Private");
}, 30_000);

it("stays stopped when it is stopped while it is still starting", async () => {
  const sent: string[] = [];
  const client = new ScarletClient({
    baseUrl: "https://fixture.test",
    fetch: async (input) => {
      const { pathname } = new URL(String(input));
      sent.push(pathname);
      if (pathname.endsWith("/hosts/register")) return Response.json({ host: { id: "host_1", userId: "u1", name: "one", platform: "test", agents: [], online: true } });
      if (pathname.endsWith("/claim")) return Response.json({ task: null });
      return Response.json({});
    },
  });
  let detected!: () => void;
  const detecting = new Promise<void>((resolve) => { detected = resolve; });
  const host = new AgentHost({
    client, config: { server: "https://fixture.test", token: "fixture" }, workRoot, mcpCliPath: "fixture-mcp",
    runner: async () => ({ ok: true, summary: "" }), ws: false, heartbeatMs: 10, idlePollMs: 10, log: () => undefined,
    detect: async () => {
      await detecting;
      return [{ id: "claude", installed: true, loggedIn: true, version: "2.1.0", models: ["opus"] }];
    },
  });
  const started = host.start();
  // Detecting the assistants takes seconds. Quit meanwhile.
  await host.stop();
  detected();
  await started;
  await delay(80);
  // Nothing goes on behind the quit: no registration, no heartbeat, no claim.
  expect(sent).toEqual([]);
});

it("names a run started with runOne in its heartbeats, and stops it when a heartbeat's reply says it was cancelled", async () => {
  const beats: string[][] = [];
  let state: Task["state"] = "queued";
  let cancel = false;
  const client = new ScarletClient({
    baseUrl: "https://fixture.test",
    fetch: async (input, init) => {
      const { pathname } = new URL(String(input));
      if (pathname.endsWith("/hosts/register")) return Response.json({ host: { id: "host_1", userId: "u1", name: "one", platform: "test", agents: [], online: true } });
      if (pathname.endsWith("/heartbeat")) {
        beats.push((JSON.parse(String(init?.body)) as { running: string[] }).running);
        if (cancel) state = "cancelled";
        return Response.json({ cancelled: cancel ? [task.id] : [] });
      }
      if (pathname.endsWith("/claim")) return Response.json({ task: { ...task, state: state = "claimed" } });
      if (pathname.endsWith("/prompt")) return Response.json({ systemPrompt: "SYS", instruction: "Edit this" });
      if (pathname.endsWith("/complete")) return Response.json({ task: { ...task, state: state = "done" } });
      return Response.json({ task: { ...task, state }, events: [] });
    },
  });
  const host = (runner: RunAgentFn) => new AgentHost({
    client, config: { server: "https://fixture.test", token: "fixture" }, workRoot, mcpCliPath: "fixture-mcp", runner,
    detect: async () => [{ id: "claude", installed: true, loggedIn: true, version: "2.1.0", models: ["opus"] }],
    heartbeatMs: 10, log: () => undefined,
  });
  // The engine fails a claimed run that no heartbeat names for 90 s as a lost worker.
  const ended = await host(async () => {
    await vi.waitFor(() => expect(beats.length).toBeGreaterThanOrEqual(2));
    return { ok: true, summary: "" };
  }).runOne(task.projectId, { kind: "edit", agent: "claude", instruction: task.instruction }, undefined, 5);
  expect(ended.state).toBe("done");
  expect(beats.slice(0, 2)).toEqual([[task.id], [task.id]]);

  state = "queued";
  let aborted: unknown;
  await host(async (opts) => {
    // Cancel only once the runner has started; an earlier heartbeat stops the task before calling it.
    cancel = true;
    await new Promise<void>((resolve) => opts.signal?.addEventListener("abort", () => resolve(), { once: true }));
    aborted = opts.signal?.reason;
    return { ok: false, summary: "", error: "stopped" };
  }).runOne(task.projectId, { kind: "edit", agent: "claude", instruction: task.instruction }, undefined, 5);
  expect(aborted).toBe("server-cancelled");
});

async function startHostAndWait(host: AgentHost, ready: Promise<unknown>) {
  const started = host.start();
  onTestFinished(async () => {
    await host.stop();
    await started;
  });
  await Promise.race([ready, started]);
}

/** An empty home folder for the length of a test, so what a host does with Claude Code's folders there can be seen. Ask for it before starting the host. */
async function claudeHome(): Promise<string> {
  const home = await mkdtemp(join(tmpdir(), "scarlet-home-"));
  // Node reads the home folder from the environment each time it is asked: HOME, or USERPROFILE on Windows.
  vi.stubEnv("HOME", home);
  vi.stubEnv("USERPROFILE", home);
  // Claude Code keeps its files in the home unless this names another place, as it may where the tests are run.
  vi.stubEnv("CLAUDE_CONFIG_DIR", undefined);
  onTestFinished(async () => {
    vi.unstubAllEnvs();
    await rm(home, { recursive: true, force: true });
  });
  return home;
}

/** What a Claude run has in its folder and in the home while it works: the control file with the engine token, and its session folder. */
async function claudeRunFiles(cwd: string, home: string): Promise<string> {
  await mkdir(join(cwd, ".scarlet"), { recursive: true });
  await writeFile(join(cwd, ".scarlet", "mcp.json"), "token");
  const session = claudeProjectDir(await realpath(cwd), join(home, ".claude"))!;
  await mkdir(session, { recursive: true });
  return session;
}

// Windows starts PowerShell for each private directory. A resumed task can require five calls across two preparations.
describe("AgentHost", { timeout: 30_000 }, () => {
  it("keeps a run’s choices and error text on the request and out of the host log", async () => {
    const srv = await startServer();
    const lines: string[] = [];
    const selection = randomUUID();
    const detail = randomUUID();
    const { host } = makeHost(srv, async opts => {
      expect(opts.model).toBe(selection);
      opts.onEvent({ type: "log", text: selection, data: { kind: "init" } });
      opts.onEvent({ type: "log", text: detail, data: { kind: "connection" } });
      opts.log?.(`runner refused ${selection}`);
      opts.log?.(`process exited; stderr: ${detail}`);
      throw new Error(detail);
    }, undefined, { log: line => lines.push(line) });
    await host.runTask({ ...task, model: selection }, new AbortController().signal);
    expect(srv.completes).toContainEqual(expect.objectContaining({ state: "failed", error: detail }));
    expect(lines).toContain(`task ${task.id} (${task.kind})`);
    expect(lines).toContain("process exited");
    expect(lines.join("\n")).not.toContain(selection);
    expect(lines.join("\n")).not.toContain(detail);
  });

  it("registers, claims, runs, streams events and completes", async ({ signal }) => {
    const srv = await startServer();
    const seen: RunAgentOptions[] = [];
    const runner: RunAgentFn = async (opts) => {
      seen.push(opts);
      opts.onEvent({ type: "log", text: "Reading transcript" });
      opts.onEvent({ type: "tool", text: "scarlet.timeline_first_cut {...}",
        data: { tool: "scarlet.timeline_first_cut", toolUseId: "call-1", input: { edit: "カ".repeat(800_000) } } });
      // Simulate what the MCP server does when timeline_propose succeeds, some time after the CLI wrote the lines above.
      await vi.waitFor(() => expect(srv.taskEvents).toHaveLength(2));
      expect(srv.taskEvents[1]!.data).toEqual({ tool: "scarlet.timeline_first_cut", toolUseId: "call-1", truncated: true });
      await new ScarletClient({ baseUrl: opts.mcp.env.SCARLET_SERVER!, token: opts.mcp.env.SCARLET_TOKEN }).postTaskEvent(opts.mcp.env.SCARLET_TASK!, {
        type: "change",
        text: "Proposed change chg_7",
        data: { changeId: "chg_7" },
      });
      opts.onEvent({ type: "result", text: "First cut proposed." });
      await writeFile(join(opts.mcp.env.SCARLET_WORKDIR!, "cut.otio"), "kept");
      await writeFile(join(opts.cwd, "mcp.json"), "token");
      return { ok: true, summary: "First cut proposed as chg_7.", usage: { model: "opus", inputTokens: 12, outputTokens: 34, cacheReadTokens: 560, cacheWriteTokens: 78, reasoningTokens: 0 } };
    };
    const { host, saved } = makeHost(srv, runner);
    await startHostAndWait(host, once(srv.events, "complete", { signal }));

    // Sequence: register -> claim -> (task fetch, engine prompt) -> events -> complete
    const paths = srv.server.requests.map((r) => `${r.method} ${r.path}`);
    expect(paths[0]).toBe("POST /hosts/register");
    expect(paths[1]).toBe("POST /hosts/host_1/claim");
    expect(paths.indexOf("POST /tasks/task_1/events")).toBeGreaterThan(paths.indexOf("GET /tasks/task_1/prompt"));
    expect(paths).not.toContain("GET /projects/prj_test");
    expect(paths.indexOf("POST /tasks/task_1/complete")).toBeGreaterThan(paths.lastIndexOf("POST /tasks/task_1/events"));
    expect(paths.indexOf("POST /tasks/task_1/usage")).toBeGreaterThan(paths.lastIndexOf("POST /tasks/task_1/events"));
    expect(paths.indexOf("POST /tasks/task_1/usage")).toBeLessThan(paths.indexOf("POST /tasks/task_1/complete"));
    expect(srv.server.requests.find(r => r.path === "/tasks/task_1/usage")?.body).toEqual({ model: "opus", inputTokens: 12, outputTokens: 34, cacheReadTokens: 560, cacheWriteTokens: 78, reasoningTokens: 0 });
    expect(srv.claims[0]).toMatchObject({ query: { wait: "1" }, body: { agents: ["claude"] } });
    expect(saved[0]).toMatchObject({ hostId: "host_1" });

    expect(srv.taskEvents.map((e) => e.type)).toEqual(["log", "tool", "change"]);
    expect(srv.completes).toEqual([{ state: "done", summary: "First cut proposed as chg_7.", error: undefined }]);

    // Runner inputs
    const run = seen[0]!;
    expect(run.agent).toBe("claude");
    expect(run.model).toBe("opus");
    expect(run.instruction).toBe("Make the first cut");
    expect(run.resumeSession).toBeUndefined();
    expect(run.cwd.startsWith(join(workRoot, "tasks-v2"))).toBe(true);
    expect(run.mcp.env.SCARLET_WORKDIR).toBe(join(run.cwd, "artifacts"));
    expect(srv.prompts).toEqual([{ id: "task_1", workDir: run.mcp.env.SCARLET_WORKDIR }]);
    expect(run.systemPrompt).toBe(`SYS ${run.mcp.env.SCARLET_WORKDIR}`);
    // The finished task keeps only its artifacts.
    await vi.waitFor(async () => expect(await readdir(run.cwd)).toEqual(["artifacts"]));
    expect(await readFile(join(run.cwd, "artifacts", "cut.otio"), "utf8")).toBe("kept");
    expect(run.mcp.args).toEqual(["C:/fake/mcp/cli.js"]);
    expect(run.mcp.env).toMatchObject({ SCARLET_SERVER: srv.server.url, SCARLET_TOKEN: "agent-token", SCARLET_PROJECT: "prj_test", SCARLET_TASK: "task_1", SCARLET_AGENT: "claude", SCARLET_MODEL: "opus" });
  });

  it("runs a request's side checks in slots of their own while the request holds its runtime's only slot", async ({ signal }) => {
    const srv = await startServer();
    const check: Task = { ...task, id: "check_1", kind: "area_check", instruction: "What viewers may see at 155 s", context: { checksTaskId: "task_1" } };
    srv.queue.push(check);
    const send = srv.server.state.extra;
    srv.server.state.extra = (req, res) => {
      if (req.method === "GET" && req.path === "/tasks/check_1") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ task: { ...check, state: "running" }, events: [] }));
        return true;
      }
      return send!(req, res);
    };
    const release = Promise.withResolvers<void>();
    const running = new Set<string>();
    let most = 0;
    const { host } = makeHost(srv, async (opts) => {
      running.add(opts.mcp.env.SCARLET_TASK!);
      most = Math.max(most, running.size);
      srv.events.emit("running");
      await release.promise;
      running.delete(opts.mcp.env.SCARLET_TASK!);
      return { ok: true, summary: "" };
    }, undefined, { config: { server: srv.server.url, token: "agent-token", name: "test-host", maxParallel: 1 } });
    await startHostAndWait(host, (async () => { while (running.size < 2) await once(srv.events, "running", { signal }); })());
    // The edit took the one request slot; its check was claimed from a check slot, and ran beside it.
    expect([...running].sort()).toEqual(["check_1", "task_1"]);
    expect(srv.claims[0]).toMatchObject({ body: { agents: ["claude"], checkAgents: ["claude"] } });
    expect(srv.claims[1]).toMatchObject({ body: { agents: [], checkAgents: ["claude"] } });
    // Two check slots for one request slot: with one check running, the host still offers check slots and no request slot.
    await vi.waitFor(() => expect(srv.claims.length).toBeGreaterThan(2));
    expect(srv.claims.at(-1)).toMatchObject({ body: { agents: [], checkAgents: ["claude"] } });
    release.resolve();
    expect(most).toBe(2);
  });

  it("posts usage during a claim and waits for that report before persisting the final total", async ({ signal }) => {
    const srv = await startServer();
    const startedAt = "2026-04-01T12:00:00.000Z";
    srv.queue[0]!.startedAt = startedAt;
    const usage = { inputTokens: 12, outputTokens: 34, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0 };
    const finishReport = Promise.withResolvers<void>();
    const runnerFinished = Promise.withResolvers<void>();
    const send = srv.server.state.extra;
    srv.server.state.extra = (req, res) => {
      if (req.path === "/tasks/task_1/usage" && (req.body as { inputTokens: number }).inputTokens === 12) {
        return finishReport.promise.then(() => {
          res.writeHead(200, { "content-type": "application/json" });
          res.end("{}");
          return true;
        });
      }
      return send?.(req, res) ?? false;
    };
    const runner: RunAgentFn = async (opts) => {
      opts.onUsage?.(usage);
      await vi.waitFor(() => expect(srv.server.requests.filter(r => r.path.endsWith("/usage"))).toHaveLength(1));
      opts.onUsage?.({ ...usage, inputTokens: 24 });
      runnerFinished.resolve();
      return { ok: true, summary: "Done.", usage: { ...usage, inputTokens: 36 } };
    };
    const { host } = makeHost(srv, runner);
    const complete = once(srv.events, "complete", { signal });
    await startHostAndWait(host, runnerFinished.promise);
    try {
      expect(srv.completes).toHaveLength(0);
    } finally {
      finishReport.resolve();
    }
    await complete;
    const reports = srv.server.requests.filter(r => r.path.endsWith("/usage")).map(r => r.body);
    expect(reports).toEqual([{ ...usage, startedAt }, { ...usage, startedAt, inputTokens: 36 }]);
  });

  it("confirms a provider-reported question after a transient failure, and resumes with the answer", async ({ signal }) => {
    const srv = await startServer(1);
    const runs: RunAgentOptions[] = [];
    const runner: RunAgentFn = async (opts) => {
      runs.push(opts);
      if (runs.length === 1) {
        await writeFile(join(opts.mcp.env.SCARLET_WORKDIR!, "first.otio"), "first attempt");
        await mkdir(join(opts.cwd, ".scarlet"), { recursive: true });
        await writeFile(join(opts.cwd, ".scarlet", "mcp.json"), "token");
        await writeFile(join(opts.cwd, ".scarlet", "system.md"), "SYS");
        opts.onEvent({ type: "question", text: "Keep the intro?" });
        return { ok: true, summary: "", question: "Keep the intro?", questionPosted: true, sessionId: "sess-1", usage: { inputTokens: 5, outputTokens: 6, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0 } };
      }
      expect(await readFile(join(opts.mcp.env.SCARLET_WORKDIR!, "first.otio"), "utf8")).toBe("first attempt");
      return { ok: true, summary: "Done after answer." };
    };
    const { host } = makeHost(srv, runner);
    await startHostAndWait(host, once(srv.events, "question", { signal }));
    // The question response can arrive before the host releases the original claim.
    while (host.runningTaskIds.includes(task.id)) await once(srv.events, "claim", { signal });
    expect(srv.completes).toHaveLength(0);
    // A run that pauses for a question still reports its tokens.
    expect(srv.server.requests.filter(req => req.path === "/tasks/task_1/usage").map(req => req.body)).toEqual([{ inputTokens: 5, outputTokens: 6, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0 }]);
    expect(srv.server.requests.filter(req => req.path.endsWith("/question"))).toHaveLength(2);
    expect(srv.taskEvents).toEqual([expect.objectContaining({ type: "question", text: "Keep the intro?" })]);
    expect(srv.questions.at(-1)).toEqual({ startedAt: undefined, text: "Keep the intro?", sessionId: "sess-1" });
    // The answer may be days away: the file with the engine token goes now, and the resumed run writes it again.
    await expect(readFile(join(runs[0]!.cwd, ".scarlet", "mcp.json"), "utf8")).rejects.toThrow();
    expect(await readFile(join(runs[0]!.cwd, ".scarlet", "system.md"), "utf8")).toBe("SYS");

    // The editor answers; the server re-queues the task and the host continues the CLI session that asked.
    const completed = once(srv.events, "complete", { signal });
    srv.taskEvents.push({ type: "answer", text: "Yes, keep it" });
    srv.queue.push({ ...task });
    await completed;
    expect(runs[1]!.resumeSession).toBe("sess-1");
    expect(runs[1]!.instruction).toBe('The editor answered: "Yes, keep it"');
    expect(runs[1]!.cwd).toBe(runs[0]!.cwd);
    expect(srv.completes).toMatchObject([{ state: "done", summary: "Done after answer." }]);
  });

  it("starts a fresh run with the answers in the prompt when the CLI session is gone", async ({ signal }) => {
    const srv = await startServer();
    srv.session = "gone";
    srv.taskEvents.push({ type: "question", text: "Keep the intro?" }, { type: "answer", text: "Yes" });
    const runs: RunAgentOptions[] = [];
    const { host } = makeHost(srv, async (opts) => {
      runs.push(opts);
      return opts.resumeSession
        ? { ok: false, summary: "", error: "No conversation found with session ID: gone", resumeFailed: true, usage: { inputTokens: 5, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0 } }
        : { ok: true, summary: "Done fresh.", usage: { inputTokens: 100, outputTokens: 10, cacheReadTokens: 50, cacheWriteTokens: 0, reasoningTokens: 0 } };
    });
    await startHostAndWait(host, once(srv.events, "complete", { signal }));
    expect(runs.map((r) => [r.resumeSession, r.instruction])).toEqual([["gone", 'The editor answered: "Yes"'], [undefined, "Make the first cut"]]);
    expect(srv.prompts.map((p) => p.fresh)).toEqual([undefined, "1"]);
    expect(srv.completes).toMatchObject([{ state: "done", summary: "Done fresh." }]);
    // One report per claim, with the failed resume's tokens included.
    expect(srv.server.requests.filter(req => req.path === "/tasks/task_1/usage").map(req => req.body))
      .toEqual([{ inputTokens: 105, outputTokens: 10, cacheReadTokens: 50, cacheWriteTokens: 0, reasoningTokens: 0 }]);
  });

  it("opens the original folder and artifacts with a fresh MCP identity on resume, so the CLI session is found again", async () => {
    const srv = await startServer();
    const { host } = makeHost(srv, async () => ({ ok: true, summary: "" }));
    const first = await host.prepare(task);
    await writeFile(join(first.mcp.env.SCARLET_WORKDIR!, "edit.otio"), "saved edit");
    const resumed = await host.prepare({ ...task, id: "resumed", resumeRootId: task.id });
    expect(resumed.cwd).toBe(first.cwd);
    expect(resumed.mcp.env.SCARLET_TASK).toBe("resumed");
    expect(await readFile(join(resumed.mcp.env.SCARLET_WORKDIR!, "edit.otio"), "utf8")).toBe("saved edit");
  });

  it("fails only the original claim if the engine keeps refusing the question", async ({ signal }) => {
    const srv = await startServer(Infinity);
    const startedAt = "2026-04-01T12:00:00.000Z";
    srv.queue[0]!.startedAt = startedAt;
    const { host } = makeHost(srv, async () => ({ ok: true, summary: "", question: "Keep the intro?" }));
    await startHostAndWait(host, once(srv.events, "complete", { signal }));
    expect(srv.completes).toMatchObject([{ state: "failed", ifStartedAt: startedAt, error: expect.stringContaining("question") }]);
    expect(srv.taskEvents).toHaveLength(0);
  });

  it("subscribes to the task project and aborts its run on server cancellation", async ({ signal }) => {
    const srv = await startServer();
    const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    onTestFinished(() => new Promise<void>((resolve, reject) => wss.close(err => err ? reject(err) : resolve())));
    await once(wss, "listening", { signal });
    let socket: WebSocket | undefined;
    wss.on("connection", (ws) => {
      socket = ws;
      ws.on("message", (msg) => {
        const { type, projectId } = JSON.parse(msg.toString());
        if (projectId === task.projectId) srv.events.emit(type);
      });
    });
    let runSignal: AbortSignal | undefined;
    const { host, client } = makeHost(srv, async (opts) => {
      runSignal = opts.signal!;
      const aborted = once(runSignal, "abort");
      srv.events.emit("runnerStarted");
      await aborted;
      opts.onEvent({ type: "log", text: "late" });
      return { ok: true, summary: "late" };
    }, `ws://127.0.0.1:${(wss.address() as AddressInfo).port}`);
    const postTaskEvent = vi.spyOn(client, "postTaskEvent");
    await startHostAndWait(host, Promise.all([
      once(srv.events, "runnerStarted", { signal }),
      once(srv.events, "subscribe", { signal }),
    ]));
    const unsubscribed = once(srv.events, "unsubscribe", { signal });
    socket!.send(JSON.stringify({ type: "task.updated", task: { ...task, state: "cancelled" } }));
    await unsubscribed;
    expect(runSignal?.aborted).toBe(true);
    expect(postTaskEvent).not.toHaveBeenCalled();
    expect(srv.completes).toEqual([]);
    expect(srv.taskEvents).toEqual([]);
  });

  it("completes cancelled on stop()", async ({ signal }) => {
    const srv = await startServer();
    const { host } = makeHost(srv, async (opts) => {
      const aborted = once(opts.signal!, "abort");
      srv.events.emit("runnerStarted");
      await aborted;
      return { ok: false, summary: "partial", aborted: true, error: "cancelled" };
    });
    await startHostAndWait(host, once(srv.events, "runnerStarted", { signal }));
    await host.stop();
    expect(srv.completes).toMatchObject([{ state: "cancelled", interrupted: true, summary: "partial" }]);
  });

  it("asks the editor only a question the run ended on, not one the runner saw refused", async ({ signal }) => {
    const srv = await startServer();
    const { host } = makeHost(srv, async (opts) => {
      // The question was refused for its shape, and the model carried on to finish the edit.
      opts.onEvent({ type: "question", text: '{"text":"Keep?","options":"yes"}' });
      return { ok: true, summary: "Kept it." };
    });
    await startHostAndWait(host, once(srv.events, "complete", { signal }));
    expect(srv.questions).toEqual([]);
    expect(srv.completes).toMatchObject([{ state: "done", summary: "Kept it." }]);
  });

  it("keeps the CLI session and Codex home of an attempt the engine hands on to the one that resumes it", async ({ signal }) => {
    const home = await claudeHome();
    const sessions = () => readdir(join(home, ".claude", "projects"));
    // The run ends as the engine pauses the project's editing: it says the session carries on, in its answer to the
    // completion or on the task it cancelled.
    const end = async (how: "complete" | "cancelled") => {
      const srv = await startServer();
      srv.carriesOn = true;
      let made = { cwd: "", session: "" };
      const wss = how === "cancelled" ? new WebSocketServer({ host: "127.0.0.1", port: 0 }) : undefined;
      if (wss) {
        onTestFinished(() => new Promise<void>((resolve) => wss.close(() => resolve())));
        await once(wss, "listening", { signal });
        wss.on("connection", (ws) => srv.events.on("cancel", () => ws.send(JSON.stringify({ type: "task.updated", task: { ...task, state: "cancelled", sessionCarriesOn: true } }))));
      }
      const { host } = makeHost(srv, async (opts) => {
        made = { cwd: opts.cwd, session: await claudeRunFiles(opts.cwd, home) };
        await mkdir(codexHomeDir(opts.cwd), { recursive: true });
        if (!wss) return { ok: true, summary: "Paused." };
        const aborted = once(opts.signal!, "abort");
        srv.events.emit("runnerStarted");
        await aborted;
        return { ok: false, summary: "", aborted: true, error: "cancelled" };
      }, wss && `ws://127.0.0.1:${(wss.address() as AddressInfo).port}`);
      await startHostAndWait(host, once(srv.events, wss ? "runnerStarted" : "complete", { signal }));
      if (wss) srv.events.emit("cancel");
      await vi.waitFor(() => expect(host.runningTaskIds).toEqual([]), { timeout: 5_000 });
      return made;
    };
    for (const how of ["complete", "cancelled"] as const) {
      const { cwd, session } = await end(how);
      // The token still goes; the session and the thread stay for the attempt that carries on in them.
      expect(await readdir(cwd)).toEqual(["artifacts"]);
      expect(await sessions()).toContain(basename(session));
      expect((await readdir(dirname(cwd))).includes(basename(codexHomeDir(cwd)))).toBe(true);
    }
  });

  it("hands the runner the engine's words for a refused tool", async ({ signal }) => {
    const srv = await startServer();
    srv.refusedTool = "{tool} doesn't run in Scarlet.";
    const seen: RunAgentOptions[] = [];
    const { host } = makeHost(srv, async (opts) => {
      seen.push(opts);
      return { ok: true, summary: "" };
    });
    await startHostAndWait(host, once(srv.events, "complete", { signal }));
    expect(seen[0]!.refusedTool).toBe("{tool} doesn't run in Scarlet.");
  });

  it.skipIf(process.platform === "win32")("gives a request's runner its workspace, with launchers for the programs it found, and a side check none", async ({ signal }) => {
    const bin = await mkdtemp(join(tmpdir(), "scarlet-host-bin-"));
    onTestFinished(() => rm(bin, { recursive: true, force: true }));
    await writeFile(join(bin, "ffmpeg"), "#!/bin/sh\n", { mode: 0o755 });
    for (const workspace of [true, false]) {
      const srv = await startServer();
      srv.workspace = workspace;
      const seen: RunAgentOptions[] = [];
      let launcher: string | undefined;
      const { host } = makeHost(srv, async (opts) => {
        seen.push(opts);
        if (opts.workspace?.binDir) launcher = await readFile(join(opts.workspace.binDir, "ffmpeg"), "utf8");
        return { ok: true, summary: "" };
      }, undefined, { env: { PATH: bin, SCARLET_CHROME: "" } });
      await startHostAndWait(host, once(srv.events, "complete", { signal }));
      if (!workspace) { expect(seen[0]!.workspace).toBeUndefined(); continue; }
      const ws = seen[0]!.workspace!;
      expect(dirname(ws.binDir!)).toBe(dirname(seen[0]!.cwd));
      expect(ws.readDirs).toEqual(expect.arrayContaining([ws.binDir, bin]));
      expect(launcher).toBe(`#!/bin/sh\nexec '${join(bin, "ffmpeg")}' "$@"\n`);
      await expect(readdir(ws.binDir!)).rejects.toMatchObject({ code: "ENOENT" });
    }
  });

  it.skipIf(process.platform === "win32")("clears the notes of CLIs an earlier launch left as it starts", async ({ signal }) => {
    const srv = await startServer();
    srv.queue.length = 0;
    const root = await mkdtemp(join(tmpdir(), "scarlet-host-pids-"));
    onTestFinished(() => rm(root, { recursive: true, force: true }));
    await mkdir(join(root, "agent-pids"), { recursive: true });
    // A CLI the earlier launch noted, long gone.
    await writeFile(join(root, "agent-pids", "999999"), "/usr/local/bin/claude\nMon Jan  1 00:00:00 2001\n999998\nnode\nMon Jan  1 00:00:00 2001");
    await startHostAndWait(makeHost(srv, async () => ({ ok: true, summary: "" }), undefined, { workRoot: root }).host, once(srv.events, "claim", { signal }));
    expect(await readdir(join(root, "agent-pids"))).toEqual([]);
  });

  it("posts a run's events one at a time, in the order written, and completes only after the last has landed", async ({ signal }) => {
    const srv = await startServer();
    let inFlight = 0;
    let most = 0;
    // The first event is the slowest to land: requests sent side by side would overtake it.
    srv.eventGate = async (ev) => {
      most = Math.max(most, ++inFlight);
      await delay(ev.text === "one" ? 150 : 10);
      inFlight--;
    };
    const { host } = makeHost(srv, async (opts) => {
      for (const text of ["one", "two", "three"]) opts.onEvent({ type: "log", text });
      return { ok: true, summary: "Done." };
    });
    await startHostAndWait(host, once(srv.events, "complete", { signal }));
    expect(srv.taskEvents.map((e) => e.text)).toEqual(["one", "two", "three"]);
    expect(most).toBe(1);
  });

  it("finishes a run whose events the engine never acknowledges, and says so", async ({ signal }) => {
    const srv = await startServer();
    const release = new AbortController();
    srv.eventGate = async (ev) => {
      if (ev.text === "never lands") await delay(60_000, undefined, { signal: release.signal }).catch(() => undefined);
    };
    const lines: string[] = [];
    const { host } = makeHost(srv, async (opts) => {
      opts.onEvent({ type: "log", text: "never lands" });
      return { ok: false, summary: "", error: "claude exited with code 1" };
    }, undefined, { eventFlushMs: 100, log: (line) => lines.push(line) });
    try {
      await startHostAndWait(host, once(srv.events, "complete", { signal }));
      // The error that follows is not queued behind the request that hangs.
      expect(srv.taskEvents).toMatchObject([{ type: "error", text: "claude exited with code 1" }]);
      expect(srv.completes).toMatchObject([{ state: "failed", error: "claude exited with code 1" }]);
      expect(lines).toContain("task task_1: events still posting after 100ms; finishing without waiting for them");
    } finally {
      release.abort();
    }
  });

  it("completes failed on runner error", async ({ signal }) => {
    const srv = await startServer();
    const { host } = makeHost(srv, async () => ({ ok: false, summary: "", error: "claude exited with code 1" }));
    await startHostAndWait(host, once(srv.events, "complete", { signal }));
    expect(srv.completes).toMatchObject([{ state: "failed", error: "claude exited with code 1" }]);
    expect(srv.taskEvents.at(-1)).toMatchObject({ type: "error", text: "claude exited with code 1" });
  });
});

describe("AgentHost when a run or the engine misbehaves", { timeout: 30_000 }, () => {
  const logging = () => {
    const lines: string[] = [];
    return { lines, log: (line: string) => void lines.push(line) };
  };

  it("passes the configured limits to the runner: no time cap and the default stall window unless set", async ({ signal }) => {
    const seen: RunAgentOptions[] = [];
    const runner: RunAgentFn = async (opts) => {
      seen.push(opts);
      return { ok: true, summary: "" };
    };
    const plain = await startServer();
    await startHostAndWait(makeHost(plain, runner).host, once(plain.events, "complete", { signal }));
    const set = await startServer();
    const config = { server: set.server.url, token: "agent-token", name: "test-host", timeoutMinutes: 2, stallMinutes: 1, models: { claude: "sonnet" } };
    await startHostAndWait(makeHost(set, runner, undefined, { config }).host, once(set.events, "complete", { signal }));
    expect(seen.map((run) => [run.timeoutMs, run.stallMs])).toEqual([[undefined, DEFAULT_STALL_MS], [120_000, 60_000]]);
    // The engine is told the time cap, so the prompt says the run stops at it. With no cap the prompt names none.
    expect([plain, set].map((srv) => srv.prompts.map((p) => p.timeLimit))).toEqual([[undefined], ["2"]]);
    // The task names its model; the configured default is only for a task that doesn't.
    expect(seen[1]!.model).toBe("opus");
    // An empty summary still completes with something to show.
    expect(plain.completes).toMatchObject([{ state: "done", summary: "Done." }]);
  });

  it("falls back to the default limits when agent.json holds a value that isn't a positive number, and turns the stall limit off at 0", async ({ signal }) => {
    const seen: RunAgentOptions[] = [];
    const runner: RunAgentFn = async (opts) => {
      seen.push(opts);
      return { ok: true, summary: "" };
    };
    for (const bad of ["ten", -5, 0]) {
      const srv = await startServer();
      // A hand-edited file: none of these may be read as a limit.
      const config = { server: srv.server.url, token: "agent-token", name: "test-host", timeoutMinutes: bad, stallMinutes: bad, maxParallel: bad } as unknown as AgentConfig;
      await startHostAndWait(makeHost(srv, runner, undefined, { config }).host, once(srv.events, "complete", { signal }));
      expect(srv.claims[0]).toMatchObject({ body: { agents: ["claude"], checkAgents: ["claude"] } });
      expect(srv.prompts.map((p) => p.timeLimit)).toEqual([undefined]);
    }
    // 0 turns the stall limit off, as it does in desktop.json: it isn't a mistake to correct. A run has no time limit unless one is set, so 0 there changes nothing.
    expect(seen.map((run) => [run.timeoutMs, run.stallMs])).toEqual([[undefined, DEFAULT_STALL_MS], [undefined, DEFAULT_STALL_MS], [undefined, 0]]);
  });

  it("says why it stopped a silent run or one at its time cap, and marks both as interrupted so they can be resumed", async ({ signal }) => {
    const outcome = async (result: Awaited<ReturnType<RunAgentFn>>, options: Partial<HostOptions>) => {
      const srv = await startServer();
      await startHostAndWait(makeHost(srv, async () => result, undefined, options).host, once(srv.events, "complete", { signal }));
      return { complete: srv.completes[0], lastEvent: srv.taskEvents.at(-1) };
    };
    const stalled = await outcome({ ok: false, summary: "Read the transcript.", error: "stalled", timedOut: true, stalled: true }, { stallMs: 120_000 });
    expect(stalled.complete).toEqual({ state: "failed", summary: "Read the transcript.", error: "stalled: the agent wrote nothing for 2 minutes", interrupted: true });
    expect(stalled.lastEvent).toMatchObject({ type: "error", text: "stalled: the agent wrote nothing for 2 minutes" });

    const capped = await outcome({ ok: false, summary: "", error: "timed out", timedOut: true }, { timeoutMs: 90_000 });
    expect(capped.complete).toEqual({ state: "failed", error: "timed out after 2 minutes, the limit for one agent run", interrupted: true });

    // A failure the host didn't cause keeps the runner's words and is not resumable.
    const crashed = await outcome({ ok: false, summary: "" }, {});
    expect(crashed.complete).toEqual({ state: "failed", error: "agent failed" });
  });

  it("fails the task with the reason when the runner itself throws", async ({ signal }) => {
    const srv = await startServer();
    const { host } = makeHost(srv, async () => {
      throw new Error("claude CLI not found on PATH");
    });
    await startHostAndWait(host, once(srv.events, "complete", { signal }));
    expect(srv.completes).toMatchObject([{ state: "failed", error: "claude CLI not found on PATH" }]);
  });

  it("fails a task it could not prepare, with the engine's reason in the task log", async ({ signal }) => {
    const srv = await startServer();
    srv.failNext.prompt = 503;
    let ran = false;
    const { host } = makeHost(srv, async () => {
      ran = true;
      return { ok: true, summary: "" };
    });
    await startHostAndWait(host, once(srv.events, "complete", { signal }));
    expect(ran).toBe(false);
    expect(srv.taskEvents).toMatchObject([{ type: "error", text: "Could not prepare task: prompt refused" }]);
    expect(srv.completes).toMatchObject([{ state: "failed", error: "prompt refused" }]);
  });

  it("leaves alone a task the engine cancelled before the run began", async ({ signal }) => {
    const srv = await startServer();
    srv.taskState = "cancelled";
    let ran = false;
    const { host } = makeHost(srv, async () => {
      ran = true;
      return { ok: true, summary: "" };
    });
    await startHostAndWait(host, once(srv.events, "claim", { signal }));
    // The host asks for the task before it prepares the run, and drops it from its running set once done with it.
    await vi.waitFor(() => expect(srv.server.requests.some((r) => r.method === "GET" && r.path === "/tasks/task_1")).toBe(true));
    await vi.waitFor(() => expect(host.runningTaskIds).toEqual([]));
    expect(ran).toBe(false);
    expect(srv.completes).toEqual([]);
    expect(srv.taskEvents).toEqual([]);
  });

  it("lets a newer claim of the same task take over: the older run stops without completing it", async ({ signal }) => {
    const srv = await startServer();
    const reasons: unknown[] = [];
    let runs = 0;
    const { host } = makeHost(srv, async (opts) => {
      if (++runs === 1) {
        // The engine hands the same task out again while this run is still going.
        srv.queue.push({ ...task });
        await once(opts.signal!, "abort");
        reasons.push(opts.signal!.reason);
        return { ok: false, summary: "older", aborted: true, error: "cancelled" };
      }
      return { ok: true, summary: "newer" };
    });
    await startHostAndWait(host, once(srv.events, "complete", { signal }));
    await vi.waitFor(() => expect(host.runningTaskIds).toEqual([]));
    expect(reasons).toEqual(["superseded"]);
    expect(srv.completes).toMatchObject([{ state: "done", summary: "newer" }]);
  });

  it("leaves a run's folder to another attempt still at work in it, which cleans it when it ends", async ({ signal }) => {
    const srv = await startServer();
    const home = await claudeHome();
    const sessions = () => readdir(join(home, ".claude", "projects"));
    // The editor stopped a run and resumed it before its CLI had wound down: two attempts at work in one folder.
    srv.queue.push({ ...task, id: "resumed", resumeRootId: task.id });
    let cwd = "";
    const { host } = makeHost(srv, async (opts) => {
      const id = opts.mcp.env.SCARLET_TASK!;
      // The resumed attempt has written its control files, and carries on in the session the first one opened.
      if (id === "resumed") await claudeRunFiles((cwd = opts.cwd), home);
      const ended = once(srv.events, `end ${id}`, { signal: opts.signal });
      srv.events.emit(`started ${id}`);
      await ended;
      return id === "resumed" ? { ok: true, summary: "Cut two pauses." } : { ok: false, summary: "", aborted: true, error: "cancelled" };
    });
    await startHostAndWait(host, Promise.all([once(srv.events, "started task_1", { signal }), once(srv.events, "started resumed", { signal })]));

    // The stopped attempt ends, and reports it as ever. Cleaning up as if alone, it would take the files the
    // resumed one runs on: its CLI starts with no Scarlet tools, or its next resume finds no session.
    srv.events.emit("end task_1");
    await vi.waitFor(() => expect(host.runningTaskIds).toEqual(["resumed"]), { timeout: 5_000 });
    expect(srv.completes).toMatchObject([{ state: "cancelled" }]);
    expect((await readdir(cwd)).sort()).toEqual([".scarlet", "artifacts"]);
    expect(await sessions()).toHaveLength(1);

    // The folder is the resumed attempt's to clean when it ends.
    srv.events.emit("end resumed");
    await vi.waitFor(() => expect(host.runningTaskIds).toEqual([]), { timeout: 5_000 });
    expect(srv.completes).toMatchObject([{ state: "cancelled" }, { state: "done", summary: "Cut two pauses." }]);
    expect(await readdir(cwd)).toEqual(["artifacts"]);
    expect(await sessions()).toEqual([]);
  });

  it("registers again when the engine has forgotten the host, on a heartbeat or a claim", async ({ signal }) => {
    const registrations = (srv: Srv) => srv.server.requests.filter((r) => r.path === "/hosts/register").length;
    const beat = await startServer();
    beat.queue.length = 0;
    beat.failNext.heartbeat = 404;
    const beatLog = logging();
    await startHostAndWait(makeHost(beat, async () => ({ ok: true, summary: "" }), undefined, { heartbeatMs: 20, log: beatLog.log }).host, once(beat.events, "claim", { signal }));
    await vi.waitFor(() => expect(registrations(beat)).toBe(2));
    expect(beatLog.lines).toContain("heartbeat failed: heartbeat refused");

    const claim = await startServer();
    claim.failNext.claim = 404;
    const claimLog = logging();
    await startHostAndWait(makeHost(claim, async () => ({ ok: true, summary: "" }), undefined, { log: claimLog.log }).host, once(claim.events, "claim", { signal }));
    await vi.waitFor(() => expect(registrations(claim)).toBe(2));
    expect(claimLog.lines).toContain("claim failed: claim refused");
    // An engine that merely failed is not asked to register the host again.
    const down = await startServer();
    down.queue.length = 0;
    down.failNext.heartbeat = 503;
    const downLog = logging();
    await startHostAndWait(makeHost(down, async () => ({ ok: true, summary: "" }), undefined, { heartbeatMs: 20, log: downLog.log }).host, once(down.events, "claim", { signal }));
    await vi.waitFor(() => expect(downLog.lines).toContain("heartbeat failed: heartbeat refused"));
    // A registration sent by mistake would land before the heartbeats that follow.
    const beats = () => down.server.requests.filter((r) => r.path === "/hosts/host_1/heartbeat").length;
    const seen = beats();
    await vi.waitFor(() => expect(beats()).toBeGreaterThanOrEqual(seen + 2));
    expect(registrations(down)).toBe(1);
  });

  it("aborts an idle long-poll claim promptly when stopping", async ({ signal }) => {
    const srv = await startServer();
    srv.queue = [];
    const release = new AbortController();
    srv.claimGate = () => delay(60_000, undefined, { signal: release.signal }).catch(() => undefined);
    const { host } = makeHost(srv, async () => ({ ok: true, summary: "" }), undefined, { claimWaitSeconds: 25 });
    try {
      await startHostAndWait(host, once(srv.events, "claim", { signal }));
      const started = performance.now();
      await host.stop();
      expect(performance.now() - started).toBeLessThan(5_000);
    } finally {
      release.abort();
    }
  });

  it("hands back a task it claimed while shutting down, and logs it when the engine refuses", async ({ signal }) => {
    const stopDuringClaim = async (refuse: boolean) => {
      const srv = await startServer();
      srv.queue[0]!.startedAt = "2026-04-01T12:00:00.000Z";
      const release = new AbortController();
      if (refuse) srv.failNext.complete = 503;
      const { lines, log } = logging();
      let ran = false;
      const { host, client } = makeHost(srv, async () => {
        ran = true;
        return { ok: true, summary: "" };
      }, undefined, { log });
      // Simulate the server having already answered the claim right as host.stop() runs.
      const originalRequest = client.request.bind(client);
      let claimResolved!: () => void;
      const gotClaim = new Promise<void>((r) => { claimResolved = r; });
      client.request = (async (method, path, body, init, readBinary) => {
        const res = await originalRequest(method, path, body, init, readBinary);
        if (path.includes("/claim")) {
          claimResolved();
          await delay(60_000, undefined, { signal: release.signal }).catch(() => undefined);
        }
        return res;
      }) as typeof client.request;
      try {
        await startHostAndWait(host, gotClaim);
        const stopping = host.stop();
        release.abort();
        await stopping;
      } finally {
        release.abort();
      }
      expect(ran).toBe(false);
      return { srv, lines };
    };
    const handed = await stopDuringClaim(false);
    // Tied to the attempt it claimed, so a later claim of the task can't be ended by it.
    expect(handed.srv.completes).toEqual([{ state: "cancelled", interrupted: true, ifStartedAt: "2026-04-01T12:00:00.000Z" }]);
    expect(handed.lines.filter((line) => line.includes("hand back"))).toEqual([]);

    const refused = await stopDuringClaim(true);
    expect(refused.srv.completes).toEqual([]);
    expect(refused.lines).toContain("could not hand back task task_1, claimed while shutting down: complete refused");
  });

  it("posts a completion the engine missed again, and leaves a run it could not complete for the engine to resume", async ({ signal }) => {
    const home = await claudeHome();
    const sessions = () => readdir(join(home, ".claude", "projects"));
    const startedAt = "2026-04-01T12:00:00.000Z";
    // A Claude run that finishes its work, for an engine that times out on the first completion it is sent and
    // takes the next, or one that answers none (`lost`).
    const finish = async (lost: boolean) => {
      const srv = await startServer();
      srv.queue[0]!.startedAt = startedAt;
      const { lines, log } = logging();
      const made: { cwd?: string; session?: string } = {};
      const { host, client } = makeHost(srv, async (opts) => {
        made.cwd = opts.cwd;
        made.session = await claudeRunFiles(opts.cwd, home);
        srv.events.emit("ran");
        return { ok: true, summary: "Cut two pauses." };
      }, undefined, { log });
      const completeTask = vi.spyOn(client, "completeTask");
      if (lost) completeTask.mockRejectedValue(new Error("fetch failed"));
      else srv.failNext.complete = 408;
      await startHostAndWait(host, once(srv.events, "ran", { signal }));
      // The host has let the task go once it is out of its running set.
      await vi.waitFor(() => expect(host.runningTaskIds).toEqual([]), { timeout: 5_000 });
      // What reached the engine, whether or not it took it.
      const sent = srv.server.requests.filter((r) => r.path === "/tasks/task_1/complete").map((r) => r.body);
      return { srv, lines, sent, tries: completeTask.mock.calls.length, cwd: made.cwd!, session: made.session! };
    };
    const completion = { state: "done", ifStartedAt: startedAt, summary: "Cut two pauses." };

    const again = await finish(false);
    // Forgotten after the one post, the task stays running at the engine, which then calls it interrupted and
    // runs the finished request a second time. The second post is the same completion, tied to its attempt: the
    // engine ignores a copy of one it already has.
    expect(again.sent).toEqual([completion, completion]);
    expect(again.srv.completes).toEqual([completion]);
    expect(again.lines).toContain("complete failed for task task_1: complete refused");
    // It landed, so the run is over: the file with the token and the session both go.
    expect(await readdir(again.cwd)).toEqual(["artifacts"]);
    expect(await sessions()).toEqual([]);

    // Three tries, then the host lets the task go. The file with the token still goes. The session stays, as an
    // interrupted run's does: the engine takes the run for interrupted and resumes it there.
    const lost = await finish(true);
    expect(lost.tries).toBe(3);
    expect(lost.lines.filter((line) => line === "complete failed for task task_1: fetch failed")).toHaveLength(3);
    expect(await readdir(lost.cwd)).toEqual(["artifacts"]);
    expect(await sessions()).toEqual([basename(lost.session)]);

    // While the host stops, one try: stopping doesn't wait on an engine that may already be gone.
    const srv = await startServer();
    const { host, client } = makeHost(srv, async (opts) => {
      const aborted = once(opts.signal!, "abort");
      srv.events.emit("runnerStarted");
      await aborted;
      return { ok: false, summary: "", aborted: true, error: "cancelled" };
    });
    const completeTask = vi.spyOn(client, "completeTask").mockRejectedValue(new Error("fetch failed"));
    await startHostAndWait(host, once(srv.events, "runnerStarted", { signal }));
    await host.stop();
    expect(completeTask).toHaveBeenCalledTimes(1);
  });

  it("completes without reading the task again, and logs the changes the engine answers with", async ({ signal }) => {
    const srv = await startServer();
    const { lines, log } = logging();
    let ended = 0;
    const { host } = makeHost(srv, async (opts) => {
      opts.onEvent({ type: "change", text: "Proposed change chg_7", data: { changeId: "chg_7" } });
      await vi.waitFor(() => expect(srv.taskEvents).toHaveLength(1));
      ended = srv.server.requests.length;
      return { ok: true, summary: "Cut made." };
    }, undefined, { log });
    await startHostAndWait(host, once(srv.events, "complete", { signal }));
    // The engine already has the run's changes: nothing between the run's end and its completion reads the task.
    const after = srv.server.requests.slice(ended).map((r) => `${r.method} ${r.path}`);
    expect(after).toContain("POST /tasks/task_1/complete");
    expect(after).not.toContain("GET /tasks/task_1");
    expect(srv.completes).toEqual([{ state: "done", summary: "Cut made." }]);
    await vi.waitFor(() => expect(lines).toContainEqual(expect.stringMatching(/^\[host\] completion task=task_1 attempt=unknown requested=done state=done outcome=accepted elapsedMs=\d+ changes=1$/)));
  });

  it("takes a completion the engine answered with nothing as landed", async ({ signal }) => {
    const srv = await startServer();
    const { lines, log } = logging();
    const { host, client } = makeHost(srv, async () => ({ ok: true, summary: "Cut made." }), undefined, { log });
    // A reply with no body reaches the host as nothing.
    const completeTask = vi.spyOn(client, "completeTask").mockResolvedValue(undefined as never);
    await startHostAndWait(host, once(srv.events, "claim", { signal }));
    await vi.waitFor(() => expect(lines).toContainEqual(expect.stringMatching(/^\[host\] completion task=task_1 attempt=unknown requested=done state=unknown outcome=unconfirmed elapsedMs=\d+ changes=0$/)), { timeout: 5_000 });
    expect(completeTask).toHaveBeenCalledTimes(1);
  });

  it("logs an event the engine refused with its task, and keeps the run going", async ({ signal }) => {
    const srv = await startServer();
    const { lines, log } = logging();
    srv.eventGate = async (ev) => {
      if (ev.text === "refused") throw new Error("engine dropped the connection");
    };
    const { host } = makeHost(srv, async (opts) => {
      for (const text of ["refused", "kept"]) opts.onEvent({ type: "log", text });
      return { ok: true, summary: "" };
    }, undefined, { log });
    await startHostAndWait(host, once(srv.events, "complete", { signal }));
    expect(srv.taskEvents.map((e) => e.text)).toEqual(["kept"]);
    expect(lines.filter((line) => line.startsWith("task task_1: post event failed: "))).toHaveLength(1);
    expect(srv.completes).toMatchObject([{ state: "done" }]);
  });
});

describe("host log wording", () => {
  it("writes elapsed time the way the desktop host does", () => {
    expect([-5, 0, 850, 999, 1000, 12_400, 60_000, 2_702_000, 3_600_000, 3_780_000, 90_061_000].map(humanDuration))
      .toEqual(["0ms", "0ms", "850ms", "999ms", "1s", "12s", "1m", "45m 2s", "1h", "1h 3m", "25h 1m"]);
  });
  it("rounds a limit up to whole minutes in the reason the app reads", () => {
    expect(timedOutReason(30_000)).toBe("timed out after 1 minute, the limit for one agent run");
    expect(timedOutReason(90_000)).toBe("timed out after 2 minutes, the limit for one agent run");
    expect(stalledReason(0)).toBe("stalled: the agent wrote nothing for 1 minute");
    expect(stalledReason(DEFAULT_STALL_MS)).toBe("stalled: the agent wrote nothing for 10 minutes");
  });
  it("gives the prompt a run's time cap in the same whole minutes, and none where the engine would refuse it", () => {
    expect([undefined, 30_000, 60_000, 90_000, 45 * 60_000, 1440 * 60_000].map(promptTimeLimit)).toEqual([undefined, 1, 1, 2, 45, 1440]);
    // The engine takes a limit of up to a day and refuses the whole request over that. A longer one is left out:
    // the run is still stopped at it here, and the prompt names no limit.
    expect([1440 * 60_000 + 1, 1441 * 60_000, Number.MAX_VALUE, Infinity, NaN].map(promptTimeLimit)).toEqual([undefined, undefined, undefined, undefined, undefined]);
  });
});

describe("removeControlFiles", () => {
  it("keeps only the artifacts folder, and removes a task folder that has none", async () => {
    const root = await mkdtemp(join(tmpdir(), "scarlet-control-"));
    onTestFinished(() => rm(root, { recursive: true, force: true }));
    const [kept, empty] = [join(root, "kept"), join(root, "empty")];
    await mkdir(join(kept, "artifacts"), { recursive: true });
    await mkdir(join(kept, ".scarlet"), { recursive: true });
    await mkdir(empty);
    for (const file of [join(kept, "artifacts", "cut.otio"), join(kept, ".scarlet", "mcp.json"), join(kept, "AGENTS.md"), join(empty, "mcp.json")]) await writeFile(file, "x");
    await removeControlFiles(kept);
    await removeControlFiles(empty);
    await removeControlFiles(join(root, "never-made"));
    expect(await readdir(kept)).toEqual(["artifacts"]);
    expect(await readdir(join(kept, "artifacts"))).toEqual(["cut.otio"]);
    expect(await readdir(root)).toEqual(["kept"]);
  });
});

describe("pruneTaskDirs", () => {
  it("removes task folders unused for 14 days, judging use by the folder, its artifacts and their files", async () => {
    const root = await mkdtemp(join(tmpdir(), "scarlet-prune-"));
    onTestFinished(() => rm(root, { recursive: true, force: true }));
    const tasks = join(root, "tasks-v2");
    const [old, recent, inUse, oneshot] = [join(tasks, "old"), join(tasks, "recent"), join(tasks, "in-use"), join(root, "oneshot-x")];
    for (const dir of [old, recent, inUse, oneshot]) await mkdir(join(dir, "artifacts"), { recursive: true });
    await writeFile(join(inUse, "artifacts", "edit.otio"), "x");
    const now = Date.now();
    const daysAgo = (days: number) => new Date(now - days * 86_400_000);
    for (const p of [old, join(old, "artifacts"), oneshot, join(oneshot, "artifacts"), inUse, join(inUse, "artifacts")]) await utimes(p, daysAgo(20), daysAgo(20));
    for (const p of [recent, join(recent, "artifacts")]) await utimes(p, daysAgo(13), daysAgo(13));
    // A later retry rewrote this file; the folders themselves look old.
    await utimes(join(inUse, "artifacts", "edit.otio"), daysAgo(2), daysAgo(2));
    await pruneTaskDirs(root, now);
    expect((await readdir(tasks)).sort()).toEqual(["in-use", "recent"]);
    expect(await readdir(root)).toEqual(["tasks-v2"]);
  });

  it("removes a pruned task folder's Claude sessions with it, when told the home Claude Code keeps them in", async () => {
    // Claude Code names a project folder after the real path, and macOS's temp folder is a link.
    const root = await realpath(await mkdtemp(join(tmpdir(), "scarlet-prune-")));
    const home = await mkdtemp(join(tmpdir(), "scarlet-home-"));
    onTestFinished(async () => {
      for (const dir of [root, home]) await rm(dir, { recursive: true, force: true });
    });
    const tasks = join(root, "tasks-v2");
    // Each is a run that was cut short and never resumed: its session was kept for the attempt that would carry on in it.
    const [first, old, recent] = [join(tasks, "first"), join(tasks, "old"), join(tasks, "recent")];
    const now = Date.now();
    const daysAgo = (days: number) => new Date(now - days * 86_400_000);
    const claude = join(home, ".claude");
    for (const [dir, days] of [[first, 20], [old, 12], [recent, 2]] as const) {
      await mkdir(claudeProjectDir(dir, claude)!, { recursive: true });
      await mkdir(join(dir, "artifacts"), { recursive: true });
      for (const p of [dir, join(dir, "artifacts")]) await utimes(p, daysAgo(days), daysAgo(days));
    }
    const sessions = async () => (await readdir(join(home, ".claude", "projects"))).sort();
    const sessionsOf = (...dirs: string[]) => dirs.map((dir) => basename(claudeProjectDir(dir, claude)!)).sort();
    // Told no folder, it leaves every session where it is.
    await pruneTaskDirs(root, now);
    expect((await readdir(tasks)).sort()).toEqual(["old", "recent"]);
    expect(await sessions()).toEqual(sessionsOf(first, old, recent));
    // Five days on, the second folder is old too. Its sessions go with it, and the recent folder keeps its own.
    await pruneTaskDirs(root, now + 5 * 86_400_000, claude);
    expect(await readdir(tasks)).toEqual(["recent"]);
    expect(await sessions()).toEqual(sessionsOf(first, recent));
  });

  it("is told where Claude Code keeps its files when the host starts: the home, or CLAUDE_CONFIG_DIR", async ({ signal }) => {
    const home = await claudeHome();
    // A host started over one old task folder, whose run was cut short and left its session behind.
    const startOver = async (claude: string, env?: NodeJS.ProcessEnv) => {
      const root = await realpath(await mkdtemp(join(tmpdir(), "scarlet-prune-")));
      onTestFinished(() => rm(root, { recursive: true, force: true }));
      const old = join(root, "tasks-v2", "old");
      await mkdir(old, { recursive: true });
      await utimes(old, new Date(Date.now() - 20 * 86_400_000), new Date(Date.now() - 20 * 86_400_000));
      await mkdir(claudeProjectDir(old, claude)!, { recursive: true });
      const srv = await startServer();
      srv.queue.length = 0;
      // The host prunes before it registers, so by its first claim it is done.
      await startHostAndWait(makeHost(srv, async () => ({ ok: true, summary: "" }), undefined, { workRoot: root, env }).host, once(srv.events, "claim", { signal }));
      return { folders: await readdir(join(root, "tasks-v2")), sessions: await readdir(join(claude, "projects")) };
    };
    expect(await startOver(join(home, ".claude"))).toEqual({ folders: [], sessions: [] });
    // CLAUDE_CONFIG_DIR moves Claude Code's files out of the home: its sessions are there, and go from there.
    const config = join(home, "claude-config");
    expect(await startOver(config, { ...process.env, CLAUDE_CONFIG_DIR: config })).toEqual({ folders: [], sessions: [] });
    expect(claudeConfigDir({ CLAUDE_CONFIG_DIR: config }, home)).toBe(config);
    expect(claudeConfigDir({}, home)).toBe(join(home, ".claude"));
    // A relative one is read from each run's own folder: nothing the host can name.
    expect(claudeConfigDir({ CLAUDE_CONFIG_DIR: "claude" }, home)).toBeUndefined();
  });

  it("removes a finished run's session from CLAUDE_CONFIG_DIR", async ({ signal }) => {
    const home = await claudeHome();
    const config = join(home, "claude-config");
    const srv = await startServer();
    let cwd = "";
    const { host } = makeHost(srv, async (opts) => {
      cwd = opts.cwd;
      await mkdir(claudeProjectDir(await realpath(opts.cwd), config)!, { recursive: true });
      return { ok: true, summary: "Done." };
    }, undefined, { env: { ...process.env, CLAUDE_CONFIG_DIR: config } });
    await startHostAndWait(host, once(srv.events, "complete", { signal }));
    await vi.waitFor(() => expect(host.runningTaskIds).toEqual([]), { timeout: 5_000 });
    expect(await readdir(cwd)).toEqual(["artifacts"]);
    expect(await readdir(join(config, "projects"))).toEqual([]);
  });
});

describe("removeClaudeSessions", () => {
  it("deletes only the Claude project folder named after the task folder", async () => {
    const home = await mkdtemp(join(tmpdir(), "scarlet-home-"));
    onTestFinished(() => rm(home, { recursive: true, force: true }));
    // Escaping checked against Claude Code 2.1.316: real path, every non-alphanumeric character as "-".
    const cwd = "/Users/me/Library/Application Support/com.forwardfuture.scarlet/work/tasks-v2/ab12";
    const claude = join(home, ".claude");
    expect(claudeProjectDir(cwd, claude)).toBe(join(home, ".claude", "projects", "-Users-me-Library-Application-Support-com-forwardfuture-scarlet-work-tasks-v2-ab12"));
    expect(claudeProjectDir("/" + "x".repeat(250), claude)).toBeUndefined();
    const projects = join(home, ".claude", "projects");
    for (const name of ["-Users-me-Library-Application-Support-com-forwardfuture-scarlet-work-tasks-v2-ab12", "-Users-me-Library-Application-Support-com-forwardfuture-scarlet-work-tasks-v2-cd34", "-Users-me-project"]) {
      await mkdir(join(projects, name), { recursive: true });
    }
    // Claude Code 2.1.316 keeps a session's to-do list apart from its transcript, in ~/.claude/tasks/<session id>.
    const [run, other] = ["3f1c2b9e-0000-4000-8000-000000000000", "9a8b7c6d-1111-4000-8000-000000000000"];
    await writeFile(join(claudeProjectDir(cwd, claude)!, `${run}.jsonl`), "{}");
    await writeFile(join(projects, "-Users-me-project", `${other}.jsonl`), "{}");
    // Two files in the task's project folder that are no session. Read as an id, the second would name ~/.claude.
    for (const stray of ["notes.jsonl", "...jsonl"]) await writeFile(join(claudeProjectDir(cwd, claude)!, stray), "{}");
    const lists = join(home, ".claude", "tasks");
    for (const list of [run, other, "notes"]) {
      await mkdir(join(lists, list), { recursive: true });
      await writeFile(join(lists, list, "1.json"), "{}");
    }
    await removeClaudeSessions("/Users/me/project", claude); // not a task folder
    await removeClaudeSessions(cwd, claude);
    expect((await readdir(projects)).sort()).toEqual(["-Users-me-Library-Application-Support-com-forwardfuture-scarlet-work-tasks-v2-cd34", "-Users-me-project"]);
    // The run's list goes with its session. Another session's stays, and so does a folder that isn't named by a session id.
    expect((await readdir(lists)).sort()).toEqual([other, "notes"]);
  });

  it("finds a long path's session folder, which Claude Code names by its first 200 characters and a hash, by the cwd its sessions ran in", async () => {
    const home = await mkdtemp(join(tmpdir(), "scarlet-home-"));
    onTestFinished(() => rm(home, { recursive: true, force: true }));
    const claude = join(home, ".claude");
    // Two task folders under a long work root share their first 200 characters.
    const root = `/Users/me/${"deep/".repeat(40)}work/tasks-v2`;
    const [cwd, other] = [`${root}/ab12`, `${root}/cd34`];
    const prefix = cwd.replace(/[^a-zA-Z0-9]/g, "-").slice(0, 200);
    expect(other.replace(/[^a-zA-Z0-9]/g, "-").slice(0, 200)).toBe(prefix);
    const session = (dir: string, ranIn: string) => writeFile(join(dir, "3f1c2b9e-0000-4000-8000-000000000000.jsonl"),
      `${JSON.stringify({ type: "summary", summary: "x" })}\n${JSON.stringify({ type: "user", cwd: ranIn, message: {} })}\n`);
    const [mine, theirs] = [join(claude, "projects", `${prefix}-1k2j3h`), join(claude, "projects", `${prefix}-9z8y7x`)];
    for (const dir of [mine, theirs, join(claude, "projects", `${prefix}-notahash.md`)]) await mkdir(dir, { recursive: true });
    await session(mine, cwd);
    await session(theirs, other);
    expect(await claudeProjectDirs(cwd, claude)).toEqual([mine]);
    await removeClaudeSessions(cwd, claude);
    expect((await readdir(join(claude, "projects"))).sort()).toEqual([`${prefix}-9z8y7x`, `${prefix}-notahash.md`]);
  });

  it("removes the sessions of an older one-shot run's folder", async () => {
    const home = await mkdtemp(join(tmpdir(), "scarlet-home-"));
    onTestFinished(() => rm(home, { recursive: true, force: true }));
    const claude = join(home, ".claude");
    const oneshot = "/Users/me/.scarlet/work/oneshot-Ab3dE9";
    await mkdir(claudeProjectDir(oneshot, claude)!, { recursive: true });
    await removeClaudeSessions(oneshot, claude);
    expect(await readdir(join(claude, "projects"))).toEqual([]);
  });
});

it("keeps the engine hearing from a request it runs on its own, through a long tool call, and stops when it ends", async () => {
  const srv = await startServer();
  srv.taskState = "done";
  const beats = () => srv.server.requests.filter((r) => r.path === "/hosts/host_1/heartbeat").length;
  // The run holds as a long tool call would, until the engine has heard from the host a few times.
  const { host, client } = makeHost(srv, async () => {
    await vi.waitFor(() => expect(beats()).toBeGreaterThanOrEqual(3), { timeout: 2_000, interval: 10 });
    return { ok: true, summary: "Done" };
  }, undefined, { heartbeatMs: 20 });
  const heartbeat = vi.spyOn(client, "heartbeat");
  const ended = await host.runOne("prj_test", { kind: "edit", agent: "claude", instruction: task.instruction });
  expect(ended.state).toBe("done");
  expect(srv.completes).toEqual([expect.objectContaining({ state: "done" })]);
  // A heartbeat still on its way when the run ends may send the one tick it held back; nothing follows it.
  const after = heartbeat.mock.calls.length;
  await delay(100);
  expect(heartbeat.mock.calls.length).toBeLessThanOrEqual(after + 1);
});


it("gives up a heartbeat that hangs, so the next one still reaches the engine", async () => {
  let beats = 0;
  const client = new ScarletClient({
    baseUrl: "https://fixture.test",
    fetch: async (input, init) => {
      const { pathname } = new URL(String(input));
      if (pathname.endsWith("/hosts/register")) return Response.json({ host: { id: "host_1", userId: "u1", name: "one", platform: "test", agents: [], online: true } });
      if (pathname.endsWith("/heartbeat")) {
        beats++;
        // A half-open connection: no answer ever comes, until the request is given up.
        return new Promise<Response>((_, reject) => init?.signal?.addEventListener("abort", () => reject(init.signal!.reason), { once: true }));
      }
      if (pathname.endsWith("/claim")) return Response.json({ task: null });
      return Response.json({});
    },
  });
  const host = new AgentHost({
    client, config: { server: "https://fixture.test", token: "fixture" }, workRoot, mcpCliPath: "fixture-mcp",
    runner: async () => ({ ok: true, summary: "" }), ws: false, heartbeatMs: 20, heartbeatTimeoutMs: 40, idlePollMs: 10, log: () => undefined,
    detect: async () => [],
  });
  const started = host.start();
  try {
    await vi.waitFor(() => expect(beats).toBeGreaterThanOrEqual(3), { timeout: 2000 });
  } finally {
    await host.stop();
    await started;
  }
});

it("publishes each provider's quota as soon as its probe finishes and retries failed or reset-elapsed providers", async () => {
  const srv = await startServer();
  srv.queue.length = 0;
  let releaseClaude!: () => void;
  const claudeGate = new Promise<void>((resolve) => { releaseClaude = resolve; });
  const probed: string[] = [];
  let claudeCalls = 0;
  let geminiPct = 99;
  let geminiReset = new Date(Date.now() + 60_000).toISOString();
  const { host } = makeHost(srv, async () => ({ ok: true, summary: "" }), undefined, {
    heartbeatMs: 60_000,
    detect: async () => [
      { id: "claude", installed: true, loggedIn: true, auth: "subscription" },
      { id: "gemini", installed: true, loggedIn: true, auth: "subscription" },
    ],
    probeQuota: async (agent) => {
      probed.push(agent);
      if (agent === "claude") {
        claudeCalls++;
        if (claudeCalls === 1) {
          await claudeGate;
          throw new Error("timed out");
        }
        return { fetchedAt: new Date().toISOString(), buckets: [{ id: "five_hour", label: "5-hour", window: "5h", remainingPercent: 80 }] };
      }
      return {
        fetchedAt: new Date().toISOString(),
        buckets: [{ id: "gemini-5h", label: "Gemini · 5h", window: "5h", remainingPercent: geminiPct, resetsAt: geminiReset }],
      };
    },
  });
  const started = host.start();
  try {
    // Gemini publishes via heartbeat before Claude's slower probe even finishes.
    await vi.waitFor(() => {
      const last = [...srv.server.requests].reverse().find((r) => r.path === "/hosts/host_1/heartbeat");
      const agents = (last?.body as { agents?: Array<{ id: string; quota?: { buckets: Array<{ remainingPercent: number }> } }> })?.agents;
      expect(agents?.find((a) => a.id === "gemini")?.quota?.buckets[0]?.remainingPercent).toBe(99);
    }, { timeout: 2_000, interval: 10 });
    expect(probed).toEqual(["claude", "gemini"]);

    // Grab the in-flight launch refresh before releasing Claude so it doesn't start a second refresh early.
    const launchRefresh = host.refreshQuotas();
    releaseClaude();
    await launchRefresh;

    // Non-forced refresh retries failed Claude without re-probing fresh Gemini.
    probed.length = 0;
    await host.refreshQuotas({ force: false });
    expect(probed).toEqual(["claude"]);

    // Once Gemini's reset window passes, a non-forced refresh re-probes Gemini even within the 60 s TTL.
    geminiReset = new Date(Date.now() - 1_000).toISOString();
    geminiPct = 100;
    await host.refreshQuotas({ force: true, agents: ["gemini"] });
    probed.length = 0;
    geminiReset = new Date(Date.now() + 60_000).toISOString();
    await host.refreshQuotas({ force: false });
    expect(probed).toEqual(["gemini"]);
  } finally {
    releaseClaude();
    await host.stop();
    await started;
  }
});

it.each(["agent_unavailable", "not_queued"])("settles a one-shot task after a %s claim conflict", async code => {
  const stop = new AbortController();
  const cancellations: string[] = [];
  const client = new ScarletClient({
    baseUrl: "https://fixture.test",
    fetch: async input => {
      const url = new URL(String(input));
      if (url.pathname.endsWith("/register")) return Response.json({ host: { id: "host_1" } });
      if (url.pathname.endsWith("/claim")) return Response.json({ error: { code, message: code } }, { status: 409 });
      if (url.pathname.endsWith("/cancel")) {
        cancellations.push(url.search);
        return Response.json({ task: { ...task, state: "cancelled" } });
      }
      if (url.pathname.endsWith("/" + task.id)) stop.abort();
      return Response.json({ task: { ...task, state: code === "not_queued" ? "running" : "queued" } });
    },
  });
  const host = new AgentHost({ client, config: { server: "https://fixture.test", token: "fixture" }, workRoot,
    detect: async () => [], log: () => {} });
  const result = host.runOne(task.projectId, { kind: "edit", agent: "claude", instruction: task.instruction }, stop.signal, 1);
  if (code === "agent_unavailable") {
    await expect(result).rejects.toMatchObject({ code });
    expect(cancellations).toEqual(["?queuedOnly=1"]);
  } else {
    await expect(result).resolves.toMatchObject({ state: "cancelled" });
    expect(cancellations).toEqual([""]);
  }
});

it("logs and falls back to the task state if cancelling fails after an abort", async () => {
  const stop = new AbortController();
  const logs: string[] = [];
  const client = new ScarletClient({
    baseUrl: "https://fixture.test",
    fetch: async input => {
      const url = new URL(String(input));
      if (url.pathname.endsWith("/register")) return Response.json({ host: { id: "host_1" } });
      if (url.pathname.endsWith("/claim")) return Response.json({ error: { code: "not_queued", message: "not_queued" } }, { status: 409 });
      if (url.pathname.endsWith("/cancel")) return Response.json({ error: { code: "engine_down", message: "engine down" } }, { status: 503 });
      if (url.pathname.endsWith("/" + task.id)) {
        if (!stop.signal.aborted) stop.abort();
        return Response.json({ task: { ...task, state: "running" } });
      }
      return Response.json({ task: { ...task, state: "running" } });
    },
  });
  const host = new AgentHost({ client, config: { server: "https://fixture.test", token: "fixture" }, workRoot,
    detect: async () => [], log: line => logs.push(line) });
  await expect(host.runOne(task.projectId, { kind: "edit", agent: "claude", instruction: task.instruction }, stop.signal, 1))
    .resolves.toMatchObject({ id: task.id, state: "running" });
  expect(logs.some(line => line.includes("could not cancel task"))).toBe(true);
});

it.each(["confirmed", "empty", "unavailable", "failed", "api_key"] as const)(
  "checks Claude's subscription after a rejected request without replaying the edit (%s)", async outcome => {
    const srv = await startServer();
    srv.events.once("complete", () => { srv.taskState = "failed"; });
    const cached = { fetchedAt: "2026-12-01T00:00:00Z", buckets: [{ id: "five_hour", label: "5-hour", remainingPercent: 90 }] };
    const fresh = { fetchedAt: "2026-12-02T00:00:00Z", buckets: [{ ...cached.buckets[0]!, remainingPercent: 25 }] };
    const rejection = "API Error: 401 OAuth token has expired";
    const runner = vi.fn(async () => ({ ok: false, summary: rejection, error: rejection }));
    const probeQuota = vi.fn<NonNullable<HostOptions["probeQuota"]>>(async () => {
      if (outcome === "failed") throw new Error("timed out");
      if (outcome === "unavailable") return undefined;
      return outcome === "empty" ? { ...fresh, buckets: [] } : fresh;
    });
    const { host, client } = makeHost(srv, runner, undefined, {
      env: { HOME: workRoot, ANTHROPIC_API_KEY: "test-key" },
      detect: async () => [{ id: "claude", installed: true, loggedIn: true, auth: outcome === "api_key" ? "api_key" : "subscription", quota: cached }],
      probeQuota,
    });
    const heartbeat = vi.spyOn(client, "heartbeat");
    await host.runOne(task.projectId, { kind: "edit", agent: "claude", instruction: task.instruction });
    expect(runner).toHaveBeenCalledTimes(1);
    expect(probeQuota).toHaveBeenCalledTimes(outcome === "api_key" ? 0 : 1);
    if (outcome !== "api_key") {
      const [agent, file, env] = probeQuota.mock.calls[0]!;
      expect([agent, file]).toEqual(["claude", "claude"]);
      expect(env).not.toHaveProperty("ANTHROPIC_API_KEY");
    }
    const confirmed = outcome === "confirmed";
    const error = confirmed ? "Claude couldn’t finish this request. Try again." : "Not signed in to Claude Code. Sign in to Claude Code in Settings, then try again.";
    expect(srv.completes).toMatchObject([{ state: "failed", error }]);
    if (confirmed) expect(srv.completes[0]).not.toHaveProperty("summary");
    expect(srv.taskEvents).toContainEqual(expect.objectContaining({ type: "error", text: error }));
    const claude = heartbeat.mock.calls.at(-1)?.[1]?.[0];
    expect(claude?.loggedIn).toBe(confirmed);
    expect(claude?.quota).toEqual(confirmed ? fresh : undefined);
  },
);

it("shares only an in-flight Claude check and lets one request cancel without stopping the other", async () => {
  const srv = await startServer();
  srv.onComplete = (id, body) => ({ task: { ...task, id, state: body.state } });
  const checking = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const stop = new AbortController();
  const probeQuota = vi.fn(async () => {
    checking.resolve();
    await release.promise;
    return { fetchedAt: new Date().toISOString(), buckets: [{ id: "five_hour", label: "5-hour", remainingPercent: 65 }] };
  });
  const { host, client } = makeHost(srv, async opts => {
    if (opts.task === "resumed") stop.abort();
    return { ok: false, summary: "Saved one cut.", error: "401 Unauthorized" };
  }, undefined, {
    env: { HOME: workRoot },
    detect: async () => [{ id: "claude", installed: true, loggedIn: true, auth: "subscription" }],
    probeQuota,
  });
  const heartbeat = vi.spyOn(client, "heartbeat");
  const first = host.runOne(task.projectId, { kind: "edit", agent: "claude", instruction: task.instruction }, stop.signal);
  await checking.promise;
  const second = host.runTask({ ...task, id: "resumed" }, new AbortController().signal);
  await first;
  expect(srv.completes).toMatchObject([{ state: "cancelled" }]);
  expect(heartbeat).not.toHaveBeenCalled();
  release.resolve();
  await second;
  expect(probeQuota).toHaveBeenCalledTimes(1);
  expect(srv.completes[1]).toMatchObject({ state: "failed", summary: "Saved one cut.", error: "Claude couldn’t finish this request. Try again." });
  await host.runTask(task, new AbortController().signal);
  expect(probeQuota).toHaveBeenCalledTimes(2);
}, 30_000);

it("rewrites auth failures into a plain sign-in prompt and immediately marks the agent signed out", async ({ signal }) => {
  const srv = await startServer();
  srv.queue[0] = { ...task, agent: "codex" };
  const logs: string[] = [];
  const client = new ScarletClient({ baseUrl: srv.server.url, token: "t" });
  const host = new AgentHost({
    client,
    config: { server: srv.server.url, token: "t", hostId: "host_1" },
    workRoot,
    runner: async () => ({
      ok: false,
      summary: "",
      error: "Reconnecting... 1/5 (unexpected status 401 Unauthorized: Missing bearer or basic authentication in header)",
    }),
    detect: async () => [{
      id: "codex",
      installed: true,
      loggedIn: true,
      auth: "subscription",
      quota: { provider: "codex", windows: [], fetchedAt: "2026-12-01T00:00:00.000Z" },
    }],
    ws: false,
    heartbeatMs: 60_000,
    claimWaitSeconds: 1,
    idlePollMs: 5,
    log: line => logs.push(line),
  });
  await startHostAndWait(host, once(srv.events, "complete", { signal }));
  expect(srv.completes).toMatchObject([{
    state: "failed",
    error: "Not signed in to Codex. Sign in to Codex in Settings, then try again.",
  }]);
  expect(srv.taskEvents).toContainEqual(expect.objectContaining({
    type: "error",
    text: "Not signed in to Codex. Sign in to Codex in Settings, then try again.",
  }));
  const heartbeats = srv.server.requests.filter(r => r.path === "/hosts/host_1/heartbeat");
  expect(heartbeats.length).toBeGreaterThanOrEqual(1);
  const lastAgents = (heartbeats.at(-1)?.body as { agents?: Array<{ id: string; loggedIn?: boolean; quota?: unknown }> }).agents;
  expect(lastAgents).toEqual([expect.objectContaining({ id: "codex", loggedIn: false })]);
  expect(lastAgents?.[0]?.quota).toBeUndefined();
  expect(logs).toContain("[host] auth-invalidated provider=codex");
});

it("keeps a warm completed task workspace alive for a follow-up sessionWorkspaceId and removes .scarlet control files immediately", async ({ signal }) => {
  const srv = await startServer();
  const warmUntil = new Date(Date.now() + 5 * 60_000).toISOString();
  const t1 = { ...task, id: "tsk_warm_1" };
  const t2 = { ...task, id: "tsk_warm_2", instruction: "Tighten the outro too" };
  srv.queue.splice(0, srv.queue.length, t1);
  let promptCalls = 0;
  srv.onPrompt = (id) => {
    promptCalls++;
    if (id === t1.id) return { systemPrompt: "SYS", instruction: "First cut", extendedCacheTtl: true };
    return { systemPrompt: "SYS", instruction: "Follow-up delta", resumeSession: "sess_warm_1", sessionWorkspaceId: t1.id, extendedCacheTtl: true };
  };
  srv.onComplete = (id, body) => ({
    task: {
      ...(id === t1.id ? t1 : t2),
      state: body.state ?? "done",
      ...(id === t1.id && { sessionWarmUntil: warmUntil, sessionWorkspaceId: t1.id }),
    },
  });
  const cwds: string[] = [];
  const ttls: Array<boolean | undefined> = [];
  const resumes: Array<string | undefined> = [];
  const client = new ScarletClient({ baseUrl: srv.server.url, token: "t" });
  const host = new AgentHost({
    client,
    config: { server: srv.server.url, token: "t", hostId: "host_1" },
    workRoot,
    runner: async (opts) => {
      cwds.push(opts.cwd);
      ttls.push(opts.extendedCacheTtl);
      resumes.push(opts.resumeSession);
      if (cwds.length === 1) {
        await mkdir(join(opts.cwd, ".scarlet"), { recursive: true });
        await writeFile(join(opts.cwd, ".scarlet", "mcp.json"), "{}");
        await writeFile(join(opts.cwd, "artifacts", "session-marker.txt"), "kept");
      }
      return { ok: true, summary: "Done", sessionId: "sess_warm_1" };
    },
    detect: async () => [{ id: "claude", installed: true, loggedIn: true }],
    ws: false,
    heartbeatMs: 60_000,
    claimWaitSeconds: 1,
    idlePollMs: 5,
    log: () => undefined,
  });
  // The mock offers everything in its queue immediately. A follow-up only exists once the first run is done.
  await startHostAndWait(host, once(srv.events, "complete", { signal }));
  await vi.waitFor(() => expect(host.runningTaskIds).toEqual([]));
  expect(srv.completes).toMatchObject([{ state: "done" }]);
  expect(await readdir(cwds[0]!)).toEqual(["artifacts"]);
  expect(await readFile(join(cwds[0]!, "artifacts", "session-marker.txt"), "utf8")).toBe("kept");

  const followUp = once(srv.events, "complete", { signal });
  srv.queue.push(t2);
  await followUp;
  expect(srv.completes).toMatchObject([{ state: "done" }, { state: "done" }]);
  expect(promptCalls).toBe(2);
  expect(cwds).toHaveLength(2);
  expect(cwds[1]).toBe(cwds[0]);
  expect(resumes).toEqual([undefined, "sess_warm_1"]);
  expect(ttls).toEqual([true, true]);
});

it("retries undelivered completions with backoff after transient outages and includes sessionId", async () => {
  const srv = await startServer();
  let completeAttempts = 0;
  let receivedBody: Record<string, unknown> | undefined;
  let delivered!: () => void;
  const donePromise = new Promise<void>(resolve => { delivered = resolve; });
  const t = { ...task };
  srv.queue.splice(0, srv.queue.length, t);
  // Fail the first 3 immediate completion attempts with 503, then accept on the background retry!
  const client = new ScarletClient({ baseUrl: srv.server.url, token: "t" });
  const realComplete = client.completeTask.bind(client);
  vi.spyOn(client, "completeTask").mockImplementation(async (id, body) => {
    completeAttempts++;
    if (completeAttempts <= 3) throw new ScarletApiError(503, "unavailable", "Engine restarting");
    receivedBody = body as unknown as Record<string, unknown>;
    const res = await realComplete(id, body);
    delivered();
    return res;
  });
  const host = new AgentHost({
    client,
    config: { server: srv.server.url, token: "t", hostId: "host_1" },
    workRoot,
    runner: async () => ({ ok: true, summary: "Finished cut.", sessionId: "sess_retry_1" }),
    detect: async () => [{ id: "claude", installed: true, loggedIn: true }],
    ws: false,
    heartbeatMs: 60_000,
    claimWaitSeconds: 1,
    idlePollMs: 5,
    log: () => undefined,
  });
  await startHostAndWait(host, donePromise);
  expect(completeAttempts).toBe(4);
  expect(receivedBody).toMatchObject({ state: "done", summary: "Finished cut.", sessionId: "sess_retry_1" });
}, 15_000);
