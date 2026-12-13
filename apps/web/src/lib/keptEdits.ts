import { useEffect, useMemo, useSyncExternalStore } from "react";
import type { EditRef, KeepEditsRequest, Thread, ThreadEdit } from "@scarlet/shared";
import type { Change } from "@scarlet/timeline";
import { appLog, errorName } from "./appLog";
import { api } from "./client";
import { trackSave } from "./pendingSaves";
import { editKey } from "./editMoments";

export { editKey };

/**
 * Applied edits the editor has reviewed and kept, per thread. Keep only records the review: the edit is
 * already in the cut. A revision gets a new identity, so it needs a fresh look. The engine records each Keep on the
 * edit's change too, so the runs of the request hear of it and don't ask about it again; this window's own record
 * also stands while the engine's is on its way, and Keeps it made before the engine kept them are sent on.
 */
const PREFIX = "scarlet.kept-edits.v1";
const UNKEPT_PREFIX = "scarlet.unkept-edits.v1";
const listeners = new Set<() => void>();
/**
 * A stored set of keys as parsed, with the stored text it came from so a change in storage is noticed.
 * sessionOnly marks a record that storage refused; it stands until storage holds something else.
 */
type StoredSet = { raw: string | null; value: ReadonlySet<string>; sessionOnly?: boolean };
/** The parsed set for each key. */
const cache = new Map<string, StoredSet>();
const unkeptCache = new Map<string, StoredSet>();

/** The set `raw` holds under `key`, parsed once. `unreadable` hears of stored text that isn't JSON. */
function cachedSet(sets: Map<string, StoredSet>, key: string, raw: string | null, unreadable?: (error: unknown) => void): ReadonlySet<string> {
  const known = sets.get(key);
  // A record storage refused stands for the session, whatever storage still holds.
  if (known && (known.raw === raw || known.sessionOnly)) return known.value;
  let value: ReadonlySet<string> = new Set();
  try {
    const saved = JSON.parse(raw ?? "null");
    if (Array.isArray(saved)) value = new Set(saved.filter((k): k is string => typeof k === "string"));
  } catch (error) {
    unreadable?.(error);
  }
  sets.set(key, { raw, value });
  return value;
}

/** Store `value` under `key`. A set storage refuses stands for the session: `refused` hears why, and it returns false. */
function storeSet(sets: Map<string, StoredSet>, key: string, value: ReadonlySet<string>, refused?: (error: unknown) => void): boolean {
  const raw = JSON.stringify([...value]);
  try {
    localStorage.setItem(key, raw);
    sets.set(key, { raw, value });
    return true;
  } catch (error) {
    refused?.(error);
    sets.set(key, { raw: null, value, sessionOnly: true });
    return false;
  }
}

/**
 * What a Keep records. An edit that a later save gave a new reason to look is kept under that save's edit, and a doubt
 * a later request raised about an edit already in the video (`recheck`, when it was raised) is a new one, so a Keep
 * before it doesn't settle it.
 */
export const reviewKey = (ref: EditRef & { recheck?: string; reviewRef?: EditRef }) => {
  const key = editKey(ref.reviewRef ?? ref);
  return ref.recheck ? `${key}@${ref.recheck}` : key;
};
const storageKey = (projectId: string, threadId: string) => `${PREFIX}/${projectId}/${threadId}`;
const unkeptStorageKey = (projectId: string, threadId: string) => `${UNKEPT_PREFIX}/${projectId}/${threadId}`;
/** A Keep's `reviewKey` in one thread of one project, for what this session has sent or taken back. */
const sessionKey = (projectId: string, threadId: string, key: string) => `${projectId}/${threadId}/${key}`;

let lastReadFailure: string | undefined;

function read(projectId: string, threadId: string): ReadonlySet<string> {
  const key = storageKey(projectId, threadId);
  let raw: string | null = null;
  try {
    raw = localStorage.getItem(key);
    lastReadFailure = undefined;
  } catch (error) {
    const name = errorName(error);
    if (name !== lastReadFailure) appLog("review", "keep-read-failed", { project: projectId, thread: threadId, name }, { level: "warn" });
    lastReadFailure = name;
  }
  return cachedSet(cache, key, raw, error => {
    appLog("review", "keep-read-failed", { project: projectId, thread: threadId, name: errorName(error) }, { level: "warn" });
  });
}

function readUnkept(projectId: string, threadId: string): ReadonlySet<string> {
  const key = unkeptStorageKey(projectId, threadId);
  let raw: string | null = null;
  try {
    raw = localStorage.getItem(key);
  } catch { /* localStorage is optional */ }
  return cachedSet(unkeptCache, key, raw);
}

function storeUnkept(projectId: string, threadId: string, value: ReadonlySet<string>) {
  const key = unkeptStorageKey(projectId, threadId);
  if (!value.size) {
    try { localStorage.removeItem(key); } catch { /* ignore */ }
    unkeptCache.set(key, { raw: null, value: new Set() });
    return;
  }
  storeSet(unkeptCache, key, value);
}

function parseReviewKeys(keys: readonly string[]) {
  return keys.flatMap(key => {
    const match = /^(.+)\/(\d+)(?:@(.+))?$/.exec(key);
    return match ? [{ changeId: match[1]!, spot: Number(match[2]), ...(match[3] && { recheck: match[3] }) }] : [];
  });
}

export type KeptRef = EditRef & { recheck?: string; reviewRef?: EditRef } & Partial<Pick<ThreadEdit, "label" | "check" | "range">>;

type ReviewThread = Pick<Thread, "id" | "changes" | "flagged">;

/** Only a new human decision belongs to this Keep's undo step, including on a linked computer. */
export function notYetKept<T extends KeptRef>(projectId: string, thread: ReviewThread, refs: readonly T[]): T[] {
  const local = read(projectId, thread.id);
  const pending = readUnkept(projectId, thread.id);
  const { keys, automatic } = engineKeys(thread);
  return refs.filter(ref => {
    const key = reviewKey(ref);
    return !local.has(key) && (!keys.has(key) || automatic.has(key) || pending.has(key) || unkept.has(sessionKey(projectId, thread.id, key)));
  });
}

export function keepEdits(projectId: string, threadId: string, refs: KeptRef[], version?: string) {
  const key = storageKey(projectId, threadId);
  const before = read(projectId, threadId);
  const next = new Set(before);
  for (const ref of refs) next.add(reviewKey(ref));
  if (next.size === before.size) return false;
  const fields = { project: projectId, thread: threadId, count: next.size - before.size };
  const stored = storeSet(cache, key, next, error => {
    appLog("review", "keep-persist-failed", { ...fields, name: errorName(error) }, { level: "warn" });
  });
  if (stored) appLog("review", "kept", fields);
  const fresh = refs.filter(ref => !before.has(reviewKey(ref)));
  // Any re-kept edit is no longer pending unkeep.
  const prevUnkept = readUnkept(projectId, threadId);
  if (prevUnkept.size) {
    const freshKeys = new Set(fresh.map(reviewKey));
    const remainingUnkept = new Set([...prevUnkept].filter(k => !freshKeys.has(k)));
    if (remainingUnkept.size !== prevUnkept.size) storeUnkept(projectId, threadId, remainingUnkept);
  }
  // Sent here with what the editor read, so the hook doesn't send each one again, bare.
  for (const ref of fresh) sent.add(sessionKey(projectId, threadId, reviewKey(ref)));
  for (const listener of listeners) listener();
  sendKeeps(projectId, threadId, fresh.map(ref => {
    const { changeId, spot } = ref.reviewRef ?? ref;
    return { changeId, spot, ...(ref.recheck && { recheck: ref.recheck }), ...(ref.label && { label: ref.label }),
      ...(ref.check && { check: ref.check }), ...(ref.range && version && { range: ref.range }) };
  }), version);
  return true;
}

/**
 * Take back the editor's Keep of these edits (⌘Z): they wait on the editor again, here and on the engine. Until the
 * engine says it has let go, its record of them doesn't count here, and pending unkeeps persist across restarts/outages.
 */
export function unkeepEdits(projectId: string, threadId: string, refs: KeptRef[]) {
  const key = storageKey(projectId, threadId);
  const before = read(projectId, threadId);
  const keys = new Set(refs.map(reviewKey));
  const next = new Set([...before].filter(k => !keys.has(k)));
  const persistedUnkept = new Set([...readUnkept(projectId, threadId), ...keys]);
  for (const k of keys) {
    sent.delete(sessionKey(projectId, threadId, k));
    unkept.add(sessionKey(projectId, threadId, k));
    unkeepSent.add(sessionKey(projectId, threadId, k));
  }
  storeSet(cache, key, next, error => {
    appLog("review", "keep-persist-failed", { project: projectId, thread: threadId, count: keys.size, name: errorName(error) }, { level: "warn" });
  });
  storeUnkept(projectId, threadId, persistedUnkept);
  appLog("review", "unkept", { project: projectId, thread: threadId, count: keys.size });
  for (const listener of listeners) listener();
  const edits = refs.map(ref => {
    const { changeId, spot } = ref.reviewRef ?? ref;
    return { changeId, spot, ...(ref.recheck && { recheck: ref.recheck }) };
  });
  sendUnkeeps(projectId, threadId, edits, [...keys]);
}

/**
 * When the engine removes a Keep record from a change (for example, when Scarlet unkeeps an edit via MCP),
 * prune that key from localStorage so the window immediately reflects the server's state instead of re-sending it.
 */
export function syncServerUnkept(
  projectId: string,
  previous: Pick<Change, "id" | "kept"> | undefined,
  next: Pick<Change, "id" | "kept">,
) {
  if (!previous?.kept?.length) return;
  const remaining = new Set(
    (next.kept ?? []).map(k => `${k.threadId}/${reviewKey({ changeId: next.id, spot: k.spot, recheck: k.recheck })}`),
  );
  const removedByThread = new Map<string, string[]>();
  for (const k of previous.kept) {
    const key = reviewKey({ changeId: previous.id, spot: k.spot, recheck: k.recheck });
    if (remaining.has(`${k.threadId}/${key}`)) continue;
    const list = removedByThread.get(k.threadId) ?? [];
    list.push(key);
    removedByThread.set(k.threadId, list);
  }
  if (!removedByThread.size) return;
  let changed = false;
  for (const [threadId, keys] of removedByThread) {
    const before = read(projectId, threadId);
    const remove = new Set(keys);
    const filtered = new Set([...before].filter(k => !remove.has(k)));
    for (const k of remove) sent.delete(sessionKey(projectId, threadId, k));
    if (filtered.size !== before.size) {
      storeSet(cache, storageKey(projectId, threadId), filtered);
      changed = true;
    }
  }
  if (changed) for (const listener of listeners) listener();
}

/** Keeps and their undoing go to the engine in the order the editor made them: at once, or after the one still on its way. */
let outbox: Promise<unknown> = Promise.resolve();
let onTheWay = 0;
function toEngine(send: () => Promise<unknown>, failed: (error: unknown) => void) {
  const sending = trackSave(onTheWay ? outbox.then(send) : send()).catch(failed);
  onTheWay++;
  outbox = sending.finally(() => { onTheWay--; });
}
/** Whether a Keep or Unkeep write to the engine is still in flight. */
export const hasPendingKeptEdits = () => onTheWay > 0;
/** Resolves once in-flight Keep/Unkeep writes have reached the engine. */
export const whenKeptEditsSent = () => outbox;
/** Keeps taken back on this session, which the engine's record may still hold until it hears of it. */
const unkept = new Set<string>();
const unkeepSent = new Set<string>();
const failedUnkeeps = new Map<string, number>();

function sendUnkeeps(projectId: string, threadId: string, edits: Array<{ changeId: string; spot: number; recheck?: string }>, keys: readonly string[]) {
  if (!edits.length) return;
  // After any Keep of the same edits still on its way, so the engine hears them in the order the editor made them.
  toEngine(async () => {
    await api.unkeepEdits(projectId, { threadId, edits });
    const remove = new Set(keys);
    const cur = readUnkept(projectId, threadId);
    const remaining = new Set([...cur].filter(k => !remove.has(k)));
    if (remaining.size !== cur.size) storeUnkept(projectId, threadId, remaining);
    for (const k of keys) {
      failedUnkeeps.delete(sessionKey(projectId, threadId, k));
    }
  }, error => {
    appLog("review", "unkeep-send-failed", { project: projectId, thread: threadId, count: edits.length, name: errorName(error) }, { level: "warn" });
    for (const k of keys) {
      const sk = sessionKey(projectId, threadId, k);
      const tries = (failedUnkeeps.get(sk) ?? 0) + 1;
      failedUnkeeps.set(sk, tries);
      if (tries < SEND_TRIES) unkeepSent.delete(sk);
    }
  });
}

function sendKeeps(projectId: string, threadId: string, edits: KeepEditsRequest["edits"], version?: string) {
  if (!edits.length) return;
  for (const edit of edits) {
    const sk = sessionKey(projectId, threadId, reviewKey(edit));
    unkept.delete(sk);
    unkeepSent.delete(sk);
  }
  toEngine(() => api.keepEdits(projectId, { threadId, ...(version && { version }), edits }), error => {
    appLog("review", "keep-send-failed", { project: projectId, thread: threadId, count: edits.length, name: errorName(error) }, { level: "warn" });
    // A Keep that didn't reach the engine (it was restarting, or reconnecting) is sent on by the hook at the thread's
    // next update. A few times only: one the engine keeps refusing isn't asked for at every update.
    for (const edit of edits) {
      const key = sessionKey(projectId, threadId, reviewKey(edit));
      const tries = (failedSends.get(key) ?? 0) + 1;
      failedSends.set(key, tries);
      if (tries < SEND_TRIES) sent.delete(key);
    }
  });
}
/** How many times a Keep is sent before this session leaves it as the engine has it. */
const SEND_TRIES = 3;
const failedSends = new Map<string, number>();

if (typeof window !== "undefined") {
  window.addEventListener("scarlet:reconnected", () => {
    failedSends.clear();
    failedUnkeeps.clear();
    sent.clear();
    unkeepSent.clear();
    for (const listener of listeners) listener();
  });
}

/** What a Keep the engine recorded on a change reads as here (`reviewKey`). */
function engineKeys(thread: ReviewThread | undefined) {
  const keys = new Set<string>();
  const automatic = new Set<string>();
  if (!thread) return { keys, automatic };
  for (const change of [...thread.changes, ...thread.flagged ?? []]) {
    for (const kept of change.kept ?? []) {
      if (kept.threadId !== thread.id) continue;
      const key = reviewKey({ changeId: change.id, spot: kept.spot, recheck: kept.recheck });
      keys.add(key);
      if (kept.automatic) automatic.add(key);
    }
  }
  return { keys, automatic };
}

/** Keeps sent on this session, so a record the engine hasn't echoed yet isn't sent twice. */
const sent = new Set<string>();

export function useKeepState(projectId: string, thread: Thread | undefined) {
  const threadId = thread?.id;
  const local = useSyncExternalStore(subscribe, () => threadId ? read(projectId, threadId) : empty);
  const pendingUnkept = useSyncExternalStore(subscribe, () => threadId ? readUnkept(projectId, threadId) : empty);
  const { keys: rawEngine, automatic } = useMemo(() => engineKeys(thread), [thread]);
  const engine = useMemo(() => {
    const keys = new Set(rawEngine);
    if (!threadId) return keys;
    // A Keep taken back here counts no more, whatever the engine's record still says; once that lets go, it is forgotten.
    for (const key of [...unkept]) {
      const [project, id, ...rest] = key.split("/");
      if (project !== projectId || id !== threadId) continue;
      const own = rest.join("/");
      if (keys.has(own)) keys.delete(own); else unkept.delete(key);
    }
    for (const own of pendingUnkept) {
      if (keys.has(own)) keys.delete(own);
    }
    return keys;
    // Taking a Keep back changes this window's record, which is when the engine's has to be read again.
  }, [rawEngine, projectId, threadId, local, pendingUnkept]); // eslint-disable-line react-hooks/exhaustive-deps
  // A Keep made before the engine recorded them, or that didn't reach it, is sent on.
  useEffect(() => {
    if (!threadId) return;
    const missing = [...local].filter(key => (!engine.has(key) || automatic.has(key)) && !sent.has(sessionKey(projectId, threadId, key)));
    if (!missing.length) return;
    for (const key of missing) sent.add(sessionKey(projectId, threadId, key));
    sendKeeps(projectId, threadId, parseReviewKeys(missing));
  }, [projectId, threadId, local, engine, automatic]);
  // An Unkeep that didn't reach the engine before a disconnect or restart is retried until the engine drops it.
  useEffect(() => {
    if (!threadId || !pendingUnkept.size) return;
    const stillOnEngine = [...pendingUnkept].filter(key => rawEngine.has(key));
    if (stillOnEngine.length < pendingUnkept.size && thread) {
      storeUnkept(projectId, threadId, new Set(stillOnEngine));
    }
    const unsent = stillOnEngine.filter(key => !unkeepSent.has(sessionKey(projectId, threadId, key)));
    if (!unsent.length) return;
    for (const key of unsent) unkeepSent.add(sessionKey(projectId, threadId, key));
    sendUnkeeps(projectId, threadId, parseReviewKeys(unsent), unsent);
  }, [projectId, threadId, pendingUnkept, rawEngine, thread]);
  return useMemo(() => {
    const kept = engine.size ? new Set([...local, ...engine]) : local;
    // A programmatic Keep can finish work in the list. Only the editor clears red on the overview.
    const human = automatic.size ? new Set([...kept].filter(key => local.has(key) || !automatic.has(key))) : kept;
    return { kept, human };
  }, [local, engine, automatic]);
}

const empty: ReadonlySet<string> = new Set();
const subscriber = (to: Set<() => void>) => (listener: () => void) => {
  to.add(listener);
  return () => { to.delete(listener); };
};
const subscribe = subscriber(listeners);
