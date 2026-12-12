// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fullRenderContext } from "@scarlet/shared";
import { buildDb, PRJ } from "../../lib/mock/fixtures";
import { api } from "../../lib/client";
import { player } from "../../lib/player";
import { usePlayerStore } from "../../stores/player";
import { useProjectStore, type ProjectData } from "../../stores/project";
import { useHostsStore } from "../../stores/hosts";
import { useUiStore } from "../../stores/ui";
import { clearVersionPlaces, saveVersionPlace } from "../../stores/versionPlaces";
import { SimpleWorkspace } from "../SimpleWorkspace";

function stubMedia() {
  const pausedByEl = new WeakMap<HTMLMediaElement, boolean>();
  const timeByEl = new WeakMap<HTMLMediaElement, number>();
  Object.defineProperty(HTMLMediaElement.prototype, "readyState", { configurable: true, get: () => 4 });
  Object.defineProperty(HTMLMediaElement.prototype, "duration", { configurable: true, get: () => 180 });
  Object.defineProperty(HTMLMediaElement.prototype, "currentTime", {
    configurable: true,
    get(this: HTMLMediaElement) { return timeByEl.get(this) ?? 0; },
    set(this: HTMLMediaElement, value: number) { timeByEl.set(this, value); },
  });
  Object.defineProperty(HTMLMediaElement.prototype, "paused", {
    configurable: true,
    get(this: HTMLMediaElement) { return pausedByEl.get(this) ?? true; },
  });
  Object.defineProperty(HTMLMediaElement.prototype, "play", {
    configurable: true,
    value: vi.fn(function (this: HTMLMediaElement) {
      pausedByEl.set(this, false);
      this.dispatchEvent(new Event("play"));
      return Promise.resolve();
    }),
  });
  Object.defineProperty(HTMLMediaElement.prototype, "pause", {
    configurable: true,
    value: vi.fn(function (this: HTMLMediaElement) {
      pausedByEl.set(this, true);
      this.dispatchEvent(new Event("pause"));
    }),
  });
  Object.defineProperty(HTMLMediaElement.prototype, "load", { configurable: true, value: vi.fn() });
}

async function click(target: Element) {
  await act(async () => {
    target.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  });
}

describe("version switching playhead behavior in SimpleWorkspace", () => {
  let container: HTMLDivElement;
  let root: ReturnType<typeof createRoot>;
  const oldUi = useUiStore.getState();
  const oldProject = useProjectStore.getState();
  const oldHosts = useHostsStore.getState();
  const oldPlayer = usePlayerStore.getState();

  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    stubMedia();
    localStorage.clear();
    clearVersionPlaces();
    useUiStore.setState(oldUi, true);
    usePlayerStore.setState({ ...oldPlayer, time: 0, duration: 0, playing: false, rate: 1, shuttleRate: 0 }, true);
    vi.spyOn(window, "matchMedia").mockImplementation(query => ({
      matches: true, media: query, onchange: null,
      addListener: vi.fn(), removeListener: vi.fn(), addEventListener: vi.fn(), removeEventListener: vi.fn(), dispatchEvent: vi.fn(),
    } as unknown as MediaQueryList));
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => {
      player.pause();
      root.unmount();
      player.detach();
    });
    container.remove();
    localStorage.clear();
    clearVersionPlaces();
    useUiStore.setState(oldUi, true);
    useProjectStore.setState(oldProject, true);
    useHostsStore.setState(oldHosts, true);
    usePlayerStore.setState(oldPlayer, true);
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  function setupWorkspace(opts?: {
    headNull?: boolean;
    branchId?: string;
    branches?: Array<{ name: string; head: string | null; aspect?: "16:9" | "9:16"; duration?: number }>;
  }) {
    const db = buildDb();
    const baseProject = db.projects.find(p => p.id === PRJ)!;
    const mainSettings: typeof baseProject.settings = { ...baseProject.settings, aspect: "16:9", width: 1920, height: 1080 };
    const verticalSettings: typeof baseProject.settings = { ...mainSettings, aspect: "9:16", width: 1080, height: 1920 };
    const mainHead = opts?.headNull ? null : baseProject.head!;
    const baseTimeline = structuredClone(db.timelines[baseProject.head!]!);
    const leadClip = baseTimeline.tracks[0]!.clips[0]!;
    if (leadClip.kind === "media") leadClip.sourceOut = leadClip.sourceIn + 180;

    const timelinesByVersion = new Map<string, typeof baseTimeline>();
    if (mainHead) timelinesByVersion.set(mainHead, baseTimeline);

    const branchesState = (opts?.branches ?? [{ name: "main", head: mainHead, aspect: "16:9" }]).map(b => {
      const settings = b.aspect === "9:16" ? verticalSettings : mainSettings;
      if (b.head && !timelinesByVersion.has(b.head)) {
        const tl = structuredClone(baseTimeline);
        tl.version = b.head;
        const first = tl.tracks[0]!.clips[0]!;
        if (first.kind === "media" && b.duration !== undefined) first.sourceOut = first.sourceIn + b.duration;
        timelinesByVersion.set(b.head, tl);
      }
      return { name: b.name, head: b.head, settings };
    });

    vi.spyOn(api, "renders").mockResolvedValue({ renders: [] });
    vi.spyOn(api, "preparePlayback").mockResolvedValue(undefined);
    vi.spyOn(api, "cutPlaybackFile").mockRejectedValue(new Error("Still streaming"));
    vi.spyOn(api, "sourceCaches").mockResolvedValue({ caches: [] });
    vi.spyOn(api, "settings").mockResolvedValue({ settings: db.settings, transcriptionAvailable: true });
    vi.spyOn(api, "skills").mockResolvedValue({ skills: [] });
    vi.spyOn(api, "waveform").mockImplementation(async (mediaId, from, to) => ({ mediaId, from, to, peaks: [0.2, 0.8] }));
    vi.spyOn(api, "cutReview").mockResolvedValue({ review: null });
    vi.spyOn(api, "retakes").mockResolvedValue({ groups: [] } as never);
    vi.spyOn(api, "threadEdits").mockRejectedValue(new Error("No engine in this test"));
    vi.spyOn(api, "branches").mockImplementation(async () => ({ branches: branchesState.map(b => ({ ...b })) }));
    vi.spyOn(api, "switchBranch").mockImplementation(async (_id, name, _eh, _eb, from, settings) => {
      const trimmed = name.trim();
      if (from !== undefined) {
        const nextSettings = settings?.aspect === "9:16" ? verticalSettings : mainSettings;
        branchesState.push({ name: trimmed, head: from, settings: nextSettings });
      }
      const target = branchesState.find(b => b.name === trimmed)!;
      return { project: { ...baseProject, branch: target.name, head: target.head, settings: target.settings } };
    });
    vi.spyOn(api, "renameBranch").mockImplementation(async (_id, oldName, nextName) => {
      const trimmed = nextName.trim();
      const entry = branchesState.find(b => b.name === oldName)!;
      entry.name = trimmed;
      const cur = useProjectStore.getState().current!.project;
      return { project: { ...cur, branch: cur.branch === oldName ? trimmed : cur.branch } };
    });
    vi.spyOn(api, "workspace").mockImplementation(async () => {
      const cur = useProjectStore.getState().current!;
      const tl = cur.project.head ? timelinesByVersion.get(cur.project.head) ?? baseTimeline : null;
      return { project: cur.project, timeline: tl, media: cur.media };
    });

    const project = { ...baseProject, branch: "main", branchId: opts?.branchId, head: mainHead, settings: mainSettings };
    const data: ProjectData = {
      id: PRJ,
      project,
      timeline: mainHead ? baseTimeline : null,
      media: project.media,
      changes: [],
      notes: [],
      renders: [],
      tasks: [],
      taskEvents: {},
      versions: db.versions[PRJ]!,
      branches: branchesState,
      fullRenderKeys: { context: fullRenderContext(project), preview: "preview", delivery: "delivery" },
    };

    useProjectStore.setState({ current: data, status: "ready" });
    return { timelinesByVersion, branchesState };
  }

  async function renderWorkspace(search = "") {
    await act(async () => {
      root.render(
        <MemoryRouter initialEntries={[`/p/${PRJ}${search}`]}>
          <SimpleWorkspace />
        </MemoryRouter>,
      );
    });
  }

  it.each([["", 42], ["?t=12", 12], ["?t=0", 0]] as const)(
    "returns to the last working time on reopen, deferring to an explicit link %s", async (search, expected) => {
      setupWorkspace();
      await renderWorkspace();
      await act(async () => { player.seek(42, true); });
      saveVersionPlace();
      await act(async () => { root.unmount(); player.detach(); });
      clearVersionPlaces();
      usePlayerStore.setState({ time: 0, duration: 0 });
      root = createRoot(container);
      await renderWorkspace(search);
      expect(usePlayerStore.getState().time).toBe(expected);
      expect(player.element()?.currentTime).toBe(expected);
      expect(usePlayerStore.getState().playing).toBe(false);
    },
  );

  it("resets the playhead and reused video element to 0:00 when switching to a same-head, same-aspect version for the first time", async () => {
    setupWorkspace({
      branches: [
        { name: "main", head: "v1", aspect: "16:9" },
        { name: "Extended", head: "v1", aspect: "16:9" },
      ],
    });
    // Ensure main's actual head matches the branch table.
    useProjectStore.setState(s => ({
      current: s.current ? {
        ...s.current,
        project: { ...s.current.project, head: "v1" },
        timeline: s.current.timeline ? { ...s.current.timeline, version: "v1" } : null,
      } : null,
    }));
    await renderWorkspace();

    const videoBefore = player.element()!;
    expect(videoBefore).toBeTruthy();

    await act(async () => { player.seek(45, true); });
    expect(usePlayerStore.getState().time).toBe(45);
    expect(videoBefore.currentTime).toBe(45);

    // Switch to Extended for the first time via the Versions menu.
    await click(container.querySelector(".version-pill")!);
    const extendedRow = [...container.querySelectorAll<HTMLButtonElement>(".version-row-select")]
      .find(b => b.textContent?.includes("Extended"))!;
    await click(extendedRow);

    expect(useProjectStore.getState().current?.project.branch).toBe("Extended");
    expect(usePlayerStore.getState().time).toBe(0);
    // Even when the video element was reused without remounting, its currentTime is seeked to 0.
    expect(player.element()?.currentTime).toBe(0);

    // Scrub Extended to 12s, then return to Main -> restores 45s on both store and video element.
    await act(async () => { player.seek(12, true); });
    expect(usePlayerStore.getState().time).toBe(12);

    await click(container.querySelector(".version-pill")!);
    const mainRow = [...container.querySelectorAll<HTMLButtonElement>(".version-row-select")]
      .find(b => b.textContent?.includes("Main"))!;
    await click(mainRow);

    expect(useProjectStore.getState().current?.project.branch).toBe("main");
    expect(usePlayerStore.getState().time).toBe(45);
    expect(player.element()?.currentTime).toBe(45);
  });

  it("starts a replacement mix at zero after reconnecting, even with the same name and timeline", async () => {
    setupWorkspace({ branchId: "original" });
    await renderWorkspace();
    await act(async () => { player.seek(45, true); });
    expect(player.element()?.currentTime).toBe(45);
    // A linked editor deleted and recreated the mix while this window was away.
    const current = useProjectStore.getState().current!;
    await act(async () => {
      useProjectStore.setState({ current: { ...current, project: { ...current.project, branchId: "replacement" } } });
    });
    expect(usePlayerStore.getState().time).toBe(0);
    expect(player.element()?.currentTime).toBe(0);
  });

  it("keeps playback going when another computer renames the active mix", async () => {
    setupWorkspace({ branchId: "original" });
    await renderWorkspace();
    await act(async () => {
      player.seek(45, true);
      player.play();
    });
    expect(usePlayerStore.getState().playing).toBe(true);
    const current = useProjectStore.getState().current!;
    await act(async () => {
      useProjectStore.setState({ current: { ...current, project: { ...current.project, branch: "Renamed" } } });
    });
    expect(usePlayerStore.getState().playing).toBe(true);
    expect(usePlayerStore.getState().time).toBe(45);
  });

  it("starts at 0:00 when creating a new version before any edit (head: null on source footage)", async () => {
    setupWorkspace({ headNull: true });
    await renderWorkspace();

    const videoBefore = player.element()!;
    expect(videoBefore).toBeTruthy();
    await act(async () => { player.seek(33, true); });
    expect(usePlayerStore.getState().time).toBe(33);
    expect(videoBefore.currentTime).toBe(33);

    // Create a new Shorts version from unedited footage.
    await click(container.querySelector(".version-pill")!);
    await click(container.querySelector(".version-new-btn")!);
    const input = document.querySelector<HTMLInputElement>("#new-version-name")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "Shorts");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => {
      document.querySelector<HTMLFormElement>("#new-version-form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });

    expect(useProjectStore.getState().current?.project.branch).toBe("Shorts");
    expect(usePlayerStore.getState().time).toBe(0);
    expect(player.element()?.currentTime).toBe(0);
  });

  it("starts each unvisited clip at 0:00, restores visited versions, keeps playhead on rename, and clamps shortened versions", async () => {
    const { timelinesByVersion } = setupWorkspace({
      branches: [
        { name: "main", head: "v_main", aspect: "16:9", duration: 180 },
        { name: "Clip 1", head: "v_clip1", aspect: "9:16", duration: 45 },
        { name: "Clip 2", head: "v_clip2", aspect: "9:16", duration: 30 },
      ],
    });
    useProjectStore.setState(s => ({
      current: s.current ? {
        ...s.current,
        project: { ...s.current.project, head: "v_main" },
        timeline: timelinesByVersion.get("v_main")!,
      } : null,
    }));
    await renderWorkspace();

    await act(async () => { player.seek(90, true); });
    expect(usePlayerStore.getState().time).toBe(90);

    // Switch to Clip 1 for the first time -> 0:00.
    await click(container.querySelector(".version-pill")!);
    await click([...container.querySelectorAll<HTMLButtonElement>(".version-row-select")].find(b => b.textContent?.includes("Clip 1"))!);
    expect(usePlayerStore.getState().time).toBe(0);

    // Move Clip 1 to 15s, then rename active Clip 1 -> Hook -> playhead stays at 15s!
    await act(async () => { player.seek(15, true); });
    await click(container.querySelector(".version-pill")!);
    await click(container.querySelector('button[aria-label="Rename Clip 1"]')!);
    const renameInput = container.querySelector<HTMLInputElement>(".version-rename-input")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(renameInput, "Hook");
      renameInput.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => {
      container.querySelector<HTMLFormElement>(".version-rename-form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    expect(useProjectStore.getState().current?.project.branch).toBe("Hook");
    expect(usePlayerStore.getState().time).toBe(15);

    // Switch to Clip 2 for the first time -> 0:00 (Versions menu stays open after rename).
    await click([...container.querySelectorAll<HTMLButtonElement>(".version-row-select")].find(b => b.textContent?.includes("Clip 2"))!);
    expect(usePlayerStore.getState().time).toBe(0);

    // Switch back to Hook -> restores 15s.
    await click(container.querySelector(".version-pill")!);
    await click([...container.querySelectorAll<HTMLButtonElement>(".version-row-select")].find(b => b.textContent?.includes("Hook"))!);
    expect(usePlayerStore.getState().time).toBe(15);

    // Shorten Main in the background from 180s to 20s, then switch back to Main -> clamps saved 90s into [0, 20].
    const shorterMain = structuredClone(timelinesByVersion.get("v_main")!);
    const mainClip = shorterMain.tracks[0]!.clips[0]!;
    if (mainClip.kind === "media") mainClip.sourceOut = mainClip.sourceIn + 20;
    timelinesByVersion.set("v_main", shorterMain);

    await click(container.querySelector(".version-pill")!);
    await click([...container.querySelectorAll<HTMLButtonElement>(".version-row-select")].find(b => b.textContent?.includes("Main"))!);
    expect(usePlayerStore.getState().time).toBeLessThanOrEqual(20);
    expect(usePlayerStore.getState().time).toBeGreaterThan(19);
  });
});
