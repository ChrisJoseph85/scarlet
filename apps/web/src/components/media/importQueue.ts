import { requireVideoTools } from "../../lib/videoTools";
import { create } from "zustand";
import { importLinkFilename, ScarletApiError, type ProjectSummary } from "@scarlet/shared";
import type { MediaAsset } from "@scarlet/timeline";
import { appLog } from "../../lib/appLog";
import { activeDevice, api, engineUnavailable, errorMessage } from "../../lib/client";
import { expandDroppedPaths } from "../../lib/expandMediaPaths";
import { canResumeFirstClip, matchAddedClip, resumeFirstClip, type FormatMatch } from "../../lib/firstClipFormat";
import { fileBaseName } from "../../lib/format";
import { changeFileSend } from "../../lib/linkedDevices";
import { addPendingImports, isLink, markImportStarted, pendingImports, projectsWithPendingImports, removePendingImport, removePendingImports, retryInterruptedImport, type PendingImport } from "../../lib/pendingImports";
import { importLocalFile } from "../../lib/upload";
import { useProjectStore } from "../../stores/project";

export interface ImportError {
  id: number;
  name: string;
  error: string;
}

let seq = 1;

export interface LocalImport {
  projectId: string;
  name: string;
  path: string;
  /** Its place among everything asked for since the queue was last empty, and how many that is: more can join while it waits. */
  position: number;
  total: number;
  checked?: number;
  cancelDownload?: () => void;
}

/**
 * What a source is called while it's added. A link's last part is its name when that reads as a file's, which is
 * how the engine names it; any other link, such as one to Google Drive, goes by the link itself.
 */
export function filename(source: string) {
  if (!isLink(source)) return fileBaseName(source);
  return importLinkFilename(source)?.name ?? source;
}

interface ProjectImports {
  items: ImportError[];
  localImport: LocalImport | null;
  pending: number;
  /** Imports ended since the queue was last empty. */
  ended: number;
}

const empty: ProjectImports = { items: [], localImport: null, pending: 0, ended: 0 };
const useImports = create<Record<string, ProjectImports>>(() => ({}));
const queues = new Map<string, Promise<void>>();
// A lost engine stops every batch queued for that project until a fresh read can resume it.
const disconnected = new Map<string, number>();
/** Imports this session is already working through, so reopening a project doesn't queue them twice. */
const queued = new Set<string>();
const queueKey = (projectId: string, source: string) => JSON.stringify([projectId, source]);

function update(projectId: string, change: (state: ProjectImports) => Partial<ProjectImports>) {
  useImports.setState(state => {
    const previous = state[projectId] ?? empty;
    const project = { ...previous, ...change(previous) };
    // The file being added counts every import waiting behind it, also a link or files added after it began: until
    // their turn that count is the only place Media shows them.
    if (project.localImport) project.localImport = { ...project.localImport, position: project.ended + 1, total: project.ended + project.pending };
    const next = { ...state };
    if (project.pending || project.items.length) next[projectId] = project;
    else delete next[projectId];
    return next;
  }, true);
}

function dismiss(projectId: string, id: number) {
  update(projectId, state => ({ items: state.items.filter(item => item.id !== id) }));
}

function reportErrors(projectId: string, entries: Array<{ name: string; error: string }>) {
  if (!entries.length) return;
  update(projectId, state => ({
    items: [...state.items, ...entries.map(({ name, error }) => ({ id: seq++, name, error }))],
  }));
}

/**
 * Hand local paths or links chosen inside a remote project to this computer's engine (`FileSends`) so they send in the
 * background with Pause/Cancel, speed, route, files-on-the-way announcements, and the full-screen sending view on a
 * fresh project — the same path as creating a project on another computer or dropping onto its card.
 */
async function sendRemotePaths(projectId: string, destination: string, paths: string[]) {
  const unique = [...new Set(paths)];
  if (!unique.length) return;
  addPendingImports(projectId, unique, false, destination);
  appLog("import", "remote-send", { project: projectId, count: unique.length, links: unique.filter(isLink).length });
  update(projectId, state => ({ pending: state.pending + unique.length }));
  try {
    await changeFileSend("POST", "", { destination, projectId, sources: unique });
    removePendingImports(projectId, unique);
  } catch (error) {
    if (!engineUnavailable(error)) {
      removePendingImports(projectId, unique);
      reportErrors(projectId, [{ name: unique.length === 1 ? filename(unique[0]!) : `${unique.length} files`, error: errorMessage(error) }]);
    }
  } finally {
    update(projectId, state => ({ pending: Math.max(0, state.pending - unique.length) }));
  }
}

/**
 * Each project's queue outlives its screen. Read one original at a time in selection order. `matchFormat` comes
 * with a new project's first files, which are remembered as such so a quit doesn't lose the match. The format
 * waits for all of them: a file stays saved after it arrives until the format is set, and one kept for another try
 * after the engine went away holds the format until a resume brings it in.
 */
export function enqueueImports(projectId: string, sources: string[], matchFormat?: FormatMatch) {
  if (!sources.length) return Promise.resolve();
  if (activeDevice) return sendRemotePaths(projectId, activeDevice, sources);
  const arrived = new Set<string>(), retrying: string[] = [];
  sources = sources.filter(source => {
    const key = queueKey(projectId, source);
    if (queued.has(key)) return false;
    queued.add(key);
    return true;
  });
  if (!sources.length) return queues.get(projectId) ?? Promise.resolve();
  // Files by path are remembered until each is in the project, so a quit picks up where it stopped.
  addPendingImports(projectId, sources, !!matchFormat);
  appLog("import", "queued", { project: projectId, count: sources.length, links: sources.filter(isLink).length, first: !!matchFormat });
  update(projectId, state => ({ pending: state.pending + sources.length }));
  // Reserve the batch before waiting so a project reopen or a second drop cannot enqueue it twice.
  const ready = requireVideoTools();
  const remaining = [...sources];
  const job = (queues.get(projectId) ?? Promise.resolve()).then(async () => {
    const proceed = await ready;
    while (remaining.length) {
      const source = remaining.shift()!;
      const id = seq++;
      const name = filename(source);
      const download = isLink(source) ? new AbortController() : undefined;
      let keepPending = proceed && disconnected.has(projectId);
      let expandedCount = 0;
      let wasDirectory = false;
      try {
        if (!proceed || keepPending) continue;
        // The engine leaves the format to the batch's match, or to another batch's still waiting.
        const deferFormat = !!matchFormat || pendingImports(projectId).some(i => i.setsFormat);
        const current: LocalImport = { projectId, name, path: source, position: 1, total: 1 };
        if (download) current.cancelDownload = () => {
          removePendingImport(projectId, source);
          download.abort();
        };
        update(projectId, () => ({ localImport: current }));
        const importId = markImportStarted(projectId, source);
        const media = await importLocalFile(projectId, source, checked => update(projectId, () => ({ localImport: { ...current, checked } })), importId, deferFormat, download?.signal);
        if (download) update(projectId, state => ({ localImport: state.localImport && {
          ...state.localImport, checked: 1, cancelDownload: undefined,
        } }));
        useProjectStore.getState().upsertMedia(projectId, media);
        matchFormat?.add(media);
        if (matchFormat) arrived.add(source);
      } catch (error) {
        if (download?.signal.aborted) continue;
        // If a folder path reached the import route directly (e.g. resumed from an older session), expand it in place.
        if (error instanceof ScarletApiError && error.code === "path_is_directory") {
          wasDirectory = true;
          try {
            const expanded = await expandDroppedPaths([source]);
            const fresh = expanded.files.filter(file => {
              if (file === source) return false;
              const key = queueKey(projectId, file);
              if (queued.has(key)) return false;
              queued.add(key);
              return true;
            });
            if (fresh.length) {
              addPendingImports(projectId, fresh, !!matchFormat);
              remaining.unshift(...fresh);
              expandedCount = fresh.length;
            } else if (expanded.emptyFolders.length) {
              reportErrors(projectId, [{ name, error: `No video files found in “${name}”.` }]);
            } else if (expanded.folders === 0) {
              reportErrors(projectId, [{ name, error: errorMessage(error) }]);
            }
          } catch (expandError) {
            reportErrors(projectId, [{ name, error: errorMessage(expandError) }]);
          }
          continue;
        }
        if (engineUnavailable(error)) {
          disconnected.set(projectId, id);
          keepPending = retryInterruptedImport(projectId, source);
        }
        if (keepPending) continue;
        if (!(error instanceof DOMException && error.name === "AbortError")) reportErrors(projectId, [{ name, error: errorMessage(error) }]);
      } finally {
        if (keepPending) retrying.push(source);
        // A first file that arrived stays saved until the format is set, so a quit before then still sets it.
        else if (!arrived.has(source)) removePendingImport(projectId, source);
        queued.delete(queueKey(projectId, source));
        update(projectId, state => {
          const nextPending = state.pending - 1 + expandedCount;
          return {
            pending: nextPending,
            ended: nextPending > 0 ? state.ended + (wasDirectory ? 0 : 1) : 0,
            localImport: null,
          };
        });
      }
    }
    if (!matchFormat || retrying.length) return;
    let keepArrived = false;
    try {
      await matchFormat.settle();
    } catch (error) {
      if (engineUnavailable(error) || pendingImports(projectId).some(i => i.setsFormat)) {
        keepArrived = true;
      } else {
        reportErrors(projectId, [{ name: "Project format", error: errorMessage(error) }]);
      }
    } finally {
      if (!keepArrived) removePendingImports(projectId, arrived, { keepUnsettledFormat: true });
    }
  }).finally(() => {
    if (queues.get(projectId) === job) queues.delete(projectId);
  });
  queues.set(projectId, job);
  return job;
}

/**
 * Carry on with the imports that were waiting or copying when Scarlet last closed. A file being copied that reached the
 * project just before the quit isn't added twice. A new project's first files still give it its format, so they
 * wait, still saved, until it is on screen to show whether it is still new.
 */
export function resumeImports(projectId: string, media: readonly MediaAsset[]) {
  disconnected.delete(projectId);
  // The read can come from the new engine before the old import rejects, or from the old engine
  // before it goes away. Only spend the retry once the engine answers after the failure.
  const running = queues.get(projectId);
  if (running) void running.then(async () => {
    const interrupted = disconnected.get(projectId);
    if (interrupted === undefined) return;
    const snapshot = await api.media(projectId).catch(() => undefined);
    if (snapshot && disconnected.get(projectId) === interrupted) return resumeImports(projectId, snapshot.media);
  });
  const waiting = pendingImports(projectId).filter(i => !queued.has(queueKey(projectId, i.source)) && (!i.setsFormat || canResumeFirstClip(projectId)));
  // Only a file whose copy had begun can already be in the project. One still waiting its turn is imported, also when
  // a file of the same name from another folder arrived meanwhile.
  const added = (i: PendingImport) => {
    if (i.started === false) return;
    if (i.importId) return media.find(m => m.importId === i.importId);
    // Older queues recorded only the filename and when the file was chosen. A link that arrived before its name was
    // decoded is named as its address spells it.
    const link = isLink(i.source) ? importLinkFilename(i.source) : undefined;
    const name = link?.name ?? filename(i.source);
    return media.find(m => (m.name === name || m.name === link?.encoded) && (m.provenance?.createdAt ?? "") >= i.at);
  };
  const matchFormat = waiting.some(i => i.setsFormat) ? resumeFirstClip(projectId) : undefined;
  const jobs: Promise<void>[] = [];
  const first: string[] = [], later: string[] = [], arrivedFirst: string[] = [], completed: string[] = [];
  let legacy = 0;
  for (const entry of waiting) {
    const asset = added(entry);
    if (asset && !entry.importId) legacy++;
    if (!asset) {
      (entry.setsFormat ? first : later).push(entry.source);
    } else if (entry.setsFormat && matchFormat) {
      // It is in the project and counts with the rest. It stays saved until the format is set: a second quit can
      // interrupt that last step even when the file itself has arrived.
      matchFormat.add(asset);
      queued.add(queueKey(projectId, entry.source));
      arrivedFirst.push(entry.source);
    } else {
      completed.push(entry.source);
    }
  }
  removePendingImports(projectId, completed);
  // Only a project's first files set its format. They were chosen before anything added later, so the saved order holds.
  if (waiting.length) appLog("import", "resume", { project: projectId, count: waiting.length, first: first.length,
    replay: first.length + later.length, matched: waiting.length - first.length - later.length, legacy });
  // With every first file already in, the format is set now; otherwise once the rest arrive.
  const firstJob = first.length || !matchFormat ? enqueueImports(projectId, first, matchFormat) : matchFormat.settle();
  jobs.push(firstJob.finally(() => {
    removePendingImports(projectId, arrivedFirst, { keepUnsettledFormat: true });
    for (const source of arrivedFirst) queued.delete(queueKey(projectId, source));
  }), enqueueImports(projectId, later));
  return Promise.all(jobs).then(() => undefined);
}

/**
 * Carry on the imports of every project, not only the one on screen: files dropped on a project's card, or left
 * copying when the editor moved to another project, would otherwise wait until that project happened to be opened.
 */
export async function resumeAllImports() {
  for (const projectId of projectsWithPendingImports()) {
    const entries = pendingImports(projectId);
    const byDest = new Map<string, string[]>();
    let hasLocal = false;
    for (const entry of entries) {
      if (entry.destination) {
        const list = byDest.get(entry.destination) ?? [];
        list.push(entry.source);
        byDest.set(entry.destination, list);
      } else {
        hasLocal = true;
      }
    }
    for (const [destination, sources] of byDest) {
      void sendRemotePaths(projectId, destination, sources);
    }
    if (!hasLocal) continue;
    // A project in the Trash can't be read. Its files wait, still saved, for it to be put back and opened.
    const read = await api.media(projectId).catch(() => undefined);
    if (read) void resumeImports(projectId, read.media);
  }
}

export function useImportCount(projectId: string) {
  return useImports(state => state[projectId]?.pending ?? 0);
}

/**
 * Add files to a project. While it is still new, its first video gives it its format, as files chosen with a new
 * project do. The project on screen is read from the store; a card passes its summary.
 */
export function useUploader(projectId: string, summary?: ProjectSummary) {
  const { items, localImport } = useImports(state => state[projectId] ?? empty);
  // Read as the files are added, so the match sees the project as it is then.
  const matchFormat = () => {
    const current = useProjectStore.getState().current;
    if (current?.id === projectId) return matchAddedClip(current.project, current.media.some(m => m.kind === "video"));
    // The poster is the project's first video. Older engines leave it out, so then any file counts.
    if (summary) return matchAddedClip(summary, summary.poster === undefined ? summary.mediaCount > 0 : !!summary.poster);
  };
  return {
    items, localImport,
    startPaths: async (paths: string[], opts?: { expand?: boolean }) => {
      if (!paths.length) return;
      if (opts?.expand === false) return enqueueImports(projectId, paths, matchFormat());
      try {
        const { files, emptyFolders } = await expandDroppedPaths(paths);
        reportErrors(projectId, emptyFolders.map(folder => ({ name: folder.name, error: `No video files found in “${folder.name}”.` })));
        if (files.length) await enqueueImports(projectId, files, matchFormat());
      } catch (error) {
        reportErrors(projectId, [{ name: filename(paths[0]!), error: errorMessage(error) }]);
      }
    },
    dismiss: (id: number) => dismiss(projectId, id),
  };
}
