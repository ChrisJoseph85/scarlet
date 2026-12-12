import type { Task } from "@scarlet/shared";
import type { Project, Timeline } from "@scarlet/timeline";

/**
 * A task as a request answered it, unless the socket already has it further on. The engine tells the socket first, so
 * an answer that says "queued" can arrive after the task was claimed, and would put a running request back in line.
 */
export function upsertAnswered(tasks: Task[], task: Task): Task[] {
  const held = tasks.find(t => t.id === task.id);
  return held && task.state === "queued" && held.state !== "queued" && held.state !== "waiting_for_user" ? tasks : upsert(tasks, task);
}

export function upsert<T extends { id: string }>(list: T[], item: T): T[] {
  const i = list.findIndex((x) => x.id === item.id);
  if (i < 0) return [...list, item];
  const next = list.slice();
  next[i] = item;
  return next;
}

export function upsertEditingTasks(before: Task[], live: Task[], changed: Task[]): Task[] {
  const original = new Map(before.map(task => [task.id, task]));
  return changed.reduce((tasks, task) => {
    const current = tasks.find(item => item.id === task.id);
    // The socket can already have a later state, but the stop response can carry a new retry link.
    if (current && current !== original.get(task.id)) {
      return task.retryTaskId && !current.retryTaskId ? upsert(tasks, { ...current, retryTaskId: task.retryTaskId }) : tasks;
    }
    return upsert(tasks, task);
  }, live);
}

/** A fresh snapshot needn't replace the unchanged rows, or the whole list if none changed. */
export function reuseRows<T extends { id: string }>(previous: T[], incoming: T[]): T[] {
  if (previous === incoming) return previous;
  const byId = new Map(previous.map(row => [row.id, row]));
  const next = incoming.map(row => {
    const old = byId.get(row.id);
    return old && JSON.stringify(old) === JSON.stringify(row) ? old : row;
  });
  return next.length === previous.length && next.every((row, i) => row === previous[i]) ? previous : next;
}

export function mergeSinceLoad<T extends { id: string }>(snapshot: T[], base: T[], live: T[]): T[] {
  if (base === live) return snapshot;
  const before = new Map(base.map(item => [item.id, item]));
  const newer = new Map<string, T>();
  for (const item of live) {
    if (item !== before.get(item.id)) newer.set(item.id, item);
    before.delete(item.id);
  }
  // Any ids left in before were removed while the snapshot was being read.
  const result = snapshot.filter(item => !before.has(item.id)).map(item => {
    const update = newer.get(item.id);
    newer.delete(item.id);
    return update ?? item;
  });
  return [...result, ...newer.values()];
}

/** Project revisions order complete engine snapshots across the HTTP and realtime transports. */
function olderProject(incoming: Project, held: Project): boolean {
  return incoming.rowRevision !== undefined && held.rowRevision !== undefined && incoming.rowRevision < held.rowRevision;
}

/**
 * A version's content never changes, so a second read of the one on screen keeps the object the player was given.
 * A new object would reopen the playback stream and stop the video on a still.
 */
export function sameVersion(had: Timeline | null | undefined, read: Timeline | null): Timeline | null {
  return had && read && had.version === read.version && read.version !== "draft" ? had : read;
}

/** The waits before the store tries again to read the open project. After the last it stops trying. */
export const READ_AGAIN_AFTER_MS = [1000, 2000, 4000, 8000];

interface HeldProject {
  projectId: string;
  saved: Project;
  shown: Project;
  changed: number;
  rename?: { name: string };
}

/**
 * Show pending preferences and renames over the latest project snapshot.
 */
export function createHeldProjectController(modelWrites: ReadonlyMap<string, { choice: Project["chatModel"] }>) {
  let held: HeldProject | undefined;
  let clock = 0;

  const heldFor = (d: { id: string; project: Project }) => {
    // A project set from outside the store's actions starts again from what it shows.
    if (held?.projectId !== d.id || held.shown !== d.project) {
      held = { projectId: d.id, saved: d.project, shown: d.project, changed: 0 };
    }
    return held;
  };

  const showHeld = (h: HeldProject) => {
    let project = h.saved;
    if (h.rename) project = { ...project, name: h.rename.name };
    const pending = modelWrites.get(h.projectId);
    if (pending) project = { ...project, chatModel: pending.choice };
    return h.shown = project;
  };

  /**
   * Take a snapshot of the open project from the engine and return what to show, or nothing to keep what is shown.
   * An older one is left: by its revision, or, from an older engine that gives none, when it was read before the
   * snapshot held changed and is on the same head. `readAt`: when its read began, for a read that may have crossed
   * other changes. An event or an answer is current as it arrives.
   */
  const takeProject = (d: { id: string; project: Project }, incoming: Project, readAt = ++clock): Project | undefined => {
    const h = heldFor(d);
    if (olderProject(incoming, h.saved)) return undefined;
    const unordered = incoming.rowRevision === undefined || h.saved.rowRevision === undefined;
    if (unordered && h.changed > readAt && incoming.head === h.saved.head) return undefined;
    h.saved = incoming;
    h.changed = ++clock;
    return showHeld(h);
  };

  /** Replace the held snapshot on a fresh project load while keeping any pending rename. */
  const resetOnLoad = (id: string, project: Project, hasPrev: boolean): Project => {
    const kept = hasPrev && held?.projectId === id ? held : undefined;
    held = {
      projectId: id, saved: project, shown: project, changed: ++clock, rename: kept?.rename,
    };
    return showHeld(held);
  };

  return {
    tick: () => ++clock,
    heldFor,
    showHeld,
    takeProject,
    resetOnLoad,
  };
}
