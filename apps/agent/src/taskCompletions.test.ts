import { afterEach, expect, it, vi } from "vitest";
import { ScarletClient } from "@scarlet/shared";
import { TaskCompletions } from "./taskCompletions.js";

const startedAt = "2026-12-01T12:00:00.000Z";
const offline = () => Response.json({}, { status: 503 });
const accepted = () => Response.json({ task: { state: "done" } });

function fixture(respond: (id: string) => Response | Promise<Response>) {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const sent: { id: string; body: unknown }[] = [];
  const client = new ScarletClient({
    baseUrl: "http://127.0.0.1",
    fetch: async (url, init) => {
      const id = String(url).split("/").at(-2)!;
      sent.push({ id, body: JSON.parse(String(init?.body)) });
      return respond(id);
    },
  });
  let stopped = false;
  const queue = new TaskCompletions(client, () => {}, () => stopped);
  // An aborted run still gets one immediate attempt before the background queue takes over.
  const finish = (id: string) => queue.deliver({ id, startedAt }, AbortSignal.abort(),
    { state: "done", summary: "Finished.", stopped: false, sessionId: "session-" + id }, id, performance.now());
  const stop = () => { stopped = true; queue.cancelRetry(); };
  return { sent, queue, finish, stop };
}

afterEach(() => vi.useRealTimers());

it("keeps the original claim and session on a retry and drops permanent refusals", async () => {
  let online = false;
  const { sent, queue, finish } = fixture(id => id === "old" ? Response.json({}, { status: 409 }) : online ? accepted() : offline());
  await finish("old");
  await finish("new");
  online = true;
  await queue.flush();
  await vi.advanceTimersByTimeAsync(60_000);
  expect(sent.map(call => call.id)).toEqual(["old", "new", "new"]);
  expect(sent[2]).toEqual(sent[1]);
  expect(sent[2]?.body).toMatchObject({ ifStartedAt: startedAt, sessionId: "session-new" });
});

it("serializes heartbeat and timer retries without losing completions that arrive during a retry", async () => {
  let release!: (response: Response) => void;
  const blocked = new Promise<Response>(resolve => { release = resolve; });
  let first = true;
  const { sent, queue, finish } = fixture(id => {
    if (id === "a" && first) { first = false; return offline(); }
    return id === "a" ? blocked : offline();
  });
  await finish("a");
  const flushing = queue.flush();
  await finish("b");
  await vi.advanceTimersByTimeAsync(1_000);
  await queue.flush();
  expect(sent.map(call => call.id)).toEqual(["a", "a", "b"]);
  release(accepted());
  await flushing;
  await vi.advanceTimersByTimeAsync(1_000);
  expect(sent.map(call => call.id)).toEqual(["a", "a", "b", "b"]);
});

it("backs off after a failed retry and cancels the next timer on shutdown", async () => {
  const { sent, queue, finish, stop } = fixture(offline);
  await finish("a");
  await vi.advanceTimersByTimeAsync(2_999);
  expect(sent).toHaveLength(2);
  await vi.advanceTimersByTimeAsync(1);
  expect(sent).toHaveLength(3);
  stop();
  await vi.advanceTimersByTimeAsync(60_000);
  await queue.flush();
  expect(sent).toHaveLength(3);
  expect(vi.getTimerCount()).toBe(0);
});
