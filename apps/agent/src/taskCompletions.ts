import { ScarletApiError, TaskState, type CompleteTaskRequest, type ScarletClient, type Task } from "@scarlet/shared";
import { errMsg } from "./runners/spawn.js";
import { isAuthError } from "./runners/types.js";
import { retryReport } from "./taskReports.js";

/** How a run ended, as the host completes it. `stopped`: the host stopped the run before it finished. The editor can resume it from what it saved. */
export interface Completion {
  state: CompleteTaskRequest["state"];
  summary?: string;
  error?: string;
  stopped: boolean;
  sessionId?: string;
}

interface PendingCompletion {
  taskId: string;
  body: CompleteTaskRequest;
  identity: string;
  started: number;
}

/**
 * Whether the engine has a run's completion, and whether it handed the attempt's CLI session to the attempt that
 * resumes it, as a pause of the project's editing does, or keeps it warm briefly for a follow-up request.
 */
interface Delivery {
  landed: boolean;
  carriesOn: boolean;
  warmUntil?: string;
}

function isRetryableCompletionError(err: unknown): boolean {
  if (!(err instanceof ScarletApiError)) return true;
  return err.status === 408 || err.status === 429 || err.status === 500 || err.status === 502 || err.status === 503 || err.status === 504;
}

/**
 * Keep a finished request tied to its original claim through a disconnect. Otherwise the engine can
 * mistake it for an interrupted run and start the work again. Reposting the same claim is safe.
 */
export class TaskCompletions {
  private pending: PendingCompletion[] = [];
  private timer?: NodeJS.Timeout;
  private flushing = false;
  private backoffMs = 1_000;

  constructor(
    private readonly client: Pick<ScarletClient, "completeTask" | "task">,
    private readonly log: (line: string) => void,
    private readonly stopped: () => boolean,
  ) {}

  async deliver(
    task: Pick<Task, "id" | "startedAt">, signal: AbortSignal,
    { state, summary, error, stopped, sessionId }: Completion, identity: string, started: number,
  ): Promise<Delivery> {
    if (signal.reason === "server-cancelled") {
      // The engine already ended this run. Keep the session for a later prune if we can't check it.
      const carriesOn = await this.client.task(task.id, "none").then(({ task: now }) => now?.sessionCarriesOn === true, () => true);
      return { landed: true, carriesOn };
    }
    const body: CompleteTaskRequest = {
      state, ifStartedAt: task.startedAt, summary, error,
      interrupted: (state === "cancelled" && this.stopped()) || stopped ? true : undefined,
      ...(sessionId ? { sessionId } : {}),
    };
    const item = { taskId: task.id, body, identity, started };
    let saved: Task | undefined;
    let lastError: unknown;
    const landed = await retryReport(3, signal, {
      // One try even while the host is shutting down.
      stopOnAbortAfterFirst: true,
      run: async () => { saved = (await this.client.completeTask(task.id, body))?.task; },
      onError: err => {
        lastError = err;
        this.log(`complete failed for task ${task.id}: ${errMsg(err)}`);
      },
    });
    if (!landed && !this.stopped() && isRetryableCompletionError(lastError)) {
      this.pending.push(item);
      this.schedule();
    }
    // The engine receives the full error. Only its category belongs in the local log.
    const reason = state !== "failed" ? "" : stopped ? " reason=timeout" : isAuthError(error) ? " reason=authentication" : "";
    this.record(item, saved, { landed, reason });
    const warm = saved?.sessionWarmUntil;
    return {
      landed, carriesOn: saved?.sessionCarriesOn === true,
      warmUntil: typeof warm === "string" && warm.trim() ? warm : undefined,
    };
  }

  private record(item: PendingCompletion, saved: Task | undefined, initial?: { landed: boolean; reason: string }) {
    const { identity, body, started } = item;
    const parsed = TaskState.safeParse(saved?.state);
    const state = parsed.success ? parsed.data : undefined;
    const superseded = body.ifStartedAt && saved?.startedAt && body.ifStartedAt !== saved.startedAt;
    const outcome = initial && !initial.landed ? "undelivered"
      : initial && superseded ? "superseded"
      : initial && !state ? "unconfirmed"
      : state === body.state ? "accepted" : "changed";
    this.log(`[host] completion ${identity} requested=${body.state} state=${state ?? "unknown"} outcome=${outcome} elapsedMs=${Math.round(performance.now() - started)} changes=${saved?.changeIds?.length ?? 0}${initial?.reason ?? ""}`);
  }

  cancelRetry() {
    clearTimeout(this.timer);
    this.timer = undefined;
  }

  private schedule() {
    if (this.stopped() || !this.pending.length || this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.flush();
    }, this.backoffMs).unref();
  }

  /** A heartbeat can also trigger a retry. Only drain the items present when this pass began. */
  async flush(): Promise<void> {
    if (this.stopped() || this.flushing || !this.pending.length) return;
    this.flushing = true;
    const batch = this.pending;
    this.pending = [];
    const retry: PendingCompletion[] = [];
    let anyOk = false;
    try {
      for (const item of batch) {
        if (this.stopped()) {
          retry.push(item);
          continue;
        }
        try {
          const saved = (await this.client.completeTask(item.taskId, item.body))?.task;
          anyOk = true;
          this.record(item, saved);
        } catch (err) {
          this.log(`complete retry failed for task ${item.taskId}: ${errMsg(err)}`);
          if (isRetryableCompletionError(err)) retry.push(item);
        }
      }
      this.pending.unshift(...retry);
      this.backoffMs = anyOk || !this.pending.length ? 1_000 : Math.min(15_000, this.backoffMs * 2);
    } finally {
      this.flushing = false;
      this.schedule();
    }
  }
}
