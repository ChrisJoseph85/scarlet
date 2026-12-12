// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ADD_MESSAGE, fullRenderContext, REVISED_CHECK, ScarletApiError, Task } from "@scarlet/shared";
import { applyOps, makeMediaClip, makeTrack, timelineDuration } from "@scarlet/timeline";
import { ProjectDeskContext } from "../../components/shell/ProjectDeskContext";
import { ProjectTabCache } from "../../stores/projectTabCache";
import { buildDb, PRJ } from "../../lib/mock/fixtures";
import { buildThreads } from "../../lib/threads";
import * as client from "../../lib/client";
import * as previews from "../../components/review/previewFrame";
import { api } from "../../lib/client";
import { recordUndo, undoLast, useUndoStore } from "../../lib/undo";
import { captureProjectPlace } from "../../lib/updatePlace";
import { startFocusRing } from "../../lib/focusRing";
import { player } from "../../lib/player";
import { useProjectStore, type ProjectData } from "../../stores/project";
import { useHostsStore } from "../../stores/hosts";
import { usePlayerStore } from "../../stores/player";
import { useUiStore } from "../../stores/ui";
import { SimpleWorkspace } from "../SimpleWorkspace";
import { WORKING_HIGHLIGHT_MS } from "./Workspace";
import { LINGER_FADE_MS, LINGER_MS } from "../../lib/reviewTabs";
import { openOptions } from "../../../test/selectOption";

function stubMedia() {
  Object.defineProperty(HTMLMediaElement.prototype, "pause", { configurable: true, value: vi.fn() });
  Object.defineProperty(HTMLMediaElement.prototype, "play", { configurable: true, value: vi.fn(() => Promise.resolve()) });
  Object.defineProperty(HTMLMediaElement.prototype, "load", { configurable: true, value: vi.fn() });
}

describe("the workspace and its column of edits", () => {
  let container: HTMLDivElement;
  let root: ReturnType<typeof createRoot>;
  const initialUi = useUiStore.getState();
  const oldUi = initialUi;
  const oldProject = useProjectStore.getState();

  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    stubMedia();
    localStorage.clear();
    useUiStore.setState(initialUi, true);
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    localStorage.clear();
    useUiStore.setState(initialUi, true);
    useProjectStore.setState(oldProject, true);
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  function setupReview() {
    const db = buildDb();
    const project = db.projects.find(p => p.id === PRJ)!;
    const asking = Task.parse({
      id: "task_ask",
      projectId: PRJ,
      kind: "edit",
      agent: "claude",
      instruction: "Tighten the opening",
      state: "waiting_for_user",
      question: "How tight should I cut the intro?",
      questionChoices: ["Keep the setup", "Jump straight in"],
      createdBy: { type: "human", name: "Editor" },
      changeIds: [],
      createdAt: "2026-11-24T10:00:00.000Z",
    });
    const data: ProjectData = {
      id: PRJ,
      project,
      timeline: db.timelines[project.head!]!,
      media: project.media,
      changes: db.changes,
      notes: db.notes,
      renders: db.renders,
      tasks: [...db.tasks.filter(t => t.state !== "waiting_for_user" && t.state !== "running"), asking],
      taskEvents: db.taskEvents,
      versions: db.versions[PRJ]!,
      fullRenderKeys: { context: fullRenderContext(project), preview: db.renders.find(r => r.kind === "full")!.key, delivery: "current-delivery" },
    };
    useProjectStore.setState({ current: data, status: "ready", load: vi.fn(), refreshHead: vi.fn(), loadTaskEvents: vi.fn().mockResolvedValue(undefined) });
    vi.spyOn(api, "renders").mockResolvedValue({ renders: [] });
    vi.spyOn(api, "preparePlayback").mockResolvedValue(undefined);
    vi.spyOn(api, "cutPlaybackFile").mockRejectedValue(new Error("Still streaming"));
    vi.spyOn(api, "sourceCaches").mockResolvedValue({ caches: [] });
    vi.spyOn(api, "recordEditReview").mockResolvedValue(undefined);
    vi.spyOn(api, "settings").mockResolvedValue({ settings: db.settings, transcriptionAvailable: true });
    vi.spyOn(api, "skills").mockResolvedValue({ skills: [] });
    vi.spyOn(api, "waveform").mockImplementation(async (mediaId, from, to) => ({ mediaId, from, to, peaks: [0.2, 0.8] }));
    vi.spyOn(api, "cutReview").mockResolvedValue({ review: null });
    vi.spyOn(api, "retakes").mockResolvedValue({ groups: [] } as never);
    vi.spyOn(api, "threadEdits").mockResolvedValue({
      version: project.head!,
      edits: [
        { changeId: db.changes[0]!.id, spot: 0, label: "Cut the false start", range: { start: 0, end: 2 }, previous: [], check: "Check the join." },
        { changeId: db.changes[0]!.id, spot: 1, label: "Quiet music bed", range: { start: 0, end: 10 }, previous: [] },
      ],
    });

    return { db, data };
  }

  describe("the edit target picker", () => {
    const draft = "Lower the music under his voice.";
    const target = () => container.querySelector<HTMLElement>('.composer-actions [role="combobox"][aria-label="Edit target"]')!;
    const field = () => container.querySelector<HTMLTextAreaElement>(".composer-input textarea")!;
    const timecode = () => container.querySelector<HTMLButtonElement>(".composer-actions .composer-aim-time")!;
    const hosts = useHostsStore.getState();
    const playerState = usePlayerStore.getState();
    afterEach(async () => {
      await act(async () => {
        useHostsStore.setState(hosts, true);
        usePlayerStore.setState(playerState, true);
      });
    });

    async function start() {
      const { db, data } = setupReview();
      const createNote = vi.fn().mockResolvedValue({ note: db.notes[0] });
      useHostsStore.setState({ hosts: db.hosts });
      useProjectStore.setState({ current: { ...data, tasks: [], changes: [] }, createNote });
      await act(async () => root.render(<MemoryRouter><SimpleWorkspace /></MemoryRouter>));
      await act(async () => useUiStore.getState().setAgentDraft(draft));
      expect(target()?.textContent).toBe("Whole video");
      return createNote;
    }

    async function choose(label: string) {
      const options = await openOptions(target());
      const option = options.find(o => o.textContent?.startsWith(label))!;
      // The popup lives outside the composer. A press in it must not clear the current range as an outside click.
      for (const type of ["pointerdown", "pointerup"]) {
        await act(async () => { option.dispatchEvent(new PointerEvent(type, { bubbles: true, button: 0, isPrimary: true, pointerId: 1 })); });
      }
      await act(async () => option.click());
    }

    async function drag(selector: string, from: number, to: number) {
      const slider = container.querySelector<HTMLElement>(".timeline-slider")!;
      slider.getBoundingClientRect = () => new DOMRect(0, 0, Number(slider.getAttribute("aria-valuemax")) * 20, 100);
      const pointer = (type: string, seconds: number) => new PointerEvent(type, {
        bubbles: true, button: 0, isPrimary: true, pointerId: 1, clientX: seconds * 20, clientY: 60,
      });
      await act(async () => {
        slider.querySelector(selector)!.dispatchEvent(pointer("pointerdown", from));
        document.dispatchEvent(pointer("pointermove", to));
        document.dispatchEvent(pointer("pointerup", to));
      });
    }

    it.each(["Whole video", "a selected range"])("opens the menu flush above the button for %s", async state => {
      await start();
      if (state === "a selected range") {
        await choose("Select range");
        await drag(".timeline-lanes", 4, 9);
      }
      const button = target();
      const control = button.closest<HTMLElement>(".composer-timeline-label, .composer-picked-target")!;
      const bounds = new DOMRect(51, window.innerHeight - 50, state === "Whole video" ? 100 : 154, 26);
      control.getBoundingClientRect = () => bounds;
      // On a selected range only the little chevron inside the control opens the menu.
      button.getBoundingClientRect = () => state === "Whole video" ? bounds : new DOMRect(bounds.right - 42, bounds.top + 2, 20, 22);
      container.querySelector<HTMLElement>(".composer-box")!.getBoundingClientRect = () => new DOMRect(12, bounds.top - 90, 355, 130);
      const [option] = await openOptions(button);
      const menu = option!.closest<HTMLElement>('[role="listbox"]')!;
      // Give the portal its measured size and let the normal window resize handler position it.
      Object.defineProperties(menu, { scrollHeight: { value: 115 }, offsetHeight: { value: 117 }, offsetWidth: { value: 210 } });
      await act(async () => { window.dispatchEvent(new Event("resize")); });
      expect(Math.abs(parseFloat(menu.style.top) + menu.offsetHeight - bounds.top)).toBeLessThanOrEqual(1);
      expect(parseFloat(menu.style.left)).toBe(bounds.left);
      await act(async () => button.click());
    });

    it.each([0, 6.5])("targets the frame at %s seconds without writing a timestamp into the request", async time => {
      const createNote = await start();
      await act(async () => usePlayerStore.getState().setTime(time, true));
      await choose("Current frame");
      expect(useUiStore.getState().agentContext).toMatchObject({ time });
      expect(field().value).toBe(draft);
      await act(async () => container.querySelector<HTMLButtonElement>(".composer-send")!.click());
      expect(createNote).toHaveBeenCalledWith(PRJ, expect.objectContaining({ text: draft, time, end: undefined }));
    });

    it("can select before typing, cancel with × and use Backspace and Undo on an empty draft", async () => {
      await start();
      await act(async () => useUiStore.getState().setAgentDraft(""));
      await choose("Select range");
      await act(async () => container.querySelector<HTMLButtonElement>(".composer-picking-range")!.click());
      expect(target().textContent).toBe("Whole video");
      await choose("Select range");
      await drag(".timeline-lanes", 9, 4);
      expect(field().value).toBe("");
      expect(timecode().textContent).toBe("0:04 – 0:09");
      const press = (key: string, metaKey = false) => act(async () => {
        field().dispatchEvent(new KeyboardEvent("keydown", { key, metaKey, bubbles: true, cancelable: true }));
      });
      await press("Backspace");
      expect(target().textContent).toBe("Whole video");
      await press("z", true);
      expect(timecode().textContent).toBe("0:04 – 0:09");
      expect(field().value).toBe("");
    });

    it("does not submit a draft while the timeline is waiting for a selection", async () => {
      const createNote = await start();
      await choose("Current frame");
      await choose("Select range");
      expect(container.querySelector<HTMLButtonElement>(".composer-send")!.disabled).toBe(true);
      await act(async () => {
        field().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
      });
      expect(createNote).not.toHaveBeenCalled();
      expect(field().value).toBe(draft);
      await act(async () => container.querySelector<HTMLButtonElement>(".composer-picking-range")!.click());
      expect(container.querySelector<HTMLButtonElement>(".composer-send")!.disabled).toBe(false);
      expect(timecode()).not.toBeNull();
    });

    it("can target the whole video while keeping a timestamp in the message", async () => {
      await start();
      const words = "Use the look at 0:05 throughout.";
      await act(async () => useUiStore.getState().setAgentDraft(words));
      expect(timecode().textContent).toBe("0:05");
      await choose("Whole video");
      expect(target().textContent).toBe("Whole video");
      expect(useUiStore.getState().agentContext).toBe("whole");
      expect(field().value).toBe(words);
    });

    it("marks a range by dragging on the filmstrip, adjusts its end and sends just that range", async () => {
      const createNote = await start();
      await choose("Select range");
      expect(container.textContent).toContain("Drag to select a range");
      await drag(".timeline-lanes", 4, 9);
      expect(container.textContent).not.toContain("Drag to select a range");
      expect(timecode().textContent).toBe("0:04 – 0:09");
      await drag(".timeline-range-handle.is-end", 9, 11);
      expect(timecode().textContent).toBe("0:04 – 0:11");
      expect(field().value).toBe(draft);
      await act(async () => container.querySelector<HTMLButtonElement>(".composer-send")!.click());
      expect(createNote).toHaveBeenCalledWith(PRJ, expect.objectContaining({ text: draft, time: 4, end: 11 }));
      expect(target().textContent).toBe("Whole video");
      expect(container.querySelector(".timeline-range")).toBeNull();
    });

    it("keeps the draft and original selection when Escape cancels a replacement, then clears with ×", async () => {
      await start();
      await choose("Select range");
      await drag(".timeline-lanes", 4, 9);
      await choose("Select range");
      expect(container.textContent).toContain("Drag to select a range");
      await act(async () => { document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })); });
      expect(container.textContent).not.toContain("Drag to select a range");
      expect(timecode().textContent).toBe("0:04 – 0:09");
      expect(container.querySelector(".timeline-range")).not.toBeNull();
      await act(async () => container.querySelector<HTMLButtonElement>(".composer-actions .composer-aim-clear")!.click());
      expect(target().textContent).toBe("Whole video");
      expect(container.querySelector(".timeline-range")).toBeNull();
      expect(field().value).toBe(draft);
    });
  });

  it("keeps the review headings in place without claiming that an unread project is empty", async () => {
    const { data } = setupReview();
    const reading = { ...data, tasks: [], changes: [], notes: [], reviewStatus: "loading" as const };
    useProjectStore.setState({ current: reading });
    await act(async () => root.render(<MemoryRouter><SimpleWorkspace /></MemoryRouter>));
    const rail = container.querySelector(".review-rail")!;
    const heading = container.querySelector(".simple-header h2.review-sec");
    expect(heading?.textContent).toBe("Needs review");
    expect(rail.textContent).toContain("Loading edits…");
    expect(rail.querySelector(".review-sec-num, .simple-review-empty, .review-rail-end")).toBeNull();
    expect(container.querySelectorAll(".review-sec")).toHaveLength(3);
    await act(async () => useProjectStore.setState({ current: data }));
    expect(container.querySelector(".simple-header h2.review-sec")).toBe(heading);
    expect(rail.textContent).not.toContain("Loading edits…");
    expect(container.querySelectorAll(".review-sec-num")).toHaveLength(3);
    expect(heading?.querySelector(".review-sec-num")?.textContent).not.toBe("0");
  });

  it("restores an open tab’s edit rows and counts while checking for changes", async () => {
    const { data } = setupReview();
    const change = data.changes.find(c => c.id === "chg_approved_2")!;
    const current = { ...data, changes: [change], tasks: [], notes: [] };
    useProjectStore.setState({ current });
    const cache = new ProjectTabCache();
    const desk = { cache, reportStatus: vi.fn(), leavingForLibrary: vi.fn() };
    const mount = () => act(async () => root.render(
      <ProjectDeskContext.Provider value={desk}><MemoryRouter><SimpleWorkspace /></MemoryRouter></ProjectDeskContext.Provider>,
    ));
    const rail = () => container.querySelector(".review-rail")!;
    const edits = (label: string) => ({ version: data.project.head!, edits: [
      { changeId: change.id, spot: 0, label, range: { start: 1, end: 2 }, previous: [], check: "Check the join." },
    ] });
    const read = vi.mocked(api.threadEdits).mockResolvedValue(edits("Original edit"));
    await mount();
    expect(rail().textContent).toContain("Original edit");
    await act(async () => root.render(null));
    cache.remember(current);
    let finish!: () => void;
    read.mockClear().mockImplementation(() => new Promise(resolve => {
      finish = () => resolve(edits("Updated edit"));
    }));
    await mount();
    expect(read).toHaveBeenCalled();
    expect(rail().textContent).toContain("Original edit");
    expect(container.querySelector(".simple-header h2.review-sec")?.textContent).toBe("Needs review1");
    expect(rail().getAttribute("aria-busy")).toBe("false");
    await act(async () => finish());
    expect(rail().textContent).toContain("Updated edit");
    await act(async () => root.render(null));
    useProjectStore.setState({ current: { ...current, project: { ...current.project, head: "new-cut" } } });
    await mount();
    expect(rail().textContent).toContain("Loading edits…");
    expect(rail().textContent).not.toContain("Updated edit");
    await act(async () => finish());
  });

  it("keeps questions available without counting conversations as completed edits while the first lists load", async () => {
    const { data } = setupReview();
    const change = data.changes.find(c => c.id === "chg_approved_2")!;
    const asking = data.tasks.find(t => t.id === "task_ask")!;
    useProjectStore.setState({ current: { ...data, changes: [change], tasks: [asking], notes: [] } });
    let finish!: () => void;
    vi.mocked(api.threadEdits).mockImplementation(() => new Promise(resolve => {
      finish = () => resolve({ version: data.project.head!, edits: [1, 4, 7].map((start, spot) => ({
        changeId: change.id, spot, label: "Edit " + spot, range: { start, end: start + 1 }, previous: [],
      })) });
    }));
    await act(async () => root.render(<MemoryRouter><SimpleWorkspace /></MemoryRouter>));
    const rail = container.querySelector(".review-rail")!;
    const done = rail.querySelector(".review-rail-foot > .review-sec:last-of-type")!;
    expect(rail.querySelector(".review-rail-list .conversation-row")).not.toBeNull();
    expect(done.textContent).toBe("Done");
    await act(async () => finish());
    expect(done.textContent).toBe("Done3");
  });

  it.each(["undo conflict", "ordinary stop"])("keeps a saved revision in its conversation after an %s", async reason => {
    const { data } = setupReview();
    const conflict = reason === "undo conflict";
    const original = data.changes.find(c => c.id === "chg_approved_1")!;
    const revised = data.changes.find(c => c.id === "chg_approved_2")!;
    const owner = Task.parse({
      id: "demos", projectId: PRJ, kind: "edit", agent: "claude", instruction: "Review the demos",
      state: "done", createdBy: { type: "human", name: "Editor" }, changeIds: [original.id],
      createdAt: "2026-11-24T10:00:00.000Z", finishedAt: "2026-11-24T10:01:00.000Z",
    });
    const message = "Use the screen recording’s audio and remove my camera.";
    const range = { start: 2, end: 4 };
    const task = Task.parse({
      ...owner, id: conflict ? "undo-revision" : "stopped-revision", instruction: message, state: "cancelled",
      context: { threadId: owner.id, changeId: original.id, editIndex: 0, time: 2, end: 4, message },
      changeIds: [revised.id], createdAt: "2026-11-24T10:02:00.000Z", startedAt: "2026-11-24T10:02:01.000Z", finishedAt: "2026-11-24T10:03:00.000Z",
    });
    const edits = ["Removed both cameras", "Switched to screen audio"].map((label, spot) => ({
      label, spot, changeId: revised.id, range, kind: "overlay" as const, check: "Check the demos.", previous: [{ changeId: original.id, spot }],
    }));
    const changes = [
      { ...revised, taskId: task.id, threadId: owner.id, ranges: [range],
        timelineEdits: edits.map(e => ({ label: e.label, range, replaces: e.previous[0] })) },
      { ...original, taskId: owner.id, threadId: owner.id, ranges: [range],
        timelineEdits: [{ label: "Camera", range }, { label: "Audio", range }] },
    ];
    vi.mocked(api.threadEdits).mockResolvedValue({ version: data.project.head!, edits });
    const createTask = vi.fn().mockResolvedValue({ task });
    const retryTask = vi.fn().mockResolvedValue({ task });
    useProjectStore.setState({ current: { ...data, changes, tasks: [task, owner], notes: [], taskEvents: {} }, createTask, retryTask });
    if (conflict) {
      const listening = Task.parse({ ...task, id: "sound", kind: "listen_check", state: "running",
        context: { checksTaskId: task.id, listenCheck: { version: revised.toVersion, from: 1, to: 5, question: "How does this sound?" } } });
      const project = { changes, tasks: [{ ...task, state: "running" as const }, owner], handOffs: [listening] };
      vi.spyOn(api, "cancelTask").mockResolvedValue({ task });
      recordUndo({ kind: "revision", projectId: PRJ, taskId: task.id });
      const revert = vi.fn().mockRejectedValue(new ScarletApiError(409, "revert_conflict",
        "Couldn’t keep “Trim” while undoing this edit: a later edit also depends on the timing of this edit. The edit is unchanged."));
      await undoLast(PRJ, project, revert, undefined, { getProject: () => project });
      expect(api.cancelTask).toHaveBeenCalledWith(task.id, false, true);
      expect(revert).toHaveBeenCalledOnce();
      useUndoStore.setState({ error: undefined, notice: undefined });
    }
    await act(async () => root.render(<MemoryRouter><SimpleWorkspace /></MemoryRouter>));
    const list = container.querySelector(".review-rail-list")!;
    expect(list.querySelectorAll(".with-poster")).toHaveLength(2);
    expect(list.querySelector(".subunit")).toBeNull();
    expect(list.textContent).not.toContain(message);
    const dots = () => list.querySelectorAll<HTMLButtonElement>(".edit-conversation button[data-undo-notice]");
    expect(dots()).toHaveLength(1);
    expect(dots()[0]!.getAttribute("aria-label")).toContain("Removed both cameras");
    await act(async () => dots()[0]!.click());
    const panel = container.querySelector<HTMLElement>("#conversation-panel")!;
    expect(panel.textContent).toContain(message);
    expect(panel.textContent).toContain("Both edits are still applied");
    expect(panel.textContent).toContain("Review 2 edits");
    expect(panel.textContent).not.toContain("Made 2 edits");
    const button = (label: string) => [...panel.querySelectorAll("button")].find(b => b.textContent === label);
    if (conflict) {
      expect(panel.textContent).toContain("Couldn’t undo these edits");
      expect(panel.textContent).toContain("a later edit depends on their timing");
      expect(button("Resume")).toBeUndefined();
      await act(async () => button("Finish audio check")!.click());
      expect(createTask).toHaveBeenCalledExactlyOnceWith(PRJ, expect.objectContaining({
        instruction: expect.stringContaining("leave the edit unchanged"),
        context: expect.objectContaining({ threadId: owner.id, time: 1, end: 5, version: data.project.head }),
      }));
      expect(button("Finish audio check")).toBeUndefined();
      expect(retryTask).not.toHaveBeenCalled();
    } else {
      expect(panel.textContent).toContain("Request stopped");
      expect(panel.textContent).not.toContain("Couldn’t undo");
      expect(panel.textContent).not.toContain("audio check");
      expect(button("Resume")).toBeTruthy();
    }
    await act(async () => button("Review 2 edits")!.click());
    expect(list.querySelectorAll('li[data-spotlight="match"]')).toHaveLength(2);
    expect(list.querySelector("button.is-on")).toBeTruthy();
    if (!panel.hidden) await act(async () => panel.querySelector<HTMLButtonElement>(".conversation-back")!.click());
    expect(dots()).toHaveLength(0);
  });

  it("opens edits and conversations in one column by default", async () => {
    setupReview();
    useUiStore.setState(initialUi, true);
    await act(async () => root.render(<MemoryRouter><SimpleWorkspace /></MemoryRouter>));
    expect(container.querySelector("#simple-chat")?.getAttribute("aria-label")).toBe("Edits and conversations");
    expect(container.querySelector("#simple-chat .conversation-row")).toBeTruthy();
  });

  it("counts a pending cut once and keeps its conversation and any separate proposal accessible", async () => {
    const { data, db } = setupReview();
    const original = data.changes.find(c => c.id === "chg_approved_2")!;
    const pass = {
      ...original, id: "pass", taskId: "request", threadId: "request", state: "ready" as const, intent: "suggestion" as const,
      fromVersion: data.project.head!, toVersion: "after", timelineEdits: undefined,
      cutReasons: [{ start: 4, end: 5, reason: "Repeated line" }],
      ops: [{ op: "rippleDelete" as const, start: 4, end: 5 }],
    };
    const task = Task.parse({
      id: "request", projectId: PRJ, kind: "edit", agent: "claude", instruction: "Tighten the interview",
      state: "done", createdBy: { type: "human", name: "Editor" }, changeIds: [pass.id], summary: "One cut to review.",
    });
    vi.mocked(api.cutReview).mockResolvedValue({ review: {
      original: data.timeline!, proposed: applyOps(data.timeline!, pass.ops), firstCut: false,
      cuts: [{ at: 4, beforeClip: 0, removed: { start: 4, end: 5 } }],
    } });
    const current = { ...data, tasks: [task], changes: [pass], notes: [] };
    useProjectStore.setState({ current });
    await act(async () => root.render(<MemoryRouter><SimpleWorkspace /></MemoryRouter>));
    const list = container.querySelector(".review-rail-list")!;
    const count = () => container.querySelector("h2.review-sec .review-sec-count")?.textContent;
    expect(list.querySelectorAll(".with-poster")).toHaveLength(1);
    expect(list.querySelector(".conversation-row")).toBeNull();
    expect(count()).toBe("1");
    expect(list.querySelector(".edit-conversation[data-attention]")).toBeNull();
    await act(async () => list.querySelector<HTMLButtonElement>("button.simple-edit")!.click());
    await act(async () => useUiStore.getState().setAgentDraft("Why this cut?"));
    await act(async () => list.querySelector<HTMLButtonElement>(".edit-conversation button")!.click());
    expect(container.querySelector(".conversation-heading h2")?.textContent).toContain("0:04");
    expect(container.querySelector("#conversation-panel .unit-bubble")?.textContent).toContain(task.instruction);
    expect(useUiStore.getState().agentDraft).toBe("Why this cut?");
    const hosts = useHostsStore.getState();
    try {
      const createTask = vi.fn().mockResolvedValue(task);
      await act(async () => {
        useHostsStore.setState({ hosts: db.hosts });
        useProjectStore.setState({ createTask });
      });
      await act(async () => container.querySelector<HTMLButtonElement>("#conversation-panel .composer-send")!.click());
      expect(createTask).toHaveBeenCalledWith(PRJ, expect.objectContaining({
        context: expect.objectContaining({ threadId: task.id, changeId: pass.id, cutIndex: 0, time: 4, end: 5 }),
      }));
    } finally {
      useHostsStore.setState(hosts, true);
    }
    await act(async () => container.querySelector<HTMLButtonElement>(".conversation-back")!.click());

    const proposal = { ...pass, id: "titles", description: "Try new titles", cutReasons: undefined, ops: undefined };
    await act(async () => useProjectStore.setState({ current: {
      ...current, tasks: [{ ...task, changeIds: [proposal.id, pass.id] }], changes: [proposal, pass],
    } }));
    expect(list.querySelector(".conversation-row")?.textContent).toContain("Suggested edit");
    expect(count()).toBe("2");
  });

  it("closes a suggestion played from a conversation on Esc before the conversation", async () => {
    const { data } = setupReview();
    const original = data.changes.find(c => c.id === "chg_approved_2")!;
    const proposal = {
      ...original, id: "titles", taskId: "request", threadId: "request", state: "ready" as const, intent: "suggestion" as const,
      fromVersion: data.project.head!, toVersion: "after", description: "Try new titles", timelineEdits: undefined,
    };
    const task = Task.parse({
      id: "request", projectId: PRJ, kind: "edit", agent: "claude", instruction: "Try some titles",
      state: "done", createdBy: { type: "human", name: "Editor" }, changeIds: [proposal.id],
    });
    useProjectStore.setState({ current: { ...data, tasks: [task], changes: [proposal], notes: [] } });
    await act(async () => root.render(<MemoryRouter><SimpleWorkspace /></MemoryRouter>));
    const panel = () => container.querySelector<HTMLElement>("#conversation-panel")!;
    const escape = () => act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", cancelable: true })); });
    await act(async () => container.querySelector<HTMLButtonElement>(".conversation-row")!.click());
    expect(panel().hidden).toBe(false);
    await act(async () => panel().querySelector<HTMLButtonElement>(".simple-suggest")!.click());
    expect(container.querySelector(".edit-card")).toBeTruthy();
    await escape();
    expect(container.querySelector(".edit-card")).toBeNull();
    expect(panel().hidden).toBe(false);
    await escape();
    expect(panel().hidden).toBe(true);
  });

  it("shows and answers a waiting question in the visible composer", async () => {
    const { data } = setupReview();
    const task = data.tasks.find(t => t.id === "task_ask")!;
    const answerTask = vi.fn().mockResolvedValue(undefined);
    useProjectStore.setState({ current: { ...data, tasks: [task], changes: [], notes: [] }, answerTask });
    await act(async () => root.render(<MemoryRouter><SimpleWorkspace /></MemoryRouter>));
    const row = container.querySelector<HTMLButtonElement>(".conversation-row")!;
    expect(row.textContent).toContain("Needs your answer");
    await act(async () => row.click());
    // A request started earlier in this thread can ask later. Leave the first question and its choices in place.
    const later = { ...task, id: "another", context: { threadId: task.id }, createdAt: "2026-11-23T10:00:00.000Z",
      question: "Which music?", questionChoices: ["Upbeat", "Calm"] };
    await act(async () => useProjectStore.setState({ current: { ...data, tasks: [task, later], changes: [], notes: [] } }));
    const composer = container.querySelector("#conversation-panel .composer-input")!;
    expect(composer.closest("[hidden]")).toBeNull();
    expect(composer.querySelector(".composer-ask-text")?.textContent).toBe(task.question);
    const choices = [...composer.querySelectorAll<HTMLButtonElement>(".composer-ask-choice")];
    expect(choices.map(b => b.textContent)).toEqual(task.questionChoices);
    await act(async () => choices[1]!.click());
    expect(answerTask).toHaveBeenCalledExactlyOnceWith(task.id, "Jump straight in", undefined, undefined,
      { expectedQuestion: expect.objectContaining({ question: task.question }) });
  });

  it("can leave a conversation's question for a new edit and return to the unsent answer", async () => {
    const { data } = setupReview();
    const task = data.tasks.find(t => t.id === "task_ask")!;
    useProjectStore.setState({ current: { ...data, tasks: [task], changes: [], notes: [] } });
    await act(async () => root.render(<MemoryRouter><SimpleWorkspace /></MemoryRouter>));
    const row = container.querySelector<HTMLButtonElement>(".conversation-row")!;
    await act(async () => row.click());
    const clearQuestion = () => container.querySelector<HTMLButtonElement>("#conversation-panel .composer-ask-clear")!.click();
    await act(async () => clearQuestion());
    await act(async () => {
      container.querySelector("#simple-chat textarea")!.dispatchEvent(new KeyboardEvent("keydown", { key: "z", metaKey: true, bubbles: true }));
    });
    expect(container.querySelector<HTMLElement>("#conversation-panel")?.hidden).toBe(false);
    await act(async () => useUiStore.getState().setAgentDraft("My unfinished answer"));
    await act(async () => clearQuestion());
    expect(container.querySelector<HTMLElement>("#conversation-panel")?.hidden).toBe(true);
    expect(container.querySelector("#simple-chat .composer-ask")).toBeNull();
    expect(useUiStore.getState().agentDraft).toBe("");
    await act(async () => row.click());
    expect(useUiStore.getState().agentDraft).toBe("My unfinished answer");
    expect(container.querySelector("#conversation-panel .composer-ask-text")?.textContent).toBe(task.question);
  });

  it("keeps a failed model’s queued edits visible and offers Resume without stopping the project", async () => {
    const { db, data } = setupReview();
    const resumeEditing = vi.fn().mockResolvedValue(undefined);
    const held = { ...data.tasks.find(t => t.id === "task_ask")!, state: "queued" as const, question: null, heldAfterFailures: true };
    useProjectStore.setState({ current: { ...data, tasks: [held], changes: [], notes: [] }, resumeEditing });
    await act(async () => root.render(<MemoryRouter><SimpleWorkspace /></MemoryRouter>));
    expect(container.querySelector(".queue-paused")?.textContent).toContain("repeated failures");
    const working = [...container.querySelectorAll<HTMLButtonElement>(".review-rail-foot .review-sec")]
      .find(button => button.textContent?.startsWith("Working"))!;
    if (working.getAttribute("aria-expanded") !== "true") await act(async () => working.click());
    expect(container.querySelector(".review-work-step")?.textContent).toBe("On hold");
    const resume = container.querySelector<HTMLButtonElement>(".queue-editing-action")!;
    expect(resume.textContent).toBe("Resume");
    expect(resume.title).toContain("selected model");
    const hosts = useHostsStore.getState();
    try {
      await act(async () => {
        useHostsStore.setState({ hosts: db.hosts });
        useProjectStore.setState({ current: { ...data, project: { ...data.project, chatModel: { agent: "codex" } }, tasks: [held], changes: [], notes: [] } });
      });
      await act(async () => resume.click());
      expect(resumeEditing).toHaveBeenCalledExactlyOnceWith(PRJ, expect.objectContaining({ agent: "codex" }));
    } finally {
      useHostsStore.setState(hosts, true);
    }
  });

  it("keeps one visible Resume even with no conversations", async () => {
    const { data } = setupReview();
    const resumeEditing = vi.fn().mockResolvedValue(undefined);
    const paused = { ...data, project: { ...data.project, editingPaused: true }, changes: [], notes: [] };
    useProjectStore.setState({ current: { ...paused, tasks: [] }, resumeEditing });
    await act(async () => root.render(<MemoryRouter><SimpleWorkspace /></MemoryRouter>));
    const resume = () => {
      const buttons = container.querySelectorAll<HTMLButtonElement>(".queue-editing-action");
      expect(buttons).toHaveLength(1);
      expect(buttons[0]!.closest("[hidden]")).toBeNull();
      return buttons[0]!;
    };
    expect(resume().closest("#simple-chat")).toBeTruthy();
    const task = data.tasks.find(t => t.id === "task_ask")!;
    await act(async () => useProjectStore.setState({ current: { ...paused, tasks: [task] } }));
    await act(async () => container.querySelector<HTMLButtonElement>(".conversation-row")!.click());
    expect(resume().closest("#conversation-panel")).toBeTruthy();
    const click = (selector: string) => act(async () => container.querySelector<HTMLButtonElement>(selector)!.click());
    await click('#conversation-panel [aria-label="Back to Edits"]');
    expect(resume().closest("#conversation-panel")).toBeNull();
    await click(".review-rail-list .conversation-row");
    expect(resume().closest("#conversation-panel")).toBeTruthy();
    expect(container.querySelector("#conversation-panel .composer-ask-text")?.textContent).toBe(task.question);
    await click("#conversation-panel .composer-ask-clear");
    expect(container.querySelector<HTMLElement>("#simple-review-rail")?.hidden).toBe(false);
    await act(async () => {
      container.querySelector("#simple-chat textarea")!.dispatchEvent(new KeyboardEvent("keydown", { key: "z", metaKey: true, bubbles: true }));
    });
    expect(container.querySelector("#conversation-panel .composer-ask-text")?.textContent).toBe(task.question);
    await click('[aria-label="Back to Edits"]');
    expect(document.activeElement).toBe(container.querySelector(".review-rail-list .conversation-row"));
    expect(resume().closest("#conversation-panel")).toBeNull();
    await act(async () => resume().click());
    expect(resumeEditing).toHaveBeenCalledExactlyOnceWith(PRJ);
  });

  it("keeps activities with their own open edit and shares its live step with the Working list", async () => {
    const { db, data } = setupReview();
    const task = { ...db.tasks.find(t => t.id === "task_running")!, instruction: "Join the two recordings." };
    const other = { ...task, id: "captions", instruction: "Caption the interview." };
    const progress = (stage: string, stageResult: string, activity: string) =>
      ({ type: "log" as const, text: stageResult, data: { kind: "editor_progress", stage, stageResult, activity } });
    const sync = progress("Camera and screen", "Synced both pairs.", "Checking cameras");
    const join = progress("At the cutoff", "Joined the recordings.", "Checking repeats");
    const captions = progress("Guest names", "Added both names.", "Checking spelling");
    useProjectStore.setState({ current: { ...data, tasks: [task, other], changes: [], notes: [],
      taskEvents: { [task.id]: [sync], [other.id]: [captions] } } });
    await act(async () => root.render(<MemoryRouter><SimpleWorkspace /></MemoryRouter>));
    const click = (selector: string) => act(async () => container.querySelector<HTMLButtonElement>(selector)!.click());
    const row = (id: string) => `.review-rail [data-run="${id}"] > button`;
    const shown = () => container.querySelector("#conversation-panel .request-stages")!;
    expect(shown()).toBeNull();
    await click(row(task.id));
    expect(shown().textContent).toContain(sync.data.activity);
    await act(async () => useProjectStore.getState().applyEvent({ type: "task.event", taskId: task.id, projectId: PRJ, event: join }));
    expect(shown().textContent).not.toContain(sync.data.stageResult);
    expect(shown().textContent).toContain(sync.data.stage);
    expect(shown().textContent).not.toContain(join.data.stageResult);
    expect(shown().textContent).not.toContain(sync.data.activity);
    expect(shown().textContent).not.toContain(captions.data.stage);
    expect(shown().querySelector("[role=status]")?.textContent).toBe(join.data.activity);
    // Expanding a completed stage reveals its concise update history.
    await act(async () => shown().querySelector<HTMLButtonElement>(".stage-updates-toggle")!.click());
    expect(shown().textContent).toContain(sync.data.activity);
    await click('[aria-label="Back to Edits"]');
    expect(container.querySelector(row(task.id))?.textContent).toContain(join.data.activity);
    await click(row(other.id));
    expect(shown().textContent).toContain(captions.data.stage);
    expect(shown().textContent).not.toContain(sync.data.stageResult);
    expect(shown().textContent).not.toContain(sync.data.stage);
    await click('[aria-label="Back to Edits"]');
    await click(row(task.id));
    expect(shown().querySelectorAll("ol > li")).toHaveLength(2);
  });

  it("keeps an edit question, its answer and a later conversation follow-up in order", async () => {
    const { data } = setupReview();
    const first = Task.parse({ id: "original", projectId: PRJ, kind: "edit", agent: "claude",
      instruction: "Tighten the introduction", createdBy: { type: "human", name: "Editor" },
      state: "done", summary: "Tightened the introduction.", createdAt: "2026-11-24T10:00:00.000Z" });
    const question = Task.parse({ ...first, id: "about-cut", instruction: "Revision with history",
      context: { threadId: first.id, changeId: "cut", editIndex: 0, time: 450, message: "Any other demos?" },
      summary: "There are four more demos.", createdAt: "2026-11-24T10:02:00.000Z" });
    const follow = Task.parse({ ...first, id: "follow", instruction: "Add three more.", context: { threadId: first.id },
      state: "running", summary: null, createdAt: "2026-11-24T10:03:00.000Z" });
    const update = (...tasks: Task[]) => useProjectStore.setState({ current: { ...data, tasks, changes: [], notes: [] } });
    update(first, question);
    await act(async () => root.render(<MemoryRouter><SimpleWorkspace /></MemoryRouter>));
    const row = container.querySelector<HTMLButtonElement>(".review-rail-list .conversation-row")!;
    const panel = container.querySelector<HTMLElement>("#conversation-panel")!;
    expect(row.querySelector(".conversation-label > span")?.textContent).toBe(question.context.message);
    expect(row.getAttribute("title")).toBeNull();
    expect(row.textContent).toContain("7:30 · New reply");
    expect(row.querySelector(".is-need")).toBeNull();
    await act(async () => row.click());
    expect(row.textContent).toContain("7:30 · Replied");
    expect(panel.querySelector(".composer-ask-text")).toBeNull();
    expect(panel.querySelector(".composer-destination")?.textContent).toContain(question.context.message);
    const order = () => [...panel.querySelectorAll(".unit[data-run]")].map(el => el.getAttribute("data-run"));
    await act(async () => update(first, question, follow));
    expect(order()).toEqual([first.id, question.id, follow.id]);
    expect(panel.querySelector(".unit:last-of-type .req-now-text")).toBeTruthy();
    await act(async () => update(first, question, { ...follow, state: "done", summary: "Added three demos." }));
    expect(order()).toEqual([first.id, question.id, follow.id]);
    expect(panel.textContent).toContain(question.summary);
    expect(panel.textContent!.indexOf(question.summary!)).toBeLessThan(panel.textContent!.indexOf(follow.instruction));
    expect(panel.textContent).toContain("Added three demos.");
    expect(panel.querySelector("h2")?.textContent).toBe(question.context.message);

    const asking = { ...question, id: "which", state: "waiting_for_user" as const, question: "Which demos?" };
    await act(async () => update(first, asking));
    expect(panel.querySelector(".composer-ask-text")?.textContent).toBe(asking.question);
  });

  describe("conversation continuity", () => {
    const first = Task.parse({ id: "rough-cut", projectId: PRJ, kind: "edit", agent: "claude",
      createdBy: { type: "human", name: "Editor" }, instruction: "Make a rough cut", state: "done",
      changeIds: ["cut"], createdAt: "2026-11-24T10:00:00.000Z" });
    const task = (id: string, minute: number, instruction: string, extra: Partial<Task> = {}) =>
      Task.parse({ ...first, id, instruction, context: { threadId: first.id }, changeIds: [],
        createdAt: new Date(Date.parse(first.createdAt!) + minute * 60000).toISOString(), ...extra });
    const target = (editIndex: number) => ({ threadId: first.id, changeId: "cut", editIndex, time: editIndex * 10 });
    const answer = task("demos", 1, "Any more demos?", { context: target(0), summary: "There are three more." });
    const trim = task("trim", 2, "Trim the opening", { state: "waiting_for_user", context: target(1),
      question: "How many seconds?", questionAt: "2026-11-24T10:05:00.000Z" });
    const music = task("music", 3, "Change the music", { state: "waiting_for_user", context: target(2),
      question: "Which song?", questionAt: "2026-11-24T10:04:00.000Z" });
    const follow = task("follow", 4, "Add them", { summary: "Added all three." });
    const row = ".review-rail-list .conversation-row";
    const panel = "#conversation-panel";
    const click = (selector: string) => act(async () => container.querySelector<HTMLButtonElement>(selector)!.click());
    const type = (text: string) => act(async () => useUiStore.getState().setAgentDraft(text));
    const oldHosts = useHostsStore.getState();
    afterEach(() => { useHostsStore.setState(oldHosts, true); });

    async function start(tasks: Task[]) {
      const { db, data } = setupReview();
      useHostsStore.setState({ hosts: db.hosts });
      const createTask = vi.fn().mockResolvedValue(follow);
      const answerTask = vi.fn().mockResolvedValue(undefined);
      useProjectStore.setState({ createTask, answerTask });
      const update = (items: Task[]) => act(async () => useProjectStore.setState({
        current: { ...data, tasks: [first, ...items], changes: [], notes: [] },
      }));
      await update(tasks);
      await act(async () => root.render(<MemoryRouter><SimpleWorkspace /></MemoryRouter>));
      return { update, createTask, answerTask };
    }

    it.each(["send", "answer first"])("preserves a follow-up when Scarlet asks mid-draft (%s)", async action => {
      const { update, createTask, answerTask } = await start([answer]);
      await click(row);
      const words = "Also lower the music";
      await type(words);
      await update([answer, trim]);
      expect(container.querySelector(panel + " textarea")?.getAttribute("placeholder")).toBe("Ask a follow-up…");
      expect(container.querySelector(".conversation-pending")?.textContent).toContain(trim.question);
      expect(container.querySelector(panel + " .unit-answer")).toBeNull();
      if (action === "answer first") {
        await click(".conversation-pending");
        expect(useUiStore.getState().agentDraft).toBe("");
        expect(container.querySelector(".composer-ask-text")?.textContent).toBe(`${trim.question} 0:10`);
        await type("Five seconds");
        await click(panel + " .composer-send");
        expect(answerTask.mock.calls[0]?.slice(0, 2)).toEqual([trim.id, "Five seconds"]);
        await update([answer]);
        expect(useUiStore.getState().agentDraft).toBe(words);
      } else {
        await click(panel + " .composer-send");
        expect(answerTask).not.toHaveBeenCalled();
        expect(createTask).toHaveBeenCalledWith(PRJ, expect.objectContaining({
          instruction: words, context: expect.objectContaining({ threadId: first.id }),
        }));
        expect(container.querySelector(".composer-ask-text")?.textContent).toBe(`${trim.question} 0:10`);
      }
    });

    it("restores a conversation with an unfinished follow-up even if a question arrived while Scarlet was closed", async () => {
      const { update, answerTask, createTask } = await start([answer]);
      await click(row);
      await type("Also lower the music");
      const place = captureProjectPlace({ pathname: "/p/" + PRJ, search: "", hash: "" })!;
      expect(place).not.toContain("music");
      await act(async () => root.unmount());
      useUiStore.getState().openDraft(null);
      await update([answer, trim]);
      root = createRoot(container);
      await act(async () => root.render(<MemoryRouter initialEntries={[place]}><SimpleWorkspace /></MemoryRouter>));
      expect(container.querySelector<HTMLTextAreaElement>(panel + " textarea")?.value).toBe("Also lower the music");
      expect(container.querySelector(".conversation-pending")?.textContent).toContain(trim.question);
      expect(answerTask).not.toHaveBeenCalled();
      expect(createTask).not.toHaveBeenCalled();
      await click(".conversation-back");
      expect(captureProjectPlace({ pathname: "/p/" + PRJ, search: "", hash: "" })).not.toContain("open=");
    });

    it("keeps the heading on the question shown and never reuses an old answer for a replacement", async () => {
      const { update } = await start([answer, trim]);
      await click(row);
      await type("Five seconds");
      await update([answer, trim, music]);
      expect(container.querySelector(panel + " h2")?.textContent).toBe(trim.instruction);
      expect(container.querySelector(".composer-ask-text")?.textContent).toBe(`${trim.question} 0:10`);
      expect(useUiStore.getState().agentDraft).toBe("Five seconds");
      await update([answer, { ...trim, question: "Which take?", questionAt: "2026-11-24T10:07:00.000Z" }]);
      expect(useUiStore.getState().agentDraft).toBe("");
      await click(".conversation-back");
      await click(row);
      expect(container.querySelector(".composer-ask-text")?.textContent).toBe("Which take? 0:10");
      expect(useUiStore.getState().agentDraft).toBe("");
    });

    it("keeps an answer when its time arrives, but separates a repeat of the question", async () => {
      const { update } = await start([{ ...trim, questionAt: undefined }]);
      await click(row);
      await type("Two seconds");
      await update([trim]);
      expect(useUiStore.getState().agentDraft).toBe("Two seconds");
      await update([{ ...trim, questionAt: "2026-11-24T10:08:00.000Z" }]);
      expect(useUiStore.getState().agentDraft).toBe("");
    });

    it("restores an unfinished queued draft in its own conversation after reopening the project", async () => {
      const queued = { ...follow, state: "queued" as const, summary: null };
      useProjectStore.setState({ holdForRewording: vi.fn().mockResolvedValue(undefined) });
      localStorage.setItem("scarlet.rewording.v1:" + PRJ, JSON.stringify({ projectId: PRJ, id: queued.id, text: "Add just two" }));
      await start([answer, queued]);
      expect(container.querySelector<HTMLElement>(panel)!.hidden).toBe(false);
      expect(container.querySelector<HTMLTextAreaElement>(panel + " textarea")!.value).toBe("Add just two");
      await click(panel + " .conversation-back");
    });

    it("leaves queued wording in its own conversation and gives Escape to the pencil first", async () => {
      const queued = { ...follow, state: "queued" as const, summary: null };
      const other = task("other", 5, "Music suggestions?", { context: {}, summary: "Try jazz." });
      const hold = vi.fn().mockResolvedValue(undefined), rewordTask = vi.fn().mockResolvedValue(undefined);
      useProjectStore.setState({ holdForRewording: hold, rewordTask });
      const { createTask } = await start([answer, queued, other]);
      await click('.review-sec-body[aria-label="Working"] button.simple-edit');
      await click(".queue-reword");
      await act(async () => {
        container.querySelector(panel + " textarea")!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", cancelable: true, bubbles: true }));
      });
      expect(container.querySelector<HTMLElement>(panel)!.hidden).toBe(false);
      expect(hold).toHaveBeenLastCalledWith(queued.id, false);
      await click(".queue-reword");
      await click(panel + " .conversation-back");
      await click(row);
      expect(container.querySelector<HTMLTextAreaElement>(panel + " textarea")!.value).toBe("");
      await type("Use jazz");
      await click(panel + " .composer-send");
      expect(rewordTask).not.toHaveBeenCalled();
      expect(createTask.mock.calls[0]?.[1].context.threadId).toBe(other.id);
    });

    it("keeps an answer in review while a different edit runs and after it saves", async () => {
      const { update } = await start([answer, { ...music, state: "running", question: null }]);
      expect(container.querySelector(row)?.textContent).toContain(answer.instruction);
      await update([answer, { ...music, state: "done", question: null, changeIds: ["updated"] }]);
      expect(container.querySelector(row)?.textContent).toContain(answer.instruction);
      await click(row);
      expect(container.querySelector(panel + " h2")?.textContent).toBe(answer.instruction);
    });

    it("marks a new answer read only when it comes into view", async () => {
      const { update } = await start([answer]);
      await click(row);
      const chat = container.querySelector<HTMLElement>(".simple-chat")!;
      Object.defineProperties(chat, { scrollHeight: { value: 1500 }, clientHeight: { value: 300 } });
      const scroll = (top: number) => act(async () => {
        chat.scrollTop = top;
        chat.dispatchEvent(new Event("scroll"));
      });
      await scroll(30);
      await update([answer, follow]);
      expect(container.querySelector(row)?.textContent).toContain("New reply");
      expect(container.querySelector(row + " .is-need")).toBeNull();
      await scroll(1200);
      expect(container.querySelector(row)?.textContent).not.toContain("New reply");
    });
  });

  it("keeps one conversation in review until Done, restores drafts, and reopens it for a new answer", async () => {
    const { db, data } = setupReview();
    const oldHosts = useHostsStore.getState();
    const question = "What is inference?";
    const first = Task.parse({ id: "question", projectId: PRJ, kind: "edit", agent: "claude", instruction: question,
      createdBy: { type: "human", name: "Editor" }, state: "done", summary: "Using a trained model.",
      createdAt: "2026-11-24T10:00:00.000Z", finishedAt: "2026-11-24T10:01:00.000Z" });
    const next = Task.parse({ ...first, id: "follow", instruction: "Give me an example.", context: { threadId: first.id },
      state: "running", summary: null, createdAt: "2026-11-24T10:02:00.000Z", finishedAt: undefined });
    const tasks = [first];
    const update = () => useProjectStore.setState({ current: { ...data, tasks: [...tasks], changes: [], notes: [] } });
    const create = vi.fn(async () => { tasks.push(next); update(); return next; });
    const click = async (selector: string) => {
      const button = container.querySelector<HTMLButtonElement>(selector);
      expect(button, selector).toBeTruthy();
      await act(async () => { button!.click(); });
    };
    const review = ".review-rail-list .conversation-row";
    const edits = () => container.querySelector<HTMLElement>("#simple-review-rail")!;
    const panel = () => container.querySelector<HTMLElement>("#conversation-panel")!;
    const type = async (text: string) => { await act(async () => useUiStore.getState().setAgentDraft(text)); };
    try {
      useHostsStore.setState({ hosts: db.hosts });
      useProjectStore.setState({ createTask: create as never });
      update();
      await act(async () => root.render(<MemoryRouter><SimpleWorkspace /></MemoryRouter>));
      expect(panel().hidden).toBe(true);
      expect(container.querySelector(review)?.textContent).toBe(question + "New reply");
      expect(container.querySelector(review + " .is-need")).toBeNull();
      const heading = container.querySelector<HTMLHeadingElement>(".simple-header h2.review-sec")!;
      expect(heading.textContent).toBe("Needs review1");
      expect(heading.hidden).toBe(false);
      expect(heading.classList.contains("is-none")).toBe(false);
      expect(heading.querySelector("button, svg")).toBeNull();
      await type("An unfinished new request");
      await click(review);
      expect(panel().hidden).toBe(false);
      expect(panel().parentElement).toBe(edits().parentElement);
      expect(heading.hidden).toBe(true);
      expect(edits().hidden).toBe(true);
      expect(panel().textContent).toContain(first.summary);
      expect(container.querySelector(review)?.textContent).toBe(question + "Replied");
      expect(container.querySelectorAll(".composer-input textarea").length).toBe(1);
      await type(next.instruction);
      await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", cancelable: true })); });
      expect(panel().hidden).toBe(true);
      expect(edits().hidden).toBe(false);
      expect(document.activeElement).toBe(container.querySelector(review));
      expect(useUiStore.getState().agentDraft).toBe("An unfinished new request");
      await click(review);
      expect(useUiStore.getState().agentDraft).toBe(next.instruction);
      await click('[title="Move this conversation to Done"]');
      expect(edits().hidden).toBe(false);
      expect(container.querySelector(review)).toBeNull();
      expect(heading.classList.contains("is-none")).toBe(true);
      expect(heading.hidden).toBe(false);
      expect([...container.querySelectorAll(".review-sec .review-sec-num")].map(el => el.textContent)).toEqual(["0", "0", "1"]);
      // Its row went to Done, so the keyboard waits there rather than on nothing.
      expect(document.activeElement).toBe(edits().querySelector(".review-rail-foot .review-sec:last-of-type"));
      await click(".review-rail-foot .review-sec:last-of-type");
      await click(".review-sec-body[aria-label=Done] .conversation-row");
      expect(edits().hidden).toBe(true);
      await click("#conversation-panel .composer-send");
      expect(create).toHaveBeenCalledWith(PRJ, expect.objectContaining({
        instruction: next.instruction, context: expect.objectContaining({ threadId: first.id }),
      }));
      expect(panel().hidden).toBe(false);
      expect(container.querySelectorAll(".conversation-row")).toHaveLength(0);
      expect(container.querySelector(".review-sec-body[aria-label=Working]")?.textContent).toContain(question);
      await click('[aria-label="Back to Edits"]');
      expect(edits().hidden).toBe(false);
      const working = '.review-sec-body[aria-label=Working] button.simple-edit';
      const step = () => container.querySelector(working + " .review-work-step")?.textContent;
      expect(step()).toBe("Working on your edit");
      expect(container.querySelectorAll(working + " .review-poster.is-working .review-poster-shimmer")).toHaveLength(1);
      expect(container.querySelectorAll(working + " .review-work-spin")).toHaveLength(0);
      expect(edits().textContent).not.toContain("Stop all");
      await click(working);
      expect(edits().hidden).toBe(true);
      expect(panel().hidden).toBe(false);
      expect(panel().querySelector(".req-now-text")?.textContent).toBe(step());
      await click('[aria-label="Back to Edits"]');
      expect(document.activeElement).toBe(container.querySelector(working));
      tasks[1] = { ...next, state: "done", summary: "Predicting the next word.", finishedAt: "2026-11-24T10:03:00.000Z" };
      await act(async () => update());
      expect(container.querySelectorAll(".conversation-row")).toHaveLength(1);
      expect(container.querySelector(review)?.textContent).toBe(question + "New reply");
      expect(container.querySelector(review + " .is-need")).toBeNull();
      expect(panel().hidden).toBe(true);
      expect(useUiStore.getState().agentDraft).toBe("An unfinished new request");
      await click(review);
      expect(panel().textContent).toContain(first.summary);
      expect(panel().textContent).toContain(tasks[1].summary);
      expect(container.querySelector(review)?.textContent).toBe(question + "Replied");
    } finally {
      useHostsStore.setState(oldHosts, true);
    }
  });

  it("steps through applied and kept edits in video order in Done without offering Keep or Unkeep on safe edits", async () => {
    const { data } = setupReview();
    const change = data.changes.find(c => c.id === "chg_approved_2")!;
    const edits = [
      { changeId: change.id, spot: 0, label: "Intro", range: { start: 1, end: 3 }, previous: [] },
      { changeId: change.id, spot: 1, label: "Pause", range: { start: 6, end: 8 }, previous: [], check: "Check the pause." },
      { changeId: change.id, spot: 2, label: "Wrap", range: { start: 11, end: 13 }, previous: [] },
    ];
    vi.mocked(api.threadEdits).mockImplementation(async (_project, id) => ({
      version: data.project.head!, edits: id === change.id ? edits : [],
    }));
    const keepSpy = vi.spyOn(api, "keepEdits").mockResolvedValue(undefined);
    const { keepEdits } = await import("../../lib/keptEdits");
    // Pause was flagged and kept; Wrap is a safe edit that was kept earlier (e.g. before or in the separate layout).
    keepEdits(PRJ, change.id, [edits[1]!, edits[2]!], data.project.head!);
    keepSpy.mockClear();
    useProjectStore.setState({ current: { ...data, changes: [change], tasks: [], notes: [] } });
    await act(async () => root.render(<MemoryRouter><SimpleWorkspace /></MemoryRouter>));
    await act(async () => container.querySelector<HTMLButtonElement>(".review-rail-foot > .review-sec:last-of-type")!.click());
    const done = container.querySelector('.review-sec-body[aria-label="Done"]')!;
    // Safe edits (even one previously kept) stay "Applied"; only the reviewed edit says "Kept".
    expect([...done.querySelectorAll(".review-poster-meta")].map(m => m.textContent))
      .toEqual(["0:01 · Applied", "0:06 · Kept", "0:11 · Applied"]);
    // Done rows never show Unkeep, and safe edits carry no "Kept" metadata.
    const doneItems = [...done.querySelectorAll<HTMLLIElement>("ol > li")];
    expect(done.querySelector(".simple-unkeep")).toBeNull();
    expect(doneItems[2]!.querySelector("button.simple-edit")?.getAttribute("data-row-meta") ?? "").not.toContain("Kept");

    await act(async () => done.querySelector<HTMLButtonElement>("button.simple-edit")!.click());
    // Neither safe Applied edits nor already-Kept edits offer Keep; Kept edits show a quiet "Kept" label where Keep was.
    const keep = () => container.querySelector('.edit-card [data-log-control="keep-edit"]');
    const kept = () => container.querySelector(".edit-card .edit-card-kept")?.textContent;
    expect(keep()).toBeNull();
    expect(kept()).toBeUndefined();
    // Pressing K on a safe edit in Done does not mark it kept or close its card.
    await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "k", bubbles: true, cancelable: true })); });
    expect(keepSpy).not.toHaveBeenCalled();
    expect(container.querySelector(".edit-card")).not.toBeNull();
    for (const [key, label] of [["ArrowDown", "Pause"], ["ArrowDown", "Wrap"], ["ArrowUp", "Pause"]]) {
      await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true })); });
      expect(done.querySelector('[aria-current="true"]')?.textContent).toContain(label);
      expect(kept()).toBe(label === "Pause" ? "Kept" : undefined);
      expect(keep()).toBeNull();
    }
  });

  it.each(["review", "safe", "done"])("moves a submitted %s edit to Working before acknowledgment, rolls back failure, and stays there when queued", async source => {
    const { db, data } = setupReview();
    const oldHosts = useHostsStore.getState();
    const change = data.changes.find(c => c.id === "chg_approved_2")!;
    const edit = { changeId: change.id, spot: 0, label: "Opening", range: { start: 1, end: 3 }, previous: [],
      ...(source === "review" && { check: "Check the cut." }) };
    vi.mocked(api.threadEdits).mockImplementation(async (_project, id) => ({
      version: data.project.head!, edits: id === change.id ? [edit] : [],
    }));
    vi.spyOn(api, "keepEdits").mockResolvedValue(undefined);
    if (source === "done") {
      const { keepEdits } = await import("../../lib/keptEdits");
      keepEdits(PRJ, change.id, [edit], data.project.head!);
    }
    const queued = Task.parse({ id: "queued-revision", projectId: PRJ, kind: "edit", agent: "claude", instruction: "Make it shorter",
      createdBy: { type: "human", name: "Editor" }, state: "queued", createdAt: "2026-12-04T12:00:00.000Z",
      context: { threadId: change.id, changeId: change.id, editIndex: 0 } });
    let fail!: (error: Error) => void;
    const createTask = vi.fn().mockImplementationOnce(() => new Promise((_resolve, reject) => { fail = reject; }))
      .mockImplementationOnce(async () => {
        useProjectStore.setState(s => ({ current: { ...s.current!, tasks: [queued] } }));
        return queued;
      });
    const click = (sel: string) => act(async () => container.querySelector<HTMLButtonElement>(sel)!.click());
    const working = () => container.querySelector('.review-sec-body[aria-label="Working"] button.simple-edit');
    const origin = source === "review" ? ".review-rail-list" : '.review-sec-body[aria-label="Done"]';
    try {
      useHostsStore.setState({ hosts: db.hosts });
      useProjectStore.setState({ current: { ...data, changes: [change], tasks: [], notes: [] }, createTask });
      await act(async () => root.render(<MemoryRouter><SimpleWorkspace /></MemoryRouter>));
      const done = ".review-rail-foot > .review-sec:last-of-type";
      if (source !== "review") await click(done);
      if (source === "safe") expect(container.querySelector(origin + " .review-poster-meta")?.textContent).toContain("Applied");
      await click(origin + " button.simple-edit");
      if (source === "safe") {
        await click(done);
        expect(container.querySelector(done)?.getAttribute("aria-expanded")).toBe("false");
        expect(container.querySelector(".edit-card")?.textContent).toContain("Opening");
        await click(done);
      }
      expect(container.querySelector(".conversation-row")).toBeNull();
      const chat = origin + " .edit-conversation button";
      expect(container.querySelector(chat)).toBeTruthy();
      expect(container.querySelector(origin + " .edit-conversation[data-attention]")).toBeNull();
      await act(async () => useUiStore.getState().setAgentDraft(queued.instruction));
      await click(chat);
      expect(container.querySelector<HTMLElement>("#conversation-panel")?.hidden).toBe(false);
      expect(container.querySelector("#conversation-panel h2")?.textContent).toBe("0:01 · Opening");
      expect(useUiStore.getState().agentDraft).toBe(queued.instruction);
      await click('[aria-label="Back to Edits"]');
      expect(document.activeElement).toBe(container.querySelector(chat));
      expect(useUiStore.getState().agentDraft).toBe(queued.instruction);
      expect(working()).toBeNull();
      await click(".composer-send");
      expect(working()?.textContent).toContain("Sending…");
      expect(working()?.querySelector(".review-work-elapsed")).toBeNull();
      expect(container.querySelector(origin + " button.simple-edit")).toBeNull();
      await act(async () => fail(new Error("Disconnected")));
      expect(working()).toBeNull();
      expect(container.querySelector(origin + " button.simple-edit")?.textContent).toContain("Opening");
      expect(useUiStore.getState().agentDraft).toBe(queued.instruction);
      await click(".composer-send");
      expect(working()?.textContent).toContain("Opening");
      expect(working()?.textContent).not.toContain("Sending…");
      expect(working()?.querySelector(".review-work-elapsed")).toBeNull();
      expect(working()?.closest("[data-working]")?.getAttribute("data-working")).toBe("pending");
      expect(container.querySelector(origin + " button.simple-edit")).toBeNull();
    } finally {
      useHostsStore.setState(oldHosts, true);
    }
  });

  it("shows the current conversation step while the list stays open and keeps queued work still", async () => {
    const { data } = setupReview();
    const running = Task.parse({ ...data.tasks.at(-1)!, id: "active", state: "running", instruction: "Tighten the opening",
      question: undefined, questionChoices: undefined });
    const queued = Task.parse({ ...running, id: "waiting", state: "queued", instruction: "Check the outro" });
    const update = (tool: string) => useProjectStore.setState({ current: {
      ...data, tasks: [running, queued], changes: [], notes: [],
      taskEvents: { active: [{ type: "tool", text: tool, data: { tool: "scarlet." + tool } }] },
    } });
    update("transcript_get");
    await act(async () => root.render(<MemoryRouter><SimpleWorkspace /></MemoryRouter>));
    const row = (id: string) => container.querySelector<HTMLElement>(`.review-rail-foot li[data-run="${id}"]`)!;
    const step = () => row("active").querySelector(".review-work-step")?.textContent;
    expect(step()).toBe("Reading the transcript");
    expect(row("active").querySelectorAll(".review-poster.is-working .review-poster-shimmer")).toHaveLength(1);
    expect(row("active").querySelector(".review-work-spin")).toBeNull();
    expect(row("active").querySelector(".simple-stop")?.textContent).toBe("Stop");
    expect(row("waiting").querySelector(".review-poster-shimmer")).toBeNull();
    expect(row("waiting").querySelector(".review-work-step")?.textContent).toBeTruthy();
    expect(row("waiting").querySelector(".simple-stop")?.textContent).toBe("Remove");

    const button = row("active").querySelector<HTMLButtonElement>("button.simple-edit")!;
    await act(async () => {
      button.dispatchEvent(new PointerEvent("pointerover", { bubbles: true, pointerType: "mouse" }));
      await new Promise(resolve => setTimeout(resolve, 220));
    });
    expect(container.querySelector(".review-rail-tip")).toBeNull();
    expect(container.querySelector(".instant-tip")).toBeNull();
    await act(async () => update("timeline_get"));
    expect(step()).toBe("Looking at the timeline");
    expect(container.querySelector(".review-rail-tip")).toBeNull();
    expect(container.querySelector<HTMLElement>("#conversation-panel")?.hidden).toBe(true);
    await act(async () => button.click());
    expect(container.querySelector("#conversation-panel .req-now-text")?.textContent).toBe(step());
  });

  it("opens each edit on its own note and keeps the shared request available on demand", async () => {
    const { db, data } = setupReview();
    const oldHosts = useHostsStore.getState();
    const change = data.changes.find(c => c.id === "chg_approved_2")!;
    const first = Task.parse({ id: "opening", projectId: PRJ, kind: "edit", agent: "claude",
      instruction: "Polish the opening", createdBy: { type: "human", name: "Editor" }, state: "done",
      changeIds: [change.id], summary: "Added music and captions.", createdAt: "2026-11-24T10:00:00.000Z" });
    const createTask = vi.fn().mockResolvedValue({ ...first, id: "follow", state: "queued" });
    vi.mocked(api.threadEdits).mockResolvedValue({ version: data.project.head!, edits: [
      { changeId: change.id, spot: 0, label: "Music", range: { start: 0, end: 2 }, previous: [], check: "Check level." },
      { changeId: change.id, spot: 1, label: "Captions", range: { start: 4, end: 6 }, previous: [], check: "Check spelling." },
    ] });
    try {
      useHostsStore.setState({ hosts: db.hosts });
      useProjectStore.setState({ current: { ...data, tasks: [first], changes: [change], notes: [] }, createTask });
      await act(async () => root.render(<MemoryRouter><SimpleWorkspace /></MemoryRouter>));
      const buttons = container.querySelectorAll<HTMLButtonElement>(".review-rail-list .edit-conversation button");
      expect(buttons).toHaveLength(2);
      expect(container.querySelector(".review-rail-list .conversation-row")).toBeNull();
      expect(container.querySelector("h2.review-sec .review-sec-count")?.textContent).toBe("2");
      const panel = container.querySelector<HTMLElement>("#conversation-panel")!;
      await act(async () => buttons[1]!.click());
      const original = () => panel.querySelector<HTMLButtonElement>(".original-request")!;
      expect(panel.textContent).toContain("Check spelling.");
      expect(panel.textContent).not.toContain("Check level.");
      expect(panel.textContent).not.toContain(first.instruction);
      expect(panel.textContent).not.toContain(first.summary);
      expect(panel.querySelector(".reply-jump-pill")?.textContent).toBe("0:04");
      expect(original().getAttribute("aria-expanded")).toBe("false");
      await act(async () => original().click());
      expect(original().getAttribute("aria-expanded")).toBe("true");
      expect(panel.textContent).toContain(first.instruction);
      expect(panel.textContent).toContain(first.summary);
      expect(panel.querySelectorAll(".reply-jump-pill")).toHaveLength(1);
      expect(container.querySelector(".edit-card")).toBeNull();
      await act(async () => useUiStore.getState().setAgentDraft("Make the captions larger"));
      await act(async () => panel.querySelector<HTMLButtonElement>(".conversation-back")!.click());
      expect(document.activeElement).toBe(buttons[1]);
      await act(async () => buttons[0]!.click());
      expect(panel.textContent).toContain("Check level.");
      expect(panel.textContent).not.toContain("Check spelling.");
      expect(panel.textContent).not.toContain(first.instruction);
      expect(original().getAttribute("aria-expanded")).toBe("false");
      expect(useUiStore.getState().agentDraft).toBe("");
      await act(async () => panel.querySelector<HTMLButtonElement>(".conversation-back")!.click());
      await act(async () => buttons[1]!.click());
      expect(useUiStore.getState().agentDraft).toBe("Make the captions larger");
      const place = captureProjectPlace({ pathname: "/p/" + PRJ, search: "", hash: "" })!;
      await act(async () => root.unmount());
      useUiStore.getState().openDraft(null);
      const missing = new URL(place, window.location.href);
      missing.searchParams.set("open", "chat:opening:follow:opening:removed/1");
      root = createRoot(container);
      await act(async () => root.render(<MemoryRouter initialEntries={[missing.pathname + missing.search]}><SimpleWorkspace /></MemoryRouter>));
      expect(container.querySelector<HTMLElement>("#conversation-panel")?.hidden).toBe(true);
      expect(useUiStore.getState().agentDraft).toBe("");
      expect(createTask).not.toHaveBeenCalled();
      await act(async () => root.unmount());
      root = createRoot(container);
      await act(async () => root.render(<MemoryRouter initialEntries={[place]}><SimpleWorkspace /></MemoryRouter>));
      const restored = container.querySelector<HTMLElement>("#conversation-panel")!;
      expect(restored.textContent).toContain("Check spelling.");
      expect(restored.textContent).not.toContain("Check level.");
      expect(useUiStore.getState().agentDraft).toBe("Make the captions larger");
      await act(async () => restored.querySelector<HTMLButtonElement>(".composer-send")!.click());
      expect(createTask).toHaveBeenCalledWith(PRJ, expect.objectContaining({
        instruction: "Make the captions larger", context: expect.objectContaining({ threadId: first.id, editIndex: 1 }),
      }));
    } finally {
      useHostsStore.setState(oldHosts, true);
    }
  });

  it.each(["separate saves", "flags on earlier edits"])("keeps shared progress and questions out of each edit with %s", async source => {
    const { data } = setupReview();
    const changes = data.changes.filter(c => c.id === "chg_approved_1" || c.id === "chg_approved_2")
      .map(c => ({ ...c, threadId: "batch", taskId: "batch" }));
    const task = Task.parse({ id: "batch", projectId: PRJ, kind: "edit", agent: "claude", state: "running",
      instruction: "Edit the interview", createdBy: { type: "human", name: "Editor" }, changeIds: changes.map(c => c.id),
      createdAt: "2026-11-24T10:00:00.000Z" });
    const step = { type: "log" as const, text: "Selected the first source.", data: { kind: "editor_progress", stage: "Illustrations", activity: "Checking sources" } };
    vi.mocked(api.threadEdits).mockResolvedValue({ version: data.project.head!, edits: changes.map((c, i) => ({
      changeId: source === "separate saves" ? c.id : "earlier-" + i, spot: 0, label: i ? "Title" : "Cut", range: { start: i * 4, end: i * 4 + 2 },
      previous: [], reason: i ? "Name the speaker." : "Removed a false start.", check: i ? undefined : "Check the join.",
    })) });
    useProjectStore.setState({ current: { ...data, tasks: [task], changes, notes: [], taskEvents: { [task.id]: [step] } } });
    await act(async () => root.render(<MemoryRouter><SimpleWorkspace /></MemoryRouter>));
    const panel = container.querySelector<HTMLElement>("#conversation-panel")!;
    const click = (selector: string) => act(async () => container.querySelector<HTMLButtonElement>(selector)!.click());
    await click('[aria-label="Open conversation for Cut"]');
    expect(panel.textContent).toContain("Removed a false start.");
    expect(panel.textContent).not.toContain(task.instruction);
    expect(panel.querySelector(".request-stages")).toBeNull();
    await click(".original-request");
    expect(panel.querySelector(".request-stages")?.textContent).toContain(step.data.activity);
    await click(".original-request");
    const asking = { ...task, state: "waiting_for_user" as const, question: "What style should the graphics use?" };
    await act(async () => useProjectStore.setState(s => ({ current: { ...s.current!, tasks: [asking] } })));
    expect(panel.querySelector(".composer-ask-text")).toBeNull();
    expect(panel.textContent).not.toContain(asking.question);
    await click(".conversation-back");
    await click(".review-rail-list .conversation-row");
    expect(panel.querySelector(".composer-ask-text")?.textContent).toBe(asking.question);
  });

  it("keeps discussions, drafts and follow-ups separate for two edits from one request", async () => {
    const { db, data } = setupReview();
    const oldHosts = useHostsStore.getState();
    const change = data.changes.find(c => c.id === "chg_approved_2")!;
    const first = Task.parse({ id: "opening", projectId: PRJ, kind: "edit", agent: "claude",
      instruction: "Polish the opening", createdBy: { type: "human", name: "Editor" }, state: "done",
      changeIds: [change.id], summary: "Added music and captions.", createdAt: "2026-11-24T10:00:00.000Z" });
    const about = (editIndex: number, instruction: string, summary: string) => Task.parse({
      ...first, id: "about-" + editIndex, instruction, summary, changeIds: [],
      context: { threadId: first.id, changeId: change.id, editIndex, time: editIndex * 4 },
      createdAt: `2026-11-24T10:0${editIndex + 1}:00.000Z`,
    });
    const music = about(0, "When does it fade?", "During the last line.");
    const captions = about(1, "Which font?", "I used Inter.");
    const createTask = vi.fn().mockResolvedValue({ ...first, id: "follow", state: "queued" });
    vi.mocked(api.threadEdits).mockResolvedValue({ version: data.project.head!, edits: [
      { changeId: change.id, spot: 0, label: "Music", range: { start: 0, end: 2 }, previous: [], check: "Check level." },
      { changeId: change.id, spot: 1, label: "Captions", range: { start: 4, end: 6 }, previous: [], check: "Check spelling." },
    ] });
    try {
      useHostsStore.setState({ hosts: db.hosts });
      useProjectStore.setState({ current: { ...data, tasks: [first, music, captions], changes: [change], notes: [] }, createTask });
      await act(async () => root.render(<MemoryRouter><SimpleWorkspace /></MemoryRouter>));
      const buttons = container.querySelectorAll<HTMLButtonElement>(".review-rail-list .edit-conversation button");
      expect(buttons).toHaveLength(2);
      const panel = container.querySelector<HTMLElement>("#conversation-panel")!;
      const back = () => act(async () => panel.querySelector<HTMLButtonElement>(".conversation-back")!.click());
      await act(async () => buttons[0]!.click());
      expect(panel.querySelector("h2")?.textContent).toBe("0:00 · Music");
      expect(panel.textContent).toContain(music.summary);
      expect(panel.textContent).not.toContain(captions.instruction);
      expect(panel.querySelector(".reply-jump-pill")?.textContent).toBe("0:00");
      expect(panel.querySelector('[title="Move this conversation to Done"]')).toBeNull();
      expect([...buttons].map(b => b.getAttribute("aria-expanded"))).toEqual(["true", "false"]);
      await act(async () => useUiStore.getState().setAgentDraft("Make the music quieter"));
      await back();
      expect(container.querySelector(".conversation-row")?.textContent).toContain("New reply");
      expect(container.querySelector(".conversation-row .is-need")).toBeNull();
      await act(async () => buttons[1]!.click());
      expect(panel.querySelector("h2")?.textContent).toBe("0:04 · Captions");
      expect(panel.textContent).not.toContain(first.summary);
      expect(panel.textContent).toContain(captions.summary);
      expect(panel.textContent).not.toContain(music.instruction);
      expect(panel.querySelector(".reply-jump-pill")?.textContent).toBe("0:04");
      expect(useUiStore.getState().agentDraft).toBe("");
      expect(container.querySelector(".edit-card")).toBeNull();
      await act(async () => useUiStore.getState().setAgentDraft("Try a larger font"));
      await back();
      expect(document.activeElement).toBe(buttons[1]);
      await act(async () => buttons[0]!.click());
      expect(useUiStore.getState().agentDraft).toBe("Make the music quieter");
      await act(async () => panel.querySelector<HTMLButtonElement>(".composer-send")!.click());
      expect(createTask).toHaveBeenCalledWith(PRJ, expect.objectContaining({
        instruction: "Make the music quieter", context: expect.objectContaining({
          threadId: first.id, changeId: change.id, editIndex: 0, time: 0, end: 2,
        }),
      }));
      await back();
      await act(async () => buttons[1]!.click());
      expect(useUiStore.getState().agentDraft).toBe("Try a larger font");
      await act(async () => panel.querySelector<HTMLButtonElement>(".composer-send")!.click());
      expect(createTask).toHaveBeenLastCalledWith(PRJ, expect.objectContaining({
        instruction: "Try a larger font", context: expect.objectContaining({
          threadId: first.id, changeId: change.id, editIndex: 1, time: 4, end: 6,
        }),
      }));
      await act(async () => panel.querySelector<HTMLButtonElement>(".reply-jump-pill")!.click());
      expect(container.querySelector(".edit-card")?.textContent).toContain("Captions");
    } finally {
      useHostsStore.setState(oldHosts, true);
    }
  });

  it("offers chat for every edit and marks only the one waiting for an answer", async () => {
    const { data } = setupReview();
    const change = data.changes.find(c => c.id === "chg_approved_2")!;
    const first = Task.parse({ id: "opening", projectId: PRJ, kind: "edit", agent: "claude", state: "done",
      instruction: "Polish the interview", createdBy: { type: "human", name: "Editor" }, changeIds: [change.id],
      summary: "Tightened the opening and added titles.", createdAt: "2026-11-24T10:00:00.000Z" });
    const about = (editIndex: number, instruction: string, message?: string) => Task.parse({
      ...first, id: "about-" + editIndex, instruction, changeIds: [], summary: "Done.",
      context: { threadId: first.id, changeId: change.id, editIndex, message },
      createdAt: `2026-11-24T10:0${editIndex + 1}:00.000Z`,
    });
    const discussion = about(0, "Which take did you use?");
    const question = { ...about(1, "Add the title", ADD_MESSAGE), state: "waiting_for_user" as const, question: "Which font?" };
    const added = about(2, "Add a caption", ADD_MESSAGE);
    const cancelled = { ...about(3, "Try again"), state: "cancelled" as const };
    vi.mocked(api.threadEdits).mockResolvedValue({ version: data.project.head!, edits:
      ["Intro", "Title", "Caption", "Outro"].map((label, spot) => ({
        changeId: change.id, spot, label, range: { start: spot * 3, end: spot * 3 + 2 }, previous: [], check: "Check it.",
      })) });
    useProjectStore.setState({ current: { ...data, tasks: [first, discussion, question, added, cancelled], changes: [change], notes: [] } });
    await act(async () => root.render(<MemoryRouter><SimpleWorkspace /></MemoryRouter>));
    const icons = () => container.querySelectorAll<HTMLButtonElement>(".review-rail-list .edit-conversation button");
    const attention = () => [...container.querySelectorAll(".edit-conversation[data-attention] button")].map(b => b.getAttribute("aria-label"));
    expect(icons()).toHaveLength(4);
    expect(attention()).toEqual(["Open conversation for Title, needs your answer"]);
    await act(async () => icons()[1]!.click());
    expect(container.querySelector("#conversation-panel .composer-ask-text")?.textContent).toBe(question.question);
    await act(async () => container.querySelector<HTMLButtonElement>(".conversation-back")!.click());
    await act(async () => container.querySelectorAll<HTMLButtonElement>(".review-rail-list button.simple-edit")[3]!.click());
    await act(async () => useUiStore.getState().setAgentDraft("Hold this shot longer"));
    await act(async () => container.querySelector<HTMLButtonElement>(".composer-aim-clear")!.click());
    expect(attention()).toEqual(["Open conversation for Title, needs your answer"]);
    await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="Open conversation for Outro"]')!.click());
    expect(useUiStore.getState().agentDraft).toBe("Hold this shot longer");
    await act(async () => useUiStore.getState().setAgentDraft(""));
    await act(async () => container.querySelector<HTMLButtonElement>(".conversation-back")!.click());
    expect(document.activeElement).toBe(icons()[3]);
    const answered = { ...question, state: "done" as const, question: null };
    await act(async () => useProjectStore.setState(s => ({ current: { ...s.current!,
      tasks: [first, discussion, answered, added, cancelled], taskEvents: { [answered.id]: [
        { id: "ask", taskId: answered.id, type: "question", text: question.question, at: "2026-11-24T10:06:00.000Z" },
        { id: "reply", taskId: answered.id, type: "answer", text: "Inter", at: "2026-11-24T10:07:00.000Z" },
      ] },
    } })));
    expect(icons()).toHaveLength(4);
    expect(attention()).toEqual([]);
  });

  it("opens the request that made each edit when two requests share a thread", async () => {
    const { data } = setupReview();
    const base = data.changes.find(c => c.id === "chg_approved_2")!;
    const tasks = ["Fix the sound", "Add the title"].map((instruction, i) => Task.parse({
      id: "task-" + i, projectId: PRJ, kind: "edit", agent: "claude", state: "done", instruction,
      createdBy: { type: "human", name: "Editor" }, context: { threadId: "shared" }, changeIds: ["change-" + i],
      summary: i ? "Added the title." : "Fixed the sound.", createdAt: `2026-11-24T10:0${i}:00.000Z`,
    }));
    const changes = tasks.map((t, i) => ({ ...base, id: "change-" + i, threadId: "shared", taskId: t.id }));
    vi.mocked(api.threadEdits).mockResolvedValue({ version: data.project.head!, edits: changes.map((change, i) => ({
      changeId: change.id, spot: 0, label: i ? "Title" : "Sound", range: { start: i * 4, end: i * 4 + 2 },
      previous: [], check: "Check it.",
    })) });
    useProjectStore.setState({ current: { ...data, tasks, changes, notes: [] } });
    await act(async () => root.render(<MemoryRouter><SimpleWorkspace /></MemoryRouter>));
    expect(container.querySelectorAll(".edit-conversation")).toHaveLength(2);
    const drafts = changes.map(c => JSON.stringify([PRJ, JSON.stringify(["conversation", "shared", { changeId: c.id, spot: 0 }])]));
    await act(async () => {
      drafts.forEach((key, i) => useUiStore.getState().restoreQueuedDraft(key, "Draft " + i));
    });
    for (const i of [1, 0]) {
      const buttons = container.querySelectorAll<HTMLButtonElement>(".review-rail-list .edit-conversation button");
      await act(async () => buttons[i]!.click());
      expect(useUiStore.getState().agentDraft).toBe("Draft " + i);
      const panel = container.querySelector<HTMLElement>("#conversation-panel")!;
      expect(panel.textContent).toContain(tasks[i]!.instruction);
      expect(panel.textContent).not.toContain(tasks[1 - i]!.instruction);
      expect(panel.querySelector(".reply-jump-pill")?.textContent).toBe(i ? "0:04" : "0:00");
      await act(async () => useUiStore.getState().setAgentDraft(""));
      await act(async () => panel.querySelector<HTMLButtonElement>(".conversation-back")!.click());
      expect(container.querySelectorAll(".edit-conversation")).toHaveLength(2);
    }
  });

  it("remembers a manual Done toggle for just this computer, project and version, even while edits are loading", async () => {
    const { data } = setupReview();
    const task = Task.parse({ id: "finished", projectId: PRJ, kind: "edit", agent: "claude",
      instruction: "Trim the intro", createdBy: { type: "human", name: "Editor" }, state: "done",
      changeIds: ["earlier-cut"], summary: "Trimmed.", createdAt: "2026-11-24T10:00:00.000Z" });
    const current = (branchId: string, id = PRJ, loading = false): ProjectData => ({
      ...data, id, project: { ...data.project, id, branchId }, changes: [], notes: [],
      tasks: loading ? [] : [{ ...task, projectId: id }], reviewStatus: loading ? "loading" : undefined,
    });
    const device = vi.spyOn(client, "activeDevice", "get").mockReturnValue("");
    const done = () => container.querySelector<HTMLButtonElement>(".review-rail-foot .review-sec:last-of-type")!;
    const show = async (project: ProjectData) => {
      await act(async () => {
        useProjectStore.setState({ current: project });
        root.render(<MemoryRouter><SimpleWorkspace /></MemoryRouter>);
      });
      return done().getAttribute("aria-expanded");
    };
    const restart = async () => {
      await act(async () => root.unmount());
      root = createRoot(container);
    };
    expect(await show(current("one"))).toBe("false");
    await act(async () => done().click());
    expect(done().getAttribute("aria-expanded")).toBe("true");
    await restart();
    expect(await show(current("one", PRJ, true))).toBe("false");
    expect(done().disabled).toBe(true);
    expect(await show(current("one"))).toBe("true");
    expect(await show(current("two"))).toBe("false");
    expect(await show(current("one", "other-project"))).toBe("false");
    device.mockReturnValue("linked");
    expect(await show(current("one"))).toBe("false");
    device.mockReturnValue("");
    expect(await show(current("one"))).toBe("true");
    await act(async () => done().click());
    await restart();
    expect(await show(current("one"))).toBe("false");
  });

  it("opens completed edit requests without a visible edit from Done and returns directly to the same row", async () => {
    const { data } = setupReview();
    const task = Task.parse({ id: "older", projectId: PRJ, kind: "edit", agent: "claude",
      instruction: "Tighten the intro", createdBy: { type: "human", name: "Editor" }, state: "done",
      changeIds: ["earlier-cut"], summary: "Shortened the opening.", createdAt: "2026-11-24T10:00:00.000Z" });
    const stopped = Task.parse({ ...task, id: "stopped", state: "cancelled", instruction: "Try different music",
      changeIds: [], summary: null, createdAt: "2026-11-24T11:00:00.000Z", startedAt: "2026-11-24T11:00:01.000Z" });
    useProjectStore.setState({ current: { ...data, tasks: [task, stopped], changes: [], notes: [] } });
    await act(async () => root.render(<MemoryRouter><SimpleWorkspace /></MemoryRouter>));
    const edits = container.querySelector<HTMLElement>("#simple-review-rail")!;
    expect(edits.querySelector(".conversation-heading")).toBeNull();
    expect([...container.querySelectorAll(".review-sec:not([hidden]) > span")].map(el => el.textContent))
      .toEqual(["Needs review", "Done"]);
    expect(edits.querySelector(".review-rail-list .conversation-row")).toBeNull();
    const done = edits.querySelector<HTMLButtonElement>(".review-rail-foot .review-sec:last-of-type")!;
    expect(done.textContent).toBe("Done2");
    await act(async () => done.click());
    const items = edits.querySelectorAll<HTMLButtonElement>('[aria-label="Done"] .conversation-row');
    expect([...items].map(item => item.textContent)).toEqual([stopped.instruction, task.instruction]);
    const panel = container.querySelector<HTMLElement>("#conversation-panel")!;
    await act(async () => useUiStore.getState().setAgentDraft("Unsent edit"));
    await act(async () => items[1]!.click());
    expect(panel.textContent).toContain(task.summary);
    await act(async () => useUiStore.getState().setAgentDraft("Unsent follow-up"));
    await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", cancelable: true })); });
    expect(edits.hidden).toBe(false);
    expect(document.activeElement).toBe(items[1]);
    expect(useUiStore.getState().agentDraft).toBe("Unsent edit");
    await act(async () => items[0]!.click());
    expect(panel.querySelector("h2")?.textContent).toBe(stopped.instruction);
    await act(async () => panel.querySelector<HTMLButtonElement>('[aria-label="Back to Edits"]')!.click());
    await act(async () => items[1]!.click());
    expect(useUiStore.getState().agentDraft).toBe("Unsent follow-up");
  });

  it.runIf(process.platform === "darwin")("keeps the message box steady between the list, edits and their conversations", async () => {
    const { checkComposerLayout } = await import("../../../test/composerLayout");
    const { data } = setupReview();
    const change = data.changes.find(c => c.id === "chg_approved_2")!;
    const task = Task.parse({ id: "opening", projectId: PRJ, kind: "edit", agent: "claude", state: "done",
      instruction: "Polish the opening", createdBy: { type: "human", name: "Editor" },
      changeIds: [change.id], createdAt: "2026-11-24T10:00:00.000Z" });
    const labels = ["Music", "Aborted first try leaves part of the opening sentence playing twice before the title"];
    vi.mocked(api.threadEdits).mockResolvedValue({ version: data.project.head!, edits: labels.map((label, spot) => ({
      changeId: change.id, spot, label, range: { start: spot * 4, end: spot * 4 + 2 }, previous: [], check: "Check the opening.",
    })) });
    useProjectStore.setState({ current: { ...data, tasks: [task], changes: [change], notes: [] } });
    await act(async () => root.render(<MemoryRouter><SimpleWorkspace /></MemoryRouter>));
    const sidebar = () => container.querySelector(".simple-thread")!.outerHTML;
    const states = [sidebar()];
    const click = (selector: string, index = 0) => act(async () => container.querySelectorAll<HTMLButtonElement>(selector)[index]!.click());
    for (const [index, label] of labels.entries()) {
      await click(".review-rail-list button.simple-edit", index);
      expect(container.querySelector(".composer-aim-words")?.textContent).toBe(label);
      states.push(sidebar());
    }
    await click(".review-rail-list .edit-conversation button", 1);
    expect(container.querySelector("#conversation-panel textarea")).not.toBeNull();
    states.push(sidebar());
    await click(".conversation-back");
    states.push(sidebar());
    checkComposerLayout(states);
  }, 60_000);

  it("keeps the open edit and its draft separate from the conversation and a new question", async () => {
    const { data } = setupReview();
    const question = Task.parse({ id: "question", projectId: PRJ, kind: "edit", agent: "claude",
      instruction: "What is inference?", createdBy: { type: "human", name: "Editor" }, state: "done",
      summary: "Using a trained model.", createdAt: "2026-11-24T10:00:00.000Z" });
    const change = data.changes.find(c => c.id === "chg_approved_2")!;
    vi.mocked(api.threadEdits).mockImplementation(async (_project, id) => ({
      version: data.project.head!,
      edits: id === change.id ? [{ changeId: change.id, spot: 0, label: "Opening", range: { start: 1, end: 3 }, previous: [], check: "Check the cut." }] : [],
    }));
    useProjectStore.setState({ current: { ...data, changes: [change], tasks: [question], notes: [] } });
    await act(async () => root.render(<MemoryRouter><SimpleWorkspace /></MemoryRouter>));
    const click = async (selector: string) => {
      const button = container.querySelector<HTMLButtonElement>(selector);
      expect(button, selector).toBeTruthy();
      await act(async () => { button!.click(); });
    };
    await click(".review-rail-list button.simple-edit");
    expect(container.querySelector(".edit-card")).toBeTruthy();
    await act(async () => useUiStore.getState().setAgentDraft("Shorten this cut"));
    const target = useUiStore.getState().agentContext;
    expect(target).toHaveProperty("changeId");
    await click(".conversation-row");
    expect(useUiStore.getState().agentDraft).toBe("");
    expect(useUiStore.getState().agentContext).toBeNull();
    expect(container.querySelector(".edit-card")).toBeTruthy();
    await act(async () => useUiStore.getState().setAgentDraft("Can you give an example?"));
    await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", cancelable: true })); });
    expect(container.querySelector(".edit-card")).toBeTruthy();
    expect(useUiStore.getState().agentDraft).toBe("Shorten this cut");
    expect(useUiStore.getState().agentContext).toEqual(target);
    await click(".composer-aim-clear");
    expect(useUiStore.getState().agentDraft).toBe("");
    expect(container.querySelector(".edit-card")).toBeTruthy();
    await click(".review-rail-list button.simple-edit");
    expect(useUiStore.getState().agentDraft).toBe("Shorten this cut");
    await click(".conversation-row");
    expect(useUiStore.getState().agentDraft).toBe("Can you give an example?");
  });

  it("renders the unified edits and conversations column beside the player", async () => {
    setupReview();
    await act(async () => root.render(<MemoryRouter><SimpleWorkspace /></MemoryRouter>));
    await act(async () => {});

    expect(container.querySelector("[data-workspace]")).not.toBeNull();
    expect(container.querySelector("#simple-review-rail")).not.toBeNull();
    expect(container.querySelector(".simple-header h2.review-sec")?.textContent).toMatch(/^Needs review[1-9]/);
    expect(container.querySelector(".review-filter-bar")).toBeNull();
    expect(container.querySelector(".review-tier-sep, .review-low-body, .review-head-keep")).toBeNull();

    // Opening the waiting question conversation shows its question and choices over the composer.
    const askRow = [...container.querySelectorAll<HTMLButtonElement>(".review-rail-list .conversation-row")]
      .find(b => b.textContent?.includes("Needs your answer"))!;
    expect(askRow).toBeTruthy();
    await act(async () => askRow.click());
    expect(container.querySelector("#conversation-panel .composer-ask-text")?.textContent).toBe("How tight should I cut the intro?");
    expect([...container.querySelectorAll("#conversation-panel .composer-ask-choice")].map(b => b.textContent)).toEqual(["Keep the setup", "Jump straight in"]);
    await act(async () => container.querySelector<HTMLButtonElement>("#conversation-panel .conversation-back")!.click());

    // Working and Done banners stay visible at the foot (Working above Done), separated by a divider line, and every edit row leads with its time.
    const footSections = [...container.querySelectorAll<HTMLButtonElement>(".review-rail-foot .review-sec")];
    expect(footSections.map(b => b.querySelector("span")?.textContent)).toEqual(["Working", "Done"]);
    expect(footSections[0]!.matches("[data-workspace] .review-sec-body + .review-sec")).toBe(false);
    expect(footSections[1]!.matches("[data-workspace] .review-sec-body + .review-sec")).toBe(true);
    const { readFileSync } = await import("node:fs");
    const workspaceCss = readFileSync(`${import.meta.dirname}/simpleWorkspace.css`, "utf8");
    expect(workspaceCss).toMatch(/\[data-workspace\]\s+\.review-sec-body\s*\+\s*\.review-sec\s*\{[^}]*border-top:\s*1px solid var\(--color-seam\)/);
    // Keep the timestamp aligned with the reply arrow when the edit needs review.
    expect(workspaceCss).toMatch(/\[data-workspace\]\s+\.composer-aim-row\s+\.simple-pass-time\.is-need\s*\{[^}]*margin:\s*0\b/);
    expect(container.querySelector("#simple-chat .simple-need-link")).toBeNull();
    expect(container.querySelector(".review-rail-list .edit-badge")).toBeNull();
    expect(container.querySelector(".review-rail-list .review-poster-time")?.textContent).toMatch(/^\d+:\d\d$/);
    // Clicking a message bubble never turns it violet, and no pinned overlay sits above the composer.
    const bubble = container.querySelector<HTMLElement>("#simple-chat .unit-msg");
    if (bubble) await act(async () => bubble.click());
    expect(container.querySelector("#simple-chat .unit-msg.is-marked")).toBeNull();
    expect(container.querySelector(".simple-pin")).toBeNull();
  });

  it("leads from “Answer Scarlet first” under a queued request to Scarlet’s question while the message box is on an open edit", async () => {
    // An editor was stuck here on 2026-11-29: Scarlet had asked overnight, an edit was open, so the message box talked
    // to the edit and the question was nowhere in view. Every message they sent queued behind it.
    const db = buildDb();
    const project = db.projects.find(p => p.id === PRJ)!;
    const change = db.changes.find(c => c.id === "chg_approved_2") ?? db.changes[0]!;
    const ownerThreadId = buildThreads({ changes: db.changes, tasks: db.tasks, notes: db.notes }).find(t => t.changes.some(c => c.id === change.id))!.id;
    const request = { projectId: PRJ, kind: "edit", agent: "claude", createdBy: { type: "human", name: "Editor" }, changeIds: [] };
    const asking = Task.parse({ ...request, id: "task_asks", instruction: "Fix the music in the intro", state: "waiting_for_user",
      question: "Keep the upbeat bed or the calm one?", questionChoices: ["Upbeat", "Calm"],
      createdAt: "2026-11-24T10:00:00.000Z", startedAt: "2026-11-24T10:00:01.000Z" });
    const queued = Task.parse({ ...request, id: "task_behind", instruction: "Also fix the lighting", state: "queued", createdAt: "2026-11-24T10:02:00.000Z" });
    const data: ProjectData = {
      id: PRJ, project, timeline: db.timelines[project.head!]!, media: project.media, changes: [change], notes: [], renders: db.renders,
      tasks: [...db.tasks.filter(t => t.state === "done" && t.changeIds.includes(change.id)), asking, queued], taskEvents: db.taskEvents, versions: db.versions[PRJ]!,
      fullRenderKeys: { context: fullRenderContext(project), preview: db.renders.find(r => r.kind === "full")!.key, delivery: "current-delivery" },
    };
    useProjectStore.setState({ current: data, status: "ready", load: vi.fn(), refreshHead: vi.fn(), loadTaskEvents: vi.fn().mockResolvedValue(undefined) });
    vi.spyOn(api, "renders").mockResolvedValue({ renders: [] });
    vi.spyOn(api, "preparePlayback").mockResolvedValue(undefined);
    vi.spyOn(api, "cutPlaybackFile").mockRejectedValue(new Error("Still streaming"));
    vi.spyOn(api, "sourceCaches").mockResolvedValue({ caches: [] });
    vi.spyOn(api, "settings").mockResolvedValue({ settings: db.settings, transcriptionAvailable: true });
    vi.spyOn(api, "skills").mockResolvedValue({ skills: [] });
    vi.spyOn(api, "waveform").mockImplementation(async (mediaId, from, to) => ({ mediaId, from, to, peaks: [0.2, 0.8] }));
    vi.spyOn(api, "cutReview").mockResolvedValue({ review: null });
    vi.spyOn(api, "retakes").mockResolvedValue({ groups: [] } as never);
    vi.spyOn(api, "recordEditReview").mockResolvedValue(undefined);
    vi.spyOn(api, "threadEdits").mockImplementation(async (_projectId, threadId) => ({ version: project.head!,
      edits: threadId === ownerThreadId ? [{ changeId: change.id, spot: 0, label: "Cut the false start", range: { start: 0, end: 2 }, previous: [], check: "Check the join." }] : [] }));

    await act(async () => root.render(<MemoryRouter><SimpleWorkspace /></MemoryRouter>));
    await act(async () => {});
    const question = () => container.querySelector(".composer-ask-text")?.textContent;
    const waits = () => container.querySelector<HTMLElement>("#conversation-panel .queue-next.is-waiting");

    // Open the edit card first, then open the queued request from Working: its queue bubble offers "Answer Scarlet first".
    await act(async () => container.querySelector<HTMLButtonElement>(".review-rail-list button.simple-edit")!.click());
    await act(async () => {});
    expect(container.querySelector(".edit-card")).not.toBeNull();
    const workingBtn = [...container.querySelectorAll<HTMLButtonElement>(".review-rail-foot .review-sec")].find(b => b.textContent?.startsWith("Working"))!;
    if (workingBtn.getAttribute("aria-expanded") !== "true") await act(async () => workingBtn.click());
    const queuedRow = [...container.querySelectorAll<HTMLButtonElement>('.review-sec-body[aria-label="Working"] button.simple-edit')]
      .find(b => b.textContent?.includes("Also fix the lighting"))!;
    await act(async () => queuedRow.click());
    await act(async () => {});
    expect(waits()?.textContent).toBe("Answer Scarlet first");

    // The words under the queued request are the way straight to Scarlet's question, leaving the edit card open.
    expect(waits()?.tagName).toBe("BUTTON");
    expect(waits()?.title).toBe("Answer Scarlet’s question");
    await act(async () => waits()!.click());
    expect(question()).toBe("Keep the upbeat bed or the calm one?");
    expect([...container.querySelectorAll(".composer-ask-choice")].map(b => b.textContent)).toEqual(["Upbeat", "Calm"]);
    expect(container.querySelector(".edit-card")).not.toBeNull();
  });

  it("covers the polish pass: kept edit lingers in place before smoothly moving to Done, working card shows no card, paused queue drops Up next, and question names its edit", async () => {
    const db = buildDb();
    const project = db.projects.find(p => p.id === PRJ)!;
    const change = db.changes.find(c => c.id === "chg_approved_2") ?? db.changes[0]!;
    const ownerThreadId = buildThreads({ changes: db.changes, tasks: db.tasks, notes: db.notes })
      .find(t => t.changes.some(c => c.id === change.id))!.id;
    const revisingTask = Task.parse({
      id: "task_revise",
      projectId: PRJ,
      kind: "edit",
      agent: "claude",
      instruction: "Make captions bigger",
      state: "running",
      createdBy: { type: "human", name: "Editor" },
      changeIds: [],
      context: { changeId: change.id, editIndex: 1, threadId: ownerThreadId },
      createdAt: "2026-11-24T10:01:00.000Z",
    });
    const askingEditTask = Task.parse({
      id: "task_ask_edit",
      projectId: PRJ,
      kind: "edit",
      agent: "claude",
      instruction: "Start it later",
      state: "waiting_for_user",
      question: "Cut after the breath, or before it?",
      createdBy: { type: "human", name: "Editor" },
      changeIds: [],
      context: { changeId: change.id, editIndex: 0, threadId: ownerThreadId },
      createdAt: "2026-11-24T10:02:00.000Z",
    });
    const queuedTask = Task.parse({
      id: "task_queued",
      projectId: PRJ,
      kind: "edit",
      agent: "claude",
      instruction: "Add a title.",
      state: "queued",
      createdBy: { type: "human", name: "Editor" },
      changeIds: [],
      createdAt: "2026-11-24T10:03:00.000Z",
    });
    const data: ProjectData = {
      id: PRJ,
      project: { ...project, editingPaused: true },
      timeline: db.timelines[project.head!]!,
      media: project.media,
      changes: [change],
      notes: [],
      renders: db.renders,
      tasks: [...db.tasks.filter(t => t.state === "done" && t.changeIds.includes(change.id)), revisingTask, askingEditTask, queuedTask],
      taskEvents: db.taskEvents,
      versions: db.versions[PRJ]!,
      fullRenderKeys: { context: fullRenderContext(project), preview: db.renders.find(r => r.kind === "full")!.key, delivery: "current-delivery" },
    };
    const cancelSpy = vi.fn().mockResolvedValue(undefined);
    useUiStore.setState(oldUi, true);
    useProjectStore.setState({
      current: data,
      status: "ready",
      load: vi.fn(),
      refreshHead: vi.fn(),
      loadTaskEvents: vi.fn().mockResolvedValue(undefined),
      cancelTask: cancelSpy,
      stopEditing: vi.fn().mockResolvedValue(undefined),
      resumeEditing: vi.fn().mockResolvedValue(undefined),
    });
    vi.spyOn(api, "renders").mockResolvedValue({ renders: [] });
    vi.spyOn(api, "preparePlayback").mockResolvedValue(undefined);
    vi.spyOn(api, "cutPlaybackFile").mockRejectedValue(new Error("Still streaming"));
    vi.spyOn(api, "sourceCaches").mockResolvedValue({ caches: [] });
    vi.spyOn(api, "recordEditReview").mockResolvedValue(undefined);
    vi.spyOn(api, "keepEdits").mockResolvedValue(undefined);
    vi.spyOn(api, "settings").mockResolvedValue({ settings: db.settings, transcriptionAvailable: true });
    vi.spyOn(api, "skills").mockResolvedValue({ skills: [] });
    vi.spyOn(api, "waveform").mockImplementation(async (mediaId, from, to) => ({ mediaId, from, to, peaks: [0.2, 0.8] }));
    vi.spyOn(api, "cutReview").mockResolvedValue({ review: null });
    vi.spyOn(api, "retakes").mockResolvedValue({ groups: [] } as never);
    vi.spyOn(api, "threadEdits").mockImplementation(async (_projectId, threadId) => ({
      version: project.head!,
      edits: threadId === ownerThreadId ? [
        { changeId: change.id, spot: 0, label: "A clean retake.", range: { start: 2, end: 4 }, previous: [], check: "Check the retake." },
        { changeId: change.id, spot: 1, label: "captions", range: { start: 3, end: 8 }, previous: [] },
        { changeId: change.id, spot: 2, label: "music bed", range: { start: 0, end: 10 }, previous: [] },
        { changeId: change.id, spot: 3, label: "Cut the false start", range: { start: 11, end: 13 }, previous: [], check: "Check the cut." },
      ] : [],
    }));

    await act(async () => root.render(<MemoryRouter><SimpleWorkspace /></MemoryRouter>));
    await act(async () => {});

    // #8: Opening the asking edit's conversation shows the question naming the specific edit, and the asking row is marked.
    expect(container.querySelector(".review-rail-list .edit-conversation[data-attention] button")).not.toBeNull();
    await act(async () => container.querySelector<HTMLButtonElement>(".review-rail-list .edit-conversation[data-attention] button")!.click());
    expect(container.querySelector("#conversation-panel .composer-ask-label")?.textContent).toContain("Scarlet asks about");
    expect(container.querySelector("#conversation-panel .composer-ask-subject")?.textContent).toContain("A clean retake.");
    await act(async () => container.querySelector<HTMLButtonElement>("#conversation-panel .conversation-back")!.click());

    // #11: While paused, the paused bar drops "Up next" and offers Resume.
    expect(container.querySelector(".queue-next")).toBeNull();
    expect(container.querySelector(".queue-paused")?.textContent).toBe("Editing paused");
    expect(container.querySelector("#simple-chat .unit-pause-edit")).toBeNull();
    expect(container.querySelector(".queue-editing-action")?.textContent).toBe("Resume");

    // #13: Clicking the Working edit ("captions") shows no card above the timeline until its new version lands.
    const workingToggle = [...container.querySelectorAll<HTMLButtonElement>(".review-rail-foot .review-sec")]
      .find(b => b.textContent?.startsWith("Working"))!;
    if (workingToggle.getAttribute("aria-expanded") !== "true") await act(async () => workingToggle.click());
    const workingBtn = [...container.querySelectorAll<HTMLButtonElement>(".review-rail-foot button.simple-edit")]
      .find(b => b.textContent?.includes("captions"))!;
    expect(workingBtn).toBeTruthy();
    await act(async () => workingBtn.click());
    await act(async () => {});
    expect(container.querySelector(".edit-card")).toBeNull();
    expect(container.textContent).not.toContain("Scarlet is revising this");

    // #14: Safe edits ("music bed") live directly in Done with no filter bar or Safe edits divider; keeping a flagged edit lingers in Needs review before moving cleanly to Done.
    expect(container.querySelector(".review-filter-bar")).toBeNull();
    expect(container.querySelector(".review-low-body, .review-tier-sep")).toBeNull();
    const doneHead = [...container.querySelectorAll<HTMLButtonElement>(".review-sec")]
      .find(b => b.textContent?.includes("Done"))!;
    expect(doneHead.textContent).toBe("Done1");
    const cutRow = [...container.querySelectorAll<HTMLButtonElement>(".review-rail-list button.simple-edit")]
      .find(b => b.textContent?.includes("Cut the false start"))!;
    await act(async () => cutRow.click());
    await act(async () => {});
    const keepBtn = [...container.querySelectorAll<HTMLButtonElement>(".edit-card button")]
      .find(b => b.textContent?.trim() === "Keep")!;
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      await act(async () => keepBtn.click());
      await act(async () => {});
      const lingering = container.querySelector<HTMLElement>('.review-rail-list li[data-lingering="done"]')!;
      expect(lingering.textContent).toContain("Cut the false start");
      expect(lingering.querySelector(".review-poster-kept")).not.toBeNull();
      expect(lingering.classList.contains("is-leaving")).toBe(false);
      expect(doneHead.textContent).toBe("Done1");
      await act(async () => { vi.advanceTimersByTime(LINGER_MS); });
      expect(container.querySelector('.review-rail-list li[data-lingering="done"]')?.classList.contains("is-leaving")).toBe(true);
      await act(async () => { vi.advanceTimersByTime(LINGER_FADE_MS); });
      expect(doneHead.textContent).toBe("Done2");
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps the Working banner above the Done banner even when no edits are working", async () => {
    const db = buildDb();
    const project = db.projects.find(p => p.id === PRJ)!;
    const change = db.changes.find(c => c.id === "chg_approved_2") ?? db.changes[0]!;
    const ownerThreadId = buildThreads({ changes: [change], tasks: [], notes: [] })[0]!.id;
    const data: ProjectData = {
      id: PRJ,
      project,
      timeline: db.timelines[project.head!]!,
      media: project.media,
      changes: [change],
      notes: [],
      renders: db.renders,
      tasks: [],
      taskEvents: db.taskEvents,
      versions: db.versions[PRJ]!,
      fullRenderKeys: { context: fullRenderContext(project), preview: db.renders.find(r => r.kind === "full")!.key, delivery: "current-delivery" },
    };
    useUiStore.setState(oldUi, true);
    useProjectStore.setState({ current: data, status: "ready", load: vi.fn(), refreshHead: vi.fn(), loadTaskEvents: vi.fn().mockResolvedValue(undefined) });
    vi.spyOn(api, "renders").mockResolvedValue({ renders: [] });
    vi.spyOn(api, "preparePlayback").mockResolvedValue(undefined);
    vi.spyOn(api, "cutPlaybackFile").mockRejectedValue(new Error("Still streaming"));
    vi.spyOn(api, "sourceCaches").mockResolvedValue({ caches: [] });
    vi.spyOn(api, "recordEditReview").mockResolvedValue(undefined);
    vi.spyOn(api, "keepEdits").mockResolvedValue(undefined);
    vi.spyOn(api, "settings").mockResolvedValue({ settings: db.settings, transcriptionAvailable: true });
    vi.spyOn(api, "skills").mockResolvedValue({ skills: [] });
    vi.spyOn(api, "waveform").mockImplementation(async (mediaId, from, to) => ({ mediaId, from, to, peaks: [0.2, 0.8] }));
    vi.spyOn(api, "cutReview").mockResolvedValue({ review: null });
    vi.spyOn(api, "retakes").mockResolvedValue({ groups: [] } as never);
    vi.spyOn(api, "threadEdits").mockImplementation(async (_projectId, threadId) => ({
      version: project.head!,
      edits: threadId === ownerThreadId ? [
        { changeId: change.id, spot: 0, label: "Cut the false start", range: { start: 0, end: 2 }, previous: [], check: "Check the join." },
        { changeId: change.id, spot: 1, label: "Quiet music bed", range: { start: 2, end: 10 }, previous: [] },
      ] : [],
    }));

    await act(async () => root.render(<MemoryRouter><SimpleWorkspace /></MemoryRouter>));
    await act(async () => {});

    // Keep the flagged edit: it lingers briefly marked Kept in Needs review, then moves to Done while Working stays at 0.
    const row = container.querySelector<HTMLButtonElement>(".review-rail-list button.simple-edit")!;
    await act(async () => row.click());
    await act(async () => {});
    const keepBtn = [...container.querySelectorAll<HTMLButtonElement>(".edit-card button")]
      .find(b => b.textContent?.trim() === "Keep")!;
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      await act(async () => keepBtn.click());
      await act(async () => {});
      expect(container.querySelector('.review-rail-list ol[aria-label="Edits that need you"] > li')?.textContent).toContain("Kept");
      expect([...container.querySelectorAll<HTMLButtonElement>(".review-rail-foot .review-sec")].map(b => b.textContent)).toEqual(["Working0", "Done1"]);
      await act(async () => { vi.advanceTimersByTime(LINGER_MS + LINGER_FADE_MS); });
    } finally {
      vi.useRealTimers();
    }

    const sections = [...container.querySelectorAll<HTMLButtonElement>(".review-rail-foot .review-sec")];
    expect(sections.map(b => b.textContent)).toEqual(["Working0", "Done2"]);
    expect(container.querySelector(".simple-header h2.review-sec")?.textContent).toBe("Needs review0");
    expect(sections[0]!.disabled).toBe(true);
    expect(sections[0]!.classList.contains("is-none")).toBe(true);
    expect(sections[0]!.getAttribute("aria-expanded")).toBe("false");
    expect(sections[1]!.disabled).toBe(false);
    expect(sections[1]!.classList.contains("is-none")).toBe(false);

    // Expanding Done shows the kept edit with no Unkeep button; ⌘Z still undoes Keep and moves it back to Needs review.
    const unkeep = vi.spyOn(api, "unkeepEdits").mockResolvedValue(undefined as never);
    await act(async () => sections[1]!.click());
    await act(async () => {});
    expect(container.querySelector('.review-sec-body[aria-label="Done"] .simple-unkeep')).toBeNull();
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "z", metaKey: true, bubbles: true, cancelable: true }));
    });
    await act(async () => {});
    expect(unkeep).toHaveBeenCalledTimes(1);
    expect(container.querySelector(".simple-header h2.review-sec .review-sec-num")?.textContent).toBe("1");
  });

  it("starts the sidebar at the Picture first width and remembers a drag without adding tooltips to edit rows", async () => {
    const db = buildDb();
    const project = db.projects.find(p => p.id === PRJ)!;
    const longLabel = 'Left a To do where you said "Alex, can you throw that on screen right here?"';
    const change = db.changes.find(c => c.state === "approved")!;
    const data: ProjectData = {
      id: PRJ,
      project,
      timeline: db.timelines[project.head!]!,
      media: project.media,
      changes: [change],
      notes: [],
      renders: db.renders,
      tasks: [],
      taskEvents: db.taskEvents,
      versions: db.versions[PRJ]!,
      fullRenderKeys: { context: fullRenderContext(project), preview: db.renders.find(r => r.kind === "full")!.key, delivery: "current-delivery" },
    };
    useUiStore.setState(oldUi, true);
    useProjectStore.setState({ current: data, status: "ready", load: vi.fn(), refreshHead: vi.fn(), loadTaskEvents: vi.fn().mockResolvedValue(undefined) });
    vi.spyOn(api, "renders").mockResolvedValue({ renders: [] });
    vi.spyOn(api, "preparePlayback").mockResolvedValue(undefined);
    vi.spyOn(api, "cutPlaybackFile").mockRejectedValue(new Error("Still streaming"));
    vi.spyOn(api, "sourceCaches").mockResolvedValue({ caches: [] });
    vi.spyOn(api, "recordEditReview").mockResolvedValue(undefined);
    vi.spyOn(api, "settings").mockResolvedValue({ settings: db.settings, transcriptionAvailable: true });
    vi.spyOn(api, "skills").mockResolvedValue({ skills: [] });
    vi.spyOn(api, "waveform").mockImplementation(async (mediaId, from, to) => ({ mediaId, from, to, peaks: [0.2, 0.8] }));
    vi.spyOn(api, "cutReview").mockResolvedValue({ review: null });
    vi.spyOn(api, "retakes").mockResolvedValue({ groups: [] } as never);
    vi.spyOn(api, "threadEdits").mockResolvedValue({
      version: project.head!,
      edits: [
        { changeId: change.id, spot: 0, label: longLabel, kind: "cut", range: { start: 4, end: 4 }, beforeCut: { version: "ver_1", removed: { start: 4, end: 5.8 } }, previous: [], check: "Needs graphic from Alex." },
        { changeId: change.id, spot: 1, label: "Quiet music bed", kind: "audio", range: { start: 2, end: 10 }, previous: [] },
      ],
    });
    const prevInnerWidth = window.innerWidth;
    Object.defineProperty(window, "innerWidth", { configurable: true, value: 1440 });
    const measured = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      if (this.id === "simple-chat" || this.id === "simple-review-rail") {
        return { width: parseFloat(this.style.width) || 0, height: 800, top: 0, left: 0, right: parseFloat(this.style.width) || 0, bottom: 800 } as DOMRect;
      }
      return { width: 240, height: 28, top: 140, left: 480, right: 720, bottom: 168 } as DOMRect;
    });
    try {
      await act(async () => root.render(<MemoryRouter><SimpleWorkspace /></MemoryRouter>));
      await act(async () => {});

      // Right-edge resize separator on the column resizes and persists its width.
      const column = container.querySelector<HTMLElement>("#simple-chat")!;
      const rail = container.querySelector<HTMLElement>("#simple-review-rail")!;
      const divider = column.querySelector<HTMLElement>(':scope > [role="separator"]')!;
      expect(divider).not.toBeNull();
      expect(divider.getAttribute("aria-controls")).toBe("simple-chat");
      const startWidth = parseFloat(column.style.width);
      expect(startWidth).toBe(450);
      divider.setPointerCapture = () => {};
      await act(async () => {
        divider.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, pointerId: 1, button: 0, isPrimary: true, clientX: 500 }));
      });
      await act(async () => {
        divider.dispatchEvent(new PointerEvent("pointermove", { bubbles: true, pointerId: 1, button: 0, isPrimary: true, clientX: 580 }));
      });
      await act(async () => {
        divider.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, pointerId: 1, button: 0, isPrimary: true, clientX: 580 }));
      });
      expect(parseFloat(column.style.width)).toBe(startWidth + 80);
      expect(localStorage.getItem("scarlet.conversationsWidth")).toBe(String(startWidth + 80));

      // Edit cards in Edits and conversations omit card-level hover tooltips (inner controls keep their own).
      const row = rail.querySelector<HTMLButtonElement>(".review-rail-list button.simple-edit")!;
      expect(row.getAttribute("title")).toBeNull();
      expect(row.dataset.rowTip).toBeUndefined();
      expect(row.dataset.rowMeta).toBeUndefined();
      vi.useFakeTimers();
      try {
        await act(async () => {
          row.dispatchEvent(new PointerEvent("pointerover", { bubbles: true, pointerType: "mouse" }));
          vi.advanceTimersByTime(220);
        });
        expect(rail.querySelector('[role="tooltip"].review-rail-tip')).toBeNull();
        expect(row.getAttribute("aria-describedby")).toBeNull();
      } finally {
        vi.useRealTimers();
      }
    } finally {
      measured.mockRestore();
      Object.defineProperty(window, "innerWidth", { configurable: true, value: prevInnerWidth });
      localStorage.removeItem("scarlet.conversationsWidth");
    }
  });

  it("always shows full text in the editor's bubbles and Scarlet's replies without collapsing", async () => {
    const db = buildDb(true);
    const project = db.projects.find(p => p.id === PRJ)!;
    const now = new Date().toISOString();
    const baseTask = db.tasks.find(t => t.id === "task_chat_direct")!;
    const answeredTask = {
      ...baseTask,
      id: "task_answered",
      state: "running" as const,
      createdAt: now,
      startedAt: now,
      finishedAt: undefined,
      summary: null,
      changeIds: [],
      question: null,
      instruction: "Always make sure the b-roll suggestions cover a large portion of the part that I am talking about, even when it wraps past two lines.",
      context: { version: project.head! },
    };
    const queuedTask = {
      ...baseTask,
      id: "task_queued",
      state: "queued" as const,
      createdAt: now,
      startedAt: undefined,
      finishedAt: undefined,
      summary: null,
      changeIds: [],
      question: null,
      instruction: "Also add subtle punch-ins whenever a key stat appears on screen and tighten any dead air around those transitions.",
      context: { version: project.head! },
    };
    const inlineReplyTask = {
      ...baseTask,
      id: "task_inline_reply",
      state: "done" as const,
      createdAt: now,
      startedAt: now,
      finishedAt: now,
      summary: "Checked the whole timeline and confirmed all levels sit right around -14 LUFS with no clipped peaks or awkward pauses left to fix.",
      changeIds: [],
      question: null,
      instruction: "Double-check the audio levels before export.",
      context: { version: project.head! },
    };
    const data: ProjectData = {
      id: PRJ,
      project,
      timeline: db.timelines[project.head!]!,
      media: project.media,
      changes: db.changes,
      notes: db.notes,
      renders: db.renders,
      tasks: [...db.tasks.filter(t => t.state !== "waiting_for_user"), inlineReplyTask, answeredTask, queuedTask],
      taskEvents: {
        ...db.taskEvents,
        task_answered: [
          { id: "ev_q", taskId: "task_answered", at: now, type: "question", text: "How much coverage?" },
          { id: "ev_a", taskId: "task_answered", at: now, type: "answer", text: "Cover at least two thirds of each spoken passage so the visual stays anchored to the story." },
        ],
      },
      versions: db.versions[PRJ]!,
      fullRenderKeys: { context: fullRenderContext(project), preview: db.renders.find(r => r.kind === "full")!.key, delivery: "current-delivery" },
    };
    useUiStore.setState(oldUi, true);
    useProjectStore.setState({ current: data, status: "ready", load: vi.fn(), refreshHead: vi.fn(), loadTaskEvents: vi.fn().mockResolvedValue(undefined) });
    vi.spyOn(api, "renders").mockResolvedValue({ renders: [] });
    vi.spyOn(api, "preparePlayback").mockResolvedValue(undefined);
    vi.spyOn(api, "cutPlaybackFile").mockRejectedValue(new Error("Still streaming"));
    vi.spyOn(api, "sourceCaches").mockResolvedValue({ caches: [] });
    vi.spyOn(api, "recordEditReview").mockResolvedValue(undefined);
    vi.spyOn(api, "settings").mockResolvedValue({ settings: db.settings, transcriptionAvailable: true });
    vi.spyOn(api, "skills").mockResolvedValue({ skills: [] });
    vi.spyOn(api, "waveform").mockImplementation(async (mediaId, from, to) => ({ mediaId, from, to, peaks: [0.2, 0.8] }));
    vi.spyOn(api, "cutReview").mockResolvedValue({ review: null });
    vi.spyOn(api, "retakes").mockResolvedValue({ groups: [] } as never);
    vi.spyOn(api, "threadEdits").mockResolvedValue({ version: project.head!, edits: [] });

    const { readFileSync } = await import("node:fs");
    const css = [
      readFileSync(`${import.meta.dirname}/../../simple.css`, "utf8"),
      readFileSync(`${import.meta.dirname}/simpleWorkspace.css`, "utf8"),
    ].join("\n").replace(/\/\*[\s\S]*?\*\//g, "");
    const foldsAt = (el: Element) => {
      let best: { lines: number | undefined; weight: number } | undefined;
      for (const [, selectors, body] of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
        const match = /-webkit-line-clamp:\s*(\d+|unset|none)/.exec(body!);
        if (!match) continue;
        const lines = /^\d+$/.test(match[1]!) ? Number(match[1]) : undefined;
        for (const selector of selectors!.split(",").map(part => part.trim())) {
          let matches = false;
          try { matches = el.matches(selector); } catch { /* Ignore selectors happy-dom cannot match. */ }
          const weight = (selector.match(/[.#[:]/g) ?? []).length;
          if (matches && (!best || weight >= best.weight)) best = { lines, weight };
        }
      }
      return best?.lines;
    };

    await act(async () => root.render(<MemoryRouter><SimpleWorkspace /></MemoryRouter>));
    await act(async () => {});

    // Both Scarlet reply shapes in the chat (.req-said:not(.req-lead) > .req-say.said and .simple-msg.from-scarlet .said)
    // show in full without clamping (2026-12-01), while Scarlet's opening lead sentence (.req-lead) still folds at 3 lines.
    const scarletClosing = container.querySelector<HTMLElement>(".simple-msg.from-scarlet .said")!;
    const scarletReq = container.querySelector<HTMLElement>(".req-said:not(.req-lead) > .req-say.said:not(.is-yours)")!;
    const scarletLead = container.querySelector<HTMLElement>(".req-lead .req-say.said")!;
    expect(scarletClosing).not.toBeNull();
    expect(scarletReq).not.toBeNull();
    expect(scarletLead).not.toBeNull();
    expect([foldsAt(scarletClosing), foldsAt(scarletReq), foldsAt(scarletLead)]).toEqual([undefined, undefined, 3]);
    expect([scarletClosing.getAttribute("aria-expanded"), scarletReq.getAttribute("aria-expanded")]).toEqual([null, null]);

    // Every editor text bubble shape shows its full text without clamping (finished, live, loose, answer, and queued).
    const requestBubbles = [...container.querySelectorAll<HTMLElement>(".unit-msg .unit-bubble > p")];
    expect(requestBubbles.length).toBeGreaterThan(0);
    for (const bubble of requestBubbles) expect(foldsAt(bubble)).toBeUndefined();
    const looseBubble = container.querySelector<HTMLElement>(".simple-turn > .simple-msg.from-you p")!;
    expect(looseBubble).not.toBeNull();
    expect(foldsAt(looseBubble)).toBeUndefined();
    const answerBubble = container.querySelector<HTMLElement>(".req-say.is-yours")!;
    expect(answerBubble).not.toBeNull();
    expect(foldsAt(answerBubble)).toBeUndefined();
    const workingToggle = [...container.querySelectorAll<HTMLButtonElement>(".review-rail-foot .review-sec")].find(b => b.textContent?.startsWith("Working"))!;
    if (workingToggle.getAttribute("aria-expanded") !== "true") await act(async () => workingToggle.click());
    const queuedRow = [...container.querySelectorAll<HTMLButtonElement>('.review-sec-body[aria-label="Working"] button.simple-edit')]
      .find(b => b.textContent?.includes("subtle punch-ins"))!;
    await act(async () => queuedRow.click());
    const queueBubble = container.querySelector<HTMLElement>("#conversation-panel .queue-bubble")!;
    expect(queueBubble).not.toBeNull();
    expect(foldsAt(queueBubble)).toBeUndefined();
  });

  it("anchors finished token usage stats to the message bubble instead of the top-left corner", async () => {
    const db = buildDb(true);
    const project = db.projects.find(p => p.id === PRJ)!;
    const doneTask = db.tasks.find(t => t.id === "task_chat_direct")!;
    const data: ProjectData = {
      id: PRJ,
      project,
      timeline: db.timelines[project.head!]!,
      media: project.media,
      changes: db.changes,
      notes: db.notes,
      renders: db.renders,
      tasks: db.tasks.filter(t => t.state !== "waiting_for_user"),
      taskEvents: db.taskEvents,
      taskUsage: {
        [doneTask.id]: {
          inputTokens: 12000,
          outputTokens: 1800,
          cacheReadTokens: 34000,
          cacheWriteTokens: 400,
          totalTokens: 48200,
          reasoningTokens: 0,
          estimatedApiCostUsd: 0.14,
          runs: 1,
          firstAt: null,
          lastAt: null,
          models: ["claude-opus-4-5"],
        },
      },
      versions: db.versions[PRJ]!,
      fullRenderKeys: { context: fullRenderContext(project), preview: db.renders.find(r => r.kind === "full")!.key, delivery: "current-delivery" },
    };
    useUiStore.setState({ ...oldUi }, true);
    useProjectStore.setState({ current: data, status: "ready", load: vi.fn(), refreshHead: vi.fn(), loadTaskEvents: vi.fn().mockResolvedValue(undefined) });
    vi.spyOn(api, "renders").mockResolvedValue({ renders: [] });
    vi.spyOn(api, "preparePlayback").mockResolvedValue(undefined);
    vi.spyOn(api, "cutPlaybackFile").mockRejectedValue(new Error("Still streaming"));
    vi.spyOn(api, "sourceCaches").mockResolvedValue({ caches: [] });
    vi.spyOn(api, "recordEditReview").mockResolvedValue(undefined);
    vi.spyOn(api, "settings").mockResolvedValue({ settings: db.settings, transcriptionAvailable: true });
    vi.spyOn(api, "skills").mockResolvedValue({ skills: [] });
    vi.spyOn(api, "waveform").mockImplementation(async (mediaId, from, to) => ({ mediaId, from, to, peaks: [0.2, 0.8] }));
    vi.spyOn(api, "cutReview").mockResolvedValue({ review: null });
    vi.spyOn(api, "retakes").mockResolvedValue({ groups: [] } as never);
    vi.spyOn(api, "threadEdits").mockResolvedValue({ version: project.head!, edits: [] });

    await act(async () => root.render(<MemoryRouter><SimpleWorkspace /></MemoryRouter>));
    await act(async () => {});

    // Quiet metrics sit inside .unit-bubble (not inside display:none .unit-meta) so hover opens and anchors to the bubble.
    const unit = container.querySelector<HTMLElement>(`.unit[data-run="${doneTask.id}"]`)!;
    const msg = unit.querySelector<HTMLElement>(":scope > .unit-msg")!;
    const bubble = msg.querySelector<HTMLElement>(".unit-bubble")!;
    const quietBtn = bubble.querySelector<HTMLButtonElement>(".run-tokens.is-quiet")!;
    expect(quietBtn).not.toBeNull();
    expect(msg.querySelector(".unit-meta .run-tokens.is-quiet")).toBeNull();

    vi.spyOn(quietBtn, "getBoundingClientRect").mockReturnValue({
      top: 320, bottom: 370, left: 421, right: 421, width: 0, height: 50, x: 421, y: 320, toJSON: () => ({}),
    } as DOMRect);

    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      // Hovering empty space on .unit-msg outside the bubble does not open the stats popover.
      await act(async () => {
        msg.dispatchEvent(new PointerEvent("pointerenter", { pointerType: "mouse" }));
        vi.advanceTimersByTime(450);
      });
      expect(document.querySelector(".tokens-tip")).toBeNull();

      // Resting on the bubble opens the stats popover positioned above the bubble, not at (8px, 8px).
      await act(async () => {
        bubble.dispatchEvent(new PointerEvent("pointerenter", { pointerType: "mouse" }));
        vi.advanceTimersByTime(450);
      });
      const tip = document.querySelector<HTMLElement>(".tokens-tip")!;
      expect(tip).not.toBeNull();
      expect(tip.textContent).toContain("48,200");
      expect(parseFloat(tip.style.top)).toBeGreaterThan(200);
      expect(parseFloat(tip.style.left)).toBeGreaterThan(200);

      await act(async () => {
        bubble.dispatchEvent(new PointerEvent("pointerleave", { pointerType: "mouse" }));
      });
      expect(document.querySelector(".tokens-tip")).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("unifies lists across requests by video time and combines cross-request edits touching the same graphic clip", async () => {
    const db = buildDb();
    const project = db.projects.find(p => p.id === PRJ)!;
    const baseTimeline = structuredClone(db.timelines[project.head!]!);
    baseTimeline.tracks.push({
      ...makeTrack("video", "Graphics", "v2"),
      clips: [
        makeMediaClip("gfx_opus", 0, 5, 18, { id: "model_intro_opus", label: "Opus 5.5 title" }),
        makeMediaClip("gfx_haiku", 0, 3, 119, { id: "model_intro_haiku", label: "Haiku 5.5 title" }),
      ],
    });
    const baseApproved = db.changes.find(c => c.state === "approved") ?? db.changes[0]!;
    const addChange = {
      ...baseApproved,
      id: "chg_add_gfx",
      state: "approved" as const,
      taskId: "task_add_gfx",
      threadId: "task_add_gfx",
      appliedVersion: project.head!,
      appliedReview: undefined,
      approvedSpots: undefined,
      cutChoices: undefined,
      noteIds: [],
      createdAt: "2026-11-24T10:00:00.000Z",
      description: "Added model titles.",
      ops: [
        { op: "addClip", trackId: "v2", clip: baseTimeline.tracks.at(-1)!.clips[0]! },
        { op: "addClip", trackId: "v2", clip: baseTimeline.tracks.at(-1)!.clips[1]! },
      ],
    };
    const moveChange = {
      ...baseApproved,
      id: "chg_move_gfx",
      state: "approved" as const,
      taskId: "task_move_gfx",
      threadId: "task_move_gfx",
      appliedVersion: project.head!,
      appliedReview: undefined,
      approvedSpots: undefined,
      cutChoices: undefined,
      noteIds: [],
      createdAt: "2026-11-24T10:05:00.000Z",
      description: "Moved Opus title and added Fable title.",
      ops: [
        { op: "updateClip", clipId: "model_intro_opus", patch: { transform: { x: -0.56, y: 0.29, scale: 1 } } },
      ],
    };
    const addTask = Task.parse({
      id: "task_add_gfx", projectId: PRJ, kind: "edit", agent: "claude",
      instruction: "Add titles", state: "done", createdBy: { type: "human", name: "Editor" },
      changeIds: [addChange.id], createdAt: "2026-11-24T10:00:00.000Z",
    });
    const moveTask = Task.parse({
      id: "task_move_gfx", projectId: PRJ, kind: "edit", agent: "claude",
      instruction: "Move the Opus title to the bottom left", state: "done", createdBy: { type: "human", name: "Editor" },
      changeIds: [moveChange.id], createdAt: "2026-11-24T10:05:00.000Z",
    });
    const changes = [addChange, moveChange];
    const tasks = [addTask, moveTask];
    const threads = buildThreads({ changes, tasks, notes: [] });
    const addThread = threads.find(t => t.changes.some(c => c.id === addChange.id))!;
    const moveThread = threads.find(t => t.changes.some(c => c.id === moveChange.id))!;
    const data: ProjectData = {
      id: PRJ,
      project,
      timeline: baseTimeline,
      media: [...project.media, { id: "gfx_opus", name: "Opus", path: "/opus.mov", kind: "graphic", duration: 5 } as never],
      changes,
      notes: [],
      renders: db.renders,
      tasks,
      taskEvents: {},
      versions: db.versions[PRJ]!,
      fullRenderKeys: { context: fullRenderContext(project), preview: db.renders.find(r => r.kind === "full")!.key, delivery: "current-delivery" },
    };
    useUiStore.setState(oldUi, true);
    useProjectStore.setState({ current: data, status: "ready", load: vi.fn(), refreshHead: vi.fn(), loadTaskEvents: vi.fn().mockResolvedValue(undefined) });
    vi.spyOn(api, "renders").mockResolvedValue({ renders: [] });
    vi.spyOn(api, "preparePlayback").mockResolvedValue(undefined);
    vi.spyOn(api, "cutPlaybackFile").mockRejectedValue(new Error("Still streaming"));
    vi.spyOn(api, "sourceCaches").mockResolvedValue({ caches: [] });
    vi.spyOn(api, "recordEditReview").mockResolvedValue(undefined);
    const keepSpy = vi.spyOn(api, "keepEdits").mockResolvedValue(undefined);
    const unkeepSpy = vi.spyOn(api, "unkeepEdits").mockResolvedValue(undefined as never);
    vi.spyOn(api, "settings").mockResolvedValue({ settings: db.settings, transcriptionAvailable: true });
    vi.spyOn(api, "skills").mockResolvedValue({ skills: [] });
    vi.spyOn(api, "waveform").mockImplementation(async (mediaId, from, to) => ({ mediaId, from, to, peaks: [0.2, 0.8] }));
    vi.spyOn(api, "cutReview").mockResolvedValue({ review: null });
    vi.spyOn(api, "retakes").mockResolvedValue({ groups: [] } as never);
    vi.spyOn(api, "threadEdits").mockImplementation(async (_projectId, threadId) => ({
      version: project.head!,
      edits: threadId === addThread.id ? [
        { changeId: addChange.id, spot: 0, label: "Opus 5.5 title", range: { start: 18, end: 21 }, kind: "graphic", previous: [], check: "Check placement." },
        { changeId: addChange.id, spot: 1, label: "Haiku 5.5 title", range: { start: 119, end: 122 }, kind: "graphic", previous: [] },
      ] : threadId === moveThread.id ? [
        { changeId: moveChange.id, spot: 0, label: "Opus 5.5 title", summary: "Moved the Opus 5.5 title to the bottom left.", reason: "Moved to bottom left.", range: { start: 18, end: 23 }, kind: "graphic", previous: [] },
        { changeId: moveChange.id, spot: 1, label: "Fable 5.2 title", range: { start: 62, end: 65 }, kind: "graphic", previous: [] },
      ] : [],
    }));

    await act(async () => root.render(<MemoryRouter><SimpleWorkspace /></MemoryRouter>));
    await act(async () => {});

    // Combined Opus row sits in Needs review; remaining safe edits sit in Done ordered by video time.
    const needRows = [...container.querySelectorAll<HTMLButtonElement>('.review-rail-list ol[aria-label="Edits that need you"] > li > button')];
    expect(needRows.map(r => [r.querySelector(".review-poster-time")?.textContent, r.querySelector(".simple-pass-words")?.firstChild?.textContent]))
      .toEqual([["0:18", "Opus 5.5 title"]]);
    const doneHead = [...container.querySelectorAll<HTMLButtonElement>(".review-sec")].find(b => b.textContent?.includes("Done"))!;
    expect(doneHead.textContent).toBe("Done2");
    await act(async () => doneHead.click());
    const doneRows = [...container.querySelectorAll<HTMLButtonElement>('.review-sec-body[aria-label="Done"] ol > li > button')];
    expect(doneRows.map(r => [r.querySelector(".review-poster-meta")?.textContent, r.querySelector(".simple-pass-words")?.firstChild?.textContent])).toEqual([
      ["1:02 · Applied", "Fable 5.2 title"],
      ["1:59 · Applied", "Haiku 5.5 title"],
    ]);

    // Keep on the combined Opus row keeps both requests' edits of it together.
    await act(async () => needRows[0]!.click());
    await act(async () => {});
    const keepBtn = [...container.querySelectorAll<HTMLButtonElement>(".edit-card button")].find(b => b.textContent?.trim().startsWith("Keep"))!;
    expect(keepBtn).toBeTruthy();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      await act(async () => keepBtn.click());
      await act(async () => {});
      expect(keepSpy).toHaveBeenCalledTimes(2);
      expect(container.querySelector(".simple-header h2.review-sec")?.textContent).toBe("Needs review0");
      await act(async () => { vi.advanceTimersByTime(LINGER_MS + LINGER_FADE_MS); });
      expect(doneHead.textContent).toBe("Done3");
    } finally {
      vi.useRealTimers();
    }

    // ⌘Z undoes BOTH threads' Keep together so the combined row returns cleanly to Needs review.
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "z", metaKey: true, bubbles: true, cancelable: true }));
    });
    await act(async () => {});
    expect(unkeepSpy).toHaveBeenCalledTimes(2);
    expect(container.querySelector(".simple-header h2.review-sec")?.textContent).toBe("Needs review1");
  });

  it("closes the card and shows the timeline without the rejected edit, also from a safe edit", async () => {
    const db = buildDb();
    const project = db.projects.find(p => p.id === PRJ)!;
    const baseTimeline = structuredClone(db.timelines[project.head!]!);
    const leadClip = baseTimeline.tracks[0]!.clips[0]!;
    if (leadClip.kind === "media") leadClip.sourceOut = leadClip.sourceIn + 180;
    const baseApproved = db.changes.find(c => c.state === "approved") ?? db.changes[0]!;
    const batchChange = {
      ...baseApproved,
      id: "chg_batch_reject",
      state: "approved" as const,
      taskId: "task_batch_reject",
      appliedVersion: project.head!,
      appliedReview: undefined,
      approvedSpots: undefined,
      cutChoices: undefined,
      noteIds: [],
      createdAt: "2026-11-24T10:00:00.000Z",
      description: "Added model titles.",
      ops: [],
    };
    const batchTask = Task.parse({
      id: "task_batch_reject", projectId: PRJ, kind: "edit", agent: "claude",
      instruction: "Add titles for every model", state: "done", createdBy: { type: "human", name: "Editor" },
      changeIds: [batchChange.id], createdAt: "2026-11-24T10:00:00.000Z",
    });
    const threads = buildThreads({ changes: [batchChange], tasks: [batchTask], notes: [] });
    const batchThread = threads[0]!;
    let data: ProjectData = {
      id: PRJ,
      project,
      timeline: baseTimeline,
      media: project.media,
      changes: [batchChange],
      notes: [],
      renders: db.renders,
      tasks: [batchTask],
      taskEvents: {},
      versions: db.versions[PRJ]!,
      fullRenderKeys: { context: fullRenderContext(project), preview: db.renders.find(r => r.kind === "full")!.key, delivery: "current-delivery" },
    };
    const rejectedSpots = new Set<number>();
    let ver = 0;
    const rejectEdits = vi.fn(async (_threadId: string, _head: string, edits: { spot: number }[]) => {
      for (const e of edits) rejectedSpots.add(e.spot);
      const nextVer = `ver_reject_${++ver}`;
      data = { ...data, project: { ...data.project, head: nextVer }, timeline: data.timeline && { ...data.timeline, version: nextVer } };
      useProjectStore.setState({ current: data });
      return nextVer;
    });
    useUiStore.setState(oldUi, true);
    useProjectStore.setState({
      current: data, status: "ready", load: vi.fn(), refreshHead: vi.fn(), loadTaskEvents: vi.fn().mockResolvedValue(undefined),
      rejectEdits: rejectEdits as never, createTask: vi.fn(),
    });
    vi.spyOn(api, "renders").mockResolvedValue({ renders: [] });
    vi.spyOn(api, "preparePlayback").mockResolvedValue(undefined);
    vi.spyOn(api, "cutPlaybackFile").mockRejectedValue(new Error("Still streaming"));
    vi.spyOn(api, "sourceCaches").mockResolvedValue({ caches: [] });
    vi.spyOn(api, "recordEditReview").mockResolvedValue(undefined);
    vi.spyOn(api, "settings").mockResolvedValue({ settings: db.settings, transcriptionAvailable: true });
    vi.spyOn(api, "skills").mockResolvedValue({ skills: [] });
    vi.spyOn(api, "waveform").mockImplementation(async (mediaId, from, to) => ({ mediaId, from, to, peaks: [0.2, 0.8] }));
    vi.spyOn(api, "cutReview").mockResolvedValue({ review: null });
    vi.spyOn(api, "retakes").mockResolvedValue({ groups: [] } as never);
    vi.spyOn(api, "timeline").mockImplementation(async (_id, version = "head") => ({ timeline: { ...baseTimeline, version } }));
    vi.spyOn(api, "threadEdits").mockImplementation(async (_projectId, threadId) => ({
      version: data.project.head!,
      edits: threadId !== batchThread.id ? [] : [
        { changeId: batchChange.id, spot: 0, label: "Flagged Opus title", range: { start: 5, end: 8 }, kind: "graphic" as const, previous: [], check: "Check framing.", ...(rejectedSpots.has(0) && { rejected: true as const }) },
        { changeId: batchChange.id, spot: 1, label: "Flagged Fable title", range: { start: 12, end: 15 }, kind: "graphic" as const, previous: [], check: "Check overlap.", ...(rejectedSpots.has(1) && { rejected: true as const }) },
        { changeId: batchChange.id, spot: 2, label: "Haiku 5.5 title", range: { start: 25, end: 28 }, kind: "graphic" as const, previous: [], ...(rejectedSpots.has(2) && { rejected: true as const }) },
        { changeId: batchChange.id, spot: 3, label: "Sonnet 5.5 title", range: { start: 60, end: 63 }, kind: "graphic" as const, previous: [], ...(rejectedSpots.has(3) && { rejected: true as const }) },
        { changeId: batchChange.id, spot: 4, label: "Hydrogen title", range: { start: 100, end: 103 }, kind: "graphic" as const, previous: [], ...(rejectedSpots.has(4) && { rejected: true as const }) },
      ],
    }));

    await act(async () => root.render(<MemoryRouter><SimpleWorkspace /></MemoryRouter>));
    await act(async () => {});

    const aimText = () => container.querySelector(".composer-aim-row")?.textContent ?? "";
    const rejectBtn = () => container.querySelector<HTMLButtonElement>(".edit-card-reject")!;
    const rejectedCardEl = () => container.querySelector('.edit-card[aria-label="Rejected edit"]');

    // Open the first flagged edit (5–8 s), move playhead past its tail, and reject it ->
    // closes the card, shows the timeline without it, and puts the playhead at its spot (5 s).
    const firstNeed = container.querySelector<HTMLButtonElement>('.review-rail-list ol[aria-label="Edits that need you"] > li > button')!;
    await act(async () => firstNeed.click());
    await act(async () => {});
    expect(aimText()).toContain("Flagged Opus title");
    usePlayerStore.setState({ time: 10 });

    await act(async () => rejectBtn().click());
    await act(async () => {});
    expect([
      container.querySelector(".edit-card"),
      rejectedCardEl(),
      aimText(),
      container.querySelector(".simple-timeline-band, .simple-timeline-cut"),
      usePlayerStore.getState().time,
    ]).toEqual([null, null, "", null, 5]);
    // Neither row is opened; the rejected row lingers showing Rejected while only the remaining flagged edit keeps its timeline dot.
    const needRows = [...container.querySelectorAll<HTMLButtonElement>('.review-rail-list ol[aria-label="Edits that need you"] > li > button')];
    expect(needRows.every(r => r.getAttribute("aria-current") === null)).toBe(true);
    expect(needRows.find(r => r.textContent?.includes("Flagged Opus title"))?.textContent).toContain("Rejected");
    expect(container.querySelectorAll('.simple-timeline-mark[data-state="check"]')).toHaveLength(1);

    // Open the first applied edit in Done (Haiku 5.5 title, 25–28 s), keep playhead inside it (26.5 s), and reject ->
    // closes the card instead of stepping to the next one, and leaves the playhead on that exact frame (26.5 s).
    const doneToggle = [...container.querySelectorAll<HTMLButtonElement>(".review-rail-foot .review-sec")]
      .find(b => b.textContent?.startsWith("Done"))!;
    if (doneToggle.getAttribute("aria-expanded") !== "true") {
      await act(async () => doneToggle.click());
      await act(async () => {});
    }
    const safeRow = [...container.querySelectorAll<HTMLButtonElement>('.review-sec-body[aria-label="Done"] ol > li > button')]
      .find(b => b.textContent?.includes("Haiku 5.5 title"))!;
    await act(async () => safeRow.click());
    await act(async () => {});
    expect(aimText()).toContain("Haiku 5.5 title");
    usePlayerStore.setState({ time: 26.5 });

    await act(async () => rejectBtn().click());
    await act(async () => {});
    expect([
      container.querySelector(".edit-card"),
      rejectedCardEl(),
      aimText(),
      container.querySelector(".simple-timeline-band, .simple-timeline-cut"),
      usePlayerStore.getState().time,
    ]).toEqual([null, null, "", null, 26.5]);
    // The rejected edit shows Rejected in Done while the other 2 stay Applied, each its own row, with no row open.
    const doneButtons = [...container.querySelectorAll<HTMLButtonElement>('.review-sec-body[aria-label="Done"] ol > li > button')];
    expect(doneButtons.every(r => r.getAttribute("aria-current") === null)).toBe(true);
    expect(doneButtons.map(r => r.querySelector(".simple-pass-words")?.firstChild?.textContent)).toEqual([
      "Haiku 5.5 title",
      "Sonnet 5.5 title",
      "Hydrogen title",
    ]);
    expect(doneButtons[0]?.textContent).toContain("Rejected");
  });

  it("keeps the middle edits column visible on a newly opened project with no edits yet", async () => {
    const db = buildDb();
    const project = db.projects.find(p => p.id === PRJ)!;
    const data: ProjectData = {
      id: PRJ,
      project,
      timeline: db.timelines[project.head!]!,
      media: project.media,
      changes: [],
      notes: [],
      renders: [],
      tasks: [],
      taskEvents: {},
      versions: db.versions[PRJ]!,
      fullRenderKeys: { context: fullRenderContext(project), preview: "empty-preview", delivery: "empty-delivery" },
    };
    useUiStore.setState(oldUi, true);
    useProjectStore.setState({ current: data, status: "ready", load: vi.fn(), refreshHead: vi.fn(), loadTaskEvents: vi.fn().mockResolvedValue(undefined) });
    vi.spyOn(api, "renders").mockResolvedValue({ renders: [] });
    vi.spyOn(api, "preparePlayback").mockResolvedValue(undefined);
    vi.spyOn(api, "cutPlaybackFile").mockRejectedValue(new Error("Still streaming"));
    vi.spyOn(api, "sourceCaches").mockResolvedValue({ caches: [] });
    vi.spyOn(api, "settings").mockResolvedValue({ settings: db.settings, transcriptionAvailable: true });
    vi.spyOn(api, "skills").mockResolvedValue({ skills: [] });
    vi.spyOn(api, "waveform").mockImplementation(async (mediaId, from, to) => ({ mediaId, from, to, peaks: [0.2, 0.8] }));
    vi.spyOn(api, "cutReview").mockResolvedValue({ review: null });
    vi.spyOn(api, "retakes").mockResolvedValue({ groups: [] } as never);
    vi.spyOn(api, "threadEdits").mockResolvedValue({ version: project.head!, edits: [] });

    await act(async () => root.render(<MemoryRouter><SimpleWorkspace /></MemoryRouter>));
    await act(async () => {});

    const rail = container.querySelector<HTMLElement>("#simple-review-rail")!;
    expect(rail).not.toBeNull();
    expect(rail.hidden).toBe(false);
    expect(container.querySelector(".simple-header h2.review-sec")?.textContent).toBe("Needs review0");
    expect(rail.querySelector(".simple-review-empty")?.textContent).toBe("Edits Scarlet makes show up here.");
    expect(container.querySelector('#simple-chat > [role="separator"]')).not.toBeNull();
    const sections = [...rail.querySelectorAll<HTMLButtonElement>(".review-rail-foot .review-sec")];
    expect(sections.map(b => b.textContent)).toEqual(["Working0", "Done0"]);
    expect(sections.every(b => b.disabled)).toBe(true);
    expect(sections.filter(b => !b.hidden).map(b => b.textContent)).toEqual(["Done0"]);
    expect(sections.every(b => !!b.querySelector("svg"))).toBe(true);
  });

  it("never flashes stale saved edits while threadEdits loads on project open", async () => {
    const db = buildDb();
    const project = db.projects.find(p => p.id === PRJ)!;
    const data: ProjectData = {
      id: PRJ,
      project,
      timeline: db.timelines[project.head!]!,
      media: project.media,
      changes: db.changes,
      notes: db.notes,
      renders: db.renders,
      tasks: db.tasks.filter(t => t.state !== "waiting_for_user"),
      taskEvents: db.taskEvents,
      versions: db.versions[PRJ]!,
      fullRenderKeys: { context: fullRenderContext(project), preview: db.renders.find(r => r.kind === "full")!.key, delivery: "current-delivery" },
    };
    vi.spyOn(api, "renders").mockResolvedValue({ renders: [] });
    vi.spyOn(api, "preparePlayback").mockResolvedValue(undefined);
    vi.spyOn(api, "cutPlaybackFile").mockRejectedValue(new Error("Still streaming"));
    vi.spyOn(api, "sourceCaches").mockResolvedValue({ caches: [] });
    vi.spyOn(api, "recordEditReview").mockResolvedValue(undefined);
    vi.spyOn(api, "settings").mockResolvedValue({ settings: db.settings, transcriptionAvailable: true });
    vi.spyOn(api, "skills").mockResolvedValue({ skills: [] });
    vi.spyOn(api, "waveform").mockImplementation(async (mediaId, from, to) => ({ mediaId, from, to, peaks: [0.2, 0.8] }));
    vi.spyOn(api, "cutReview").mockResolvedValue({ review: null });
    vi.spyOn(api, "retakes").mockResolvedValue({ groups: [] } as never);

    const pending: Array<() => void> = [];
    vi.spyOn(api, "threadEdits").mockImplementation(() => new Promise(resolve => {
      pending.push(() => resolve({ version: project.head!, edits: [] }));
    }));
    useProjectStore.setState({ current: data, status: "ready", load: vi.fn(), refreshHead: vi.fn(), loadTaskEvents: vi.fn().mockResolvedValue(undefined) });

    await act(async () => root.render(<MemoryRouter><SimpleWorkspace /></MemoryRouter>));
    // Engine reads are still in flight: no raw saved edits may flash in the list.
    expect(pending.length).toBeGreaterThan(0);
    expect(container.querySelectorAll(".review-rail-list button.simple-edit, .review-rail-list ol > li > button")).toHaveLength(0);

    // Once the engine responds with zero live edits, the list stays clean with zero transient rows.
    await act(async () => { pending.forEach(done => done()); });
    expect(container.querySelectorAll(".review-rail-list button.simple-edit, .review-rail-list ol > li > button")).toHaveLength(0);
  });

  it("keeps Working and Done headers pinned outside their scrollable bodies", async () => {
    const db = buildDb();
    const project = db.projects.find(p => p.id === PRJ)!;
    const change = db.changes.find(c => c.id === "chg_approved_2") ?? db.changes[0]!;
    const ownerThreadId = buildThreads({ changes: [change], tasks: [], notes: [] })[0]!.id;
    const workingTask = Task.parse({
      id: "task_working_sticky",
      projectId: PRJ,
      kind: "edit",
      agent: "claude",
      instruction: "Polish caption timing",
      state: "running",
      createdBy: { type: "human", name: "Editor" },
      changeIds: [],
      context: { changeId: change.id, editIndex: 0, threadId: ownerThreadId },
      createdAt: "2026-11-26T10:00:00.000Z",
    });
    const data: ProjectData = {
      id: PRJ,
      project,
      timeline: db.timelines[project.head!]!,
      media: project.media,
      changes: [change],
      notes: [],
      renders: db.renders,
      tasks: [workingTask],
      taskEvents: db.taskEvents,
      versions: db.versions[PRJ]!,
      fullRenderKeys: { context: fullRenderContext(project), preview: db.renders.find(r => r.kind === "full")!.key, delivery: "current-delivery" },
    };
    useUiStore.setState(oldUi, true);
    useProjectStore.setState({ current: data, status: "ready", load: vi.fn(), refreshHead: vi.fn(), loadTaskEvents: vi.fn().mockResolvedValue(undefined) });
    vi.spyOn(api, "renders").mockResolvedValue({ renders: [] });
    vi.spyOn(api, "preparePlayback").mockResolvedValue(undefined);
    vi.spyOn(api, "cutPlaybackFile").mockRejectedValue(new Error("Still streaming"));
    vi.spyOn(api, "sourceCaches").mockResolvedValue({ caches: [] });
    vi.spyOn(api, "recordEditReview").mockResolvedValue(undefined);
    vi.spyOn(api, "settings").mockResolvedValue({ settings: db.settings, transcriptionAvailable: true });
    vi.spyOn(api, "skills").mockResolvedValue({ skills: [] });
    vi.spyOn(api, "waveform").mockImplementation(async (mediaId, from, to) => ({ mediaId, from, to, peaks: [0.2, 0.8] }));
    vi.spyOn(api, "cutReview").mockResolvedValue({ review: null });
    vi.spyOn(api, "retakes").mockResolvedValue({ groups: [] } as never);
    vi.spyOn(api, "threadEdits").mockImplementation(async (_projectId, threadId) => ({
      version: project.head!,
      edits: threadId === ownerThreadId ? [
        { changeId: change.id, spot: 0, label: "Polish caption timing", range: { start: 1, end: 3 }, previous: [] },
        { changeId: change.id, spot: 1, label: "Rejected outro clip", range: { start: 5, end: 8 }, previous: [], rejected: true as const },
      ] : [],
    }));

    await act(async () => root.render(<MemoryRouter><SimpleWorkspace /></MemoryRouter>));
    await act(async () => {});

    const foot = container.querySelector<HTMLElement>(".review-rail-foot")!;
    const [workingHead, doneHead] = [...foot.querySelectorAll<HTMLButtonElement>(":scope > .review-sec")];
    const [workingBody, doneBody] = [...foot.querySelectorAll<HTMLElement>(":scope > .review-sec-body")];
    expect(workingHead?.textContent).toBe("Working1");
    expect(doneHead?.textContent).toBe("Done1");
    expect(workingHead?.nextElementSibling).toBe(workingBody);
    expect(doneHead?.nextElementSibling).toBe(doneBody);
    expect(workingBody?.hidden).toBe(false);
    expect(doneBody?.hidden).toBe(true);

    // Expanding Done opens both bodies inside the non-scrolling flex column foot.
    await act(async () => doneHead!.click());
    await act(async () => {});
    expect(workingBody?.hidden).toBe(false);
    expect(doneBody?.hidden).toBe(false);

    // CSS keeps the footer non-scrolling, pins both headers (flex: none), and scrolls each section body independently.
    const { readFileSync } = await import("node:fs");
    const workspaceCss = readFileSync(`${import.meta.dirname}/simpleWorkspace.css`, "utf8");
    const footRule = /\[data-workspace\]\s+\.review-rail-foot\s*\{([^}]*)\}/.exec(workspaceCss)?.[1] ?? "";
    expect(footRule).toMatch(/display:\s*flex/);
    expect(footRule).toMatch(/flex-direction:\s*column/);
    expect(footRule).toMatch(/overflow:\s*hidden/);
    expect(footRule).not.toMatch(/overflow-y:\s*auto/);
    const secRule = /\[data-workspace\]\s+\.review-sec\s*\{([^}]*)\}/.exec(workspaceCss)?.[1] ?? "";
    expect(secRule).toMatch(/flex:\s*none/);
    const bodyRule = /\[data-workspace\]\s+\.review-sec-body\s*\{([^}]*)\}/.exec(workspaceCss)?.[1] ?? "";
    expect(bodyRule).toMatch(/overflow-y:\s*auto/);
    expect(bodyRule).toMatch(/min-height:\s*0/);
  });

  it("shows a check mark over a kept Needs review edit before moving it to Done and shows live working statuses in Working", async () => {
    const db = buildDb();
    const project = db.projects.find(p => p.id === PRJ)!;
    const change = db.changes.find(c => c.id === "chg_approved_2") ?? db.changes[0]!;
    const ownerThreadId = buildThreads({ changes: [change], tasks: [], notes: [] })[0]!.id;
    let data: ProjectData = {
      id: PRJ,
      project: { ...project, editingPaused: false },
      timeline: db.timelines[project.head!]!,
      media: project.media,
      changes: [change],
      notes: [],
      renders: db.renders,
      tasks: [],
      taskEvents: db.taskEvents,
      versions: db.versions[PRJ]!,
      fullRenderKeys: { context: fullRenderContext(project), preview: db.renders.find(r => r.kind === "full")!.key, delivery: "current-delivery" },
    };
    useUiStore.setState(oldUi, true);
    useProjectStore.setState({ current: data, status: "ready", load: vi.fn(), refreshHead: vi.fn(), loadTaskEvents: vi.fn().mockResolvedValue(undefined) });
    vi.spyOn(api, "renders").mockResolvedValue({ renders: [] });
    vi.spyOn(api, "preparePlayback").mockResolvedValue(undefined);
    vi.spyOn(api, "cutPlaybackFile").mockRejectedValue(new Error("Still streaming"));
    vi.spyOn(api, "sourceCaches").mockResolvedValue({ caches: [] });
    vi.spyOn(api, "recordEditReview").mockResolvedValue(undefined);
    vi.spyOn(api, "keepEdits").mockResolvedValue(undefined);
    vi.spyOn(api, "settings").mockResolvedValue({ settings: db.settings, transcriptionAvailable: true });
    vi.spyOn(api, "skills").mockResolvedValue({ skills: [] });
    vi.spyOn(api, "waveform").mockImplementation(async (mediaId, from, to) => ({ mediaId, from, to, peaks: [0.2, 0.8] }));
    vi.spyOn(api, "cutReview").mockResolvedValue({ review: null });
    vi.spyOn(api, "retakes").mockResolvedValue({ groups: [] } as never);
    vi.spyOn(api, "threadEdits").mockImplementation(async (_projectId, threadId) => ({
      version: project.head!,
      edits: threadId === ownerThreadId ? [
        { changeId: change.id, spot: 0, label: "Flagged intro cut", range: { start: 1, end: 3 }, kind: "cut", previous: [], check: "Check the cut." },
        { changeId: change.id, spot: 1, label: "Safe captions", range: { start: 5, end: 8 }, kind: "text", previous: [] },
        { changeId: change.id, spot: 2, label: "Safe music bed", range: { start: 9, end: 12 }, kind: "audio", previous: [] },
      ] : [],
    }));

    await act(async () => root.render(<MemoryRouter><SimpleWorkspace /></MemoryRouter>));
    await act(async () => {});

    const flaggedBtn = container.querySelector<HTMLButtonElement>('.review-rail-list ol[aria-label="Edits that need you"] > li > button')!;
    await act(async () => flaggedBtn.click());
    await act(async () => {});

    const keepBtn = [...container.querySelectorAll<HTMLButtonElement>(".edit-card button")]
      .find(b => b.textContent?.trim() === "Keep")!;
    const footHead = (name: "Working" | "Done") => [...container.querySelectorAll<HTMLButtonElement>(".review-rail-foot .review-sec")]
      .find(b => b.textContent?.startsWith(name))!;

    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      // 1) Keeping a flagged edit shows data-lingering="done" with the kept check over its thumbnail before moving to Done.
      await act(async () => keepBtn.click());
      await act(async () => {});
      const keptFlagged = container.querySelector<HTMLLIElement>('.review-rail-list ol[aria-label="Edits that need you"] > li')!;
      expect(keptFlagged.dataset.lingering).toBe("done");
      expect(keptFlagged.querySelector(".review-poster-kept")).not.toBeNull();
      expect(keptFlagged.querySelector(".review-poster-meta")?.textContent).toContain("Kept");
      expect(keptFlagged.querySelector(".simple-unkeep")).toBeNull();
      expect(footHead("Done").textContent).toBe("Done2");

      // 2) Revising safe edits moves them straight to Working with spinner / waiting / reconnecting labels.
      const runningTask = Task.parse({
        id: "task_status_running", projectId: PRJ, kind: "edit", agent: "claude",
        instruction: "Make captions larger", state: "running",
        createdBy: { type: "human", name: "Editor" }, changeIds: [],
        context: { changeId: change.id, editIndex: 1, threadId: ownerThreadId },
        createdAt: "2026-11-26T10:01:00.000Z",
      });
      const queuedTask = Task.parse({
        id: "task_status_queued", projectId: PRJ, kind: "edit", agent: "claude",
        instruction: "Lower music bed", state: "queued",
        createdBy: { type: "human", name: "Editor" }, changeIds: [],
        context: { changeId: change.id, editIndex: 2, threadId: ownerThreadId },
        createdAt: "2026-11-26T10:02:00.000Z",
      });
      data = { ...data, tasks: [runningTask, queuedTask] };
      await act(async () => { useProjectStore.setState({ current: data }); });
      await act(async () => {});

      expect(footHead("Working").textContent).toBe("Working2");
      if (footHead("Working").getAttribute("aria-expanded") !== "true") await act(async () => footHead("Working").click());
      const workingItems = () => [...container.querySelectorAll<HTMLLIElement>('.review-sec-body[aria-label="Working"] ol > li')];
      const runningLi = workingItems().find(li => li.textContent?.includes("Safe captions"))!;
      const queuedLi = workingItems().find(li => li.textContent?.includes("Safe music bed"))!;
      expect([runningLi.dataset.working, runningLi.hasAttribute("data-paused")]).toEqual(["busy", false]);
      expect(runningLi.querySelector(".review-poster.is-working .review-poster-shimmer")).not.toBeNull();
      expect([queuedLi.dataset.working, queuedLi.hasAttribute("data-paused")]).toEqual(["pending", false]);
      expect(queuedLi.querySelector(".review-poster-shimmer")).toBeNull();
      expect(queuedLi.querySelector(".review-work-step")?.textContent).toBe("Waiting for an agent");

      const queuedWord = async (task: Task) => {
        data = { ...data, tasks: [runningTask, task] };
        await act(async () => { useProjectStore.setState({ current: data }); });
        await act(async () => {});
        return workingItems().find(li => li.textContent?.includes("Safe music bed"))?.querySelector(".review-work-step")?.textContent;
      };
      expect(await queuedWord({ ...queuedTask, retryAfter: "2026-11-26T10:03:00.000Z" })).toBe("Reconnecting…");
      expect(await queuedWord(queuedTask)).toBe("Waiting for an agent");

      // 3) Pausing project editing marks the queued row paused while keeping the running row spinning.
      data = { ...data, project: { ...data.project, editingPaused: true } };
      await act(async () => { useProjectStore.setState({ current: data }); });
      await act(async () => {});
      const pausedQueued = workingItems().find(li => li.textContent?.includes("Safe music bed"))!;
      const stillRunning = workingItems().find(li => li.textContent?.includes("Safe captions"))!;
      expect(pausedQueued.hasAttribute("data-paused")).toBe(true);
      expect(pausedQueued.querySelector(".review-poster-shimmer")).toBeNull();
      expect(stillRunning.querySelector(".review-poster.is-working .review-poster-shimmer")).not.toBeNull();

      // 4) After LINGER_MS + LINGER_FADE_MS, the kept flagged row leaves Needs review and lands in Done.
      await act(async () => { vi.advanceTimersByTime(LINGER_MS + LINGER_FADE_MS); });
      expect(container.querySelectorAll('.review-rail-list ol[aria-label="Edits that need you"] > li')).toHaveLength(0);
      expect(footHead("Done").textContent).toBe("Done1");
      expect(footHead("Working").textContent).toBe("Working2");
    } finally {
      vi.useRealTimers();
    }
  });

  it.runIf(process.platform === "darwin")("keeps all three edit scrollbars clear of the sidebar resize handle", async () => {
    setupReview();
    await act(async () => root.render(<MemoryRouter><SimpleWorkspace /></MemoryRouter>));
    const { execFileSync } = await import("node:child_process");
    const { join } = await import("node:path");
    const styles = await Promise.all([
      import("../../index.css?inline"), import("../../workspace.css?inline"), import("../../simple.css?inline"),
      import("./conversations.css?inline"), import("./simpleWorkspace.css?inline"),
    ]);
    // Measure the actual sidebar in WebKit. Happy DOM has no scrollbar geometry or hit testing.
    const html = `<!doctype html><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
      <style>${styles.map(s => s.default).join("\n")} .simple-rail { height: 760px; }</style>
      <div data-workspace>${container.querySelector("#simple-chat")!.outerHTML}</div>`;
    const measure = `(() => {
      const divider = document.querySelector(".chat-divider");
      const seam = document.querySelector("#simple-chat").getBoundingClientRect().right - 1;
      const lists = [...document.querySelectorAll(".review-rail-scroll, .review-sec-body")];
      for (const list of lists) {
        list.hidden = false;
        list.insertAdjacentHTML("beforeend", '<div style="height:1200px"></div>');
      }
      return lists.map(list => {
        list.scrollTop = 50;
        const rect = list.getBoundingClientRect();
        const y = rect.top + rect.height / 2;
        return {
          scrolled: list.scrollTop > 0,
          edgeResizes: document.elementFromPoint(rect.right - 2, y) === divider,
          seamResizes: document.elementFromPoint(seam, y) === divider,
        };
      });
    })()`;
    const output = execFileSync("xcrun", ["swift", join(import.meta.dirname, "../../../test/measureLayout.swift")], {
      input: JSON.stringify({ html, measure }), encoding: "utf8", timeout: 60_000,
    });
    expect(JSON.parse(output)).toEqual(Array(3).fill({ scrolled: true, edgeResizes: false, seamResizes: true }));
  }, 65_000);

  it("aligns version numbers into one vertical column across rows in the edits lists", async () => {
    const { readFileSync } = await import("node:fs");
    const simpleCss = readFileSync(`${import.meta.dirname}/../../simple.css`, "utf8");
    const workspaceCss = readFileSync(`${import.meta.dirname}/simpleWorkspace.css`, "utf8");
    // Shared subgrid tracks keep the right-hand tag column uniform across rows (e.g. B-roll, Overlay, Edit, Graphic).
    expect(simpleCss).toMatch(/\.simple-pass-list\s*\{[^}]*display:\s*grid;[^}]*grid-template-columns:\s*46px minmax\(0,\s*1fr\) auto;/);
    expect(simpleCss).toMatch(/\.simple-pass-list\s*>\s*li\s*>\s*button\s*\{[^}]*grid-template-columns:\s*subgrid;/);
    expect(simpleCss).toMatch(/\.simple-pass-value\s*\{[^}]*justify-self:\s*end;/);
    expect(simpleCss).toMatch(/\.simple-pass-check\s*\{[^}]*justify-self:\s*end;/);
    // Title text expands to fill the title track so every row's v2/v3 lands on the same vertical line.
    expect(simpleCss).toMatch(/\.simple-pass-label:has\(>\s*\.edit-version\)\s*>\s*:is\(\.simple-pass-words,\s*\.simple-edit-words\)\s*\{\s*flex:\s*1 1 auto;\s*\}/);
    expect(workspaceCss).toMatch(/\[data-workspace\]\s+\.review-rail-list\s*\{[^}]*display:\s*grid;[^}]*grid-template-columns:\s*46px minmax\(0,\s*1fr\) auto;/);
    expect(workspaceCss).toMatch(/\[data-workspace\]\s+\.review-rail-list\s+\.simple-pass-list\.simple-edits\s*\{[^}]*grid-template-columns:\s*subgrid;/);
    expect(workspaceCss).toMatch(/\[data-workspace\]\s+\.review-rail\s+\.simple-pass-label:has\(>\s*\.edit-version\):not\(:has\(>\s*\.simple-pass-more\)\)\s*>\s*:is\(\.simple-edit-words,\s*\.simple-pass-words\)\s*\{\s*flex:\s*1 1 auto;\s*\}/);
    // Version numbers use a subtler tone than trailing kind tags so titles and tags lead visually.
    expect(simpleCss).toMatch(/\.edit-version\s*\{[^}]*color:\s*var\(--color-dim\);[^}]*opacity:\s*\.65;/);
    expect(simpleCss).toMatch(/\.edit-version\.is-new\s*\{[^}]*color:\s*var\(--color-muted\);[^}]*opacity:\s*1;/);
  });

  it("treats a continuous multi-clip B-roll section across requests as one line item, highlights the full section, and keeps all shots together", async () => {
    const db = buildDb();
    const project = db.projects.find(p => p.id === PRJ)!;
    const brollMedia = [
      { id: "med_flyer_1", kind: "video" as const, name: "Wright Flyer ground.mp4", path: "media/wf1.mp4", hash: "wf1", duration: 10, source: { url: "https://example.com/wf1", capturedAt: "2026-11-26T00:00:00Z" } },
      { id: "med_flyer_2", kind: "image" as const, name: "Wright Flyer flight.jpg", path: "media/wf2.jpg", hash: "wf2", duration: 10, source: { url: "https://example.com/wf2", capturedAt: "2026-11-26T00:00:00Z" } },
      { id: "med_flyer_3", kind: "video" as const, name: "China Clipper.mp4", path: "media/wf3.mp4", hash: "wf3", duration: 10, source: { url: "https://example.com/wf3", capturedAt: "2026-11-26T00:00:00Z" } },
    ];
    const baseTimeline = structuredClone(db.timelines[project.head!]!);
    const leadClip = baseTimeline.tracks[0]!.clips[0]!;
    if (leadClip.kind === "media") leadClip.sourceOut = leadClip.sourceIn + 240;
    baseTimeline.tracks.push({
      id: "v_broll", kind: "video", name: "B-roll", muted: false, hidden: false,
      clips: [
        { id: "clip_wf_1", kind: "media", mediaId: "med_flyer_1", sourceIn: 0, sourceOut: 4, timelineIn: 10, speed: 1, opacity: 1, volume: 0, audioFadeIn: 0, audioFadeOut: 0, videoFadeIn: 0, videoFadeOut: 0, effects: [], enabled: true },
        { id: "clip_wf_2", kind: "media", mediaId: "med_flyer_2", sourceIn: 0, sourceOut: 4, timelineIn: 14, speed: 1, opacity: 1, volume: 0, audioFadeIn: 0, audioFadeOut: 0, videoFadeIn: 0, videoFadeOut: 0, effects: [], enabled: true },
        { id: "clip_wf_3", kind: "media", mediaId: "med_flyer_3", sourceIn: 0, sourceOut: 4, timelineIn: 18, speed: 1, opacity: 1, volume: 0, audioFadeIn: 0, audioFadeOut: 0, videoFadeIn: 0, videoFadeOut: 0, effects: [], enabled: true },
      ],
    });
    const baseApproved = db.changes.find(c => c.state === "approved") ?? db.changes[0]!;
    const chg1 = { ...baseApproved, id: "chg_wf_1", state: "approved" as const, taskId: "task_wf_1", appliedVersion: project.head!, appliedReview: undefined, approvedSpots: undefined, cutChoices: undefined, noteIds: [], createdAt: "2026-11-26T10:00:00.000Z", description: "Added Wright Flyer launch rail B-roll.", ops: [] };
    const chg2 = { ...baseApproved, id: "chg_wf_2", state: "approved" as const, taskId: "task_wf_2", appliedVersion: project.head!, appliedReview: undefined, approvedSpots: undefined, cutChoices: undefined, noteIds: [], createdAt: "2026-11-26T10:05:00.000Z", description: "Extended Wright Flyer sequence.", ops: [] };
    const task1 = Task.parse({ id: "task_wf_1", projectId: PRJ, kind: "edit", agent: "claude", instruction: "Add B-roll", state: "done", createdBy: { type: "human", name: "Editor" }, changeIds: [chg1.id], createdAt: "2026-11-26T10:00:00.000Z" });
    const task2 = Task.parse({ id: "task_wf_2", projectId: PRJ, kind: "edit", agent: "claude", instruction: "Add more aviation shots", state: "done", createdBy: { type: "human", name: "Editor" }, changeIds: [chg2.id], createdAt: "2026-11-26T10:05:00.000Z" });
    const threads = buildThreads({ changes: [chg1, chg2], tasks: [task1, task2], notes: [] });
    const [t1, t2] = threads;
    const data: ProjectData = {
      id: PRJ,
      project,
      timeline: baseTimeline,
      media: [...project.media, ...brollMedia],
      changes: [chg1, chg2],
      notes: [],
      renders: db.renders,
      tasks: [task1, task2],
      taskEvents: {},
      versions: db.versions[PRJ]!,
      fullRenderKeys: { context: fullRenderContext(project), preview: db.renders.find(r => r.kind === "full")!.key, delivery: "current-delivery" },
    };
    useUiStore.setState(oldUi, true);
    useProjectStore.setState({ current: data, status: "ready", load: vi.fn(), refreshHead: vi.fn(), loadTaskEvents: vi.fn().mockResolvedValue(undefined) });
    vi.spyOn(api, "renders").mockResolvedValue({ renders: [] });
    vi.spyOn(api, "preparePlayback").mockResolvedValue(undefined);
    vi.spyOn(api, "cutPlaybackFile").mockRejectedValue(new Error("Still streaming"));
    vi.spyOn(api, "sourceCaches").mockResolvedValue({ caches: [] });
    vi.spyOn(api, "recordEditReview").mockResolvedValue(undefined);
    const keepSpy = vi.spyOn(api, "keepEdits").mockResolvedValue(undefined);
    vi.spyOn(api, "settings").mockResolvedValue({ settings: db.settings, transcriptionAvailable: true });
    vi.spyOn(api, "skills").mockResolvedValue({ skills: [] });
    vi.spyOn(api, "waveform").mockImplementation(async (mediaId, from, to) => ({ mediaId, from, to, peaks: [0.2, 0.8] }));
    vi.spyOn(api, "cutReview").mockResolvedValue({ review: null });
    vi.spyOn(api, "retakes").mockResolvedValue({ groups: [] } as never);
    vi.spyOn(api, "threadEdits").mockImplementation(async (_projectId, threadId) => ({
      version: project.head!,
      edits: threadId === t1!.id
        ? [{ changeId: chg1.id, spot: 0, label: "Wright Flyer on launch rail", range: { start: 10, end: 14 }, kind: "broll", previous: [], check: "Revised" }]
        : threadId === t2!.id
          ? [
            { changeId: chg2.id, spot: 0, label: "Wright Flyer lifts off", range: { start: 14, end: 18 }, kind: "broll", previous: [], check: "Revised" },
            { changeId: chg2.id, spot: 1, label: "China Clipper over water", range: { start: 18, end: 22 }, kind: "broll", previous: [] },
          ]
          : [],
    }));

    await act(async () => root.render(<MemoryRouter><SimpleWorkspace /></MemoryRouter>));
    await act(async () => {});

    // All three back-to-back clips across both requests collapse into ONE Needs review line item at 0:10 with zero leftover Done edits.
    const needRows = [...container.querySelectorAll<HTMLButtonElement>('.review-rail-list ol[aria-label="Edits that need you"] > li > button')];
    expect(needRows).toHaveLength(1);
    expect(needRows[0]!.querySelector(".review-poster-time")?.textContent).toBe("0:10");
    expect(needRows[0]!.querySelector(".simple-pass-words")?.firstChild?.textContent).toBe("Wright Flyer on launch rail");
    expect(needRows[0]!.querySelector(".review-poster-meta")?.textContent).toBe("0:10 · B-roll");
    expect(container.querySelector('.review-sec-body[aria-label="Done"] ol > li')).toBeNull();

    // Clicking the one row opens it with one B-roll band and keeping it keeps BOTH threads' edits together.
    await act(async () => needRows[0]!.click());
    await act(async () => {});
    const keepBtn = [...container.querySelectorAll<HTMLButtonElement>(".edit-card button")].find(b => b.textContent?.trim() === "Keep")!;
    expect(keepBtn).toBeTruthy();
    await act(async () => keepBtn.click());
    await act(async () => {});
    expect(keepSpy).toHaveBeenCalledTimes(2);
  });

  it("keeps single-edit revisions visible in chronological order in the chat with target headers while queued, working, and done", async () => {
    const db = buildDb();
    const project = db.projects.find(p => p.id === PRJ)!;
    const ownerChange = db.changes.find(c => c.id === "chg_approved_2")!;
    const ownerThreadId = ownerChange.threadId ?? ownerChange.taskId ?? ownerChange.id;
    const ago = (min: number) => new Date(Date.now() - min * 60_000).toISOString();
    const laterChange = {
      ...ownerChange,
      id: "chg_rev_v2",
      taskId: "task_rev_done",
      threadId: ownerThreadId,
      description: "Made the graphic slower so each step lands on cue.",
      createdAt: ago(3),
      updatedAt: ago(3),
    };
    const laterWholeTask = Task.parse({
      id: "task_later_whole",
      projectId: PRJ,
      kind: "edit",
      agent: "claude",
      instruction: "Keep B-roll stills to three seconds each.",
      state: "done",
      summary: "Shortened every archival still to three seconds.",
      createdBy: { type: "human", name: "Editor" },
      changeIds: [],
      createdAt: ago(6),
      startedAt: ago(5.9),
      finishedAt: ago(5),
    });
    const doneRevTask = Task.parse({
      id: "task_rev_done",
      projectId: PRJ,
      kind: "edit",
      agent: "claude",
      instruction: "Slow down the chain animation so each step lands with my words",
      state: "done",
      reply: "Slowed the graphic so each step enters on your spoken cue.",
      createdBy: { type: "human", name: "Editor" },
      changeIds: ["chg_rev_v2"],
      context: { changeId: ownerChange.id, editIndex: 1, threadId: ownerThreadId, message: "Slow down the chain animation so each step lands with my words" },
      createdAt: ago(4),
      startedAt: ago(3.9),
      finishedAt: ago(3),
    });
    const workingRevTask = Task.parse({
      id: "task_rev_working",
      projectId: PRJ,
      kind: "edit",
      agent: "claude",
      instruction: "Hold the final frame half a second longer",
      state: "running",
      createdBy: { type: "human", name: "Editor" },
      changeIds: [],
      context: { changeId: "chg_rev_v2", editIndex: 0, threadId: ownerThreadId, message: "Hold the final frame half a second longer" },
      createdAt: ago(2),
      startedAt: ago(1.9),
    });
    const queuedRevTask = Task.parse({
      id: "task_rev_queued",
      projectId: PRJ,
      kind: "edit",
      agent: "claude",
      instruction: "Lower the music bed slightly under the intro",
      state: "queued",
      createdBy: { type: "human", name: "Editor" },
      changeIds: [],
      context: { changeId: ownerChange.id, editIndex: 0, threadId: ownerThreadId, message: "Lower the music bed slightly under the intro" },
      createdAt: ago(1),
    });
    const data: ProjectData = {
      id: PRJ,
      project,
      timeline: db.timelines[project.head!]!,
      media: project.media,
      changes: [...db.changes, laterChange],
      notes: db.notes,
      renders: db.renders,
      tasks: [...db.tasks.filter(t => t.state !== "waiting_for_user" && t.state !== "running"), laterWholeTask, doneRevTask, workingRevTask, queuedRevTask],
      taskEvents: db.taskEvents,
      versions: db.versions[PRJ]!,
      fullRenderKeys: { context: fullRenderContext(project), preview: db.renders.find(r => r.kind === "full")!.key, delivery: "current-delivery" },
    };
    useUiStore.setState(oldUi, true);
    useProjectStore.setState({ current: data, status: "ready", load: vi.fn(), refreshHead: vi.fn(), loadTaskEvents: vi.fn().mockResolvedValue(undefined) });
    vi.spyOn(api, "renders").mockResolvedValue({ renders: [] });
    vi.spyOn(api, "preparePlayback").mockResolvedValue(undefined);
    vi.spyOn(api, "cutPlaybackFile").mockRejectedValue(new Error("Still streaming"));
    vi.spyOn(api, "sourceCaches").mockResolvedValue({ caches: [] });
    vi.spyOn(api, "recordEditReview").mockResolvedValue(undefined);
    vi.spyOn(api, "settings").mockResolvedValue({ settings: db.settings, transcriptionAvailable: true });
    vi.spyOn(api, "skills").mockResolvedValue({ skills: [] });
    vi.spyOn(api, "waveform").mockImplementation(async (mediaId, from, to) => ({ mediaId, from, to, peaks: [0.2, 0.8] }));
    vi.spyOn(api, "cutReview").mockResolvedValue({ review: null });
    vi.spyOn(api, "retakes").mockResolvedValue({ groups: [] } as never);
    vi.spyOn(api, "threadEdits").mockImplementation(async (_projectId, threadId) => ({
      version: project.head!,
      edits: threadId === ownerThreadId ? [
        { changeId: ownerChange.id, spot: 0, label: "Quiet music bed", kind: "audio" as const, range: { start: 0, end: 10 }, previous: [] },
        { changeId: "chg_rev_v2", spot: 0, label: "From separate tools to a long chain", kind: "graphic" as const, range: { start: 381, end: 389 }, previous: [{ changeId: ownerChange.id, spot: 1 }], check: "Check timing." },
      ] : [],
    }));

    await act(async () => root.render(<MemoryRouter><SimpleWorkspace /></MemoryRouter>));
    await act(async () => {});

    // Open the thread's conversation to inspect its revisions (done, working, and queued) in chronological order.
    const workingToggle = [...container.querySelectorAll<HTMLButtonElement>(".review-rail-foot .review-sec")]
      .find(b => b.textContent?.startsWith("Working"))!;
    if (workingToggle.getAttribute("aria-expanded") !== "true") await act(async () => workingToggle.click());
    const workingRowTexts = [...container.querySelectorAll('.review-sec-body[aria-label="Working"] button.simple-edit')].map(el => el.textContent ?? "");
    expect(workingRowTexts.some(t => t.includes("From separate tools to a long chain"))).toBe(true);
    expect(workingRowTexts.some(t => t.includes("Quiet music bed"))).toBe(true);

    const openConv = [...container.querySelectorAll<HTMLButtonElement>('.review-sec-body[aria-label="Working"] .edit-conversation button')]
      .find(b => b.getAttribute("aria-label")?.includes("From separate tools to a long chain"))!;
    await act(async () => openConv.click());
    await act(async () => {});
    const panel = container.querySelector<HTMLElement>("#conversation-panel")!;
    const chatUnits = [...panel.querySelectorAll<HTMLElement>("[data-run]")];
    const runIds = chatUnits.map(el => el.dataset.run);
    expect(runIds.indexOf("task_rev_done")).toBeGreaterThanOrEqual(0);
    expect(runIds.indexOf("task_rev_working")).toBeGreaterThan(runIds.indexOf("task_rev_done"));

    // Finished revision shows a compact target reference directly above the standard user bubble + Scarlet's reply.
    const doneUnit = panel.querySelector<HTMLElement>('[data-run="task_rev_done"]')!;
    const doneTarget = doneUnit.querySelector<HTMLElement>(".unit-msg > .rev-target")!;
    const doneBubble = doneUnit.querySelector<HTMLElement>(".unit-msg > .unit-bubble.is-revision")!;
    expect(doneTarget).not.toBeNull();
    expect(doneBubble).not.toBeNull();
    expect(doneTarget.nextElementSibling).toBe(doneBubble);
    expect(doneTarget.querySelector(".rev-target-action")?.textContent).toBe("Revising graphic");
    expect(doneTarget.querySelector(".rev-target-time")?.textContent).toBe("6:21");
    expect(doneTarget.querySelector(".rev-target-title")?.textContent).toBe("From separate tools to a long chain");
    // Just its time and name: the version is in its tooltip, and there is no reply arrow or chevron.
    expect(doneTarget.querySelector(".rev-target-ver")).toBeNull();
    expect(doneTarget.getAttribute("title")).toContain("(v2)");
    expect(doneTarget.querySelector("svg")).toBeNull();
    expect(doneBubble.querySelector(":scope > p")?.textContent).toContain("Slow down the chain animation so each step lands with my words");
    expect(doneUnit.textContent).toContain("Slowed the graphic so each step enters on your spoken cue.");

    // Working revision shows v3 above the same user bubble right in the conversation.
    const workingUnit = panel.querySelector<HTMLElement>('[data-run="task_rev_working"]')!;
    expect(workingUnit.querySelector(".unit-msg > .rev-target .rev-target-action")?.textContent).toBe("Revising graphic");
    expect(workingUnit.querySelector(".unit-msg > .rev-target")?.getAttribute("title")).toContain("(v3)");
    // Its Stop is the word Stop on the working line under it, not an icon under the bubble.
    expect(workingUnit.querySelector(".unit-msg .unit-stop-edit")).toBeNull();
    expect(workingUnit.querySelector(".req-now .run-stop")?.textContent).toBe("Stop");
    expect(workingUnit.querySelector(".unit-msg > .unit-bubble > p")?.textContent).toContain("Hold the final frame half a second longer");

    // Clicking the revision header opens that edit on the timeline and shows the reply arrow and v2 above the message box.
    await act(async () => doneUnit.querySelector<HTMLButtonElement>("button.rev-target")!.click());
    await act(async () => {});
    expect(container.querySelector('.composer-aim-badge[aria-label="Revising"] svg')).not.toBeNull();
    expect(container.querySelector(".composer-aim")?.textContent).not.toContain("Revising");
    expect(container.querySelector(".composer-aim-words")?.textContent).toBe("From separate tools to a long chain");
    expect(container.querySelector(".composer-aim-rowcopy .edit-version")?.textContent).toBe("v2");

    // Queued single-edit revision also places the compact target reference right above the standard queue bubble in its edit's conversation.
    const openMusicConv = [...container.querySelectorAll<HTMLButtonElement>('.review-sec-body[aria-label="Working"] .edit-conversation button')]
      .find(b => b.getAttribute("aria-label")?.includes("Quiet music bed"))!;
    await act(async () => openMusicConv.click());
    await act(async () => {});
    const queuedBubble = panel.querySelector<HTMLElement>(".queue-bubble.is-revision")!;
    expect(queuedBubble).not.toBeNull();
    const queuedRow = queuedBubble.closest<HTMLElement>(".queue-row")!;
    const queuedTarget = queuedRow.querySelector<HTMLElement>(":scope > .rev-target")!;
    expect(queuedTarget).not.toBeNull();
    expect(queuedTarget.nextElementSibling).toBe(queuedBubble);
    expect(queuedTarget.querySelector(".rev-target-action")?.textContent).toBe("Revising audio");
    expect(queuedTarget.querySelector(".rev-target-title")?.textContent).toBe("Quiet music bed");
    expect(queuedBubble.textContent).toContain("Lower the music bed slightly under the intro");
  });

  it("shows no v2 badge after approving a B-roll to-do and labels its first revision as v2 in rail, aim bar, chat, and queue", async () => {
    const db = buildDb();
    const project = db.projects.find(p => p.id === PRJ)!;
    const ownerChange = db.changes.find(c => c.id === "chg_approved_2")!;
    const ownerThread = buildThreads({ changes: db.changes, tasks: db.tasks, notes: db.notes }).find(t => t.changes.some(c => c.id === ownerChange.id))!;
    const ownerThreadId = ownerThread.id;
    const baseMs = Date.now();
    const ago = (min: number) => new Date(baseMs - min * 60_000).toISOString();

    const addBrollTask = Task.parse({
      id: "task_add_broll",
      projectId: PRJ,
      kind: "edit",
      agent: "claude",
      instruction: "The editor asked you to add what this to-do asks for: “Online payment checkout”.",
      state: "done",
      createdBy: { type: "human", name: "Editor" },
      changeIds: ["chg_broll_v1"],
      context: { changeId: ownerChange.id, editIndex: 0, threadId: ownerThreadId, message: ADD_MESSAGE },
      createdAt: ago(10),
      startedAt: ago(9.9),
      finishedAt: ago(9),
    });
    const addBrollChange = {
      ...ownerChange,
      id: "chg_broll_v1",
      taskId: "task_add_broll",
      threadId: ownerThreadId,
      description: "Added checkout B-roll",
      createdAt: ago(9),
      timelineEdits: [{ label: "Online payment checkout", range: { start: 78, end: 84 }, replaces: { changeId: ownerChange.id, spot: 0 } }],
    };
    const addSecondBrollTask = Task.parse({
      id: "task_add_broll_2",
      projectId: PRJ,
      kind: "edit",
      agent: "claude",
      instruction: "The editor asked you to add what this to-do asks for: “Researcher testing a sample”.",
      state: "done",
      createdBy: { type: "human", name: "Editor" },
      changeIds: ["chg_broll2_v1"],
      context: { changeId: ownerChange.id, editIndex: 1, threadId: ownerThreadId, message: ADD_MESSAGE },
      createdAt: ago(8),
      startedAt: ago(7.9),
      finishedAt: ago(7),
    });
    const addSecondBrollChange = {
      ...ownerChange,
      id: "chg_broll2_v1",
      taskId: "task_add_broll_2",
      threadId: ownerThreadId,
      description: "Added researcher B-roll",
      createdAt: ago(7),
      timelineEdits: [{ label: "Added a researcher testing a sample", range: { start: 120, end: 125 }, replaces: { changeId: ownerChange.id, spot: 1 } }],
    };
    const doneRevBroll2Task = Task.parse({
      id: "task_rev_broll_2_done",
      projectId: PRJ,
      kind: "edit",
      agent: "claude",
      instruction: "Use a tighter crop on the researcher clip",
      state: "done",
      createdBy: { type: "human", name: "Editor" },
      changeIds: ["chg_broll2_v2"],
      context: { changeId: "chg_broll2_v1", editIndex: 0, threadId: ownerThreadId, message: "Use a tighter crop on the researcher clip" },
      createdAt: ago(5),
      startedAt: ago(4.9),
      finishedAt: ago(4),
    });
    const doneRevBroll2Change = {
      ...ownerChange,
      id: "chg_broll2_v2",
      taskId: "task_rev_broll_2_done",
      threadId: ownerThreadId,
      description: "Tighter crop on researcher clip",
      createdAt: ago(4),
      timelineEdits: [{ label: "Added a researcher testing a sample", range: { start: 120, end: 125 }, replaces: { changeId: "chg_broll2_v1", spot: 0 } }],
    };
    const queuedRevBroll1Task = Task.parse({
      id: "task_rev_broll_1_queued",
      projectId: PRJ,
      kind: "edit",
      agent: "claude",
      instruction: "Trim half a second off the checkout clip",
      state: "queued",
      createdBy: { type: "human", name: "Editor" },
      changeIds: [],
      context: { changeId: "chg_broll_v1", editIndex: 0, threadId: ownerThreadId, message: "Trim half a second off the checkout clip" },
      createdAt: ago(1),
    });

    const data: ProjectData = {
      id: PRJ,
      project,
      timeline: db.timelines[project.head!]!,
      media: project.media,
      changes: [...db.changes, addBrollChange, addSecondBrollChange, doneRevBroll2Change],
      notes: db.notes,
      renders: db.renders,
      tasks: [...db.tasks.filter(t => t.state !== "waiting_for_user" && t.state !== "running"), addBrollTask, addSecondBrollTask, doneRevBroll2Task, queuedRevBroll1Task],
      taskEvents: db.taskEvents,
      versions: db.versions[PRJ]!,
      fullRenderKeys: { context: fullRenderContext(project), preview: db.renders.find(r => r.kind === "full")!.key, delivery: "current-delivery" },
    };
    useUiStore.setState(oldUi, true);
    useProjectStore.setState({ current: data, status: "ready", load: vi.fn(), refreshHead: vi.fn(), loadTaskEvents: vi.fn().mockResolvedValue(undefined) });
    vi.spyOn(api, "renders").mockResolvedValue({ renders: [] });
    vi.spyOn(api, "preparePlayback").mockResolvedValue(undefined);
    vi.spyOn(api, "cutPlaybackFile").mockRejectedValue(new Error("Still streaming"));
    vi.spyOn(api, "sourceCaches").mockResolvedValue({ caches: [] });
    vi.spyOn(api, "recordEditReview").mockResolvedValue(undefined);
    vi.spyOn(api, "settings").mockResolvedValue({ settings: db.settings, transcriptionAvailable: true });
    vi.spyOn(api, "skills").mockResolvedValue({ skills: [] });
    vi.spyOn(api, "waveform").mockImplementation(async (mediaId, from, to) => ({ mediaId, from, to, peaks: [0.2, 0.8] }));
    vi.spyOn(api, "cutReview").mockResolvedValue({ review: null });
    vi.spyOn(api, "retakes").mockResolvedValue({ groups: [] } as never);
    vi.spyOn(api, "threadEdits").mockImplementation(async (_projectId, threadId) => ({
      version: project.head!,
      edits: threadId === ownerThreadId ? [
        { changeId: "chg_broll_v1", spot: 0, label: "Online payment checkout", kind: "broll" as const, range: { start: 78, end: 84 },
          previous: [{ changeId: ownerChange.id, spot: 0 }], priorMarkers: 1, check: REVISED_CHECK },
        { changeId: "chg_broll2_v2", spot: 0, label: "Added a researcher testing a sample", kind: "broll" as const, range: { start: 120, end: 125 },
          previous: [{ changeId: ownerChange.id, spot: 1 }, { changeId: "chg_broll2_v1", spot: 0 }], priorMarkers: 1, check: REVISED_CHECK },
      ] : [],
    }));

    await act(async () => root.render(<MemoryRouter><SimpleWorkspace /></MemoryRouter>));
    await act(async () => {});

    // First-version B-roll fulfilled from a to-do has NO v2 badge; the revised one shows v2 (not v3).
    const rows = [...container.querySelectorAll<HTMLButtonElement>(".review-rail button.simple-edit")];
    const checkoutRow = rows.find(r => r.textContent?.includes("Online payment checkout"))!;
    const researcherRow = rows.find(r => r.textContent?.includes("Added a researcher testing a sample"))!;
    expect(checkoutRow).toBeTruthy();
    expect(checkoutRow.querySelector(".edit-version")).toBeNull();
    expect(researcherRow.querySelector(".edit-version")?.textContent).toBe("v2");

    // Clicking the first-version B-roll shows no v2 pill in the composer aim bar.
    await act(async () => checkoutRow.click());
    await act(async () => {});
    expect(container.querySelector(".composer-aim-words")?.textContent).toBe("Online payment checkout");
    expect(container.querySelector(".composer-aim-rowcopy .edit-version")).toBeNull();

    // First revision of the second B-roll shows (v2) and "Updated to v2" (not v3) in the chat.
    const revDoneUnit = container.querySelector<HTMLElement>('.simple-chat [data-run="task_rev_broll_2_done"]')!;
    expect(revDoneUnit.querySelector(".unit-msg > .rev-target")?.getAttribute("title")).toContain("(v2)");
    expect(revDoneUnit.textContent).toContain("Updated to v2");

    // Queued revision of the first-version B-roll shows (v2) (not v3) when its conversation is opened.
    const openCheckoutConv = [...container.querySelectorAll<HTMLButtonElement>(".review-rail .edit-conversation button")]
      .find(b => b.getAttribute("aria-label")?.includes("Online payment checkout"))!;
    await act(async () => openCheckoutConv.click());
    await act(async () => {});
    const queuedTarget = container.querySelector<HTMLElement>("#conversation-panel .queue-row > .rev-target")!;
    expect(queuedTarget.getAttribute("title")).toContain("(v2)");
  });

  it("puts a whole-video request's Stop on its working line in the chat, as a revision bubble's is", async () => {
    const db = buildDb();
    const project = db.projects.find(p => p.id === PRJ)!;
    const data: ProjectData = {
      id: PRJ,
      project,
      timeline: db.timelines[project.head!]!,
      media: project.media,
      changes: db.changes,
      notes: db.notes,
      renders: db.renders,
      tasks: db.tasks.filter(t => t.state !== "waiting_for_user"),
      taskEvents: db.taskEvents,
      versions: db.versions[PRJ]!,
      fullRenderKeys: { context: fullRenderContext(project), preview: db.renders.find(r => r.kind === "full")!.key, delivery: "current-delivery" },
    };
    const cancelTask = vi.fn().mockResolvedValue(undefined);
    useUiStore.setState(oldUi, true);
    useProjectStore.setState({ current: data, status: "ready", load: vi.fn(), refreshHead: vi.fn(), loadTaskEvents: vi.fn().mockResolvedValue(undefined), cancelTask });
    vi.spyOn(api, "renders").mockResolvedValue({ renders: [] });
    vi.spyOn(api, "preparePlayback").mockResolvedValue(undefined);
    vi.spyOn(api, "cutPlaybackFile").mockRejectedValue(new Error("Still streaming"));
    vi.spyOn(api, "sourceCaches").mockResolvedValue({ caches: [] });
    vi.spyOn(api, "settings").mockResolvedValue({ settings: db.settings, transcriptionAvailable: true });
    vi.spyOn(api, "skills").mockResolvedValue({ skills: [] });
    vi.spyOn(api, "waveform").mockImplementation(async (mediaId, from, to) => ({ mediaId, from, to, peaks: [0.2, 0.8] }));
    vi.spyOn(api, "cutReview").mockResolvedValue({ review: null });
    vi.spyOn(api, "retakes").mockResolvedValue({ groups: [] } as never);
    vi.spyOn(api, "threadEdits").mockResolvedValue({ version: project.head!, edits: [] });

    await act(async () => root.render(<MemoryRouter><SimpleWorkspace /></MemoryRouter>));
    await act(async () => {});

    const unit = container.querySelector<HTMLElement>('.simple-chat .unit[data-run="task_running"]')!;
    expect(unit.querySelector(".unit-msg > .rev-target")).toBeNull();
    // No square under the bubble: the word Stop ends the line of what Scarlet is on, and the time keeps counting there.
    expect(unit.querySelector(".unit-msg .unit-stop-edit")).toBeNull();
    expect(unit.querySelector(".unit-msg .unit-tokens:not(.is-quiet) .run-work-time")).not.toBeNull();
    const stop = unit.querySelector<HTMLButtonElement>(".req-now .req-right .run-stop")!;
    expect(stop.textContent).toBe("Stop");
    await act(async () => stop.click());
    expect(cancelTask).toHaveBeenCalledWith("task_running");
  });

  it("auto-clears the Working row highlight after a few seconds when an edit is sent there, unless clicked or being typed", async () => {
    const db = buildDb();
    const project = db.projects.find(p => p.id === PRJ)!;
    const change = db.changes.find(c => c.id === "chg_approved_2") ?? db.changes[0]!;
    const ownerThreadId = buildThreads({ changes: db.changes, tasks: db.tasks, notes: db.notes })
      .find(t => t.changes.some(c => c.id === change.id))!.id;
    const editOne = { changeId: change.id, spot: 0, label: "Kept overlay", kind: "overlay" as const, range: { start: 1, end: 4 }, previous: [] as { changeId: string; spot: number }[] };
    const editTwo = { changeId: change.id, spot: 1, label: "Kept captions", kind: "graphic" as const, range: { start: 6, end: 9 }, previous: [] as { changeId: string; spot: number }[] };
    let liveEdits: Array<{ changeId: string; spot: number; label: string; kind: "overlay" | "graphic"; range: { start: number; end: number }; previous: { changeId: string; spot: number }[]; check?: string }> = [editOne, editTwo];
    let currentHead = project.head!;
    let currentData: ProjectData = {
      id: PRJ,
      project: { ...project, head: currentHead },
      timeline: { ...db.timelines[project.head!]!, version: currentHead },
      media: project.media,
      changes: db.changes,
      notes: db.notes,
      renders: db.renders,
      tasks: db.tasks.filter(t => t.state !== "waiting_for_user" && t.state !== "running"),
      taskEvents: db.taskEvents,
      versions: db.versions[PRJ]!,
      fullRenderKeys: { context: fullRenderContext(project), preview: db.renders.find(r => r.kind === "full")!.key, delivery: "current-delivery" },
    };

    const { keepEdits } = await import("../../lib/keptEdits");
    keepEdits(PRJ, ownerThreadId, [editOne, editTwo], currentHead);

    const oldHosts = useHostsStore.getState();
    vi.spyOn(window, "matchMedia").mockImplementation(query => ({
      matches: false, media: query, onchange: null,
      addListener: vi.fn(), removeListener: vi.fn(), addEventListener: vi.fn(), removeEventListener: vi.fn(), dispatchEvent: vi.fn(),
    } as unknown as MediaQueryList));
    useHostsStore.setState({ hosts: db.hosts });
    useUiStore.setState(oldUi, true);
    const createTask = vi.fn().mockImplementation(async () => undefined);
    useProjectStore.setState({ current: currentData, status: "ready", load: vi.fn(), refreshHead: vi.fn(), loadTaskEvents: vi.fn().mockResolvedValue(undefined), createTask });
    vi.spyOn(api, "renders").mockResolvedValue({ renders: [] });
    vi.spyOn(api, "preparePlayback").mockResolvedValue(undefined);
    vi.spyOn(api, "cutPlaybackFile").mockRejectedValue(new Error("Still streaming"));
    vi.spyOn(api, "sourceCaches").mockResolvedValue({ caches: [] });
    vi.spyOn(api, "recordEditReview").mockResolvedValue(undefined);
    vi.spyOn(api, "keepEdits").mockResolvedValue(undefined);
    vi.spyOn(api, "settings").mockResolvedValue({ settings: db.settings, transcriptionAvailable: true });
    vi.spyOn(api, "skills").mockResolvedValue({ skills: [] });
    vi.spyOn(api, "waveform").mockImplementation(async (mediaId, from, to) => ({ mediaId, from, to, peaks: [0.2, 0.8] }));
    vi.spyOn(api, "cutReview").mockResolvedValue({ review: null });
    vi.spyOn(api, "retakes").mockResolvedValue({ groups: [] } as never);
    vi.spyOn(api, "threadEdits").mockImplementation(async (_projectId, threadId) => ({
      version: currentHead,
      edits: threadId === ownerThreadId ? (liveEdits as never) : [],
    }));

    await act(async () => root.render(<MemoryRouter><SimpleWorkspace /></MemoryRouter>));
    await act(async () => {});

    const doneToggle = () => [...container.querySelectorAll<HTMLButtonElement>(".review-rail-foot .review-sec")]
      .find(b => b.textContent?.startsWith("Done"))!;
    const workingBtn = (label: string) => [...container.querySelectorAll<HTMLButtonElement>('.review-sec-body[aria-label="Working"] button.simple-edit')]
      .find(b => b.textContent?.includes(label));
    const doneBtn = (label: string) => [...container.querySelectorAll<HTMLButtonElement>('.review-sec-body[aria-label="Done"] button.simple-edit')]
      .find(b => b.textContent?.includes(label));

    // Open Done and send a revision for "Kept captions" with the section still open.
    await act(async () => doneToggle().click());
    await act(async () => {});
    await act(async () => doneBtn("Kept captions")!.click());
    await act(async () => {});
    expect(doneBtn("Kept captions")!.classList.contains("is-on")).toBe(true);

    vi.useFakeTimers();
    try {
      const now = new Date().toISOString();
      const baseTask = db.tasks.find(t => t.id === "task_done") ?? db.tasks[0]!;
      const revTask1 = Task.parse({
        ...baseTask, id: "task_rev_done_captions", kind: "edit", state: "running",
        createdAt: now, startedAt: now, finishedAt: undefined, summary: null, changeIds: [],
        instruction: "Make captions larger",
        context: { changeId: change.id, editIndex: 1, threadId: ownerThreadId, message: "Make captions larger" },
      });
      currentData = { ...currentData, tasks: [...currentData.tasks, revTask1] };
      await act(async () => { useProjectStore.setState({ current: currentData }); });
      await act(async () => {});

      // Moving a revision into Working puts it there immediately, highlighted.
      expect(workingBtn("Kept captions")?.classList.contains("is-on")).toBe(true);

      // Still highlighted just before WORKING_HIGHLIGHT_MS.
      const playMock = HTMLMediaElement.prototype.play as ReturnType<typeof vi.fn>;
      await act(async () => { vi.advanceTimersByTime(WORKING_HIGHLIGHT_MS - 100); });
      expect(workingBtn("Kept captions")?.classList.contains("is-on")).toBe(true);

      // Typing in the composer pauses the auto-clear countdown.
      await act(async () => { useUiStore.getState().setAgentDraft("Wait, also adjust the font"); });
      await act(async () => { vi.advanceTimersByTime(WORKING_HIGHLIGHT_MS + 500); });
      expect(workingBtn("Kept captions")?.classList.contains("is-on")).toBe(true);

      // Clearing the draft lets the countdown finish: the row stops standing out (without starting playback when paused),
      // and the edit stays open, with the message box still on it, so its card comes back on the new version.
      playMock.mockClear();
      await act(async () => { useUiStore.getState().setAgentDraft(""); });
      await act(async () => { vi.advanceTimersByTime(WORKING_HIGHLIGHT_MS); });
      await act(async () => {});
      expect(workingBtn("Kept captions")?.classList.contains("is-on")).toBe(false);
      expect(workingBtn("Kept captions")?.getAttribute("aria-current")).toBe("true");
      expect(container.querySelector(".composer-aim-row")?.textContent).toContain("Kept captions");
      expect(playMock).not.toHaveBeenCalled();

      // Explicitly clicking the row in Working keeps it highlighted indefinitely.
      await act(async () => workingBtn("Kept captions")!.click());
      await act(async () => {});
      expect(workingBtn("Kept captions")?.classList.contains("is-on")).toBe(true);
      await act(async () => { vi.advanceTimersByTime(WORKING_HIGHLIGHT_MS * 3); });
      expect(workingBtn("Kept captions")?.classList.contains("is-on")).toBe(true);

      // When that revision finishes and lands back in Needs review (v2) while still open,
      // the active section syncs back to Needs review so revising it from the composer moves on cleanly.
      currentHead = `${project.head!}_v2`;
      const editTwoV2 = { changeId: "chg_captions_v2", spot: 0, label: "Kept captions", kind: "graphic" as const, range: { start: 6, end: 9 }, previous: [{ changeId: change.id, spot: 1 }], check: "Check caption size." };
      liveEdits = [editOne, editTwoV2];
      const doneV2Change = { ...change, id: "chg_captions_v2", taskId: revTask1.id, threadId: ownerThreadId };
      currentData = {
        ...currentData,
        project: { ...currentData.project, head: currentHead },
        timeline: { ...currentData.timeline!, version: currentHead },
        changes: [...currentData.changes, doneV2Change],
        tasks: currentData.tasks.map(t => t.id === revTask1.id ? Task.parse({ ...t, state: "done", finishedAt: now, changeIds: ["chg_captions_v2"] }) : t),
      };
      await act(async () => { useProjectStore.setState({ current: currentData }); });
      await act(async () => {});
      await act(async () => {});

      const needsBtn = [...container.querySelectorAll<HTMLButtonElement>(".review-rail-list button.simple-edit")]
        .find(b => b.textContent?.includes("Kept captions"))!;
      expect(needsBtn).toBeTruthy();
      expect(needsBtn.classList.contains("is-on")).toBe(true);
      expect(container.querySelector(".edit-card")).not.toBeNull();

      // Sending a revision from Needs review on v2 closes the card immediately instead of staying stuck in Working.
      const revTask2 = Task.parse({
        ...baseTask, id: "task_rev_v2_captions", kind: "edit", state: "running",
        createdAt: now, startedAt: now, finishedAt: undefined, summary: null, changeIds: [],
        instruction: "Try bolder weight",
        context: { changeId: "chg_captions_v2", editIndex: 0, threadId: ownerThreadId, message: "Try bolder weight" },
      });
      createTask.mockImplementation(async () => {
        currentData = { ...currentData, tasks: [...currentData.tasks, revTask2] };
        useProjectStore.setState({ current: currentData });
        return revTask2;
      });
      await act(async () => { useUiStore.getState().setAgentDraft("Try bolder weight"); });
      await act(async () => {});
      const sendBtn = container.querySelector<HTMLButtonElement>(".composer-send")!;
      expect(sendBtn.disabled).toBe(false);
      await act(async () => sendBtn.click());
      await act(async () => {});
      expect(createTask).toHaveBeenCalledTimes(1);
      expect(container.querySelector(".edit-card")).toBeNull();
      expect(container.querySelector(".review-rail button.is-on")).toBeNull();
    } finally {
      vi.useRealTimers();
      useHostsStore.setState(oldHosts, true);
    }

    const { readFileSync } = await import("node:fs");
    const workspaceCss = readFileSync(`${import.meta.dirname}/simpleWorkspace.css`, "utf8");
    expect(workspaceCss).toContain('.review-sec-body[aria-label="Working"] :is(.simple-pass-list > li > button, .simple-edit) { transition: background-color .3s ease; }');
  });

  it("keeps Working collapsed and bumps its count subtly when revisions move into Working", async () => {
    const db = buildDb();
    const project = db.projects.find(p => p.id === PRJ)!;
    const change = db.changes.find(c => c.id === "chg_approved_2") ?? db.changes[0]!;
    const ownerThreadId = buildThreads({ changes: [change], tasks: [], notes: [] })[0]!.id;
    let currentData: ProjectData = {
      id: PRJ,
      project,
      timeline: db.timelines[project.head!]!,
      media: project.media,
      changes: [change],
      notes: [],
      renders: db.renders,
      tasks: [],
      taskEvents: db.taskEvents,
      versions: db.versions[PRJ]!,
      fullRenderKeys: { context: fullRenderContext(project), preview: db.renders.find(r => r.kind === "full")!.key, delivery: "current-delivery" },
    };
    const keptWrap = { changeId: change.id, spot: 3, label: "Kept wrap", range: { start: 9, end: 11 }, previous: [] };
    const { keepEdits } = await import("../../lib/keptEdits");
    keepEdits(PRJ, ownerThreadId, [keptWrap], project.head!);
    useUiStore.setState(oldUi, true);
    useProjectStore.setState({ current: currentData, status: "ready", load: vi.fn(), refreshHead: vi.fn(), loadTaskEvents: vi.fn().mockResolvedValue(undefined) });
    vi.spyOn(api, "renders").mockResolvedValue({ renders: [] });
    vi.spyOn(api, "preparePlayback").mockResolvedValue(undefined);
    vi.spyOn(api, "cutPlaybackFile").mockRejectedValue(new Error("Still streaming"));
    vi.spyOn(api, "sourceCaches").mockResolvedValue({ caches: [] });
    vi.spyOn(api, "recordEditReview").mockResolvedValue(undefined);
    vi.spyOn(api, "keepEdits").mockResolvedValue(undefined);
    vi.spyOn(api, "settings").mockResolvedValue({ settings: db.settings, transcriptionAvailable: true });
    vi.spyOn(api, "skills").mockResolvedValue({ skills: [] });
    vi.spyOn(api, "waveform").mockImplementation(async (mediaId, from, to) => ({ mediaId, from, to, peaks: [0.2, 0.8] }));
    vi.spyOn(api, "cutReview").mockResolvedValue({ review: null });
    vi.spyOn(api, "retakes").mockResolvedValue({ groups: [] } as never);
    vi.spyOn(api, "threadEdits").mockImplementation(async (_projectId, threadId) => ({
      version: currentData.project.head!,
      edits: threadId === ownerThreadId ? [
        { changeId: change.id, spot: 0, label: "Flagged cut A", range: { start: 1, end: 2 }, previous: [], check: "Check join A." },
        { changeId: change.id, spot: 1, label: "Flagged cut B", range: { start: 4, end: 5 }, previous: [], check: "Check join B." },
        { changeId: change.id, spot: 2, label: "Flagged cut C", range: { start: 7, end: 8 }, previous: [], check: "Check join C." },
        keptWrap,
      ] : [],
    }));

    await act(async () => root.render(<MemoryRouter><SimpleWorkspace /></MemoryRouter>));
    await act(async () => {});

    const workingBtn = () => [...container.querySelectorAll<HTMLButtonElement>(".review-rail-foot .review-sec")]
      .find(b => b.textContent?.startsWith("Working"))!;
    const doneBtn = () => [...container.querySelectorAll<HTMLButtonElement>(".review-rail-foot .review-sec")]
      .find(b => b.textContent?.startsWith("Done"))!;
    const workingBody = () => container.querySelector<HTMLElement>('.review-sec-body[aria-label="Working"]')!;
    const workingCount = () => workingBtn().querySelector<HTMLElement>(".review-sec-count")!;

    expect(workingBtn().textContent).toBe("Working0");
    expect(workingBtn().hidden).toBe(true);
    expect(workingBtn().getAttribute("aria-expanded")).toBe("false");
    expect(workingBody().hidden).toBe(true);
    expect(workingCount().classList.contains("is-bumped")).toBe(false);

    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const now = new Date().toISOString();
      const baseTask = db.tasks.find(t => t.id === "task_done") ?? db.tasks[0]!;
      const rev1 = Task.parse({
        ...baseTask, id: "task_rev_collapse_1", kind: "edit", state: "running",
        createdAt: now, startedAt: now, finishedAt: undefined, summary: null, changeIds: [],
        instruction: "Tighten cut A",
        context: { changeId: change.id, editIndex: 0, threadId: ownerThreadId, message: "Tighten cut A" },
      });
      currentData = { ...currentData, tasks: [...currentData.tasks, rev1] };
      await act(async () => { useProjectStore.setState({ current: currentData }); });
      await act(async () => {});

      // First revision auto-opens Working; once the editor folds Working, later revisions keep it collapsed and bump its count subtly.
      expect(workingBtn().textContent).toBe("Working1");
      expect(workingBtn().disabled).toBe(false);
      expect(workingBtn().getAttribute("aria-expanded")).toBe("true");
      expect(workingBody().hidden).toBe(false);
      await act(async () => workingBtn().click());
      expect(workingBtn().getAttribute("aria-expanded")).toBe("false");
      expect(workingBody().hidden).toBe(true);

      // A second revision moving into Working while manually collapsed stays collapsed and bumps 1 -> 2.
      const rev2 = Task.parse({
        ...baseTask, id: "task_rev_collapse_2", kind: "edit", state: "running",
        createdAt: now, startedAt: now, finishedAt: undefined, summary: null, changeIds: [],
        instruction: "Tighten cut B",
        context: { changeId: change.id, editIndex: 1, threadId: ownerThreadId, message: "Tighten cut B" },
      });
      currentData = { ...currentData, tasks: [...currentData.tasks, rev2] };
      await act(async () => { useProjectStore.setState({ current: currentData }); });
      await act(async () => {});
      expect(workingBtn().textContent).toBe("Working2");
      expect(workingBtn().getAttribute("aria-expanded")).toBe("false");
      expect(workingBody().hidden).toBe(true);
      expect(workingCount().classList.contains("is-bumped")).toBe(true);
      expect(workingCount().dataset.prev).toBe("1");

      await act(async () => { vi.advanceTimersByTime(800); });
      expect(workingCount().classList.contains("is-bumped")).toBe(false);
      expect(workingCount().dataset.prev).toBeUndefined();

      // Revising an already-open edit from Done while Working is folded also keeps Working collapsed and bumps 2 -> 3.
      await act(async () => doneBtn().click());
      await act(async () => {});
      const doneRow = [...container.querySelectorAll<HTMLButtonElement>('.review-sec-body[aria-label="Done"] button.simple-edit')]
        .find(b => b.textContent?.includes("Kept wrap"))!;
      await act(async () => doneRow.click());
      await act(async () => {});
      const rev4 = Task.parse({
        ...baseTask, id: "task_rev_collapse_4", kind: "edit", state: "running",
        createdAt: now, startedAt: now, finishedAt: undefined, summary: null, changeIds: [],
        instruction: "Soften wrap",
        context: { changeId: change.id, editIndex: 3, threadId: ownerThreadId, message: "Soften wrap" },
      });
      currentData = { ...currentData, tasks: [...currentData.tasks, rev4] };
      await act(async () => { useProjectStore.setState({ current: currentData }); });
      await act(async () => {});
      expect(workingBtn().textContent).toBe("Working3");
      expect(workingBtn().hidden).toBe(false);
      expect(workingBtn().getAttribute("aria-expanded")).toBe("false");
      expect(workingBody().hidden).toBe(true);
      expect(workingCount().classList.contains("is-bumped")).toBe(true);
      expect(workingCount().dataset.prev).toBe("2");

      // Once all working items finish (count hits 0), Working collapses and resets the fold preference.
      currentData = {
        ...currentData,
        tasks: currentData.tasks.map(t => Task.parse({ ...t, state: "done", finishedAt: now })),
      };
      await act(async () => { useProjectStore.setState({ current: currentData }); });
      await act(async () => {});
      expect(workingBtn().textContent).toBe("Working0");
      expect(workingBtn().hidden).toBe(true);
      expect(workingBtn().getAttribute("aria-expanded")).toBe("false");
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps Done folded after finishing Needs review via Keep, Revise, or ArrowDown", async () => {
    const db = buildDb();
    const project = db.projects.find(p => p.id === PRJ)!;
    const change = db.changes.find(c => c.id === "chg_approved_2") ?? db.changes[0]!;
    const ownerThreadId = buildThreads({ changes: [change], tasks: [], notes: [] })[0]!.id;
    let currentData: ProjectData = {
      id: PRJ,
      project,
      timeline: db.timelines[project.head!]!,
      media: project.media,
      changes: [change],
      notes: [],
      renders: db.renders,
      tasks: [],
      taskEvents: db.taskEvents,
      versions: db.versions[PRJ]!,
      fullRenderKeys: { context: fullRenderContext(project), preview: db.renders.find(r => r.kind === "full")!.key, delivery: "current-delivery" },
    };
    const prevHosts = useHostsStore.getState();
    useHostsStore.setState({ hosts: db.hosts });
    useUiStore.setState(oldUi, true);
    useProjectStore.setState({ current: currentData, status: "ready", load: vi.fn(), refreshHead: vi.fn(), loadTaskEvents: vi.fn().mockResolvedValue(undefined) });
    vi.spyOn(api, "renders").mockResolvedValue({ renders: [] });
    vi.spyOn(api, "preparePlayback").mockResolvedValue(undefined);
    vi.spyOn(api, "cutPlaybackFile").mockRejectedValue(new Error("Still streaming"));
    vi.spyOn(api, "sourceCaches").mockResolvedValue({ caches: [] });
    vi.spyOn(api, "recordEditReview").mockResolvedValue(undefined);
    vi.spyOn(api, "keepEdits").mockResolvedValue(undefined);
    vi.spyOn(api, "unkeepEdits").mockResolvedValue(undefined);
    vi.spyOn(api, "settings").mockResolvedValue({ settings: db.settings, transcriptionAvailable: true });
    vi.spyOn(api, "skills").mockResolvedValue({ skills: [] });
    vi.spyOn(api, "waveform").mockImplementation(async (mediaId, from, to) => ({ mediaId, from, to, peaks: [0.2, 0.8] }));
    vi.spyOn(api, "cutReview").mockResolvedValue({ review: null });
    vi.spyOn(api, "retakes").mockResolvedValue({ groups: [] } as never);
    vi.spyOn(api, "threadEdits").mockImplementation(async (_projectId, threadId) => ({
      version: currentData.project.head!,
      edits: threadId === ownerThreadId ? [
        { changeId: change.id, spot: 0, label: "Flagged cut A", range: { start: 1, end: 2 }, previous: [], check: "Check join A." },
        { changeId: change.id, spot: 1, label: "Flagged zoom B", range: { start: 4, end: 6 }, previous: [], check: "Check framing B." },
        { changeId: change.id, spot: 2, label: "Safe music bed", range: { start: 0, end: 10 }, previous: [] },
        { changeId: change.id, spot: 3, label: "Safe captions", range: { start: 2, end: 5 }, previous: [] },
      ] : [],
    }));
    const createTask = vi.spyOn(api, "createTask").mockImplementation(async (projectId, body) => {
      const task = Task.parse({
        id: "task_revise_last_flagged", projectId, kind: "edit", agent: "claude", instruction: body.instruction, state: "queued",
        createdBy: { type: "human", name: "Editor" }, changeIds: [], createdAt: "2026-11-30T16:30:00.000Z", context: body.context,
      });
      currentData = { ...currentData, tasks: [...currentData.tasks, task] };
      useProjectStore.setState({ current: currentData });
      return { task };
    });

    try {
      await act(async () => root.render(<MemoryRouter><SimpleWorkspace /></MemoryRouter>));
      await act(async () => {});

      const doneToggle = () => [...container.querySelectorAll<HTMLButtonElement>(".review-rail-foot .review-sec")]
        .find(b => b.textContent?.startsWith("Done"))!;
      const doneBody = () => container.querySelector<HTMLElement>('.review-sec-body[aria-label="Done"]')!;
      const openRowTitle = () => container.querySelector('#simple-review-rail [aria-current="true"] .simple-pass-words')?.firstChild?.textContent;
      const flaggedRows = () => [...container.querySelectorAll<HTMLButtonElement>('#simple-review-rail [role="group"][aria-label="Needs review"] > ol > li > button')];
      const pressKey = (key: string, init: KeyboardEventInit = {}) => act(async () => {
        window.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init }));
      });

      expect(doneToggle().getAttribute("aria-expanded")).toBe("false");
      expect(doneBody().hidden).toBe(true);

      // Stepping with ArrowDown past the last flagged edit stays on the last flagged edit and leaves Done folded.
      await act(async () => flaggedRows()[0]!.click());
      await act(async () => {});
      expect(openRowTitle()).toBe("Flagged cut A");
      await pressKey("ArrowDown");
      await act(async () => {});
      expect(openRowTitle()).toBe("Flagged zoom B");
      await pressKey("ArrowDown");
      await act(async () => {});
      expect(openRowTitle()).toBe("Flagged zoom B");
      expect(doneToggle().getAttribute("aria-expanded")).toBe("false");
      expect(doneBody().hidden).toBe(true);

      // Keep through all remaining Needs review items: card closes and Done stays folded.
      await act(async () => flaggedRows()[0]!.click());
      await act(async () => {});
      const keepBtn = () => [...container.querySelectorAll<HTMLButtonElement>(".edit-card button")]
        .find(b => b.textContent?.trim() === "Keep")!;
      await act(async () => keepBtn().click());
      await act(async () => {});
      expect(openRowTitle()).toBe("Flagged zoom B");
      await act(async () => keepBtn().click());
      await act(async () => {});
      expect(container.querySelector(".edit-card")).toBeNull();
      expect(openRowTitle()).toBeUndefined();
      expect(doneToggle().getAttribute("aria-expanded")).toBe("false");
      expect(doneBody().hidden).toBe(true);

      // Undo Keep on the last flagged edit (⌘Z reopens it), then Revise it: card closes and Done still stays folded.
      await pressKey("z", { metaKey: true });
      await act(async () => {});
      await act(async () => {});
      expect(openRowTitle()).toBe("Flagged zoom B");

      await act(async () => { useUiStore.getState().setAgentDraft("Zoom a little less"); });
      await act(async () => {});
      const send = container.querySelector<HTMLButtonElement>(".composer-send")!;
      expect(send.disabled).toBe(false);
      await act(async () => send.click());
      await act(async () => {});
      await act(async () => {});
      expect(createTask).toHaveBeenCalledTimes(1);
      expect(container.querySelector(".edit-card")).toBeNull();
      expect(doneToggle().getAttribute("aria-expanded")).toBe("false");
      expect(doneBody().hidden).toBe(true);
    } finally {
      useHostsStore.setState(prevHosts, true);
    }
  });

  it("keeps card-triggered Add progress in Working with individual controls, handed-off models, and live hover steps", async () => {
    const db = buildDb();
    const project = db.projects.find(p => p.id === PRJ)!;
    const baseApproved = db.changes.find(c => c.state === "approved") ?? db.changes[0]!;
    const brollChange = {
      ...baseApproved, id: "chg_broll_opt2", state: "approved" as const, taskId: "task_broll_opt2", appliedVersion: project.head!,
      appliedReview: undefined, approvedSpots: undefined, cutChoices: undefined, noteIds: [],
      createdAt: "2026-11-30T10:00:00.000Z", description: "Left B-roll ideas on the timeline.", ops: [],
    };
    const rootTask = Task.parse({
      id: "task_broll_opt2", projectId: PRJ, kind: "edit", agent: "claude", model: "opus", instruction: "/b-roll", state: "done",
      createdBy: { type: "human", name: "Editor" }, changeIds: [brollChange.id],
      summary: "I left three B-roll ideas on the timeline for review.",
      createdAt: "2026-11-30T10:00:00.000Z", startedAt: "2026-11-30T10:00:01.000Z", finishedAt: "2026-11-30T10:01:00.000Z",
    });
    const threadId = buildThreads({ changes: [brollChange], tasks: [rootTask], notes: [] })[0]!.id;
    const add0 = Task.parse({
      id: "task_broll_add_0", projectId: PRJ, kind: "edit", agent: "claude", model: "opus", state: "running",
      instruction: "Make or find what this to-do says to add.", createdBy: { type: "human", name: "Editor" }, changeIds: [],
      context: { threadId, changeId: brollChange.id, editIndex: 0, message: ADD_MESSAGE },
      createdAt: "2026-11-30T10:02:00.000Z", startedAt: "2026-11-30T10:02:01.000Z",
    });
    const add1 = Task.parse({
      id: "task_broll_add_1", projectId: PRJ, kind: "edit", agent: "claude", model: "opus", state: "running",
      instruction: "Make or find what this to-do says to add.", createdBy: { type: "human", name: "Editor" }, changeIds: [],
      context: { threadId, changeId: brollChange.id, editIndex: 1, message: ADD_MESSAGE },
      createdAt: "2026-11-30T10:02:02.000Z", startedAt: "2026-11-30T10:02:03.000Z",
    });
    const add2 = Task.parse({
      id: "task_broll_add_2", projectId: PRJ, kind: "edit", agent: "claude", model: "opus", state: "queued",
      instruction: "Make or find what this to-do says to add.", createdBy: { type: "human", name: "Editor" }, changeIds: [],
      context: { threadId, changeId: brollChange.id, editIndex: 2, message: ADD_MESSAGE },
      createdAt: "2026-11-30T10:02:04.000Z",
    });
    const handOff = Task.parse({
      id: "task_broll_handoff_1", projectId: PRJ, kind: "hand_off", agent: "claude", model: "opus", state: "running",
      instruction: "Build motion graphic", createdBy: { type: "agent", id: "claude", name: "Claude Code", model: "opus" }, changeIds: [],
      context: { checksTaskId: add1.id, handOff: { typeId: "motion-graphics", name: "Motion graphics", brief: "Build motion graphic" } },
      createdAt: "2026-11-30T10:02:05.000Z", startedAt: "2026-11-30T10:02:06.000Z",
    });
    const cancelTask = vi.fn().mockResolvedValue(undefined);
    let data: ProjectData = {
      id: PRJ, project, timeline: db.timelines[project.head!]!, media: project.media,
      changes: [brollChange], notes: [], renders: db.renders,
      tasks: [rootTask, add0, add1, add2],
      handOffs: [handOff],
      taskEvents: {
        [add0.id]: [{ id: "ev_add0", taskId: add0.id, at: "2026-11-30T10:02:05.000Z", type: "tool", text: "change_list" }],
        [add1.id]: [{ id: "ev_add1", taskId: add1.id, at: "2026-11-30T10:02:06.000Z", type: "log", data: { kind: "editor_progress" }, text: "Handed motion graphics to Claude Opus 5.5." }],
      },
      versions: db.versions[PRJ]!,
      fullRenderKeys: { context: fullRenderContext(project), preview: db.renders.find(r => r.kind === "full")!.key, delivery: "current-delivery" },
    };
    const prevHosts = useHostsStore.getState();
    useUiStore.setState(oldUi, true);
    useHostsStore.setState({ hosts: db.hosts });
    useProjectStore.setState({ current: data, status: "ready", load: vi.fn(), refreshHead: vi.fn(), loadTaskEvents: vi.fn().mockResolvedValue(undefined), cancelTask });
    vi.spyOn(api, "renders").mockResolvedValue({ renders: [] });
    vi.spyOn(api, "preparePlayback").mockResolvedValue(undefined);
    vi.spyOn(api, "cutPlaybackFile").mockRejectedValue(new Error("Still streaming"));
    vi.spyOn(api, "sourceCaches").mockResolvedValue({ caches: [] });
    vi.spyOn(api, "recordEditReview").mockResolvedValue(undefined);
    vi.spyOn(api, "settings").mockResolvedValue({ settings: db.settings, transcriptionAvailable: true });
    vi.spyOn(api, "skills").mockResolvedValue({ skills: [] });
    vi.spyOn(api, "waveform").mockImplementation(async (mediaId, from, to) => ({ mediaId, from, to, peaks: [0.2, 0.8] }));
    vi.spyOn(api, "cutReview").mockResolvedValue({ review: null });
    vi.spyOn(api, "retakes").mockResolvedValue({ groups: [] } as never);
    vi.spyOn(api, "threadEdits").mockImplementation(async (_projectId, id) => ({
      version: project.head!,
      edits: id === threadId ? [
        { changeId: brollChange.id, spot: 0, label: "Online payment checkout", range: { start: 1.2, end: 3.4 }, previous: [], marker: true, check: "Add B-roll" },
        { changeId: brollChange.id, spot: 1, label: "A plain message and its scrambled text", range: { start: 6.8, end: 8.9 }, previous: [], marker: true, check: "Add B-roll" },
        { changeId: brollChange.id, spot: 2, label: "Public key exchange diagram", range: { start: 11.4, end: 13.4 }, previous: [], marker: true, check: "Add B-roll" },
      ] : [],
    }));

    try {
      await act(async () => root.render(<MemoryRouter><SimpleWorkspace /></MemoryRouter>));
      await act(async () => {});

      // Chat stays completely clean: only the /b-roll turn, zero "Add it" bubbles, zero "Adding to do" headers, zero queue pills.
      const chat = container.querySelector<HTMLElement>(".simple-chat")!;
      expect(chat.textContent).toContain("/b-roll");
      expect(chat.textContent).not.toContain(ADD_MESSAGE);
      expect(chat.textContent).not.toContain("Adding to do");
      expect(chat.querySelector(".queue-chat")).toBeNull();
      expect([...chat.querySelectorAll<HTMLElement>("[data-run]")].map(el => el.dataset.run)).toEqual(["task_broll_opt2"]);

      // Working opens with all three rows.
      const workingBody = container.querySelector<HTMLElement>('.review-sec-body[aria-label="Working"]')!;
      expect(workingBody.hidden).toBe(false);
      expect(container.querySelector(".review-rail-foot")?.textContent).not.toContain("Stop all");
      const workingRows = [...workingBody.querySelectorAll<HTMLLIElement>("ol > li")];
      expect(workingRows.map(li => [
        li.dataset.run,
        li.querySelector(".review-poster-time")?.textContent,
        li.querySelector(".simple-pass-words")?.firstChild?.textContent,
        li.querySelector(".review-work-step")?.textContent,
        !!li.querySelector(".review-poster.is-working .review-poster-shimmer"),
        !!li.querySelector(".review-work-elapsed-time")?.textContent,
      ])).toEqual([
        [add0.id, "0:01", "Online payment checkout", "Looking through your edits", true, true],
        [add1.id, "0:06", "A plain message and its scrambled text", "Working on motion graphics", true, true],
        [add2.id, "0:11", "Public key exchange diagram", "Waiting for an agent", false, false],
      ]);

      // Stopping one edit leaves the others alone. Removing a queued one only cancels it if still queued.
      await act(async () => workingRows[0]!.querySelector<HTMLButtonElement>(".simple-stop")!.click());
      await act(async () => workingRows[2]!.querySelector<HTMLButtonElement>(".simple-stop")!.click());
      expect(cancelTask.mock.calls).toEqual([[add0.id, false], [add2.id, true]]);

      // Manually collapsing Working stays collapsed and is respected until Working clears.
      const workingToggle = [...container.querySelectorAll<HTMLButtonElement>(".review-rail-foot .review-sec")]
        .find(b => b.textContent?.startsWith("Working"))!;
      await act(async () => workingToggle.click());
      expect(workingBody.hidden).toBe(true);

      // Once finished with an applied edit, Add it never pops back into chat.
      const addedChange = { ...brollChange, id: "chg_broll_added", taskId: add0.id, threadId, createdAt: "2026-11-30T10:03:00.000Z" };
      data = {
        ...data,
        changes: [...data.changes, addedChange],
        tasks: [rootTask, Task.parse({ ...add0, state: "done", changeIds: [addedChange.id], finishedAt: "2026-11-30T10:03:00.000Z" }), add1, add2],
      };
      await act(async () => { useProjectStore.setState({ current: data }); });
      await act(async () => {});
      expect(chat.textContent).not.toContain(ADD_MESSAGE);
      expect(workingBody.hidden).toBe(true);
    } finally {
      useHostsStore.setState(prevHosts, true);
    }
  });

  it.each([false, true])("shows an inline jump pill on finished chat replies, jumps/unfolds on click, spotlights and cycles multi-edit replies, and skips question-only replies (shared thread: %s)", async sharedThread => {
    const db = buildDb();
    const project = db.projects.find(p => p.id === PRJ)!;
    const baseTimeline = structuredClone(db.timelines[project.head!]!);
    const leadClip = baseTimeline.tracks[0]!.clips[0]!;
    if (leadClip.kind === "media") leadClip.sourceOut = leadClip.sourceIn + 300;
    const baseApproved = db.changes.find(c => c.state === "approved") ?? db.changes[0]!;

    const singleChange = {
      ...baseApproved,
      id: "chg_single_pill",
      state: "approved" as const,
      taskId: "task_single_pill",
      threadId: "thr_single_pill",
      appliedVersion: project.head!,
      appliedReview: undefined,
      approvedSpots: undefined,
      cutChoices: undefined,
      noteIds: [],
      createdAt: "2026-12-01T10:00:00.000Z",
      description: "Moved the Kotlin sponsor lead-in to 3:23.",
    };
    const multiChange = {
      ...baseApproved,
      id: "chg_multi_pill",
      state: "approved" as const,
      taskId: "task_multi_pill",
      threadId: "thr_multi_pill",
      appliedVersion: project.head!,
      appliedReview: undefined,
      approvedSpots: undefined,
      cutChoices: undefined,
      noteIds: [],
      createdAt: "2026-12-01T10:02:00.000Z",
      description: "Swapped the Argonne and NREL shots.",
    };
    const singleTask = Task.parse({
      id: "task_single_pill", projectId: PRJ, kind: "edit", agent: "claude",
      instruction: "Move the integration segue into the first 40% of the video",
      state: "done", createdBy: { type: "human", name: "Editor" },
      context: { threadId: "thr_single_pill" },
      changeIds: [singleChange.id],
      summary: "Moved the Kotlin sponsor lead-in right after the Riemann beat.",
      createdAt: "2026-12-01T10:00:00.000Z", finishedAt: "2026-12-01T10:00:10.000Z",
    });
    const multiTask = Task.parse({
      id: "task_multi_pill", projectId: PRJ, kind: "edit", agent: "claude",
      instruction: "Swap the Argonne and NREL shots",
      state: "done", createdBy: { type: "human", name: "Editor" },
      context: { threadId: "thr_multi_pill" },
      changeIds: [multiChange.id],
      summary: "Swapped the two lab B-roll shots so each matches the spoken line.",
      createdAt: "2026-12-01T10:02:00.000Z", finishedAt: "2026-12-01T10:02:12.000Z",
    });
    const qaTask = Task.parse({
      id: "task_qa_pill", projectId: PRJ, kind: "edit", agent: "claude",
      instruction: "Is this copyright free video?",
      state: "done", createdBy: { type: "human", name: "Editor" },
      context: { threadId: "thr_qa_pill" },
      changeIds: [],
      summary: "Yes, it is public domain NASA footage.",
      createdAt: "2026-12-01T10:04:00.000Z", finishedAt: "2026-12-01T10:04:05.000Z",
    });
    if (sharedThread) {
      multiChange.threadId = singleChange.threadId;
      multiTask.context.threadId = singleChange.threadId;
    }
    const changes = [singleChange, multiChange];
    const tasks = [singleTask, multiTask, qaTask];
    const data: ProjectData = {
      id: PRJ,
      project,
      timeline: baseTimeline,
      media: project.media,
      changes,
      notes: [],
      renders: db.renders,
      tasks,
      taskEvents: {},
      versions: db.versions[PRJ]!,
      fullRenderKeys: { context: fullRenderContext(project), preview: db.renders.find(r => r.kind === "full")!.key, delivery: "current-delivery" },
    };
    useUiStore.setState(oldUi, true);
    useProjectStore.setState({ current: data, status: "ready", load: vi.fn(), refreshHead: vi.fn(), loadTaskEvents: vi.fn().mockResolvedValue(undefined) });
    vi.spyOn(api, "renders").mockResolvedValue({ renders: [] });
    vi.spyOn(api, "preparePlayback").mockResolvedValue(undefined);
    vi.spyOn(api, "cutPlaybackFile").mockRejectedValue(new Error("Still streaming"));
    vi.spyOn(api, "sourceCaches").mockResolvedValue({ caches: [] });
    vi.spyOn(api, "recordEditReview").mockResolvedValue(undefined);
    vi.spyOn(api, "settings").mockResolvedValue({ settings: db.settings, transcriptionAvailable: true });
    vi.spyOn(api, "skills").mockResolvedValue({ skills: [] });
    vi.spyOn(api, "waveform").mockImplementation(async (mediaId, from, to) => ({ mediaId, from, to, peaks: [0.2, 0.8] }));
    vi.spyOn(api, "cutReview").mockResolvedValue({ review: null });
    vi.spyOn(api, "retakes").mockResolvedValue({ groups: [] } as never);
    vi.spyOn(api, "threadEdits").mockImplementation(async (_projectId, id) => ({
      version: project.head!,
      edits: [...(id === singleChange.threadId ? [
        { changeId: singleChange.id, spot: 0, label: "Move Kotlin sponsor segue to 3:23", range: { start: 203, end: 226 }, kind: "insert" as const, previous: [], check: "Check the segue." },
      ] : []), ...(id === multiChange.threadId ? [
        { changeId: multiChange.id, spot: 0, label: "Argonne lab shot", range: { start: 60, end: 68 }, kind: "broll" as const, previous: [], check: "Check shot 1." },
        { changeId: multiChange.id, spot: 1, label: "NREL lab shot", range: { start: 120, end: 128 }, kind: "broll" as const, previous: [], check: "Check shot 2." },
      ] : [])],
    }));

    await act(async () => root.render(<MemoryRouter><SimpleWorkspace /></MemoryRouter>));
    await act(async () => {});

    const turnOf = (tid: string) => container.querySelector<HTMLElement>(`.simple-turn[data-thread="${tid}"]`)!;
    const singlePill = turnOf("thr_single_pill").querySelector<HTMLButtonElement>(".reply-jump-pill")!;
    const multiPill = [...turnOf(multiChange.threadId).querySelectorAll<HTMLButtonElement>(".reply-jump-pill")].find(pill => pill.textContent === "2 edits")!;
    expect(singlePill?.textContent).toBe("3:23");
    expect(multiPill?.textContent).toBe("2 edits");
    expect(singlePill.parentElement?.classList.contains("said-trail")).toBe(true);
    expect(multiPill.parentElement?.classList.contains("said-trail")).toBe(true);
    // No duplicate standalone "See edit" button when the inline jump pill is shown.
    expect([...turnOf("thr_single_pill").querySelectorAll("button")].some(b => b.textContent?.trim() === "See edit")).toBe(false);
    // Question-only reply has no jump pill.
    expect(turnOf("thr_qa_pill").querySelector(".reply-jump-pill")).toBeNull();

    // Clicking the 1-edit pill opens that edit and leaves rows un-dimmed.
    const reviewList = container.querySelector<HTMLElement>('.review-rail-list[aria-label="Needs review"]')!;
    await act(async () => singlePill.click());
    await act(async () => {});
    expect(singlePill.classList.contains("is-active")).toBe(true);
    expect(container.querySelector(".edit-card")?.textContent).toContain("Move Kotlin sponsor segue to 3:23");
    expect(reviewList.querySelectorAll("li[data-spotlight]")).toHaveLength(0);

    // Clicking the multi-edit pill opens the first edit of that reply, spotlights both its rows, and dims the unrelated row.
    await act(async () => multiPill.click());
    await act(async () => {});
    expect(multiPill.classList.contains("is-active")).toBe(true);
    expect(singlePill.classList.contains("is-active")).toBe(false);
    expect(container.querySelector(".edit-card")?.textContent).toContain("Argonne lab shot");
    const spotlightState = () => [...reviewList.querySelectorAll<HTMLLIElement>("ol > li")]
      .map(li => [li.querySelector(".simple-pass-words")?.firstChild?.textContent, li.dataset.spotlight, li.querySelector("button")?.classList.contains("is-on")]);
    expect(spotlightState()).toEqual([
      ["Argonne lab shot", "match", true],
      ["NREL lab shot", "match", false],
      ["Move Kotlin sponsor segue to 3:23", "dim", false],
    ]);

    // Clicking the multi-edit pill again cycles to the second edit of that reply while keeping the spotlight.
    await act(async () => multiPill.click());
    await act(async () => {});
    expect(container.querySelector(".edit-card")?.textContent).toContain("NREL lab shot");
    expect(spotlightState()).toEqual([
      ["Argonne lab shot", "match", false],
      ["NREL lab shot", "match", true],
      ["Move Kotlin sponsor segue to 3:23", "dim", false],
    ]);

    // Pressing Esc closes the card and clears the spotlight.
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    });
    await act(async () => {});
    expect(container.querySelector(".edit-card")).toBeNull();
    expect(reviewList.querySelectorAll("li[data-spotlight]")).toHaveLength(0);
    expect(multiPill.classList.contains("is-active")).toBe(false);

    // A finished edit still opens and replays from chat, but only the Done heading reveals its row.
    await act(async () => singlePill.click());
    const keep = [...container.querySelectorAll<HTMLButtonElement>(".edit-card button")]
      .find(b => b.textContent?.trim() === "Keep")!;
    const done = [...container.querySelectorAll<HTMLButtonElement>(".review-sec")]
      .find(b => b.textContent?.startsWith("Done"))!;
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      await act(async () => keep.click());
      await act(async () => { vi.advanceTimersByTime(LINGER_MS + LINGER_FADE_MS); });
      expect(done.textContent).toBe("Done1");
      expect(done.getAttribute("aria-expanded")).toBe("false");
      await act(async () => singlePill.click());
      expect(container.querySelector(".edit-card")?.textContent).toContain("Move Kotlin sponsor segue to 3:23");
      expect(done.getAttribute("aria-expanded")).toBe("false");
      await act(async () => done.click());
      expect(done.getAttribute("aria-expanded")).toBe("true");
      await act(async () => done.click());
      await act(async () => singlePill.click());
      expect(done.getAttribute("aria-expanded")).toBe("false");
    } finally {
      vi.useRealTimers();
    }
  });

  it("ends the reply to a render request with Open Export, which opens Export instead of rendering from the chat", async () => {
    const db = buildDb();
    const project = db.projects.find(p => p.id === PRJ)!;
    const renderTask = Task.parse({
      id: "task_render", projectId: PRJ, kind: "edit", agent: "claude", instruction: "render",
      state: "done", createdBy: { type: "human", name: "Editor" }, context: { threadId: "thr_render" }, changeIds: [],
      summary: "Press Open Export to render the video and save it where you choose.",
      createdAt: "2026-12-01T10:00:00.000Z", finishedAt: "2026-12-01T10:00:08.000Z",
    });
    const data: ProjectData = {
      id: PRJ, project, timeline: structuredClone(db.timelines[project.head!]!), media: project.media, changes: [], notes: [],
      renders: db.renders, tasks: [renderTask],
      taskEvents: { task_render: [{ id: "ev_offer", taskId: "task_render", at: "2026-12-01T10:00:05.000Z", type: "log",
        text: "Export renders the video and saves it where you choose.", data: { kind: "editor_progress", offer: "export" } }] },
      versions: db.versions[PRJ]!,
      fullRenderKeys: { context: fullRenderContext(project), preview: db.renders.find(r => r.kind === "full")!.key, delivery: "current-delivery" },
    };
    useUiStore.setState(oldUi, true);
    useProjectStore.setState({ current: data, status: "ready", load: vi.fn(), refreshHead: vi.fn(), loadTaskEvents: vi.fn().mockResolvedValue(undefined) });
    vi.spyOn(api, "renders").mockResolvedValue({ renders: [] });
    vi.spyOn(api, "preparePlayback").mockResolvedValue(undefined);
    vi.spyOn(api, "cutPlaybackFile").mockRejectedValue(new Error("Still streaming"));
    vi.spyOn(api, "sourceCaches").mockResolvedValue({ caches: [] });
    vi.spyOn(api, "settings").mockResolvedValue({ settings: db.settings, transcriptionAvailable: true });
    vi.spyOn(api, "skills").mockResolvedValue({ skills: [] });
    vi.spyOn(api, "waveform").mockImplementation(async (mediaId, from, to) => ({ mediaId, from, to, peaks: [0.2, 0.8] }));
    vi.spyOn(api, "cutReview").mockResolvedValue({ review: null });
    vi.spyOn(api, "retakes").mockResolvedValue({ groups: [] } as never);
    vi.spyOn(api, "threadEdits").mockResolvedValue({ version: project.head!, edits: [] });

    await act(async () => root.render(<MemoryRouter><SimpleWorkspace /></MemoryRouter>));
    await act(async () => {});

    const turn = container.querySelector<HTMLElement>('.simple-turn[data-thread="thr_render"]')!;
    // Scarlet's pointer is the button, not a second message saying the same.
    expect(turn.textContent).not.toContain("Export renders the video and saves it where you choose.");
    const pills = turn.querySelectorAll<HTMLButtonElement>(".reply-export-pill");
    expect(pills).toHaveLength(1);
    expect(pills[0]!.textContent).toBe("Open Export");
    expect(pills[0]!.parentElement?.classList.contains("said-trail")).toBe(true);
    expect(document.querySelector("dialog[open]")).toBeNull();
    await act(async () => pills[0]!.click());
    await act(async () => {});
    expect(document.querySelector("dialog[open] .export-tabs")).not.toBeNull();
    expect(document.querySelector("dialog[open] #export-start")).toBeNull();
  });

  it("shows the requested range on Open Export and pre-fills Export's Custom range when clicked", async () => {
    const db = buildDb();
    const project = db.projects.find(p => p.id === PRJ)!;
    const rangeTask = Task.parse({
      id: "task_render_range", projectId: PRJ, kind: "edit", agent: "claude", instruction: "4.473 to 10.25 to mp4",
      state: "done", createdBy: { type: "human", name: "Editor" }, context: { threadId: "thr_render_range" }, changeIds: [],
      summary: "Press Open Export to save 0:04–0:10 where you choose.",
      createdAt: "2026-12-01T10:00:00.000Z", finishedAt: "2026-12-01T10:00:08.000Z",
    });
    const data: ProjectData = {
      id: PRJ, project, timeline: structuredClone(db.timelines[project.head!]!), media: project.media, changes: [], notes: [],
      renders: db.renders, tasks: [rangeTask],
      taskEvents: { task_render_range: [{ id: "ev_offer_range", taskId: "task_render_range", at: "2026-12-01T10:00:05.000Z", type: "log",
        text: "Export renders the video and saves it where you choose.",
        data: { kind: "editor_progress", offer: "export", range: { start: 4.473, end: 10.25 } } }] },
      versions: db.versions[PRJ]!,
      fullRenderKeys: { context: fullRenderContext(project), preview: db.renders.find(r => r.kind === "full")!.key, delivery: "current-delivery" },
    };
    useProjectStore.setState({ current: data, status: "ready" });
    vi.spyOn(api, "cutPlaybackFile").mockRejectedValue(new Error("Still streaming"));
    vi.spyOn(api, "sourceCaches").mockResolvedValue({ caches: [] });
    vi.spyOn(api, "settings").mockResolvedValue({ settings: db.settings, transcriptionAvailable: true });
    vi.spyOn(api, "skills").mockResolvedValue({ skills: [] });
    vi.spyOn(api, "waveform").mockImplementation(async (mediaId, from, to) => ({ mediaId, from, to, peaks: [0.2, 0.8] }));
    vi.spyOn(api, "cutReview").mockResolvedValue({ review: null });
    vi.spyOn(api, "retakes").mockResolvedValue({ groups: [] } as never);
    vi.spyOn(api, "threadEdits").mockResolvedValue({ version: project.head!, edits: [] });

    await act(async () => root.render(<MemoryRouter><SimpleWorkspace /></MemoryRouter>));
    await act(async () => {});

    const turn = container.querySelector<HTMLElement>('.simple-turn[data-thread="thr_render_range"]')!;
    const pill = turn.querySelector<HTMLButtonElement>(".reply-export-pill")!;
    expect(pill.textContent).toBe("Open Export · 0:04–0:10");
    await act(async () => pill.click());
    await act(async () => {});
    expect(document.querySelector<HTMLInputElement>("dialog[open] #export-start")?.value).toBe("0:04.473");
    expect(document.querySelector<HTMLInputElement>("dialog[open] #export-end")?.value).toBe("0:10.250");

    // Closing Export clears the range so reopening from the ⋯ menu returns to Whole video.
    const cancel = [...document.querySelectorAll<HTMLButtonElement>("dialog[open] button")].find(b => b.textContent === "Cancel")!;
    await act(async () => cancel.click());
    await act(async () => {});
    expect(document.querySelector("dialog[open]")).toBeNull();
  });

  it("closes the old open edit, keeps the submitted range highlighted on the timeline and in Working, and leaves the composer clean when submitting a new highlighted spot edit", async () => {
    const db = buildDb();
    const project = db.projects.find(p => p.id === PRJ)!;
    const change = db.changes.find(c => c.id === "chg_approved_2") ?? db.changes[0]!;
    const ownerThreadId = buildThreads({ changes: db.changes, tasks: db.tasks, notes: db.notes })
      .find(t => t.changes.some(c => c.id === change.id))!.id;
    const runningGraphics = Task.parse({
      id: "task_graphics_running",
      projectId: PRJ,
      kind: "edit",
      agent: "claude",
      model: "opus",
      instruction: "Simplify all graphics waiting for review",
      state: "running",
      createdBy: { type: "human", name: "Editor" },
      changeIds: [],
      context: { branch: "main" },
      createdAt: "2026-12-01T10:00:00.000Z",
      startedAt: "2026-12-01T10:00:01.000Z",
    });
    const createdSpotTask = Task.parse({
      id: "task_spot_cut_1",
      projectId: PRJ,
      kind: "note",
      agent: "claude",
      model: "opus",
      instruction: "0:07 – 0:09 cut this",
      state: "running",
      createdBy: { type: "human", name: "Editor" },
      changeIds: [],
      context: { branch: "main", time: 7, end: 9, version: project.head! },
      createdAt: "2026-12-01T10:01:00.000Z",
      startedAt: "2026-12-01T10:01:00.100Z",
    });
    let data: ProjectData = {
      id: PRJ,
      project,
      timeline: db.timelines[project.head!]!,
      media: project.media,
      changes: db.changes,
      notes: db.notes,
      renders: db.renders,
      tasks: [...db.tasks.filter(t => t.state !== "waiting_for_user" && t.state !== "running" && t.state !== "queued"), runningGraphics],
      taskEvents: db.taskEvents,
      versions: db.versions[PRJ]!,
      fullRenderKeys: { context: fullRenderContext(project), preview: db.renders.find(r => r.kind === "full")!.key, delivery: "current-delivery" },
    };
    const prevHosts = useHostsStore.getState();
    const createNote = vi.fn(async () => {
      data = { ...data, tasks: [...data.tasks, createdSpotTask] };
      useProjectStore.setState({ current: data });
      return { note: { id: "note_spot_1", projectId: PRJ, version: project.head!, time: 7, end: 9, clipIds: [], text: "0:07 – 0:09 cut this", author: { type: "human" as const, name: "Editor" }, state: "in_progress" as const, createdAt: "2026-12-01T10:01:00.000Z", updatedAt: "2026-12-01T10:01:00.000Z" }, task: createdSpotTask };
    });
    useUiStore.setState(oldUi, true);
    useHostsStore.setState({ hosts: db.hosts });
    useProjectStore.setState({
      current: data,
      status: "ready",
      load: vi.fn(),
      refreshHead: vi.fn(),
      loadTaskEvents: vi.fn().mockResolvedValue(undefined),
      createNote: createNote as never,
    });
    vi.spyOn(api, "renders").mockResolvedValue({ renders: [] });
    vi.spyOn(api, "preparePlayback").mockResolvedValue(undefined);
    vi.spyOn(api, "cutPlaybackFile").mockRejectedValue(new Error("Still streaming"));
    vi.spyOn(api, "sourceCaches").mockResolvedValue({ caches: [] });
    vi.spyOn(api, "recordEditReview").mockResolvedValue(undefined);
    vi.spyOn(api, "settings").mockResolvedValue({ settings: db.settings, transcriptionAvailable: true });
    vi.spyOn(api, "skills").mockResolvedValue({ skills: [] });
    vi.spyOn(api, "waveform").mockImplementation(async (mediaId, from, to) => ({ mediaId, from, to, peaks: [0.2, 0.8] }));
    vi.spyOn(api, "cutReview").mockResolvedValue({ review: null });
    vi.spyOn(api, "retakes").mockResolvedValue({ groups: [] } as never);
    vi.spyOn(api, "threadEdits").mockImplementation(async (_projectId, threadId) => ({
      version: project.head!,
      edits: threadId === ownerThreadId ? [
        { changeId: change.id, spot: 0, label: "Animated P = NP graphic", range: { start: 11, end: 15 }, previous: [], check: "Check the graphic." },
      ] : [],
    }));

    try {
      await act(async () => root.render(<MemoryRouter><SimpleWorkspace /></MemoryRouter>));
      await act(async () => {});

      // Open the existing edit so its card and title appear.
      const graphicRow = [...container.querySelectorAll<HTMLButtonElement>(".review-rail-list button.simple-edit")]
        .find(b => b.textContent?.includes("Animated P = NP graphic"))!;
      expect(graphicRow).toBeTruthy();
      await act(async () => graphicRow.click());
      await act(async () => {});
      expect(container.querySelector(".edit-card")).not.toBeNull();
      expect(container.querySelector(".composer-aim-words")?.textContent).toBe("Animated P = NP graphic");

      // Detach from revising the old edit, mark a new timeline range (0:07 – 0:09), and submit "0:07 – 0:09 cut this".
      const clearAim = container.querySelector<HTMLButtonElement>(".composer-aim-clear")!;
      expect(clearAim).not.toBeNull();
      await act(async () => clearAim.click());
      await act(async () => {
        useUiStore.getState().setAgentContext({ version: project.head!, time: 7, end: 9, clipIds: [], markedRange: { start: 7, end: 9 } });
        useUiStore.getState().setAgentDraft("0:07 – 0:09 cut this");
      });
      await act(async () => {});
      const sendBtn = container.querySelector<HTMLButtonElement>(".composer-send")!;
      expect(sendBtn.disabled).toBe(false);
      await act(async () => sendBtn.click());
      await act(async () => {});

      expect(createNote).toHaveBeenCalledTimes(1);
      // Old edit card is closed and the composer does NOT snap back to Revising the old edit.
      expect(container.querySelector(".edit-card")).toBeNull();
      expect(container.querySelector(".composer-aim")).toBeNull();

      // Working opens in the Edits column with the submitted spot row highlighted and running.
      const workingBody = container.querySelector<HTMLElement>('.review-sec-body[aria-label="Working"]')!;
      expect(workingBody.hidden).toBe(false);
      const spotBtn = [...workingBody.querySelectorAll<HTMLButtonElement>("button.simple-edit")]
        .find(b => b.textContent?.includes("Cut this"))!;
      expect(spotBtn).toBeTruthy();
      expect(spotBtn.getAttribute("aria-current")).toBe("true");
      expect(spotBtn.classList.contains("is-on")).toBe(true);
      expect(spotBtn.textContent).toContain("0:07");
      expect(spotBtn.querySelector(".review-work-step")?.textContent).toBe("Working on your edit");

      // The submitted 0:07–0:09 range stays highlighted on the timeline.
      const band = container.querySelector<HTMLElement>(".simple-timeline-band.is-kept.is-proposed");
      expect(band).not.toBeNull();
      expect(band?.textContent).toContain("Working");

      // Esc clears the submitted highlight cleanly.
      await act(async () => {
        window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      });
      await act(async () => {});
      expect(spotBtn.classList.contains("is-on")).toBe(false);
      expect(container.querySelector(".simple-timeline-band")).toBeNull();

      // Another edit removes the first two seconds while the request waits. Its row and seek follow the same footage.
      const revised = { ...applyOps(data.timeline!, [{ op: "rippleDelete", start: 0, end: 2 }]), version: "v_shorter" };
      data = { ...data, project: { ...data.project, head: revised.version }, timeline: revised };
      await act(async () => { useProjectStore.setState({ current: data }); });
      expect(spotBtn.textContent).toContain("0:05");

      // Clicking the Working row re-highlights it; completing the task removes the pending row cleanly.
      await act(async () => spotBtn.click());
      await act(async () => {});
      expect(spotBtn.classList.contains("is-on")).toBe(true);
      expect(usePlayerStore.getState().time).toBeCloseTo(5);
      expect(container.querySelector(".simple-timeline-band.is-kept.is-proposed")).not.toBeNull();

      data = {
        ...data,
        tasks: data.tasks.map(t => t.id === createdSpotTask.id ? Task.parse({ ...t, state: "done", finishedAt: "2026-12-01T10:01:20.000Z" }) : t),
      };
      await act(async () => { useProjectStore.setState({ current: data }); });
      await act(async () => {});
      // Only the request about the whole video is left there.
      expect([...workingBody.querySelectorAll("button.simple-edit")].map(b => b.querySelector(".review-poster-time")?.textContent ?? null)).toEqual([null]);
      expect(container.querySelector(".simple-timeline-band")).toBeNull();
    } finally {
      useHostsStore.setState(prevHosts, true);
    }
  });

  it("says what a queued request starts after and why, in the chat and in Working, instead of a bare Up next", async () => {
    // 2026-12-03: a fix at 3:04 read "Up next" in the chat and in Working beside two running edits, with nothing saying why.
    const db = buildDb();
    const project = db.projects.find(p => p.id === PRJ)!;
    const human = { type: "human" as const, name: "Editor" };
    const base = { projectId: PRJ, agent: "claude" as const, model: "opus", createdBy: human, changeIds: [] };
    const wipes = Task.parse({ ...base, id: "task_wipes", kind: "edit", instruction: "Remove the wipe transitions everywhere but sponsor returns",
      state: "running", context: { branch: "main", version: project.head! }, createdAt: "2026-12-01T10:00:00.000Z", startedAt: "2026-12-01T10:00:01.000Z" });
    const highlight = Task.parse({ ...base, id: "task_highlight", kind: "note", instruction: "0:07 highlight the words",
      state: "running", context: { branch: "main", time: 7, version: project.head! }, createdAt: "2026-12-01T10:01:00.000Z", startedAt: "2026-12-01T10:01:01.000Z" });
    const near = Task.parse({ ...base, id: "task_near", kind: "note", instruction: "0:09 make that bigger",
      state: "queued", context: { branch: "main", time: 9, version: project.head! }, createdAt: "2026-12-01T10:02:00.000Z" });
    const captions = Task.parse({ ...base, id: "task_captions", kind: "edit", instruction: "Add captions",
      state: "queued", context: { branch: "main", version: project.head! }, createdAt: "2026-12-01T10:03:00.000Z" });
    const typo = Task.parse({ ...base, id: "task_typo", kind: "note", instruction: "0:17 the graphic says parallel computering",
      state: "queued", context: { branch: "main", time: 17, version: project.head! }, createdAt: new Date().toISOString() });
    const data: ProjectData = {
      id: PRJ, project, timeline: db.timelines[project.head!]!, media: project.media, changes: db.changes, notes: db.notes, renders: db.renders,
      tasks: [...db.tasks.filter(t => t.state !== "waiting_for_user" && t.state !== "running" && t.state !== "queued"), wipes, highlight, near, captions, typo],
      taskEvents: db.taskEvents, versions: db.versions[PRJ]!,
      fullRenderKeys: { context: fullRenderContext(project), preview: db.renders.find(r => r.kind === "full")!.key, delivery: "current-delivery" },
    };
    const prevHosts = useHostsStore.getState();
    useUiStore.setState(oldUi, true);
    useHostsStore.setState({ hosts: db.hosts });
    useProjectStore.setState({ current: data, status: "ready", load: vi.fn(), refreshHead: vi.fn(), loadTaskEvents: vi.fn().mockResolvedValue(undefined) });
    vi.spyOn(api, "renders").mockResolvedValue({ renders: [] });
    vi.spyOn(api, "preparePlayback").mockResolvedValue(undefined);
    vi.spyOn(api, "cutPlaybackFile").mockRejectedValue(new Error("Still streaming"));
    vi.spyOn(api, "sourceCaches").mockResolvedValue({ caches: [] });
    vi.spyOn(api, "settings").mockResolvedValue({ settings: db.settings, transcriptionAvailable: true });
    vi.spyOn(api, "skills").mockResolvedValue({ skills: [] });
    vi.spyOn(api, "waveform").mockImplementation(async (mediaId, from, to) => ({ mediaId, from, to, peaks: [0.2, 0.8] }));
    vi.spyOn(api, "cutReview").mockResolvedValue({ review: null });
    vi.spyOn(api, "retakes").mockResolvedValue({ groups: [] } as never);
    vi.spyOn(api, "threadEdits").mockResolvedValue({ version: project.head!, edits: [] });
    try {
      await act(async () => root.render(<MemoryRouter><SimpleWorkspace /></MemoryRouter>));
      await act(async () => {});
      // In Working, a row names what it starts after, and its tip says why.
      const workingToggle = [...container.querySelectorAll<HTMLButtonElement>(".review-rail-foot .review-sec")]
        .find(b => b.textContent?.startsWith("Working"))!;
      if (workingToggle.getAttribute("aria-expanded") !== "true") await act(async () => workingToggle.click());
      const rows = [...container.querySelectorAll<HTMLLIElement>('.review-sec-body[aria-label="Working"] ol > li')];
      const word = (text: string) => rows.find(li => li.textContent?.includes(text))?.querySelector(".review-work-step")?.textContent;
      expect(word("Make that bigger")).toBe("After 0:07");
      expect(word("Add captions")).toBe("Queued");
      expect(word("The graphic says")).toBe("Starting…");

      // Opening a queued request's conversation shows its bubble with the same start-after label and tooltip.
      const openQueued = async (text: string) => {
        const li = rows.find(item => item.textContent?.includes(text))!;
        const trigger = li.querySelector<HTMLButtonElement>(".edit-conversation button") ?? li.querySelector<HTMLButtonElement>("button.simple-edit")!;
        await act(async () => trigger.click());
        const row = container.querySelector<HTMLElement>("#conversation-panel .queue-chat .queue-row")!;
        const info = [row.querySelector(".queue-next")?.textContent, row.querySelector(".queue-next")?.getAttribute("title")];
        await act(async () => container.querySelector<HTMLButtonElement>("#conversation-panel .conversation-back")!.click());
        return info;
      };
      expect(await openQueued("Make that bigger")).toEqual(["After 0:07", "Starts after 0:07, which is working close by"]);
      expect(await openQueued("Add captions")).toEqual(["After the current edit", "Starts after “Remove the wipe transitions…”, which is working on the whole video"]);
      expect(await openQueued("The graphic says")).toEqual(["Starting…", null]);
    } finally {
      useHostsStore.setState(prevHosts, true);
    }
  });

  it("says a request behind Scarlet's question waits for the editor's answer, never that Scarlet is working on it", async () => {
    // A request about the whole video asked the editor something, and two more waited behind it. The next one's bubble
    // said "Answer Scarlet first", but its row in Working said "After …", and the one after it "After the current edit",
    // both on hover "which is working on the whole video".
    const db = buildDb();
    const project = db.projects.find(p => p.id === PRJ)!;
    const human = { type: "human" as const, name: "Editor" };
    const base = { projectId: PRJ, agent: "claude" as const, model: "opus", createdBy: human, changeIds: [] };
    const asking = Task.parse({ ...base, id: "task_asks", kind: "edit", instruction: "Fix the music everywhere", state: "waiting_for_user",
      question: "Keep the upbeat bed or the calm one?", questionChoices: ["Upbeat", "Calm"],
      context: { branch: "main", version: project.head! }, createdAt: "2026-12-01T10:00:00.000Z", startedAt: "2026-12-01T10:00:01.000Z" });
    const next = Task.parse({ ...base, id: "task_next", kind: "edit", instruction: "Add captions",
      state: "queued", context: { branch: "main", version: project.head! }, createdAt: "2026-12-01T10:01:00.000Z" });
    const last = Task.parse({ ...base, id: "task_last", kind: "edit", instruction: "Brighten the whole video",
      state: "queued", context: { branch: "main", version: project.head! }, createdAt: "2026-12-01T10:02:00.000Z" });
    const data: ProjectData = {
      id: PRJ, project, timeline: db.timelines[project.head!]!, media: project.media, changes: db.changes, notes: db.notes, renders: db.renders,
      tasks: [...db.tasks.filter(t => t.state === "done"), asking, next, last], taskEvents: db.taskEvents, versions: db.versions[PRJ]!,
      fullRenderKeys: { context: fullRenderContext(project), preview: db.renders.find(r => r.kind === "full")!.key, delivery: "current-delivery" },
    };
    const prevHosts = useHostsStore.getState();
    useUiStore.setState(oldUi, true);
    useHostsStore.setState({ hosts: db.hosts });
    useProjectStore.setState({ current: data, status: "ready", load: vi.fn(), refreshHead: vi.fn(), loadTaskEvents: vi.fn().mockResolvedValue(undefined) });
    vi.spyOn(api, "renders").mockResolvedValue({ renders: [] });
    vi.spyOn(api, "preparePlayback").mockResolvedValue(undefined);
    vi.spyOn(api, "cutPlaybackFile").mockRejectedValue(new Error("Still streaming"));
    vi.spyOn(api, "sourceCaches").mockResolvedValue({ caches: [] });
    vi.spyOn(api, "settings").mockResolvedValue({ settings: db.settings, transcriptionAvailable: true });
    vi.spyOn(api, "skills").mockResolvedValue({ skills: [] });
    vi.spyOn(api, "waveform").mockImplementation(async (mediaId, from, to) => ({ mediaId, from, to, peaks: [0.2, 0.8] }));
    vi.spyOn(api, "cutReview").mockResolvedValue({ review: null });
    vi.spyOn(api, "retakes").mockResolvedValue({ groups: [] } as never);
    vi.spyOn(api, "threadEdits").mockResolvedValue({ version: project.head!, edits: [] });
    try {
      await act(async () => root.render(<MemoryRouter><SimpleWorkspace /></MemoryRouter>));
      await act(async () => {});
      // In Working, the next one says it waits for the answer, and nothing says Scarlet is working on either.
      const workingToggle = [...container.querySelectorAll<HTMLButtonElement>(".review-rail-foot .review-sec")]
        .find(b => b.textContent?.startsWith("Working"))!;
      if (workingToggle.getAttribute("aria-expanded") !== "true") await act(async () => workingToggle.click());
      const rows = [...container.querySelectorAll<HTMLLIElement>('.review-sec-body[aria-label="Working"] ol > li')];
      const row = (text: string) => rows.find(li => li.textContent?.includes(text));
      expect(row("Add captions")?.querySelector(".review-work-step")?.textContent).toBe("Answer Scarlet first");
      expect(row("Brighten the whole video")?.querySelector(".review-work-step")?.textContent).toBe("Queued");
      expect(rows.map(li => li.textContent ?? "").join("|")).not.toContain("which is working");

      const openQueued = async (text: string) => {
        await act(async () => row(text)!.querySelector<HTMLButtonElement>("button.simple-edit")!.click());
        const q = container.querySelector<HTMLElement>("#conversation-panel .queue-chat .queue-row")!;
        const info = [q.querySelector(".queue-next")?.textContent, q.querySelector(".queue-next")?.getAttribute("title"), container.querySelector("#conversation-panel .queue-chat")?.innerHTML ?? ""];
        await act(async () => container.querySelector<HTMLButtonElement>("#conversation-panel .conversation-back")!.click());
        return info;
      };
      const [capLabel, capTitle, capHtml] = await openQueued("Add captions");
      expect([capLabel, capTitle]).toEqual(["Answer Scarlet first", "Answer Scarlet’s question"]);
      expect(capHtml).not.toContain("which is working");
      const [brightLabel, brightTitle, brightHtml] = await openQueued("Brighten the whole video");
      expect([brightLabel, brightTitle]).toEqual(["Answer Scarlet first", "Answer Scarlet’s question"]);
      expect(brightHtml).not.toContain("which is working");
    } finally {
      useHostsStore.setState(prevHosts, true);
    }
  });

  it("leaves an open edit card in view on unscoped submit, releases a hidden Done revision when seeking away, and stays put when rejecting a staged cut", async () => {
    const db = buildDb();
    const project = db.projects.find(p => p.id === PRJ)!;
    const change = db.changes.find(c => c.id === "chg_approved_2") ?? db.changes[0]!;
    const ownerThreadId = buildThreads({ changes: db.changes, tasks: db.tasks, notes: db.notes })
      .find(t => t.changes.some(c => c.id === change.id))!.id;
    const createdWholeTask = Task.parse({
      id: "task_whole_captions",
      projectId: PRJ,
      kind: "edit",
      agent: "claude",
      model: "opus",
      instruction: "Make captions slightly smaller everywhere",
      state: "running",
      createdBy: { type: "human", name: "Editor" },
      changeIds: [],
      context: { branch: "main", version: project.head! },
      createdAt: "2026-12-01T10:02:00.000Z",
      startedAt: "2026-12-01T10:02:00.100Z",
    });
    const passChange = {
      ...change,
      id: "chg_staged_pass",
      state: "ready" as const,
      intent: "suggestion" as const,
      taskId: "task_staged_pass",
      threadId: "task_staged_pass",
      fromVersion: project.head!,
      toVersion: "ver_pass_after",
      appliedVersion: undefined,
      cutChoices: undefined,
      cutAssessments: [
        { index: 0, verdict: "ask" as const, start: 2, end: 4, summary: "First cut", reason: "False start", askOrder: 1 },
        { index: 1, verdict: "ask" as const, start: 8, end: 10, summary: "Second cut", reason: "Repeated line", askOrder: 2 },
      ],
      cutReasons: [
        { start: 2, end: 4, reason: "False start" },
        { start: 8, end: 10, reason: "Repeated line" },
      ],
    };
    const passTask = Task.parse({
      id: "task_staged_pass",
      projectId: PRJ,
      kind: "edit",
      agent: "claude",
      instruction: "Find retakes",
      state: "done",
      createdBy: { type: "human", name: "Editor" },
      changeIds: [passChange.id],
      context: { branch: "main" },
      createdAt: "2026-12-01T09:50:00.000Z",
      finishedAt: "2026-12-01T09:51:00.000Z",
    });
    let data: ProjectData = {
      id: PRJ,
      project,
      timeline: db.timelines[project.head!]!,
      media: project.media,
      changes: [...db.changes, passChange],
      notes: db.notes,
      renders: db.renders,
      tasks: [...db.tasks.filter(t => t.state !== "waiting_for_user" && t.state !== "running" && t.state !== "queued"), passTask],
      taskEvents: db.taskEvents,
      versions: db.versions[PRJ]!,
      fullRenderKeys: { context: fullRenderContext(project), preview: db.renders.find(r => r.kind === "full")!.key, delivery: "current-delivery" },
    };
    const prevHosts = useHostsStore.getState();
    const createTask = vi.fn(async () => {
      data = { ...data, tasks: [...data.tasks, createdWholeTask] };
      useProjectStore.setState({ current: data });
      return createdWholeTask;
    });
    const saveChoices = vi.spyOn(api, "saveCutChoices").mockResolvedValue({ change: passChange } as never);
    useUiStore.setState(oldUi, true);
    useHostsStore.setState({ hosts: db.hosts });
    useProjectStore.setState({
      current: data,
      status: "ready",
      load: vi.fn(),
      refreshHead: vi.fn(),
      loadTaskEvents: vi.fn().mockResolvedValue(undefined),
      createTask: createTask as never,
    });
    vi.spyOn(api, "renders").mockResolvedValue({ renders: [] });
    vi.spyOn(api, "preparePlayback").mockResolvedValue(undefined);
    vi.spyOn(api, "cutPlaybackFile").mockRejectedValue(new Error("Still streaming"));
    vi.spyOn(api, "sourceCaches").mockResolvedValue({ caches: [] });
    vi.spyOn(api, "recordEditReview").mockResolvedValue(undefined);
    vi.spyOn(api, "settings").mockResolvedValue({ settings: db.settings, transcriptionAvailable: true });
    vi.spyOn(api, "skills").mockResolvedValue({ skills: [] });
    vi.spyOn(api, "waveform").mockImplementation(async (mediaId, from, to) => ({ mediaId, from, to, peaks: [0.2, 0.8] }));
    vi.spyOn(api, "cutReview").mockResolvedValue({
      review: {
        original: db.timelines[project.head!]!,
        proposed: { ...structuredClone(db.timelines[project.head!]!), version: "ver_pass_after" },
        cuts: [{ removed: { start: 2, end: 4 } }, { removed: { start: 8, end: 10 } }],
      } as never,
    });
    vi.spyOn(api, "retakes").mockResolvedValue({ groups: [] } as never);
    vi.spyOn(api, "threadEdits").mockImplementation(async (_projectId, threadId) => ({
      version: project.head!,
      edits: threadId === ownerThreadId ? [
        { changeId: change.id, spot: 0, label: "Animated graphic", range: { start: 11, end: 14 }, previous: [], check: "Check graphic." },
      ] : [],
    }));

    try {
      await act(async () => root.render(<MemoryRouter><SimpleWorkspace /></MemoryRouter>));
      await act(async () => {});

      // 1. Open an edit, dismiss Revising, and submit an unscoped message -> card stays open (it could be a question) while composer clears.
      const graphicRow = [...container.querySelectorAll<HTMLButtonElement>(".review-rail-list button.simple-edit")]
        .find(b => b.textContent?.includes("Animated graphic"))!;
      await act(async () => graphicRow.click());
      await act(async () => {});
      expect(container.querySelector(".edit-card")).not.toBeNull();
      await act(async () => container.querySelector<HTMLButtonElement>(".composer-aim-clear")!.click());
      await act(async () => { useUiStore.getState().setAgentDraft("Make captions slightly smaller everywhere"); });
      await act(async () => {});
      await act(async () => container.querySelector<HTMLButtonElement>(".composer-send")!.click());
      await act(async () => {});
      expect(createTask).toHaveBeenCalledTimes(1);
      expect(container.querySelector(".edit-card")).not.toBeNull();
      expect(container.querySelector(".composer-aim")).toBeNull();

      // 2. Rejecting a staged dialogue cut closes the card instead of jumping to the second cut.
      const firstCall = [...container.querySelectorAll<HTMLButtonElement>(".review-rail-list button.simple-edit")]
        .find(b => b.textContent?.includes("First cut"))!;
      expect(firstCall).toBeTruthy();
      await act(async () => firstCall.click());
      await act(async () => {});
      expect(container.querySelector(".edit-card")?.textContent).toContain("False start");
      const rejectCall = [...container.querySelectorAll<HTMLButtonElement>(".edit-card button")]
        .find(b => /Reject/i.test(b.textContent || ""))!;
      expect(rejectCall).toBeTruthy();
      await act(async () => rejectCall.click());
      await act(async () => {});
      expect(saveChoices).toHaveBeenCalledTimes(1);
      expect(container.querySelector(".edit-card")).toBeNull();

      // 3. A hidden revision from Done releases when the editor explicitly seeks away (>5 s outside its range).
      vi.useFakeTimers();
      try {
        const { keepEdits } = await import("../../lib/keptEdits");
        keepEdits(PRJ, ownerThreadId, [{ changeId: change.id, spot: 0 }], project.head!);
        await act(async () => { vi.advanceTimersByTime(LINGER_MS + LINGER_FADE_MS); });
        await act(async () => {});
        const revRunning = Task.parse({
          id: "task_done_rev_running",
          projectId: PRJ,
          kind: "edit",
          agent: "claude",
          instruction: "Make it brighter",
          state: "running",
          createdBy: { type: "human", name: "Editor" },
          changeIds: [],
          context: { changeId: change.id, editIndex: 0, threadId: ownerThreadId, message: "Make it brighter" },
          createdAt: "2026-12-01T10:03:00.000Z",
          startedAt: "2026-12-01T10:03:00.100Z",
        });
        data = { ...data, tasks: [...data.tasks, revRunning] };
        await act(async () => { useProjectStore.setState({ current: data }); });
        await act(async () => { vi.advanceTimersByTime(LINGER_MS + LINGER_FADE_MS); });
        await act(async () => {});
        const workingToggle = [...container.querySelectorAll<HTMLButtonElement>(".review-rail-foot .review-sec")]
          .find(b => b.textContent?.startsWith("Working"))!;
        if (workingToggle.getAttribute("aria-expanded") !== "true") await act(async () => workingToggle.click());
        const workingGraphic = [...container.querySelectorAll<HTMLButtonElement>('.review-sec-body[aria-label="Working"] button.simple-edit')]
          .find(b => b.textContent?.includes("Animated graphic"))!;
        expect(workingGraphic).toBeTruthy();
        await act(async () => workingGraphic.click());
        await act(async () => {});
        expect(workingGraphic.getAttribute("aria-current")).toBe("true");
        // Seeking far away from 11–14 s (e.g. to 1 s) drops the hidden selection so v2 won't hijack playback later.
        await act(async () => { usePlayerStore.setState(s => ({ time: 1, seeks: s.seeks + 1 })); });
        await act(async () => {});
        expect(workingGraphic.getAttribute("aria-current")).toBeNull();
      } finally {
        vi.useRealTimers();
      }
    } finally {
      useHostsStore.setState(prevHosts, true);
    }
  });

  it("lets the editor click a question's section or subject to highlight and play it on the timeline without losing the question", async () => {
    const db = buildDb();
    const project = db.projects.find(p => p.id === PRJ)!;
    const baseTimeline = db.timelines[project.head!]!;
    const media = project.media[0]!;
    const longTimeline = {
      ...baseTimeline,
      tracks: [{ ...makeTrack("video", "Main", "v1"), clips: [makeMediaClip(media.id, 0, 300, 0, { id: "clip_long" })] }],
    };
    const editChange = {
      ...db.changes[0]!,
      id: "chg_q_edit",
      state: "approved" as const,
      fromVersion: project.head!,
      toVersion: project.head!,
      description: "Cut 14-second silence",
      createdAt: "2026-12-01T10:00:00.000Z",
    };
    const editThreadTask = Task.parse({
      id: "thr_q_edit",
      projectId: PRJ,
      kind: "edit",
      agent: "claude",
      instruction: "Clean up the silence",
      state: "done",
      summary: "Cut the 14-second silence.",
      createdBy: { type: "human", name: "Editor" },
      changeIds: [editChange.id],
      createdAt: "2026-12-01T10:00:00.000Z",
    });
    // Question 1: about the edit at 1:53, with a marked range and an inline range 2:35–2:36 in prose.
    const ask1 = Task.parse({
      id: "tsk_q_1",
      projectId: PRJ,
      kind: "edit",
      agent: "claude",
      instruction: "Cut this glitch",
      state: "waiting_for_user",
      question: "At 2:35–2:36 you’re mid-sentence, or check 1:10–1:15. What would you like cut here?",
      questionChoices: ["Cut the phrase", "Tighten the pause before it (2:33–2:34)", "Leave it as is"],
      createdBy: { type: "human", name: "Editor" },
      changeIds: [],
      context: {
        threadId: editThreadTask.id,
        changeId: editChange.id,
        editIndex: 0,
        markedRange: { start: 155.4, end: 155.5, version: project.head! },
      },
      createdAt: "2026-12-01T10:02:00.000Z",
      startedAt: "2026-12-01T10:02:01.000Z",
    });
    // Question 2: a separate waiting question with no timestamps in prose, only a markedRange.
    const ask2 = Task.parse({
      id: "tsk_q_2",
      projectId: PRJ,
      kind: "edit",
      agent: "claude",
      instruction: "Trim this spot",
      state: "waiting_for_user",
      question: "Should I leave a beat before the next line?",
      questionChoices: ["Leave a beat", "Cut tight"],
      createdBy: { type: "human", name: "Editor" },
      changeIds: [],
      context: {
        markedRange: { start: 40, end: 46, version: project.head! },
      },
      createdAt: "2026-12-01T10:03:00.000Z",
      startedAt: "2026-12-01T10:03:01.000Z",
    });
    const data: ProjectData = {
      id: PRJ,
      project,
      timeline: longTimeline,
      media: project.media,
      changes: [editChange],
      notes: [],
      renders: db.renders,
      tasks: [editThreadTask, ask1, ask2],
      taskEvents: {},
      versions: db.versions[PRJ]!,
      fullRenderKeys: { context: fullRenderContext(project), preview: db.renders.find(r => r.kind === "full")!.key, delivery: "current-delivery" },
    };
    const previewSpy = vi.spyOn(player, "previewRange").mockImplementation(() => () => {});
    const pauseSpy = vi.spyOn(player, "pause");
    useUiStore.setState(oldUi, true);
    useProjectStore.setState({ current: data, status: "ready", load: vi.fn(), refreshHead: vi.fn(), loadTaskEvents: vi.fn().mockResolvedValue(undefined) });
    vi.spyOn(api, "renders").mockResolvedValue({ renders: [] });
    vi.spyOn(api, "preparePlayback").mockResolvedValue(undefined);
    vi.spyOn(api, "cutPlaybackFile").mockRejectedValue(new Error("Still streaming"));
    vi.spyOn(api, "sourceCaches").mockResolvedValue({ caches: [] });
    vi.spyOn(api, "recordEditReview").mockResolvedValue(undefined);
    vi.spyOn(api, "settings").mockResolvedValue({ settings: db.settings, transcriptionAvailable: true });
    vi.spyOn(api, "skills").mockResolvedValue({ skills: [] });
    vi.spyOn(api, "waveform").mockImplementation(async (mediaId, from, to) => ({ mediaId, from, to, peaks: [0.2, 0.8] }));
    vi.spyOn(api, "cutReview").mockResolvedValue({ review: null });
    vi.spyOn(api, "retakes").mockResolvedValue({ groups: [] } as never);
    vi.spyOn(api, "threadEdits").mockImplementation(async (_projectId, id) => ({
      version: project.head!,
      edits: id === editThreadTask.id ? [
        { changeId: editChange.id, spot: 0, label: "Cut 14-second silence", range: { start: 113, end: 127 }, kind: "insert", previous: [] },
      ] : [],
    }));

    await act(async () => root.render(<MemoryRouter><SimpleWorkspace /></MemoryRouter>));
    await act(async () => {});

    // Question 1 shows clickable header subject ("1:53 Cut 14-second silence") and two inline jump pills ("2:35–2:36", "1:10–1:15").
    const subjectBtn = () => container.querySelector<HTMLButtonElement>("button.composer-ask-subject.is-link");
    const jumps = () => [...container.querySelectorAll<HTMLButtonElement>(".composer-ask-text .composer-ask-jump")];
    expect(subjectBtn()?.textContent).toContain("1:53");
    expect(subjectBtn()?.textContent).toContain("Cut 14-second silence");
    expect(jumps().map(b => b.textContent)).toEqual(["2:35–2:36", "1:10–1:15"]);
    expect(container.querySelector(".composer-ask-count")?.textContent).toContain("1 of 2");

    // Clicking "2:35–2:36" highlights an amber dashed Question band on the timeline and plays that passage with lead-in/tail.
    await act(async () => jumps()[0]!.click());
    await act(async () => {});
    const band = () => container.querySelector<HTMLElement>(".simple-timeline-band");
    expect(band()?.classList.contains("is-check")).toBe(true);
    expect(band()?.classList.contains("is-proposed")).toBe(true);
    expect(band()?.textContent).toBe("Question");
    expect(jumps()[0]!.classList.contains("is-active")).toBe(true);
    expect(jumps()[1]!.classList.contains("is-active")).toBe(false);
    expect(previewSpy).toHaveBeenLastCalledWith({ start: 153, end: 159 }, expect.any(Number), undefined, false);
    // Question card stays open on Question 1.
    expect(container.querySelector(".composer-ask-text")?.textContent).toBe(ask1.question);

    // Clicking the second inline range ("1:10–1:15") switches the timeline band and active pill cleanly.
    await act(async () => jumps()[1]!.click());
    await act(async () => {});
    expect(jumps()[0]!.classList.contains("is-active")).toBe(false);
    expect(jumps()[1]!.classList.contains("is-active")).toBe(true);
    expect(previewSpy).toHaveBeenLastCalledWith({ start: 68, end: 78 }, expect.any(Number), undefined, false);

    // Clicking the header subject ("1:53 Cut 14-second silence") opens that edit on the timeline while keeping Question 1 open.
    await act(async () => subjectBtn()!.click());
    await act(async () => {});
    expect(subjectBtn()?.classList.contains("is-active")).toBe(true);
    expect(jumps()[1]!.classList.contains("is-active")).toBe(false);
    expect(container.querySelector(".composer-ask-text")?.textContent).toBe(ask1.question);
    expect(previewSpy).toHaveBeenLastCalledWith({ start: 111, end: 130 }, expect.any(Number), undefined, false);

    // Clicking "2:35–2:36" again from the open subject edit leaves the edit and returns to the Question band cleanly.
    await act(async () => jumps()[0]!.click());
    await act(async () => {});
    expect(band()?.textContent).toBe("Question");
    expect(jumps()[0]!.classList.contains("is-active")).toBe(true);
    expect(subjectBtn()?.classList.contains("is-active")).toBe(false);

    // Pressing Esc clears the Question band, pauses playback, and keeps the question card open.
    pauseSpy.mockClear();
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    });
    await act(async () => {});
    expect(band()).toBeNull();
    expect(pauseSpy).toHaveBeenCalled();
    expect(container.querySelector(".composer-ask-text")?.textContent).toBe(ask1.question);

    // Now test Question 2 (no inline timestamps in prose, only markedRange 0:40–0:46): a trailing jump pill appears and works.
    await act(async () => {
      useProjectStore.setState(s => ({
        current: s.current ? { ...s.current, tasks: [editThreadTask, { ...ask1, state: "done", question: null }, ask2] } : null,
      }));
    });
    await act(async () => {});
    expect(container.querySelector(".composer-ask-text")?.textContent).toContain("Should I leave a beat before the next line?");
    const trail = container.querySelector<HTMLButtonElement>(".composer-ask-text .composer-ask-jump.is-trail")!;
    expect(trail?.textContent).toBe("0:40–0:46");
    await act(async () => trail.click());
    await act(async () => {});
    expect(band()?.classList.contains("is-check")).toBe(true);
    expect(band()?.textContent).toBe("Question");
    expect(trail.classList.contains("is-active")).toBe(true);
    expect(previewSpy).toHaveBeenLastCalledWith({ start: 38, end: 49 }, expect.any(Number), undefined, false);
  });

  it("removes the focus outline on conversation rows with Esc and lets Space play whenever landing on the main screen", async () => {
    const { data } = setupReview();
    const first = Task.parse({
      id: "matt_head", projectId: PRJ, kind: "edit", agent: "claude",
      instruction: "/matt-talking-head", createdBy: { type: "human", name: "Editor" }, state: "done",
      summary: "Finished the pass.", createdAt: "2026-11-24T10:00:00.000Z", finishedAt: "2026-11-24T10:01:00.000Z",
    });
    useProjectStore.setState({ current: { ...data, tasks: [first], changes: [], notes: [] } });
    const toggle = vi.spyOn(player, "toggle").mockImplementation(() => {});
    const stopRing = startFocusRing();
    try {
      await act(async () => root.render(<MemoryRouter><SimpleWorkspace /></MemoryRouter>));
      const pressOnActive = async (key: string) => {
        const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true });
        await act(async () => { (document.activeElement ?? document.body).dispatchEvent(event); });
        return event;
      };

      // Landing on the main screen: Space plays right away.
      expect((await pressOnActive(" ")).defaultPrevented).toBe(true);
      expect(toggle).toHaveBeenCalledTimes(1);

      // Open the conversation, then leave with Esc (with keyboard mode active so the row wears the focus ring).
      const row = container.querySelector<HTMLButtonElement>(".review-rail-list .conversation-row")!;
      await act(async () => { row.click(); });
      const panel = container.querySelector<HTMLElement>("#conversation-panel")!;
      expect(panel.hidden).toBe(false);
      await act(async () => { document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", bubbles: true })); });
      await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })); });
      expect(panel.hidden).toBe(true);
      expect(document.activeElement).toBe(row);
      expect(row.dataset.quietFocus).toBeUndefined();

      // Space plays immediately on the main screen without reopening the conversation.
      expect((await pressOnActive(" ")).defaultPrevented).toBe(true);
      expect(toggle).toHaveBeenCalledTimes(2);
      expect(panel.hidden).toBe(true);

      // Esc removes the focus outline from the conversation row.
      expect((await pressOnActive("Escape")).defaultPrevented).toBe(true);
      expect(document.activeElement).not.toBe(row);

      // Leave the conversation with the mouse: row gets quiet focus, Space plays and keeps the ring off.
      await act(async () => {
        row.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
        row.click();
      });
      expect(panel.hidden).toBe(false);
      const back = panel.querySelector<HTMLButtonElement>(".conversation-back")!;
      await act(async () => {
        back.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
        back.click();
      });
      expect(panel.hidden).toBe(true);
      expect(document.activeElement).toBe(row);
      expect(row.dataset.quietFocus).toBe("");
      expect((await pressOnActive(" ")).defaultPrevented).toBe(true);
      await new Promise(resolve => setTimeout(resolve, 10));
      expect(toggle).toHaveBeenCalledTimes(3);
      expect(row.dataset.quietFocus).toBe("");

      // Closing the More menu with Esc lands back on the main screen: Space plays instead of reopening the menu.
      const more = container.querySelector<HTMLButtonElement>('[aria-label="More"]')!;
      await act(async () => { more.click(); });
      expect(container.querySelector('[role="menu"]')).toBeTruthy();
      await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })); });
      expect(container.querySelector('[role="menu"]')).toBeNull();
      expect(document.activeElement).toBe(more);
      expect((await pressOnActive(" ")).defaultPrevented).toBe(true);
      expect(toggle).toHaveBeenCalledTimes(4);
      expect(container.querySelector('[role="menu"]')).toBeNull();
    } finally {
      stopRing();
    }
  });

  it("uses the composited frame for edit rows and keeps the reply target text-only", async () => {
    // Inspect the selected frame URLs before conversion into per-reader blob URLs.
    vi.spyOn(previews, "useCutFrame").mockImplementation(src => src);
    const { data } = setupReview();
    const change = data.changes.find(c => c.id === "chg_approved_2")!;
    const overlayAsset = { ...data.media[0]!, id: "med_overlay_gfx", kind: "image" as const, name: "nsa-advisory.png", hasAlpha: true, hasAudio: false };
    const baseVideo = data.timeline!.tracks[0]!;
    const graphicTrack = { ...makeTrack("video", "Graphics"), clips: [makeMediaClip(overlayAsset.id, 0, 8, 0)] };
    const timeline = { ...data.timeline!, tracks: [baseVideo, graphicTrack] };
    const duration = timelineDuration(timeline);
    const media = [...data.media, overlayAsset];
    const project = { ...data.project, media };
    const edits = [
      { changeId: change.id, spot: 0, label: "NSA advisory", range: { start: 0, end: 8 }, previous: [] },
      { changeId: change.id, spot: 1, label: "Outro trim", range: { start: duration, end: duration }, previous: [] },
    ];
    vi.mocked(api.threadEdits).mockImplementation(async (_project, id) => ({
      version: timeline.version, edits: id === change.id ? edits : [],
    }));
    useProjectStore.setState({ current: { ...data, project, media, timeline, changes: [change], tasks: [], notes: [] } });
    await act(async () => root.render(<MemoryRouter><SimpleWorkspace /></MemoryRouter>));
    await act(async () => container.querySelector<HTMLButtonElement>(".review-rail-foot > .review-sec:last-of-type")!.click());
    const doneImgs = [...container.querySelectorAll<HTMLImageElement>('.review-sec-body[aria-label="Done"] .review-poster img')];
    expect(doneImgs).toHaveLength(2);
    const { width, height, fps } = project.settings;
    const expectedPath = `/projects/${encodeURIComponent(project.id)}/versions/${encodeURIComponent(timeline.version)}/frame`;
    const firstUrl = new URL(doneImgs[0]!.getAttribute("src")!, window.location.href);
    expect(firstUrl.pathname).toContain(expectedPath);
    expect(firstUrl.pathname).not.toContain(`/media/${overlayAsset.id}/frame`);
    expect(firstUrl.searchParams.get("frame")).toBe("0");
    expect(firstUrl.searchParams.get("format")).toBe(`${width}x${height}@${fps}`);
    expect(firstUrl.searchParams.get("priority")).toBe("timeline");
    // End-of-video edit clamps to the last valid frame.
    const lastUrl = new URL(doneImgs[1]!.getAttribute("src")!, window.location.href);
    expect(lastUrl.pathname).toContain(expectedPath);
    expect(lastUrl.searchParams.get("frame")).toBe(String(Math.floor((duration - 1 / fps) * fps + 1e-7)));
    expect(lastUrl.searchParams.get("priority")).toBe("timeline");
    await act(async () => { doneImgs.forEach(img => img.dispatchEvent(new Event("load"))); });
    // The reply target names the same edit without loading or repeating its thumbnail.
    await act(async () => container.querySelector<HTMLButtonElement>('.review-sec-body[aria-label="Done"] button.simple-edit')!.click());
    const target = container.querySelector(".composer-aim-rowcopy")!;
    expect(target.textContent).toContain("NSA advisory");
    expect(target.querySelector(".review-poster")).toBeNull();
  });

  it("shows one Needs review row and one Revising chip when a second request flags an edit that is already waiting for review, and keeps both together", async () => {
    const { data } = setupReview();
    const baseTask = data.tasks.find(t => t.state === "done")!;
    const baseChange = data.changes.find(c => c.id === "chg_approved_2")!;
    const flagAt = "2026-12-08T23:07:57.907Z";
    const flagCheck = "Speaker stays shifted left behind the dark fade and text.";
    const framingTask = {
      ...baseTask,
      id: "tsk_framing",
      instruction: "Move me over beside graphics",
      summary: null,
      reply: undefined,
      createdAt: "2026-12-08T19:30:00.000Z",
      finishedAt: "2026-12-08T23:08:00.000Z",
      context: { branch: "main", threadId: "tsk_framing", message: "Move me over beside graphics" },
      changeIds: [],
    };
    const graphicTask = {
      ...baseTask,
      id: "tsk_graphic",
      instruction: "Replace the article card",
      createdAt: "2026-12-08T20:34:00.000Z",
      finishedAt: "2026-12-08T22:58:00.000Z",
      context: { branch: "main", threadId: "tsk_graphic", message: "Replace the article card" },
      changeIds: ["chg_eng_v1", "chg_eng_v2"],
    };
    const v1Change = {
      ...baseChange,
      id: "chg_eng_v1",
      taskId: graphicTask.id,
      threadId: graphicTask.id,
      description: "Added article card",
      createdAt: "2026-12-08T20:47:00.000Z",
      updatedAt: "2026-12-08T20:47:00.000Z",
      timelineEdits: [{ label: "Show article study", range: { start: 2, end: 8 }, kind: "graphic" as const, check: "Verify study fits." }],
    };
    const v2Change = {
      ...baseChange,
      id: "chg_eng_v2",
      taskId: graphicTask.id,
      threadId: graphicTask.id,
      description: "Replaced article card with graphic of what engineers do now",
      createdAt: "2026-12-08T22:57:00.000Z",
      updatedAt: flagAt,
      timelineEdits: [{
        label: "Show what engineers do now",
        range: { start: 2, end: 8 },
        kind: "graphic" as const,
        reason: "Lists the three things engineers do now instead of writing code.",
        replaces: { changeId: "chg_eng_v1", spot: 0 },
      }],
      flags: [{ spot: 0, check: flagCheck, taskId: framingTask.id, at: flagAt }],
    };
    const keepSpy = vi.spyOn(api, "keepEdits").mockResolvedValue(undefined);
    vi.mocked(api.threadEdits).mockImplementation(async (_project, threadId) => {
      if (threadId === graphicTask.id) {
        return {
          version: data.project.head!,
          edits: [{
            changeId: "chg_eng_v2", spot: 0, label: "Show what engineers do now",
            range: { start: 2, end: 8 }, kind: "graphic",
            reason: "Lists the three things engineers do now instead of writing code.",
            previous: [{ changeId: "chg_eng_v1", spot: 0 }], check: REVISED_CHECK,
          }],
        };
      }
      if (threadId === framingTask.id) {
        return {
          version: data.project.head!,
          edits: [{
            changeId: "chg_eng_v2", spot: 0, label: "Show what engineers do now",
            range: { start: 2, end: 8 }, kind: "graphic",
            reason: "Lists the three things engineers do now instead of writing code.",
            previous: [{ changeId: "chg_eng_v1", spot: 0 }],
            elsewhere: true, check: flagCheck, recheck: flagAt,
          }],
        };
      }
      return { version: data.project.head!, edits: [] };
    });

    useProjectStore.setState({
      current: { ...data, changes: [v1Change, v2Change], tasks: [framingTask, graphicTask], notes: [] },
    });
    await act(async () => root.render(<MemoryRouter><SimpleWorkspace /></MemoryRouter>));
    await act(async () => {});

    // Needs review collapses both threads' copies of chg_eng_v2/0 into one v2 row.
    const needRows = [...container.querySelectorAll<HTMLButtonElement>('.review-rail-list ol[aria-label="Edits that need you"] button.simple-edit')];
    expect(needRows).toHaveLength(1);
    expect(needRows[0]!.textContent).toContain("Show what engineers do now");
    expect(needRows[0]!.textContent).toContain("v2");
    expect(container.querySelector(".simple-header h2.review-sec .review-sec-num")?.textContent).toBe("1");

    // Selecting it renders exactly one Revising chip and shows the substantive flag warning on the card.
    await act(async () => needRows[0]!.click());
    await act(async () => {});
    expect(container.querySelectorAll(".composer-aim-rowcopy")).toHaveLength(1);
    expect(container.querySelector(".edit-card")?.textContent).toContain(flagCheck);

    // Keeping the merged row settles both threads together so Needs review drops to 0.
    const keepBtn = [...container.querySelectorAll<HTMLButtonElement>(".edit-card button")]
      .find(b => b.textContent?.trim() === "Keep")!;
    await act(async () => keepBtn.click());
    await act(async () => {});
    expect(keepSpy.mock.calls.map(call => [call[1].threadId, call[1].edits[0]?.recheck]).sort((a, b) => String(a[0]).localeCompare(String(b[0])))).toEqual([
      [framingTask.id, flagAt],
      [graphicTask.id, undefined],
    ]);
    expect(container.querySelector(".simple-header h2.review-sec .review-sec-num")?.textContent).toBe("0");
  });
});
