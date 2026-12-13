// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { expect, it, vi } from "vitest";
import type { SourceCacheStatus, Task } from "@scarlet/shared";
import { createProject, type MediaAsset } from "@scarlet/timeline";
import * as client from "../lib/client";
import * as drive from "../lib/connectors";
import * as linkedDevices from "../lib/linkedDevices";
import { flushSaves } from "../lib/pendingSaves";
import { desktop } from "../lib/desktop";
import { PhysicalPosition } from "@tauri-apps/api/dpi";
import { listenForFileDrops } from "../lib/dropTargets";
import { dispatchWsEvent } from "../lib/realtime";
import { MediaDrawer } from "../components/media/MediaDrawer";
import { Dropzone, useUploader } from "../components/media/UploadDropzone";
import { buildDb, PRJ } from "../lib/mock/fixtures";
import { useProjectStore, type ProjectData } from "../stores/project";
import { MediaPage } from "./MediaPage";

const { api } = client;

it.each(["macos", "windows"] as const)("routes a %s file drop to the innermost target in logical coordinates", async platform => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("devicePixelRatio", 2);
  let deliver!: Parameters<typeof desktop.onDropFiles>[0];
  const off = vi.fn();
  vi.spyOn(desktop, "onDropFiles").mockImplementation(async cb => { deliver = cb; return off; });
  const stop = listenForFileDrops(platform);
  const library = vi.fn(), card = vi.fn();
  const container = document.createElement("div");
  const root = createRoot(container);
  try {
    await act(async () => root.render(<Dropzone onPaths={library}>
      <Dropzone onPaths={card}><span>Project</span></Dropzone>
    </Dropzone>));
    const hit = vi.spyOn(document, "elementFromPoint").mockReturnValue(container.querySelector("span"));
    const position = platform === "windows" ? new PhysicalPosition(200, 120) : new PhysicalPosition(100, 60);
    await act(() => deliver({ type: "over", position }));
    await act(() => deliver({ type: "drop", position, paths: ["/Volumes/Media/interview.mov"] }));
    expect(hit).toHaveBeenCalledWith(100, 60);
    expect(card).toHaveBeenCalledExactlyOnceWith(["/Volumes/Media/interview.mov"]);
    expect(library).not.toHaveBeenCalled();
  } finally {
    stop();
    await act(() => root.unmount());
    expect(off).toHaveBeenCalledOnce();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});

it("accepts dropped files throughout the empty and populated Media drawer", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const previous = useProjectStore.getState();
  const db = buildDb();
  const project = db.projects.find((p) => p.id === PRJ)!;
  const current: ProjectData = {
    id: PRJ, project, timeline: null, media: [],
    changes: [], notes: [], renders: [], tasks: [], taskEvents: {}, versions: [],
  };
  useProjectStore.setState({ current });
  vi.spyOn(api, "settings").mockResolvedValue({ settings: db.settings, transcriptionAvailable: true });
  vi.spyOn(api, "sourceCaches").mockResolvedValue({ caches: [] });
  const startPaths = vi.fn();
  let deliver!: Parameters<typeof desktop.onDropFiles>[0];
  vi.spyOn(desktop, "onDropFiles").mockImplementation(async cb => { deliver = cb; return () => {}; });
  const stop = listenForFileDrops("macos");
  const container = document.createElement("div");
  const root = createRoot(container);
  try {
    await act(async () => root.render(<MemoryRouter><MediaDrawer onClose={vi.fn()} onPlay={vi.fn()} uploads={{ items: [], dismiss: vi.fn(), localImport: null, startPaths }} /></MemoryRouter>));
    await act(async () => { await vi.dynamicImportSettled(); });
    // A hit below a short file list lands on the drawer's scrolling body itself.
    const target = container.querySelector<HTMLDivElement>("dialog .overflow-y-auto")!;
    const hit = vi.spyOn(document, "elementFromPoint").mockReturnValue(target);
    const position = new PhysicalPosition(10, 10);
    const first = ["/footage/first.mp4", "/footage/second.mp4"];
    await act(() => deliver({ type: "drop", paths: first, position }));
    expect(startPaths).toHaveBeenCalledExactlyOnceWith(first);
    startPaths.mockClear();

    await act(() => useProjectStore.setState({ current: { ...current, media: db.media[PRJ]! } }));
    const paths = ["/footage/new clip.mov"];
    await act(() => deliver({ type: "enter", paths, position }));
    expect(container.textContent).toContain("Drop to add files");
    hit.mockReturnValue(container.querySelector("dialog h2"));
    await act(() => deliver({ type: "drop", paths, position }));
    expect(startPaths).toHaveBeenCalledExactlyOnceWith(paths);
    expect(container.textContent).not.toContain("Drop to add files");
    const pick = vi.spyOn(desktop, "pickFiles").mockResolvedValue(["/footage/new.mov"]);
    const add = [...container.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Add files")!;
    expect(add.tabIndex).toBe(0);
    await act(async () => add.click());
    expect(pick).toHaveBeenCalledTimes(1);
    expect(startPaths).toHaveBeenLastCalledWith(["/footage/new.mov"], { expand: false });

  } finally {
    stop();
    await act(() => root.unmount());
    useProjectStore.setState(previous, true);
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});

it("tracks the native selection from the first pending import through media preparation", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const previous = useProjectStore.getState();
  const db = buildDb();
  const project = db.projects.find(p => p.id === PRJ)!;
  const video = { ...db.media[PRJ]!.find(m => m.kind === "video")!, name: "clip.mov", status: "ingesting" as const };
  useProjectStore.setState({ current: {
    id: PRJ, project, timeline: null, media: [], changes: [],
    notes: [], renders: [], tasks: [], taskEvents: {}, versions: [],
  } });
  vi.spyOn(api, "settings").mockResolvedValue({ settings: db.settings, transcriptionAvailable: true });
  vi.spyOn(api, "sourceCaches").mockResolvedValue({ caches: [] });
  vi.spyOn(client, "IS_DESKTOP", "get").mockReturnValue(true);
  vi.spyOn(desktop, "pickFiles").mockResolvedValueOnce([]).mockResolvedValueOnce(["C:/media/bad.mov", "/media/clip.mov"]);
  let rejectFirst!: (error: Error) => void;
  let finishSecond!: () => void;
  const imports = vi.spyOn(api, "importMedia")
    .mockImplementationOnce(() => new Promise((_, reject) => { rejectFirst = reject; }))
    .mockImplementationOnce(() => new Promise(resolve => { finishSecond = () => resolve({ media: video }); }));
  const container = document.createElement("div");
  const root = createRoot(container);
  function Panel() { return <MediaPage uploads={useUploader(PRJ)} onPlay={vi.fn()} />; }
  const choose = () => [...container.querySelectorAll("button")].find(b => b.textContent?.trim() === "Choose files")!.click();
  try {
    await act(async () => root.render(<MemoryRouter><Panel /></MemoryRouter>));
    await act(async () => choose());
    expect(container.querySelector("progress")).toBeNull();
    await act(async () => choose());
    expect(container.textContent).toContain("File 1 of 2");
    expect(container.querySelector("progress")?.getAttribute("aria-label")).toBe("Import progress for bad.mov");
    expect(container.querySelector("progress")!.hasAttribute("value")).toBe(false);
    const importId = imports.mock.calls[0]![1].importId!;
    await act(() => dispatchWsEvent({ type: "media.import.checking", projectId: PRJ, importId, fraction: 0.42 }));
    expect(container.querySelector("progress")!.value).toBe(0.42);
    expect(container.textContent).toContain("Checking file · 42%");
    await act(async () => rejectFirst(new Error("Unreadable")));
    expect(container.textContent).toContain("File 2 of 2");
    await act(() => dispatchWsEvent({ type: "media.import.checking", projectId: PRJ, importId, fraction: 1 }));
    expect(container.querySelector("progress")!.hasAttribute("value")).toBe(false);
    await act(async () => finishSecond());
    expect(container.querySelector("progress")?.getAttribute("aria-label")).toBe("Preparation progress for clip.mov");
    expect(container.querySelector("progress")!.hasAttribute("value")).toBe(false);
    await act(() => dispatchWsEvent({ type: "media.updated", projectId: PRJ, media: { ...video, preparation: { stage: "preview", fraction: 0.6 } } }));
    expect(container.querySelectorAll("progress")).toHaveLength(1);
    expect(container.querySelector("progress")!.value).toBe(0.6);
    await act(() => dispatchWsEvent({ type: "media.updated", projectId: PRJ, media: { ...video, status: "ready" } }));
    expect(container.querySelector("progress")).toBeNull();
  } finally {
    await act(() => root.unmount());
    useProjectStore.setState(previous, true);
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});

it("shows a video's cache and its transcription the same way, at the right of its row: a word, then a bar and a percent while the job runs", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const previous = useProjectStore.getState();
  const db = buildDb();
  const project = db.projects.find(p => p.id === PRJ)!;
  const base = { ...db.media[PRJ]!.find(m => m.kind === "video")!, transcriptId: undefined };
  const media = [{ ...base, id: "first", name: "first.mov" }, { ...base, id: "second", name: "second.mov" }];
  const task = (mediaId: string, progress: Task["progress"]): Task => ({
    ...db.tasks[0]!, id: `transcribe-${mediaId}`, projectId: PRJ, kind: "transcribe", agent: "api", context: { mediaId },
    state: "running", instruction: `Transcribe ${mediaId}`, progress,
  });
  useProjectStore.setState({ current: {
    id: PRJ, project, timeline: null, media, changes: [], notes: [], renders: [], taskEvents: {}, versions: [],
    tasks: [task("first", { stage: "transcribing", fraction: 0.1, remainingSeconds: 88 }), task("second", { stage: "queued", fraction: 0 })],
  } });
  vi.spyOn(api, "settings").mockResolvedValue({ settings: db.settings, transcriptionAvailable: true });
  vi.spyOn(api, "sourceCaches").mockResolvedValue({ caches: [
    { mediaId: "first", state: "caching", progress: 0.04, remainingSeconds: 312 }, { mediaId: "second", state: "uncached", queued: true },
  ] });
  const container = document.createElement("div");
  const root = createRoot(container);
  try {
    await act(async () => root.render(<MemoryRouter><MediaPage onPlay={vi.fn()} uploads={{ items: [], dismiss: vi.fn(), localImport: null, startPaths: vi.fn() }} /></MemoryRouter>));
    await act(async () => {});
    const [first, second] = [...container.querySelectorAll(".media-row")];
    // A job's line is its word, then its bar, then its percent, drawn by the same element for both jobs.
    const lines = (row: Element) => [...row.querySelectorAll(".media-jobs .media-status")].map(line => {
      const bar = line.querySelector("progress");
      return {
        text: [...line.children].map(part => part.textContent).filter(Boolean).join(" | "),
        said: line.querySelector('[role="status"]')!.getAttribute("aria-label"),
        bar: bar ? [bar.className, bar.getAttribute("aria-label"), bar.value] : null,
      };
    });
    expect(lines(first!)).toEqual([
      { text: "Caching | 4%", said: "first.mov: Caching · 4%", bar: ["activity-progress", "Caching first.mov", 0.04] },
      { text: "Transcribing | 10%", said: "first.mov: Transcribing · 10%", bar: ["activity-progress", "Transcribing first.mov", 0.1] },
    ]);
    expect(first!.querySelector('button[aria-label="Cancel transcription for first.mov"]')).not.toBeNull();
    expect(lines(second!)).toEqual([
      { text: "Waiting to cache", said: "second.mov: Waiting to cache", bar: null },
      { text: "Waiting to transcribe", said: "second.mov: Waiting to transcribe", bar: null },
    ]);
    expect(second!.querySelector('button[aria-label="Cancel transcription for second.mov"]')).not.toBeNull();
    // The file leads with its name and length; active jobs sit right below with bars and percents, and no time left is given.
    expect(first!.querySelector(".media-name")?.textContent).toBe("first.mov");
    expect(first!.querySelector(".media-meta")?.textContent).toBe("0:20");
    expect(first!.querySelector(".media-card-transcribed")).toBeNull();
    expect(first!.textContent).not.toMatch(/left|about/);
    expect(container.querySelector(".animate-spin")).toBeNull();

    // The words are saved and linked on the recording a third of the way in, and the job goes on aligning them.
    const aligning = (state: Task["state"]) => act(() => useProjectStore.setState(s => ({ current: { ...s.current!,
      media: [{ ...media[0]!, transcriptId: "trs_first" }, media[1]!],
      tasks: [{ ...task("first", { stage: "aligning", fraction: 0.4, remainingSeconds: 300 }), state }, s.current!.tasks[1]!] } })));
    await aligning("running");
    expect(lines(container.querySelector(".media-row")!)[1]).toEqual(
      { text: "Transcribing | 40%", said: "first.mov: Transcribing · 40%", bar: ["activity-progress", "Transcribing first.mov", 0.4] });
    // Once alignment finishes, the finished word stays tucked away quietly while Re-transcribe stays on the poster on hover/focus.
    await aligning("done");
    expect(lines(container.querySelector(".media-row")!)[1]).toEqual({ text: "Transcribed", said: "first.mov: Transcribed", bar: null });
    expect(container.querySelector(".media-row .media-status:last-child")?.className).toContain("is-quiet-done");
    // The card's poster wears a small captions mark beside its length, named Transcribed on hover; the other file has none.
    const marks = [...container.querySelectorAll(".media-row")].map(row => row.querySelector(".media-card-dur .media-card-transcribed"));
    expect(marks[0]?.getAttribute("title")).toBe("Transcribed");
    expect(marks[0]?.getAttribute("aria-label")).toBe("Transcribed");
    expect(marks[1]).toBeNull();
  } finally {
    await act(() => root.unmount());
    useProjectStore.setState(previous, true);
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});

it("lets the editor cancel an in-progress or queued file transcription without marking it as failed", async () => {
  const first = fixtureVideo({ id: "first", name: "first.mov" });
  const second = fixtureVideo({ id: "second", name: "second.mov" });
  const activeTask: Task = {
    ...buildDb().tasks[0]!, id: "tr_active", projectId: PRJ, kind: "transcribe", agent: "api", state: "running",
    context: { mediaId: first.id }, instruction: "Transcribe first.mov", progress: { stage: "transcribing", fraction: 0.42 },
  };
  const queuedTask: Task = {
    ...buildDb().tasks[0]!, id: "tr_queued", projectId: PRJ, kind: "transcribe", agent: "api", state: "running",
    context: { mediaId: second.id }, instruction: "Transcribe second.mov", progress: { stage: "queued", fraction: 0 },
  };
  const cancel = vi.spyOn(api, "cancelTask").mockImplementation(async (taskId) => {
    const task = useProjectStore.getState().current!.tasks.find(t => t.id === taskId)!;
    return { task: { ...task, state: "cancelled" } };
  });
  await showMedia({ media: [first, second], tasks: [activeTask, queuedTask] }, async container => {
    const firstCancel = container.querySelector<HTMLButtonElement>('button[aria-label="Cancel transcription for first.mov"]')!;
    const secondCancel = container.querySelector<HTMLButtonElement>('button[aria-label="Cancel transcription for second.mov"]')!;
    expect(firstCancel.title).toBe("Cancel transcription");
    expect(secondCancel.title).toBe("Cancel transcription");

    await act(async () => firstCancel.click());
    expect(cancel).toHaveBeenCalledWith("tr_active", undefined);
    const [firstRow, secondRow] = [...container.querySelectorAll(".media-row")];
    expect(jobs(firstRow!)).toEqual({ lines: [["No transcript", "media-cache is-idle"]], actions: ["Transcribe"] });

    await act(async () => secondCancel.click());
    expect(cancel).toHaveBeenCalledWith("tr_queued", undefined);
    expect(jobs(secondRow!)).toEqual({ lines: [["No transcript", "media-cache is-idle"]], actions: ["Transcribe"] });
  });
});

it("shows each video's playback cache and starts one on request", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const previous = useProjectStore.getState();
  const db = buildDb();
  const project = db.projects.find(p => p.id === PRJ)!;
  const base = db.media[PRJ]!.find(m => m.kind === "video")!;
  const media = [
    { ...base, id: "cached", name: "cached.mov" },
    { ...base, id: "caching", name: "caching.mov" },
    { ...base, id: "cold", name: "cold.mov" },
  ];
  useProjectStore.setState({ current: {
    id: PRJ, project, timeline: null, media, changes: [], notes: [], renders: [], tasks: [], taskEvents: {}, versions: [],
  } });
  vi.spyOn(api, "settings").mockResolvedValue({ settings: db.settings, transcriptionAvailable: true });
  const list = vi.spyOn(api, "sourceCaches").mockResolvedValue({ caches: [
    { mediaId: "cached", state: "ready" }, { mediaId: "caching", state: "caching", progress: 0.5 }, { mediaId: "cold", state: "uncached" },
  ] });
  const prepare = vi.spyOn(api, "sourceCache").mockResolvedValue({ state: "caching" });
  const container = document.createElement("div");
  const root = createRoot(container);
  try {
    await act(async () => root.render(<MemoryRouter><MediaPage onPlay={vi.fn()} uploads={{ items: [], dismiss: vi.fn(), localImport: null, startPaths: vi.fn() }} /></MemoryRouter>));
    await act(async () => {});
    const status = (name: string) => container.querySelector(`[aria-label^="${name}:"]`)?.textContent;
    // Finished jobs stay on the row, each a gray tick and its word.
    const cached = [...container.querySelectorAll('[aria-label^="cached.mov:"]')];
    expect(cached.map(line => [line.textContent, line.className, !!line.querySelector("svg")]))
      .toEqual([["Cached", "media-cache is-done", true], ["Transcribed", "media-cache is-done", true]]);
    expect(status("caching.mov")).toBe("Caching");
    expect(container.querySelector('[aria-label="caching.mov: Caching · 50%"]')?.closest(".media-status")?.querySelector(".media-pct")?.textContent).toBe("50%");
    expect(container.querySelector('progress[aria-label="Caching caching.mov"]')?.getAttribute("value")).toBe("0.5");
    expect(status("cold.mov")).toBe("Not cached");
    // The thumbnail previews the source; a row has no button of its own for it.
    expect([...container.querySelectorAll(".media-row")].map(row => row.querySelector(".media-thumb-button")?.getAttribute("aria-label")))
      .toEqual(["Preview source cached.mov", "Preview source caching.mov", "Preview source cold.mov"]);
    expect(container.querySelector(".media-row .btn-ghost")).toBeNull();
    const reads = list.mock.calls.length;
    await act(async () => [...container.querySelectorAll("button")].find(b => b.textContent === "Cache now")!.click());
    expect(prepare).toHaveBeenCalledWith("cold", true);
    expect(list.mock.calls.length).toBeGreaterThan(reads);
  } finally {
    await act(() => root.unmount());
    useProjectStore.setState(previous, true);
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});

/** Media open on a project with these files, with every cache and setting answered. */
async function showMedia(setup: { drawer?: boolean; media: MediaAsset[]; tasks?: Task[]; caches?: SourceCacheStatus[]; mediaPaused?: boolean },
  check: (container: HTMLDivElement) => Promise<void>) {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const previous = useProjectStore.getState();
  const db = buildDb();
  const project = { ...db.projects.find(p => p.id === PRJ)!, mediaPaused: !!setup.mediaPaused };
  useProjectStore.setState({ current: {
    id: PRJ, project, timeline: null, media: setup.media, changes: [], notes: [], renders: [], tasks: setup.tasks ?? [], taskEvents: {}, versions: [],
  } });
  if (!vi.isMockFunction(api.settings)) vi.spyOn(api, "settings").mockResolvedValue({ settings: db.settings, transcriptionAvailable: true });
  vi.spyOn(api, "sourceCaches").mockResolvedValue({ caches: setup.caches ?? [] });
  const container = document.createElement("div");
  const root = createRoot(container);
  try {
    const uploads = { items: [], dismiss: vi.fn(), localImport: null, startPaths: vi.fn() };
    await act(async () => root.render(<MemoryRouter>{setup.drawer
      ? <MediaDrawer onPlay={vi.fn()} onClose={vi.fn()} uploads={uploads} />
      : <MediaPage onPlay={vi.fn()} uploads={uploads} />}</MemoryRouter>));
    await act(async () => {});
    await check(container);
  } finally {
    await act(() => root.unmount());
    useProjectStore.setState(previous, true);
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
}
const fixtureVideo = (extra: Partial<MediaAsset>): MediaAsset => ({ ...buildDb().media[PRJ]!.find(m => m.kind === "video")!, transcriptId: undefined, lastTranscription: undefined, ...extra });
/** A row's jobs as they read: each line's words and tone, and the buttons beside them. */
const jobs = (row: Element) => ({
  lines: [...row.querySelectorAll('.media-status [role="status"]')].map(line => [line.textContent, line.className]),
  actions: [...row.querySelectorAll(".media-jobs button, .media-jobs a")].map(action => action.textContent),
});

it("names the linked host and retries a missing picture once when memory recovers", async () => {
  vi.spyOn(client, "activeDevice", "get").mockReturnValue("11111111-1111-4111-8111-111111111111");
  vi.spyOn(linkedDevices, "cachedComputer").mockReturnValue({ name: "MacBook Pro" });
  const video = fixtureVideo({ id: "cam" });
  const task: Task = { ...buildDb().tasks[0]!, kind: "transcribe", state: "running", context: { mediaId: video.id },
    progress: { stage: "queued", fraction: 0, blockedBy: "memory" } };
  await showMedia({ media: [video], tasks: [task] }, async container => {
    const picture = () => container.querySelector("img.media-thumb");
    const banner = () => container.querySelector(".resource-warning")?.textContent;
    const report = (resources?: ProjectData["resources"]) => act(async () =>
      useProjectStore.setState(s => ({ current: { ...s.current!, resources } })));
    const disk = { level: "low" as const, freeBytes: 8 * 1024 ** 3, criticalBytes: 4 * 1024 ** 3 };
    await report({ memory: "critical", disk });
    expect(banner()).toContain("Low disk space and memory on MacBook Pro");
    expect(banner()).toContain("Close unused apps");
    expect(banner()).toContain("Transcription will resume automatically.");
    await act(async () => { picture()!.dispatchEvent(new Event("error")); });
    expect(picture()).toBeNull();
    await report({ memory: "low" });
    expect(picture()).toBeNull();
    await report({ disk });
    expect(picture()).not.toBeNull();
    expect(banner()).toContain("Free up space on the library drive to avoid delays.");
    expect(banner()).not.toContain("memory");
    await act(async () => { picture()!.dispatchEvent(new Event("error")); });
    await report();
    expect(picture()).toBeNull();
    expect(banner()).toBeUndefined();
  });
});

it("hides Pause in the library toolbar until media processing is working or paused", async () => {
  const button = (container: HTMLElement) => container.querySelector<HTMLButtonElement>('button[title$=" media processing"]');
  // Empty library: nothing is working yet, so Pause is absent.
  await showMedia({ media: [] }, async container => {
    expect(button(container)).toBeNull();
  });
  // Ready files with no active preparation, caching, or transcription: still no Pause.
  const ready = fixtureVideo({ id: "camera", name: "camera.mov", transcriptId: "trs_1" });
  await showMedia({ media: [ready], caches: [{ mediaId: "camera", state: "ready" }] }, async container => {
    expect(button(container)).toBeNull();
  });
  // Preparing a file shows Pause.
  const reading = fixtureVideo({ id: "cam", name: "cam.mov", status: "ingesting", preparation: { stage: "waveform", fraction: 0.25 } });
  await showMedia({ media: [reading] }, async container => {
    expect(button(container)?.textContent).toBe("Pause");
  });
  // Active transcription shows Pause even without video caching.
  const transcribing: Task = {
    ...buildDb().tasks[0]!, id: "tr_1", projectId: PRJ, kind: "transcribe", agent: "api", state: "running",
    context: { mediaId: ready.id }, instruction: "Transcribe camera.mov",
  };
  await showMedia({ media: [ready], tasks: [transcribing] }, async container => {
    expect(button(container)?.textContent).toBe("Pause");
  });
  // While paused, Resume stays available even with no files.
  await showMedia({ media: [], mediaPaused: true }, async container => {
    expect(button(container)?.textContent).toBe("Resume");
  });
});

it("pauses and resumes media processing from the library toolbar", async () => {
  const media = [fixtureVideo({ id: "camera", name: "camera.mov" })];
  await showMedia({ media, caches: [{ mediaId: "camera", state: "caching", progress: 0.42 }] }, async container => {
    const update = vi.spyOn(api, "updateProject").mockImplementation(async (_id, body) => ({
      project: { ...useProjectStore.getState().current!.project, mediaPaused: body.mediaPaused === true },
    }));
    const button = () => container.querySelector<HTMLButtonElement>('button[title$=" media processing"]')!;
    expect(button().textContent).toBe("Pause");
    await act(async () => button().click());
    expect(update).toHaveBeenNthCalledWith(1, PRJ, { mediaPaused: true });
    expect(button().textContent).toBe("Resume");
    expect(jobs(container.querySelector(".media-row")!).lines[0]).toEqual(["Caching paused", "media-cache is-idle"]);
    expect(container.querySelector('progress[aria-label="Caching camera.mov"]')).toBeNull();
    await act(async () => button().click());
    expect(update).toHaveBeenNthCalledWith(2, PRJ, { mediaPaused: false });
    expect(button().textContent).toBe("Pause");
  });
});

it("shows an audio track picker only for multi-track recordings and saves the selected track", async () => {
  const single = fixtureVideo({ id: "single", name: "single.mov" });
  const multi = fixtureVideo({
    id: "obs",
    name: "podcast.mkv",
    audioStreams: [
      { index: 0, title: "Host Mic", channels: 1, codec: "aac", sampleRate: 48000 },
      { index: 1, title: "Guest", channels: 2, codec: "aac", sampleRate: 48000 },
    ],
  });
  await showMedia({ media: [single, multi] }, async container => {
    const save = vi.spyOn(api, "setMediaAudioTrack").mockImplementation(async (mediaId, audioTrack) => ({
      media: { ...multi, id: mediaId, audioTrack: audioTrack === 0 ? undefined : audioTrack },
    }));
    expect(container.querySelector('[aria-label="Audio track for single.mov"]')).toBeNull();
    const trigger = container.querySelector<HTMLButtonElement>('[aria-label="Audio track for podcast.mkv"]');
    expect(trigger).not.toBeNull();
    expect(trigger?.textContent).toContain("Track 1 — Host Mic");

    // Open dropdown and select "All tracks (mixed)"
    await act(async () => trigger!.click());
    const options = [...document.body.querySelectorAll<HTMLElement>('[role="option"]')];
    expect(options.map(o => o.textContent)).toEqual([
      expect.stringContaining("All tracks (mixed)"),
      expect.stringContaining("Track 1 — Host Mic"),
      expect.stringContaining("Track 2 — Guest"),
    ]);
    await act(async () => options[0]!.click());
    expect(save).toHaveBeenCalledWith("obs", "all");
    expect(container.querySelector('[aria-label="Audio track for podcast.mkv"]')?.textContent).toContain("All tracks (mixed)");
  });
});


it("confirms a saved recording's replacement, shows its progress, and lets a failed job be retried", async () => {
  const video = fixtureVideo({ id: "camera", name: "camera.mov", transcriptId: "saved-transcript" });
  const settings = buildDb().settings;
  vi.spyOn(api, "settings").mockResolvedValue({ settings: { ...settings, transcription: { ...settings.transcription, provider: "openai" } }, transcriptionAvailable: true });
  const task: Task = { ...buildDb().tasks[0]!, id: "replace", projectId: PRJ, kind: "transcribe", agent: "api", state: "running",
    context: { mediaId: video.id }, instruction: "Transcribe camera.mov" };
  let accept!: () => void;
  const submit = vi.spyOn(api, "transcribe").mockImplementationOnce(() => new Promise(resolve => { accept = () => resolve({ task }); }))
    .mockResolvedValueOnce({ task: { ...task, id: "retry", createdAt: "2099-01-01T00:00:00Z", state: "done" } });
  await showMedia({ media: [video] }, async container => {
    const job = () => container.querySelector(".media-row .media-status:last-child")!;
    const action = () => job().querySelector<HTMLButtonElement>("button")!;
    // A finished transcript's ↻ is on the poster, just before the Transcribed mark and the length.
    const corner = () => container.querySelector<HTMLButtonElement>('.media-card-corner button[aria-label="Re-transcribe"]');
    const dialog = () => container.querySelector("dialog");
    const choose = (label: string) => act(async () => [...dialog()!.querySelectorAll("button")].find(b => b.textContent === label)!.click());
    expect(corner()?.textContent).toBe("");
    expect(corner()?.closest(".media-card-corner")?.querySelector(".media-card-transcribed")?.getAttribute("title")).toBe("Transcribed");
    expect(job().querySelector("button")).toBeNull();
    await act(async () => corner()!.click());
    expect(dialog()!.querySelector("h2")?.textContent).toBe("Re-transcribe “camera.mov”?");
    expect(dialog()!.textContent).toContain("replace this file’s saved words and timings");
    expect(dialog()!.textContent).toContain("Its audio will be sent to OpenAI.");
    await choose("Cancel");
    expect(submit).not.toHaveBeenCalled();
    expect(job().querySelector('[role="status"]')?.textContent).toBe("Transcribed");

    await act(async () => corner()!.click());
    const confirm = [...dialog()!.querySelectorAll("button")].find(b => b.textContent === "Re-transcribe")!;
    await act(async () => { confirm.click(); confirm.click(); });
    expect(submit).toHaveBeenCalledExactlyOnceWith(video.id);
    expect(dialog()).toBeNull();
    expect(job().textContent).toContain("Transcribing");
    expect(job().querySelector("button")).toBeNull();
    expect(corner()).toBeNull();
    await act(async () => accept());
    expect(job().querySelector("button")?.getAttribute("aria-label")).toBe("Cancel transcription for camera.mov");
    await act(() => useProjectStore.setState(s => ({ current: { ...s.current!, tasks: [{ ...task, state: "failed", error: "Model could not be opened." }] } })));
    expect(job().querySelector('[role="status"]')?.textContent).toBe("Model could not be opened.");
    expect(action().textContent).toBe("Retry");
    expect(corner()).toBeNull();
    await act(async () => action().click());
    await choose("Re-transcribe");
    expect(submit.mock.calls).toEqual([[video.id], [video.id]]);
    expect(job().querySelector('[role="status"]')?.textContent).toBe("Transcribed");
    expect(corner()?.textContent).toBe("");
    expect(job().querySelector("button")).toBeNull();
  });
});

it("describes the saved transcript’s actual model and local completion time on hover and keyboard focus", async () => {
  const completedAt = "2026-02-17T19:43:26.000Z";
  const model = "Whisper large-v3-turbo";
  const saved = fixtureVideo({ id: "camera", transcriptId: "saved", lastTranscription: { completedAt, model } });
  const readWords = vi.spyOn(api, "transcript");
  await showMedia({ media: [saved] }, async container => {
    const button = container.querySelector<HTMLButtonElement>('button[aria-label="Re-transcribe"]')!;
    const tip = () => container.querySelector('[role="tooltip"]');
    const pointer = (type: string) => act(() => { button.dispatchEvent(new PointerEvent(type, { pointerType: "mouse", bubbles: true })); });
    const focus = (type: string) => act(() => { button.dispatchEvent(new FocusEvent(type, { bubbles: true })); });
    expect(button.textContent).toBe("");
    expect(button.querySelector("svg")).not.toBeNull();
    expect(tip()).toBeNull();
    await pointer("pointerover");
    expect(tip()?.id).toBe(button.getAttribute("aria-describedby"));
    expect(tip()?.textContent).toContain(model);
    expect(tip()?.querySelector("time")?.dateTime).toBe(completedAt);
    expect(tip()?.querySelector("time")?.textContent).toBe(new Date(completedAt).toLocaleString());
    await pointer("pointerout");
    expect(tip()).toBeNull();

    await focus("focusin");
    expect(tip()?.textContent).toContain(model);
    await act(() => { button.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
    expect(tip()).toBeNull();
    await focus("focusout");
    await focus("focusin");
    expect(tip()).not.toBeNull();
    await focus("focusout");
    expect(tip()).toBeNull();
    expect(readWords).not.toHaveBeenCalled();
  });
});

it("shows the recorded date and model independently for older transcripts", async () => {
  const completedAt = "2026-02-17T19:43:26.000Z";
  const media = [
    fixtureVideo({ id: "dated", transcriptId: "one", lastTranscription: { completedAt } }),
    fixtureVideo({ id: "modeled", transcriptId: "two", lastTranscription: { model: "Custom local model" } }),
    fixtureVideo({ id: "older", transcriptId: "three" }),
  ];
  await showMedia({ media }, async container => {
    const buttons = [...container.querySelectorAll<HTMLButtonElement>('button[aria-label="Re-transcribe"]')];
    expect(buttons).toHaveLength(media.length);
    for (const [index, button] of buttons.entries()) {
      await act(() => { button.dispatchEvent(new FocusEvent("focusin", { bubbles: true })); });
      const tip = container.querySelector('[role="tooltip"]')!;
      expect(tip.textContent).toContain(index === 0 ? new Date(completedAt).toLocaleString() : "Transcription date not recorded");
      expect(tip.textContent).toContain(index === 1 ? "Custom local model" : "Model not recorded");
      await act(() => { button.dispatchEvent(new FocusEvent("focusout", { bubbles: true })); });
    }
  });
});

it("explains a paused or unavailable replacement and never offers it for a silent file", async () => {
  const camera = fixtureVideo({ id: "camera", name: "camera.mov", transcriptId: "saved-transcript" });
  const silent = fixtureVideo({ id: "silent", name: "silent.mov", transcriptId: "old", hasAudio: false });
  const submit = vi.spyOn(api, "transcribe");
  await showMedia({ media: [camera, silent], mediaPaused: true }, async container => {
    const [recording, silentRow] = [...container.querySelectorAll(".media-row")];
    expect(silentRow!.querySelector('[aria-label="Re-transcribe"]')).toBeNull();
    const action = recording!.querySelector<HTMLButtonElement>('button[aria-label="Re-transcribe"]')!;
    expect(action.getAttribute("aria-disabled")).toBe("true");
    expect(recording!.textContent).toContain("Transcribed · paused");
    await act(() => action.click());
    expect(container.querySelector("dialog")).toBeNull();
    expect(submit).not.toHaveBeenCalled();
  });
  vi.spyOn(api, "settings").mockResolvedValue({ settings: buildDb().settings, transcriptionAvailable: false });
  await showMedia({ media: [camera] }, async container => {
    const job = container.querySelector(".media-row .media-status:last-child")!;
    expect(job.textContent).toContain("Transcribed");
    expect(job.querySelector("a")?.textContent).toBe("Set up transcription");
    expect(job.querySelector("a")?.getAttribute("href")).toBe("/settings#media");
    expect(job.querySelector("button")).toBeNull();
  });
});

it("reads a transcription the pause stopped as paused, in the gray of its paused cache, with nothing to retry", async () => {
  const stopped: Task = {
    ...buildDb().tasks[0]!, id: "transcribe-cam", projectId: PRJ, kind: "transcribe", agent: "api", context: { mediaId: "cam" },
    state: "failed", interrupted: true, error: "Transcription was interrupted.", instruction: "Transcribe cam.mov",
  };
  const setup = { media: [fixtureVideo({ id: "cam", name: "cam.mov" })], tasks: [stopped], caches: [{ mediaId: "cam", state: "uncached" as const, queued: true }] };
  await showMedia({ ...setup, mediaPaused: true }, async container => {
    expect(jobs(container.querySelector(".media-row")!)).toEqual({
      lines: [["Caching paused", "media-cache is-idle"], ["Transcription paused", "media-cache is-idle"]], actions: [],
    });
    // Not paused, a run still cut off is a failure the editor can retry.
    await act(() => useProjectStore.setState(s => ({ current: { ...s.current!, project: { ...s.current!.project, mediaPaused: false } } })));
    expect(jobs(container.querySelector(".media-row")!)).toMatchObject({
      lines: [["Waiting to cache", "media-cache is-busy"], ["Transcription was interrupted.", "media-cache is-bad"]], actions: ["Retry"],
    });
  });
  // A transcription that failed by itself says so while the project is paused too.
  await showMedia({ ...setup, tasks: [{ ...stopped, interrupted: undefined, error: "The model could not be opened." }], mediaPaused: true }, async container => {
    expect(jobs(container.querySelector(".media-row")!).lines[1]).toEqual(["The model could not be opened.", "media-cache is-bad"]);
  });
});

it("says a file it couldn’t read, and why, in the word and apostrophe every error has", async () => {
  await showMedia({ media: [fixtureVideo({ id: "cam", name: "cam.mov", status: "failed", error: "No video stream." })] }, async container => {
    expect(container.querySelector(".media-meta")?.textContent).toBe("Couldn’t read this file: No video stream.");
  });
  // A command, a path or a code says nothing to the editor: the row keeps to its own words, and Report still carries it.
  await showMedia({ media: [fixtureVideo({ id: "cam", name: "cam.mov", status: "failed", error: "ffprobe exited with code 1: /Users/me/Movies/cam.mov: Invalid data found when processing input" })] }, async container => {
    expect(container.querySelector(".media-meta > .text-bad")?.textContent).toBe("Couldn’t read this file");
  });
});

it("shows a file being read as the first job at its row's right, a step, a bar and a percent, and writes a length as the player does", async () => {
  const reading = fixtureVideo({ id: "cam", name: "cam.mov", duration: 3727, status: "ingesting", preparation: { stage: "fingerprint", fraction: 0.42, remainingSeconds: 185 } });
  const media = [reading, fixtureVideo({ id: "mic", name: "mic.mov", duration: 59.6 })];
  await showMedia({ media, caches: [{ mediaId: "mic", state: "caching", progress: 0.3 }] }, async container => {
    const rows = () => [...container.querySelectorAll(".media-row")];
    const [cam, mic] = rows();
    // Under its name a file has its length, read as a time on the player: 1:02:07, not 1h 2m.
    expect(rows().map(row => [row.querySelector(".media-name")?.textContent, row.querySelector(".media-meta")?.textContent])).toEqual([["cam.mov", "1:02:07"], ["mic.mov", "0:59"]]);
    // Reading is a job like the cache and the transcript: its step, then its bar, then its percent, in the same element.
    const line = (row: Element) => { const first = row.querySelector(".media-jobs .media-status")!; const bar = first.querySelector("progress");
      return [first.className, [...first.children].map(part => part.textContent), bar && [bar.className, bar.getAttribute("aria-label"), bar.value]]; };
    expect(line(cam!)).toEqual(["media-status has-bar", ["Checking file", "", "42%"], ["activity-progress", "Preparation progress for cam.mov", 0.42]]);
    expect(line(mic!)).toEqual(["media-status has-bar", ["Caching", "", "30%"], ["activity-progress", "Caching mic.mov", 0.3]]);
    expect(cam!.querySelector('.media-jobs [role="status"]')!.getAttribute("aria-label")).toBe("cam.mov: Checking file · 42%");
    expect(jobs(cam!)).toEqual({ lines: [["Checking file", "media-cache is-busy"]], actions: [] });
    // No bar sits under the name, and nothing guesses how long is left.
    expect(cam!.querySelectorAll("progress")).toHaveLength(1);
    expect(cam!.textContent).not.toMatch(/left|about|Estimating|Finishing/);
    // Until the engine reports a step the bar runs without a value, and once the file is read the job goes.
    await act(() => useProjectStore.setState(s => ({ current: { ...s.current!, media: [{ ...reading, preparation: undefined }, media[1]!] } })));
    expect(line(rows()[0]!)).toEqual(["media-status has-bar", ["Preparing footage…", "", ""], ["activity-progress", "Preparation progress for cam.mov", 0]]);
    expect(rows()[0]!.querySelector("progress")!.hasAttribute("value")).toBe(false);
    await act(() => useProjectStore.setState(s => ({ current: { ...s.current!, media: [{ ...reading, status: "ready" as const, preparation: undefined }, media[1]!] } })));
    expect(jobs(rows()[0]!)).toEqual({ lines: [["No transcript", "media-cache is-idle"]], actions: ["Transcribe"] });
  });
});

it("says a file's read is paused while the project is, in the gray of its paused cache, with no bar or percent", async () => {
  const reading = fixtureVideo({ id: "cam", name: "cam.mov", status: "ingesting", preparation: { stage: "fingerprint", fraction: 0.42 } });
  await showMedia({ media: [reading], caches: [], mediaPaused: true }, async container => {
    const row = () => container.querySelector(".media-row")!;
    // The engine holds the read until resume: a step with a bar and a percent would only stand still.
    expect(jobs(row())).toEqual({ lines: [["Reading paused", "media-cache is-idle"]], actions: [] });
    expect(row().querySelector(".media-jobs .media-status")!.className).toBe("media-status");
    expect(row().querySelector("progress")).toBeNull();
    expect(row().querySelector(".media-jobs")!.textContent).not.toMatch(/%|Checking/);
    // A file added while paused has no step yet, and reads the same.
    await act(() => useProjectStore.setState(s => ({ current: { ...s.current!, media: [{ ...reading, preparation: undefined }] } })));
    expect(jobs(row()).lines[0]).toEqual(["Reading paused", "media-cache is-idle"]);
    expect(row().querySelector("progress")).toBeNull();
    // Resumed, the read is under way again and says its step.
    await act(() => useProjectStore.setState(s => ({ current: { ...s.current!, media: [reading], project: { ...s.current!.project, mediaPaused: false } } })));
    expect(jobs(row()).lines[0]).toEqual(["Checking file", "media-cache is-busy"]);
    expect(row().querySelector("progress")!.value).toBe(0.42);
  });
});

it("offers no transcript for a video with no audio track", async () => {
  const media = [fixtureVideo({ id: "screen", name: "screen.mov", hasAudio: false }), fixtureVideo({ id: "cam", name: "cam.mov" })];
  await showMedia({ media, caches: media.map(m => ({ mediaId: m.id, state: "ready" as const })) }, async container => {
    const [screen, cam] = [...container.querySelectorAll(".media-row")].map(jobs);
    expect(screen).toEqual({ lines: [["Cached", "media-cache is-done"]], actions: [] });
    expect(cam).toEqual({ lines: [["Cached", "media-cache is-done"], ["No transcript", "media-cache is-idle"]], actions: ["Transcribe"] });
  });
});

it("asks before taking a file Scarlet couldn't read out of the project, from a small × on its row, and says in the dialog why the engine won't", async () => {
  const media = [fixtureVideo({ id: "cam", name: "cam.mov" }), fixtureVideo({ id: "broken", name: "broken.mov", status: "failed", error: "moov atom not found" })];
  const refusal = "broken.mov is in the video or its history, so it can’t be removed.";
  let refuse!: () => void;
  const remove = vi.spyOn(api, "removeMedia").mockImplementationOnce(() => new Promise((_, reject) => { refuse = () => reject(new Error(refusal)); })).mockResolvedValueOnce({});
  // An older error stays in the page's line: a removal neither hides behind it nor leaves one of its own there.
  vi.spyOn(api, "sourceCache").mockRejectedValue(new Error("The disk is full."));
  await showMedia({ media, caches: [{ mediaId: "cam", state: "uncached" }] }, async container => {
    const rows = () => [...container.querySelectorAll(".media-row")];
    const x = () => container.querySelector<HTMLButtonElement>(".media-remove")!;
    const dialog = () => container.querySelector("dialog");
    const press = (name: string) => act(async () => [...dialog()!.querySelectorAll("button")].find(b => b.textContent === name)!.click());
    const pageLine = () => [...container.querySelectorAll('[role="alert"]')].filter(line => !dialog()?.contains(line)).map(line => line.textContent);
    await act(async () => [...container.querySelectorAll<HTMLButtonElement>(".media-jobs button")].find(b => b.textContent === "Cache now")!.click());
    expect(pageLine()).toEqual(["The disk is full."]);
    // Only the file that couldn't be read has the remove × on its card. It has no text: hovering names it.
    expect(rows().map(row => Boolean(row.querySelector(".media-remove")))).toEqual([false, true]);
    expect(rows()[1]!.querySelector(".media-remove")?.className).toContain("edit-card-icon");
    expect(rows()[1]!.querySelector(".media-meta")?.textContent).toBe("Couldn’t read this file: Moov atom not found.");
    expect([x().textContent, x().getAttribute("aria-label"), x().title]).toEqual(["", "Remove broken.mov", "Remove"]);

    // The project's copy is deleted with it, so the press asks first, as Move to Trash does. Cancel leaves everything.
    await act(async () => x().click());
    expect(remove).not.toHaveBeenCalled();
    expect([dialog()!.querySelector("h2")?.textContent, dialog()!.querySelector(".text-muted")?.textContent, [...dialog()!.querySelectorAll("button:not([data-close])")].map(b => [b.textContent, b.className])])
      .toEqual(["Remove “broken.mov”?", "Scarlet deletes the project's copy of this file. This cannot be undone.", [["Cancel", "btn-ghost"], ["Remove", "btn-danger"]]]);
    await press("Cancel");
    expect([dialog(), remove.mock.calls.length, rows().length]).toEqual([null, 0, 2]);

    // The engine refuses a file the video or its history still uses. The dialog says why, and the row stays.
    await act(async () => x().click());
    await press("Remove");
    expect([...dialog()!.querySelectorAll<HTMLButtonElement>("button:not([data-close])")].map(b => b.disabled)).toEqual([true, true]);
    await act(async () => refuse());
    expect(dialog()!.querySelector('[role="alert"]')?.textContent).toBe(refusal);
    expect(pageLine()).toEqual(["The disk is full."]);
    expect(rows()).toHaveLength(2);
    // The refusal goes with its dialog: asked again, the dialog opens without it, and the page never shows it.
    await press("Cancel");
    await act(async () => x().click());
    expect(dialog()!.querySelector('[role="alert"]')).toBeNull();
    // Once it can go, the dialog closes and the row leaves.
    await press("Remove");
    expect(remove.mock.calls).toEqual([[PRJ, "broken"], [PRJ, "broken"]]);
    expect(dialog()).toBeNull();
    expect(rows().map(row => row.querySelector(".media-file .truncate")?.textContent)).toEqual(["cam.mov"]);
    expect(pageLine()).toEqual(["The disk is full."]);
  });
});

it("takes a still's thumbnail from its first frame and a short clip's from its middle", async () => {
  const still = buildDb().media[PRJ]!.find(m => m.kind === "image")!;
  const media = [fixtureVideo({ id: "long", duration: 20 }), fixtureVideo({ id: "short", duration: 1.2 }), { ...still, id: "still" }];
  vi.spyOn(api, "frameUrl").mockImplementation((id, t, w) => `frame:${id}@${t}s/${w}`);
  await showMedia({ media }, async container => {
    // Video cards request sharper 640px frames; stills stay compact at 320px and take frame 0.
    expect([...container.querySelectorAll("img.media-thumb")].map(img => img.getAttribute("src")))
      .toEqual(["frame:long@1s/640", "frame:short@0.6s/640", "frame:still@0s/320"]);
  });
});

it("says nothing about where audio goes until the settings answer", async () => {
  const db = buildDb();
  let answer!: (settings: Awaited<ReturnType<typeof api.settings>>) => void;
  vi.spyOn(api, "settings").mockReturnValue(new Promise(resolve => { answer = resolve; }));
  await showMedia({ media: [fixtureVideo({ id: "cam", name: "cam.mov" })] }, async container => {
    // The OpenAI notice would flash here each time Media opens, also for an editor who transcribes on this computer.
    const notice = () => [...container.querySelectorAll("p")].find(p => /transcri/i.test(p.textContent ?? ""));
    expect(notice()).toBeUndefined();
    expect(container.querySelector("#media-file-types")?.textContent).toMatch(/MP4.*WAV.*JPEG/);
    await act(async () => answer({ settings: { ...db.settings, transcription: { ...db.settings.transcription, provider: "openai" } }, transcriptionAvailable: true }));
    expect(notice()?.textContent).toBe("Audio from imported files is sent to OpenAI for transcription.");
  });
});

it("says why imports won't be transcribed and offers the one fix", async () => {
  const db = buildDb();
  const cloud = { ...db.settings, transcription: { ...db.settings.transcription, provider: "openai" as const } };
  const read = vi.spyOn(api, "settings").mockResolvedValue({ settings: cloud, transcriptionAvailable: false, transcriptionIssue: "OpenAI transcription needs an API key." });
  const update = vi.spyOn(api, "updateSettings").mockImplementation(async () => {
    read.mockResolvedValue({ settings: db.settings, transcriptionAvailable: true });
    return { settings: db.settings };
  });
  await showMedia({ media: [] }, async container => {
    const notice = () => container.querySelector(".import-transcription-notice");
    expect(notice()!.textContent).toContain("OpenAI transcription needs an API key. Audio will be imported without a transcript.");
    await act(async () => notice()!.querySelector("button")!.click());
    expect(update).toHaveBeenCalledWith({ transcription: expect.objectContaining({ provider: "whispercpp" }) });
    // Local transcription now runs, and Media leaves out the note that says so.
    expect(notice()).toBeNull();
  });
  // showMedia restores every mock when it is done.
  const off = { ...db.settings, transcription: { ...db.settings.transcription, provider: "none" as const } };
  vi.spyOn(api, "settings").mockResolvedValue({ settings: off, transcriptionAvailable: false,
    transcriptionIssue: "CrisperWhisper is not installed. The bundled Whisper runtime is unavailable." });
  await showMedia({ media: [] }, async container => {
    const notice = container.querySelector(".import-transcription-notice")!;
    expect(notice.textContent).toContain("CrisperWhisper is not installed.");
    expect(notice.querySelector("a")?.textContent).toBe("Set up transcription");
    expect(notice.querySelector("a")?.getAttribute("href")).toBe("/settings#media");
  });
});

it("offers Choose files in an empty Media drawer, with no Skip for now", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const previous = useProjectStore.getState();
  const db = buildDb();
  const project = db.projects.find(p => p.id === PRJ)!;
  useProjectStore.setState({ current: { id: PRJ, project: { ...project, media: [] }, timeline: null, media: [], changes: [], notes: [], renders: [], tasks: [], taskEvents: {} } });
  vi.spyOn(api, "settings").mockResolvedValue({ settings: db.settings, transcriptionAvailable: true });
  vi.spyOn(api, "sourceCaches").mockResolvedValue({ caches: [] });
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () => root.render(<MemoryRouter>
      <MediaPage uploads={{ items: [], dismiss: vi.fn(), localImport: null, startPaths: vi.fn() }} onPlay={vi.fn()} />
    </MemoryRouter>));
    const labels = [...container.querySelectorAll("button")].map(b => b.textContent?.trim());
    expect(labels).toContain("Choose files");
    expect(labels).not.toContain("Skip for now");
  } finally {
    await act(() => root.unmount());
    container.remove();
    useProjectStore.setState(previous, true);
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});

it("rechecks missing links on opening Media and returning to Scarlet, without relinking or polling", async () => {
  const clip = fixtureVideo({ id: "camera", storage: "linked", path: "/Volumes/Work/camera.mov", missing: true });
  const read = vi.spyOn(api, "mediaStatus").mockRejectedValueOnce(new Error("Offline"))
    .mockResolvedValue({ media: [{ ...clip, missing: undefined }] });
  const relink = vi.spyOn(api, "relinkMedia");
  await showMedia({ media: [clip] }, async container => {
    expect(read).toHaveBeenCalledExactlyOnceWith(PRJ, [clip.id], false, expect.any(AbortSignal));
    expect(container.textContent).toContain("File missing");
    await act(async () => { window.dispatchEvent(new Event("focus")); });
    expect(container.textContent).not.toContain("File missing");
    expect(container.querySelector(".media-thumb-button")).not.toBeNull();
    await act(async () => { window.dispatchEvent(new Event("focus")); });
    expect(read).toHaveBeenCalledTimes(2);
    expect(relink).not.toHaveBeenCalled();
  });
});

it("ignores a late file check from a different computer with the same project and file names", async () => {
  const clip = fixtureVideo({ id: "camera", storage: "linked", path: "camera.mov", missing: true });
  let answer!: () => void;
  vi.spyOn(api, "mediaStatus").mockReturnValue(new Promise(resolve => {
    answer = () => resolve({ media: [{ ...clip, missing: undefined }] });
  }));
  await showMedia({ media: [clip] }, async container => {
    vi.spyOn(client, "api", "get").mockReturnValue(new Proxy(api, {}));
    await act(async () => answer());
    expect(container.textContent).toContain("File missing");
  });
});

it("shows linked status, flags missing linked media, relinks via native file picker, and explains non-destructive removal", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const previous = useProjectStore.getState();
  const db = buildDb();
  const project = db.projects.find(p => p.id === PRJ)!;
  const base = db.media[PRJ]!.find(m => m.kind === "video")!;
  const presentLinked: MediaAsset = { ...base, id: "med_linked_ok", name: "Studio A.mp4", path: "/Volumes/Work/Studio A.mp4", storage: "linked" };
  const missingLinked: MediaAsset = { ...base, id: "med_linked_missing", name: "B-Roll.mov", path: "/Volumes/External/B-Roll.mov", storage: "linked", missing: true };
  const failedLinked: MediaAsset = { ...base, id: "med_linked_failed", name: "Corrupt.mov", path: "/Volumes/Work/Corrupt.mov", storage: "linked", status: "failed", error: "Invalid data" };
  useProjectStore.setState({ current: {
    id: PRJ, project, timeline: null, media: [presentLinked, missingLinked, failedLinked],
    changes: [], notes: [], renders: [], tasks: [], taskEvents: {}, versions: [],
  } });
  vi.spyOn(api, "settings").mockResolvedValue({ settings: db.settings, transcriptionAvailable: true });
  vi.spyOn(api, "sourceCaches").mockResolvedValue({ caches: [] });
  vi.spyOn(client, "IS_DESKTOP", "get").mockReturnValue(true);
  const pick = vi.spyOn(desktop, "pickFile").mockResolvedValue("/Volumes/External/Moved/B-Roll.mov");
  const relink = vi.spyOn(api, "relinkMedia").mockResolvedValue({
    media: { ...missingLinked, path: "/Volumes/External/Moved/B-Roll.mov", missing: undefined },
  });
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () => root.render(<MemoryRouter><MediaPage uploads={{ items: [], dismiss: vi.fn(), localImport: null, startPaths: vi.fn() }} onPlay={vi.fn()} /></MemoryRouter>));
    const rows = [...container.querySelectorAll(".media-row")];
    expect(rows).toHaveLength(3);

    // 1. Present linked video shows a subtle Linked label with its full path in the tooltip.
    expect(rows[0]!.textContent).toContain("Linked");
    expect(rows[0]!.querySelector('[title="/Volumes/Work/Studio A.mp4"]')).not.toBeNull();

    // 2. Missing linked video renders a dimmed glyph (no broken img), File missing warning, and Locate file… button.
    expect(rows[1]!.querySelector("img")).toBeNull();
    expect(rows[1]!.querySelector(".media-thumb-button")).toBeNull();
    expect(rows[1]!.textContent).toContain("File missing");
    const locateBtn = [...rows[1]!.querySelectorAll("button")].find(b => b.textContent?.trim() === "Locate file…")!;
    expect(locateBtn).toBeTruthy();

    await act(async () => locateBtn.click());
    expect(pick).toHaveBeenCalledExactlyOnceWith("Locate B-Roll.mov");
    expect(relink).toHaveBeenCalledExactlyOnceWith(PRJ, "med_linked_missing", "/Volumes/External/Moved/B-Roll.mov");
    expect(useProjectStore.getState().current!.media.find(m => m.id === "med_linked_missing")?.missing).toBeUndefined();
    expect(rows[1]!.textContent).not.toContain("File missing");
    expect(rows[1]!.textContent).toContain("Linked");

    // 3. Removing a failed linked file confirms that the original file on disk will not be deleted.
    const removeBtn = rows[2]!.querySelector<HTMLButtonElement>('button[aria-label="Remove Corrupt.mov"]')!;
    await act(async () => removeBtn.click());
    expect(container.textContent).toContain("Your original file on disk will not be deleted.");
  } finally {
    await act(() => root.unmount());
    container.remove();
    useProjectStore.setState(previous, true);
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});

it("says why a file couldn't be located, not an earlier error still on the line", async () => {
  const cold = fixtureVideo({ id: "cold", name: "cold.mov" });
  const missing = fixtureVideo({ id: "med_missing", name: "B-Roll.mov", path: "/Volumes/External/B-Roll.mov", storage: "linked", missing: true });
  vi.spyOn(client, "IS_DESKTOP", "get").mockReturnValue(true);
  vi.spyOn(api, "sourceCache").mockRejectedValue(new Error("There isn’t room on this disk to cache the video."));
  vi.spyOn(desktop, "pickFile").mockResolvedValue("/Volumes/External/Moved/Other.mov");
  vi.spyOn(api, "relinkMedia").mockRejectedValue(new Error("That file isn’t the same recording."));
  await showMedia({ media: [cold, missing], caches: [{ mediaId: "cold", state: "uncached" }] }, async container => {
    const alert = () => container.querySelector('[role="alert"]')?.textContent;
    const press = (text: string) => act(async () => [...container.querySelectorAll("button")].find(b => b.textContent?.trim() === text)!.click());
    await press("Cache now");
    expect(alert()).toBe("There isn’t room on this disk to cache the video.");
    await press("Locate file…");
    expect(alert()).toBe("That file isn’t the same recording.");
  });
});

it("groups Raw files and Images, omits the Your edit strip, and lets the whole row open Notes mode without stealing inner buttons", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const previous = useProjectStore.getState();
  const db = buildDb();
  const project = db.projects.find(p => p.id === PRJ)!;
  const video = fixtureVideo({ id: "v1", name: "interview.mp4", transcriptId: "tr_1" });
  const audio = { ...db.media[PRJ]!.find(m => m.kind === "audio")!, id: "a1", name: "music.wav", transcriptId: undefined };
  const image = { ...db.media[PRJ]!.find(m => m.kind === "image")!, id: "i1", name: "logo.png" };
  useProjectStore.setState({ current: {
    id: PRJ, project, timeline: null, media: [video, audio, image], changes: [],
    notes: [{ id: "n1", projectId: PRJ, version: "v1", mediaId: "v1", time: 3, clipIds: [], text: "Hook", author: { type: "human", name: "Ana" }, state: "open" }],
    renders: [], tasks: [], taskEvents: {}, versions: [],
  } });
  vi.spyOn(api, "settings").mockResolvedValue({ settings: db.settings, transcriptionAvailable: true });
  vi.spyOn(api, "sourceCaches").mockResolvedValue({ caches: [{ mediaId: "v1", state: "ready" }] });
  const transcribe = vi.spyOn(api, "transcribe").mockResolvedValue({ task: db.tasks[0]! });
  const onPlay = vi.fn();
  const container = document.createElement("div");
  const root = createRoot(container);
  try {
    await act(async () => root.render(<MemoryRouter>
      <MediaDrawer openId="v1" onPlay={onPlay} onClose={vi.fn()}
        uploads={{ items: [], dismiss: vi.fn(), localImport: null, startPaths: vi.fn() }} />
    </MemoryRouter>));
    await act(async () => { await vi.dynamicImportSettled(); });

    // Add files sits in the Media drawer header alongside Close.
    expect(container.querySelector(".drawer-head")?.textContent).toContain("Add files");
    // Sections separate Raw files from Images, with no Your edit switcher strip above them.
    expect(container.querySelector(".media-edit-row")).toBeNull();
    expect(container.textContent).not.toContain("Your edit");
    expect([...container.querySelectorAll(".media-section-head")].map(h => h.textContent)).toEqual(["Raw files2", "Images1"]);

    // The open file is marked Watching, keeps its note count visible, and tucks finished Cached/Transcribed words away.
    const clipRows = [...container.querySelectorAll(".media-section:first-of-type .media-row")];
    expect(clipRows[0]!.className).toContain("is-watching");
    expect(clipRows[0]!.textContent).toContain("1 note");
    expect(clipRows[0]!.querySelector(".media-pill-watching")?.textContent).toBe("Watching");
    expect([...clipRows[0]!.querySelectorAll(".media-status")].every(s => s.classList.contains("is-quiet-done"))).toBe(true);
    // Clicking the already-open row does not re-trigger onPlay.
    await act(async () => (clipRows[0] as HTMLElement).click());
    expect(onPlay).not.toHaveBeenCalled();

    // Clicking Transcribe inside the second row starts transcription without opening Notes mode.
    const transcribeBtn = [...clipRows[1]!.querySelectorAll("button")].find(b => b.textContent === "Transcribe")!;
    await act(async () => transcribeBtn.click());
    expect(transcribe).toHaveBeenCalledExactlyOnceWith("a1");
    expect(onPlay).not.toHaveBeenCalled();

    // Clicking anywhere else on the card opens it in Notes mode.
    await act(async () => clipRows[1]!.querySelector<HTMLElement>(".media-name")!.click());
    expect(onPlay).toHaveBeenCalledExactlyOnceWith("a1");

    // Visual Grid structure: 2+ clips use the 2-column grid, audio gets a waveform poster, and Images use the compact tile grid.
    expect(container.querySelector(".media-grid")?.classList.contains("is-single")).toBe(false);
    expect(clipRows[1]!.querySelector(".media-poster-audio")).not.toBeNull();
    expect(container.querySelectorAll(".media-images-grid .media-image-tile")).toHaveLength(1);
  } finally {
    await act(() => root.unmount());
    useProjectStore.setState(previous, true);
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});

it("loads the first row of posters immediately and leaves later rows lazy", async () => {
  const media = ["one", "two", "three"].map(id => fixtureVideo({ id, name: id + ".mp4" }));
  await showMedia({ media }, async container => {
    expect([...container.querySelectorAll(".media-grid img.media-thumb")].map(img => img.getAttribute("loading")))
      .toEqual(["eager", "eager", "lazy"]);
  });
});

it("spans a lone raw clip full width and places Preparing N files beside Pause in the Raw files header", async () => {
  const only = fixtureVideo({ id: "solo", name: "solo.mp4" });
  await showMedia({ media: [only], caches: [{ mediaId: "solo", state: "caching", progress: 0.35 }] }, async container => {
    expect(container.querySelector(".media-grid")?.classList.contains("is-single")).toBe(true);
    expect(container.querySelector(".media-grid img.media-thumb")?.classList.contains("object-contain")).toBe(true);
    const head = container.querySelector(".media-section-head")!;
    expect(head.textContent).toContain("Raw files1");
    expect(head.textContent).toContain("Preparing 1 file");
    expect(head.querySelector('button[title="Pause media processing"]')?.textContent).toBe("Pause");
  });
});

it.each(["empty", "populated"])("adds a video from an online computer when the local project is %s", async library => {
  const here = { id: "here", name: "Laptop" };
  const studio = { id: "studio", name: "Mac Studio", online: true };
  vi.spyOn(linkedDevices, "useDeviceList").mockReturnValue({
    view: { state: "on", device: here, peers: [
      { ...here, online: true }, { id: "other", name: "Offline", online: true, status: "reconnecting" }, studio,
    ] },
    peers: [], refresh: vi.fn(), error: "",
  });
  const receive = vi.spyOn(linkedDevices, "deviceCall").mockResolvedValue({ ok: true });
  const peer = vi.spyOn(client, "clientForDevice").mockReturnValue(api);
  vi.spyOn(api, "libraryMedia").mockResolvedValue({
    canSendVideos: true,
    projects: [{ id: "prj_studio", name: "Studio Raw", files: [
      { id: "med_pick", name: "B-cam.mov", kind: "video", duration: 95, storage: "library", hash: "hash-b" },
      { id: "med_other", name: "A-cam.mov", kind: "video", duration: 12, storage: "library", hash: "hash-a" },
    ] }],
  });
  const media = library === "empty" ? [] : [fixtureVideo({ hash: "hash-a" })];
  await showMedia({ media }, async container => {
    const buttons = () => [...container.querySelectorAll("button")];
    const open = buttons().find(button => button.textContent?.trim() === "From another computer…")!;
    expect(!!open.closest(".media-empty")).toBe(library === "empty");
    await act(async () => open.click());
    expect(peer).toHaveBeenCalledWith(studio.id);
    expect(container.querySelector("dialog[open]")?.textContent).toContain("Videos on Mac Studio");
    expect(container.textContent.includes("Already in project")).toBe(library !== "empty");
    expect(container.querySelector('[aria-label="Videos from"]')).toBeNull();
    await act(async () => container.querySelector<HTMLInputElement>(".remote-video-row input")!.click());
    await act(async () => buttons().find(button => button.textContent?.trim() === "Add 1 video")!.click());
    expect(receive).toHaveBeenCalledWith("/receive", "POST", {
      source: studio.id, projectId: PRJ, videos: [{ id: "med_pick", source: "project", importId: expect.any(String) }],
    });
    expect(container.querySelector("dialog[open]")).toBeNull();
  });
});

it("shows only transfers into the current local project and hides the empty state while receiving", async () => {
  const job = { id: "in", projectId: PRJ, destination: "here", state: "sending" as const, name: "studio.mov", file: 1, files: 1, sent: 1, total: 10 };
  vi.spyOn(linkedDevices, "useDeviceList").mockReturnValue({
    view: { state: "on", device: { id: "here", name: "Laptop" }, peers: [{ id: "studio", name: "Mac Studio", online: true }] },
    peers: [], refresh: vi.fn(), error: "",
  });
  vi.spyOn(linkedDevices, "cachedComputer").mockReturnValue({ name: "Mac Studio" });
  const sends = vi.spyOn(linkedDevices, "useFileSends").mockReturnValue([
    { ...job, source: "studio" },
    { ...job, id: "out", destination: "studio", name: "outbound.mov" },
    { ...job, id: "elsewhere", source: "studio", name: "elsewhere.mov", projectId: "prj_other" },
  ]);
  await showMedia({ media: [] }, async container => {
    expect(sends).toHaveBeenCalledWith(true);
    expect(container.querySelectorAll(".file-send")).toHaveLength(1);
    expect(container.textContent).toContain("Receiving studio.mov from Mac Studio");
    expect(container.textContent).not.toContain("No media yet");
  });
});

it("offers adding videos already on the remote computer from Media and marks ones already in the project", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const previous = useProjectStore.getState();
  const db = buildDb();
  const project = db.projects.find(p => p.id === PRJ)!;
  const existing = fixtureVideo({ id: "med_in_here", name: "Already here.mp4", hash: "hash-here" });
  useProjectStore.setState({
    current: { id: PRJ, project: { ...project, media: [existing] }, timeline: null, media: [existing], changes: [], notes: [], renders: [], tasks: [], taskEvents: {}, versions: [] },
  });
  localStorage.setItem("scarlet.device.11111111-1111-4111-8111-111111111111", "Mac Studio");
  vi.spyOn(client, "activeDevice", "get").mockReturnValue("11111111-1111-4111-8111-111111111111");
  vi.spyOn(api, "settings").mockResolvedValue({ settings: db.settings, transcriptionAvailable: true });
  vi.spyOn(api, "sourceCaches").mockResolvedValue({ caches: [] });
  vi.spyOn(api, "libraryMedia").mockResolvedValue({
    projects: [
      { id: PRJ, name: project.name, files: [{ id: "med_in_here", name: "Already here.mp4", kind: "video", duration: 12, storage: "library", hash: "hash-here" }] },
      {
        id: "prj_other", name: "Studio Raw", files: [
          { id: "med_same_hash", name: "Already here copy.mp4", kind: "video", duration: 12, storage: "library", hash: "hash-here" },
          { id: "med_pick", name: "B-cam.mov", kind: "video", duration: 95, size: 4_000_000, storage: "library", hash: "hash-b" },
        ],
      },
    ],
  });
  const importedAsset = fixtureVideo({ id: "med_added", name: "B-cam.mov", hash: "hash-b" });
  const importMedia = vi.spyOn(api, "importMedia").mockResolvedValue({ media: importedAsset });
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () => root.render(
      <MemoryRouter>
        <MediaPage uploads={{ items: [], dismiss: vi.fn(), localImport: null, startPaths: vi.fn() }} onPlay={vi.fn()} />
      </MemoryRouter>,
    ));
    const fromStudio = [...container.querySelectorAll("button")].find(b => b.textContent?.includes("From Mac Studio"))!;
    expect(fromStudio).toBeTruthy();

    await act(async () => fromStudio.click());
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });

    const rows = [...container.querySelectorAll(".remote-video-row")];
    // Excludes the open project itself, puts selectable B-cam first, and marks the matching hash as already in project.
    expect(rows).toHaveLength(2);
    expect(rows[0]!.textContent).toContain("B-cam.mov");
    expect(rows[1]!.textContent).toContain("Already here copy.mp4");
    expect(rows[1]!.textContent).toContain("Already in project");

    const boxes = [...container.querySelectorAll<HTMLInputElement>('.remote-video-row input[type="checkbox"]')];
    expect(boxes[0]!.disabled).toBe(false);
    expect(boxes[1]!.disabled).toBe(true);

    await act(async () => boxes[0]!.click());
    const addBtn = [...container.querySelectorAll("button")].find(b => b.textContent?.trim() === "Add 1 video")!;
    await act(async () => addBtn.click());
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });

    expect(importMedia).toHaveBeenCalledWith(PRJ, expect.objectContaining({ mediaId: "med_pick" }));
    expect(useProjectStore.getState().current?.media.map(m => m.id)).toContain("med_added");
    expect(container.querySelector("dialog[open]")).toBeNull();
  } finally {
    await act(() => root.unmount());
    container.remove();
    localStorage.clear();
    useProjectStore.setState(previous, true);
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});

it("offers From <computer> in an empty remote Media drawer and matches format on first added video", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const previous = useProjectStore.getState();
  const db = buildDb();
  const blank = createProject("Blank remote");
  const updateProject = vi.fn().mockResolvedValue(blank);
  useProjectStore.setState({
    current: { id: blank.id, project: blank, timeline: null, media: [], changes: [], notes: [], renders: [], tasks: [], taskEvents: {}, versions: [] },
    updateProject,
  });
  localStorage.setItem("scarlet.device.22222222-2222-4222-8222-222222222222", "Mac Studio");
  vi.spyOn(client, "activeDevice", "get").mockReturnValue("22222222-2222-4222-8222-222222222222");
  vi.spyOn(api, "settings").mockResolvedValue({ settings: db.settings, transcriptionAvailable: true });
  vi.spyOn(api, "sourceCaches").mockResolvedValue({ caches: [] });
  vi.spyOn(api, "libraryMedia").mockResolvedValue({
    projects: [{ id: "prj_src", name: "Source", files: [{ id: "med_4k", name: "Master.mov", kind: "video", duration: 60, storage: "library" }] }],
  });
  vi.spyOn(api, "importMedia").mockResolvedValue({
    media: fixtureVideo({ id: "med_added_4k", name: "Master.mov", width: 3840, height: 2160, fps: 24 }),
  });
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () => root.render(
      <MemoryRouter>
        <MediaPage uploads={{ items: [], dismiss: vi.fn(), localImport: null, startPaths: vi.fn() }} onPlay={vi.fn()} />
      </MemoryRouter>,
    ));
    const labels = [...container.querySelectorAll("button")].map(b => b.textContent?.trim());
    expect(labels).toContain("Choose files");
    expect(labels.some(l => l?.includes("From Mac Studio"))).toBe(true);

    const fromStudio = [...container.querySelectorAll("button")].find(b => b.textContent?.includes("From Mac Studio"))!;
    await act(async () => fromStudio.click());
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });

    await act(async () => container.querySelector<HTMLInputElement>('.remote-video-row input[type="checkbox"]')!.click());
    const addBtn = [...container.querySelectorAll("button")].find(b => b.textContent?.trim() === "Add 1 video")!;
    await act(async () => addBtn.click());
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });

    expect(updateProject).toHaveBeenCalledWith(
      { settings: { aspect: "16:9", width: 3840, height: 2160, fps: 24 }, expectedFormat: { settings: blank.settings, head: blank.head } },
      blank.id,
    );
  } finally {
    await act(() => root.unmount());
    container.remove();
    localStorage.clear();
    useProjectStore.setState(previous, true);
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});

it.each(["empty", "populated"])("hides Google Drive in the %s Media drawer when linked imports are off", async state => {
  vi.spyOn(client, "activeDevice", "get").mockReturnValue("studio");
  vi.spyOn(drive, "connectors").mockReturnValue({
    ...drive.connectors(),
    status: vi.fn().mockResolvedValue({ configured: false, connected: false, allowLinked: false }),
    list: vi.fn().mockResolvedValue([]),
  });
  await showMedia({ media: state === "empty" ? [] : [fixtureVideo({})] }, async container => {
    expect(container.querySelector('button[title="Add files from Google Drive"]')).toBeNull();
    expect(container.textContent).toContain(state === "empty" ? "Choose files" : "Add files");
  });
});

it.each(["empty", "populated"])("adds Drive files from the %s Media drawer on the project computer", async state => {
  const host = "11111111-1111-4111-8111-111111111111";
  vi.spyOn(client, "activeDevice", "get").mockReturnValue(host);
  vi.spyOn(linkedDevices, "cachedComputer").mockReturnValue({ name: "Mac Studio" });
  const file = { id: "clip", name: "Camera.mov", size: 3_600_000_000 };
  const importFiles = vi.fn().mockResolvedValue(undefined);
  const source = vi.spyOn(drive, "connectors").mockReturnValue({
    ...drive.connectors(),
    status: vi.fn().mockResolvedValue({ connected: true, allowLinked: true }),
    search: vi.fn().mockResolvedValue({ files: [file] }),
    list: vi.fn().mockResolvedValue([]),
    importFiles,
  });
  await showMedia({ media: state === "empty" ? [] : [fixtureVideo({})] }, async container => {
    const button = (label: string) => [...container.querySelectorAll("button")].find(b => b.textContent?.trim() === label)!;
    const open = button("Google Drive");
    expect(!!open.closest(".media-empty")).toBe(state === "empty");
    await act(async () => open.click());
    expect(container.textContent).toContain("Files download directly to Mac Studio");
    await act(async () => container.querySelector<HTMLInputElement>('[aria-label="Google Drive files"] input')!.click());
    await act(async () => button("Add 1 file").click());
    expect(source).toHaveBeenLastCalledWith(host);
    expect(importFiles).toHaveBeenCalledExactlyOnceWith(PRJ, [file]);
    expect(container.querySelector("dialog[open]")).toBeNull();
  });
});

it("keeps file controls available while Drive is downloading the first clip", async () => {
  vi.spyOn(drive, "connectors").mockReturnValue({
    ...drive.connectors(),
    status: vi.fn().mockResolvedValue({ configured: true, connected: true, allowLinked: false }),
    list: vi.fn().mockResolvedValue([{ id: "transfer", name: "Take.mp4", size: 1024, received: 512, state: "downloading" }]),
  });
  await showMedia({ media: [] }, async container => {
    expect(container.querySelector(".media-empty")).toBeNull();
    expect(container.querySelector('progress[aria-label="Take.mp4"]')?.getAttribute("value")).toBe("512");
    expect(container.textContent).toContain("Add files");
    expect(container.querySelector('button[title="Add files from Google Drive"]')).not.toBeNull();
  });
});

const watchedRoute = `/projects/${PRJ}/watched-folders`;
const folderWatch = { id: "watch1", folder: "/Volumes/Rushes/Incoming", name: "Incoming", results: [] };
const changedFolder = (projectId: string) => new CustomEvent("scarlet:watched-folders", { detail: { projectId } });

it("starts watching only after the editor confirms the folder, project and new-file scope, and stops without removing media", async () => {
  vi.spyOn(client, "IS_DESKTOP", "get").mockReturnValue(true);
  const local = vi.spyOn(client, "localRequest").mockResolvedValueOnce({ folders: [] });
  const pick = vi.spyOn(desktop, "pickFolder").mockResolvedValueOnce(null).mockResolvedValue(folderWatch.folder);
  await showMedia({ drawer: true, media: [] }, async container => {
    const choose = () => container.querySelector<HTMLButtonElement>('.drawer-head [aria-label="Watch folder"]')!.click();
    const confirm = () => container.querySelector<HTMLButtonElement>("dialog dialog .btn-primary")!.click();
    expect(local).toHaveBeenCalledExactlyOnceWith("GET", watchedRoute, undefined, expect.objectContaining({ cache: "no-store" }));
    await act(async () => choose());
    expect(container.querySelector("dialog dialog")).toBeNull();
    await act(async () => choose());
    expect(pick).toHaveBeenCalledTimes(2);
    const dialog = container.querySelector("dialog dialog")!;
    expect(dialog.textContent).toContain(folderWatch.folder);
    expect(dialog.textContent).toContain(useProjectStore.getState().current!.project.name);
    expect(dialog.textContent).toContain("Existing files and subfolders are ignored.");
    await act(async () => dialog.querySelector<HTMLButtonElement>(".btn-ghost")!.click());
    expect(local).toHaveBeenCalledTimes(1);
    await act(async () => choose());
    local.mockRejectedValueOnce(new Error("This folder is unavailable."));
    await act(async () => confirm());
    expect(container.querySelector('dialog dialog [role="alert"]')?.textContent).toContain("unavailable");
    local.mockResolvedValueOnce({ watch: folderWatch }).mockResolvedValueOnce({ folders: [folderWatch] });
    await act(async () => confirm());
    expect(local).toHaveBeenCalledWith("POST", watchedRoute, { folder: folderWatch.folder });
    expect(container.querySelector("dialog dialog")).toBeNull();
    expect(container.querySelector("summary")?.textContent).toContain("Incoming · Waiting for new files");
    const stop = container.querySelector<HTMLButtonElement>('[aria-label="Stop watching Incoming"]')!;
    expect(stop.title).toContain("Files already added stay in the project.");
    local.mockRejectedValueOnce(new Error("Couldn’t stop watching."));
    await act(async () => stop.click());
    expect(container.textContent).toContain("Couldn’t stop watching.");
    expect(stop.disabled).toBe(false);
    let stopped!: () => void;
    local.mockReturnValueOnce(new Promise(resolve => { stopped = () => resolve({ ok: true }); }))
      .mockResolvedValueOnce({ folders: [] });
    await act(async () => stop.click());
    expect(flushSaves(true)).toBe("saving");
    await act(async () => stopped());
    expect(flushSaves(false)).toBe("ready");
    expect(local).toHaveBeenCalledWith("DELETE", watchedRoute + "/" + folderWatch.id);
    expect(container.querySelector('[aria-label="Watched folders"]')).toBeNull();
  });
});

it("refreshes recent watched imports for this project on change or reconnect, including missed and failed files", async () => {
  vi.spyOn(client, "IS_DESKTOP", "get").mockReturnValue(true);
  const local = vi.spyOn(client, "localRequest").mockRejectedValueOnce(new Error("Couldn’t read watched folders."));
  const outcomes = { ...folderWatch, error: "Reconnect the drive.", results: [
    { name: "take.wav", at: 20, mediaId: "med_narration" }, { name: "bad.mov", at: 10, error: "Unreadable video" },
  ] };
  await showMedia({ drawer: true, media: [fixtureVideo({})] }, async container => {
    expect(container.querySelector(".drawer-head")?.textContent).toContain("Watch folder");
    expect(container.querySelector(".drawer-head")?.textContent).toContain("Add files");
    expect(container.textContent).toContain("Couldn’t read watched folders.");
    local.mockResolvedValueOnce({ folders: [folderWatch] });
    await act(async () => container.querySelector<HTMLButtonElement>('[role="alert"] button')!.click());
    expect(container.textContent).not.toContain("Couldn’t read watched folders.");
    await act(async () => { window.dispatchEvent(changedFolder("elsewhere")); });
    expect(local).toHaveBeenCalledTimes(2);
    local.mockResolvedValueOnce({ folders: [outcomes] });
    await act(async () => { window.dispatchEvent(changedFolder(PRJ)); });
    const section = container.querySelector('[aria-label="Watched folders"]')!;
    expect(section.querySelector("summary")?.textContent).toContain("Recent imports · 1 added · 1 failed");
    expect(section.querySelector('[role="status"]')?.textContent).toContain("Reconnect the drive.");
    await act(async () => section.querySelector("summary")!.click());
    expect(section.textContent).toContain("take.wav · Added");
    expect(section.textContent).not.toContain("med_narration");
    expect(section.textContent).toContain("bad.mov · Unreadable video");
    local.mockResolvedValueOnce({ folders: [] });
    await act(async () => { window.dispatchEvent(new Event("scarlet:reconnected")); });
    expect(container.querySelector('[aria-label="Watched folders"]')).toBeNull();
  });
});

it("keeps folder watching and local folder names out of linked projects", async () => {
  vi.spyOn(client, "IS_DESKTOP", "get").mockReturnValue(true);
  vi.spyOn(client, "activeDevice", "get").mockReturnValue("11111111-1111-4111-8111-111111111111");
  const local = vi.spyOn(client, "localRequest");
  await showMedia({ drawer: true, media: [fixtureVideo({})] }, async container => {
    await act(async () => { window.dispatchEvent(changedFolder(PRJ)); });
    expect(local).not.toHaveBeenCalled();
    expect(container.querySelector('[aria-label="Watch folder"]')).toBeNull();
  });
});

it("discards a late folder picker and pending list when a different project opens", async () => {
  vi.spyOn(client, "IS_DESKTOP", "get").mockReturnValue(true);
  let picked!: (folder: string) => void, finish!: () => void;
  vi.spyOn(desktop, "pickFolder").mockReturnValue(new Promise(resolve => { picked = resolve; }));
  const local = vi.spyOn(client, "localRequest")
    .mockReturnValueOnce(new Promise(resolve => { finish = () => resolve({ folders: [folderWatch] }); }))
    .mockResolvedValueOnce({ folders: [] });
  await showMedia({ drawer: true, media: [] }, async container => {
    await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="Watch folder"]')!.click());
    const project = createProject("Second project");
    await act(async () => useProjectStore.setState({ current: { ...useProjectStore.getState().current!, id: project.id, project } }));
    expect(local.mock.calls[0]?.[3]?.signal?.aborted).toBe(true);
    await act(async () => { finish(); picked(folderWatch.folder); });
    expect(local).toHaveBeenCalledTimes(2);
    expect(local.mock.calls[1]?.[1]).toBe(`/projects/${project.id}/watched-folders`);
    expect(container.textContent).not.toContain(folderWatch.name);
    expect(container.querySelector("dialog dialog")).toBeNull();
  });
});
