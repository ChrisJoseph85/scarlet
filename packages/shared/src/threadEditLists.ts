import { apiPathId, isMissingRouteError, ScarletApiError, withQuery, type ClientTransport } from "./clientTransport.js";
import type { EditRef, ThreadEdit } from "./threadEdits.js";
import type { KeptCallRanges } from "./threadTimeline.js";

export const THREADS_PER_EDIT_REQUEST = 64;
export type ThreadEdits = { version: string | null; edits: ThreadEdit[]; keptCalls?: KeptCallRanges };
interface ThreadEditLists {
  version: string | null;
  lists: Record<string, ThreadEdit[]>;
  keptCalls?: Record<string, KeptCallRanges>;
  failed?: Record<string, string>;
}

/** Both the engine's single route and the client's bulk read expose the same rows and kept calls.
 * Thread ids are arbitrary strings, including names that also occur on Object.prototype. */
export function listForThread({ version, lists, keptCalls }: Omit<ThreadEditLists, "failed">, id: string): ThreadEdits | undefined {
  if (!Object.hasOwn(lists, id)) return;
  return { version, edits: lists[id]!, ...(keptCalls && Object.hasOwn(keptCalls, id) && { keptCalls: keptCalls[id] }) };
}

type Batch = { ids: Set<string>; read: Promise<ThreadEditLists> };

/** Each client collects one turn of compatible requests. A later turn must see any edits made since. */
export class ThreadEditReads {
  private readonly batches = new Map<string, Batch>();

  async read(client: ClientTransport, projectId: string, threadId: string, before?: "list" | EditRef): Promise<ThreadEdits> {
    const path = `/projects/${apiPathId(projectId)}`;
    const editPath = `${path}/threads/${encodeURIComponent(threadId)}/edits`;
    if (before && before !== "list") return client.get<ThreadEdits>(withQuery(editPath, { changeId: before.changeId, spot: before.spot }));

    const single = () => client.get<ThreadEdits>(before ? editPath + "?before=list" : editPath);
    const key = JSON.stringify([projectId, before]);
    let batch = this.batches.get(key);
    if (!batch || (batch.ids.size >= THREADS_PER_EDIT_REQUEST && !batch.ids.has(threadId))) {
      const ids = new Set<string>();
      const read = Promise.resolve().then(async () => {
        // The next batch may already own this key if the first one filled up.
        if (this.batches.get(key)?.ids === ids) this.batches.delete(key);
        if (ids.size > 1) return client.post<ThreadEditLists>(`${path}/thread-edits`, { threads: [...ids], ...(before && { before }) });
        const { version, edits, keptCalls } = await single();
        return { version, lists: { [threadId]: edits }, ...(keptCalls && { keptCalls: { [threadId]: keptCalls } }) };
      });
      batch = { ids, read };
      this.batches.set(key, batch);
    }
    batch.ids.add(threadId);
    try {
      const result = await batch.read;
      if (result.failed && Object.hasOwn(result.failed, threadId)) throw new ScarletApiError(500, "internal_error", result.failed[threadId]!);
      const list = listForThread(result, threadId);
      if (!list) throw new ScarletApiError(404, "not_found", "thread not found");
      return list;
    } catch (error) {
      // An older engine can name the missing route decoded or behind a prefix. Only this route permits fallback.
      if (isMissingRouteError(error, message => message.startsWith("no route for POST ") && message.endsWith("/thread-edits"))) return single();
      throw error;
    }
  }
}
