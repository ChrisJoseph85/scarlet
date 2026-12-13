import { trackSave } from "../lib/pendingSaves";
import { create } from "zustand";
import { relocateBranchHistory, fullRenderContext, isAsideTask, isHandOff, isImageGenerate, isListenCheck, isProjectEditTask, ScarletApiError } from "@scarlet/shared";
import type {
  ApproveResponse,
  CreateNoteRequest,
  CreateTaskRequest,
  FullRenderKeys,
  Learning,
  AnswerOptions,
  ProjectSummary,
  Render,
  RenderRequest,
  ResourcePressure,
  RunChoice,
  SpeakerProgress,
  Task,
  TaskEvent,
  TrashedProject,
  UpdateProjectRequest,
  UsageTotals,
  VersionSummary,
  WsEvent,
} from "@scarlet/shared";
import type { AudioTrackSelection, Change, MediaAsset, Note, Project, Timeline } from "@scarlet/timeline";
import { activeDevice, api, errorMessage } from "../lib/client";
import { syncServerUnkept } from "../lib/keptEdits";
import { reportPlaybackRenderProgress } from "../lib/playbackProgress";
import { subscribeProject } from "../lib/realtime";
import { mergeTaskEvents } from "../lib/taskActivity";
import { failure, requestLog } from "../lib/requestLog";
import { createHeldProjectController, mergeSinceLoad, READ_AGAIN_AFTER_MS, reuseRows, sameVersion, upsert, upsertAnswered, upsertEditingTasks } from "./projectHelpers";
import { mergeFullRenders, playbackOnLoad, playbackOnMediaUpdate, selectHeadRender, selectRender } from "./projectPlayback";
import { moveUndoHistory } from "../lib/undo";
import { beginBranchCreate, beginBranchDelete, beginBranchRename, clearVersionPlaces, deleteVersionPlace, renameVersionPlace } from "./versionPlaces";
import { useUiStore } from "./ui";
import { onlineAgents, useHostsStore, type OnlineAgent } from "./hosts";
import { newProjectModel, useModelPreferences } from "./modelPicker";

export { selectHeadRender, selectRender };

type Status = "idle" | "loading" | "ready" | "error";

export interface ProjectData {
  playbackWindows?: boolean;
  /** Live pressure on the computer hosting this project, never restored from a saved tab. */
  resources?: ResourcePressure;
  id: string;
  project: Project;
  timeline: Timeline | null;
  media: MediaAsset[];
  changes: Change[];
  notes: Note[];
  /** Rules Scarlet picked up from requests here, each until the editor has approved or declined it and it is saved. */
  learnings?: Learning[];
  learningsStatus?: "loading" | "error";
  renders: Render[];
  fullRenderKeys?: FullRenderKeys;
  renderSettingsRevision?: number;
  sourcePreviewRevisions?: Record<string, number>;
  tasks: Task[];
  /** Hand-offs still at work: runs a request gave a kind of work to, on the model the editor chose for it in Task models. */
  handOffs?: Task[];
  taskEvents: Record<string, TaskEvent[]>;
  /** Token totals per task, across its runs. Tasks without a report are absent. */
  taskUsage?: Record<string, UsageTotals>;
  /** Live reports can arrive before the saved project totals or after a failed read. */
  taskUsageStatus?: "loading" | "error";
  speakerProgress?: Record<string, SpeakerProgress & { updatedAt?: number }>;
  taskEventScopes?: Record<string, "all" | "conversation">;
  versions?: VersionSummary[];
  branches?: Array<{ name: string; branchId?: string; head: string | null; settings?: Project["settings"] }>;
  historyRevision?: number;
  /** Identity of the last full project read, including the one following an engine reconnect. */
  loadRevision?: number;
  reviewStatus?: "loading" | "error";
  reviewError?: string;
  /**
   * The edit moved on and its timeline still couldn't be read after the store tried again by itself. The last timeline
   * that was read stays on screen meanwhile, and so does the conversation.
   */
  headError?: string;
}

interface ProjectState {
  list: ProjectSummary[];
  listStatus: Status;
  listError: string | null;
  /** `retry` is the editor asking again after a failure, which shows as loading. A refresh never does. */
  loadList(retry?: boolean): Promise<void>;
  createProject(body: { name: string; settings?: Partial<Project["settings"]> }): Promise<Project>;
  createSampleProject(): Promise<Project>;
  deleteProject(id: string): Promise<void>;

  current: ProjectData | null;
  trashedProject: TrashedProject | null;
  status: Status;
  error: string | null;
  errorStatus: number | null;
  errorCode: string | null;
  /** `tries` is the store's own: which try this is at reading the open project again, after a read of it failed. */
  load(id: string, tries?: number, tab?: { workspace?: ProjectData }): Promise<void>;
  loadLearnings(): Promise<void>;
  refreshHead(projectId?: string): Promise<void>;
  loadVersions(): Promise<void>;
  loadBranches(): Promise<void>;
  /** `from: null` starts a new version from the one open now, even before the project has a saved edit. */
  switchBranch(name: string, opts?: { from?: string | null; settings?: Partial<Project["settings"]> }): Promise<Project>;
  renameBranch(currentName: string, nextName: string): Promise<Project>;
  deleteBranch(name: string, expectedId?: string): Promise<Project>;
  applyEvent(ev: WsEvent): void;

  updateProject(body: UpdateProjectRequest, projectId?: string): Promise<void>;

  approve(changeId: string, spots?: number[], restoredCuts?: number[]): Promise<ApproveResponse | undefined>;
  historyEdit(version: string, action: "revert" | "restore"): Promise<void>;
  /** Put back what applied edits the editor rejected changed, on the engine. Answers with the version it made. */
  rejectEdits(threadId: string, head: string, edits: Parameters<typeof api.rejectEdits>[1]["edits"]): Promise<string>;
  /** Adjust an applied cut's edges directly on the engine. Answers with the version it made and whether the cut was removed whole. */
  adjustCut(threadId: string, head: string, cut: Parameters<typeof api.adjustCut>[1]["cut"], removed: Parameters<typeof api.adjustCut>[1]["removed"]): Promise<{ version: string; rejected: boolean }>;
  /** Adjust a non-cut applied edit's start/end edges directly on the engine (captions, overlays, zooms, dips, split edits). */
  adjustEdit(threadId: string, head: string, edit: Parameters<typeof api.adjustEdit>[1]["edit"], nextRange: Parameters<typeof api.adjustEdit>[1]["nextRange"]): Promise<{ version: string; rejected: boolean }>;
  /** Move one staged cut of a waiting dialogue pass directly, carrying over all other cuts and editor choices. */
  reviseStagedCut(changeId: string, index: number, body: Parameters<typeof api.reviseStagedCut>[2]): Promise<{ change: Change; index: number }>;
  revise(changeId: string, body: Parameters<typeof api.reviseChange>[1]): Promise<Task | undefined>;

  requestRender(body: Partial<RenderRequest>): Promise<Render>;
  ensureRender(renderId: string): Promise<void>;
  refreshFullRenders(): Promise<void>;

  createNote(projectId: string, body: CreateNoteRequest): Promise<{ note: Note; task?: Task }>;
  /** Take a note off: it stays in the project as dismissed, and Scarlet no longer reads it. */
  dismissNote(projectId: string, noteId: string): Promise<void>;

  /** Approve a rule for a skill. The save runs on the model chosen now. */
  approveLearning(learningId: string, skillId?: string, runWith?: RunChoice): Promise<void>;
  reviseLearning(learningId: string, rule: string): Promise<void>;
  declineLearning(learningId: string): Promise<void>;

  createTask(projectId: string, body: CreateTaskRequest): Promise<Task>;
  cancelTask(taskId: string, queuedOnly?: boolean): Promise<void>;
  stopEditing(projectId: string): Promise<void>;
  resumeEditing(projectId: string, runWith?: RunChoice): Promise<void>;
  /** Retry or resume a run. It runs on the model picked now. */
  retryTask(taskId: string, runWith?: RunChoice): Promise<void>;
  /** Finish a run that ended without its transcripts once they are ready, or stop waiting to. */
  continueWhenReady(taskId: string, on: boolean): Promise<void>;
  answerTask(taskId: string, text: string, skillIds?: string[], runWith?: RunChoice, options?: AnswerOptions): Promise<void>;
  /** Keep a queued request from starting while its words are changed, or let it go. */
  holdForRewording(taskId: string, on: boolean): Promise<void>;
  /** Change the words of a request still waiting its turn. */
  rewordTask(taskId: string, text: string, skillIds?: string[]): Promise<void>;
  /** Start a queued request without waiting for the editor's calls on a dialogue pass. */
  startBeforeCalls(taskId: string): Promise<void>;
  loadTaskEvents(taskId: string, scope?: "all" | "conversation"): Promise<void>;

  transcribe(mediaId: string): Promise<Task>;
  upsertMedia(projectId: string, media: MediaAsset): void;
  recheckMissingMedia(): Promise<void>;
  /** Take a file Scarlet couldn't read out of the project. The engine refuses one the video or its history uses. */
  removeMedia(mediaId: string): Promise<void>;
  relinkMedia(mediaId: string, path: string): Promise<void>;
  /** Choose which audio track (or all tracks mixed) Scarlet reads from a multi-track recording. */
  setMediaAudioTrack(mediaId: string, audioTrack: AudioTrackSelection): Promise<void>;
}

function currentAgents() {
  const { hosts, customOpenaiModels, customClaudeModels, customGeminiModels } = useHostsStore.getState();
  return onlineAgents(hosts, customOpenaiModels, customClaudeModels, customGeminiModels);
}

/** Read once when the editor creates the project. */
export function newProjectDefaults(agents: OnlineAgent[] = currentAgents()) {
  const chatModel = newProjectModel(useUiStore.getState().agent, agents, useModelPreferences.getState());
  return chatModel ? { chatModel } : {};
}

/** Work from can point at a different computer from the one whose models the library has loaded. */
export async function linkedProjectDefaults(client: Pick<typeof api, "hosts">) {
  const { defaultProjectModel } = useModelPreferences.getState();
  if (defaultProjectModel) return { chatModel: defaultProjectModel };
  // On a failed lookup, leave automatic selection to the workspace once the computer connects.
  const report = await client.hosts().catch(() => null);
  return newProjectDefaults(onlineAgents(report?.hosts ?? []));
}

/** Only the media list and workspace reads check disk. Clear just the flag on links untouched since that read began. */
function recoveredLinks(live: MediaAsset[], before: MediaAsset[], checked: MediaAsset[]) {
  const missing = new Set(before.filter(m => m.storage === "linked" && m.missing));
  if (!missing.size) return live;
  const found = new Map(checked.filter(m => m.storage === "linked" && !m.missing).map(m => [m.id, m.path]));
  const next = live.map(m => missing.has(m) && found.get(m.id) === m.path ? { ...m, missing: undefined } : m);
  return next.some((m, i) => m !== live[i]) ? next : live;
}

export const useProjectStore = create<ProjectState>((set, get, store) => {
  let renderLookup = 0;
  let projectLoad = 0;
  let listRevision = 0;
  let listRequest: { client: typeof api; job: Promise<void> } | undefined;
  const editingRequests = new Map<string, Promise<void>>();
  let opening: { id: string; device: string; events: WsEvent[]; imports: MediaAsset[] } | undefined;
  let resourceDevice: string | undefined;
  const eventLookups = new Map<string, Promise<void>>();
  /** The runs whose steps the open project's pages have asked for, each with the fullest read asked. */
  let askedEvents: { project: string; scopes: Record<string, "all" | "conversation"> } | undefined;
  let headLookup = 0;
  let mediaCheck = 0;
  /** The read of the open project's new working cut that is out, and the one more a burst of new ones asked for. */
  let headRead: { projectId: string; job: Promise<void>; again?: Promise<void> } | undefined;
  const modelWrites = new Map<string, { choice: Project["chatModel"]; request: ReturnType<typeof api.updateProject> }>();
  const heldProject = createHeldProjectController(modelWrites);
  const { heldFor, showHeld, takeProject } = heldProject;
  const renderLookups = new Set<string>();
  let versionLookup: Promise<void> | undefined;
  /** The store's one wait to read the open project again, and the project it is for. */
  let readAgain: { id: string; timer: ReturnType<typeof setTimeout> } | undefined;
  const dropReadAgain = () => {
    clearTimeout(readAgain?.timer);
    readAgain = undefined;
  };
  /** The store's one wait to read the open project's new timeline again, after a read of it failed. */
  let headAgain: { id: string; timer: ReturnType<typeof setTimeout> } | undefined;
  const dropHeadAgain = () => {
    clearTimeout(headAgain?.timer);
    headAgain = undefined;
  };
  // A synced folder can take seconds to become available after startup, even with Media closed.
  let mediaAgain: ReturnType<typeof setTimeout> | undefined;
  let mediaRead: { client: typeof api; check: number; stop: AbortController; job: Promise<void> } | undefined;
  const dropMediaChecks = () => {
    clearTimeout(mediaAgain);
    mediaAgain = undefined;
    mediaRead?.stop.abort();
    mediaRead = undefined;
  };
  const recheckOnOpen = (id: string, request: number, client: typeof api, tries = 0) => {
    const current = get().current;
    const wait = READ_AGAIN_AFTER_MS[tries];
    if (wait === undefined || request !== projectLoad || client !== api || current?.id !== id ||
        !current.media.some(m => m.storage === "linked" && m.missing)) return;
    mediaAgain = setTimeout(async () => {
      mediaAgain = undefined;
      if (request !== projectLoad || client !== api || get().current?.id !== id) return;
      await get().recheckMissingMedia();
      recheckOnOpen(id, request, client, tries + 1);
    }, wait);
  };
  // Each wait is the open project's own: it goes when the project is closed or another takes its place.
  store.subscribe(({ current }, previous) => {
    if (current?.id !== previous.current?.id) dropMediaChecks();
    if (readAgain && current?.id !== readAgain.id) dropReadAgain();
    if (headAgain && current?.id !== headAgain.id) dropHeadAgain();
    if (headRead && current?.id !== headRead.projectId) headRead = undefined;
    if (askedEvents && current?.id !== askedEvents.project) askedEvents = undefined;
  });
  const patch = (projectId: string, fn: (d: ProjectData) => Partial<ProjectData>) => {
    const cur = get().current;
    if (cur?.id === projectId) set({ current: { ...cur, ...fn(cur) } });
  };
  const updateMedia = (projectId: string, media: MediaAsset) => {
    const cur = get().current;
    if (cur?.id !== projectId) return;
    const update = playbackOnMediaUpdate(cur, media);
    patch(projectId, () => update);
    if (update.renderSettingsRevision !== undefined) void get().refreshFullRenders();
  };
  // A second pick is in effect immediately, but must reach the same computer after the first, even if it failed.
  const saveModel = async (projectId: string, body: UpdateProjectRequest) => {
    const client = api;
    const send = () => client.updateProject(projectId, body);
    const previous = modelWrites.get(projectId);
    const request = previous ? previous.request.then(send, send) : send();
    const choice = body.chatModel;
    modelWrites.set(projectId, { choice, request });
    patch(projectId, d => ({ project: showHeld(heldFor(d)) }));
    try {
      const { project } = await request;
      // Older engines accept an update but discard fields they don't understand.
      const saved = project.chatModel;
      if (saved?.agent !== choice?.agent || saved?.model !== choice?.model ||
        saved?.effort !== choice?.effort || saved?.serviceTier !== choice?.serviceTier) {
        throw new Error("Update Scarlet on the computer hosting this project to save its model.");
      }
      return { project };
    } finally {
      if (modelWrites.get(projectId)?.request === request) modelWrites.delete(projectId);
    }
  };
  const addToLibrary = (project: Project, mediaCount: number) => {
    listRevision++;
    const { id, name, settings, head, mediaPaused, createdAt, updatedAt } = project;
    const summary: ProjectSummary = { id, name, settings, head, mediaPaused, createdAt, updatedAt, mediaCount,
      poster: null, pendingChanges: 0, openNotes: 0 };
    set({ list: [summary, ...get().list.filter(p => p.id !== id)], listStatus: "ready" });
    return project;
  };
  const refreshListActivity = (projectId: string) => {
    // A Projects read may have counted activity from before the request changed it.
    if (listRequest || get().list.some(p => p.id === projectId)) {
      listRevision++;
      void get().loadList();
    }
  };
  const changeEditing = (projectId: string, send: () => Promise<{ project: Project; tasks: Task[] }>) => {
    // The socket can show Continue before the Stop response arrives. Keep the two actions in order.
    const previous = editingRequests.get(projectId);
    const update = async () => {
      const before = get().current?.id === projectId ? get().current!.tasks : [];
      const { project, tasks } = await send();
      patch(projectId, d => ({
        project: takeProject(d, project) ?? d.project,
        tasks: tasks.length ? upsertEditingTasks(before, d.tasks, tasks) : d.tasks,
      }));
      refreshListActivity(projectId);
    };
    const request = (previous ? previous.then(update, update) : update()).finally(() => {
      if (editingRequests.get(projectId) === request) editingRequests.delete(projectId);
    });
    editingRequests.set(projectId, request);
    return trackSave(request);
  };
  const replaceChange = (change: Change) => patch(change.projectId, d => {
    const changes = upsert(d.changes, change);
    const addedVersion = (d.versions || versionLookup) && d.changes.find(c => c.id === change.id)?.toVersion !== change.toVersion;
    if (!addedVersion) return { changes };
    versionLookup = undefined;
    return { changes, versions: undefined, historyRevision: (d.historyRevision ?? 0) + 1 };
  });
  /** Keep the task a request about it answers with, unless the socket already has it further on. */
  const taskAnswered = async (request: Promise<{ task: Task }>, event = "answered", fields?: Record<string, unknown>) => {
    const { task } = await logged(event, request, fields ?? {});
    patch(task.projectId, (d) => ({ tasks: upsertAnswered(d.tasks, task) }));
  };
  /** Keep a new note and the request it started. */
  const noteCreated = (projectId: string, res: { note: Note; task?: Task }) => {
    if (res.task && isProjectEditTask(res.task) && res.task.createdBy.type === "human" && !res.task.context.sample) {
      useUiStore.getState().recordEditorRequest();
    }
    patch(projectId, (d) => ({ notes: upsert(d.notes, res.note), tasks: res.task ? upsertAnswered(d.tasks, res.task) : d.tasks }));
    return res;
  };
  /**
   * A call to the engine about a request, in the app log as what it made (`created task=…`) or why it failed. The
   * `[api]` line names the route; this one names the request, so the two read together.
   */
  const logged = async <T extends { task?: { id: string } }>(event: string, call: Promise<T>, fields: Record<string, unknown>) => {
    try {
      const result = await trackSave(call);
      requestLog(event, { ...fields, task: result.task?.id ?? fields.task });
      return result;
    } catch (error) {
      requestLog(`${event}-failed`, { ...fields, ...failure(error) }, "warn");
      throw error;
    }
  };
  /** Show the working cut an edit of the history made. The list of versions it changed is read again when next asked for. */
  const showRewritten = (projectId: string, project: Project) => patch(projectId, d => {
    const shown = takeProject(d, project);
    return shown ? { project: shown, versions: undefined } : {};
  });
  /**
   * Show the timeline an undo or a rejection came back with. It is the new working cut's own, so nothing is read again
   * and no read already on its way replaces it. Says whether it was shown: an older engine sends none.
   */
  const showReturnedTimeline = (projectId: string, timeline: Timeline | undefined) => {
    const cur = get().current;
    if (!timeline || cur?.id !== projectId || cur.project.head !== timeline.version) return false;
    ++headLookup;
    dropHeadAgain();
    versionLookup = undefined;
    patch(projectId, d => ({ timeline: sameVersion(d.timeline, timeline), versions: undefined,
      historyRevision: (d.historyRevision ?? 0) + 1, headError: undefined }));
    return true;
  };
  /** Send a change to one of the open project's learnings, and keep the learning as the engine answers. */
  const learningChanged = async (send: (projectId: string) => Promise<{ learning: Learning }>) => {
    const projectId = get().current?.id;
    if (!projectId) return;
    const { learning } = await trackSave(send(projectId));
    patch(projectId, (d) => ({ learnings: upsert(d.learnings ?? [], learning) }));
  };
  /** Read the open project's working cut and its timeline anew, after the head moved. */
  const readHead = async (projectId: string) => {
    const before = get().current;
    if (before?.id !== projectId) return;
    heldFor(before);
    const readAt = heldProject.tick();
    const request = ++headLookup;
    const epoch = projectLoad;
    const client = api;
    const check = ++mediaCheck;
    const detail = await client.workspace(projectId);
    if (client !== api || request !== headLookup || epoch !== projectLoad || get().current?.id !== projectId) return;
    versionLookup = undefined;
    dropHeadAgain();
    patch(projectId, d => {
      const h = heldFor(d);
      const project = takeProject(d, detail.project, readAt);
      return { ...(project && { project }),
        ...(project && check === mediaCheck && { media: recoveredLinks(d.media, before.media, detail.project.media) }),
        ...(detail.project.head === h.saved.head && {
          timeline: sameVersion(d.timeline, detail.timeline), versions: undefined,
          historyRevision: (d.historyRevision ?? 0) + 1, headError: undefined,
        }) };
    });
  };
  /**
   * The edit moved to `head` and its timeline couldn't be read. One failed read mustn't take the conversation and the
   * video off screen: the last timeline that was read stays, as it does while any new one is on its way, and the store
   * reads the new one again by itself, a few times. Only a read that keeps failing is said, beside the conversation.
   */
  const headUnread = (projectId: string, head: string | null | undefined, tries = 0) => (err: unknown) => {
    const cur = get().current;
    if (cur?.id !== projectId || cur.project.head !== head || cur.timeline?.version === head) return;
    const wait = READ_AGAIN_AFTER_MS[tries];
    if (wait === undefined) {
      patch(projectId, () => ({ headError: `Couldn’t load the updated timeline: ${errorMessage(err)}` }));
      return;
    }
    dropHeadAgain();
    headAgain = { id: projectId, timer: setTimeout(() => {
      headAgain = undefined;
      const now = get().current;
      if (now?.id === projectId && now.project.head === head) void get().refreshHead(projectId).catch(headUnread(projectId, head, tries + 1));
    }, wait) };
  };
  // Snapshot before calling the client. The demo can mutate the project it was given.
  const branchSnapshot = ({ id, project }: ProjectData) => ({
    id, head: project.head, settings: JSON.stringify(project.settings),
  });
  // Switching mixes and deleting one both select a working cut. The library keeps its order.
  const showBranch = (before: ReturnType<typeof branchSnapshot>, project: Project) => {
    showRewritten(before.id, project);
    const list = get().list, was = list.find(p => p.id === before.id);
    if (was) {
      const saved = { ...was, head: project.head, settings: project.settings, updatedAt: project.updatedAt };
      set({ list: list.map(p => p === was ? saved : p) });
    }
    void get().loadBranches().catch(() => {});
    if (project.head !== before.head) return get().refreshHead(before.id).catch(headUnread(before.id, project.head));
    if (JSON.stringify(project.settings) !== before.settings) void get().refreshFullRenders();
  };
  // An undo, rejection or edge move was saved. Use the returned timeline when available, otherwise
  // retry the read independently of the save so a failed refresh never rolls back the edit.
  const showEdit = (id: string, { project, change, timeline }: { project: Project; change: Change; timeline?: Timeline }) => {
    replaceChange(change);
    showRewritten(id, project);
    if (!showReturnedTimeline(id, timeline)) return get().refreshHead(id).catch(headUnread(id, get().current?.project.head));
  };
  const saveAdjustment = async (id: string, request: Promise<{ project: Project; change: Change }>) => {
    const { project, change } = await trackSave(request);
    const refresh = showEdit(id, { project, change });
    // A drag can continue before the new timeline arrives. Pulling the edge to zero closes the edit.
    if (change.rejects) await refresh;
    return { version: change.appliedVersion ?? change.toVersion, rejected: !!change.rejects };
  };
  /**
   * Reading the open project anew failed, and nothing on screen says so or offers Retry. Until it is read, what Scarlet
   * did while the socket was down is missing and a run that finished reads as working, so the store tries again by
   * itself, a few times and no more.
   */
  const readAgainLater = (id: string, request: number, tries: number) => {
    const cur = get().current;
    const wait = READ_AGAIN_AFTER_MS[tries];
    if (request !== projectLoad || cur?.id !== id || cur.reviewStatus || wait === undefined) return;
    dropReadAgain();
    readAgain = { id, timer: setTimeout(() => {
      readAgain = undefined;
      if (request === projectLoad && get().current?.id === id) void get().load(id, tries + 1);
    }, wait) };
  };

  return {
    list: [],
    listStatus: "idle",
    listError: null,
    loadList(retry = false) {
      // Only the first load, or one the editor asked for, shows as loading. A refresh of an empty library leaves
      // its first-project guide in place instead of swapping it for a spinner every ten seconds.
      if (!get().list.length && (get().listStatus === "idle" || retry)) set({ listStatus: "loading" });
      if (listRequest?.client === api) return listRequest.job;
      const revision = listRevision;
      const client = api;
      const job = client.projects().then(({ projects }) => {
        if (client !== api || revision !== listRevision) return;
        // A single active project can change on every poll and move to the top.
        // Keep the other summaries so their cards can stay as they are.
        const state = get();
        const list = reuseRows(state.list, projects);
        if (state.listStatus === "ready" && !state.listError && list === state.list) return;
        set({ list, listStatus: "ready", listError: null });
      }).catch(err => {
        if (client === api && revision === listRevision) set({ listStatus: "error", listError: errorMessage(err) });
      }).finally(() => {
        if (listRequest?.job !== job) return;
        listRequest = undefined;
        if (client === api && revision !== listRevision) return get().loadList();
      });
      listRequest = { client, job };
      return job;
    },
    async createProject(body) {
      const { project } = await trackSave(api.createProject({ ...body, ...newProjectDefaults() }));
      return addToLibrary(project, 0);
    },
    async createSampleProject() {
      const { project } = await trackSave(api.createSampleProject(newProjectDefaults()));
      return addToLibrary(project, project.media.length);
    },
    async deleteProject(id) {
      await trackSave(api.deleteProject(id));
      listRevision++;
      set({ list: get().list.filter((p) => p.id !== id) });
      clearVersionPlaces(id);
      if (get().current?.id === id) set({ current: null, status: "idle" });
    },

    current: null,
    trashedProject: null,
    status: "idle",
    error: null,
    errorStatus: null,
    errorCode: null,
    async load(id, tries = 0, tab) {
      // Whatever reads a project takes over from a wait to read one again, or to read its timeline again.
      dropReadAgain();
      dropHeadAgain();
      dropMediaChecks();
      // A read of the working cut that is out was asked before this one: its answer is dropped, so none waits on it.
      headRead = undefined;
      const request = ++projectLoad;
      const current = get().current;
      const same = current?.id === id;
      if (current?.resources && resourceDevice !== activeDevice) patch(current.id, () => ({ resources: undefined }));
      const restored = !same && tab?.workspace?.id === id ? tab.workspace : undefined;
      const readAt = heldProject.tick();
      if (!same) {
        // Restore the entire tab together. A first visit still holds the outgoing editor inert.
        versionLookup = undefined;
        set({ status: restored ? "ready" : "loading", error: null, errorStatus: null, errorCode: null,
          current: restored ? { ...restored, resources: undefined, loadRevision: request } : tab ? get().current : null, trashedProject: null });
      }
      // A second read can reuse the first subscription. Its pressure report is not in the workspace response.
      const events: WsEvent[] = opening?.id === id && opening.device === activeDevice
        ? opening.events.filter(e => e.type === "project.resources") : [];
      const pending = { id, device: activeDevice, events, imports: [] as MediaAsset[] };
      opening = pending;
      // What arrived while the project was being read is applied on top of the read.
      const replayPending = () => {
        for (const event of pending.events) get().applyEvent(event);
        for (const asset of pending.imports) get().upsertMedia(id, asset);
      };
      try {
        // Another try at a failed read follows nothing: the project is followed already, and one the editor has
        // left meanwhile stays left.
        const subscribed = tries ? undefined : subscribeProject(id);
        if (subscribed) await subscribed;
        if (request !== projectLoad) return;
        const client = api;
        const history = () => Promise.all([client.changes(id), client.notes(id), client.tasks(id, undefined, "conversation")]);
        // Fetch the new tab's rail alongside its cut. Both reads follow the subscription so no edits are missed.
        const workspace = client.workspace(id);
        // The engine checks both the file and its inputs. Verify an open movie alongside the
        // workspace so a reconnect never swaps it for a stream just to put the same file back.
        const before = same ? get().current : null;
        const movie = selectHeadRender(before);
        const check = movie?.state === "done" ? {
          movieId: movie.id, keys: before?.fullRenderKeys,
          read: client.renders(id, { kind: "full", version: "head" }).catch(() => undefined),
        } : undefined;
        const earlyHistory = tab ? history() : undefined;
        // A failed or superseded workspace can leave this promise without an await below.
        void earlyHistory?.catch(() => {});
        const detail = await workspace;
        const checked = check && check.keys?.context === fullRenderContext(detail.project) ? await check.read : undefined;
        if (request !== projectLoad || client !== api) return;
        versionLookup = undefined;
        const prev = same || restored ? get().current : null;
        const needsHistory = !prev || !!prev.reviewStatus;
        // Both a restored tab and a reconnect leave the editor usable during the read.
        const project = prev && (restored || prev.project !== before?.project) ? takeProject(prev, detail.project, readAt) ?? prev.project
          : heldProject.resetOnLoad(id, detail.project, !!prev);
        const timeline = project.head === detail.project.head ? sameVersion(prev?.timeline, detail.timeline) : prev?.timeline ?? null;
        const playback = playbackOnLoad(prev, { id, project, media: detail.project.media }, { restored, before },
          check && { movieId: check.movieId, keys: check.keys, result: checked });
        set({
          status: "ready", error: null, errorStatus: null, errorCode: null,
          current: {
            id, project, timeline, ...playback, playbackWindows: detail.playbackWindows, resources: prev?.resources,
            changes: prev?.changes ?? [], notes: prev?.notes ?? [], learnings: prev?.learnings, tasks: prev?.tasks ?? [],
            learningsStatus: prev?.learnings ? undefined : "loading",
            // Keep the hand-off links with the held totals so a reconnect never counts a child twice.
            handOffs: prev?.handOffs, taskUsage: prev?.taskUsage,
            taskUsageStatus: prev?.taskUsage ? prev.taskUsageStatus : "loading",
            taskEvents: prev?.taskEvents ?? {}, loadRevision: request, historyRevision: (prev?.historyRevision ?? 0) + 1, reviewStatus: needsHistory ? "loading" : undefined,
          },
        });
        const atOpen = get().current!;
        opening = undefined;
        replayPending();
        recheckOnOpen(id, request, client);

        // Token counts are secondary: a failed read leaves them out without blocking the edit history.
        void api.projectUsage(id, "task").then(usage => {
          if (request !== projectLoad) return;
          const loaded = Object.fromEntries(usage.groups.flatMap(({ key, ...totals }) => key ? [[key, totals]] : []));
          // A total only climbs: whichever of the read and the one held (kept from before, or pushed by the socket since) is larger is newer.
          patch(id, d => {
            const taskUsage = { ...loaded };
            for (const [key, held] of Object.entries(d.taskUsage ?? {})) {
              const saved = taskUsage[key];
              if (!saved || held.totalTokens > saved.totalTokens || (held.totalTokens === saved.totalTokens &&
                (held.estimatedApiCostUsd != null || saved.estimatedApiCostUsd == null))) taskUsage[key] = held;
            }
            return { taskUsage, taskUsageStatus: undefined };
          });
        }, () => {
          if (request === projectLoad) patch(id, () => ({ taskUsageStatus: "error" }));
        });

        void get().loadLearnings();

        void Promise.resolve(api.branches?.(id)).then(res => {
          if (request !== projectLoad || !res) return;
          patch(id, () => ({ branches: res.branches }));
        }, () => undefined);

        // Make the monitor usable before reading older requests and decisions.
        // Snapshot-time edits arriving from the socket or the editor take precedence.
        const base = restored ?? (earlyHistory ? atOpen : get().current!);
        try {
          const [changes, notes, tasks] = await (earlyHistory ?? history());
          if (request !== projectLoad) return;
          patch(id, d => {
            const taskEvents = { ...d.taskEvents };
            const taskEventScopes = { ...d.taskEventScopes };
            for (const [taskId, events] of Object.entries(tasks.conversation ?? {})) {
              if (taskEventScopes[taskId] === "all") continue;
              taskEvents[taskId] = mergeTaskEvents(events, taskEvents[taskId] ?? []);
              taskEventScopes[taskId] = "conversation";
            }
            return {
              changes: mergeSinceLoad(changes.changes, base.changes, d.changes),
              notes: mergeSinceLoad(notes.notes, base.notes, d.notes),
              tasks: mergeSinceLoad(tasks.tasks, base.tasks, d.tasks),
              ...(tasks.handOffs && { handOffs: mergeSinceLoad(tasks.handOffs, base.handOffs ?? [], d.handOffs ?? []) }),
              taskEvents, taskEventScopes,
              reviewStatus: undefined, reviewError: undefined,
            };
          });
        } catch (error) {
          if (request === projectLoad) patch(id, () => ({ reviewStatus: needsHistory ? "error" : undefined, reviewError: errorMessage(error) }));
          readAgainLater(id, request, tries);
        }
        // A reload follows a reconnect. Whatever Scarlet did while the socket was down is in no event the window got,
        // and a read of a run's steps that was out when the reload began is dropped, so each run's steps the pages
        // asked for are read again.
        if (request !== projectLoad || (!same && !restored) || askedEvents?.project !== id) return;
        for (const [taskId, scope] of Object.entries(askedEvents.scopes)) void get().loadTaskEvents(taskId, scope).catch(() => undefined);
      } catch (err) {
        if (request !== projectLoad) return;
        opening = undefined;
        let trashedProject: TrashedProject | null = null;
        if (err instanceof ScarletApiError && err.status === 404) {
          const trash = await api.trash().catch(() => null);
          if (request !== projectLoad) return;
          trashedProject = trash?.projects.find((project) => project.id === id) ?? null;
        }
        const message = errorMessage(err);
        const errorStatus = err instanceof ScarletApiError ? err.status : null;
        const errorCode = err instanceof ScarletApiError ? err.code : null;
        set({ status: "error", error: message, errorStatus, errorCode, trashedProject, current: trashedProject || !same ? null : get().current });
        if (!trashedProject && get().current?.id === id) {
          replayPending();
          patch(id, d => ({ reviewStatus: d.reviewStatus ? "error" : undefined, reviewError: message }));
          readAgainLater(id, request, tries);
        }
      }
    },
    async loadLearnings() {
      const current = get().current;
      if (!current) return;
      const { id } = current;
      const request = projectLoad;
      if (!current.learnings && current.learningsStatus !== "loading") patch(id, () => ({ learningsStatus: "loading" }));
      try {
        const { learnings } = await api.learnings(id);
        if (request !== projectLoad) return;
        // A reconnect can remove saved rules. Only keep local changes that arrived during this read.
        patch(id, d => ({ learnings: mergeSinceLoad(learnings, current.learnings ?? [], d.learnings ?? []), learningsStatus: undefined }));
      } catch {
        if (request === projectLoad) patch(id, d => ({ learningsStatus: d.learnings ? undefined : "error" }));
      }
    },
    async refreshHead(projectId = get().current?.id) {
      if (!projectId || get().current?.id !== projectId) return;
      // One read at a time. A burst of new working cuts while one is out reads once more after it, and every caller
      // in the burst waits for that read: it began after what each of them saw.
      const out = headRead?.projectId === projectId ? headRead : undefined;
      if (out) return out.again ??= out.job.catch(() => undefined).then(() => {
        if (headRead === out) headRead = undefined;
        return get().refreshHead(projectId);
      });
      const read = { projectId, job: readHead(projectId) } as NonNullable<typeof headRead>;
      headRead = read;
      try {
        await read.job;
      } finally {
        if (headRead === read && !read.again) headRead = undefined;
      }
    },
    async loadVersions() {
      const cur = get().current;
      if (!cur || cur.versions) return;
      if (versionLookup) return versionLookup;
      const request = api.versions(cur.id).then(({ versions }) => {
        if (versionLookup === request && get().current?.project.head === cur.project.head) patch(cur.id, () => ({ versions }));
      }).finally(() => { if (versionLookup === request) versionLookup = undefined; });
      versionLookup = request;
      return request;
    },
    applyEvent(ev) {
      if (opening && "projectId" in ev && opening.id === ev.projectId) {
        opening.events.push(ev);
        return;
      }
      const cur = get().current;
      if (ev.type === "render.settings.updated") {
        if (cur) patch(cur.id, d => ({ renderSettingsRevision: (d.renderSettingsRevision ?? 0) + 1 }));
        void get().refreshFullRenders();
        return;
      }
      if (!("projectId" in ev) || !cur || ev.projectId !== cur.id) return;
      switch (ev.type) {
        case "project.resources": {
          const resources = ev.resources.disk || ev.resources.memory ? ev.resources : undefined;
          resourceDevice = activeDevice;
          if (resources || cur.resources) patch(cur.id, () => ({ resources }));
          break;
        }
        case "project.updated": {
          const project = takeProject(cur, ev.project);
          if (!project) break;
          const headChanged = project.head !== cur.project.head;
          const settingsChanged = JSON.stringify(project.settings) !== JSON.stringify(cur.project.settings);
          const branchChanged = (project.branch ?? "main") !== (cur.project.branch ?? "main");
          patch(cur.id, () => ({ project }));
          if (branchChanged || settingsChanged) void get().loadBranches().catch(() => {});
          if (headChanged) void get().refreshHead(cur.id).catch(headUnread(cur.id, ev.project.head));
          else if (settingsChanged) void get().refreshFullRenders();
          break;
        }
        case "branch.historyMoved": {
          // Archive keys are outside the 80-character mix-name limit. A retired mix has nothing left to undo here.
          // An archive event with no branchId comes from retiring leftover pre-identity history; never touch a live mix.
          const archiving = ev.to.length > 80;
          const onlyUnscoped = archiving && !ev.branchId;
          moveUndoHistory(cur.id, ev.from, archiving ? undefined : ev.to, ev.branchId, { onlyUnscoped });
          patch(cur.id, d => relocateBranchHistory(d, cur.id, ev.from, ev.to, ev.branchId, { onlyUnscoped }));
          if (cur.reviewStatus === "loading") void get().load(cur.id);
          break;
        }
        case "branches.updated":
          patch(cur.id, () => ({ branches: ev.branches }));
          break;
        case "media.updated":
          updateMedia(cur.id, ev.media);
          break;
        case "media.removed":
          patch(cur.id, d => ({ media: d.media.filter(m => m.id !== ev.mediaId) }));
          break;
        case "media.previewReady":
          patch(cur.id, d => ({ sourcePreviewRevisions: { ...d.sourcePreviewRevisions,
            [ev.mediaId]: (d.sourcePreviewRevisions?.[ev.mediaId] ?? 0) + 1 } }));
          break;
        case "media.speakerProgress":
          patch(cur.id, d => ({ speakerProgress: Object.fromEntries(Object.entries(ev.active).map(([id, progress]) => {
            const last = d.speakerProgress?.[id];
            return [id, last?.phase === progress.phase && last.percent === progress.percent ? last : { ...progress, updatedAt: Date.now() }];
          })) }));
          break;
        case "change.updated": {
          const prev = cur.changes.find(c => c.id === ev.change.id);
          syncServerUnkept(cur.id, prev, ev.change);
          replaceChange(ev.change);
          break;
        }
        case "note.updated":
          patch(cur.id, (d) => ({ notes: upsert(d.notes, ev.note) }));
          break;
        case "learning.updated":
          patch(cur.id, (d) => ({ learnings: upsert(d.learnings ?? [], ev.learning) }));
          break;
        case "render.updated":
          // Keep segmented playback progress out of `cur.renders` (avoids workspace churn) while feeding the player's progress bar.
          if (ev.render.kind === "playback") {
            reportPlaybackRenderProgress(ev.render);
            break;
          }
          patch(cur.id, (d) => ({ renders: upsert(d.renders, ev.render) }));
          break;
        case "task.updated":
          // A hand-off or hearing/vision/image helper isn't part of the conversation either, but its row in Working says which helper runs it.
          if (isHandOff(ev.task) || isListenCheck(ev.task) || isImageGenerate(ev.task)) { const handOff = ev.task; patch(cur.id, (d) => ({ handOffs: upsert(d.handOffs ?? [], handOff) })); break; }
          // A skill edit or a learning check runs from a project without being part of its conversation.
          if (isAsideTask(ev.task)) break;
          patch(cur.id, (d) => ({ tasks: upsert(d.tasks, ev.task) }));
          break;
        case "task.usage":
          patch(cur.id, (d) => ({ taskUsage: { ...d.taskUsage, [ev.taskId]: ev.usage } }));
          break;
        case "task.event": {
          const previous = cur.taskEvents[ev.taskId] ?? [];
          if (ev.event.id && previous.some((event) => event.id === ev.event.id)) break;
          const last = previous.at(-1);
          const events = ev.event.at && last?.at && Date.parse(ev.event.at) < Date.parse(last.at)
            ? mergeTaskEvents(previous, [ev.event])
            : [...previous, ev.event];
          patch(cur.id, (d) => ({ taskEvents: { ...d.taskEvents, [ev.taskId]: events } }));
          break;
        }
        default:
          break;
      }
    },

    async updateProject(body, projectId = get().current?.id) {
      if (!projectId) return;
      const cur = get().current;
      const before = cur?.id === projectId ? cur.project : undefined;
      const name = body.name;
      const rename = before && name && name !== before.name ? { name } : undefined;
      if (rename) patch(projectId, d => {
        const h = heldFor(d);
        h.rename = rename;
        return { project: showHeld(h) };
      });
      try {
        const { project } = await trackSave(body.chatModel === undefined ? api.updateProject(projectId, body) : saveModel(projectId, body));
        listRevision++;
        let savedProject = project, stale = false, heldHead: string | null | undefined;
        patch(projectId, d => {
          const h = heldFor(d);
          heldHead = h.saved.head;
          if (h.rename === rename) h.rename = undefined;
          const shown = takeProject(d, project);
          stale = !shown;
          savedProject = h.saved;
          return { project: shown ?? showHeld(h) };
        });
        // The answer can be older than a head the socket brought meanwhile: when the two disagree, the engine says which is
        // current. A read that fails is tried again, as after an undo.
        if (!stale && heldHead !== undefined && heldHead !== project.head) {
          void get().refreshHead(projectId).catch(headUnread(projectId, get().current?.project.head));
        }
        // The library lists the latest edit first. A project whose video changed moves there now, not when the list is
        // next read. One that was renamed, archived or paused wasn't edited: its time and its place stay.
        const list = get().list, was = list.find(p => p.id === projectId);
        if (was) {
          const saved = { ...was, name: savedProject.name, archived: savedProject.archived, mediaPaused: savedProject.mediaPaused,
            updatedAt: savedProject.updatedAt, settings: savedProject.settings };
          set({ list: saved.updatedAt === was.updatedAt ? list.map(p => p === was ? saved : p) : [saved, ...list.filter(p => p !== was)] });
        }
        if (body.settings && get().current?.id === projectId) void get().loadBranches().catch(() => {});
      } catch (err) {
        // A timeline or settings update can arrive during the request. Drop only the failed optimistic changes.
        if (rename || body.chatModel !== undefined) patch(projectId, d => {
          const h = heldFor(d);
          if (h.rename === rename) h.rename = undefined;
          return { project: showHeld(h) };
        });
        throw err;
      }
    },

    async approve(changeId, spots, restoredCuts) {
      const cur = get().current;
      const prev = cur?.changes.find((c) => c.id === changeId);
      if (!cur || !prev) return undefined;
      const optimistic = restoredCuts ? undefined : { ...prev, state: "approved" as const };
      if (optimistic) replaceChange(optimistic);
      const res = await trackSave(api.approveChange(changeId, spots, restoredCuts)).catch(err => {
        if (optimistic && get().current?.changes.includes(optimistic)) replaceChange(prev);
        throw err;
      });
      if (get().current?.id !== cur.id) return res;
      replaceChange(res.change);
      if (res.task) patch(cur.id, (d) => ({ tasks: upsertAnswered(d.tasks, res.task!) }));
      patch(cur.id, d => {
        const project = takeProject(d, res.project);
        return project ? { project } : {};
      });
      const head = get().current?.project.head;
      await get().refreshHead(cur.id).catch(headUnread(cur.id, head));
      return res;
    },
    async loadBranches() {
      const cur = get().current;
      if (!cur || !api.branches) return;
      const { branches } = await api.branches(cur.id);
      patch(cur.id, () => ({ branches }));
    },
    async switchBranch(name, opts) {
      const cur = get().current;
      if (!cur) throw new Error("No project is open.");
      const before = branchSnapshot(cur);
      const endCreate = opts?.from !== undefined ? beginBranchCreate(cur.id, name.trim()) : undefined;
      try {
        const { project } = await trackSave(api.switchBranch(cur.id, name, cur.project.head ?? null, cur.project.branch ?? "main", opts?.from, opts?.settings));
        const refresh = showBranch(before, project);
        if (refresh) await refresh;
        return project;
      } finally {
        endCreate?.();
      }
    },
    async renameBranch(currentName, nextName) {
      const cur = get().current;
      if (!cur) throw new Error("No project is open.");
      const trimmed = nextName.trim();
      const endRename = beginBranchRename(cur.id, currentName, trimmed);
      try {
        const { project } = await trackSave(api.renameBranch(cur.id, currentName, nextName));
        renameVersionPlace(cur.id, currentName, trimmed);
        const branchId = currentName === cur.project.branch ? cur.project.branchId : cur.branches?.find(b => b.name === currentName)?.branchId;
        moveUndoHistory(cur.id, currentName, trimmed, branchId);
        showRewritten(cur.id, project);
        const renamed = relocateBranchHistory(cur, cur.id, currentName, trimmed, branchId);
        patch(cur.id, d => ({
          ...(d.branches && { branches: d.branches.map(b => b.name === currentName ? { ...b, name: trimmed } : b) }),
          tasks: mergeSinceLoad(renamed.tasks, cur.tasks, d.tasks),
          changes: mergeSinceLoad(renamed.changes, cur.changes, d.changes),
          notes: mergeSinceLoad(renamed.notes, cur.notes, d.notes),
        }));
        void get().loadBranches().catch(() => {});
        return project;
      } finally {
        endRename();
      }
    },
    async deleteBranch(name, expectedId) {
      const cur = get().current;
      if (!cur) throw new Error("No project is open.");
      const targetId = name === cur.project.branch ? cur.project.branchId : cur.branches?.find(b => b.name === name)?.branchId;
      if (expectedId && targetId && targetId !== expectedId) throw new Error("That mix changed. Open the mix menu and try again.");
      const before = branchSnapshot(cur);
      const endDelete = beginBranchDelete(cur.id, name);
      try {
        const { project } = await trackSave(api.deleteBranch(cur.id, name, expectedId ?? targetId));
        deleteVersionPlace(cur.id, name);
        moveUndoHistory(cur.id, name, undefined, expectedId ?? targetId);
        const refresh = showBranch(before, project);
        if (refresh) await refresh;
        return project;
      } finally {
        endDelete();
      }
    },
    async historyEdit(version, action) {
      const cur = get().current;
      if (!cur?.project.head) return;
      const saved = await trackSave(api.historyEdit(cur.id, version, action, cur.project.head, cur.project.branch ?? "main", { branchId: cur.project.branchId }));
      const refresh = showEdit(cur.id, saved);
      if (refresh) await refresh;
    },
    async rejectEdits(threadId, head, edits) {
      const cur = get().current;
      if (!cur) throw new Error("No project is open.");
      const saved = await trackSave(api.rejectEdits(cur.id, { expectedHead: head, branch: cur.project.branch ?? "main", branchId: cur.project.branchId, threadId, edits }));
      const refresh = showEdit(cur.id, saved);
      if (refresh) await refresh;
      return saved.change.appliedVersion ?? saved.change.toVersion;
    },
    async adjustCut(threadId, head, cut, removed) {
      const cur = get().current;
      if (!cur) throw new Error("No project is open.");
      return saveAdjustment(cur.id, api.adjustCut(cur.id, {
        expectedHead: head, branch: cur.project.branch ?? "main", branchId: cur.project.branchId, threadId, cut, removed,
      }));
    },
    async adjustEdit(threadId, head, edit, nextRange) {
      const cur = get().current;
      if (!cur) throw new Error("No project is open.");
      return saveAdjustment(cur.id, api.adjustEdit(cur.id, {
        expectedHead: head, branch: cur.project.branch ?? "main", branchId: cur.project.branchId, threadId, edit, nextRange,
      }));
    },
    async reviseStagedCut(changeId, index, body) {
      const res = await trackSave(api.reviseStagedCut(changeId, index, body));
      const cur = get().current;
      if (cur && cur.id === res.change.projectId) {
        patch(cur.id, d => ({
          changes: upsert(d.changes.map(c => c.id === changeId && c.state === "ready" ? { ...c, state: "rejected" as const, replacedBy: res.change.id } : c), res.change),
        }));
      } else {
        replaceChange(res.change);
      }
      return { change: res.change, index: res.index ?? index };
    },
    async revise(changeId, body) {
      const res = await logged("revision-created", api.reviseChange(changeId, body),
        { change: changeId, chars: body.text?.length, voice: body.voiceTranscript ? true : undefined });
      replaceChange(res.change);
      noteCreated(res.change.projectId, res);
      return res.task;
    },

    async requestRender(body) {
      const cur = get().current;
      if (!cur) throw new Error("No project loaded");
      const { render } = await api.requestRender(cur.id, body);
      patch(cur.id, (d) => ({
        // Keep a newer socket update if it arrived before the HTTP response.
        renders: selectRender(cur, render.id) === selectRender(d, render.id) ? upsert(d.renders, render) : d.renders,
      }));
      return render;
    },
    async refreshFullRenders() {
      const request = ++renderLookup;
      const cur = get().current;
      if (!cur?.project.head) return;
      patch(cur.id, () => ({ fullRenderKeys: undefined }));
      const context = fullRenderContext(cur.project);
      try {
        const { renders, fullRenderKeys } = await api.renders(cur.id, { kind: "full", version: "head" });
        const active = get().current;
        if (request !== renderLookup || !active || fullRenderContext(active.project) !== context || fullRenderKeys?.context !== context) return;
        patch(cur.id, d => ({ fullRenderKeys, renders: mergeFullRenders(cur, d, renders, fullRenderKeys) }));
      } catch {
        // Playback uses segments until the engine confirms a compatible full render.
      }
    },
    async ensureRender(renderId) {
      const cur = get().current;
      const epoch = projectLoad;
      const key = JSON.stringify([epoch, renderId]);
      if (!cur || selectRender(cur, renderId) || renderLookups.has(key)) return;
      renderLookups.add(key);
      try {
        const { render } = await api.render(renderId);
        if (epoch !== projectLoad) return;
        patch(cur.id, (d) => selectRender(d, render.id) ? {} : { renders: upsert(d.renders, render) });
      } catch {
        /* missing render; the card shows "not rendered" */
      } finally {
        renderLookups.delete(key);
      }
    },

    async createNote(projectId, body) {
      return noteCreated(projectId, await logged("note-created", api.createNote(projectId, body), { project: projectId, chars: body.text?.length }));
    },
    async dismissNote(projectId, noteId) {
      const { note } = await trackSave(api.updateNote(noteId, { state: "dismissed" }));
      requestLog("note-dismissed", { project: projectId, note: noteId });
      patch(projectId, (d) => ({ notes: upsert(d.notes, note) }));
    },

    async approveLearning(learningId, skillId, runWith) {
      const projectId = get().current?.id;
      if (!projectId) return;
      const { learning } = await trackSave(api.approveLearning(projectId, learningId, { ...runWith, ...(skillId && { skillId }) }));
      // The socket may already have said it is saved.
      patch(projectId, (d) => ({ learnings: d.learnings?.some(l => l.id === learning.id && l.state === "saved") ? d.learnings : upsert(d.learnings ?? [], learning) }));
    },
    async reviseLearning(learningId, rule) {
      return learningChanged(projectId => api.reviseLearning(projectId, learningId, { rule }));
    },
    async declineLearning(learningId) {
      return learningChanged(projectId => api.declineLearning(projectId, learningId));
    },

    async createTask(projectId, body) {
      const context = body.context as { threadId?: string; changeId?: string; attachments?: unknown[]; time?: number } | undefined;
      const { task, note } = await logged("created", api.createTask(projectId, body), {
        project: projectId, kind: body.kind ?? "edit", chars: body.instruction.length,
        thread: context?.threadId, change: context?.changeId, files: context?.attachments?.length || undefined,
        at: context?.time, voice: body.voiceTranscript ? true : undefined,
      });
      if (isProjectEditTask(task) && task.createdBy.type === "human" && !task.context.sample) {
        useUiStore.getState().recordEditorRequest();
      }
      // A project switch or a newer worker event can precede the creation response.
      patch(projectId, d => ({ tasks: d.tasks.some(t => t.id === task.id) ? d.tasks : [...d.tasks, task], ...(note && { notes: upsert(d.notes, note) }) }));
      return task;
    },
    async cancelTask(taskId, queuedOnly) {
      const { task } = await logged("cancelled", api.cancelTask(taskId, queuedOnly), { task: taskId, queuedOnly: queuedOnly || undefined });
      patch(task.projectId, (d) => ({ tasks: upsert(d.tasks, task) }));
      refreshListActivity(task.projectId);
    },
    stopEditing(projectId) {
      return changeEditing(projectId, () => api.stopEditing(projectId));
    },
    resumeEditing(projectId, runWith) {
      return changeEditing(projectId, () => runWith ? api.resumeEditing(projectId, runWith) : api.resumeEditing(projectId));
    },
    async retryTask(taskId, runWith) {
      const { task } = await logged("retried", api.retryTask(taskId, runWith), { retryOf: taskId });
      const current = get().current;
      if (current?.id !== task.projectId) return;
      // The new attempt can already have been claimed by the time the HTTP request returns.
      const tasks = current.tasks.map(t => t.id === taskId ? { ...t, retryTaskId: task.id } : t);
      patch(task.projectId, () => ({ tasks: tasks.some(t => t.id === task.id) ? tasks : [...tasks, task] }));
    },
    async continueWhenReady(taskId, on) {
      const { task, resumed } = await trackSave(api.continueWhenReady(taskId, on));
      patch(task.projectId, (d) => ({ tasks: resumed ? upsertAnswered(upsert(d.tasks, task), resumed) : upsert(d.tasks, task) }));
    },
    async answerTask(taskId, text, skillIds, runWith, options) {
      const fields = { task: taskId, chars: text.length, files: options?.attachments?.length || undefined, media: options?.mediaIds?.length || undefined };
      return taskAnswered(api.answerTask(taskId, text, skillIds, runWith, options), "answered", fields);
    },
    async holdForRewording(taskId, on) {
      // Letting go of a hold lets Scarlet start the request, and so does saving its new words. The socket may have it
      // claimed before this answer says "queued": that answer must not put a running request back in the queue.
      return taskAnswered(api.holdForRewording(taskId, on), on ? "held-for-rewording" : "released-from-rewording", { task: taskId });
    },
    async startBeforeCalls(taskId) {
      return taskAnswered(api.startBeforeCalls(taskId), "started-before-calls", { task: taskId });
    },
    async rewordTask(taskId, text, skillIds) {
      return taskAnswered(api.rewordTask(taskId, text, skillIds), "reworded", { task: taskId, chars: text.length });
    },
    async loadTaskEvents(taskId, scope = "all") {
      const cur = get().current;
      const loaded = cur?.taskEventScopes?.[taskId];
      if (!cur || loaded === "all" || loaded === scope) return;
      const epoch = projectLoad;
      const key = JSON.stringify([epoch, taskId, scope]);
      const pending = eventLookups.get(key) ?? (scope === "conversation" ? eventLookups.get(JSON.stringify([epoch, taskId, "all"])) : undefined);
      if (pending) return pending;
      if (askedEvents?.project !== cur.id) askedEvents = { project: cur.id, scopes: {} };
      if (askedEvents.scopes[taskId] !== "all") askedEvents.scopes[taskId] = scope;
      const initialTask = cur.tasks.find(t => t.id === taskId);
      const initialHandOff = cur.handOffs?.find(t => t.id === taskId);
      const request = api.task(taskId, scope).then(({ task, events }) => {
        if (epoch !== projectLoad) return;
        patch(cur.id, d => {
          if (d.taskEventScopes?.[taskId] === "all" && scope === "conversation") return {};
          const helper = isHandOff(task) || isListenCheck(task) || isImageGenerate(task);
          return {
            ...(!helper && d.tasks.find(t => t.id === taskId) === initialTask && JSON.stringify(initialTask) !== JSON.stringify(task)
              ? { tasks: upsert(d.tasks, task) } : {}),
            ...(helper && d.handOffs?.find(t => t.id === taskId) === initialHandOff && JSON.stringify(initialHandOff) !== JSON.stringify(task)
              ? { handOffs: upsert(d.handOffs ?? [], task) } : {}),
            taskEvents: { ...d.taskEvents, [taskId]: mergeTaskEvents(events, d.taskEvents[taskId] ?? []) },
            taskEventScopes: { ...d.taskEventScopes, [taskId]: scope },
          };
        });
      }).finally(() => eventLookups.delete(key));
      eventLookups.set(key, request);
      return request;
    },

    async transcribe(mediaId) {
      const { task } = await api.transcribe(mediaId);
      const current = get().current;
      if (current?.id !== task.projectId) return task;
      // The socket can be ahead of the HTTP response: by then the task may be waiting its turn, under way or finished.
      // The response's copy has no progress, and would turn "Waiting to transcribe" into a bar that runs for nothing.
      const newer = current.tasks.find((t) => t.id === task.id && (t.finishedAt || t.progress));
      if (newer) return newer;
      patch(task.projectId, (d) => ({ tasks: upsert(d.tasks, task) }));
      return task;
    },
    upsertMedia(projectId, media) {
      if (opening?.id === projectId) {
        opening.imports.push(media);
        return;
      }
      // Import responses describe the initial state. A socket event can already
      // have delivered progress or the finished asset before the response arrives.
      if (media.status === "ingesting" && get().current?.media.some((item) => item.id === media.id)) return;
      patch(projectId, (d) => ({ media: upsert(d.media, media) }));
    },
    async recheckMissingMedia() {
      const before = get().current;
      if (!before) return;
      // The timer, focus and visibility can all ask about the same drive at once.
      if (mediaRead?.client === api && mediaRead.check === mediaCheck) return mediaRead.job;
      const ids = before.media.filter(m => m.storage === "linked" && m.missing).map(m => m.id);
      if (!ids.length) return;
      mediaRead?.stop.abort();
      const client = api, epoch = projectLoad, check = ++mediaCheck;
      const stop = new AbortController();
      const job = (async () => {
        const checked: MediaAsset[] = [];
        // The engine accepts 100 ids per call. Keep one batch in flight, even for a whole drive of missing links.
        for (let i = 0; i < ids.length; i += 100) {
          const result = await client.mediaStatus(before.id, ids.slice(i, i + 100), false, stop.signal).catch(() => undefined);
          if (stop.signal.aborted || client !== api || epoch !== projectLoad || check !== mediaCheck) return;
          if (!result) break;
          checked.push(...result.media);
        }
        const current = get().current;
        if (!checked.length || current?.id !== before.id) return;
        const media = recoveredLinks(current.media, before.media, checked);
        if (media !== current.media) set({ current: { ...current, media } });
      })().finally(() => {
        if (mediaRead?.check === check) mediaRead = undefined;
      });
      mediaRead = { client, check, stop, job };
      return job;
    },
    async removeMedia(mediaId) {
      const projectId = get().current?.id;
      if (!projectId) return;
      await trackSave(api.removeMedia(projectId, mediaId));
      // The socket says so as well. The row goes without waiting for it.
      patch(projectId, d => ({ media: d.media.filter(m => m.id !== mediaId) }));
    },
    async relinkMedia(mediaId, path) {
      const projectId = get().current?.id;
      if (!projectId) return;
      const { media } = await trackSave(api.relinkMedia(projectId, mediaId, path));
      updateMedia(projectId, media);
    },
    async setMediaAudioTrack(mediaId, audioTrack) {
      const projectId = get().current?.id;
      if (!projectId) return;
      const { media } = await trackSave(api.setMediaAudioTrack(mediaId, audioTrack));
      updateMedia(projectId, media);
    },
  };
});
