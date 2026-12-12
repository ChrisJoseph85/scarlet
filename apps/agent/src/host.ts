/**
 * The local agent host daemon: registers with the Scarlet server, heartbeats,
 * claims tasks (long-poll + WebSocket wake-ups), runs them through the chosen
 * CLI runner, streams events back and completes them.
 */
import { createHash } from "node:crypto";
import { realpath, rm } from "node:fs/promises";
import { platform, release } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { aborted } from "node:util";
import WebSocket from "ws";
import type { AgentAvailability, AgentId, AgentUsage, CreateTaskRequest, SubscriptionQuota, Task } from "@scarlet/shared";
import { harnessOf, isExtraProvider, isSideCheck, ScarletApiError, ScarletClient } from "@scarlet/shared";
import { privateDirectory } from "./private-files.js";
import type { AgentConfig } from "./config.js";
import { CLI_AGENTS, cliBinary, detect as detectAgents, findOnPath, runnerEnv } from "./detect.js";
import type { CliAgent } from "./modelCatalog.js";
import { parallelLimits } from "./providers.js";
import { isQuotaEligible, probeSubscriptionQuota } from "./quota.js";
import { killStoppedNow, stopOrphans } from "./processTree.js";
import { runAgent as defaultRunAgent } from "./runners/index.js";
import { codexHomeDir } from "./runners/codex.js";
import { geminiDir } from "./runners/geminiAcp.js";
import { addUsage } from "./runners/usage.js";
import { errMsg, mcpEnv, nodeExecutable, resolveMcpCliPath } from "./runners/spawn.js";
import { DEFAULT_STALL_MS, isAuthError, plainAuthError, type McpSpec, type RunAgentFn, type RunAgentResult, type RunnerEvent, type Workspace } from "./runners/types.js";
import { promptTimeLimit, stalledReason, timedOutReason } from "./runLimits.js";
import { claudeConfigDir, pruneTaskDirs, removeClaudeSessions, removeControlFiles, removeTokenFiles } from "./taskDirs.js";
import { TaskCompletions, type Completion } from "./taskCompletions.js";
import { createEventForwarder, createLiveUsageReporter, retryReport } from "./taskReports.js";
import { clip, humanDuration, throttledLog } from "./logText.js";
import { withWorkspaceTools } from "./workspaceTools.js";

/** The most requests a runtime may run at once (`MAX_PARALLEL_LIMIT` in the desktop host, apps/desktop/src-tauri/src/host/mod.rs). */
export const MAX_PARALLEL_LIMIT = 12;

const QUOTA_TTL_MS = 60_000;

/** A positive number from agent.json, else undefined for its default: the file is edited by hand and may hold anything. */
function positive(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;
}

export interface HostOptions {
  client: ScarletClient;
  config: AgentConfig;
  /** Persist config changes (hostId). */
  saveConfig?: (cfg: AgentConfig) => Promise<void>;
  runner?: RunAgentFn;
  detect?: () => Promise<AgentAvailability[]>;
  probeQuota?: (agent: CliAgent, file: string, env: NodeJS.ProcessEnv, log?: (msg: string) => void) => Promise<SubscriptionQuota | undefined>;
  /** Where per-task workspaces live. */
  workRoot: string;
  /** Path to packages/mcp/dist/cli.js (resolved automatically when omitted). */
  mcpCliPath?: string;
  heartbeatMs?: number;
  /** How long one heartbeat may take before the next goes instead. Under the engine's 90 s window. */
  heartbeatTimeoutMs?: number;
  /** Seconds the server should hold an empty claim (long-poll). */
  claimWaitSeconds?: number;
  /** Delay between empty claims when the server answers immediately. */
  idlePollMs?: number;
  /** Connect the WebSocket for wake-ups (default true). */
  ws?: boolean;
  log?: (msg: string) => void;
  /** Optional cap on one run (overrides config). */
  timeoutMs?: number;
  /** Stop a run whose CLI has written nothing for this long (overrides config). */
  stallMs?: number;
  /** How long a finished run waits for its events to reach the engine (default 30 s). */
  eventFlushMs?: number;
  env?: NodeJS.ProcessEnv;
  /** Each event a run's CLI reports, as it is passed on to the engine (`scarlet-agent run` prints them). */
  onRunnerEvent?: (task: Task, ev: RunnerEvent) => void;
}

interface RunningTask {
  task: Task;
  controller: AbortController;
  promise: Promise<void>;
  /** Actual workspace directory currently in use (may be a warm session's workspace). */
  cwd?: string;
}

interface Prepared {
  systemPrompt: string;
  instruction: string;
  /** CLI session to continue with the instruction (the editor's answer or warm follow-up). */
  resumeSession?: string;
  /** Request extended (1-hour) prompt-cache TTL on harnesses that support it. */
  extendedCacheTtl?: boolean;
  /** Launch the CLI with its own to-do tool on. */
  plan?: boolean;
  /** The engine's words for the turn after a refused tool (`refusedTool`). */
  refusedTool?: string;
  /** The harness's own shell, file and web tools, for a request (`workspace` on the engine's prompt). */
  workspace: boolean;
  /** The same prompt for the run relaunched without its harness's shell. */
  promptWithoutShell: () => Promise<{ systemPrompt: string; instruction: string }>;
  cwd: string;
  mcp: McpSpec;
}

export class AgentHost {
  private readonly client: ScarletClient;
  private config: AgentConfig;
  private readonly opts: HostOptions;
  private readonly log: (msg: string) => void;
  private agents: AgentAvailability[] = [];
  private running = new Map<string, RunningTask>(); // taskId -> run
  /** Delayed CLI session cleanup timers for warm follow-up workspaces, keyed by cwd. */
  private warmCleanups = new Map<string, NodeJS.Timeout>();
  private readonly completions: TaskCompletions;
  private beating = false;
  private beatAgain = false;
  /** Running task count per runtime; each may run up to maxParallel at once. */
  private busy = new Map<AgentId, number>();
  /** Running side checks per runtime, in slots of their own (`sideCheckSlots`), so a request never waits for its own checks behind itself. */
  private checking = new Map<AgentId, number>();
  private stopped = false;
  private stopController = new AbortController();
  private wakeResolve: (() => void) | null = null;
  private heartbeatTimer: NodeJS.Timeout | null = null;
  private ws: WebSocket | null = null;
  private readonly subscriptions = new Set<string>();
  private wsTimer: NodeJS.Timeout | null = null;
  private loopPromise: Promise<void> | null = null;
  private quotaRefreshPromise: Promise<void> | null = null;
  private claudeConfirmation?: Promise<SubscriptionQuota | undefined>;
  private quotaQueued: { agents: Set<AgentId> | null; promise: Promise<void> } | null = null;
  private lastQuotaAt = new Map<AgentId, number>();
  /** The last quota refresh's outcome per runtime, so a refresh that changed nothing isn't logged again. */
  private lastQuotaOutcome = "";
  /** For a failure that can repeat each refresh or reconnect: one line a minute for each key. */
  private readonly throttled: (key: string, line: string) => void;

  constructor(opts: HostOptions) {
    this.opts = opts;
    this.client = opts.client;
    this.config = opts.config;
    this.log = opts.log ?? ((m) => console.error(`[scarlet-agent] ${m}`));
    this.completions = new TaskCompletions(this.client, this.log, () => this.stopped);
    this.throttled = throttledLog((line) => this.log(line));
  }

  get hostId(): string | undefined {
    return this.config.hostId;
  }

  get runningTaskIds(): string[] {
    return [...this.running.keys()];
  }

  private get env(): NodeJS.ProcessEnv {
    return this.opts.env ?? process.env;
  }

  private get heartbeatMs(): number {
    return this.opts.heartbeatMs ?? 30_000;
  }

  /** Register, start heartbeats, WS and the claim loop. Resolves when the loop ends (after stop()). */
  async start(): Promise<void> {
    this.stopped = false;
    this.stopController = new AbortController();
    const [agents] = await Promise.all([
      this.detectAgents(),
      // An old folder's Claude sessions go with it, wherever Claude Code keeps its files.
      pruneTaskDirs(this.opts.workRoot, undefined, claudeConfigDir(this.env)).catch((err) => this.log(`could not prune old task folders: ${errMsg(err)}`)),
      this.stopOrphans(),
    ]);
    this.agents = agents;
    // Stopped while it was detecting or registering: nothing is started behind the stop.
    if (this.stopped) return;
    await this.register();
    if (this.stopped) return;
    void this.refreshQuotas();
    this.heartbeatTimer = setInterval(() => void this.heartbeat(), this.heartbeatMs);
    if (this.opts.ws !== false) this.connectWs();
    this.loopPromise = this.claimLoop();
    return this.loopPromise;
  }

  /** Cancel running tasks (complete as cancelled) and stop the loop. */
  async stop(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    this.stopController.abort();
    this.wake();
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    if (this.wsTimer) clearTimeout(this.wsTimer);
    this.completions.cancelRetry();
    for (const timer of this.warmCleanups.values()) clearTimeout(timer);
    this.warmCleanups.clear();
    this.ws?.close();
    for (const r of this.running.values()) r.controller.abort();
    await Promise.allSettled([...this.running.values()].map((r) => r.promise));
    if (this.loopPromise) await this.loopPromise.catch(() => undefined);
    // The kill that follows each CLI's polite stop doesn't go out once the host has exited: finish them now.
    killStoppedNow();
  }

  /** Stop agent CLIs an earlier launch of a host on this folder left running when it crashed. */
  async stopOrphans(): Promise<void> {
    await stopOrphans(join(this.opts.workRoot, "agent-pids"), this.log).catch((err) => this.log(`could not stop agent CLIs an earlier launch left: ${errMsg(err)}`));
  }

  /**
   * Ask the engine for one request and run it here, as `start` runs each it claims: with the engine's prompt, in a
   * task folder, cleaned up and completed the same way (`scarlet-agent run`). The request waits its turn in the
   * project's queue, and another host may take it first: then this one follows it to its end. Resolves with the
   * task as it ended, or as it waits for the editor's answer.
   */
  async runOne(projectId: string, request: CreateTaskRequest, signal: AbortSignal = new AbortController().signal, pollMs = 2000): Promise<Task> {
    this.agents = await this.detectAgents();
    await this.register();
    // The engine counts a host without heartbeats as gone, and hands its run on: a tool call longer than that
    // would leave this run's saves refused. `start` beats for its own runs; this one beats until it returns.
    const beating = setInterval(() => void this.heartbeat(), this.heartbeatMs);
    try {
      return await this.followOne(projectId, request, signal, pollMs);
    } finally {
      clearInterval(beating);
    }
  }

  private async followOne(projectId: string, request: CreateTaskRequest, signal: AbortSignal, pollMs: number): Promise<Task> {
    const { task } = await this.client.createTask(projectId, request);
    this.log(`asked the engine for task ${task.id}`);
    for (;;) {
      if (signal.aborted) break;
      let claimed: Task | null = null;
      try {
        claimed = (await this.client.request<{ task: Task | null }>("POST", `/hosts/${this.config.hostId}/claim?wait=0`, { taskId: task.id, agents: [task.agent] }))?.task ?? null;
      } catch (err) {
        if (!(err instanceof ScarletApiError) || err.status !== 409) throw err;
        if (err.code === "agent_unavailable") {
          // A one-shot request this host cannot run should not start unexpectedly after the command has exited.
          try {
            await this.client.cancelTask(task.id, true);
          } catch (cancelError) {
            if (!(cancelError instanceof ScarletApiError) || cancelError.code !== "already_started") throw cancelError;
            break; // A different host claimed the task in the meantime. Follow it below.
          }
          throw err;
        }
        if (err.code !== "not_queued") throw err;
        break;
      }
      if (claimed) {
        // Listed as running and named in a heartbeat, as `launch` does: the engine takes a claimed run that no
        // heartbeat names for 90 s as lost, fails it and queues a resume, while this CLI works on.
        const controller = new AbortController();
        const follow = () => controller.abort(signal.reason);
        if (signal.aborted) follow();
        else signal.addEventListener("abort", follow, { once: true });
        const promise = this.runTask(claimed, controller.signal);
        // `runOne`'s own heartbeat names it from here on.
        this.running.set(claimed.id, { task: claimed, controller, promise });
        try {
          await promise;
        } finally {
          signal.removeEventListener("abort", follow);
          if (this.running.get(claimed.id)?.controller === controller) this.running.delete(claimed.id);
        }
        break;
      }
      // Held behind the project's other requests.
      await delay(pollMs, undefined, { signal }).catch(() => undefined);
    }
    for (;;) {
      if (signal.aborted) {
        try {
          return (await this.client.cancelTask(task.id)).task;
        } catch (err) {
          this.log(`could not cancel task ${task.id}: ${errMsg(err)}`);
          return (await this.client.task(task.id, "none").catch(() => ({ task }))).task;
        }
      }
      const { task: now } = await this.client.task(task.id, "none");
      if (!["queued", "claimed", "running"].includes(now.state)) return now;
      await delay(pollMs, undefined, { signal }).catch(() => undefined);
    }
  }

  // -- registration & heartbeat ---------------------------------------------

  private async detectAgents(): Promise<AgentAvailability[]> {
    const started = performance.now();
    const agents = await (this.opts.detect ? this.opts.detect() : detectAgents({ models: this.config.models, providers: this.config.providers, log: this.log }));
    this.log(`assistants: ${describeAgents(agents)} (checked in ${humanDuration(performance.now() - started)})`);
    return agents;
  }

  private async register(): Promise<void> {
    const name = this.config.name ?? "scarlet-agent";
    const { host } = await this.client.registerHost({ name, platform: `${platform()} ${release()}`, agents: this.agents });
    if (host.id !== this.config.hostId) {
      this.config = { ...this.config, hostId: host.id };
      await this.opts.saveConfig?.(this.config);
    }
    this.log(`registered as host ${host.id} (${name}); agents: ${this.agents.filter((a) => a.installed).map((a) => a.id).join(", ") || "none"}`);
  }

  private async heartbeat(): Promise<void> {
    if (!this.config.hostId) return;
    // One at a time: an engine that is slow to answer isn't sent a burst when it comes back. What was asked for
    // meanwhile (a new quota to report, the next tick) goes in one heartbeat after it.
    if (this.beating) {
      this.beatAgain = true;
      return;
    }
    this.beating = true;
    try {
      // One that hangs (a half-open connection after a network change) is given up, so the next one goes: else no
      // heartbeat would reach the engine until it timed out, and the engine would take this host's runs as lost.
      const signal = AbortSignal.any([this.stopController.signal, AbortSignal.timeout(this.opts.heartbeatTimeoutMs ?? 20_000)]);
      const reply = await this.client.heartbeat(this.config.hostId, this.agents, [...this.running.keys()], signal);
      // The reply names the runs cancelled before this host subscribed, or while it was disconnected. An engine
      // from before that reply is asked about each run.
      if (reply?.cancelled) for (const id of reply.cancelled) this.running.get(id)?.controller.abort("server-cancelled");
      else await this.checkCancellations();
    } catch (err) {
      this.log(`heartbeat failed: ${errMsg(err)}`);
      // Host may have been forgotten by a restarted server: re-register.
      if (isStatus(err, 404)) await this.register().catch((e) => this.log(`re-register failed: ${errMsg(e)}`));
    } finally {
      void this.flushUndelivered();
      this.beating = false;
      if (this.beatAgain && !this.stopped) {
        this.beatAgain = false;
        void this.heartbeat();
      }
    }
  }

  private isAgentQuotaFresh(agent: AgentAvailability, nowMs: number): boolean {
    const lastAt = this.lastQuotaAt.get(agent.id);
    if (lastAt === undefined || nowMs - lastAt >= QUOTA_TTL_MS) return false;
    if (!agent.quota) return true;
    // A bucket whose reset window already elapsed needs a fresh read immediately.
    return !agent.quota.buckets.some((b) => {
      if (!b.resetsAt) return false;
      const ms = Date.parse(b.resetsAt);
      return Number.isFinite(ms) && ms > 0 && ms <= nowMs;
    });
  }

  /** Refresh subscription quota in the background without blocking task claims or picker opens. */
  async refreshQuotas(opts: { force?: boolean; agents?: readonly AgentId[] } = {}): Promise<void> {
    if (this.stopped) return;
    // Skip real CLI probing when tests supply a mocked `detect` without an explicit `probeQuota`.
    if (this.opts.detect && !this.opts.probeQuota) return;
    const force = Boolean(opts.force);
    const only = opts.agents ? new Set(opts.agents) : null;
    if (this.quotaRefreshPromise) {
      if (!force) return this.quotaRefreshPromise;
      // Runs that finish together share the one refresh that follows the probe in flight, rather than a CLI each.
      const queued = this.quotaQueued;
      if (queued) {
        if (!opts.agents) queued.agents = null;
        else for (const id of opts.agents) queued.agents?.add(id);
        return queued.promise;
      }
      const next: { agents: Set<AgentId> | null; promise: Promise<void> } = { agents: opts.agents ? new Set(opts.agents) : null, promise: Promise.resolve() };
      next.promise = this.quotaRefreshPromise.catch(() => undefined).then(() => {
        this.quotaQueued = null;
        return this.refreshQuotas({ force: true, ...(next.agents && { agents: [...next.agents] }) });
      });
      this.quotaQueued = next;
      return next.promise;
    }
    const probe = this.opts.probeQuota ?? probeSubscriptionQuota;
    const env = this.env;
    const run = (async () => {
      let stripped = false;
      this.agents = this.agents.map((agent) => {
        if (agent.auth === "api_key" && agent.quota) {
          stripped = true;
          this.lastQuotaAt.delete(agent.id);
          const { quota: _drop, ...rest } = agent;
          return rest;
        }
        return agent;
      });
      if (stripped && !this.stopped) await this.heartbeat();

      const nowMs = Date.now();
      const targets = this.agents.filter((a) =>
        isQuotaEligible(a)
        && (!only || only.has(a.id))
        && (force || !this.isAgentQuotaFresh(a, nowMs)),
      );
      if (!targets.length) return;
      const started = performance.now();
      const outcomes: string[] = [];
      // Publish each provider's quota as soon as its own probe resolves instead of blocking on slower CLIs.
      await Promise.all(targets.map(async (agent) => {
        const file = this.opts.probeQuota ? cliBinary(agent.id) : await findOnPath(cliBinary(agent.id), env);
        if (!file) {
          outcomes.push(`${agent.id}=not_found`);
          return;
        }
        // A probe that fails says why, at most once a minute for each runtime.
        const probeLog = (msg: string) => this.throttled(`quota:${agent.id}`, `quota: ${agent.id} ${msg}`);
        try {
          const quota = await probe(agent.id as CliAgent, file, runnerEnv(agent.id, this.agents, env), probeLog);
          outcomes.push(`${agent.id}=${quota ? "ok" : "none"}`);
          if (this.stopped) return;
          if (quota) {
            this.lastQuotaAt.set(agent.id, Date.now());
            const idx = this.agents.findIndex((a) => a.id === agent.id && isQuotaEligible(a));
            if (idx >= 0) {
              this.agents = this.agents.map((a, i) => (i === idx ? withQuota(a, quota) : a));
              await this.heartbeat();
            }
          } else if (!agent.quota) {
            // Only cache a clean empty reply when the provider has never reported quota; keep retrying after failures.
            this.lastQuotaAt.set(agent.id, Date.now());
          }
        } catch (err) {
          outcomes.push(`${agent.id}=error`);
          this.throttled(`quota:${agent.id}:threw`, `quota: ${agent.id} probe failed: ${clip(errMsg(err))}`);
        }
      }));
      // Logged when the outcome changes: a refresh follows every run, and one that found the same says nothing new.
      const outcome = outcomes.sort().join(" ");
      if (outcome !== this.lastQuotaOutcome) {
        this.lastQuotaOutcome = outcome;
        this.log(`[host] quota-refresh ${outcome} elapsedMs=${Math.round(performance.now() - started)}`);
      }
    })().finally(() => {
      if (this.quotaRefreshPromise === run) this.quotaRefreshPromise = null;
    });
    this.quotaRefreshPromise = run;
    return run;
  }

  private applyLiveQuota(agentId: AgentId, quota: SubscriptionQuota): void {
    if (this.stopped) return;
    const idx = this.agents.findIndex((a) => a.id === agentId);
    if (idx < 0 || !isQuotaEligible(this.agents[idx]!)) return;
    this.lastQuotaAt.set(agentId, Date.now());
    const updated = withQuota(this.agents[idx]!, quota);
    this.agents = this.agents.map((a, i) => (i === idx ? updated : a));
    void this.heartbeat();
  }

  /** A failed request can have used an expired token. Only a new usage reply can confirm the subscription here.
   * A normal refresh may keep cached limits when the CLI fails, and a local login record can outlive the session. */
  private async confirmClaudeSubscription(signal: AbortSignal): Promise<SubscriptionQuota | undefined> {
    const agent = this.agents.find(a => a.id === "claude");
    if (signal.aborted || !agent?.installed || agent.loggedIn !== true || agent.auth !== "subscription") return;
    if (this.opts.detect && !this.opts.probeQuota) return;
    // Concurrent failures share the check. Cancelling one request only stops that request waiting for it.
    const probe = this.claudeConfirmation ??= this.probeClaudeUsage(agent).finally(() => { this.claudeConfirmation = undefined; });
    const quota = await Promise.race([probe, aborted(signal, probe)]);
    if (!signal.aborted && quota && quota.buckets.length) return quota;
  }

  private async probeClaudeUsage(agent: AgentAvailability): Promise<SubscriptionQuota | undefined> {
    try {
      const env = runnerEnv("claude", [agent], this.env);
      const file = this.opts.probeQuota ? "claude" : await findOnPath("claude", env);
      if (!file || this.stopped) return;
      return await (this.opts.probeQuota ?? probeSubscriptionQuota)("claude", file, env);
    } catch {
      // No confirmation. Keep the sign-in prompt for the original failure.
    }
  }

  /**
   * When a run fails because the provider's sign-in expired or was revoked, immediately mark that provider signed out
   * locally and push a heartbeat so Scarlet prompts for sign-in instead of letting more runs fail on the same credentials.
   */
  private async markAgentSignedOut(agentId: AgentId): Promise<void> {
    if (!(CLI_AGENTS as readonly string[]).includes(agentId)) return;
    let changed = false;
    this.agents = this.agents.map((agent) => {
      if (agent.id !== agentId) return agent;
      if (agent.loggedIn !== false || agent.quota) {
        changed = true;
        this.lastQuotaAt.delete(agentId);
        const { quota: _drop, ...rest } = agent;
        return { ...rest, loggedIn: false };
      }
      return agent;
    });
    if (!changed) return;
    this.log(`[host] auth-invalidated provider=${agentId}`);
    if (!this.stopped) await this.heartbeat().catch(() => {});
  }

  // -- websocket wake-ups ---------------------------------------------------

  private connectWs(): void {
    if (this.stopped) return;
    let ws: WebSocket;
    try {
      ws = new WebSocket(this.client.wsUrl());
    } catch (err) {
      this.log(`ws connect failed: ${errMsg(err)}`);
      this.scheduleWsReconnect();
      return;
    }
    this.ws = ws;
    ws.on("open", () => {
      this.log("ws connected");
      this.subscribeRunningProjects();
      void this.checkCancellations();
    });
    ws.on("message", (data) => {
      try {
        const ev = JSON.parse(data.toString()) as { type?: string; task?: Task; force?: boolean };
        if (ev.type === "host.quota_refresh") {
          void this.refreshQuotas({ force: Boolean(ev.force) });
          return;
        }
        if (ev.type !== "task.updated" || !ev.task) return;
        if (ev.task.state === "cancelled") this.running.get(ev.task.id)?.controller.abort("server-cancelled");
        if (ev.task.state === "queued") this.wake();
      } catch {
        /* ignore */
      }
    });
    ws.on("error", (err) => this.log(`ws error: ${errMsg(err)}`));
    ws.on("close", (code) => {
      if (!this.stopped) this.throttled("ws-close", `ws closed (code ${code}); reconnecting in 5s`);
      this.ws = null;
      this.subscriptions.clear();
      this.scheduleWsReconnect();
    });
  }

  private subscribeRunningProjects(): void {
    if (this.ws?.readyState !== WebSocket.OPEN) return;
    const active = new Set([...this.running.values()].map((r) => r.task.projectId));
    for (const id of active) {
      if (this.subscriptions.has(id)) continue;
      this.ws.send(JSON.stringify({ type: "subscribe", projectId: id }));
      this.subscriptions.add(id);
    }
    for (const id of this.subscriptions) {
      if (active.has(id)) continue;
      this.ws.send(JSON.stringify({ type: "unsubscribe", projectId: id }));
      this.subscriptions.delete(id);
    }
  }

  /** Recover cancellations missed before subscribing or while disconnected. */
  private async checkCancellations(): Promise<void> {
    await Promise.allSettled([...this.running.values()].map(async (run) => {
      const { task } = await this.client.task(run.task.id, "none");
      if (task.state === "cancelled") run.controller.abort("server-cancelled");
    }));
  }

  private scheduleWsReconnect(): void {
    if (this.stopped) return;
    this.wsTimer = setTimeout(() => this.connectWs(), 5000);
    this.wsTimer.unref?.();
  }

  private wake(): void {
    const r = this.wakeResolve;
    this.wakeResolve = null;
    r?.();
  }

  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const t = setTimeout(() => {
        this.wakeResolve = null;
        resolve();
      }, ms);
      this.wakeResolve = () => {
        clearTimeout(t);
        resolve();
      };
    });
  }

  // -- claim loop -----------------------------------------------------------

  private async claimLoop(): Promise<void> {
    const limit = Math.min(MAX_PARALLEL_LIMIT, Math.max(1, Math.floor(positive(this.config.maxParallel) ?? 4)));
    while (!this.stopped) {
      const available = claimableAgents(this.agents);
      const idle = available.filter(a => (this.busy.get(a.id) ?? 0) < parallelLimits(a.id, limit).tasks).map(a => a.id);
      const checkIdle = available.filter(a => (this.checking.get(a.id) ?? 0) < parallelLimits(a.id, limit).checks).map(a => a.id);
      // A long poll cannot gain another runtime when one of our workers finishes.
      const wait = idle.length === available.length && checkIdle.length === available.length ? this.opts.claimWaitSeconds ?? 25 : 0;
      if (!idle.length && !checkIdle.length) {
        await this.sleep(5000);
        continue;
      }
      let task: Task | null = null;
      try {
        // `wait` makes the server hold the request until a task is queued (long-poll);
        // `agents` restricts the claim to runtimes that are idle here.
        const res = await this.client.request<{ task: Task | null }>(
          "POST",
          `/hosts/${this.config.hostId}/claim?wait=${wait}`,
          { agents: idle, checkAgents: checkIdle },
          { signal: this.stopController.signal },
        );
        task = res?.task ?? null;
      } catch (err) {
        if (this.stopped) break;
        this.log(`claim failed: ${errMsg(err)}`);
        if (isStatus(err, 404)) await this.register().catch((e) => this.log(`re-register failed: ${errMsg(e)}`));
        await this.sleep(5000);
        continue;
      }
      if (!task) {
        if (!this.stopped) await this.sleep(this.opts.idlePollMs ?? 1000);
        continue;
      }
      if (this.stopped) {
        await this.client.completeTask(task.id, { state: "cancelled", interrupted: true, ifStartedAt: task.startedAt })
          .catch((err) => this.log(`could not hand back task ${task.id}, claimed while shutting down: ${errMsg(err)}`));
        break;
      }
      this.launch(task);
    }
  }

  private launch(task: Task): void {
    const controller = new AbortController();
    this.running.get(task.id)?.controller.abort("superseded");
    const agent = task.agent;
    // A side check counts in its own slots, whichever pool the engine handed it from.
    const slots = isSideCheck(task) ? this.checking : this.busy;
    slots.set(agent, (slots.get(agent) ?? 0) + 1);
    const promise = this.runTask(task, controller.signal)
      .catch(() => this.log(`task ${task.id} crashed`))
      .finally(() => {
        if (this.running.get(task.id)?.controller === controller) this.running.delete(task.id);
        this.subscribeRunningProjects();
        slots.set(agent, Math.max(0, (slots.get(agent) ?? 1) - 1));
        this.wake();
      });
    this.running.set(task.id, { task, controller, promise });
    this.subscribeRunningProjects();
  }

  // -- running one task -----------------------------------------------------

  /** Clean up control files and CLI sessions for a completed task attempt unless handed on to a resume. */
  private cancelWarmCleanup(cwd: string): void {
    const timer = this.warmCleanups.get(cwd);
    if (!timer) return;
    clearTimeout(timer);
    this.warmCleanups.delete(cwd);
  }

  private async removeCliSessions(agent: AgentId, cwd: string, real?: string): Promise<void> {
    if (real) {
      await removeClaudeSessions(real, claudeConfigDir(this.env)).catch((err) => this.log(`could not remove Claude sessions: ${errMsg(err)}`));
    }
    if (agent === "codex") {
      await rm(codexHomeDir(cwd), { recursive: true, force: true }).catch((err) => this.log(`could not remove the Codex home: ${errMsg(err)}`));
    }
    if (agent === "opencode") {
      await rm(`${cwd}.opencode`, { recursive: true, force: true }).catch((err) => this.log(`could not remove the OpenCode folder: ${errMsg(err)}`));
    }
    if (agent === "gemini") {
      await rm(geminiDir(cwd), { recursive: true, force: true }).catch((err) => this.log(`could not remove the Gemini folder: ${errMsg(err)}`));
    }
  }

  private async cleanupTaskWorkspace(task: Task, cwd: string, signal: AbortSignal, landed: boolean, interrupted: boolean, warmUntil?: string): Promise<void> {
    if (this.sharedWithAnotherAttempt(task, signal, cwd)) {
      this.log(`task ${task.id}: left its folder to another attempt at the same run`);
      return;
    }
    // Resolve before the folder can go: Claude Code names its project folder after the real path. An extra provider's
    // runs are Claude Code's too.
    const real = harnessOf(task.agent) === "claude" ? await realpath(cwd).catch(() => undefined) : undefined;
    await removeControlFiles(cwd).catch((err) => this.log(`could not clean task folder: ${errMsg(err)}`));
    if (this.sharedWithAnotherAttempt(task, signal, cwd)) {
      this.log(`task ${task.id}: left its folder to another attempt at the same run`);
      return;
    }
    if (!landed || interrupted) return;
    const warmMs = warmUntil ? Date.parse(warmUntil) - Date.now() : Number.NaN;
    if (!this.stopped && Number.isFinite(warmMs) && warmMs > 0) {
      // Keep CLI session files warm until slightly past warmUntil so an immediate follow-up reuses the prompt cache.
      this.cancelWarmCleanup(cwd);
      const waitMs = Math.min(15 * 60_000, warmMs + 60_000);
      const timer = setTimeout(() => {
        if (this.warmCleanups.get(cwd) === timer) this.warmCleanups.delete(cwd);
        if ([...this.running.values()].some((r) => r.cwd === cwd)) return;
        void this.removeCliSessions(task.agent, cwd, real);
      }, waitMs);
      timer.unref();
      this.warmCleanups.set(cwd, timer);
      return;
    }
    this.cancelWarmCleanup(cwd);
    await this.removeCliSessions(task.agent, cwd, real);
  }

  async runTask(task: Task, signal: AbortSignal): Promise<void> {
    this.log(`task ${task.id} (${task.kind})`);
    // A runner may echo its selection in an error or append raw stderr to an otherwise useful process status.
    const available = this.agents.find(a => a.id === task.agent);
    const choices = [task.model, this.config.models?.[task.agent], available?.model, task.effort, task.serviceTier]
      .flatMap(value => value ? [value.toLowerCase()] : []);
    const runLog = (line: string) => {
      const summary = line.split("; stderr:", 1)[0]!;
      const lower = summary.toLowerCase();
      if (!choices.some(choice => lower.includes(choice))) this.log(summary);
    };
    const started = performance.now();
    const identity = `task=${task.id} attempt=${task.startedAt ?? "unknown"}`;
    const events = createEventForwarder(this.client, task, signal, runLog, this.opts.eventFlushMs ?? 30_000);
    let cwd: string | undefined;
    let confirmedQuota: SubscriptionQuota | undefined;
    const setActiveCwd = (next: string) => {
      cwd = next;
      const entry = this.running.get(task.id);
      if (entry && entry.controller.signal === signal) entry.cwd = next;
    };
    const complete = async (state: Completion["state"], summary?: string, error?: string, stopped = false, sessionId?: string) => {
      // A newer claim of this task may be using the folder.
      if (signal.reason === "superseded") return;
      const { landed, carriesOn, warmUntil } = await this.completions.deliver(
        task, signal, { state, summary, error, stopped, sessionId }, identity, started,
      );
      if (cwd) {
        const interrupted = (state === "cancelled" && this.stopped) || stopped || carriesOn;
        await this.cleanupTaskWorkspace(task, cwd, signal, landed, interrupted, warmUntil);
      }
      // A side check is small and many finish together: the request they belong to reads the quota when it ends.
      if (!this.stopped && state !== "cancelled" && !isSideCheck(task) && !confirmedQuota) {
        void this.refreshQuotas({ force: true, agents: [task.agent] });
      }
    };

    if (signal.aborted) return complete("cancelled", undefined, "host shutting down");

    let prepared: Prepared;
    try {
      prepared = await this.prepare(task, false, signal);
      setActiveCwd(prepared.cwd);
    } catch (err) {
      await events.post({ type: "error", text: `Could not prepare task: ${errMsg(err)}` });
      return complete("failed", undefined, errMsg(err));
    }

    if (signal.aborted) return complete("cancelled", undefined, "cancelled");
    const runner = this.opts.runner ?? defaultRunAgent;
    const timeoutMs = this.runTimeoutMs;
    // 0 turns the stall limit off, as it does in the desktop's own host (desktop.json). Anything else that isn't a positive number is the default.
    const stallMinutes = this.config.stallMinutes === 0 ? 0 : positive(this.config.stallMinutes) ?? DEFAULT_STALL_MS / 60_000;
    const stallMs = this.opts.stallMs ?? stallMinutes * 60_000;
    const liveUsage = createLiveUsageReporter(this.client, task, signal, runLog);
    let questionSeen: string | undefined;
    let observedSessionId: string | undefined;
    // What the run reported, counted for the line that says how it ended. Never its words.
    const seen = { tool: 0, error: 0 };
    let reconnectLogged = false;
    // A runner that returns says whether its run ended on a question. Only one that threw leaves the question it saw.
    let runnerThrew = false;
    const launch = (p: Prepared, priorUsage: AgentUsage | undefined, env: NodeJS.ProcessEnv, workspace?: Workspace) => runner({
      agent: task.agent,
      model: task.model ?? this.config.models?.[task.agent],
      effort: task.effort,
      fast: task.fast,
      serviceTier: task.serviceTier,
      systemPrompt: p.systemPrompt,
      instruction: p.instruction,
      resumeSession: p.resumeSession,
      extendedCacheTtl: p.extendedCacheTtl,
      plan: p.plan,
      refusedTool: p.refusedTool,
      workspace,
      promptWithoutShell: p.promptWithoutShell,
      cwd: p.cwd,
      mcp: p.mcp,
      signal,
      timeoutMs,
      stallMs,
      env,
      providers: this.config.providers,
      onUsage: snapshot => liveUsage.update(snapshot, priorUsage),
      onQuota: quota => this.applyLiveQuota(task.agent, quota),
      onCodexFallback: reason => this.log(`[host] codex-fallback ${identity} reason=${reason}`),
      log: runLog,
      task: task.id,
      onEvent: (ev: RunnerEvent) => {
        this.opts.onRunnerEvent?.(task, ev);
        const evSid = typeof ev.data?.sessionId === "string" ? ev.data.sessionId.trim() : "";
        if (evSid) observedSessionId = evSid;
        this.noteEvent(task, ev, seen, () => {
          if (reconnectLogged) return false;
          return (reconnectLogged = true);
        });
        if (ev.type === "question") {
          questionSeen = ev.text;
          return; // Confirm delivery with the engine when the runner stops.
        }
        if (ev.type === "result") return; // summary goes in complete()
        void events.post({ type: ev.type, text: ev.text, data: ev.data });
      },
    });
    const run = (p: Prepared, priorUsage?: AgentUsage) => withWorkspaceTools(
      p.cwd, p.workspace, runnerEnv(task.agent, this.agents, this.env), (env, workspace) => launch(p, priorUsage, env, workspace),
    ).catch((err): RunAgentResult => {
      runnerThrew = true;
      this.log(`task ${task.id}: runner failed`);
      return { ok: false, summary: "", error: errMsg(err) };
    });
    const ended = (r: RunAgentResult, since: number) => this.log(`task ${task.id}: runner ended (exit code ${r.exitCode ?? "none"}) after ${humanDuration(performance.now() - since)}; `
      + `${seen.tool} tool call${seen.tool === 1 ? "" : "s"}, ${seen.error} error${seen.error === 1 ? "" : "s"}${r.usage ? `, ${r.usage.inputTokens + r.usage.outputTokens} tokens` : ""}`);

    const runStarted = performance.now();
    let result = await run(prepared);
    ended(result, runStarted);
    // One report per claim replaces the last, so a failed resume's tokens go with the fresh run's.
    let usage = result.usage;
    if (result.resumeFailed && !signal.aborted) {
      // The CLI no longer has the session. Start over with the answers in the prompt.
      this.log(`task ${task.id}: could not resume the CLI session, starting a fresh run`);
      try {
        const failedCwd = cwd;
        const fresh = await this.prepare(task, true, signal);
        if (failedCwd && fresh.cwd !== failedCwd && !this.sharedWithAnotherAttempt(task, signal, failedCwd)) {
          await removeControlFiles(failedCwd).catch((err) => this.log(`could not clean task folder: ${errMsg(err)}`));
        }
        setActiveCwd(fresh.cwd);
        const freshStarted = performance.now();
        result = await run(fresh, usage);
        ended(result, freshStarted);
      } catch (err) {
        await events.flush();
        await liveUsage.recordFinal(usage);
        await events.post({ type: "error", text: `Could not prepare task: ${errMsg(err)}` });
        return complete("failed", undefined, errMsg(err));
      }
      usage = addUsage(usage, result.usage);
    }
    await events.flush();
    await liveUsage.recordFinal(usage);

    const sessionId = (result.sessionId ?? observedSessionId)?.trim() || undefined;
    if (signal.aborted || result.aborted) return complete("cancelled", result.summary || undefined, "cancelled", false, sessionId);

    const question = result.question ?? (runnerThrew ? questionSeen : undefined);
    if (question) {
      // The CLI can stop before MCP posts, or lose the reply after the engine commits.
      let deliveryError: unknown;
      const delivered = await retryReport(3, signal, {
        run: async () => {
          const { waiting } = await this.client.postTaskQuestion(task.id, task.startedAt, question, signal, { sessionId: sessionId ?? null });
          this.log(`[host] question ${identity} outcome=${waiting ? "waiting" : "not_waiting"}`);
          // The answer may be days away. The run that carries on writes the token file again.
          const activeDir = cwd ?? prepared.cwd;
          if (!this.sharedWithAnotherAttempt(task, signal, activeDir)) await removeTokenFiles(activeDir).catch((err) => this.log(`could not clean task folder: ${errMsg(err)}`));
        },
        onError: (err) => { deliveryError = err; },
      });
      if (!delivered && !signal.aborted) {
        const error = `Could not deliver the editor question: ${errMsg(deliveryError)}`;
        this.log(`[host] question ${identity} outcome=undelivered`);
        return complete("failed", undefined, error, false, sessionId);
      }
      return; // On shutdown, the engine recovers any claim still without a durable question.
    }
    if (result.ok) return complete("done", result.summary || "Done.", undefined, false, sessionId);
    // Say why the host stopped it: a bare "timed out" reads like a stalled tool or network call.
    const rawError = result.stalled ? stalledReason(stallMs)
      : result.timedOut && timeoutMs !== undefined ? timedOutReason(timeoutMs) : result.error ?? "agent failed";
    const authFailed = isAuthError(rawError);
    if (authFailed && task.agent === "claude") {
      confirmedQuota = await this.confirmClaudeSubscription(signal);
      if (signal.aborted) return complete("cancelled", result.summary || undefined, "cancelled", false, sessionId);
    }
    if (confirmedQuota) this.applyLiveQuota(task.agent, confirmedQuota);
    else if (authFailed) await this.markAgentSignedOut(task.agent);
    const error = confirmedQuota ? "Claude couldn’t finish this request. Try again." : plainAuthError(task.agent, rawError) ?? rawError;
    const summary = confirmedQuota && result.summary === rawError ? undefined : result.summary || undefined;
    await events.post({ type: "error", text: error });
    return complete("failed", summary, error, !!result.timedOut, sessionId);
  }

  /** Retry completions that missed the engine during a transient disconnect or restart. */
  flushUndelivered(): Promise<void> {
    return this.completions.flush();
  }

  /** Keep the session milestones and event counts without copying runner text into the host log. */
  private noteEvent(task: Task, ev: RunnerEvent, seen: { tool: number; error: number }, firstReconnect: () => boolean): void {
    try {
      if (ev.type === "tool") seen.tool++;
      else if (ev.type === "error") seen.error++;
      const kind = ev.data?.kind;
      if (kind === "init") this.log(`task ${task.id}: session started`);
      else if (kind === "connection" && firstReconnect()) this.log(`task ${task.id}: reconnecting`);
    } catch {
      /* a log line never stops a run */
    }
  }

  /** Whether another attempt at the same run (or a follow-up reusing the same warm folder) is at work in `cwd`. */
  private sharedWithAnotherAttempt(task: Task, signal: AbortSignal, cwd?: string): boolean {
    const root = task.resumeRootId ?? task.id;
    return [...this.running.values()].some((r) => r.controller.signal !== signal && (
      (cwd !== undefined && r.cwd === cwd)
      || (r.task.projectId === task.projectId && (r.task.resumeRootId ?? r.task.id) === root)
    ));
  }

  /** The optional cap on one run: the host's option, or else the config's minutes. None by default. */
  private get runTimeoutMs(): number | undefined {
    const minutes = positive(this.config.timeoutMinutes);
    return this.opts.timeoutMs ?? (minutes ? minutes * 60_000 : undefined);
  }

  /** Prepare the task folder, fetch the engine's prompt and build the MCP spec. `fresh` skips resuming the CLI session. */
  async prepare(task: Task, fresh = false, signal?: AbortSignal): Promise<Prepared> {
    const { task: current } = await this.client.task(task.id, "none");
    if (current.state === "cancelled") {
      this.running.get(task.id)?.controller.abort("server-cancelled");
      throw new Error("Task cancelled");
    }

    // Every attempt at an interrupted run shares the first attempt's folder, so the attempt that resumes it
    // finds its CLI session and artifacts there. Each attempt gets its own MCP identity.
    const workspaceFor = (id: string) => {
      const scope = JSON.stringify([new URL(this.config.server).href, task.projectId, id]);
      return join(this.opts.workRoot, "tasks-v2", createHash("sha256").update(scope).digest("hex"));
    };
    const defaultOwner = fresh ? (task.resumeRootId ?? task.id) : (current.sessionWorkspaceId ?? task.sessionWorkspaceId ?? task.resumeRootId ?? task.id);
    let cwd = workspaceFor(defaultOwner);
    await privateDirectory(cwd);
    let artifacts = join(cwd, "artifacts");
    await privateDirectory(artifacts);
    // The run is stopped at its time cap, so the prompt says so: the agent is told it will be cut off.
    const promptOptions = { workDir: artifacts, fresh, timeLimitMinutes: promptTimeLimit(this.runTimeoutMs) };
    const prompt = await this.client.taskPrompt(task.id, promptOptions);
    const warmWorkspaceId = !fresh && typeof (prompt as { sessionWorkspaceId?: unknown }).sessionWorkspaceId === "string"
      ? (prompt as { sessionWorkspaceId: string }).sessionWorkspaceId
      : undefined;
    if (warmWorkspaceId && warmWorkspaceId !== defaultOwner) {
      cwd = workspaceFor(warmWorkspaceId);
      await privateDirectory(cwd);
      artifacts = join(cwd, "artifacts");
      await privateDirectory(artifacts);
    }
    // Claim ownership of the resolved workspace before cancelling delayed cleanup or creating control files,
    // so a finishing predecessor sees this attempt in `cwd` and leaves the folder untouched.
    const runningEntry = this.running.get(task.id);
    if (runningEntry && (!signal || runningEntry.controller.signal === signal)) runningEntry.cwd = cwd;
    this.cancelWarmCleanup(cwd);
    const promptWithoutShell = () => this.client.taskPrompt(task.id, { ...promptOptions, workDir: artifacts, shell: false })
      .then(({ systemPrompt, instruction }) => ({ systemPrompt, instruction }));
    const { systemPrompt, instruction, resumeSession, plan } = prompt;
    const extendedCacheTtl = (prompt as { extendedCacheTtl?: unknown }).extendedCacheTtl === true ? true : undefined;
    // Read with care: an engine from before it had the words leaves them out.
    const refused = (prompt as { refusedTool?: unknown }).refusedTool;
    const refusedTool = typeof refused === "string" && refused.trim() ? refused : undefined;
    // An engine from before the full toolset leaves it out: the run then has Scarlet's tools only, as it did.
    const workspace = (prompt as { workspace?: unknown }).workspace === true;

    const mcp: McpSpec = {
      command: nodeExecutable(),
      args: [this.opts.mcpCliPath ?? resolveMcpCliPath()],
      env: mcpEnv({
        SCARLET_SERVER: this.config.server,
        SCARLET_TOKEN: this.config.token,
        SCARLET_PROJECT: task.projectId,
        SCARLET_TASK: task.id,
        SCARLET_TASK_STARTED_AT: task.startedAt,
        SCARLET_AGENT: task.agent,
        SCARLET_MODEL: task.model ?? this.config.models?.[task.agent],
        SCARLET_WORKDIR: artifacts,
      }),
    };
    return { systemPrompt, instruction, resumeSession, extendedCacheTtl, plan, refusedTool, workspace, promptWithoutShell, cwd, mcp };
  }
}

/** One line for the log of what detection found, as the desktop host words it (`describe_agents`). */
export function describeAgents(agents: AgentAvailability[]): string {
  return agents.map((a) => {
    if (!a.installed) return `${a.id} not installed`;
    const signed = a.loggedIn === false ? "signed out" : "signed in";
    const models = a.models ? `, ${a.models.length} models` : ", no model list";
    return `${a.id}${a.version ? ` ${a.version}` : ""} (${signed}${a.auth ? `, ${a.auth}` : ""}${models})`;
  }).join("; ");
}

/** The agent with a fresh subscription quota, which names the agent's plan when detection didn't. */
function withQuota(agent: AgentAvailability, quota: SubscriptionQuota): AgentAvailability {
  const plan = quota.plan ?? agent.plan;
  return { ...agent, ...(plan && !agent.plan ? { plan } : {}), quota: { ...quota, ...(plan ? { plan } : {}) } };
}

/**
 * The runtimes this host claims tasks for: a CLI that is installed and not signed out, and an extra provider that is
 * up and, for OpenRouter or a custom endpoint that needs one, takes its key.
 */
export function claimableAgents(agents: AgentAvailability[]): AgentAvailability[] {
  return agents.filter(a => a.installed && (isExtraProvider(a.id) || a.id === "opencode"
    ? a.loggedIn === true && (a.models?.length ?? 0) > 0
    : a.loggedIn !== false && (CLI_AGENTS as string[]).includes(a.id)));
}

function isStatus(err: unknown, status: number): boolean {
  return typeof err === "object" && err !== null && (err as { status?: number }).status === status;
}
