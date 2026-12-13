// @vitest-environment happy-dom
import { act, StrictMode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { createMemoryRouter, MemoryRouter, Route, RouterProvider, Routes, useLocation } from "react-router-dom";
import { afterEach, beforeEach, expect, it as vitestIt, vi } from "vitest";
import { partedIt } from "../../../../test/parts";
import { fullRenderContext, REVISED_CHECK, ScarletApiError, Task, threadEditList, type Learning, type Skill, type SourceCacheStatus } from "@scarlet/shared";
import { applyOps, makeMediaClip, makeTimeMap, makeTrack, planCutReview, timelineDuration, timelineFromKeepRanges, type MediaClip, type TimeMap } from "@scarlet/timeline";
import { api } from "../lib/client";
import { desktop } from "../lib/desktop";
import * as updateStatus from "../lib/updateStatus";
import { startAppLog, stopAppLog } from "../lib/appLog";
import { useExports, type ExportJob } from "../lib/exportJobs";
import { keepEdits } from "../lib/keptEdits";
import { useUndoStore } from "../lib/undo";
import { buildDb, buildTranscript, PRJ } from "../lib/mock/fixtures";
import { buildThreads } from "../lib/threads";
import { player } from "../lib/player";
import { captureProjectPlace } from "../lib/updatePlace";
import { useHostsStore } from "../stores/hosts";
import { usePlayerStore } from "../stores/player";
import { draftPartKey } from "../stores/draftParts";
import { usePictureMarksStore, type MarkedFrame } from "../stores/pictureMarks";
import { useShownCutStore } from "../stores/shownCut";
import { useProjectStore, type ProjectData } from "../stores/project";
import { OPEN_SETTINGS_BINDING, resetShortcutsStore, shortKeyLabel, useShortcutsStore } from "../stores/shortcuts";
import { useSkillsStore } from "../stores/skills";
import { draftInserter, useUiStore, type AgentContext } from "../stores/ui";
import { SimpleWorkspace } from "./SimpleWorkspace";
import { cutOnWorkingCut } from "../lib/passCalls";
import { cutAudition } from "../lib/cutAudition";
import { lengthLabel, preciseRange } from "../lib/format";
import * as watch from "./WatchPage";
import { ChatRail } from "../components/shell/ChatRail";
import { ProjectDeskContext } from "../components/shell/ProjectDeskContext";
import { cutSource } from "../components/review/retakeLookup";
import { enqueueImports } from "../components/media/UploadDropzone";

import { selectOption } from "../../test/selectOption";
/** A full run spreads this file's tests over SimpleWorkspace.part*.test.tsx. */
const it = partedIt(vitestIt);

/** The message box has its own tests. Here it records what the workspace hands it, and draws the queue it is given. */
type BoxProps = { onOpenMarked?(frame: MarkedFrame): boolean; onCreated?(task: { id: string }): void; onSent?(): void; tray?: React.ReactNode; targetTag?: string; targetTagNote?: string; targetTime?: number; targetIsPoint?: boolean; onClearTarget?(): void; onRestoreTarget?(): boolean;
  messageClock?: import("../lib/messageTimestamps").MessageClock; chipClock?: { duration: number; seek(time: number): void }; pausedAt?: import("../components/agent/Composer").PausedAt;
  rewording?: { id: string; text: string; onChange(text: string): void; onSave(text: string, skillIds?: string[]): Promise<void>; onCancel(): void }; welcome?: boolean;
  notes?: import("../components/agent/Composer").NotesTarget };
const composer = vi.hoisted(() => ({ props: undefined as BoxProps | undefined }));
vi.mock("../components/agent/Composer", () => ({ Composer: (props: BoxProps) => { composer.props = props; return props.tray ?? null; } }));
vi.mock("../components/agent/AgentChip", async importOriginal => ({
  ...await importOriginal<typeof import("../components/agent/AgentChip")>(),
  useAgentAvailability: () => ({ effective: { agent: "claude", model: "opus" }, none: false, unavailableReason: "" }),
  currentRunChoice: () => ({ agent: "claude", model: "opus" }),
}));

let root: Root;
let container: HTMLDivElement;
let data: ProjectData;
const initialStore = useProjectStore.getState();

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  // Settle timeline zoom transitions at once instead of spinning real-time rAF loops inside act().
  // No test here checks the eased zoom; it lands where it would with motion reduced.
  const matchMedia = window.matchMedia.bind(window);
  vi.spyOn(window, "matchMedia").mockImplementation(query => query === "(prefers-reduced-motion: reduce)"
    ? Object.create(matchMedia(query), { matches: { value: true } }) : matchMedia(query));
  localStorage.clear();
  usePlayerStore.setState({ time: 0, duration: 0, playing: false, rate: 1, speedUpRate: 1.5 });
  // Each test starts with an empty message box, nothing saved for any request and no dialog left open over the keys.
  useUiStore.setState({ agentDraft: "", agentContext: null, savedDrafts: {}, draftOwner: null, speaking: false, exportNotice: null });
  useUiStore.setState({ showReviewBar: useUiStore.getInitialState().showReviewBar });
  useExports.setState({ jobs: {} });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  const db = buildDb();
  vi.spyOn(api, "renders").mockResolvedValue({ renders: [] });
  vi.spyOn(api, "preparePlayback").mockResolvedValue(undefined);
  // Exercises projects that stream while their short standalone file is unavailable.
  vi.spyOn(api, "cutPlaybackFile").mockRejectedValue(new Error("Still streaming"));
  vi.spyOn(api, "sourceCaches").mockResolvedValue({ caches: [] });
  vi.spyOn(api, "recordEditReview").mockResolvedValue(undefined);
  vi.spyOn(api, "settings").mockResolvedValue({ settings: db.settings, transcriptionAvailable: true });
  // The workspace reads the skill library as it opens. A test that needs a skill puts it in the store or answers the read.
  vi.spyOn(api, "skills").mockResolvedValue({ skills: [] });
  vi.spyOn(api, "waveform").mockImplementation(async (mediaId, from, to) => ({ mediaId, from, to, peaks: [0.2, 0.8] }));
  vi.spyOn(api, "cutReview").mockResolvedValue({ review: null });
  vi.spyOn(api, "retakes").mockResolvedValue({ groups: [] } as never);
  // Without the engine's list a thread shows its saved edits. Tests that need the working cut's list mock it.
  vi.spyOn(api, "threadEdits").mockRejectedValue(new Error("No engine in this test"));
  const project = db.projects.find(p => p.id === PRJ)!;
  data = {
    id: PRJ, project, timeline: db.timelines[project.head!]!,
    media: project.media, changes: db.changes, notes: db.notes, renders: db.renders,
    tasks: db.tasks, taskEvents: db.taskEvents, versions: db.versions[PRJ]!,
    fullRenderKeys: { context: fullRenderContext(project), preview: db.renders.find(r => r.kind === "full")!.key, delivery: "current-delivery" },
  };
  useProjectStore.setState({ current: data, status: "ready", load: vi.fn(), refreshHead: vi.fn(), loadTaskEvents: vi.fn().mockResolvedValue(undefined),
    // No engine here puts a rejected edit back itself, so the × asks Scarlet. Tests of the engine's own put-back answer it.
    rejectEdits: vi.fn().mockRejectedValue(new ScarletApiError(409, "needs_scarlet", "This edit can’t be put back as it was.")) });
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  useProjectStore.setState(initialStore, true);
  useUndoStore.setState({ steps: [], undoing: undefined, error: undefined, notice: undefined });
  for (const job of Object.values(useExports.getState().jobs)) if (job && "cancel" in job) job.cancel();
  useExports.setState({ jobs: {} });
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const click = (element: Element) => act(async () => (element as HTMLElement).click());
/** The column of edits, and the rows of one of its parts. */
const NO_REQUEST = ':not([data-log-label="Working edit"])';
const editsColumn = () => container.querySelector<HTMLElement>("#simple-review-rail")!;
type ColumnPart = "Needs review" | "Working" | "Done";
const columnRows = (part: ColumnPart) =>
  [...editsColumn()?.querySelector(`[role="group"][aria-label="${part}"]`)?.querySelectorAll<HTMLButtonElement>(":scope > .simple-pass-list:not(.is-moment) > li > button.simple-edit") ?? []];
/** A row's words in the column (just the title text node, excluding the time/status subline). */
const columnWords = (row: Element) => {
  const el = row.querySelector(".simple-pass-words");
  if (!el) return undefined;
  const text = [...el.childNodes].filter(n => n.nodeType === Node.TEXT_NODE).map(n => n.textContent).join("");
  return text || el.textContent || undefined;
};
const rowTime = (row: Element | undefined) => row?.querySelector(".review-poster-time, .simple-pass-time, .edit-row-time")?.textContent;
const rowDetail = (row: Element | undefined) => {
  const work = row?.querySelector(".review-work-step")?.textContent;
  if (work) return work;
  const meta = row?.querySelector(".review-poster-meta")?.textContent;
  if (meta) {
    const idx = meta.indexOf(" · ");
    return idx >= 0 ? meta.slice(idx + 3) : undefined;
  }
  return row?.querySelector(".simple-pass-value, .simple-pass-check")?.textContent ?? undefined;
};
/** Every edit's row in the column, top to bottom. */
// The sample's own running request has a row in Working too, which is no edit.
const editRows = () => [...editsColumn()?.querySelectorAll<HTMLButtonElement>(`.simple-pass-list:not(.is-moment) > li > button.simple-edit${NO_REQUEST}`) ?? []];
/** The edit's row with these words in it. */
const rowNamed = (text: string) => editRows().find(r => r.textContent?.includes(text))!;
/** How many edits ask for the editor, as the column's heading says it (excluding conversation rows). */
const waitingCount = () => {
  const total = Number(container.querySelector(".simple-header h2.review-sec .review-sec-num")?.textContent ?? 0);
  const convs = editsColumn().querySelectorAll(".review-rail-list .conversation-row").length;
  const n = Math.max(0, total - convs);
  return n > 0 ? `${n} ${n === 1 ? "needs" : "need"} you` : null;
};
/** The part of the column a test is looking at. Needs review is always open; the others unfold. */
let part: ColumnPart = "Needs review";
const showPart = async (next: ColumnPart) => {
  part = next;
  const toggle = [...editsColumn().querySelectorAll<HTMLButtonElement>(".review-sec")].find(b => b.querySelector("span")?.textContent?.startsWith(next));
  if (toggle?.getAttribute("aria-expanded") === "false") await click(toggle);
};
/** Opens a queued or working request's conversation panel from Working (so QueueInChat is mounted inside it). */
const openConversationFor = async (text: string) => {
  await showPart("Working");
  const btn = [...editsColumn().querySelectorAll<HTMLButtonElement>('[role="group"][aria-label="Working"] :is(button.simple-edit, button.conversation-row)')]
    .find(b => b.textContent?.includes(text))!;
  const chatBtn = btn.closest("li")?.querySelector<HTMLButtonElement>(".edit-conversation button");
  await click(chatBtn ?? btn);
  await act(async () => {});
};
/** The rows of the part a test is looking at. */
const partRows = () => columnRows(part);
/** Opens the first edit that waits, unless one is open already; with none waiting, the first done one. */
const openWaiting = async () => {
  part = "Needs review";
  // A row just decided stays for its moment, no longer amber.
  const waits = columnRows("Needs review").filter(row => amber(row));
  if (waits.some(row => row.getAttribute("aria-current"))) return;
  const next = waits.find(row => !row.disabled);
  if (next) return click(next);
  await showPart("Done");
  await click(columnRows("Done")[0]!);
};
/** Whether a row is ticked/marked as decided, kept or done. */
const ticked = (row: Element | undefined) => !!row?.querySelector(".simple-pass-tick, .review-poster-kept")
  || !!row?.classList.contains("is-decided")
  || !!row?.querySelector(".review-poster-meta")?.textContent?.includes("Kept");
/** Whether a row's time is amber, asking for a look. */
const amber = (row: Element | undefined) => !!row?.querySelector(".review-poster-time.is-need, .edit-row-time.is-need, .simple-pass-time.is-need");
const showFolded = () => act(async () => root.render(<MemoryRouter><SimpleWorkspace /></MemoryRouter>));
const show = async () => { part = "Needs review"; await showFolded(); for (let i = 0; i < 4; i++) await act(async () => {}); part = "Needs review"; };
/** The video on screen has read its file's length, as a file does a moment after it goes up. Until then it can't
 *  be put at the playhead, so a play waits for it. */
const fileLoads = () => act(async () => {
  const el = player.element()!;
  Object.defineProperty(el, "readyState", { configurable: true, value: 1 });
  el.dispatchEvent(new Event("loadedmetadata"));
});
const turns = () => [...container.querySelectorAll<HTMLElement>("section.simple-turn")];
const threadWith = (changeId: string) => buildThreads(data).find(t => t.changes.some(c => c.id === changeId))!;
const turnFor = (changeId: string) => turns().find(s => s.getAttribute("aria-label") === threadWith(changeId).title)!;
const buttonIn = (scope: Element, text: string) => [...scope.querySelectorAll("button")].find(b => b.textContent?.trim() === text);
/** A suggestion's line in its request's block. Pressed, it plays the suggestion. */
const suggestion = (changeId: string) => turnFor(changeId).querySelector<HTMLButtonElement>(".simple-suggest")!;
/** Every request's block, in the chat above the fixed bottom edit lists. */
const units = () => [...container.querySelectorAll<HTMLElement>(".simple-chat .unit")];
/**
 * Runs `see` with the simple view's stylesheet in the page. A test lays nothing out, but it does work out which rules
 * apply to an element, so what keeps a layout at real sizes can be read as the chat draws it.
 */
const withSimpleSheet = async (see: () => Promise<void>) => {
  const { readFileSync } = await import("node:fs");
  const sheet = document.createElement("style");
  sheet.textContent = readFileSync(`${import.meta.dirname}/../simple.css`, "utf8");
  document.head.append(sheet);
  try { await see(); } finally { sheet.remove(); }
};
/** What the stylesheet sets for `el`, property by property. */
const styled = (el: Element, ...properties: string[]) => { const style = getComputedStyle(el); return properties.map(property => style.getPropertyValue(property)); };
/** The open cut's or edit's card on top of the timeline. It holds the link to a cut's words and the edit's decisions. */
const openHead = () => container.querySelector<HTMLElement>(".cut-transport > .edit-card");
/** The icon on a cut's card that opens its words. It has no text: its name is what hovering says. */
const transcriptLink = () => openHead()!.querySelector<HTMLButtonElement>(".edit-card-words")!;
const transcriptName = () => [transcriptLink().textContent, transcriptLink().getAttribute("aria-label"), transcriptLink().getAttribute("title")];
/** The icon on a cut's card that plays it with the cut footage: whether it's lit, and what hovering says. */
const compareButton = (scope: Element) => scope.querySelector<HTMLButtonElement>('button[aria-label="Before"]')!;
const beforeIcon = (card: Element) => { const b = compareButton(card); return b && [b.textContent, b.getAttribute("aria-label"), b.getAttribute("aria-pressed"), b.getAttribute("title")]; };
/** The tag in the message box: what the next message revises or answers. None is a new edit. */
const boxTag = () => composer.props!.targetTag;

it("shows every request as one chat, oldest first", async () => {
  await show();
  const expected = buildThreads(data).sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt)).map(t => t.title);
  expect(turns().map(s => s.getAttribute("aria-label"))).toEqual(expected);
  expect(container.querySelector('[aria-label="Suggestion"]')).toBeNull();
  // The simple player keeps the picture, the classic timeline (stills, waveform, ruler), Before/After and speed. The header stays out.
  expect(container.querySelector(".timeline-panel .timeline-filmstrip")).not.toBeNull();
  expect(container.querySelector(".watch-monitor > .monitor-controls .playback-speed-toggle")?.textContent).toBe("1×");
  expect(container.querySelector(".watch-monitor > .monitor-controls .playback-speed-trigger")).not.toBeNull();
  expect(container.querySelector(".cut-heading")).toBeNull();
});

it("draws no diamond for a caption on the timeline, which marks only what needs the editor", async () => {
  // The timeline places its marks once it has a width, which a test has to give it.
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockImplementation(function (this: HTMLElement) { return this.classList.contains("timeline-slider") ? 800 : 0; });
  expect(data.timeline!.tracks.find(t => t.kind === "caption")?.clips).toHaveLength(2);
  await show();
  await act(async () => {});
  expect(container.querySelector(".timeline-ruler")?.textContent).not.toBe("");
  expect(container.querySelector(".timeline-markers, .timeline-marker")).toBeNull();
  // The zoom is in the row under the timeline, with the playhead's time: nothing on the timeline itself is a button.
  const controls = container.querySelectorAll(".timeline-foot > [aria-label='Timeline zoom'] :is(button, input)");
  expect([...controls].map(control => control.getAttribute("aria-label"))).toEqual(["Zoom out", "Zoom", "Zoom in"]);
  expect(container.querySelector(".timeline-foot .timeline-clock")).not.toBeNull();
  expect(container.querySelectorAll(".timeline-track button")).toHaveLength(0);
});

it("loads full steps only for live requests and upgrades a queued request when work begins", async () => {
  const queued = { ...data.tasks[0]!, id: "waiting-in-tray", state: "queued" as const, startedAt: undefined, changeIds: [] };
  data = { ...data, tasks: [...data.tasks, queued], taskEventScopes: { task_done: "conversation" } };
  useProjectStore.setState({ current: data });
  const load = vi.mocked(useProjectStore.getState().loadTaskEvents);
  await showFolded();
  expect(load).toHaveBeenCalledWith("task_running", "all");
  expect(load.mock.calls.map(([id]) => id)).not.toContain("task_done");
  expect(load.mock.calls.map(([id]) => id)).not.toContain(queued.id);
  await event(d => ({ ...d, tasks: d.tasks.map(t => t.id === queued.id ? { ...t, state: "running", startedAt: new Date().toISOString() } : t) }));
  expect(load).toHaveBeenCalledWith(queued.id, "all");
});

it("opens the speed popover, lets the editor pick a custom L shortcut speed (default 1.5×), and reaches it in one keypress", async () => {
  await show();
  // L speeds up playing video. From pause it plays at 1× instead, which the next test covers.
  vi.spyOn(container.querySelector<HTMLVideoElement>(".watch-monitor video")!, "paused", "get").mockReturnValue(false);
  const toggle = container.querySelector<HTMLButtonElement>(".monitor-controls .playback-speed-toggle")!;
  const trigger = container.querySelector<HTMLButtonElement>(".monitor-controls .playback-speed-trigger")!;
  const panel = () => container.querySelector<HTMLElement>('[role="group"][aria-label="Playback speed"]');
  const shortcutPicker = () => panel()!.querySelector<HTMLButtonElement>('[role="combobox"][aria-label="Speed-up shortcut speed"]')!;
  const slider = container.querySelector<HTMLElement>(".timeline-slider")!;
  const key = (target: HTMLElement, init: KeyboardEventInit) => act(async () => {
    target.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init }));
  });
  const check = (rate: number) => {
    expect(toggle.textContent).toBe(`${rate}×`);
    expect(usePlayerStore.getState().rate).toBe(rate);
  };
  // Clicking the speed label toggles 1× ↔ 2× directly in one click without opening the popover.
  await click(toggle);
  check(2);
  expect(panel()).toBeNull();
  await click(toggle);
  check(1);
  expect(trigger.getAttribute("aria-expanded")).toBe("false");
  expect(panel()).toBeNull();
  await click(trigger);
  expect(trigger.getAttribute("aria-controls")).toBe(panel()!.id);
  expect(shortcutPicker().textContent).toBe("1.5×");

  const [slower, faster] = panel()!.querySelectorAll<HTMLButtonElement>(".playback-speed-stepper button");
  await click(slower!);
  check(0.75);
  expect(panel()!.querySelector("output")?.textContent).toBe("0.75×");
  await key(slower!, { key: "L", shiftKey: true });
  expect(slower!.disabled).toBe(true);
  await click(faster!);
  check(0.75);

  // First Escape closes an open L-shortcut dropdown without dismissing the speed popover; second Escape closes the popover.
  await click(shortcutPicker());
  expect(document.querySelector('[role="listbox"]')).not.toBeNull();
  await key(shortcutPicker(), { key: "Escape" });
  expect(document.querySelector('[role="listbox"]')).toBeNull();
  expect(panel()).not.toBeNull();
  await key(faster!, { key: "Escape" });
  expect(panel()).toBeNull();
  expect(document.activeElement).toBe(trigger);

  // With default 1.5×, L goes straight to 1.5× in one keypress, each press after adds 0.5× up to 3×, and one more
  // comes back to 1×; repeats don't flutter.
  await act(async () => slider.focus());
  await key(slider, { key: "L", shiftKey: true });
  check(0.5);
  await key(slider, { key: "l" });
  check(1.5);
  await key(slider, { key: "l", repeat: true });
  check(1.5);
  await key(slider, { key: "l" });
  check(2);
  await key(slider, { key: "l" });
  check(2.5);
  await key(slider, { key: "l" });
  check(3);
  await key(slider, { key: "l" });
  check(1);
  await key(slider, { key: "l" });
  check(1.5);
  // Shift+L slows a step at a time from there.
  await key(slider, { key: "L", shiftKey: true });
  await key(slider, { key: "L", shiftKey: true });
  check(1);

  // Selecting 2× in the popover's L-shortcut picker persists the choice, leaves the popover open, and reaches 2× in one press.
  await click(trigger);
  await click(shortcutPicker());
  const option2x = [...document.querySelectorAll<HTMLElement>('[role="listbox"] [role="option"]')].find(o => o.textContent === "2×")!;
  await act(async () => {
    option2x.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
    option2x.click();
  });
  expect(panel()).not.toBeNull();
  expect(shortcutPicker().textContent).toBe("2×");
  expect(localStorage.getItem("scarlet.speedUpRate")).toBe("2");
  await key(panel()!, { key: "Escape" });
  expect(panel()).toBeNull();

  await act(async () => slider.focus());
  await key(slider, { key: "l" });
  check(2);
  await key(slider, { key: "l" });
  check(2.5);
  await key(slider, { key: "l" });
  check(3);
  await key(slider, { key: "l" });
  check(1);

  // Shift+L still steps slower and wraps from 0.5× to 3×.
  await key(slider, { key: "L", shiftKey: true });
  await key(slider, { key: "L", shiftKey: true });
  check(0.5);
  await key(slider, { key: "L", shiftKey: true });
  check(3);

  // − and + zoom the timeline now: they leave the speed alone.
  await key(slider, { key: "-" });
  await key(slider, { key: "+" });
  const input = document.createElement("textarea");
  container.append(input);
  await key(input, { key: "l" });
  await key(slider, { key: "l", metaKey: true });
  await key(slider, { key: "l", ctrlKey: true });
  check(3);
  expect(panel()).toBeNull();
  await click(trigger);
  expect(panel()!.querySelector<HTMLButtonElement>('[aria-label="Increase playback speed"]')!.disabled).toBe(true);
  await act(async () => { document.body.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true })); });
  expect(panel()).toBeNull();
  await click(trigger);
  await act(async () => input.focus());
  expect(panel()).toBeNull();
});

it("resets playback speed to 1× on pause while keeping the L shortcut speed ready for the next speed-up", async () => {
  vi.spyOn(HTMLMediaElement.prototype, "readyState", "get").mockReturnValue(4);
  await show();
  const video = container.querySelector<HTMLVideoElement>(".watch-monitor video")!;
  let paused = true;
  vi.spyOn(video, "paused", "get").mockImplementation(() => paused);
  vi.spyOn(video, "play").mockImplementation(async () => { paused = false; video.dispatchEvent(new Event("play")); });
  vi.spyOn(video, "pause").mockImplementation(() => { paused = true; video.dispatchEvent(new Event("pause")); });

  const toggle = container.querySelector<HTMLButtonElement>(".monitor-controls .playback-speed-toggle")!;
  const trigger = container.querySelector<HTMLButtonElement>(".monitor-controls .playback-speed-trigger")!;
  const panel = () => container.querySelector<HTMLElement>('[role="group"][aria-label="Playback speed"]');
  const shortcutPicker = () => panel()!.querySelector<HTMLButtonElement>('[role="combobox"][aria-label="Speed-up shortcut speed"]')!;
  const slider = container.querySelector<HTMLElement>(".timeline-slider")!;
  const key = (target: HTMLElement, init: KeyboardEventInit) => act(async () => {
    target.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init }));
  });

  // The speed popover keeps the L shortcut picker with no reset-on-pause checkbox.
  await click(trigger);
  expect(panel()!.querySelector('input[type="checkbox"]')).toBeNull();
  await click(shortcutPicker());
  const option2x = [...document.querySelectorAll<HTMLElement>('[role="listbox"] [role="option"]')].find(o => o.textContent === "2×")!;
  await act(async () => {
    option2x.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
    option2x.click();
  });
  await key(panel()!, { key: "Escape" });

  // Play at 1×, press L to jump to 2×, then pause: playback resets to 1× while L shortcut stays 2×.
  await act(async () => slider.focus());
  await key(slider, { key: " " });
  expect(paused).toBe(false);
  await key(slider, { key: "l" });
  expect([usePlayerStore.getState().rate, video.playbackRate, toggle.textContent]).toEqual([2, 2, "2×"]);

  await key(slider, { key: " " });
  expect([paused, usePlayerStore.getState().rate, video.playbackRate, toggle.textContent, usePlayerStore.getState().speedUpRate])
    .toEqual([true, 1, 1, "1×", 2]);

  // Next press of Play resumes in real time (1×), and pressing L jumps straight back to 2×.
  await key(slider, { key: " " });
  expect([paused, usePlayerStore.getState().rate, video.playbackRate]).toEqual([false, 1, 1]);
  await key(slider, { key: "l" });
  expect([usePlayerStore.getState().rate, video.playbackRate, toggle.textContent]).toEqual([2, 2, "2×"]);

  // Pausing via N while playing at 2× also resets to 1× and leaves L shortcut at 2×.
  await key(slider, { key: "n" });
  expect([paused, usePlayerStore.getState().rate, usePlayerStore.getState().speedUpRate]).toEqual([true, 1, 2]);
  // From pause, L plays at 1×; the next L jumps to the chosen 2×.
  await act(async () => slider.focus());
  await key(slider, { key: "l" });
  expect([paused, usePlayerStore.getState().rate, video.playbackRate]).toEqual([false, 1, 1]);
  await key(slider, { key: "l" });
  expect([paused, usePlayerStore.getState().rate, video.playbackRate]).toEqual([false, 2, 2]);

  // Pausing from a slower speed (0.5×) resets to 1× and L plays at 1×, then jumps to the chosen 2×.
  await key(slider, { key: " " });
  await act(async () => player.setRate(0.5));
  await key(slider, { key: " " });
  expect([paused, usePlayerStore.getState().rate]).toEqual([false, 0.5]);
  await key(slider, { key: " " });
  expect([paused, usePlayerStore.getState().rate]).toEqual([true, 1]);
  await key(slider, { key: "l" });
  expect([paused, usePlayerStore.getState().rate]).toEqual([false, 1]);
  await key(slider, { key: "l" });
  expect(usePlayerStore.getState().rate).toBe(2);

  // A speed picked while paused (one no pause reset) still gives way to 1× when L starts playback.
  await key(slider, { key: " " });
  await act(async () => player.setRate(2.5));
  expect(paused).toBe(true);
  await key(slider, { key: "l" });
  expect([paused, usePlayerStore.getState().rate, video.playbackRate, toggle.textContent]).toEqual([false, 1, 1, "1×"]);
});

it("shows one unified loading progress card on slow waits while keeping the play button calm with no duplicate spinners", async () => {
  await show();
  const monitor = container.querySelector(".watch-monitor")!;
  const play = () => monitor.querySelector(".monitor-playback > button")!;
  const holds = () => [play().getAttribute("aria-label"), play().querySelector("svg") ? "icon" : play().querySelector(".animate-spin") ? "spinner" : "empty"];
  expect(holds()).toEqual(["Play", "icon"]);
  // The video on screen is short of a frame for longer than a blink.
  const video = monitor.querySelector("video")!;
  Object.defineProperty(video, "readyState", { configurable: true, value: 1 });
  vi.useFakeTimers();
  try {
    await act(async () => { video.dispatchEvent(new Event("waiting")); vi.advanceTimersByTime(180); });
    // One unified progress presentation: no play-button spinner, no ring spinner, and no separate bottom edge bar.
    expect(holds()).toEqual(["Play", "icon"]);
    expect(monitor.querySelectorAll(".animate-spin")).toHaveLength(0);
    expect(monitor.querySelector(".monitor-load-ring")).toBeNull();
    expect(monitor.querySelector(".monitor-load-bar")).toBeNull();
    expect(monitor.querySelector('.monitor-load-card[role="status"]')?.textContent).toContain("Loading video");
    expect(monitor.querySelector(".monitor-load-progress")).not.toBeNull();
    await act(async () => { video.dispatchEvent(new Event("canplay")); });
    expect(holds()).toEqual(["Play", "icon"]);
    expect(monitor.querySelector('[role="status"]:not(.simple-on-video)')).toBeNull();
  } finally { vi.useRealTimers(); }
});

it("uses the same unified monitor loading card for a streaming Before clip and a playing reframe without spinning the play button", async () => {
  appliedEdits();
  // The version before the edit has the same footage. "music bed" runs the whole video, longer than one prepared
  // section, so its Before plays as a stream.
  vi.spyOn(api, "timeline").mockImplementation(async (_, version = "head") => ({ timeline: { ...data.timeline!, version } }));
  vi.spyOn(await import("../lib/cutStream"), "openCutStream").mockReturnValue({ seek() {}, finishSeek() {}, dispose() {}, sourceTime: () => 0, bufferThrough: async () => {} });
  await show();
  const monitor = container.querySelector(".watch-monitor")!;
  const play = () => monitor.querySelector(".monitor-playback > button")!;
  const holds = () => [play().getAttribute("aria-label"), play().querySelector("svg") ? "icon" : play().querySelector(".animate-spin") ? "spinner" : "empty"];
  await click(rowNamed("music bed"));
  await act(async () => {});
  vi.useFakeTimers();
  try {
    await click(compareButton(editPanel()!));
    const clip = monitor.querySelector<HTMLVideoElement>('video[aria-label="Before"]')!;
    // The stream's first section is on its way: silent inside the 180ms blink, then one unified Rendering progress card.
    expect(clip.hasAttribute("data-waiting")).toBe(true);
    expect(clip.closest(".bg-black")).toBeNull();
    expect(clip.style.visibility).toBe("hidden");
    expect(clip.dataset.waitStage).toBe("rendering");
    expect(holds()).toEqual(["Play", "icon"]);
    expect(monitor.querySelector(".monitor-load-card")).toBeNull();
    await act(async () => { vi.advanceTimersByTime(180); });
    expect(holds()).toEqual(["Play", "icon"]);
    expect(monitor.querySelectorAll(".animate-spin")).toHaveLength(0);
    expect(monitor.querySelector('.monitor-load-card[role="status"]')?.textContent).toContain("Rendering");
    await act(async () => { clip.dispatchEvent(new Event("canplay")); });
    expect([clip.hasAttribute("data-waiting"), ...holds()]).toEqual([false, "Play", "icon"]);
    expect(clip.style.visibility).not.toBe("hidden");
    expect(monitor.querySelector('.monitor-load-card[role="status"]')).toBeNull();
    // It stalls on the next section, and shows the same unified card again.
    await act(async () => { clip.dispatchEvent(new Event("waiting")); vi.advanceTimersByTime(180); });
    expect(holds()).toEqual(["Play", "icon"]);
    expect(monitor.querySelector('.monitor-load-card[role="status"]')?.textContent).toContain("Rendering");
    await act(async () => { clip.dispatchEvent(new Event("playing")); });
    expect(monitor.querySelector('.monitor-load-card[role="status"]')).toBeNull();
  } finally { vi.useRealTimers(); }

  // A reframe compares still frames while paused, and plays the video as it runs now.
  await act(async () => root.render(null));
  data = { ...data, changes: data.changes.map(c => c.id === "chg_approved_2"
    ? { ...c, ops: [{ op: "updateClip" as const, clipId: "clip_a", patch: { transform: { x: 0, y: 0, scale: 1.2 } } }] } : c) };
  useProjectStore.setState({ current: data });
  await show();
  await click(rowNamed("wrap"));
  await act(async () => {});
  // It plays as soon as it opens, as any edit does. Paused, it shows the composed frame.
  expect(usePlayerStore.getState().playing).toBe(true);
  await act(async () => { player.pause(); });
  expect(container.querySelector('[alt="Frame after the framing edit"]')).not.toBeNull();
  await click(compareButton(editPanel()!));
  const original = container.querySelector<HTMLImageElement>('[alt="Frame before the framing edit"]')!;
  expect(original.parentElement?.classList.contains("bg-black")).toBe(false);
  expect(original.style.visibility).toBe("hidden");
  await act(async () => { original.dispatchEvent(new Event("load")); });
  expect(original.style.visibility).toBe("visible");
  await click(compareButton(editPanel()!));
  const reframed = container.querySelector(".watch-monitor")!;
  const button = () => reframed.querySelector(".monitor-playback > button")!;
  const shows = () => [button().getAttribute("aria-label"), button().querySelector("svg") ? "icon" : button().querySelector(".animate-spin") ? "spinner" : "empty"];
  const video = reframed.querySelector<HTMLVideoElement>('video[aria-label="The video"]')!;
  Object.defineProperty(video, "readyState", { configurable: true, value: 1 });
  vi.useFakeTimers();
  try {
    // Paused, the composed still handles itself: no overlay card and no spinner on the play button.
    await act(async () => { video.dispatchEvent(new Event("waiting")); vi.advanceTimersByTime(180); });
    expect(shows()).toEqual(["Play", "icon"]);
    expect(reframed.querySelector(".monitor-load-card")).toBeNull();
    // Playing, it runs into footage that isn't in yet: the unified monitor progress card shows while the play button stays calm.
    await click(button());
    expect(shows()).toEqual(["Pause", "icon"]);
    await act(async () => { video.dispatchEvent(new Event("waiting")); vi.advanceTimersByTime(180); });
    expect(shows()).toEqual(["Pause", "icon"]);
    expect(reframed.querySelector('.monitor-load-card[role="status"]')).not.toBeNull();
    await act(async () => { video.dispatchEvent(new Event("playing")); });
    expect(reframed.querySelector('.monitor-load-card[role="status"]')).toBeNull();
    expect(shows()).toEqual(["Pause", "icon"]);
  } finally { vi.useRealTimers(); }
});

const CHECK = "The last word may be clipped";
/** The full reason stays available from the review cue. */
const SUMMARY = "Tightened the wrap, which may clip its last word";
/** The applied change's named edits, with a reason to check the last one, as the chat and the player see them. */
const appliedEdits = () => {
  data = { ...data, changes: data.changes.map(c => c.id === "chg_approved_2"
    ? { ...c, timelineEdits: c.timelineEdits!.map((e, i) => i === 2 ? { ...e, check: CHECK, summary: SUMMARY } : e) } : c) };
  useProjectStore.setState({ current: data });
  return markers();
};
/** The engine lists these edits for the request that made them, and none for any other. */
const markers = () => vi.spyOn(api, "threadEdits").mockImplementation(async (_project, threadId) => ({ version: data.project.head!,
  edits: threadId !== threadWith("chg_approved_2").id ? [] : [
    { changeId: "chg_approved_2", spot: 0, label: "music bed", range: { start: 0, end: 16 }, previous: [] },
    { changeId: "chg_approved_2", spot: 1, label: "captions", range: { start: 0.2, end: 2.4 }, previous: [] },
    { changeId: "chg_approved_2", spot: 2, label: "wrap", range: { start: 11.5, end: 16 }, previous: [], check: CHECK, summary: SUMMARY },
  ] }));
/** The open edit's card on top of the timeline: what it changed and its decisions. Its chat row stays one line. */
const editPanel = () => container.querySelector<HTMLElement>('[aria-label="Applied edit"]');
const openTitle = () => {
  const row = container.querySelector('.simple-edit[aria-current="true"], .simple-pass-list > li > button[aria-current="true"]');
  if (!row) return undefined;
  const words = columnWords(row) ?? "";
  return row.classList.contains("simple-edit") ? words : words + (row.querySelector(".edit-version")?.textContent ?? "");
};
const press = async (key: string) => {
  await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true })); });
};

it("omits the handed-off task and model label from the edit card", async () => {
  appliedEdits();
  data = { ...data, changes: data.changes.map(c => c.id === "chg_approved_2"
    ? { ...c, handedOff: { taskId: "motion-graphics", name: "Motion graphics", agent: "gemini", model: "gemini-3-pro" } } : c) };
  useProjectStore.setState({ current: data });
  const hosts = useHostsStore.getState();
  const host = buildDb().hosts[0]!;
  useHostsStore.setState({ hosts: [{ ...host, online: true, agents: [{ id: "gemini", installed: true, models: ["gemini-3-pro"], modelLabels: { "gemini-3-pro": "Gemini 3 Pro" } }] }] });
  try {
    await show();
    await click(editRows()[1]!);
    await act(async () => {});
    expect(editPanel()!.querySelector(".edit-card-by")).toBeNull();
    expect(editPanel()!.textContent).not.toContain("Motion graphics");
    expect(editPanel()!.textContent).not.toContain("Gemini 3 Pro");
  } finally {
    await act(async () => useHostsStore.setState(hosts, true));
  }
});

it("steps between a request's edits with a modified next/previous edit shortcut", async () => {
  useShortcutsStore.getState().setBinding("nextEdit", "Alt+ArrowDown");
  useShortcutsStore.getState().setBinding("prevEdit", "Alt+ArrowUp");
  try {
    appliedEdits();
    await show();
    await showPart("Done");
    await click(columnRows("Done")[0]!);
    await act(async () => {});
    expect(openTitle()).toBe("music bed");
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", code: "ArrowDown", altKey: true, bubbles: true, cancelable: true }));
    });
    expect(openTitle()).toBe("captions");
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowUp", code: "ArrowUp", altKey: true, bubbles: true, cancelable: true }));
    });
    expect(openTitle()).toBe("music bed");
  } finally {
    localStorage.clear();
    resetShortcutsStore();
  }
});

it("jumps back the chosen seconds on each press of the rebound key and stops at the start", async () => {
  const shortcuts = useShortcutsStore.getState();
  shortcuts.setStepBackMs(5000);
  shortcuts.setBinding("stepBack", "G");
  try {
    await show();
    await act(async () => { usePlayerStore.setState({ time: 12 }); });
    await skipKey("ArrowLeft");
    expect(usePlayerStore.getState().time).toBe(12);
    for (const target of [7, 2, 0]) {
      await press("g");
      expect(usePlayerStore.getState().time).toBe(target);
    }
    await skipKey("ArrowRight");
    expect(usePlayerStore.getState().time).toBe(1);
    await skipKey("ArrowLeft", true);
    expect(usePlayerStore.getState().time).toBeCloseTo(29 / 30);
  } finally {
    resetShortcutsStore();
  }
});

it("steps 1 frame in the workspace timeline with custom shortcuts without Shift", async () => {
  useShortcutsStore.getState().setBinding("stepFrameBack", ",");
  useShortcutsStore.getState().setBinding("stepFrameForward", ".");
  try {
    await show();
    await act(async () => { usePlayerStore.setState({ time: 5 }); });
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: ".", code: "Period", bubbles: true, cancelable: true }));
    });
    expect(usePlayerStore.getState().time).toBeCloseTo(151 / 30, 10);
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: ",", code: "Comma", bubbles: true, cancelable: true }));
    });
    expect(usePlayerStore.getState().time).toBeCloseTo(5, 10);

    // Swapping ← / → to 1-frame steps moves 1 frame without Shift and 1 second with Shift.
    useShortcutsStore.getState().resetAll();
    useShortcutsStore.getState().swapBindings("stepFrameBack", "stepBack", "ArrowLeft");
    useShortcutsStore.getState().swapBindings("stepFrameForward", "stepForward", "ArrowRight");
    await skipKey("ArrowRight");
    expect(usePlayerStore.getState().time).toBeCloseTo(151 / 30, 10);
    await skipKey("ArrowLeft");
    expect(usePlayerStore.getState().time).toBeCloseTo(5, 10);
    await skipKey("ArrowRight", true);
    expect(usePlayerStore.getState().time).toBeCloseTo(6, 10);
  } finally {
    localStorage.clear();
    resetShortcutsStore();
  }
});

it("keeps a reframe's card open, on the side it was on, when → or a press on the timeline leaves its passage", async () => {
  // A reframe only moves the picture inside its clip: its change is nothing but transforms, at 0:02–0:04.
  data = { ...data, changes: data.changes.map(c => c.id === "chg_approved_2" ? { ...c, timelineEdits: [{ label: "Camera full screen", range: { start: 2, end: 4 } }],
    ops: [{ op: "updateClip", clipId: "clip_a", patch: { transform: { scale: 1.4 } } }] } : c) };
  useProjectStore.setState({ current: data });
  vi.spyOn(api, "threadEdits").mockImplementation(async (_project, threadId) => ({ version: data.project.head!,
    edits: threadId !== threadWith("chg_approved_2").id ? [] : [
      { changeId: "chg_approved_2", spot: 0, label: "Camera full screen", kind: "reframe" as const, range: { start: 2, end: 4 }, previous: [] }] }));
  vi.spyOn(api, "timeline").mockImplementation(async (_, version = "head") => ({ timeline: { ...data.timeline!, version } }));
  await show();
  await click(buttonIn(turnFor("chg_approved_2"), "See edit")!);
  await act(async () => {});
  expect(openTitle()).toBe("Camera full screen");
  expect([...editPanel()!.querySelectorAll(".edit-card-label")].map(e => e.textContent)).toEqual(["Before", "After", "Note"]);
  expect([...editPanel()!.querySelectorAll(".edit-card-what")].map(e => e.textContent)).toEqual(["Scale 100%", "Scale 140%"]);
  // It plays from two seconds ahead of the edit, as a cut does. Before holds the frame as it was framed before the edit.
  await click(compareButton(editPanel()!));
  expect([sideShown(), usePlayerStore.getState().time]).toEqual(["Before", 0]);
  // → skips 1 second eight times, then 1 frame three times with Shift, past the end of the passage at 0:07. The card stays up on
  // Before and the timeline stays on the edit.
  for (let i = 0; i < 8; i++) await press("ArrowRight");
  for (let i = 0; i < 3; i++) await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", shiftKey: true, bubbles: true })); });
  expect([openTitle(), sideShown()]).toEqual(["Camera full screen", "Before"]);
  expect(usePlayerStore.getState().time).toBeCloseTo(243 / 30, 10);
  expect(container.querySelector(".simple-timeline-band")).not.toBeNull();
  // So does a press on the timeline ahead of the passage, at the left edge of the zoomed view.
  const slider = container.querySelector<HTMLElement>(".timeline-slider")!;
  slider.getBoundingClientRect = () => ({ left: 0, width: 1000 }) as DOMRect;
  for (const type of ["pointerdown", "pointerup"]) await act(async () => {
    slider.dispatchEvent(new PointerEvent(type, { pointerId: 1, isPrimary: true, button: 0, bubbles: true, clientX: 0 })); });
  expect([openTitle(), sideShown(), usePlayerStore.getState().time]).toEqual(["Camera full screen", "Before", 0]);
  expect(container.querySelector(".simple-timeline-band")).not.toBeNull();
  // Only Esc closes it.
  await press("Escape");
  expect(editPanel()).toBeNull();
  expect(container.querySelector(".simple-timeline-band")).toBeNull();
});

/**
 * Before on an edit that isn't a cut plays a clip of the version before it. Here that version has the same footage,
 * its passage comes back prepared, and "captions" runs from 0:04 to 0:10, long enough to skip inside.
 */
const beforeClipReady = () => {
  appliedEdits().mockImplementation(async (_project, threadId) => ({ version: data.project.head!, edits: threadId !== threadWith("chg_approved_2").id ? [] : [
    { changeId: "chg_approved_2", spot: 0, label: "music bed", range: { start: 0, end: 16 }, previous: [] },
    { changeId: "chg_approved_2", spot: 1, label: "captions", range: { start: 4, end: 10 }, previous: [] },
    { changeId: "chg_approved_2", spot: 2, label: "wrap", range: { start: 11.5, end: 16 }, previous: [], check: CHECK, summary: SUMMARY }] }));
  vi.spyOn(api, "timeline").mockImplementation(async (_, version = "head") => ({ timeline: { ...data.timeline!, version } }));
  useProjectStore.setState({ requestRender: vi.fn().mockResolvedValue({ ...data.renders[0]!, id: "rnd_before", kind: "segment", state: "done" }) });
};
const appliedRows = () => [...editRows()];
/** Which side the open edit's switch shows. */
const sideShown = () => compareButton(editPanel()!).getAttribute("aria-pressed") === "true" ? "Before" : "After";
const beforeClip = () => container.querySelector<HTMLVideoElement>('.watch-monitor video[aria-label="Before"]')!;
const markDraft = () => draftPartKey(PRJ, useUiStore.getState().draftOwner);
const playhead = () => Math.round(usePlayerStore.getState().time * 100) / 100;
const monitorClock = () => container.querySelector(".watch-monitor .monitor-clock")?.textContent;
/** Open "captions" and press Before. Its clip's section comes in, and it plays by itself from the passage's top. */
const captionsOnBefore = async () => {
  await click(rowNamed("captions"));
  await act(async () => {});
  await click(compareButton(editPanel()!));
  await act(async () => {});
  await beforeStarts();
};
const beforeStarts = () => act(async () => {
  Object.defineProperty(beforeClip(), "readyState", { configurable: true, value: 4 });
  Object.defineProperty(beforeClip(), "duration", { configurable: true, value: 11 });
  beforeClip().dispatchEvent(new Event("loadedmetadata"));
});
/** The Before clip has played on to `seconds` from its top. */
const beforePlayedTo = (seconds: number) => act(async () => {
  beforeClip().currentTime = seconds;
  beforeClip().dispatchEvent(new Event("timeupdate"));
});
/** A press on the timeline at a time on screen: the pointer goes down, `held` runs, and it comes up where it went down. */
const pressTimeline = async (time: number, held?: () => void) => {
  const slider = container.querySelector<HTMLElement>(".timeline-slider")!;
  // The open edit's band says where the zoomed timeline puts its passage, from 0:04 to 0:10.
  const band = container.querySelector<HTMLElement>(".simple-timeline-band")!;
  const x = parseFloat(band.style.left) + (time - 4) / 6 * parseFloat(band.style.width);
  slider.getBoundingClientRect = () => ({ left: 0, top: 0, width: 100, height: 100, right: 100, bottom: 100 }) as DOMRect;
  slider.setPointerCapture = vi.fn();
  const pointer = (type: string) => new PointerEvent(type, { bubbles: true, button: 0, isPrimary: true, pointerId: 1, clientX: x });
  await act(async () => { slider.dispatchEvent(pointer("pointerdown")); });
  held?.();
  await act(async () => { slider.dispatchEvent(pointer("pointerup")); });
};
const skipKey = (key: "ArrowLeft" | "ArrowRight", shiftKey = false) => act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key, shiftKey, bubbles: true })); });

it("keeps an edit that isn't a cut on Before through a skip or a press inside its passage and its row pressed again, and moves the playhead and the clock with it", async () => {
  beforeClipReady();
  await show();
  await click(rowNamed("captions"));
  await act(async () => {});
  // It plays from two seconds ahead of the edit, as a cut does: its passage runs 0:02–0:13.
  expect([sideShown(), monitorClock()]).toEqual(["After", "0:02 / 0:16"]);
  await click(compareButton(editPanel()!));
  await act(async () => {});
  await beforeStarts();
  expect([sideShown(), playhead(), beforeClip().paused]).toEqual(["Before", 2, false]);
  // As the Before clip plays, the playhead crosses the edit's passage with it, and the clock stays the video's own,
  // in whole seconds: not the clip's range to the millisecond.
  await beforePlayedTo(0.5);
  expect([playhead(), monitorClock()]).toEqual([2.5, "0:02 / 0:16"]);
  // → skips 1 second on in the clip and ← 1 back, or 1 frame with Shift. The edit stays on Before and plays on.
  await skipKey("ArrowRight");
  expect([sideShown(), playhead(), monitorClock(), beforeClip().paused]).toEqual(["Before", 3.5, "0:03 / 0:16", false]);
  await skipKey("ArrowLeft");
  expect([sideShown(), playhead()]).toEqual(["Before", 2.5]);
  await skipKey("ArrowRight", true);
  expect([sideShown(), playhead(), beforeClip().paused]).toEqual(["Before", 2.53, false]);
  expect(usePlayerStore.getState().time).toBeCloseTo(76 / 30, 10);
  // A press on the timeline inside the passage holds the clip while the pointer is down, then it plays on from there.
  let held: boolean | undefined;
  await pressTimeline(8, () => { held = beforeClip().paused; });
  expect([held, sideShown(), playhead(), beforeClip().paused]).toEqual([true, "Before", 8, false]);
  // One the editor paused stays paused through a skip and a press.
  await press(" ");
  expect(beforeClip().paused).toBe(true);
  await skipKey("ArrowLeft", true);
  await pressTimeline(6);
  expect([sideShown(), playhead(), beforeClip().paused]).toEqual(["Before", 6, true]);
  // The open row pressed again plays the edit again from its top, on the side it was on.
  const played = beforeClip();
  await click(rowNamed("captions"));
  await act(async () => {});
  expect([sideShown(), playhead(), beforeClip() === played]).toEqual(["Before", 2, false]);
  // The same icon returns to After. The shortcut switches back to Before.
  await click(compareButton(editPanel()!));
  expect([sideShown(), beforeClip()]).toEqual(["After", null]);
  await press("\\");
  expect(beforeIcon(editPanel()!)).toEqual(["BeforeAfter\\", "Before", "true", "Back to After (\\)"]);
  // The next edit opens on After, and so does this one when the editor comes back to it.
  await press("ArrowUp");
  expect([openTitle(), sideShown()]).toEqual(["music bed", "After"]);
  await press("ArrowDown");
  expect([openTitle(), sideShown()]).toEqual(["captions", "After"]);
});

it("goes to After at a point picked outside the passage on Before, where Before has nothing to show, and carries on as Before was", async () => {
  beforeClipReady();
  await show();
  await captionsOnBefore();
  const video = container.querySelector<HTMLVideoElement>('.watch-monitor video[aria-label="The video"]')!;
  Object.defineProperty(video, "readyState", { configurable: true, value: 1 });
  // A press on the timeline just before the passage, while Before plays: the edit stays open, on After, and the
  // video plays from there once the pointer is up.
  let down: unknown;
  await pressTimeline(1.5, () => { down = [sideShown(), video.paused]; });
  expect(down).toEqual(["After", true]);
  expect([openTitle(), sideShown(), playhead(), video.paused]).toEqual(["captions", "After", 1.5, false]);
  expect(beforeClip()).toBeNull();
  // Before has played to 0:12.5. → lands at 0:13.5, past the passage's end: After again, playing on from that point.
  await click(compareButton(editPanel()!));
  await act(async () => {});
  await beforeStarts();
  await beforePlayedTo(10.5);
  await skipKey("ArrowRight");
  expect([openTitle(), sideShown(), playhead(), video.paused]).toEqual(["captions", "After", 13.5, false]);
  // Paused on Before, a skip out of the passage leaves After paused at that point.
  await click(compareButton(editPanel()!));
  await act(async () => {});
  await beforeStarts();
  await press(" ");
  await skipKey("ArrowLeft");
  expect([sideShown(), playhead(), video.paused]).toEqual(["After", 1, true]);
  // And a press on the timeline outside it, once the pointer is up.
  await click(compareButton(editPanel()!));
  await act(async () => {});
  await beforeStarts();
  await press(" ");
  await pressTimeline(1);
  expect([sideShown(), playhead(), video.paused]).toEqual(["After", 1, true]);
  // A clip that played to the passage's end and stopped there wasn't paused by the editor: a press outside the
  // passage plays After from the point picked, as the same press does once After has run to the passage's end.
  await click(compareButton(editPanel()!));
  await act(async () => {});
  await beforeStarts();
  await beforePlayedTo(11);
  expect([sideShown(), beforeClip().paused, playhead()]).toEqual(["Before", true, 12.97]);
  await pressTimeline(1, () => { down = [sideShown(), video.paused]; });
  expect(down).toEqual(["After", true]);
  expect([openTitle(), sideShown(), playhead(), video.paused]).toEqual(["captions", "After", 1, false]);
});

it("goes to After at the point picked while Before is still opening, since there is no clip to move", async () => {
  beforeClipReady();
  // The version before the edit never arrives.
  vi.spyOn(api, "timeline").mockReturnValue(new Promise(() => {}));
  await show();
  await click(rowNamed("captions"));
  await act(async () => {});
  await click(compareButton(editPanel()!));
  await act(async () => {});
  expect([sideShown(), container.querySelector('.watch-monitor [role="status"]:not(.simple-on-video)')?.textContent]).toEqual(["Before", "Opening Before…"]);
  await skipKey("ArrowRight");
  expect([openTitle(), sideShown(), playhead()]).toEqual(["captions", "After", 3]);
});

it("leaves the playhead to the Before clip while it shows, stops it with the video, and takes the video to where it got to", async () => {
  beforeClipReady();
  await show();
  await click(rowNamed("captions"));
  await act(async () => {});
  // After has played to 0:07.
  const video = container.querySelector<HTMLVideoElement>('.watch-monitor video[aria-label="The video"]')!;
  Object.defineProperty(video, "readyState", { configurable: true, value: 4 });
  const videoAt = (seconds: number, event: string) => act(async () => { video.currentTime = seconds; video.dispatchEvent(new Event(event)); });
  await videoAt(7, "timeupdate");
  expect(playhead()).toBe(7);
  // Before starts at the passage's top. The video under it stopped at 0:07, and says so a moment later: the playhead
  // and the clock stay with the clip.
  await click(compareButton(editPanel()!));
  await act(async () => {});
  await videoAt(7.1, "pause");
  await videoAt(7.1, "seeked");
  expect([sideShown(), playhead(), monitorClock()]).toEqual(["Before", 2, "0:02 / 0:16"]);
  // So does the open row pressed again.
  await beforeStarts();
  await beforePlayedTo(2);
  await click(rowNamed("captions"));
  await act(async () => {});
  await videoAt(6, "seeked");
  expect([sideShown(), playhead()]).toEqual(["Before", 2]);
  // Revise and N stop the video for the editor to write: on Before that is the clip.
  await beforeStarts();
  expect(beforeClip().paused).toBe(false);
  await press("r");
  expect(beforeClip().paused).toBe(true);
  await press(" ");
  expect(beforeClip().paused).toBe(false);
  await press("n");
  expect(beforeClip().paused).toBe(true);
  // A clip that played to its end and stopped there wasn't paused by the editor: a press on the timeline plays from
  // the point picked, as on After.
  await press(" ");
  await beforePlayedTo(11);
  expect([beforeClip().paused, playhead()]).toEqual([true, 12.97]);
  await pressTimeline(5);
  expect([sideShown(), playhead(), beforeClip().paused]).toEqual(["Before", 5, false]);
  // Esc closes the edit where Before got to, and the video under it goes there.
  await beforePlayedTo(3);
  const went = vi.spyOn(player, "seek");
  await press("Escape");
  expect(editPanel()).toBeNull();
  expect(went.mock.calls.at(-1)).toEqual([5, true]);
  expect(playhead()).toBe(5);
  // The video's own clock is read again.
  await videoAt(7.5, "timeupdate");
  expect(playhead()).toBe(7.5);
});

const cardCount = () => editPanel()?.querySelector(".edit-card-count")?.textContent;

it("keeps a flagged edit made in separate places as separate rows, steps through each, and keeps only the open one", async () => {
  // The captions went on in two separate places, and Scarlet flagged both. The wrap asks for a look too.
  appliedEdits().mockImplementation(async (_project, threadId) => ({ version: data.project.head!,
    edits: threadId !== threadWith("chg_approved_2").id ? [] : [
      { changeId: "chg_approved_2", spot: 0, label: "captions", range: { start: 0.2, end: 2.4 }, previous: [], check: "The first line runs long" },
      { changeId: "chg_approved_2", spot: 1, label: "music bed", range: { start: 3, end: 9 }, previous: [] },
      { changeId: "chg_approved_2", spot: 2, label: "captions", range: { start: 9.5, end: 11 }, previous: [], check: "The second line runs long" },
      { changeId: "chg_approved_2", spot: 3, label: "wrap", range: { start: 11.5, end: 16 }, previous: [], check: CHECK, summary: SUMMARY },
    ] }));
  await showFolded();
  const need = () => waitingCount();
  // Three separate edits need the editor (pinned on top) plus 1 safe edit below.
  expect(need()).toBe("3 need you");
  await openWaiting();
  await act(async () => {});
  expect(editRows().map(columnWords)).toEqual(["captions", "captions", "wrap", "music bed"]);
  expect([openTitle(), cardCount()]).toEqual(["captions", undefined]);
  // ↓ steps to the second caption spot, then to the wrap, and ↑ comes back.
  await press("ArrowDown");
  expect([openTitle(), cardCount()]).toEqual(["captions", undefined]);
  await press("ArrowDown");
  expect([openTitle(), cardCount()]).toEqual(["wrap", undefined]);
  await press("ArrowUp");
  await press("ArrowUp");
  expect([openTitle(), cardCount()]).toEqual(["captions", undefined]);
  // Keep keeps only the first caption spot and moves on to the second.
  expect(api.recordEditReview).not.toHaveBeenCalled();
  await press("k");
  expect(vi.mocked(api.recordEditReview).mock.calls).toEqual([[PRJ, { changeId: "chg_approved_2", spot: 0, decision: "keep" }]]);
  await act(async () => {});
  expect([openTitle(), cardCount(), need()]).toEqual(["captions", undefined, "2 need you"]);
});

it("leaves ⌘Z to a message box the editor has just emptied, so the words deleted come back before a Keep is taken back", async () => {
  appliedEdits().mockImplementation(async (_project, threadId) => ({ version: data.project.head!,
    edits: threadId !== threadWith("chg_approved_2").id ? [] : [
      { changeId: "chg_approved_2", spot: 0, label: "captions", range: { start: 0.2, end: 2.4 }, previous: [], check: "The first line runs long" },
      { changeId: "chg_approved_2", spot: 2, label: "wrap", range: { start: 11.5, end: 16 }, previous: [], check: CHECK, summary: SUMMARY },
    ] }));
  vi.spyOn(api, "unkeepEdits").mockResolvedValue(undefined);
  await showFolded();
  const need = () => waitingCount();
  await openWaiting();
  await act(async () => {});
  await press("k");
  await act(async () => {});
  expect(need()).toBe("1 needs you");
  // The message box, as the page draws it.
  const box = document.createElement("div");
  box.className = "composer-box";
  const field = box.appendChild(document.createElement("textarea"));
  container.append(box);
  const write = (value: string, inputType: string) => act(async () => {
    field.value = value;
    field.dispatchEvent(new InputEvent("input", { bubbles: true, inputType }));
  });
  const undoKey = async () => {
    const key = new KeyboardEvent("keydown", { key: "z", metaKey: true, bubbles: true, cancelable: true });
    await act(async () => { field.dispatchEvent(key); });
    await act(async () => {});
    return key.defaultPrevented;
  };
  // The editor writes, then deletes it all. ⌘Z is the box's own: it brings the words back, and the Keep stays.
  await write("Lower the music", "insertText");
  await write("", "deleteContentBackward");
  expect(await undoKey()).toBe(false);
  expect(need()).toBe("1 needs you");
  // Its own ⌘Z put the words back and then ran back to the empty box: nothing of the box's is left to bring back.
  await write("Lower the music", "historyUndo");
  await write("", "historyUndo");
  expect(await undoKey()).toBe(true);
  expect(need()).toBe("2 need you");
  // A box a send emptied has no words to bring back either: ⌘Z goes on to the Keep.
  await press("k");
  await act(async () => {});
  expect(need()).toBe("1 needs you");
  await write("Lower the music", "insertText");
  field.value = "";
  expect(await undoKey()).toBe(true);
  expect(need()).toBe("2 need you");
  box.remove();
});

it("keeps the edit open and zoomed when the timeline is clicked outside the passage it plays", async () => {
  appliedEdits();
  await show();
  await click(rowNamed("wrap"));
  await act(async () => {});
  expect(openTitle()).toBe("wrap");
  const band = () => container.querySelector(".simple-timeline-band");
  expect(band()).not.toBeNull();
  // Home goes to the start of the zoomed view, before the passage: the passage stretches back to it instead of closing the edit.
  const slider = container.querySelector<HTMLElement>('[aria-label="Position in the video"]')!;
  await act(async () => { slider.dispatchEvent(new KeyboardEvent("keydown", { key: "Home", bubbles: true })); });
  expect(openTitle()).toBe("wrap");
  // The timeline turned back a page to follow the playhead, so the edit's band is out of view. It draws nothing there:
  // clamped to the edge it left a sliver that read as a mark at that time.
  expect(band()).toBeNull();
  expect(usePlayerStore.getState().time).toBeLessThan(11.5);
  // Closed, the stretch goes with it: the next edit opened plays its own passage, not the stretched one.
  await press("Escape");
  const played = vi.spyOn(player, "previewRange");
  await click(rowNamed("captions"));
  await act(async () => {});
  expect(openTitle()).toBe("captions");
  expect(played).toHaveBeenCalled();
  expect((played.mock.calls.at(-1)![0] as { end: number }).end).toBeLessThan(6);
});

it("brings the open edit back when its request's markers load again, and only then lets a newer request have the timeline", async () => {
  earlierRequestOnly();
  const later = laterRequest();
  await show();
  await act(async () => {});
  await click(rowNamed("captions"));
  await act(async () => {});
  expect(openTitle()).toBe("captions");
  // A newer request arrives while the edit is open. The timeline stays with the open edit.
  await event(d => ({ ...d, changes: [...d.changes, later.change] }));
  await act(async () => {});
  expect(openTitle()).toBe("captions");
  // The working cut moves on, so the open edit's markers are asked for again. While they load the edit stays open on
  // the marks it had, and nothing else is marked: the newer request doesn't take the timeline.
  const marked = markStates();
  later.hold(later.earlier);
  await headMoves("ver_moved");
  expect(editPanel()).not.toBeNull();
  expect(openTitle()).toBe("captions");
  expect(markStates()).toEqual(marked);
  expect(markStates()).not.toEqual(["check"]);
  await later.release();
  expect(openTitle()).toBe("captions");
  expect(editPanel()).not.toBeNull();
  // Closed, the newer request takes the timeline.
  await press("Escape");
  await press("0");
  expect(markStates()).toEqual(["check", "check"]);
});

it("keeps an open edit through markers that fail to load, unless a newer request arrived meanwhile", async () => {
  earlierRequestOnly(false);
  const later = laterRequest("chg_later", false);
  await show();
  await act(async () => {});
  await click(editRows()[1]!);
  await act(async () => {});
  expect(openTitle()).toBe("captions");
  await pauses();
  // The working cut moves on and the markers fail to load. The card goes, and comes back on the same edit when they load.
  const good = later.lists[later.earlier]!;
  later.lists[later.earlier] = new Error("Engine unreachable");
  await headMoves("ver_failed");
  await act(async () => {});
  expect(editPanel()).toBeNull();
  expect(markStates()).toEqual([]);
  later.lists[later.earlier] = good;
  await headMoves("ver_back");
  await act(async () => {});
  expect(openTitle()).toBe("captions");
  await pauses();
  // They fail again, and this time a newer request arrives meanwhile. It takes the timeline, and the edit stays closed.
  later.lists[later.earlier] = new Error("Engine unreachable");
  await headMoves("ver_failed_again");
  await act(async () => {});
  await event(d => ({ ...d, changes: [...d.changes, later.change] }));
  await act(async () => {});
  await press("0");
  expect(markStates()).toEqual(["check"]);
  later.lists[later.earlier] = good;
  await headMoves("ver_back_again");
  await act(async () => {});
  expect(editPanel()).toBeNull();
  expect(markStates()).toEqual(["check"]);
});

it("lets go of an earlier request whose markers never loaded", async () => {
  earlierRequestOnly();
  const later = laterRequest();
  data = { ...data, changes: [...data.changes, later.change] };
  useProjectStore.setState({ current: data });
  later.lists[later.earlier] = new Error("Engine unreachable");
  await show();
  await act(async () => {});
  expect(markStates()).toEqual(["check"]);
  // The editor asks to review the earlier request's flagged edit, and its markers can't be had. The timeline stays on the latest request.
  await openWaiting();
  await act(async () => {});
  expect(editPanel()).toBeNull();
  expect(markStates()).toEqual(["check"]);
});

it("says Revising… on the row of an edit the editor had kept while Scarlet revises it", async () => {
  earlierRequestOnly();
  const thread = threadWith("chg_approved_2");
  // The editor kept "wrap" when it played, then opened it again and sent it back for revision.
  keepEdits(PRJ, thread.id, [{ changeId: "chg_approved_2", spot: 2 }]);
  const base = buildDb().tasks.find(t => t.id === "task_done")!;
  const now = new Date().toISOString();
  data = { ...data, tasks: [...data.tasks, { ...base, id: "task_revise_wrap", state: "running" as const, createdAt: now, startedAt: now, finishedAt: undefined,
    summary: null, changeIds: [], context: { changeId: "chg_approved_2", editIndex: 2, threadId: thread.id, message: "Keep the last word" } }] };
  useProjectStore.setState({ current: data });
  await show();
  await act(async () => {});
  // The version they kept is on its way out: its row says so, as any edit's does while it is revised (2026-11-10: a kept
  // edit's row went on reading as kept, with its amount, while Scarlet revised it). It is Working's, not Done's.
  await showPart("Working");
  const wrap = columnRows("Working").find(r => columnWords(r) === "wrap")!;
  expect([rowTime(wrap), rowDetail(wrap)]).toEqual(["0:11", "Working on your edit"]);
  expect(wrap.querySelector(".review-work-elapsed-time")?.textContent).toBeTruthy();
});

it("takes the card off an edit sent back for revision until its new version lands, which asks for a look again", async () => {
  earlierRequestOnly();
  await show();
  await act(async () => {});
  const wrap = () => [...editRows()].find(r => columnWords(r) === "wrap")!;
  await click(wrap());
  await act(async () => {});
  expect(editPanel()!.querySelector(".edit-card-title")?.textContent).toBe(CHECK);
  expect(editPanel()!.querySelector(".edit-card-title")?.getAttribute("title")).toContain(SUMMARY);
  expect(editPanel()!.querySelector(".edit-card-count")).toBeNull();
  const tag = boxTag();
  // The editor sends it back. Its note and decisions are about the version on its way out, so the card goes; the edit
  // stays open, with the message box still aimed at it, and its row moves to Working.
  const base = buildDb().tasks.find(t => t.id === "task_done")!;
  const thread = threadWith("chg_approved_2");
  await event(d => ({ ...d, tasks: [...d.tasks, { ...base, id: "task_revise_wrap", state: "running" as const, createdAt: new Date().toISOString(),
    startedAt: new Date().toISOString(), finishedAt: undefined, summary: null, changeIds: [],
    context: { changeId: "chg_approved_2", editIndex: 2, threadId: thread.id, message: "Keep the last word" } }] }));
  await act(async () => {});
  expect(editPanel()).toBeNull();
  expect(container.querySelector(".cut-transport > .edit-card")).toBeNull();
  expect(boxTag()).toBe(tag);
  expect(wrap().getAttribute("aria-current")).toBe("true");
  expect(rowDetail(wrap())).toBe("Working on your edit");
  // Keep has nothing to keep meanwhile.
  await press("k");
  expect(columnRows("Working").some(r => columnWords(r) === "wrap")).toBe(true);
  // The new version lands in the edit's place. Scarlet gave it no reason of its own, and it is still the editor's to
  // check: the card is back on it with its note, its place among the ones waiting and Keep.
  const old = data.changes.find(c => c.id === "chg_approved_2")!;
  const revised = { ...old, id: "chg_revised_wrap", taskId: "task_revise_wrap", fromVersion: old.toVersion, toVersion: "ver_revised_wrap", appliedVersion: "ver_revised_wrap",
    createdAt: new Date().toISOString(), timelineEdits: [{ label: "wrap", range: { start: 11.5, end: 16 }, summary: "Kept the wrap's last word", replaces: { changeId: "chg_approved_2", spot: 2 } }] };
  vi.mocked(api.threadEdits).mockImplementation(async () => ({ version: data.project.head!, edits: [
    { changeId: "chg_approved_2", spot: 0, label: "music bed", range: { start: 0, end: 16 }, previous: [] },
    { changeId: "chg_approved_2", spot: 1, label: "captions", range: { start: 0.2, end: 2.4 }, previous: [] },
    { changeId: "chg_revised_wrap", spot: 0, label: "wrap", range: { start: 11.5, end: 16 }, previous: [{ changeId: "chg_approved_2", spot: 2 }],
      check: REVISED_CHECK, summary: "Kept the wrap's last word" },
  ] }));
  await event(d => ({ ...d, changes: [...d.changes, revised], project: { ...d.project, head: "ver_revised_wrap" }, timeline: { ...d.timeline!, version: "ver_revised_wrap" },
    tasks: d.tasks.map(t => t.id === "task_revise_wrap" ? { ...t, state: "done" as const, finishedAt: new Date().toISOString(), changeIds: [revised.id] } : t) }));
  await act(async () => {});
  await act(async () => {});
  expect(editPanel()!.querySelector(".edit-card-title")?.textContent).toBe("Kept the wrap's last word");
  expect(editPanel()!.querySelector(".edit-card-count")).toBeNull();
  expect(waitingCount()).toBe("1 needs you");
  // Its row is amber again, as v2, and keeps its type tag rather than replacing it with Revised.
  expect([wrap().getAttribute("aria-label"), wrap().querySelector(".simple-pass-label small.edit-version")?.textContent, rowDetail(wrap())])
    .toEqual(["0:11: wrap, needs you", "v2", undefined]);
  await click(buttonIn(editPanel()!, "Keep")!);
  expect(waitingCount()).toBeNull();
  expect(ticked(wrap())).toBe(true);
  await openWaiting();
  // Still lingering in Needs review marked Kept before moving to Done.
  const keptInForYou = wrap();
  expect([keptInForYou.classList.contains("is-decided"), rowDetail(keptInForYou)]).toEqual([true, "Kept"]);
});

/** The timeline's dots, left to right, each by its state: "check" while it asks for a look, "kept" once kept. Dots carry no numbers. */
const markStates = () => [...container.querySelectorAll<HTMLElement>(".simple-timeline-mark")].map(d => d.dataset.state);

it("opens a located review check where it needs a look, then replays the edit from its start once kept", async () => {
  const changeId = "chg_approved_2";
  const check = "At 0:10, should the demo switch to the other recording?";
  const says = "Should the demo switch to the other recording?";
  const reason = "The opening and demos play with the camera mic.";
  data = { ...data, changes: data.changes.filter(c => c.id === changeId), tasks: [], notes: [] };
  useProjectStore.setState({ current: data });
  vi.mocked(api.threadEdits).mockResolvedValue({ version: data.project.head!, edits: [
    { changeId, spot: 0, label: "Assembled the opening and demos", range: { start: 0, end: 16 }, previous: [],
      check, reason, reviewRange: { start: 10, end: 10 }, reviewSays: says },
  ] });
  await showFolded();
  const dot = () => container.querySelector<HTMLElement>(".simple-timeline-mark");
  expect(dot()?.dataset.state).toBe("check");
  expect(dot()?.style.left).toBe("62.5%");

  const previews = vi.spyOn(player, "previewRange");
  await openWaiting();
  // The current time belongs beside the heading. The check leads, with the reason available on demand.
  expect(editPanel()!.querySelector(".edit-card-length")).toBeNull();
  expect(editPanel()?.querySelector(".edit-card-what")?.textContent).toBe("Assembled the opening and demos");
  expect([...editPanel()!.querySelectorAll(".edit-card-check-body")].map(li => li.textContent)).toEqual([says]);
  expect(editPanel()?.querySelector(".edit-card-heading .edit-card-check-time")?.textContent).toBe("0:10");
  expect(editPanel()?.querySelector(".edit-card-title")?.getAttribute("title")).toContain(reason);
  expect(container.querySelector(".simple-on-video")?.textContent).toBe("Showing “Assembled the opening and demos” at 0:10");
  expect(container.querySelector(".simple-timeline-cut.is-check")?.textContent).toBe("Check");
  expect(dot()?.style.left).toBe("50%");
  expect(previews).toHaveBeenLastCalledWith({ start: 8, end: 13 }, expect.any(Number), undefined, false);

  await click(buttonIn(editPanel()!, "Keep")!);
  expect(api.recordEditReview).toHaveBeenCalledWith(PRJ, { changeId, spot: 0, decision: "keep" });
  expect(waitingCount()).toBeNull();
  const keptRow = editsColumn().querySelector<HTMLButtonElement>(".simple-pass-list > li > button")!;
  expect([keptRow.classList.contains("is-decided"), rowDetail(keptRow)]).toEqual([true, "Kept"]);
  await click(keptRow);
  expect(previews).toHaveBeenLastCalledWith({ start: 0, end: 16 }, expect.any(Number), undefined, false);
}, 15_000);

it("compares the volume on the applied version, with the question on the final line", async () => {
  const changeId = "chg_approved_2";
  const check = "Can you still hear the host?";
  const reason = "Lowered the opening to match the rest.";
  data = { ...data, changes: data.changes.filter(c => c.id === changeId).map(c => ({ ...c, appliedOnto: "before_audio",
    ops: [{ op: "updateClip", clipId: "clip_a", patch: { volume: 0.5 } }] })), tasks: [], notes: [] };
  useProjectStore.setState({ current: data });
  vi.spyOn(api, "timeline").mockImplementation(async (_, version = "head") => ({ timeline: { ...data.timeline!, version } }));
  vi.mocked(api.threadEdits).mockResolvedValue({ version: data.project.head!, edits: [
    { changeId, spot: 0, label: "Quiet the opening", kind: "audio", range: { start: 1, end: 4 }, previous: [], check, reason },
  ] });
  await showFolded();
  await openWaiting();
  const card = editPanel()!;
  expect([...card.querySelectorAll(".edit-card-label")].map(el => el.textContent)).toEqual(["Before", "After", "Review"]);
  expect([...card.querySelectorAll(".edit-card-what")].map(el => el.textContent)).toEqual(["Cold open 0 dB", "Cold open −6 dB"]);
  expect(card.querySelector(".edit-card-check-body")?.textContent).toBe(check);
  expect(card.querySelector(".edit-card-check-body")?.getAttribute("title")).toContain(reason);
  expect(card.querySelector('[aria-label="Review notes"]')).toBeNull();
  const cue = card.querySelector<HTMLElement>(".edit-card-check-body")!;
  await click(cue);
  expect(document.querySelector(".edit-card-full-note")?.textContent).toBe(check + reason);
  await click(cue);
  expect(document.querySelector(".edit-card-full-note")).toBeNull();
});

it("keeps one review line below Before and After even with dozens of warnings", async () => {
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockImplementation(function (this: HTMLElement) {
    return this.classList.contains("watch-monitor") ? 1060 : 0;
  });
  const changeId = "chg_approved_2";
  const checks = Array.from({ length: 26 }, (_, i) => ({
    check: `Check overlap ${i + 1}. Make sure the speaker stays in frame and that the last word is audible when the picture changes.`, reviewRange: { start: i / 2, end: (i + 1) / 2 },
  }));
  data = { ...data, changes: data.changes.filter(c => c.id === changeId).map(c => ({ ...c, appliedOnto: "before_audio",
    ops: [{ op: "updateClip", clipId: "clip_a", patch: { volume: 0.5 } }] })), tasks: [], notes: [] };
  useProjectStore.setState({ current: data });
  vi.spyOn(api, "timeline").mockImplementation(async (_, version = "head") => ({ timeline: { ...data.timeline!, version } }));
  vi.mocked(api.threadEdits).mockResolvedValue({ version: data.project.head!, edits: [
    { changeId, spot: 0, label: "Quiet the opening", kind: "audio", range: { start: 0, end: 16 }, previous: [],
      check: checks[0]!.check, checks, reason: "Lowered the opening to match the rest." },
  ] });
  await showFolded();
  await openWaiting();
  const card = editPanel()!;
  expect([...card.querySelectorAll(".edit-card-label")].map(el => el.textContent)).toEqual(["Before", "After", "Review"]);
  expect(card.querySelectorAll(".edit-card-check-body")).toHaveLength(1);
  // With no explicit pick, playback opens on the last located warning.
  expect(card.querySelector(".edit-card-check-body")?.textContent).toBe(checks.at(-1)!.check);
  expect(card.querySelector('[role="combobox"]')).toBeNull();
  expect(card.textContent).not.toContain("26 of 26");
  const summary = card.querySelector<HTMLElement>(".edit-card-check-body")!;
  await act(async () => {
    summary.focus();
    summary.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
  });
  const full = document.querySelector<HTMLElement>('.edit-card-full-note[aria-label="Review notes"]')!;
  expect(document.activeElement).toBe(full);
  const cues = full.querySelectorAll(".edit-card-full-cue");
  expect(cues).toHaveLength(26);
  expect(full.querySelector('[role="listbox"]')).toBeNull();
  expect(card.contains(full)).toBe(false);
  if (process.platform === "darwin") {
    // A cold Mac runner can spend over 20s compiling the Swift layout probe, which has its own 60s limit.
    const { checkEditCardLayout } = await import("../../test/editCardLayout");
    checkEditCardLayout(card.outerHTML, full.outerHTML, card.closest(".cut-preview")!.outerHTML);
  }
  await click(cues[3]!.querySelector("button")!);
  expect(document.querySelector(".edit-card-full-note")).toBeNull();
  expect(document.activeElement).toBe(summary);
  expect(card.textContent).not.toContain("4 of 26");
  expect(card.querySelector(".edit-card-check-body")?.textContent).toBe(checks[3]!.check);
  expect(card.querySelectorAll(".edit-card-row")).toHaveLength(3);
  expect(buttonIn(card, "Keep")).toBeDefined();
  // Choosing the edit again replays its default passage, so the line should follow it.
  await click(columnRows("Needs review")[0]!);
  expect(editPanel()!.querySelector(".edit-card-check-body")?.textContent).toBe(checks.at(-1)!.check);
}, process.platform === "darwin" ? 65_000 : undefined);

it("keeps a flagged graphic to its title, time and review cue with the reason available on demand", async () => {
  vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockImplementation(function (this: HTMLElement) {
    return this.classList.contains("edit-card-title") ? 72 : 0;
  });
  const changeId = "chg_approved_2";
  const label = "The warning, joint statement and market reaction";
  const check = "Check the market window and the shorter opening wording.";
  const reason = "Plotted Dec 2–3 prices from Yahoo Finance. https://finance.yahoo.com/quote/BTC-USD/history and https://finance.yahoo.com/quote/NET/history.";
  data = {
    ...data,
    changes: data.changes.filter(c => c.id === changeId).map(c => ({
      ...c,
      ops: [
        { op: "updateClip", clipId: data.timeline!.tracks[0]!.clips[0]!.id, patch: { transform: { scale: 1.003 } } },
      ],
    })),
    tasks: [],
    notes: [],
  };
  useProjectStore.setState({ current: data });
  vi.mocked(api.threadEdits).mockResolvedValue({ version: data.project.head!, edits: [
    { changeId, spot: 0, label, kind: "graphic", range: { start: 2, end: 10 }, previous: [], check, reason },
  ] });
  await showFolded();
  await openWaiting();
  const panel = editPanel()!;
  expect(panel.querySelector(".edit-card-what")?.textContent).toBe(label);
  expect(panel.querySelector(".edit-card-sources")).toBeNull();
  expect(panel.querySelectorAll("a").length).toBe(0);
  expect(panel.querySelector(".edit-card-label")).toBeNull();
  expect(panel.querySelector(".edit-card-heading .edit-card-what")?.textContent).toBe(label);
  expect([...panel.querySelectorAll(".edit-card-check-body")].map(li => li.textContent)).toEqual(["Check the market window and the shorter opening wording."]);
  const note = panel.querySelector(".edit-card-title")!;
  expect(panel.querySelector(".edit-card-heading .edit-card-time")?.textContent).toBe("0:02 – 0:10");
  expect(note.textContent).toBe(check);
  expect(note.classList.contains("is-one-line")).toBe(true);
  await click(note);
  const full = document.getElementById(note.getAttribute("aria-controls")!)!;
  expect(full.textContent).toContain(check);
  expect(full.querySelector(".edit-card-reason")?.textContent).toBe("Plotted Dec 2–3 prices from Yahoo Finance.");
  expect(panel.contains(full)).toBe(false);
  expect(note.classList.contains("is-one-line")).toBe(true);
  await click(note);
  expect(full.isConnected).toBe(false);
  await act(async () => { note.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })); });
  expect(note.getAttribute("aria-expanded")).toBe("true");
  await act(async () => { note.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })); });
  expect(note.getAttribute("aria-expanded")).toBe("false");
  expect(editPanel()).toBe(panel);
});

/**
 * A later request Scarlet applied, with one edit that asks for a look, beside the earlier one with its three. The engine
 * lists each request's edits for that request only. `lists` can be changed mid-test, set to an error, or held back.
 */
const laterRequest = (request = "chg_later", flagged = true) => {
  const made = data.changes.find(c => c.id === "chg_approved_2")!;
  const outro = { changeId: "chg_later", spot: 0, label: "outro fade", range: { start: 13, end: 15 }, previous: [], check: "The fade may clip the last word" };
  const earlier = threadWith("chg_approved_2").id;
  const lists: Record<string, object[] | Error> = { [request]: [outro], [earlier]: [
    { changeId: "chg_approved_2", spot: 0, label: "music bed", range: { start: 0, end: 16 }, previous: [] },
    { changeId: "chg_approved_2", spot: 1, label: "captions", range: { start: 0.2, end: 2.4 }, previous: [] },
    { changeId: "chg_approved_2", spot: 2, label: "wrap", range: { start: 11.5, end: 16 }, previous: [], ...(flagged && { check: CHECK }) },
  ] };
  let held: string | undefined;
  let arrive = () => {};
  vi.spyOn(api, "threadEdits").mockImplementation(async (_project, threadId) => {
    if (threadId === held) await new Promise<void>(resolve => { arrive = resolve; });
    const list = lists[threadId];
    if (list instanceof Error) throw list;
    return { version: useProjectStore.getState().current!.project.head!, edits: (list ?? []) as never };
  });
  const change = { ...made, id: "chg_later", taskId: undefined, threadId: undefined, noteIds: [], description: "Fade the outro",
    createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    timelineEdits: [{ label: outro.label, range: outro.range, check: outro.check }] };
  return { change, lists, earlier, hold: (id: string) => { held = id; }, release: () => act(async () => { held = undefined; arrive(); }) };
};
/** The working cut moves on, as when a revision lands: every request's markers are asked for again. */
const headMoves = (version: string) => event(d => ({ ...d, project: { ...d.project, head: version }, timeline: { ...d.timeline!, version } }));
/** The editor pauses. A working cut saved while the video plays waits until it stops (`useShownCut`). */
const pauses = () => act(async () => player.pause());
/** Only the earlier request, with "wrap" asking for a look unless told otherwise. */
const earlierRequestOnly = (flagged = true) => {
  appliedEdits();
  const thread = threadWith("chg_approved_2");
  data = { ...data, changes: thread.changes, tasks: thread.tasks, notes: [] };
  if (!flagged) data = { ...data, changes: data.changes.map(c => c.id !== "chg_approved_2" ? c : { ...c, timelineEdits: c.timelineEdits!.map(({ check: _check, ...e }) => e) }) };
  useProjectStore.setState({ current: data });
};

it("shows unresolved flags from older requests on the default full timeline and opens the right edit", async () => {
  earlierRequestOnly();
  const { change, earlier } = laterRequest();
  data = { ...data, changes: [...data.changes, change] };
  useProjectStore.setState({ current: data });
  await showFolded();
  const flags = () => [...container.querySelectorAll<HTMLElement>('.simple-timeline-mark[data-state="check"]')];
  expect(flags().map(dot => dot.style.left)).toEqual(["71.875%", "81.25%"]);
  await pressStrip(718.75);
  expect(openTitle()).toBe("wrap");
  await act(async () => keepEdits(PRJ, earlier, [{ changeId: "chg_approved_2", spot: 2 }]));
  await press("Escape");
  await press("0");
  expect(flags().map(dot => dot.style.left)).toEqual(["81.25%"]);
});

it("flags a request's applied edit while Scarlet still works on it, and follows it to the final version", async () => {
  const { change, lists, hold, release } = laterRequest("task_fade");
  const earlier = data.changes.find(c => c.id === "chg_approved_2")!;
  const task = { ...data.tasks.find(t => t.id === "task_done")!, id: "task_fade", kind: "edit" as const,
    instruction: "Fade the outro", context: { threadId: "task_fade", message: "Fade the outro" },
    state: "running" as const, finishedAt: undefined, changeIds: [change.id] };
  data = { ...data, changes: [earlier, { ...change, taskId: task.id }], tasks: [task], notes: [] };
  useProjectStore.setState({ current: data });
  await showFolded();
  const flag = () => waitingCount();
  // Needs review combines both threads' flagged edits (wrap + outro fade) and confident edits (music bed, captions).
  expect(flag()).toBe("2 need you");
  expect(markStates()).toEqual(["check", "check"]);
  await click(rowNamed("outro fade"));
  expect(columnWords(rowNamed("outro fade"))).toBe("outro fade");
  expect(amber(rowNamed("outro fade"))).toBe(true);
  await pauses();
  const replaces = { changeId: change.id, spot: 0 };
  const final = { ...change, id: "chg_final_fade", taskId: task.id, threadId: task.id, toVersion: "ver_final_fade",
    timelineEdits: [{ label: "shorter fade", check: "Listen to the last beat", range: { start: 14, end: 15 }, replaces }] };
  hold(task.id);
  lists[task.id] = [{ ...final.timelineEdits[0], changeId: final.id, spot: 0, previous: [replaces] }];
  await event(d => ({ ...d, changes: [...d.changes, final], project: { ...d.project, head: final.toVersion },
    timeline: { ...d.timeline!, version: final.toVersion }, tasks: d.tasks.map(t => ({ ...t, changeIds: [...t.changeIds, final.id] })) }));
  // While the new list loads, the flag the editor saw stays.
  expect(flag()).toBe("2 need you");
  await event(d => ({ ...d, tasks: d.tasks.map(t => ({ ...t, state: "done", finishedAt: new Date().toISOString() })) }));
  expect(flag()).toBe("2 need you");
  await release();
  expect(flag()).toBe("2 need you");
  expect([columnWords(rowNamed("shorter fade")), rowNamed("shorter fade").querySelector(".edit-version")?.textContent]).toEqual(["shorter fade", "v2"]);
  expect(amber(rowNamed("shorter fade"))).toBe(true);
});

it("flags an edit an earlier attempt applied while its resumed request runs", async () => {
  const { change, lists } = laterRequest("task_fade");
  const first = { ...data.tasks.find(t => t.id === "task_done")!, id: "task_fade", kind: "edit" as const,
    instruction: "Fade the outro", state: "failed" as const, context: { threadId: "task_fade" }, changeIds: [change.id] };
  const resumed = { ...first, id: "task_resumed", resumeRootId: first.id, state: "running" as const,
    finishedAt: undefined, changeIds: [], createdAt: new Date().toISOString() };
  // The engine merged the flag onto an existing edit. The change that supplied it is linked only from its task.
  const prior = { ...change, id: "chg_prior_fade", threadId: first.id, timelineEdits: [{ label: "outro fade", range: { start: 13, end: 15 } }] };
  lists[first.id] = [{ ...change.timelineEdits[0], changeId: prior.id, reviewChangeId: change.id, spot: 0, previous: [] }];
  data = { ...data, changes: [prior, change], tasks: [first, resumed], notes: [] };
  useProjectStore.setState({ current: data });
  await showFolded();
  expect(waitingCount()).toBe("1 needs you");
  expect(markStates()).toEqual(["check"]);
  await event(d => ({ ...d, tasks: d.tasks.map(t => t.id === resumed.id ? { ...t, state: "cancelled" } : t) }));
  expect(waitingCount()).toBe("1 needs you");
  expect(markStates()).toEqual(["check"]);
});

it("shares the initial edit-list request between the chat and timeline and refreshes both after the head moves", async () => {
  earlierRequestOnly();
  const read = vi.mocked(api.threadEdits);
  await showFolded();
  expect(read).toHaveBeenCalledExactlyOnceWith(PRJ, threadWith("chg_approved_2").id, "list");
  await headMoves("updated-head");
  expect(read).toHaveBeenCalledTimes(2);
});

it("shows review flags saved on already applied edits without a new timeline version", async () => {
  const owned = data.changes.find(c => c.id === "chg_approved_2")!;
  const earlier = { ...data.changes.find(c => c.id === "chg_approved_1")!,
    timelineEdits: [{ label: "Carry the quotation into the reaction", range: { start: 6, end: 9 } }] };
  const task = { ...data.tasks.find(t => t.id === "task_done")!, id: "task_check_wrap", kind: "edit" as const,
    instruction: "Tighten the wrap", context: { threadId: "task_check_wrap" }, state: "running" as const,
    changeIds: [owned.id], finishedAt: undefined };
  data = { ...data, changes: [earlier, { ...owned, taskId: task.id }], tasks: [task], notes: [] };
  useProjectStore.setState({ current: data });
  vi.mocked(api.threadEdits).mockImplementation(async (_project, threadId) => {
    const current = useProjectStore.getState().current!;
    const thread = buildThreads(current).find(t => t.id === threadId)!;
    return { version: current.project.head!, edits: threadEditList(thread) };
  });
  await showFolded();
  const need = waitingCount;
  expect(need()).toBeNull();
  expect(markStates().some(state => state === "check")).toBe(false);

  const at = new Date().toISOString();
  await act(async () => useProjectStore.getState().applyEvent({ type: "change.updated", projectId: PRJ, change: {
    ...owned, taskId: task.id, updatedAt: at, flags: [{ spot: 2, check: CHECK, taskId: task.id, at }],
  } }));
  expect(need()).toBe("1 needs you");
  expect(markStates()).toContain("check");

  await act(async () => useProjectStore.getState().applyEvent({ type: "change.updated", projectId: PRJ, change: {
    ...earlier, updatedAt: at, flags: [{ spot: 0, check: "Black gap and overlapping lines", taskId: task.id, at }],
  } }));
  expect(need()).toBe("2 need you");
  expect(turnFor(earlier.id).querySelector(".simple-pass-need")).toBeNull();
  await openWaiting();
  expect(openTitle()).toBe("Carry the quotation into the reaction");
  expect(editPanel()?.textContent).toContain("Black gap and overlapping lines");
  await act(async () => useProjectStore.getState().applyEvent({ type: "task.updated", projectId: PRJ,
    task: { ...task, state: "done", finishedAt: at } }));
  expect(need()).toBe("2 need you");
  expect(openTitle()).toBe("Carry the quotation into the reaction");
});

it("keeps the box on Answer when a revision sent before it lands", async () => {
  appliedEdits();
  const base = data.tasks.find(t => t.kind !== "transcribe")!;
  const now = new Date().toISOString();
  data = { ...data, tasks: [...data.tasks, { ...base, id: "task_asking", state: "waiting_for_user" as const, createdAt: now, startedAt: now, finishedAt: undefined,
    summary: null, changeIds: [], question: "Smaller by how much?", context: { changeId: "chg_approved_2", message: "Carry on" } }] };
  useProjectStore.setState({ current: data });
  await show();
  await click(rowNamed("captions"));
  await act(async () => {});
  await click(buttonIn(editPanel()!, "Revise")!);
  const target = () => container.querySelector(".simple-target")?.textContent;
  expect(target()).toContain("Revising “captions” at 0:00");
  // The revision is on its way when the editor turns to Scarlet's question in the same request.
  const landed = composer.props!.onSent!;
  // A later follow-up has its own chronological position after intervening requests.
  const asking = units().find(unit => unit.dataset.run === "task_asking")!;
  await click(buttonIn(asking, "Answer")!);
  expect(target()).toContain("Answering");
  // The answer goes to the question: the box no longer carries the edit, which would make it a revision of that edit.
  expect(useUiStore.getState().agentContext).toBeNull();
  await act(async () => landed());
  expect(target()).toContain("Answering");
  // The answer itself, sent from there, lets the box follow the chat again: the edit that's still open.
  await act(async () => composer.props!.onSent!());
  expect(target()).toContain("Revising “captions” at 0:00");
});

it("answers Scarlet's question with the next message when nothing is open, until the tag is taken off the box", async () => {
  appliedEdits();
  // The only question in the project.
  data = { ...data, tasks: data.tasks.filter(t => t.state !== "waiting_for_user") };
  const base = data.tasks.find(t => t.kind !== "transcribe")!;
  const now = new Date().toISOString();
  data = { ...data, tasks: [...data.tasks, { ...base, id: "task_asking", state: "waiting_for_user" as const, createdAt: now, startedAt: now, finishedAt: undefined,
    summary: null, changeIds: [], question: "Smaller by how much?", context: { changeId: "chg_approved_2", message: "Carry on" } }] };
  useProjectStore.setState({ current: data });
  await show();
  const answer = () => buttonIn(container, "Answer")!;
  const target = () => container.querySelector(".simple-target")?.textContent;
  // With no cut or edit open, the box is already on the question, and its tag says so.
  expect(target()).toBe("Answering “" + threadWith("chg_approved_2").title + "”");
  expect(boxTag()).toBe("Answer");
  // One question waits, so the tag has no count of them.
  expect(composer.props!.targetTagNote).toBeUndefined();
  expect(useUiStore.getState().draftOwner).toBe(JSON.stringify([PRJ, threadWith("chg_approved_2").id]));
  // The conversation is whole: nothing is hidden to show the question.
  expect(turns().some(t => t.hidden)).toBe(false);
  // The tag says Answer once: the question has no Answer link of its own while the box is on it. The box stays there
  // through a message landing while the question stands.
  expect(buttonIn(container, "Answer")).toBeUndefined();
  await act(async () => composer.props!.onSent!());
  expect(target()).toContain("Answering");
  // Taking the tag off makes the next message a new edit. The line for screen readers says so, and nothing shows above the box.
  await act(async () => composer.props!.onClearTarget!());
  expect(boxTag()).toBeUndefined();
  expect(target()).toContain("Starting a new edit");
  expect(useUiStore.getState().draftOwner).toBe(JSON.stringify([PRJ, null]));
  expect(container.querySelector(".simple-target button")).toBeNull();
  // With the box aimed elsewhere, Answer is back on the question, and puts the box on it again.
  await click(answer());
  expect(boxTag()).toBe("Answer");
  expect(buttonIn(container, "Answer")).toBeUndefined();
});

it("keeps the editor's answer and a note of theirs to two lines, with the whole of it in the title", async () => {
  appliedEdits();
  const base = data.tasks.find(t => t.kind !== "transcribe")!;
  const now = new Date().toISOString();
  const ANSWER = "Smaller by about a third, and keep them clear of the speaker's face whenever the camera is close, as it is through the intro and again in the wrap.";
  const NOTE = "The captions sit too low over the lower third in the middle section, and the music swells over the last line of the wrap, which needs to land clean.";
  data = { ...data,
    tasks: [...data.tasks, { ...base, id: "task_answered", state: "running" as const, createdAt: now, startedAt: now, finishedAt: undefined, summary: null, changeIds: [], question: null,
      context: { threadId: threadWith("chg_approved_2").id, message: "Make the captions smaller." } }],
    taskEvents: { ...data.taskEvents, task_answered: [{ type: "question" as const, at: now, text: "Smaller by how much?" }, { type: "answer" as const, at: now, text: ANSWER }] },
    // A note left on the change whose words no request was sent as.
    notes: [...data.notes, { ...data.notes[0]!, id: "note_loose", changeId: "chg_approved_2", text: NOTE, voiceTranscript: undefined, replies: undefined }] };
  useProjectStore.setState({ current: data });
  // A test lays nothing out, so how many lines each folds at is read from the simple view's stylesheet: of the rules
  // that match, the most specific, and of two as specific, the later.
  const { readFileSync } = await import("node:fs");
  const css = readFileSync(`${import.meta.dirname}/../simple.css`, "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
  const foldsAt = (el: Element) => {
    let best: { lines: number; weight: number } | undefined;
    for (const [, selectors, body] of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
      const lines = /-webkit-line-clamp:\s*(\d+)/.exec(body!)?.[1];
      if (!lines) continue;
      for (const selector of selectors!.split(",").map(part => part.trim())) {
        let matches = false;
        try { matches = el.matches(selector); } catch { /* A selector this page can't read is about something else. */ }
        const weight = (selector.match(/[.#[:]/g) ?? []).length;
        if (matches && (!best || weight >= best.weight)) best = { lines: Number(lines), weight };
      }
    }
    return best?.lines;
  };
  await show();
  await act(async () => {});
  // A long message keeps to two lines everywhere (2026-11-10: an answer and a loose note showed in full, however long),
  // and a click opens the rest, as a reply does (2026-11-15: the editor had no way to read a long request once sent).
  const answer = container.querySelector<HTMLElement>(".req-say.is-yours")!;
  expect([answer.textContent, foldsAt(answer), answer.classList.contains("said")]).toEqual([ANSWER, 2, true]);
  const note = [...container.querySelectorAll<HTMLElement>(".simple-turn > .simple-msg.from-you")].find(m => m.textContent?.includes(NOTE))!;
  expect([foldsAt(note.querySelector("p")!), note.querySelector("p")!.classList.contains("said")]).toEqual([2, true]);
  for (const words of container.querySelectorAll<HTMLElement>(".unit-msg > p")) expect(words.classList.contains("said")).toBe(true);
});

it("stops aiming the message box at a request that is no longer in the project", async () => {
  appliedEdits();
  await show();
  await click(rowNamed("captions"));
  await act(async () => {});
  await click(buttonIn(editPanel()!, "Revise")!);
  expect(container.querySelector(".simple-target")?.textContent).toContain("Revising “captions” at 0:00");
  const gone = threadWith("chg_approved_2");
  expect(useUiStore.getState().draftOwner).toBe(JSON.stringify([PRJ, gone.id]));
  await event(d => ({ ...d, changes: d.changes.filter(c => !gone.changes.includes(c)), tasks: d.tasks.filter(t => !gone.tasks.includes(t)) }));
  // The box moves on to what's next, Scarlet's question in another request, not a draft kept for a request that isn't there.
  expect(container.querySelector(".simple-target")?.textContent).toContain("Answering");
  expect(useUiStore.getState().draftOwner).not.toBe(JSON.stringify([PRJ, gone.id]));
  expect(boxTag()).toBe("Answer");
});

/** Reject edit on an applied edit's card: a small × after Keep, named on hover. */
const rejectIcon = () => openHead()!.querySelector<HTMLButtonElement>('.edit-card-acts > .edit-card-reject[aria-label="Reject edit"]')!;

it("rejects one applied edit with the × after Keep, asking Scarlet to put back just that edit, and closes the card instead of moving on", async () => {
  appliedEdits();
  let sent!: () => void;
  let queued!: Task;
  const createTask = vi.fn<typeof initialStore.createTask>((projectId, body) => new Promise(resolve => {
    queued = Task.parse({ ...body, id: "task_reject", projectId, state: "queued", changeIds: [],
      createdBy: { type: "human", name: "Editor" }, createdAt: new Date().toISOString() });
    sent = () => resolve(queued);
  }));
  useProjectStore.setState({ createTask });
  await show();
  await click(rowNamed("captions"));
  await act(async () => {});
  expect(openTitle()).toBe("captions");
  expect([rejectIcon().textContent, rejectIcon().title]).toEqual(["Reject", "Reject edit (X)"]);
  await click(rejectIcon());
  // On its way: the × says so, and another press sends nothing more.
  expect([rejectIcon().disabled, rejectIcon().title]).toEqual([true, "Rejecting…"]);
  await click(rejectIcon());
  expect(createTask).toHaveBeenCalledTimes(1);
  expect(createTask).toHaveBeenCalledWith(PRJ, expect.objectContaining({
    kind: "edit", agent: "claude", model: "opus",
    instruction: "The editor rejected the edit at 0:00, “captions”. Undo the whole edit and preserve independent edits.",
    // The editor's own words for it are "Reject edit": the instruction is what Scarlet is told.
    context: expect.objectContaining({ changeId: "chg_approved_2", editIndex: 1, threadId: threadWith("chg_approved_2").id, message: "Reject edit" }),
  }));
  await act(async () => { sent(); });
  expect(vi.mocked(api.recordEditReview).mock.calls).toEqual([[PRJ, { changeId: "chg_approved_2", spot: 1, decision: "undo" }]]);
  // Rejecting closes the card and shows the timeline instead of moving to the next edit.
  expect([openTitle(), editPanel(), rejectedCard()]).toEqual([undefined, null, null]);
  expect(localStorage.getItem(`scarlet.kept-edits.v1/${PRJ}/${threadWith("chg_approved_2").id}`) ?? "").not.toContain("chg_approved_2/1");
  // ⌘Z takes the rejection back as it would a revision: the request stops, and the card goes back to the edit.
  expect(container.querySelector(".timeline-foot .timeline-undo")).toBeNull();
  const cancel = vi.spyOn(api, "cancelTask").mockResolvedValue({ task: { ...queued, state: "cancelled" } });
  await event(d => ({ ...d, tasks: [...d.tasks, queued] }));
  await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "z", metaKey: true, bubbles: true, cancelable: true })); });
  await act(async () => {});
  expect(cancel.mock.calls).toEqual([["task_reject", false, true]]);
  expect(openTitle()).toBe("captions");
  expect(container.querySelector(".timeline-foot .timeline-undo")).toBeNull();
});

it("leaves the edit the editor stepped to open when a rejection sent from the edit before lands", async () => {
  appliedEdits();
  const landing: (() => void)[] = [];
  const createTask = vi.fn(() => new Promise(resolve => { landing.push(() => resolve({ id: "task_reject" })); }));
  useProjectStore.setState({ createTask: createTask as never });
  await show();
  await click(rowNamed("music bed"));
  await act(async () => {});
  expect(openTitle()).toBe("music bed");
  await click(rejectIcon());
  // ↓ goes on to the next edit while the request is on its way. That edit's × is its own: ready, not "Rejecting…".
  await press("ArrowDown");
  expect(openTitle()).toBe("captions");
  expect([rejectIcon().disabled, rejectIcon().title]).toEqual([false, "Reject edit (X)"]);
  await act(async () => { landing[0]!(); });
  expect(openTitle()).toBe("captions");
});

/** The request's edits as the engine lists them, with "captions" a cut that took 0.4 s out. */
const withCut = (over: object = {}) => vi.spyOn(api, "threadEdits").mockImplementation(async (_project, threadId) => ({ version: data.project.head!,
  edits: threadId !== threadWith("chg_approved_2").id ? [] : [
    { changeId: "chg_approved_2", spot: 0, label: "music bed", range: { start: 0, end: 16 }, previous: [] },
    { changeId: "chg_approved_2", spot: 1, label: "captions", range: { start: 0.5, end: 3.5 }, at: 2, kind: "cut" as const, previous: [],
      beforeCut: { version: data.project.head!, removed: { start: 2, end: 2.4 } }, ...over },
    { changeId: "chg_approved_2", spot: 2, label: "wrap", range: { start: 11.5, end: 16 }, previous: [], check: CHECK, summary: SUMMARY },
  ] }));

// Supply the track's measured width before the first layout effect groups the dots.
function sizeScrubber() {
  const original = HTMLElement.prototype.getBoundingClientRect;
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    return this.matches(".review-bar-slider") ? new DOMRect(0, 0, 1600, 64) : original.call(this);
  });
}

function enableReviewBar() {
  useUiStore.setState({ showReviewBar: true });
  sizeScrubber();
}

async function pressReviewBar(clientX: number, clientY = 15) {
  const bar = container.querySelector<HTMLElement>(".review-bar-slider")!;
  bar.setPointerCapture = vi.fn();
  await act(async () => {
    for (const type of ["pointerdown", "pointerup"]) bar.dispatchEvent(new PointerEvent(type, {
      bubbles: true, isPrimary: true, pointerId: 1, pointerType: "mouse", clientX, clientY, button: 0,
    }));
  });
}

it("seeks on the full review bar without changing the detailed timeline's zoom or opening an edit in another row", async () => {
  enableReviewBar();
  appliedEdits();
  await show();
  await click(container.querySelector('[aria-label="Zoom in"]')!);
  const zoom = () => container.querySelector(".timeline-zoom-level")!.textContent;
  const before = zoom();
  expect(before).not.toBe("Fit");
  await pressReviewBar(1150, 33); // B-roll row directly below the edit at 11.5 seconds.
  expect(usePlayerStore.getState().time).toBe(11.5);
  expect(zoom()).toBe(before);
  expect(editPanel()).toBeNull();
});

it("opens a red cut on the review bar, keeps just that cut on its card, and restores its dot on undo", async () => {
  enableReviewBar();
  withCut();
  const keep = vi.spyOn(api, "keepEdits").mockResolvedValue(undefined);
  vi.spyOn(api, "unkeepEdits").mockResolvedValue(undefined);
  await show();
  const bar = () => container.querySelector<HTMLElement>('[aria-label="Review bar"]')!;
  expect(bar().querySelectorAll('.review-bar-dot[data-kind="edit"]')).toHaveLength(2);
  expect(bar().querySelectorAll('.review-bar-dot[data-kind="cut"]')).toHaveLength(1);
  expect(bar().querySelector("button")).toBeNull();
  expect(container.querySelector(".timeline-slider")).toBeTruthy();
  await pressReviewBar(200);
  expect(editPanel()).toBeTruthy();
  expect(bar().querySelector('.review-bar-dot[data-kind="cut"]')).toBeTruthy();
  // The same edit opened from Done has no Keep. A restart must remember the red mark.
  await reopen(bookmark());
  expect(usePlayerStore.getState().playing).toBe(false);
  expect(editPanel()?.querySelector('[data-key="K"]')).toBeTruthy();
  await click(editPanel()!.querySelector('[data-key="K"]')!);
  expect(keep).toHaveBeenCalledWith(PRJ, expect.objectContaining({ edits: [expect.objectContaining({ changeId: "chg_approved_2", spot: 1 })] }));
  expect(bar().querySelector('.review-bar-dot[data-kind="cut"]')).toBeNull();
  expect(bar().querySelectorAll('.review-bar-dot[data-kind="edit"]')).toHaveLength(2);
  await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "z", metaKey: true, bubbles: true })); });
  expect(bar().querySelector('.review-bar-dot[data-kind="cut"]')).toBeTruthy();
  expect(editPanel()?.querySelector('[data-key="K"]')).toBeTruthy();
});

it("restores the selected part of a review bar decision only while that part still exists", async () => {
  enableReviewBar();
  withCut({ affected: [{ kind: "cut", start: 2, end: 2 }, { kind: "cut", start: 5, end: 5 }] });
  await show();
  await pressReviewBar(500);
  const saved = bookmark();
  const selection = () => new URLSearchParams(bookmark().split("?")[1]).get("open");
  expect(selection()).toMatch(/:bar:5:5$/);
  await reopen(saved);
  expect(selection()).toMatch(/:bar:5:5$/);
  expect(editPanel()?.querySelector('[data-key="K"]')).toBeTruthy();
  await reopen(saved.replace(/%3A5%3A5/, "%3A8%3A8"));
  expect(selection()).toMatch(/:bar$/);
});

it("keeps the review bar red for a tool Keep but clears it for an editor Keep", async () => {
  enableReviewBar();
  markers();
  const threadId = threadWith("chg_approved_2").id;
  const at = "2026-12-10T00:00:00Z";
  data = { ...data, changes: data.changes.map(c => c.id === "chg_approved_2" ? { ...c, kept: [
    { threadId, at, spot: 0, automatic: true as const }, { threadId, at, spot: 1 },
  ] } : c) };
  useProjectStore.setState({ current: data });
  vi.spyOn(api, "keepEdits").mockResolvedValue(undefined);
  await show();
  const dots = () => [...container.querySelectorAll<HTMLElement>(".review-bar-dot")].map(e => e.style.left);
  expect(dots()).toHaveLength(2);
  expect(parseFloat(dots()[0]!)).toBeLessThanOrEqual(3);
  await act(async () => { keepEdits(PRJ, threadId, [{ changeId: "chg_approved_2", spot: 0 }]); });
  expect(dots()).toEqual(["1150px"]);
});

it("keeps a full-video scrubber at every zoom when the review rows are off", async () => {
  sizeScrubber();
  appliedEdits();
  await show();
  const basic = () => container.querySelector('[aria-label="Full video scrubber"]');
  expect(basic()).toBeTruthy();
  expect(container.querySelector(".review-bar-dot, .review-bar-scale")).toBeNull();
  await click(container.querySelector('[aria-label="Zoom in"]')!);
  const zoom = () => container.querySelector(".timeline-zoom-level")!.textContent;
  const before = zoom();
  expect(before).not.toBe("Fit");
  await pressReviewBar(1150, 2);
  expect(usePlayerStore.getState().time).toBe(11.5);
  expect(zoom()).toBe(before);
  expect(editPanel()).toBeNull();
  await act(async () => useUiStore.getState().setShowReviewBar(true));
  expect(basic()).toBeNull();
  expect(container.querySelectorAll(".watch-viewport > .review-bar .review-bar-dot")).toHaveLength(3);
  expect(container.querySelector(".timeline-panel .review-bar")).toBeNull();
  await act(async () => useUiStore.getState().setShowReviewBar(false));
  expect(basic()?.getAttribute("aria-valuenow")).toBe("11.5");
  expect(container.querySelector(".review-bar-dot, .review-bar-scale")).toBeNull();
  expect(zoom()).toBe(before);
});

/** The video moves on to the version a rejection made, as the engine's answer does. */
const landVersion = (version: string) => {
  const cur = useProjectStore.getState().current!;
  data = { ...cur, project: { ...cur.project, head: version }, timeline: cur.timeline && { ...cur.timeline, version } };
  useProjectStore.setState({ current: data });
};
/** The card of a rejected edit opened again from its row: its note and Rejected, with nothing to decide. */
const rejectedCard = () => container.querySelector<HTMLElement>('.cut-transport > .edit-card[aria-label="Rejected edit"]');
const rejectedSays = () => rejectedCard() && [rejectedCard()!.querySelector(".edit-card-length")!.textContent, rejectedCard()!.querySelectorAll("button").length];

it("puts a rejected cut back on the engine at once, shows the timeline without it, and ⌘Z takes that version out", async () => {
  appliedEdits();
  const listed = withCut();
  const head = data.project.head;
  const createTask = vi.fn();
  // The video without the cut lands with the engine's answer: its list has the cut as a rejected row.
  let rejectedList: ReturnType<typeof withCut> | undefined;
  const rejectEdits = vi.fn(async () => {
    listed.mockRestore();
    rejectedList = withCut({ rejected: true, beforeCut: undefined, at: undefined, kind: "restore" as const, range: { start: 2, end: 2.4 } });
    landVersion("ver_back");
    return "ver_back";
  });
  // Taken back, the video with the cut lands again, a moment after the press.
  let undone!: () => void;
  const historyEdit = vi.fn(() => new Promise<void>(resolve => {
    undone = () => { rejectedList?.mockRestore(); withCut(); landVersion("ver_undone"); resolve(); };
  }));
  useProjectStore.setState({ createTask, rejectEdits: rejectEdits as never, historyEdit });
  await show();
  await click(rowNamed("captions"));
  await act(async () => {});
  await click(rejectIcon());
  await act(async () => {});
  expect(rejectEdits.mock.calls).toEqual([[threadWith("chg_approved_2").id, head, [{ changeId: "chg_approved_2", spot: 1, label: "captions", range: { start: 0.5, end: 3.5 }, at: 2,
    before: { version: head, removed: { start: 2, end: 2.4 } } }]]]);
  expect(createTask).not.toHaveBeenCalled();
  expect(vi.mocked(api.recordEditReview).mock.calls).toEqual([[PRJ, { changeId: "chg_approved_2", spot: 1, decision: "undo" }]]);
  // Rejecting closes the card and shows the working timeline without that edit (no next edit opened, no Rejected card or band).
  expect([openTitle(), editPanel(), rejectedCard(), container.querySelector(".simple-timeline-band, .simple-timeline-cut")])
    .toEqual([undefined, null, null, null]);
  expect(container.querySelector(".timeline-foot .timeline-undo")).toBeNull();
  await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "z", metaKey: true, bubbles: true, cancelable: true })); });
  await act(async () => {});
  expect(historyEdit.mock.calls).toEqual([["ver_back", "revert"]]);
  // The press shows on the picture at once, before the engine has answered.
  const notice = () => container.querySelector<HTMLElement>(".undo-notice");
  expect([notice()?.dataset.phase, notice()?.textContent]).toEqual(["undoing", "Undoing reject…· Cut at 0:02"]);
  await act(async () => { undone(); });
  await act(async () => {});
  await act(async () => {});
  // The cut is back on its card, lit for a moment, and the picture says the undo is done. Nothing in the timeline's row.
  expect([openTitle(), rejectedCard(), editPanel()?.classList.contains("is-restored")]).toEqual(["captions", null, true]);
  expect([notice()?.dataset.phase, notice()?.textContent]).toEqual(["done", "Undid reject· Cut at 0:02"]);
  expect(container.querySelector(".timeline-foot .timeline-undo")).toBeNull();
});

it("closes the card to show the timeline without the rejected edit even when the new timeline lands first, and still opens a rejected row from Done", async () => {
  appliedEdits();
  const head = data.project.head!;
  const editsAt = (rejectedSpots: number[]) => vi.spyOn(api, "threadEdits").mockImplementation(async (_project, threadId) => ({
    version: data.project.head!,
    edits: threadId !== threadWith("chg_approved_2").id ? [] : [
      { changeId: "chg_approved_2", spot: 0, label: "music bed", range: { start: 0, end: 16 }, previous: [],
        ...(rejectedSpots.includes(0) ? { rejected: true as const } : {}) },
      { changeId: "chg_approved_2", spot: 1, label: "captions", previous: [],
        ...(rejectedSpots.includes(1)
          ? { rejected: true as const, kind: "restore" as const, range: { start: 2, end: 2.4 } }
          : { range: { start: 0.5, end: 3.5 }, at: 2, kind: "cut" as const, beforeCut: { version: head, removed: { start: 2, end: 2.4 } } }) },
      { changeId: "chg_approved_2", spot: 2, label: "wrap", range: { start: 11.5, end: 16 }, previous: [], check: CHECK, summary: SUMMARY,
        ...(rejectedSpots.includes(2) ? { rejected: true as const } : {}) },
    ],
  }));
  let listed = editsAt([]);
  const rejectedSpots: number[] = [];
  let n = 0;
  const rejectEdits = vi.fn(async (_t: string, _h: string, edits: { spot: number }[]) => {
    rejectedSpots.push(...edits.map(e => e.spot));
    listed.mockRestore();
    listed = editsAt([...rejectedSpots]);
    const ver = `ver_back_${++n}`;
    landVersion(ver);
    return ver;
  });
  useProjectStore.setState({ createTask: vi.fn(), rejectEdits: rejectEdits as never });
  await show();
  // Rejecting the first safe edit ("music bed") closes the card to show the timeline without it.
  await click(rowNamed("music bed"));
  await act(async () => {});
  await click(rejectIcon());
  await act(async () => {});
  expect([openTitle(), editPanel(), rejectedCard(), container.querySelector(".simple-timeline-band, .simple-timeline-cut")])
    .toEqual([undefined, null, null, null]);
  // Opening and rejecting "captions" also closes the card to show the timeline without it.
  await click(rowNamed("captions"));
  await act(async () => {});
  await click(rejectIcon());
  await act(async () => {});
  expect([openTitle(), editPanel(), rejectedCard(), container.querySelector(".simple-timeline-band, .simple-timeline-cut")])
    .toEqual([undefined, null, null, null]);
  // Opening and rejecting the final edit ("wrap") closes the card as well.
  await click(rowNamed("wrap"));
  await act(async () => {});
  await click(rejectIcon());
  await act(async () => {});
  expect([openTitle(), editPanel(), rejectedCard()]).toEqual([undefined, null, null]);
  // Opening a rejected row from Done still shows its Rejected card and closes on Esc.
  await showPart("Done");
  await click(rowNamed("captions"));
  await act(async () => {});
  expect([rejectedSays(), container.querySelector(".simple-timeline-band, .simple-timeline-cut")?.textContent]).toEqual([["Rejected", 0], "Rejected"]);
  await press("Escape");
  expect(rejectedCard()).toBeNull();
});

it("leaves the edit the editor stepped to open if they move on before an engine rejection finishes", async () => {
  appliedEdits();
  withCut();
  let finish!: (version: string) => void;
  const rejectEdits = vi.fn(() => new Promise<string>(resolve => { finish = resolve; }));
  useProjectStore.setState({ createTask: vi.fn(), rejectEdits: rejectEdits as never });
  await show();
  await click(rowNamed("captions"));
  await act(async () => {});
  await click(rejectIcon());
  await press("ArrowUp");
  expect(openTitle()).toBe("music bed");
  await act(async () => { landVersion("ver_back"); finish("ver_back"); });
  await act(async () => {});
  expect([openTitle(), rejectedCard()]).toEqual(["music bed", null]);
});

it("rejects just the edit a moment's card is named for, closes the card to show the timeline without it, and keeps what is left of the moment together", async () => {
  const later = passWithMoment(false);
  const before = later.lists[later.earlier] as { changeId: string; spot: number; label: string }[];
  const rejectEdits = vi.fn(async () => {
    later.lists[later.earlier] = before.map(e => e.spot === 4 ? { ...e, rejected: true } : e);
    landVersion("ver_back");
    return "ver_back";
  });
  useProjectStore.setState({ createTask: vi.fn(), rejectEdits: rejectEdits as never });
  await show();
  await act(async () => {});
  await act(async () => {});
  await click(listRows()[1]!);
  await act(async () => {});
  expect([openPassRow(), editPanel()?.querySelector(".edit-card-length")?.textContent]).toEqual(["Cube inset", "3 edits"]);
  await click(rejectIcon());
  await act(async () => {});
  // One × is one edit: the one the card was named for, not the three of its moment.
  expect(rejectEdits.mock.calls.map(call => (call as unknown as [string, string, { spot: number; label: string }[]])[2].map(e => [e.spot, e.label]))).toEqual([[[4, "Cube inset"]]]);
  // The card closes to show the timeline without it, and the two that are left stay together as one moment row.
  expect([openPassRow(), editPanel(), rejectedCard()]).toEqual([undefined, null, null]);
  expect(listRows().map(row => [rowText(row), row.querySelector(".simple-pass-more")?.textContent ?? "", row.matches(".is-rejected")]))
    .toEqual([["captions", "", false], ["Cube reveal", "+ zoom", false], ["Cube inset", "", true], ["wrap", "", false]]);
});

it("asks Scarlet to put a rejected cut back when the engine can't", async () => {
  appliedEdits();
  withCut();
  const createTask = vi.fn().mockResolvedValue({ id: "task_reject" });
  const rejectEdits = vi.fn().mockRejectedValue(new ScarletApiError(409, "needs_scarlet", "This edit can’t be put back as it was."));
  useProjectStore.setState({ createTask, rejectEdits });
  await show();
  await click(rowNamed("captions"));
  await act(async () => {});
  await click(rejectIcon());
  await act(async () => {});
  expect(rejectEdits).toHaveBeenCalledTimes(1);
  expect(createTask).toHaveBeenCalledWith(PRJ, expect.objectContaining({ context: expect.objectContaining({ changeId: "chg_approved_2", editIndex: 1, message: "Reject edit" }) }));
});

/** A request's list as the engine has it once "captions" was rejected: the put-back's row stands where the edit was. */
const captionsRejected = (live: { spot: number; label: string; range: { start: number; end: number } }[]) =>
  vi.spyOn(api, "threadEdits").mockImplementation(async (_project, threadId) => ({ version: data.project.head!,
    edits: threadId !== threadWith("chg_approved_2").id ? [] : [
      ...live.map(e => ({ changeId: "chg_approved_2", previous: [], ...e })),
      { changeId: "chg_back", spot: 0, label: "captions", range: { start: 0, end: 2.4 }, previous: [{ changeId: "chg_approved_2", spot: 1 }], rejected: true as const },
    ].sort((a, b) => a.range.start - b.range.start) }));

it("keeps the × row of a request's only edit once it is rejected, under Scarlet's line, with no tab and a press that shows it again", async () => {
  captionsRejected([]);
  await showFolded();
  await act(async () => {});
  const turn = turnFor("chg_approved_2");
  const rows = () => [...editsColumn().querySelectorAll<HTMLButtonElement>(`.simple-pass-list > li > button${NO_REQUEST}`)];
  // The same row a rejected edit has anywhere else: a ×, its words and Rejected. Nothing says the request made an edit,
  // and there is no link or tab over the one row.
  expect(rows().map(row => [row.matches(".is-rejected"), columnWords(row),
    rowDetail(row), row.disabled])).toEqual([[true, "captions", "Rejected", false]]);
  expect([turn.querySelector(".simple-made"), editsColumn().querySelector(".simple-review-tabs"), turn.querySelector(".simple-pass-toggle"), editsColumn().querySelector(".simple-pass-need")]).toEqual([null, null, null, null]);
  // A press shows it again, as any rejected row does, and Esc closes it. The row stays.
  await click(rows()[0]!);
  await act(async () => {});
  expect([rows()[0]!.getAttribute("aria-current"), rejectedSays(), container.querySelector(".simple-timeline-band, .simple-timeline-cut")?.textContent]).toEqual(["true", ["Rejected", 0], "Rejected"]);
  await press("Escape");
  expect([rejectedCard(), rows().length]).toEqual([null, 1]);
});

it("keeps the × row of a pass's only edit once it is rejected, with no count of cuts and no tab", async () => {
  const { lists } = appliedPass(false);
  lists[threadWith("chg_approved_2").id] = [{ changeId: "chg_back", spot: 0, label: "captions", range: { start: 0, end: 2.4 }, previous: [{ changeId: "chg_approved_2", spot: 1 }], rejected: true }];
  await showFolded();
  await act(async () => {});
  const pass = turnFor("chg_approved_2").querySelector<HTMLElement>(".simple-pass")!;
  const rows = () => [...editsColumn().querySelectorAll<HTMLButtonElement>(".simple-pass-list > li > button")];
  expect(rows().map(row => [row.matches(".is-rejected"), columnWords(row), rowDetail(row), row.disabled]))
    .toEqual([[true, "captions", "Rejected", false]]);
  expect([pass.querySelector(".simple-made"), editsColumn().querySelector(".simple-review-tabs"), pass.querySelector(".simple-pass-toggle")]).toEqual([null, null, null]);
  await click(rows()[0]!);
  await act(async () => {});
  expect([rows()[0]!.getAttribute("aria-current"), rejectedSays()]).toEqual(["true", ["Rejected", 0]]);
});

it("says on the edit's card why Reject edit couldn't be sent, and leaves the edit open", async () => {
  appliedEdits();
  const createTask = vi.fn().mockRejectedValueOnce(new Error("Scarlet can’t take requests right now.")).mockResolvedValue({ id: "task_reject" });
  useProjectStore.setState({ createTask });
  await show();
  await click(rowNamed("wrap"));
  await act(async () => {});
  await click(rejectIcon());
  expect(createTask).toHaveBeenCalledTimes(1);
  expect(openTitle()).toBe("wrap");
  expect(buttonIn(editPanel()!, "Keep")).not.toBeUndefined();
  expect(openHead()!.querySelector('.edit-card-acts .simple-error[role="alert"]')?.textContent).toBe("Scarlet can’t take requests right now.");
  expect([rejectIcon().disabled, rejectIcon().title]).toEqual([false, "Reject edit (X)"]);
  expect(api.recordEditReview).not.toHaveBeenCalled();
});

it("omits the Graphic pill on a graphic's card while keeping Revise, Keep and Reject edit", async () => {
  appliedEdits();
  // The engine says the second edit laid a graphic over the picture.
  vi.mocked(api.threadEdits).mockImplementation(async (_project, threadId) => ({ version: data.project.head!,
    edits: threadId !== threadWith("chg_approved_2").id ? [] : [
      { changeId: "chg_approved_2", spot: 0, label: "music bed", range: { start: 0, end: 16 }, previous: [] },
      { changeId: "chg_approved_2", spot: 1, label: "Lower third: Daniel", range: { start: 0.2, end: 2.4 }, previous: [], kind: "graphic" as const,
        check: "Check placement.", summary: "Added a lower third naming Daniel as he first speaks." },
    ] }));
  const createTask = vi.fn();
  useProjectStore.setState({ createTask });
  await show();
  await click(rowNamed("Lower third: Daniel"));
  await act(async () => {});
  const panel = editPanel()!;
  expect(panel.querySelector(".edit-card-length")).toBeNull();
  expect([...panel.querySelectorAll(".edit-card-acts button")].map(b => [b.textContent, b.getAttribute("aria-label"), b.getAttribute("aria-keyshortcuts"), b.getAttribute("title")]))
    .toEqual([["Revise", null, "R", "Revise (R)"], ["Keep", null, "K", "Keep (K)"], ["Reject", "Reject edit", "X", "Reject edit (X)"]]);
  // T is no key of the card's.
  await press("t");
  expect(createTask).not.toHaveBeenCalled();
});

it.each(["list", "review bar"])("plays and replays each warning from one Review line after opening from the %s", async from => {
  if (from === "review bar") enableReviewBar();
  else vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockImplementation(function (this: HTMLElement) {
    return this.classList.contains("watch-monitor") ? 992 : 0;
  });
  const changeId = "chg_approved_2";
  data = { ...data, changes: data.changes.filter(c => c.id === changeId), tasks: [], notes: [] };
  useProjectStore.setState({ current: data });
  vi.mocked(api.threadEdits).mockResolvedValue({ version: data.project.head!, edits: [
    { changeId, spot: 0, label: "Joint statement", range: { start: 0, end: 16 }, previous: [], kind: "graphic" as const,
      affected: [{ start: 4, end: 5, kind: "graphic" }, { start: 11, end: 12, kind: "graphic" }],
      check: "Three issues to check.", reason: "Added graphic.", reviewRange: { start: 4, end: 5 },
      checks: [
        { check: "First overlap at 0:04", reviewSays: "First overlap", reviewRange: { start: 4, end: 5 } },
        { check: "Small text at 0:11", reviewSays: "Small text", reviewRange: { start: 11, end: 12 } },
        { check: "Check the name throughout." },
      ] },
  ] });
  await showFolded();
  if (from === "list") await openWaiting();
  else await pressReviewBar(400);
  const panel = editPanel()!;
  expect(panel.querySelector(".edit-card-length")).toBeNull();
  expect(panel.querySelector(".edit-card-heading .edit-card-what")?.textContent).toBe("Joint statement");
  expect(panel.querySelector(".edit-card-heading .edit-card-check-time")).not.toBeNull();
  expect(panel.querySelector("[role=combobox]")).toBeNull();
  expect(panel.textContent).not.toContain("1 of 3");
  if (from === "list") {
    expect(panel.closest<HTMLElement>(".cut-preview")!.style.getPropertyValue("--review-picture-width")).toBe("992px");
  }
  const transport = from === "list" ? container.querySelector(".watch-monitor .player-review-host") : panel;
  expect(transport?.querySelector('button[aria-label="Before"]')).toBeTruthy();
  expect(container.querySelectorAll('button[aria-label="Before"]')).toHaveLength(1);
  const body = () => panel.querySelector(".edit-card-check-body")?.textContent;
  const time = () => panel.querySelector<HTMLButtonElement>("button.edit-card-check-time")!;
  expect([body(), time().textContent]).toEqual(["First overlap", "0:04 – 0:05"]);
  const previews = vi.spyOn(player, "previewRange");
  const summary = panel.querySelector<HTMLElement>(".edit-card-check-body")!;
  await click(summary);
  const full = document.querySelector<HTMLElement>(".edit-card-full-note")!;
  const cues = [...full.querySelectorAll(".edit-card-full-cue")];
  expect(cues.map(el => el.querySelector("button")?.textContent)).toEqual(["0:04 – 0:05", "0:11 – 0:12", undefined]);
  expect(cues[2]!.textContent).toBe("Check the name throughout.");
  expect(previews).not.toHaveBeenCalled();
  if (from === "list" && process.platform === "darwin") {
    const { checkEditCardLayout } = await import("../../test/editCardLayout");
    checkEditCardLayout(panel.outerHTML, full.outerHTML);
  }
  await click(cues[1]!.querySelector("button")!);
  expect(document.querySelector(".edit-card-full-note")).toBeNull();
  expect([body(), time().textContent]).toEqual(["Small text", "0:11 – 0:12"]);
  expect(previews).toHaveBeenLastCalledWith({ start: 9, end: 15 }, expect.any(Number), undefined, false);
  previews.mockClear();
  await click(time());
  expect(previews).toHaveBeenLastCalledWith({ start: 9, end: 15 }, expect.any(Number), undefined, false);
  // An untimed note is still readable and doesn't play the previous warning again.
  previews.mockClear();
  await click(summary);
  expect(document.querySelector(".edit-card-full-note")?.textContent).toContain("Check the name throughout.");
  await act(async () => {
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
  });
  expect(document.querySelector(".edit-card-full-note")).toBeNull();
  expect([body(), time().textContent]).toEqual(["Small text", "0:11 – 0:12"]);
  expect(previews).not.toHaveBeenCalled();
}, process.platform === "darwin" ? 65_000 : undefined);

it("opens where a captured graphic came from behind the card's source icon, folded again on the next edit, with no kind pill", async () => {
  appliedEdits();
  // Scarlet laid a page it captured over the picture, and said where the page came from.
  const url = "https://theledger.example/2026/11/everyone-is-building-agents";
  const article = { ...data.media[0]!, id: "med_article", kind: "image" as const, name: "ledger.png", transcriptId: undefined, duration: undefined,
    source: { url, capturedAt: "2026-11-21T12:00:00.000Z", capture: "sources/ledger.png", region: { left: 0, top: 0, right: 1, bottom: 0.6 } } };
  const head = data.timeline!;
  const laid = { ...makeTrack("video", "B-roll", "v2"), clips: [makeMediaClip("med_article", 0, 3.5, 3, { id: "clip_article" })] };
  const tracks = [...head.tracks];
  tracks.splice(tracks.findIndex(t => t.kind === "video") + 1, 0, laid);
  data = { ...data, media: [...data.media, article], timeline: { ...head, tracks } };
  useProjectStore.setState({ current: data });
  vi.mocked(api.threadEdits).mockImplementation(async (_project, threadId) => ({ version: data.project.head!,
    edits: threadId !== threadWith("chg_approved_2").id ? [] : [
      { changeId: "chg_approved_2", spot: 0, label: "music bed", range: { start: 0, end: 16 }, previous: [] },
      { changeId: "chg_approved_2", spot: 1, label: "The Ledger’s article", range: { start: 3, end: 6.5 }, previous: [], kind: "graphic" as const,
        summary: "Laid The Ledger’s article over “everyone is building an agent”." },
      { changeId: "chg_approved_2", spot: 2, label: "wrap", range: { start: 11.5, end: 16 }, previous: [], kind: "overlay" as const },
    ] }));
  const opened = vi.spyOn(desktop, "openUrl").mockResolvedValue(undefined);
  await show();
  await click(editRows()[1]!);
  await act(async () => {});
  const panel = editPanel()!;
  expect(panel.querySelector(".edit-card-length")).toBeNull();
  // Its icon sits where a cut's transcript icon does, after Before/After, named on hover.
  const sourceIcon = () => panel.querySelector<HTMLButtonElement>(".edit-card-side .edit-card-source");
  expect([...panel.querySelectorAll(".edit-card-side button")].map(b => b.getAttribute("aria-label"))).toEqual(["Before", "Show source"]);
  expect(panel.querySelector(".edit-source")).toBeNull();
  await click(sourceIcon()!);
  // The page as captured, with the part in the video lit, its address and when it was captured, between the note and
  // the controls, where a cut's passage opens.
  const row = panel.querySelector(".edit-card > .edit-source")!;
  expect(row.nextElementSibling?.classList.contains("edit-card-controls")).toBe(true);
  expect([sourceIcon()!.getAttribute("aria-label"), sourceIcon()!.getAttribute("aria-expanded")]).toEqual(["Hide source", "true"]);
  expect(row.querySelector("img")!.getAttribute("src")).toContain("/media/med_article/source-capture");
  expect((row.querySelector(".edit-source-capture i") as HTMLElement).style.height).toBe("60%");
  expect(row.querySelector(".edit-source-url")!.textContent).toBe(url);
  expect(row.querySelector(".edit-source-said")!.textContent).toBe("Captured Nov 21, 2026. The lit part is what’s in the video.");
  // The address opens the page.
  await click(row.querySelector(".edit-source-url")!);
  expect(opened).toHaveBeenCalledWith(url);
  // A clip of a video on the web says which part of that video it is, beside a picture from the clip.
  const clipOf = { ...article, kind: "video" as const, name: "demo.mp4", duration: 6.5,
    source: { url: "https://www.youtube.com/watch?v=agents", capturedAt: "2026-11-23T12:00:00.000Z", capture: "sources/demo.jpg", clip: { start: 31, end: 37.5 } } };
  await act(async () => useProjectStore.setState({ current: { ...data, media: data.media.map(m => m.id === article.id ? clipOf : m) } }));
  expect([row.querySelector(".edit-source-capture i"), row.querySelector(".edit-source-url")!.textContent, row.querySelector(".edit-source-said")!.textContent])
    .toEqual([null, "https://www.youtube.com/watch?v=agents", "Captured Nov 23, 2026. Taken from 0:31 – 0:37."]);
  await act(async () => useProjectStore.setState({ current: data }));
  // The next edit laid nothing from the web: no icon, and the row is folded.
  await press("ArrowDown");
  expect(openTitle()).toBe("wrap");
  expect([editPanel()!.querySelector(".edit-card-length"), editPanel()!.querySelector(".edit-card-source"), editPanel()!.querySelector(".edit-source")])
    .toEqual([null, null, null]);
  await press("ArrowUp");
  expect([openTitle(), editPanel()!.querySelector(".edit-source"), sourceIcon()?.getAttribute("aria-expanded")]).toEqual(["The Ledger’s article", null, "false"]);
});

it("shows Add and Reject on a pending to-do and puts Revise and Done in its menu", async () => {
  appliedEdits();
  vi.mocked(api.threadEdits).mockImplementation(async (_project, threadId) => ({ version: data.project.head!,
    edits: threadId !== threadWith("chg_approved_2").id ? [] : [
      { changeId: "chg_approved_2", spot: 0, label: "music bed", range: { start: 0, end: 16 }, previous: [] },
      { changeId: "chg_approved_2", spot: 1, label: "Boat comparison footage", at: 9.2, range: { start: 7.7, end: 10.7 }, previous: [], kind: "other" as const,
        marker: true as const, check: "Add the other boat renders", summary: "Marked “throw it on the screen now” where the boat comparison belongs." },
    ] }));
  const createTask = vi.fn();
  useProjectStore.setState({ createTask });
  const timeline = vi.spyOn(api, "timeline").mockImplementation(async (_, version = "head") => ({ timeline: { ...data.timeline!, version } }));
  await show();
  await click(rowNamed("Boat comparison footage"));
  await act(async () => {});
  const panel = editPanel()!;
  expect(panel.querySelector(".edit-card-title")?.textContent)
    .toBe("Add the other boat renders. Marked “throw it on the screen now” where the boat comparison belongs.");
  expect([...panel.querySelectorAll(".edit-card-label")].map(el => el.textContent)).toEqual(["To do"]);
  // With no Before to show, the version before it isn't read.
  const earlier = data.changes.find(c => c.id === "chg_approved_2")!.fromVersion;
  expect(timeline.mock.calls.filter(([, version]) => version === earlier)).toEqual([]);
  expect(panel.querySelector(".edit-card-length")).toBeNull();
  // Nothing in the video changed there, so there's no Before to play and nothing to keep.
  expect(panel.querySelector(".review-compare, .edit-card-before")).toBeNull();
  const actions = panel.querySelectorAll<HTMLButtonElement>(".edit-card-acts button");
  expect([...actions].map(b => b.getAttribute("aria-label") ?? b.textContent))
    .toEqual(["Add", "Reject edit", "More to-do actions"]);
  const more = actions[2]!;
  const menu = () => document.querySelector('[role="menu"][aria-label="More to-do actions"]');
  expect(menu()).toBeNull();
  await click(more);
  expect([...menu()!.querySelectorAll('[role="menuitem"]')].map(b => [b.firstChild?.textContent, b.getAttribute("aria-keyshortcuts")]))
    .toEqual([["Revise", "R"], ["Done", "D"]]);
  await press("Escape");
  expect(menu()).toBeNull();
  expect(editPanel()).toBe(panel);
  expect(document.activeElement).toBe(more);
  await click(more);
  const beforeMenuRevise = useUiStore.getState().composerFocus;
  await click(menu()!.querySelector('[data-log-control="revise-edit"]')!);
  expect(menu()).toBeNull();
  expect(useUiStore.getState().composerFocus).not.toBe(beforeMenuRevise);
  expect(useUiStore.getState().agentContext).toMatchObject({ changeId: "chg_approved_2", editIndex: 1 });
  // There is no Later or Keep: L and K record nothing.
  await press("l");
  await press("k");
  await act(async () => {});
  expect(localStorage.getItem(`scarlet.kept-edits.v1/${PRJ}/${threadWith("chg_approved_2").id}`) ?? "").not.toContain("chg_approved_2/1");
  expect(editPanel()).not.toBeNull();
  // Revise (R) aims the message box at the to-do, so what's typed next changes what it proposes. Nothing is sent yet.
  const focusBefore = useUiStore.getState().composerFocus;
  await press("r");
  expect(useUiStore.getState().composerFocus).not.toBe(focusBefore);
  expect(useUiStore.getState().agentContext).toMatchObject({ changeId: "chg_approved_2" });
  expect(createTask).not.toHaveBeenCalled();
});

it("keeps a linked sponsor reminder actionable at its own position inside a single review decision", async () => {
  appliedEdits();
  const changeId = "chg_approved_2";
  const todo = { changeId, spot: 1, label: "Sponsor spot", text: "Insert the approved sponsor clip", range: { start: 9, end: 9 } };
  vi.mocked(api.threadEdits).mockImplementation(async (_project, threadId) => ({ version: data.project.head!,
    edits: threadId !== threadWith(changeId).id ? [] : [
      { changeId, spot: 0, label: "Sponsor intro + Sponsor spot", range: { start: 4, end: 9 }, previous: [], check: todo.text,
        decision: { members: [{ changeId, spot: 0 }, { changeId, spot: 1 }], todo } },
    ] }));
  const createTask = vi.fn().mockResolvedValue({ id: "task_add_sponsor" });
  useProjectStore.setState({ createTask });
  await show();
  await click(rowNamed("Sponsor intro + Sponsor spot"));
  await act(async () => {});
  expect([...editPanel()!.querySelectorAll(".edit-card-acts button")].map(b => b.textContent)).toEqual(["Add", "Revise", "Keep", "Reject"]);
  await click(buttonIn(editPanel()!, "Add")!);
  expect(createTask).toHaveBeenCalledWith(PRJ, expect.objectContaining({
    instruction: expect.stringContaining(todo.text), context: expect.objectContaining({ changeId, editIndex: 1, time: 9, end: 9 }),
  }));
});

it.each(["shortcut", "menu"])("marks a to-do Done from the %s without a request or rejection and lets ⌘Z take it back", async method => {
  appliedEdits();
  vi.mocked(api.threadEdits).mockImplementation(async (_project, threadId) => ({ version: data.project.head!,
    edits: threadId !== threadWith("chg_approved_2").id ? [] : [
      { changeId: "chg_approved_2", spot: 0, label: "music bed", range: { start: 0, end: 16 }, previous: [] },
      { changeId: "chg_approved_2", spot: 1, label: "Boat comparison footage", at: 9.2, range: { start: 7.7, end: 10.7 }, previous: [], kind: "other" as const,
        marker: true as const, check: "Add the other boat renders", todo: "Add the other boat renders" },
    ] }));
  const rejectEdits = vi.fn(async (..._request: unknown[]) => "ver_back");
  const createTask = vi.fn();
  useProjectStore.setState({ createTask, rejectEdits: rejectEdits as never });
  const keepSpy = vi.spyOn(api, "keepEdits").mockResolvedValue(undefined);
  await show();
  await click(rowNamed("Boat comparison footage"));
  await act(async () => {});
  const kept = () => localStorage.getItem(`scarlet.kept-edits.v1/${PRJ}/${threadWith("chg_approved_2").id}`) ?? "";
  if (method === "menu") {
    await click(editPanel()!.querySelector('[aria-label="More to-do actions"]')!);
    await click(document.querySelector('[role="menuitem"][data-log-control="mark-done"]')!);
    expect(document.querySelector('[role="menu"][aria-label="More to-do actions"]')).toBeNull();
  } else await press("d");
  await act(async () => {});
  // It is kept, as a Keep is, and nothing is sent or rejected: the to-do was a good call the editor has in hand.
  expect(kept()).toContain("chg_approved_2/1");
  expect(keepSpy).toHaveBeenCalled();
  expect(rejectEdits).not.toHaveBeenCalled();
  expect(createTask).not.toHaveBeenCalled();
  expect(openTitle()).not.toBe("Boat comparison footage");
  // ⌘Z takes the Done back, and the to-do waits on the editor again.
  await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "z", metaKey: true, bubbles: true, cancelable: true })); });
  await act(async () => {});
  expect(kept()).not.toContain("chg_approved_2/1");
});

it("rejects a to-do with its ×: the engine takes its marker off with no request to Scarlet, and closes the card to show the timeline without it", async () => {
  appliedEdits();
  vi.mocked(api.threadEdits).mockImplementation(async (_project, threadId) => ({ version: data.project.head!,
    edits: threadId !== threadWith("chg_approved_2").id ? [] : [
      { changeId: "chg_approved_2", spot: 0, label: "music bed", range: { start: 0, end: 16 }, previous: [] },
      { changeId: "chg_approved_2", spot: 1, label: "Boat comparison footage", at: 9.2, range: { start: 7.7, end: 10.7 }, previous: [], kind: "other" as const,
        marker: true as const, check: "Add the other boat renders", todo: "Add the other boat renders" },
    ] }));
  const head = data.project.head!;
  const rejectEdits = vi.fn(async (..._request: unknown[]) => "ver_back");
  const createTask = vi.fn();
  useProjectStore.setState({ createTask, rejectEdits: rejectEdits as never });
  await show();
  await click(rowNamed("Boat comparison footage"));
  await act(async () => {});
  await press("x");
  await act(async () => {});
  expect(rejectEdits.mock.calls).toEqual([[threadWith("chg_approved_2").id, head,
    [{ changeId: "chg_approved_2", spot: 1, label: "Boat comparison footage", range: { start: 7.7, end: 10.7 }, marker: true }]]]);
  expect(createTask).not.toHaveBeenCalled();
  expect([openTitle(), editPanel(), rejectedCard()]).toEqual([undefined, null, null]);
});

it("has no menu on a request for now: Undo these edits and File this thread aren't in the chat", async () => {
  appliedEdits();
  await show();
  const turn = turnFor("chg_approved_2");
  expect(turn.querySelector('[aria-label="More for this thread"], .simple-action-more')).toBeNull();
  // Nothing takes the menu's place at the end of the row either.
  expect(turn.querySelector(".simple-pass-line .req-right")?.textContent).toBe("");
});

it("opens a suggestion in the card on top of the timeline, with Before and After, Revise and Apply", async () => {
  vi.spyOn(api, "timeline").mockImplementation(async (_, version = "head") => ({ timeline: { ...data.timeline!, version } }));
  const approve = vi.fn().mockResolvedValue({ outcome: "applied" });
  useProjectStore.setState({ approve });
  await show();
  await click(suggestion("chg_ready"));
  await act(async () => {});
  const decide = container.querySelector('[aria-label="Suggestion"]')!;
  expect(decide.classList.contains("edit-card")).toBe(true);
  expect(container.querySelector(".simple-stage > .player-review")).toBeNull();
  // One row, as an edit's: Scarlet's words for it, Before/After, Revise and Apply. No Close button: Esc closes it.
  expect(decide.querySelector(".edit-card-title")?.textContent).toBe(data.changes.find(c => c.id === "chg_ready")!.description);
  expect(buttonIn(decide, "Close")).toBeUndefined();
  // The suggestion's own line plays it: there is no Play link under it, and the line stays pressed while it shows.
  expect([buttonIn(turnFor("chg_ready"), "Play"), suggestion("chg_ready").getAttribute("aria-pressed")]).toEqual([undefined, "true"]);
  expect(beforeIcon(decide)).toEqual(["BeforeAfter\\", "Before", "false", "Play Before (\\)"]);
  expect(decide.querySelectorAll(".edit-card-side button")).toHaveLength(1);
  await click(compareButton(decide));
  expect(compareButton(container.querySelector('[aria-label="Suggestion"]')!)?.getAttribute("aria-pressed")).toBe("true");
  await click(buttonIn(container.querySelector('[aria-label="Suggestion"]')!, "Apply")!);
  expect(approve).toHaveBeenCalledWith("chg_ready", undefined, undefined);
});

it.each([
  { trim: 5, expectedStart: 4, original: false },
  { trim: 12, expectedStart: 9, original: true },
])("previews the same suggestion passage on Before after trimming $trim seconds", async ({ trim, expectedStart, original }) => {
  idle();
  const ready = data.changes.find(c => c.id === "chg_ready")!;
  const range = { start: 10, end: 11 };
  const base = { ...timelineFromKeepRanges(PRJ, "camera", [{ start: 0, end: 30 }]), version: "suggestion_base" };
  const working = { ...applyOps(base, [{ op: "rippleDelete", start: 0, end: trim }]), version: data.project.head! };
  const proposed = { ...base, version: "suggestion_after" };
  data = { ...data, timeline: working, changes: data.changes.map(c => c.id !== ready.id ? c : {
    ...c, state: "ready", intent: "suggestion", fromVersion: base.version, toVersion: proposed.version,
    ranges: [range], renders: [{ range, beforeRange: range, before: null, after: null }],
  }) };
  useProjectStore.setState({ current: data });
  vi.spyOn(api, "timeline").mockImplementation(async (_, version) => ({ timeline: version === base.version ? base : version === proposed.version ? proposed : working }));
  const full = data.renders.find(r => r.kind === "full")!;
  vi.spyOn(api, "renders").mockImplementation(async (_, query) => ({
    renders: query?.version ? [{ ...full, id: query.version, version: query.version, key: "preview", state: "done" }] : [],
    fullRenderKeys: { context: "c", preview: "preview", delivery: "d" },
  }));
  const seek = vi.spyOn(player, "seek");
  await show();
  await click(suggestion(ready.id));
  seek.mockClear();
  await click(compareButton(container.querySelector('[aria-label="Suggestion"]')!));
  // A moved passage plays on the working cut. A removed passage can only be reviewed on its saved Before.
  await act(async () => { player.pause(); usePlayerStore.setState({ playing: false }); });
  await vi.waitFor(() => expect(player.element()?.getAttribute("src")).toBe(api.renderFileUrl(original ? base.version : working.version)));
  expect(seek).toHaveBeenCalledWith(expectedStart, true);
});

it("does not flash As reviewed or load the saved Before while mapping a moved suggestion passage", async () => {
  idle();
  const ready = data.changes.find(c => c.id === "chg_ready")!;
  const range = { start: 10, end: 11 };
  const base = { ...timelineFromKeepRanges(PRJ, "camera", [{ start: 0, end: 30 }]), version: "suggestion_base_slow" };
  const working = { ...applyOps(base, [{ op: "rippleDelete", start: 0, end: 5 }]), version: data.project.head! };
  const proposed = { ...base, version: "suggestion_after_slow" };
  data = { ...data, timeline: working, changes: data.changes.map(c => c.id !== ready.id ? c : {
    ...c, state: "ready", intent: "suggestion", fromVersion: base.version, toVersion: proposed.version,
    ranges: [range], renders: [{ range, beforeRange: range, before: null, after: null }],
  }) };
  useProjectStore.setState({ current: data });
  let resolveBase!: (value: { timeline: typeof base }) => void;
  const pendingBase = new Promise<{ timeline: typeof base }>(resolve => { resolveBase = resolve; });
  vi.spyOn(api, "timeline").mockImplementation(async (_, version) => version === base.version ? pendingBase
    : { timeline: version === proposed.version ? proposed : working });
  const full = data.renders.find(r => r.kind === "full")!;
  const rendersSpy = vi.spyOn(api, "renders").mockImplementation(async (_, query) => ({
    renders: query?.version ? [{ ...full, id: query.version, version: query.version, key: "preview", state: "done" }] : [],
    fullRenderKeys: { context: "c", preview: "preview", delivery: "d" },
  }));
  const seek = vi.spyOn(player, "seek");
  await show();
  await click(suggestion(ready.id));
  seek.mockClear();
  rendersSpy.mockClear();
  await click(compareButton(container.querySelector('[aria-label="Suggestion"]')!));
  // While the base timeline is still loading, the overlay stays on Before (not As reviewed) and skips the old cache.
  expect(container.querySelector(".simple-on-video")?.textContent).toBe("Showing the suggestion · Before");
  expect(rendersSpy).not.toHaveBeenCalledWith(PRJ, expect.objectContaining({ version: base.version }));
  expect(seek).not.toHaveBeenCalled();
  await act(async () => { resolveBase({ timeline: base }); });
  await vi.waitFor(() => expect(seek).toHaveBeenCalledWith(4, true));
  expect(container.querySelector(".simple-on-video")?.textContent).toBe("Showing the suggestion · Before");
  expect(rendersSpy).not.toHaveBeenCalledWith(PRJ, expect.objectContaining({ version: base.version }));
});

it("carries a playing suggestion over a switch of sides, and stays paused once the editor paused it", async () => {
  // The window's media timing: a play or a pause shows on the video at once, and its event arrives afterwards.
  const paused = new WeakMap<HTMLMediaElement, boolean>(), opened = new WeakSet<HTMLMediaElement>();
  let coming: { video: HTMLMediaElement; name: string }[] = [];
  const isPaused = (video: HTMLMediaElement) => paused.get(video) ?? true;
  vi.spyOn(HTMLMediaElement.prototype, "paused", "get").mockImplementation(function (this: HTMLMediaElement) { return isPaused(this); });
  vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(async function (this: HTMLMediaElement) {
    if (isPaused(this)) { paused.set(this, false); coming.push({ video: this, name: "play" }); }
  });
  vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(function (this: HTMLMediaElement) {
    if (!isPaused(this)) { paused.set(this, true); coming.push({ video: this, name: "pause" }); }
  });
  vi.spyOn(HTMLMediaElement.prototype, "readyState", "get").mockImplementation(function (this: HTMLMediaElement) { return opened.has(this) ? 4 : 0; });
  const heard = () => act(async () => { for (const { video, name } of coming.splice(0)) video.dispatchEvent(new Event(name)); });
  // Each side has a saved preview file, as in the installed app.
  const full = data.renders.find(r => r.kind === "full")!;
  vi.spyOn(api, "renders").mockImplementation(async (_id, q) => ({
    renders: q?.version ? [{ ...full, id: `r_${q.version}`, version: q.version, key: "preview", state: "done" as const }] : [],
    fullRenderKeys: { context: "c", preview: "preview", delivery: "d" } }) as never);
  vi.spyOn(api, "sourceCache").mockResolvedValue({ state: "ready", fileKey: "k" } as never);
  vi.spyOn(api, "timeline").mockImplementation(async (_, version = "head") => ({ timeline: { ...data.timeline!, version } }));
  const monitor = () => container.querySelector<HTMLVideoElement>(".watch-monitor video")!;
  const shown = async () => {
    for (let i = 0; i < 4; i++) await act(async () => { await Promise.resolve(); });
    const video = monitor();
    if (!opened.has(video)) {
      opened.add(video);
      Object.defineProperty(video, "duration", { configurable: true, value: 600 });
      await act(async () => { video.dispatchEvent(new Event("loadedmetadata")); });
    }
    await heard();
    return { file: video.getAttribute("src")?.split("?")[0]?.split("/").slice(-3).join("/"), playing: !isPaused(video) };
  };
  const decide = () => container.querySelector('[aria-label="Suggestion"]')!;
  await show();
  // Its line plays it.
  await click(suggestion("chg_ready"));
  expect(await shown()).toEqual({ file: "renders/r_ver_4/file", playing: true });
  // The other side takes over from the video playing, and plays on.
  await click(compareButton(decide()));
  expect(await shown()).toEqual({ file: "renders/r_ver_3/file", playing: true });
  await click(compareButton(decide()));
  expect(await shown()).toEqual({ file: "renders/r_ver_4/file", playing: true });
  // Pausing with the player carries over to the other side.
  await press(" ");
  expect(await shown()).toEqual({ file: "renders/r_ver_4/file", playing: false });
  await click(compareButton(decide()));
  expect(await shown()).toEqual({ file: "renders/r_ver_3/file", playing: false });
});

/** One suggestion in several places of the 16 s video. */
const suggestionIn = (places: Array<{ start: number; end: number }>) => {
  data = { ...data, changes: data.changes.map(c => c.id === "chg_ready"
    ? { ...c, ranges: places, renders: places.map(range => ({ range, beforeRange: range, before: null, after: null })) } : c) };
  useProjectStore.setState({ current: data });
  vi.spyOn(api, "timeline").mockImplementation(async (_, version = "head") => ({ timeline: { ...data.timeline!, version } }));
};
/** The timeline is 1000 px wide for a press or a hover, so a point's x is ten times its percent. */
const timelineStrip = () => {
  const strip = container.querySelector<HTMLElement>(".simple-timeline-hover")!, slider = container.querySelector<HTMLElement>(".timeline-slider")!;
  strip.getBoundingClientRect = slider.getBoundingClientRect = () => ({ left: 0, width: 1000 }) as DOMRect;
  slider.setPointerCapture = () => {};
  return strip;
};
const pressStrip = (x: number) => act(async () => {
  timelineStrip().dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, isPrimary: true, button: 0, pointerId: 1, clientX: x })); });
const tenths = (percent: string) => Math.round(parseFloat(percent) * 10) / 10;

it("marks every place a suggestion changes: its band on the one the player is on, a dot on each of the others", async () => {
  suggestionIn([{ start: 2, end: 3 }, { start: 7, end: 8 }, { start: 12, end: 13 }]);
  const seek = vi.spyOn(player, "seek");
  await show();
  await click(suggestion("chg_ready"));
  await act(async () => {});
  const band = () => { const { left, width } = container.querySelector<HTMLElement>(".simple-timeline-band")!.style; return [tenths(left), tenths(width)]; };
  const dots = () => [...container.querySelectorAll<HTMLElement>(".simple-timeline-mark")];
  // The suggestion opens on its first place, zoomed to it as one in a single place is: 0:02–0:03 with five seconds
  // either side, so 0:00–0:08. The place at 0:07 is in view there, as a plain dot beside the band. The one at 0:12 is
  // past the edge.
  expect(band()).toEqual([25, 12.5]);
  expect(dots().map(d => [d.className, d.style.left])).toEqual([["simple-timeline-mark is-tick", "87.5%"]]);
  // Zoomed out to the whole video, each of the other places has its dot.
  await press("0");
  expect(band()).toEqual([12.5, 6.3]);
  expect(dots().map(d => d.style.left)).toEqual(["43.75%", "75%"]);
  // Hovering a dot shows its frame and time, with nothing written under them.
  await act(async () => { timelineStrip().dispatchEvent(new PointerEvent("pointermove", { bubbles: true, clientX: 437.5 })); });
  expect(container.querySelector(".simple-timeline-need, .simple-timeline-tip")).toBeNull();
  // A press on a dot moves the player and the band to that place, and the timeline zooms to it as it does to an edit
  // that opens: 0:07–0:16. Of the other two places, the one at 0:07 is in view there, as a dot.
  seek.mockClear();
  await pressStrip(750);
  expect(band()).toEqual([55.6, 11.1]);
  expect(dots().map(d => d.style.left)).toEqual(["0%"]);
  expect(seek).toHaveBeenCalledWith(12, false);
  // Before plays the working cut from a second ahead of that place.
  seek.mockClear();
  await click(compareButton(container.querySelector('[aria-label="Suggestion"]')!));
  expect(seek).toHaveBeenCalledWith(11, true);
  // Revise is about the place on screen.
  await click(buttonIn(container.querySelector('[aria-label="Suggestion"]')!, "Revise")!);
  expect(useUiStore.getState().agentContext).toMatchObject({ changeId: "chg_ready", time: 12, end: 13, label: "Suggestion" });
  // Opened again, the suggestion starts on its first place.
  await press("Escape");
  await click(suggestion("chg_ready"));
  await act(async () => {});
  expect(band()).toEqual([25, 12.5]);
});

it("scrubs on a press on the dot of the place on screen, and moves the band on a press on another place's", async () => {
  // The first place runs over most of the video, so it has no band: both places are dots on the whole timeline.
  suggestionIn([{ start: 0, end: 14 }, { start: 15, end: 16 }]);
  const seek = vi.spyOn(player, "seek");
  await show();
  await click(suggestion("chg_ready"));
  await act(async () => {});
  const dots = () => [...container.querySelectorAll<HTMLElement>(".simple-timeline-mark")].map(d => d.style.left);
  expect([container.querySelector(".simple-timeline-band"), dots()]).toEqual([null, ["0%", "93.75%"]]);
  // The suggestion is on the place at 0:00 already, so its dot opens nothing: the pointer turns to a hand only over
  // the other place's.
  const hand = async (x: number) => {
    await act(async () => { timelineStrip().dispatchEvent(new PointerEvent("pointermove", { bubbles: true, clientX: x })); });
    return container.querySelector(".simple-timeline-hover")!.classList.contains("is-aimed");
  };
  expect([await hand(0), await hand(937.5)]).toEqual([false, true]);
  // The player is at 0:09. A press on the dot at 0:00 goes there, as a press anywhere on the timeline does.
  await act(async () => usePlayerStore.setState({ time: 9 }));
  seek.mockClear();
  await pressStrip(0);
  expect(seek).toHaveBeenLastCalledWith(0, true);
  await act(async () => { container.querySelector(".timeline-slider")!.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, isPrimary: true, button: 0, pointerId: 1, clientX: 0 })); });
  expect([container.querySelector(".simple-timeline-band"), dots()]).toEqual([null, ["0%", "93.75%"]]);
  // A press on the other place's dot moves the player and the band there: 0:15–0:16, in a timeline zoomed to 0:10–0:16.
  seek.mockClear();
  await pressStrip(937.5);
  const band = container.querySelector<HTMLElement>(".simple-timeline-band")!.style;
  expect([tenths(band.left), tenths(band.width)]).toEqual([83.3, 16.7]);
  expect(seek).toHaveBeenCalledWith(15, false);
});

it("leaves a suggestion in one place as it was: a band, zoomed to it, and no dot", async () => {
  vi.spyOn(api, "timeline").mockImplementation(async (_, version = "head") => ({ timeline: { ...data.timeline!, version } }));
  await show();
  await click(suggestion("chg_ready"));
  await act(async () => {});
  // 0:05 to 0:06.2 of the 16 s video, with five seconds either side: the timeline shows 0:00–0:11.2.
  const band = container.querySelector<HTMLElement>(".simple-timeline-band")!.style;
  expect([Math.round(parseFloat(band.left) * 10) / 10, Math.round(parseFloat(band.width) * 10) / 10]).toEqual([44.6, 10.7]);
  expect(container.querySelector(".simple-timeline-mark, .simple-timeline-hover")).toBeNull();
});

function savedCalls(id: string, body: Parameters<typeof api.saveCutChoices>[1]) {
  const change = useProjectStore.getState().current!.changes.find(c => c.id === id)!;
  return { change: { ...change, cutChoices: body.choices.map(({ index, choice }) => {
    const { start, end } = change.cutAssessments?.find(a => a.index === index) ?? change.cutReasons?.[index] ?? { start: index, end: index + 1 };
    return { index, choice, start, end };
  }), applyWhenDone: body.applyWhenDone ? { userId: "usr_editor", at: new Date().toISOString() } : undefined } };
}

const flagged = () => {
  data = { ...data, changes: data.changes.map(c => c.id === "chg_ready" ? { ...c, cutAssessments: [
    { index: 0, start: 0, end: 220, verdict: "cut" as const, reason: "A clean retake." },
    { index: 1, start: 230, end: 233, verdict: "ask" as const, reason: "Breath before the price." },
    { index: 2, start: 598, end: 602.5, verdict: "ask" as const, reason: "The corrected image-input take belongs here." },
  ] } : c) };
  vi.spyOn(api, "cutReview").mockResolvedValue({ review: { cuts: [0, 1, 2].map(i => ({ at: i, removed: { start: i, end: i + 1 }, beforeClip: 0 })),
    original: data.timeline!, proposed: data.timeline!, firstCut: false } });
  return vi.spyOn(api, "saveCutChoices").mockImplementation(async (id, body) => savedCalls(id, body));
};
/** The rows of the pass's list. A request about one of them sits under its row, with buttons of its own that aren't rows. */
const passRows = partRows;
/** Opens the first call that waits. */
const reviewCalls = openWaiting;
/** A call's row in the pass's list, by Scarlet's note on it. */
const passRow = (note: string) => editRows().find(r => r.querySelector(".simple-pass-label")?.textContent?.includes(note))!;
const call = () => container.querySelector<HTMLElement>('[aria-label="Call"]')!;

it("keeps a call the editor sent back with them once its revision leaves the footage in, until they approve it", async () => {
  const save = flagged();
  data = { ...data, changes: data.changes.map(c => c.id === "chg_ready" ? { ...c, cutAssessments: c.cutAssessments!.map(a => a.index === 1
    ? { ...a, reason: "Left the breath in, as asked.", revised: true, proposes: "keep" as const, askOrder: 1 } : a.index === 2 ? { ...a, askOrder: 2 } : a) } : c) };
  const approve = vi.fn().mockResolvedValue({ outcome: "applied" });
  useProjectStore.setState({ current: data, approve });
  await show();
  await act(async () => {});
  // The revised call still needs the editor, as the one Scarlet never revised does.
  expect(waitingCount()).toBe("2 need you");
  await openWaiting();
  expect(call().querySelector(".edit-card-title")?.textContent).toBe("Left the breath in, as asked.");
  // Approve takes the revision, which keeps the footage.
  await press("k");
  expect(save).toHaveBeenLastCalledWith("chg_ready", expect.objectContaining({ choices: [{ index: 1, choice: "keep" }] }));
  expect(waitingCount()).toBe("1 needs you");
  expect(rowDetail(passRows()[0])).toBe("Kept");
  expect(approve).not.toHaveBeenCalled();
});

it("says nothing under a pass's stages while it works and asks about no cut, and applies it once it is done", async () => {
  // A dialogue pass has just started, in a project that was open when it began. It has proposed nothing yet.
  const ready = data.changes.find(c => c.id === "chg_ready")!;
  data = { ...data, changes: data.changes.filter(c => c.id !== "chg_ready"),
    tasks: data.tasks.map(t => t.id === "task_done" ? { ...t, state: "running" as const, finishedAt: undefined, summary: null, changeIds: [],
      instruction: "/dialogue-pass", context: { ...t.context, message: "/dialogue-pass" } } : t) };
  const approve = vi.fn().mockResolvedValue({ outcome: "applied" });
  useProjectStore.setState({ current: data, approve });
  vi.spyOn(api, "cutReview").mockResolvedValue({ review: { original: data.timeline!, proposed: data.timeline!, firstCut: false,
    cuts: STAGED.map((r, at) => ({ at, removed: { start: r.start, end: r.end }, beforeClip: 0 })) } });
  await show();
  await act(async () => {});
  expect(container.querySelector('[aria-label="Dialogue pass"]')).toBeNull();
  // Its first part stages three cuts. Scarlet hasn't checked them, so none is a call yet. Nothing needs the editor, so
  // the block is the pass's stages: no count of the staged cuts under them, and nothing to apply or schedule.
  await act(async () => {
    data = { ...data, changes: [...data.changes, { ...ready, intent: "suggestion" as const, cutReasons: STAGED }],
      tasks: data.tasks.map(t => t.id === "task_done" ? { ...t, changeIds: ["chg_ready"] } : t) };
    useProjectStore.setState({ current: data });
  });
  await act(async () => {});
  const says = () => [waitingCount(), columnRows("Needs review").map(columnWords), !!buttonIn(container, "Apply")];
  expect(says()).toEqual([null, [], false]);
  // Scarlet checks them and is sure of each. It still asks about none, and is still at work.
  await event(d => ({ ...d, changes: d.changes.map(c => c.id === "chg_ready" ? { ...c, cutAssessments: askAll(STAGED).map(a => ({ ...a, verdict: "cut" as const })) } : c) }));
  expect(says()).toEqual([null, [], false]);
  // With no calls to make, the pass goes in automatically once editing continues.
  await event(d => ({ ...d, project: { ...d.project, editingPaused: true }, tasks: d.tasks.map(t =>
    t.id === "task_done" ? { ...t, state: "done" as const, finishedAt: new Date().toISOString() } : t) }));
  expect(approve).not.toHaveBeenCalled();
  await event(d => ({ ...d, project: { ...d.project, editingPaused: false } }));
  expect(approve).toHaveBeenCalledWith("chg_ready", undefined, []);
  expect(approve).toHaveBeenCalledTimes(1);
  expect(buttonIn(editsColumn(), "Apply")).toBeFalsy();
});

it("hands the editor the cuts a finished pass never checked, as calls, instead of Apply", async () => {
  // The pass finished, and Scarlet checked one of its three staged cuts: it is sure of it. Nobody looked at the other two.
  const ready = data.changes.find(c => c.id === "chg_ready")!;
  data = { ...data, changes: data.changes.map(c => c.id === "chg_ready" ? { ...ready, intent: "suggestion" as const, cutReasons: STAGED,
      cutAssessments: askAll(STAGED).slice(0, 1).map(a => ({ ...a, verdict: "cut" as const })) } : c),
    tasks: data.tasks.map(t => t.id === "task_done" ? { ...t, changeIds: ["chg_ready"], instruction: "/dialogue-pass", context: { ...t.context, message: "/dialogue-pass" } } : t) };
  useProjectStore.setState({ current: data });
  vi.spyOn(api, "cutReview").mockResolvedValue({ review: { original: data.timeline!, proposed: data.timeline!, firstCut: false,
    cuts: STAGED.map((r, at) => ({ at, removed: { start: r.start, end: r.end }, beforeClip: 0 })) } });
  await show();
  await act(async () => {});
  // Those two are the editor's calls, listed as a stopped pass's would be: nothing applies them unseen.
  expect(waitingCount()).toBe("2 need you");
  expect(buttonIn(editsColumn(), "Apply")).toBeUndefined();
  expect(passRows().map(columnWords)).toEqual(["Breath before the price.", "Repeated aside."]);
  await reviewCalls();
  expect(call().querySelector(".edit-card-title")?.textContent).toBe("Not checked yet. Breath before the price.");
});

it("keeps a cut and a partially overlapping ranged edit separate, and keeps only the open place on Keep", async () => {
  const fades = Array.from({ length: 2 }, (_, i) => ({ changeId: "chg_approved_2", spot: 10 + i, label: "Softened every dialogue join",
    range: { start: 2 + i * 6, end: 4 + i * 6 }, kind: "audio" as const, check: "Check the join.", previous: [] }));
  const cuts = [3, 9].map((at, i) => ({ changeId: "chg_approved_2", spot: 20 + i, label: "Cut", kind: "cut" as const, at, range: { start: at, end: at },
    beforeCut: { version: "v_before", removed: { start: at, end: at + 30 } }, check: "Check the cut.", previous: [] }));
  data = { ...data, tasks: [...data.tasks, { ...data.tasks.find(t => t.id === "task_done")!, id: "task_pass", kind: "edit" as const,
    instruction: "/dialogue-pass", context: { message: "/dialogue-pass" }, changeIds: ["chg_approved_2"] }] };
  useProjectStore.setState({ current: data });
  vi.spyOn(api, "threadEdits").mockImplementation(async (_project, threadId) => ({ version: data.project.head!,
    edits: threadId !== threadWith("chg_approved_2").id ? [] : [...cuts, ...fades] }));
  const keep = vi.spyOn(api, "keepEdits").mockResolvedValue(undefined as never);
  await show();
  await act(async () => {});
  await act(async () => {});
  const rows = () => [...editsColumn().querySelectorAll<HTMLButtonElement>(`.simple-pass-list > li > button${NO_REQUEST}`)];
  const lit = () => rows().map(r => r.getAttribute("aria-current") ? rowDetail(r) : null);
  expect(rows().map(rowDetail)).toEqual(["Audio", "Cut", "Audio", "Cut"]);
  // The cut at 3 s inside the 2–4 s fade does not overlap it exactly, so it opens alone.
  await click(rows()[1]!);
  await act(async () => {});
  expect(lit()).toEqual([null, "Cut", null, null]);
  expect(editPanel()?.querySelector(".edit-card-length")?.textContent ?? "").not.toMatch(/edits$/);
  // ↑ goes to the first fade, and Keep keeps only that fade — never the second place at 8–10 s.
  await press("ArrowUp");
  await act(async () => {});
  expect(lit()).toEqual(["Audio", null, null, null]);
  await press("k");
  await act(async () => {});
  expect(keep.mock.calls.flatMap(([, body]) => body.edits.map(e => e.spot))).toEqual([10]);
  expect(rows()[0]!.classList).toContain("is-decided");
  expect(rows()[2]!.classList).not.toContain("is-decided");
});

/** An applied pass that is not the latest request, with or without a cut that asks for a look, beside a later request with one flagged edit. */
const appliedPass = (flagged: boolean) => {
  earlierRequestOnly(flagged);
  data = { ...data, tasks: [...data.tasks, { ...buildDb().tasks.find(t => t.id === "task_done")!, id: "task_pass", kind: "edit" as const,
    instruction: "/dialogue-pass", context: { message: "/dialogue-pass" }, changeIds: ["chg_approved_2"] }] };
  const later = laterRequest("chg_later", flagged);
  later.lists[threadWith("chg_approved_2").id] = later.lists[later.earlier]!;
  useProjectStore.setState({ current: data });
  return later;
};

it("waits for the pass's cut list before applying it, so skipped footage stays in", async () => {
  flagged();
  // Both calls were made in an earlier session, so the pass goes in by itself, but not before its cut list arrives.
  data = { ...data, changes: data.changes.map(c => c.id === "chg_ready" ? { ...c, cutChoices: [
    { index: 1, start: 230, end: 233, choice: "cut" as const }, { index: 2, start: 598, end: 602.5, choice: "keep" as const }] } : c) };
  let loaded!: () => void;
  const review = { cuts: [0, 1, 2].map(i => ({ at: i, removed: { start: i, end: i + 1 }, beforeClip: 0 })),
    original: data.timeline!, proposed: data.timeline!, firstCut: false };
  vi.spyOn(api, "cutReview").mockReturnValue(new Promise(resolve => { loaded = () => resolve({ review }); }));
  const approve = vi.fn().mockResolvedValue({ outcome: "applied" });
  useProjectStore.setState({ current: data, approve });
  await show();
  await act(async () => {});
  expect(approve).not.toHaveBeenCalled();
  expect(turnFor("chg_ready").querySelector('[role="alert"]')).toBeNull();
  await act(async () => loaded());
  await act(async () => {});
  expect(approve.mock.calls).toEqual([["chg_ready", undefined, [2]]]);
});

it("applies a pass once its calls are all made, though a cut it already applied still asks for a look", async () => {
  flagged();
  // The pass applied the part it was sure of, and one cut there asks for a look. Both its calls were made in an earlier
  // session, and it hasn't been applied.
  const ready = { ...data.changes.find(c => c.id === "chg_ready")!, intent: "suggestion" as const, taskId: "task_done", cutChoices: [
    { index: 1, start: 230, end: 233, choice: "cut" as const }, { index: 2, start: 598, end: 602.5, choice: "keep" as const }] };
  const part = { ...ready, id: "chg_part", intent: "requested" as const, state: "approved" as const, cutAssessments: undefined, cutChoices: undefined,
    cutReasons: [{ start: 4, end: 5, reason: "An um." }], createdAt: new Date(Date.parse(ready.createdAt!) - 60_000).toISOString() };
  data = { ...data, changes: data.changes.flatMap(c => c.id === "chg_ready" ? [part, ready] : [c]),
    tasks: data.tasks.map(t => t.id === "task_done" ? { ...t, instruction: "/dialogue-pass", context: { message: "/dialogue-pass" }, changeIds: [part.id, ...t.changeIds] } : t) };
  const approve = vi.fn().mockResolvedValue({ outcome: "applied" });
  useProjectStore.setState({ current: data, approve });
  const passThread = threadWith("chg_ready").id;
  vi.spyOn(api, "threadEdits").mockImplementation(async (_project, threadId) => ({ version: data.project.head!, edits: threadId !== passThread ? []
    : [{ changeId: "chg_part", spot: 0, label: "An um.", range: { start: 4, end: 5 }, previous: [], check: CHECK }] }));
  await show();
  await act(async () => {});
  // The applied cut is what needs the editor. The calls are made, so the pass goes in by itself: only its calls hold it.
  expect(approve.mock.calls).toEqual([["chg_ready", undefined, [2]]]);
});

it("holds back the cuts a running pass hasn't checked, and applies the calls it asked for the moment it finishes", async () => {
  const save = flagged();
  // Scarlet has checked one cut so far and asks about it. The other two are staged but not checked yet. They are still
  // Scarlet's to check, and it settles most itself, so they aren't calls: listed now, they would be gone a moment later.
  data = { ...data,
    changes: data.changes.map(c => c.id === "chg_ready" ? { ...c, intent: "suggestion" as const, taskId: "task_done",
      cutReasons: [0, 1, 2].map(i => ({ start: i, end: i + 1, reason: ["A clean retake.", "Breath before the price.", "Repeated aside."][i]! })),
      cutAssessments: [{ index: 1, start: 230, end: 233, verdict: "ask" as const, reason: "Breath before the price." }],
      cutChoices: [{ index: 0, start: 0, end: 1, choice: "cut" as const }] } : c),
    tasks: data.tasks.map(t => t.id === "task_done" ? { ...t, state: "running" as const, finishedAt: undefined,
      startedAt: new Date(Date.now() - 60_000).toISOString(), expectedSeconds: 660 } : t) };
  useProjectStore.setState({ current: data });
  await show();
  await act(async () => {});
  expect(waitingCount()).toBe("1 needs you");
  await reviewCalls();
  expect(container.querySelector(".simple-on-video")?.textContent).toBe("Showing cut at 3:50 · After");
  expect(call().querySelector(".edit-card-title")?.textContent).toBe("Breath before the price.");
  // Scarlet is still checking, so the last call schedules the pass to apply the moment it finishes.
  await press("k");
  expect(save).toHaveBeenLastCalledWith("chg_ready", expect.objectContaining({
    choices: [{ index: 0, choice: "cut" }, { index: 1, choice: "cut" }], applyWhenDone: true }));
  expect(container.querySelector('[aria-label="Call"]')).toBeNull();
  // Nothing extra is shown in the chat for a scheduled pass: no status line, no button to press or hold it back.
  expect(editsColumn().querySelector(".simple-pass-ok")).toBeNull();
  expect(turnFor("chg_ready").querySelector(".simple-pass-line")?.querySelectorAll("button").length).toBe(0);
  // Going back to change that call keeps the schedule: the pass still goes in when Scarlet finishes, with the new call.
  await click(passRows().find(r => r.textContent?.includes("Breath before the price."))!);
  await press("x");
  expect(save).toHaveBeenLastCalledWith("chg_ready", expect.objectContaining({
    choices: [{ index: 0, choice: "cut" }, { index: 1, choice: "keep" }], applyWhenDone: true }));
  expect(editsColumn().querySelector(".simple-pass-ok")).toBeNull();
  // Scarlet then asks about another cut. The engine takes the schedule back, and the pass waits for the editor again.
  await event(d => ({ ...d, changes: d.changes.map(c => c.id === "chg_ready" ? { ...c, applyWhenDone: undefined, cutAssessments: [...c.cutAssessments!,
    { index: 2, start: 598, end: 602.5, verdict: "ask" as const, reason: "The corrected image-input take belongs here." }] } : c) }));
  expect(waitingCount()).toBe("1 needs you");
  expect(editsColumn().querySelector(".simple-pass-ok")).toBeNull();
});

it("doesn't send a pass's old schedule along with a call once its run has stopped", async () => {
  const save = flagged();
  // The pass was set to apply when Scarlet finished. Its run was then stopped, so its calls are the editor's to make.
  data = { ...data,
    changes: data.changes.map(c => c.id === "chg_ready" ? { ...c, intent: "suggestion" as const, taskId: "task_done",
      applyWhenDone: { userId: "usr_editor", at: new Date().toISOString() } } : c),
    tasks: data.tasks.map(t => t.id === "task_done" ? { ...t, state: "cancelled" as const } : t) };
  useProjectStore.setState({ current: data });
  await show();
  await act(async () => {});
  await reviewCalls();
  await press("k");
  // The first of two calls: saved, with no schedule that would apply the pass over the second.
  expect(save).toHaveBeenLastCalledWith("chg_ready", expect.objectContaining({ applyWhenDone: false }));
  expect(call()).not.toBeNull();
});

it("says nothing when an earlier save fails after a later one carrying its calls has landed", async () => {
  flagged();
  data = { ...data, changes: data.changes.map(c => c.id === "chg_ready" ? { ...c, cutAssessments: c.cutAssessments!.map(a => ({ ...a, verdict: "ask" as const })) } : c) };
  useProjectStore.setState({ current: data });
  const saves: { land(): void; fail(reason: string): void }[] = [];
  vi.spyOn(api, "saveCutChoices").mockImplementation((id, body) => new Promise((resolve, reject) => saves.push({
    land: () => resolve(savedCalls(id, body)), fail: reason => reject(new Error(reason)) })));
  await show();
  await act(async () => {});
  const need = () => waitingCount();
  await reviewCalls();
  await press("k");
  await press("k");
  expect(saves).toHaveLength(2);
  // The second save lands with both calls, then the first one fails: both calls were saved.
  await act(async () => saves[1]!.land());
  await act(async () => saves[0]!.fail("The engine is busy."));
  expect(need()).toBe("1 needs you");
  expect(editsColumn().querySelector(".simple-error")).toBeNull();
  expect(call().querySelector('[role="alert"]')).toBeNull();
});

type Staged = { start: number; end: number; reason: string };
const ripples = (cuts: readonly Staged[]) => [...cuts].reverse().map(r => ({ op: "rippleDelete" as const, start: r.start, end: r.end }));
const STAGED: Staged[] = [{ start: 2, end: 3, reason: "A clean retake." }, { start: 6, end: 7, reason: "Breath before the price." }, { start: 11, end: 12, reason: "Repeated aside." }];
/** Scarlet's note on every cut a pass lists, each one a call: it has checked them and asks the editor about each. */
const askAll = (cuts: readonly Staged[]) => {
  const listed: Staged[] = [];
  for (const cut of [...cuts].sort((x, y) => x.start - y.start)) {
    const last = listed.at(-1);
    if (last && cut.start <= last.end) { last.end = Math.max(last.end, cut.end); last.reason += ` ${cut.reason}`; }
    else listed.push({ ...cut });
  }
  return listed.map((cut, index) => ({ index, start: cut.start, end: cut.end, verdict: "ask" as const, reason: cut.reason }));
};
/**
 * A pass still running that Scarlet has checked so far, with its staged cuts as the engine saves and lists them, each
 * one a call. The cut list comes from the engine's own planner, so staged cuts that touch are one cut there. `hold`
 * keeps a proposal's list from arriving until `release`.
 */
const runningPass = (cuts: Staged[] = STAGED) => {
  data = { ...data,
    changes: data.changes.map(c => c.id === "chg_ready" ? { ...c, intent: "suggestion" as const, taskId: "task_done", cutReasons: cuts,
      cutAssessments: askAll(cuts) } : c),
    tasks: data.tasks.map(t => t.id === "task_done" ? { ...t, state: "running" as const, finishedAt: undefined,
      startedAt: new Date(Date.now() - 60_000).toISOString() } : t) };
  useProjectStore.setState({ current: data });
  const stored = (id: string) => useProjectStore.getState().current!.changes.find(c => c.id === id)!;
  const initial = data.timeline!;
  vi.spyOn(api, "cutReviewDraft").mockImplementation(async (id, restored, head) => {
    const change = stored(id), current = useProjectStore.getState().current!, working = current.timeline!;
    const cuts = askAll(change.cutReasons!);
    const call = cuts.find(c => !restored.includes(c.index))!;
    const onto = change.fromVersion !== head && head !== initial.version
      ? { map: makeTimeMap(initial, working, current.project.settings.fps), timeline: working } : undefined;
    const range = cutOnWorkingCut(call, onto, current.project.settings.fps)!;
    const draft = { ...applyOps(working, [{ op: "rippleDelete", start: range.start, end: range.end }]), version: `only-${id}-${call.index}-${head}` };
    return { draft, ontoVersion: head, removed: [{ start: range.start, end: range.end }] };
  });
  let held: string | undefined;
  let arrive = () => {};
  vi.spyOn(api, "cutReview").mockImplementation(async id => {
    if (id === held) await new Promise<void>(resolve => { arrive = resolve; });
    const change = stored(id), base = useProjectStore.getState().current!.timeline!;
    const ops = ripples(change.cutReasons!);
    return { review: planCutReview(base, { ...applyOps(base, ops), version: change.toVersion }, data.media, ops) };
  });
  return { save: vi.spyOn(api, "saveCutChoices").mockImplementation(async (id, body) => savedCalls(id, body)),
    hold: (id: string) => { held = id; }, release: () => act(async () => { held = undefined; arrive(); }) };
};
/**
 * The pass saves its next part, one event at a time as the engine reports it. Confident cuts apply first and move the
 * edit on. Then the new proposal arrives, at first without the notes carried onto it. Last, the proposal it takes the
 * place of is marked.
 */
const event = (apply: (d: ProjectData) => ProjectData) => act(async () => { data = apply(useProjectStore.getState().current!); useProjectStore.setState({ current: data }); });
const nextPart = async (over: Partial<ProjectData["changes"][number]>, applied?: Staged[], { whilePlaying = false } = {}) => {
  // A part saved while a call plays waits until the video stops (`holdPass`). Unless the test says so, the editor has paused.
  if (!whilePlaying) await pauses();
  const old = data.changes.find(c => c.id === "chg_ready")!;
  if (applied) {
    const part = { ...old, id: "chg_part2_applied", intent: "requested" as const, appliedOnto: old.fromVersion, toVersion: "ver_part2", appliedVersion: "ver_part2",
      cutReasons: applied, cutAssessments: undefined, createdAt: new Date().toISOString() };
    await event(d => ({ ...d, changes: [...d.changes, part] }));
    await event(d => ({ ...d, changes: d.changes.map(c => c.id === part.id ? { ...part, state: "approved" as const } : c) }));
    await event(d => ({ ...d, project: { ...d.project, head: "ver_part2" } }));
  }
  // Scarlet's notes carry onto the new proposal, and it asks about the cuts this part staged too, unless the test says otherwise.
  const next = { ...old, id: "chg_ready_part2", toVersion: "ver_part2_review", createdAt: new Date().toISOString(), ...(applied && { fromVersion: "ver_part2" }),
    ...(over.cutReasons && { cutAssessments: askAll(over.cutReasons) }), ...over };
  await event(d => ({ ...d, changes: [...d.changes, { ...next, cutAssessments: undefined }],
    tasks: d.tasks.map(t => t.id === "task_done" ? { ...t, changeIds: [...t.changeIds, next.id] } : t) }));
  await event(d => ({ ...d, changes: d.changes.map(c => c.id === next.id ? next : c) }));
  await event(d => ({ ...d, changes: d.changes.map(c => c.id !== old.id ? c : { ...old, state: "rejected" as const, rejectedFrom: "ready" as const,
    rejectReason: "Carried into a later part of the same dialogue pass.", replacedBy: next.id }) }));
  // The window fetches the working cut once it hears the head moved, so the new timeline arrives after the events.
  if (applied) await event(d => ({ ...d, timeline: { ...applyOps(d.timeline!, ripples(applied)), version: "ver_part2" } }));
};
/** Two staged cuts that share an edge. The pass lists them as one cut. */
const PAIR: Staged[] = [{ start: 2, end: 3, reason: "An um." }, { start: 3, end: 4, reason: "A false start." }];
/** Open one call by Scarlet's note on it, from the pass's full list: "N need you" would open the first call that waits. */
const openCall = async (reason: string) => {
  await click(passRows().find(r => r.textContent?.includes(reason))!);
};
const onVideo = () => container.querySelector(".simple-on-video")?.textContent;

it("appends published calls while holding back provisional notes and keeps the open row through a new proposal", async () => {
  const { save } = runningPass();
  const [early, middle, late] = askAll(STAGED);
  const provisional = { ...early!, reason: "Edges still being checked.", provisional: true as const };
  const update = (cutAssessments: NonNullable<ProjectData["changes"][number]["cutAssessments"]>) =>
    event(d => ({ ...d, changes: d.changes.map(c => c.id === "chg_ready" ? { ...c, cutAssessments } : c) }));
  await update([provisional, { ...middle!, verdict: "keep" }]);
  await showFolded();
  expect(passRows()).toHaveLength(0);
  expect(container.querySelector(".simple-timeline-mark")).toBeNull();
  expect(editsColumn().querySelector(".simple-pass-need")).toBeNull();
  expect(buttonIn(editsColumn(), "Apply when Scarlet finishes")).toBeUndefined();
  await press("ArrowDown");
  expect(call()).toBeNull();

  await update([provisional, { ...late!, askOrder: 1 }]);
  expect(container.querySelectorAll(".simple-timeline-mark")).toHaveLength(1);
  await reviewCalls();
  const card = call(), first = passRows()[0];
  expect([rowTime(first), columnWords(first!), rowDetail(first)]).toEqual(["0:11", late!.reason, "Cut"]);
  await update([{ ...early!, verdict: "keep" }, { ...middle!, askOrder: 2 }, { ...late!, askOrder: 1 }]);
  // The list goes by time: the call published second sits before the first, which keeps its row.
  expect(passRows().map(r => [rowTime(r), columnWords(r)])).toEqual([["0:06", middle!.reason], ["0:11", late!.reason]]);
  expect(passRows()[1]).toBe(first);
  expect(markStates()).toEqual(["check", "check"]);
  expect(call()).toBe(card);
  expect(editsColumn().textContent).not.toContain(provisional.reason);

  // This part follows an ordinary timeline change. Its earlier clock cannot be found by adding up dialogue cuts.
  const changed = STAGED.slice(1).map(r => ({ ...r, start: r.start - 1, end: r.end - 1 }));
  const [second, carried] = askAll(changed);
  await nextPart({ fromVersion: "changed_by_an_ordinary_edit", cutReasons: changed,
    cutAssessments: [{ ...second!, askOrder: 2 }, { ...carried!, askOrder: 1 }] });
  expect(passRows()[1]).toBe(first);
  expect(call()).toBe(card);
  expect(call().querySelector(".edit-card-count")?.textContent).toBe("Cut 0:10");
  await press("x");
  expect(save).toHaveBeenLastCalledWith("chg_ready_part2", expect.objectContaining({ choices: [{ index: 1, choice: "keep" }] }));
  await openWaiting();
  expect(call().querySelector(".edit-card-title")?.textContent).toBe(middle!.reason);
  // The returned cut can be settled by a scoped revision. Keep its row and decision when its verdict follows.
  await event(d => ({ ...d, changes: d.changes.map(c => c.id === "chg_ready_part2" ? { ...c,
    cutAssessments: c.cutAssessments!.map(a => a.index === 1 ? { ...a, verdict: "keep" } : a) } : c) }));
  expect(passRows()[1]).toBe(first);
  expect(passRows().map(r => [rowTime(r), columnWords(r), rowDetail(r)])).toEqual([["0:05", middle!.reason, "Cut"], ["0:10", late!.reason, "Skipped"]]);
  expect(call().querySelector(".edit-card-count")?.textContent).toBe("Cut 0:05");
});

it("keeps a newly published call when an earlier decision's HTTP response arrives after the project event", async () => {
  const { save } = runningPass();
  const asks = askAll(STAGED).map((ask, index) => ({ ...ask, askOrder: index + 1 }));
  await event(d => ({ ...d, changes: d.changes.map(c => c.id === "chg_ready" ? { ...c, cutAssessments: asks.slice(0, 2) } : c) }));
  let respond!: () => void;
  let saved!: ReturnType<typeof savedCalls>;
  save.mockImplementationOnce((id, body) => {
    saved = savedCalls(id, body);
    return new Promise(resolve => { respond = () => resolve(saved); });
  });
  await showFolded();
  await reviewCalls();
  await press("x");
  // The decision reached the engine. Its next assessment event includes that decision and a third published call;
  // assessment writes on older engines keep the last decision's timestamp.
  await event(d => ({ ...d, changes: d.changes.map(c => c.id === saved.change.id ? { ...saved.change, cutAssessments: asks } : c) }));
  const third = passRows()[2];
  const card = call();
  expect([rowTime(third), columnWords(third!), rowDetail(third)]).toEqual(["0:11", asks[2]!.reason, "Cut"]);
  await act(async () => respond());
  expect(passRows()[2]).toBe(third);
  expect(call()).toBe(card);
  expect(waitingCount()).toBe("2 need you");
  expect([rowTime(passRows()[0]), columnWords(passRows()[0]!), rowDetail(passRows()[0])]).toEqual(["0:02", asks[0]!.reason, "Skipped"]);
});

it.each(["done", "failed", "cancelled"] as const)("hands provisional and unchecked cuts to the editor when the producer is %s", async state => {
  runningPass();
  const [early, , late] = askAll(STAGED);
  await event(d => ({ ...d, changes: d.changes.map(c => c.id === "chg_ready"
    ? { ...c, cutAssessments: [{ ...early!, provisional: true }, { ...late!, askOrder: 1 }] } : c) }));
  await showFolded();
  expect(passRows().map(r => [rowTime(r), columnWords(r), rowDetail(r)])).toEqual([["0:11", late!.reason, "Cut"]]);
  await event(d => ({ ...d, tasks: d.tasks.map(t => t.id === "task_done" ? { ...t, state } : t) }));
  // Handed over, the cuts it never checked join its ask, each in its place in the video, on the list and the timeline.
  expect(passRows().map(r => [rowTime(r), columnWords(r)])).toEqual([["0:02", early!.reason], ["0:06", STAGED[1]!.reason], ["0:11", late!.reason]]);
  expect(markStates()).toEqual(["check", "check", "check"]);
  expect(waitingCount()).toBe("3 need you");
  await click(passRows()[0]!);
  expect(call().querySelector(".edit-card-title")?.textContent).toBe(`Not checked yet. ${early!.reason}`);
  expect(buttonIn(editsColumn(), "Apply")).toBeUndefined();
});

it.each(["saved", "another call", "unchecked part", "failed"] as const)("uses the last call's save before applying a pass (%s)", async outcome => {
  const { save } = runningPass([STAGED[2]!]);
  await event(d => ({ ...d, tasks: d.tasks.map(t => t.id === "task_done" ? { ...t, state: "done" as const } : t) }));
  const approve = vi.fn().mockResolvedValue({ outcome: "applied" });
  useProjectStore.setState({ approve });
  let finish!: (result: Awaited<ReturnType<typeof api.saveCutChoices>>) => void;
  let fail!: (error: Error) => void;
  save.mockImplementationOnce(() => new Promise((resolve, reject) => { finish = resolve; fail = reject; }));
  await show();
  await reviewCalls();
  await press("x");
  expect(save).toHaveBeenCalledWith("chg_ready", expect.objectContaining({ choices: [{ index: 0, choice: "keep" }] }));
  expect(approve).not.toHaveBeenCalled();
  if (outcome === "failed") {
    // The engine gave no reason of its own, so the line has none: never a status line or a code.
    await act(async () => fail(new ScarletApiError(500, "http_error", "Internal Server Error")));
    expect(approve).not.toHaveBeenCalled();
    expect(waitingCount()).toBe("1 needs you");
    expect(turnFor("chg_ready").querySelector('[role="alert"]')?.textContent).toBe("Couldn’t save this call. Press Keep or Reject edit again.");
    return;
  }
  // The call just skipped is now the third. The engine also preserved a different skip on the first cut.
  await nextPart({ cutReasons: STAGED, ...(outcome === "unchecked part" && { cutAssessments: askAll(STAGED).filter(a => a.index !== 1) }) });
  const choices = [{ index: 0, choice: "keep" as const }, { index: 2, choice: "keep" as const }];
  const decided = outcome === "saved" ? [...choices, { index: 1, choice: "cut" as const }] : choices;
  await act(async () => finish(savedCalls("chg_ready_part2", { choices: decided, fromVersion: "ver_base", toVersion: "ver_part2_review" })));
  if (outcome !== "saved") {
    expect(approve).not.toHaveBeenCalled();
    if (outcome === "unchecked part")
      await event(d => ({ ...d, changes: d.changes.map(c => c.id === "chg_ready_part2" ? { ...c, cutAssessments: askAll(STAGED) } : c) }));
    expect(waitingCount()).toBe("1 needs you");
    await reviewCalls();
    expect(call().querySelector(".edit-card-title")?.textContent).toBe(STAGED[1]!.reason);
  } else {
    expect(approve.mock.calls).toEqual([["chg_ready_part2", undefined, [0, 2]]]);
  }
});

it("keeps the last call's decision made while the pass's cut list loads, and applies the pass once it is in", async () => {
  const { save, hold, release } = finishedPass([STAGED[2]!]);
  const approve = vi.fn().mockResolvedValue({ outcome: "applied" });
  useProjectStore.setState({ approve });
  hold("chg_ready");
  await show();
  await reviewCalls();
  await press("x");
  // The skip is saved at once, not dropped while the list is on its way.
  expect(save).toHaveBeenCalledWith("chg_ready", expect.objectContaining({ choices: [{ index: 0, choice: "keep" }] }));
  expect(approve).not.toHaveBeenCalled();
  expect(turnFor("chg_ready").querySelector('[role="alert"]')).toBeNull();
  await release();
  await act(async () => {});
  // With the list in, the pass goes in with the skipped footage kept.
  expect(approve.mock.calls).toEqual([["chg_ready", undefined, [0]]]);
});

it("doesn't ask for a call to be made again when its save was refused because the pass has moved on", async () => {
  const { save } = finishedPass();
  useProjectStore.setState({ approve: vi.fn().mockResolvedValue({ outcome: "applied" }) });
  save.mockRejectedValueOnce(new ScarletApiError(409, "cut_review_stale", "This pass isn’t waiting on your calls any more."));
  await show();
  await reviewCalls();
  await press("x");
  expect(turnFor("chg_ready").querySelector('[role="alert"]')?.textContent).toBe("Couldn’t save this call: This pass isn’t waiting on your calls any more.");
});

it("keeps saying a call's save failed while that call is undecided, though a later call's save lands", async () => {
  const { save } = finishedPass();
  const approve = vi.fn().mockResolvedValue({ outcome: "applied" });
  useProjectStore.setState({ approve });
  save.mockRejectedValueOnce(new TypeError("Failed to fetch"));
  const NOT_SAVED = "Couldn’t save this call: Scarlet isn’t responding right now. Press Keep or Reject edit again.";
  await show();
  await reviewCalls();
  const alert = () => turnFor("chg_ready").querySelector('[role="alert"]')?.textContent;
  await press("x");
  expect(alert()).toBe(NOT_SAVED);
  // The editor opens the next call, and its save lands. The skip that didn't reach the engine is back with the
  // editor, and the line saying why stays: the decision doesn't vanish without a word.
  await click(columnRows("Needs review")[1]!);
  await press("k");
  expect(save.mock.lastCall![1].choices).toEqual([{ index: 1, choice: "cut" }]);
  expect(alert()).toBe(NOT_SAVED);
  expect(waitingCount()).toBe("2 need you");
  expect(approve).not.toHaveBeenCalled();
  // Made again and saved, the line goes.
  await click(passRow(STAGED[0]!.reason));
  await press("x");
  expect(save.mock.lastCall![1].choices).toEqual(expect.arrayContaining([{ index: 0, choice: "keep" }, { index: 1, choice: "cut" }]));
  expect(alert()).toBeUndefined();
  expect(waitingCount()).toBe("1 needs you");
});

it("keeps the call on screen on its cut when the pass saves its next part", async () => {
  const { save, hold, release } = runningPass();
  const listen = vi.spyOn(player, "audition");
  await show();
  await act(async () => {});
  await openCall("Repeated aside.");
  expect(onVideo()).toBe("Showing cut at 0:11 · After");
  expect(listen).toHaveBeenLastCalledWith({ start: 9, end: 15, skips: [{ start: 11, end: 12, removed: true }] }, expect.any(Number));
  const listens = listen.mock.calls.length;
  // The editor opens the call's transcript in the chat to read the passage.
  const card = call();
  const script = () => transcriptLink();
  await click(script());
  expect(script().getAttribute("aria-expanded")).toBe("true");
  // The next part stages one more cut ahead of it and comes back as a new proposal. The card stays on its cut, now the
  // fourth, before the new proposal's cut list has even arrived, and the listen isn't started again.
  hold("chg_ready_part2");
  await nextPart({ cutReasons: [STAGED[0]!, STAGED[1]!, { start: 8.5, end: 9.5, reason: "A second try at the line." }, STAGED[2]!] });
  expect(call().querySelector(".edit-card-title")?.textContent).toBe("Repeated aside.");
  expect(onVideo()).toBe("Showing cut at 0:11 · After");
  await release();
  expect(onVideo()).toBe("Showing cut at 0:11 · After");
  expect(listen).toHaveBeenCalledTimes(listens);
  // It is the same card throughout, and its transcript is still open on the passage.
  expect(call()).toBe(card);
  expect(script().getAttribute("aria-expanded")).toBe("true");
  expect(openHead()!.querySelector(".edit-passage")).not.toBeNull();
  // Revise, Skip and Approve still mean that cut, in the proposal that's waiting now.
  await press("r");
  expect(container.querySelector(".simple-target")?.textContent).toContain("Revising the cut at 0:11");
  expect(useUiStore.getState().agentContext).toMatchObject({ changeId: "chg_ready_part2", cutIndex: 3, time: 11, end: 12 });
  await press("x");
  expect(save).toHaveBeenLastCalledWith("chg_ready_part2", expect.objectContaining({ choices: [{ index: 3, choice: "keep" }] }));
  // The next call opens folded again.
  await openWaiting();
  expect(onVideo()).toBe("Showing cut at 0:02 · After");
  expect(script().getAttribute("aria-expanded")).toBe("false");
  expect(openHead()!.querySelector(".edit-passage")).toBeNull();
});

it("makes a call while the new proposal's cut list is still on its way", async () => {
  const { save, hold } = runningPass();
  await show();
  await act(async () => {});
  await openCall("Repeated aside.");
  hold("chg_ready_part2");
  await nextPart({ cutReasons: [STAGED[0]!, STAGED[1]!, { start: 8.5, end: 9.5, reason: "A second try at the line." }, STAGED[2]!] });
  expect([waitingCount(), passRows().length]).toEqual(["4 need you", 4]);
  await press("x");
  expect(save).toHaveBeenLastCalledWith("chg_ready_part2", expect.objectContaining({ choices: [{ index: 3, choice: "keep" }] }));
  // Rejected, the cut closes and the next one waits to be opened.
  expect(call()).toBeNull();
  await openWaiting();
  expect(onVideo()).toBe("Showing cut at 0:02 · After");
});

it("counts a pass's cuts as its review will while the cut list is still on its way", async () => {
  const { hold, release } = runningPass([...PAIR, STAGED[2]!]);
  hold("chg_ready");
  await show();
  await act(async () => {});
  // Three staged cuts, two of which touch: two cuts, before the list says so and after.
  expect([waitingCount(), passRows().length]).toEqual(["2 need you", 2]);
  await release();
  expect([waitingCount(), passRows().length]).toEqual(["2 need you", 2]);
});

it("holds After until the pass's cut list is in or has failed, and plays Before meanwhile", async () => {
  runningPass();
  const listen = vi.spyOn(player, "audition");
  let fail = (_: Error) => {};
  vi.spyOn(api, "cutReview").mockImplementation(() => new Promise((_resolve, reject) => { fail = reject; }));
  await show();
  await act(async () => {});
  await openCall("Repeated aside.");
  // After would change players once the list arrives, so it waits. Before needs nothing from the list.
  expect(listen).not.toHaveBeenCalled();
  await press("\\");
  expect(listen).toHaveBeenLastCalledWith({ start: 9, end: 14, skips: [] }, expect.any(Number));
  await press("\\");
  expect(listen).toHaveBeenCalledTimes(1);
  // The list can't be had. After plays by stepping over the cut.
  await act(async () => fail(new Error("Engine unreachable")));
  expect(listen).toHaveBeenLastCalledWith({ start: 9, end: 15, skips: [{ start: 11, end: 12, removed: true }] }, expect.any(Number));
});

it("plays a call of a pass that has no cut list of its own", async () => {
  runningPass();
  const listen = vi.spyOn(player, "audition");
  vi.spyOn(api, "cutReview").mockResolvedValue({ review: null });
  await show();
  await act(async () => {});
  // Without a list only the cut Scarlet asked about is a call.
  await openCall("Breath before the price.");
  expect(listen).toHaveBeenLastCalledWith({ start: 4, end: 10, skips: [{ start: 6, end: 7, removed: true }] }, expect.any(Number));
});

it("keeps the other calls' dots on the timeline while a call is open, so one press reaches the next", async () => {
  runningPass();
  await show();
  await act(async () => {});
  const dots = () => [...container.querySelectorAll<HTMLElement>(".simple-timeline-mark")];
  expect(dots()).toHaveLength(3);
  // Waiting calls are dots only, as any cut is: nothing is drawn over the footage they'd take out until one is open.
  expect(container.querySelector(".simple-timeline-band, .simple-timeline-cut")).toBeNull();
  // The open call's dot is lit at the start of its band. The calls still waiting that are in view keep theirs. Its band
  // has a dashed edge while it still waits on the editor's decision.
  await openCall("Breath before the price.");
  expect(container.querySelector(".simple-timeline-band")?.classList.contains("is-proposed")).toBe(true);
  // Its footage isn't out of the video yet, so the band has a dashed edge and names the cut's length.
  expect(container.querySelector(".simple-timeline-band")?.textContent).toBe("Cut · 1.0 s");
  expect(dots().map(d => [d.dataset.state, d.classList.contains("is-on")])).toEqual([["check", false], ["check", true], ["check", false]]);
  // A press on one opens that call in the card, and the timeline zooms to it.
  const strip = container.querySelector<HTMLElement>(".simple-timeline-hover")!;
  strip.getBoundingClientRect = () => ({ left: 0, width: 1000 }) as DOMRect;
  await act(async () => { strip.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, isPrimary: true, button: 0, pointerId: 1, clientX: parseFloat(dots()[2]!.style.left) * 10 })); });
  await act(async () => {});
  expect(onVideo()).toBe("Showing cut at 0:11 · After");
  // Its dot is lit: the last one, the cut at 0:11.
  expect(dots().map(d => d.classList.contains("is-on")).indexOf(true)).toBe(dots().length - 1);
  // Zoomed out to the whole video (0), the other calls are there to see and to press without closing this one.
  await press("0");
  expect(call()).not.toBeNull();
  expect(dots()).toHaveLength(3);
});

/**
 * The running pass has already applied a part: a cut joined right after the call at 0:06, which took 7.04–8.04 s out of
 * the version before it. The working cut is that version without it.
 */
const appliedPart = (baseFails = false) => {
  const base = { ...data.timeline!, version: "ver_base" };
  data = { ...data, timeline: { ...applyOps(base, [{ op: "rippleDelete", start: 7.04, end: 8.04 }]), version: data.project.head! } };
  useProjectStore.setState({ current: data });
  runningPass();
  const ready = data.changes.find(c => c.id === "chg_ready")!;
  const part = { ...ready, id: "chg_part", intent: "requested" as const, state: "approved" as const, cutAssessments: undefined, cutChoices: undefined,
    cutReasons: [{ start: 7.04, end: 8.04, reason: "Beautiful. The detail, the, the" }], createdAt: new Date(Date.parse(ready.createdAt!) - 60_000).toISOString() };
  data = { ...data, changes: data.changes.flatMap(c => c.id === "chg_ready" ? [part, c] : [c]),
    tasks: data.tasks.map(t => t.id === "task_done" ? { ...t, changeIds: [part.id, ...t.changeIds] } : t) };
  useProjectStore.setState({ current: data });
  const passThread = threadWith("chg_ready").id;
  vi.spyOn(api, "threadEdits").mockImplementation(async (_project, threadId) => ({ version: data.project.head!, edits: threadId !== passThread ? [] : [
    { changeId: "chg_part", spot: 0, label: "Beautiful. The detail, the, the", range: { start: 5.54, end: 8.54 }, at: 7.04,
      beforeCut: { version: "ver_base", removed: { start: 7.04, end: 8.04 } }, previous: [] }] }));
  vi.spyOn(api, "timeline").mockImplementation(async (_project, version) => {
    if (version !== "ver_base") return { timeline: useProjectStore.getState().current!.timeline! };
    if (baseFails) throw new Error("Couldn’t read that version");
    return { timeline: base };
  });
};
/** Ranges to the hundredth of a second: where a version's footage sits is worked out from its clips. */
const rounded = (ranges: readonly { start: number; end: number }[]) => ranges.map(r => [r.start, r.end].map(t => Math.round(t * 100) / 100));

it("shows the cuts already in the video around an open call as grey gaps, After stepping over them, and opens one's edit from a click in it", async () => {
  appliedPart();
  const listen = vi.spyOn(player, "audition");
  await show();
  await act(async () => {});
  const gaps = () => [...container.querySelectorAll<HTMLElement>(".simple-timeline-gap")];
  // With nothing open the timeline marks only what needs the editor.
  expect(gaps()).toEqual([]);
  // The call is shown on the version that still has the cut's footage, which is grey and named by its time now.
  await openCall("Breath before the price.");
  await act(async () => {});
  expect(gaps().map(gap => [gap.textContent, gap.classList.contains("is-skipped")])).toEqual([["Cut at 0:07", true]]);
  // The call's own band names the cut and its length.
  expect(container.querySelector(".simple-timeline-band")?.textContent).toBe("Cut · 1.0 s");
  expect(onVideo()).toBe("Showing cut at 0:06 · After");
  expect(markStates()).toEqual(["check", "check", "check"]);
  // After plays as the video runs now: over the call's footage, then over the cut's.
  expect(rounded(listen.mock.lastCall![0].skips)).toEqual([[6, 7], [7.04, 8.04]]);

  // A click on it opens the cut that took that footage out, in place of the call (the editor asked for it on 2026-11-30).
  await act(async () => {
    gaps()[0]!.dispatchEvent(new PointerEvent("pointerdown", { pointerId: 1, isPrimary: true, button: 0, bubbles: true }));
    gaps()[0]!.dispatchEvent(new PointerEvent("pointerup", { pointerId: 1, isPrimary: true, button: 0, bubbles: true }));
  });
  await act(async () => {});
  expect(usePlayerStore.getState().scrubGesture).toBeUndefined();
  expect(container.querySelector(".edit-card")?.textContent).toContain("Beautiful. The detail, the, the");
  expect(container.querySelector(".edit-card .edit-card-count")?.textContent).not.toBe("Cut 0:06");
});

it("keeps an open call card open when Esc cancels a timeline edge drag, and closes it on the next Esc", async () => {
  appliedPart();
  await show();
  await act(async () => {});
  await openCall("Breath before the price.");
  await act(async () => {});
  const handle = container.querySelector<HTMLElement>("[data-cut-handle]")!;
  expect(handle).not.toBeNull();
  await act(async () => {
    handle.dispatchEvent(new PointerEvent("pointerdown", { pointerId: 7, button: 0, isPrimary: true, clientX: 400, bubbles: true }));
  });
  await act(async () => {
    document.dispatchEvent(new PointerEvent("pointermove", { pointerId: 7, clientX: 460, bubbles: true }));
    await new Promise(requestAnimationFrame);
  });
  expect(handle.classList.contains("is-held")).toBe(true);
  await press("Escape");
  expect(call()).not.toBeNull();
  expect(handle.classList.contains("is-held")).toBe(false);
  await press("Escape");
  expect(call()).toBeNull();
});

it("keeps a call on the working cut, with no gaps, when the version that has the footage around it can't be read", async () => {
  appliedPart(true);
  const listen = vi.spyOn(player, "audition");
  await show();
  await act(async () => {});
  await openCall("Breath before the price.");
  await act(async () => {});
  expect(container.querySelector(".simple-timeline-gap")).toBeNull();
  expect(rounded(listen.mock.lastCall![0].skips)).toEqual([[6, 7]]);
});

it("shows an open call’s transcript in working time and keeps word seeks and questions on the reviewed footage", async () => {
  appliedPart();
  const seek = vi.spyOn(player, "seek");
  await show();
  await act(async () => {});
  await openCall("Breath before the price.");
  await act(async () => {});
  expect(container.querySelector(".simple-timeline-gap")).not.toBeNull();
  await openTranscript();
  const word = (text: string) => [...container.querySelectorAll<HTMLElement>(".simple-transcript [data-w]")].find(w => w.textContent === text)!;
  // The cut at 0:07 took "editing. Three" out of the working cut. The call is shown on the version that still has it,
  // and the transcript labels those words on the working clock, including the offset inside the cut.
  expect(["for", "editing.", "Three", "things"].map(text => word(text)?.title)).toEqual(["0:06 · Host", "0:06 · Host", "0:07 +0:00.790 · Host", "0:07 · Host"]);
  await click(word("things"));
  expect(seek.mock.lastCall?.[0]).toBeGreaterThan(8);
  // Words chosen in the call's passage stay about that call, on the version it is shown on.
  await askAboutWord(Number(word("useful").dataset.w));
  expect(boxTag()).toBe("Cut at 0:06");
  expect(useUiStore.getState().agentContext).toMatchObject({ changeId: "chg_ready", cutIndex: 1, version: "ver_base", label: "“useful”" });
});

it("plays a call's cut footage from a click inside its passage on the timeline", async () => {
  runningPass();
  const listen = vi.spyOn(player, "audition");
  vi.spyOn(api, "cutReview").mockResolvedValue({ review: null });
  await show();
  await act(async () => {});
  await openCall("Breath before the price.");
  const band = () => container.querySelector<HTMLElement>(".simple-timeline-band")!;
  // After steps over the cut, so its passage takes a click.
  expect(beforeIcon(call())).toEqual(["BeforeAfter\\", "Before", "false", "Play Before (\\)"]);
  expect(band().classList.contains("is-live")).toBe(true);
  // Without layout the click lands on the passage's first frame. Before plays from there, and its icon lights with a flash.
  await act(async () => { band().dispatchEvent(new PointerEvent("pointerdown", { pointerId: 1, isPrimary: true, button: 0, bubbles: true })); });
  expect(listen).toHaveBeenLastCalledWith({ start: 4, end: 9, skips: [], from: 6, through: true }, expect.any(Number));
  expect(usePlayerStore.getState().scrubGesture).toBeUndefined();
  expect(beforeIcon(call())).toEqual(["BeforeAfter\\", "Before", "true", "Back to After (\\)"]);
  expect(call().querySelector(".edit-card-before.is-flash")).not.toBeNull();
  // On Before the passage plays, and scrubs as any footage.
  expect(band().classList.contains("is-live")).toBe(false);
  // The icon goes back to how the video would run, from the top of the listen.
  await click(call().querySelector(".edit-card-before")!);
  expect(listen).toHaveBeenLastCalledWith({ start: 4, end: 10, skips: [{ start: 6, end: 7, removed: true }] }, expect.any(Number));
  expect(beforeIcon(call())).toEqual(["BeforeAfter\\", "Before", "false", "Play Before (\\)"]);
  expect(call().querySelector(".edit-card-before.is-flash")).toBeNull();
  // Lit again by a click in the passage, then its row in the chat pressed again: the card stays, and the cut plays from
  // the top as the video runs, unlit.
  await act(async () => { band().dispatchEvent(new PointerEvent("pointerdown", { pointerId: 1, isPrimary: true, button: 0, bubbles: true })); });
  expect(beforeIcon(call())?.[2]).toBe("true");
  const listens = listen.mock.calls.length;
  await click(passRows().find(r => r.textContent?.includes("Breath before the price."))!);
  expect(beforeIcon(call())).toEqual(["BeforeAfter\\", "Before", "false", "Play Before (\\)"]);
  expect(listen.mock.calls.length).toBe(listens + 1);
  expect(listen).toHaveBeenLastCalledWith({ start: 4, end: 10, skips: [{ start: 6, end: 7, removed: true }] }, expect.any(Number));
});

it("plays just the selected call when another is within earshot and keeps playing when the pass saves a part", async () => {
  const cuts = [STAGED[0]!, STAGED[1]!, { start: 8.5, end: 9.5, reason: "A second try at the line." }, STAGED[2]!];
  const { hold, release } = runningPass(cuts);
  const listen = vi.spyOn(player, "audition");
  const ended = vi.fn();
  listen.mockImplementation(() => ended);
  await show();
  await act(async () => {});
  await openCall("Breath before the price.");
  expect(listen).toHaveBeenLastCalledWith({ start: 4, end: 10, skips: [{ start: 6, end: 7, removed: true }] }, expect.any(Number));
  expect(listen).toHaveBeenCalledTimes(1);
  expect(api.cutReviewDraft).toHaveBeenCalledWith("chg_ready", [0, 2, 3], data.timeline!.version, expect.any(AbortSignal));
  expect(player.mediaTime(6.5)).toBe(6);
  expect(player.mediaTime(9.5)).toBe(8.5);
  hold("chg_ready_part2");
  await nextPart({ cutReasons: [...cuts, { start: 14, end: 15, reason: "A cough." }] });
  await release();
  expect(onVideo()).toBe("Showing cut at 0:06 · After");
  expect(listen).toHaveBeenCalledTimes(1);
  expect(ended).not.toHaveBeenCalled();
});

it("keeps a call on its cut as the pass's cut list does when staged cuts touch", async () => {
  // Two of the four staged ranges share an edge, so the pass lists three cuts.
  const { save, hold, release } = runningPass([...PAIR, STAGED[1]!, STAGED[2]!]);
  await show();
  await act(async () => {});
  await openCall("Repeated aside.");
  expect(onVideo()).toBe("Showing cut at 0:11 · After");
  hold("chg_ready_part2");
  await nextPart({ cutReasons: [...PAIR, STAGED[1]!, { start: 8.5, end: 9.5, reason: "A second try at the line." }, STAGED[2]!] });
  // The card is still on the aside, the fourth cut of four, before the new cut list arrives and after.
  expect(call().querySelector(".edit-card-title")?.textContent).toBe("Repeated aside.");
  expect(onVideo()).toBe("Showing cut at 0:11 · After");
  await release();
  expect(call().querySelector(".edit-card-title")?.textContent).toBe("Repeated aside.");
  expect(onVideo()).toBe("Showing cut at 0:11 · After");
  // Approve approves that cut and no other.
  await press("k");
  expect(save).toHaveBeenLastCalledWith("chg_ready_part2", expect.objectContaining({ choices: [{ index: 3, choice: "cut" }] }));
});

it("keeps staged cuts a frame apart as two cuts while the cut list is on its way", async () => {
  const frame = 1 / data.project.settings.fps;
  const { hold } = runningPass([{ start: 2, end: 3, reason: "An um." }, { start: 3 + frame, end: 4, reason: "A false start." }, STAGED[1]!, STAGED[2]!]);
  hold("chg_ready");
  await show();
  await act(async () => {});
  expect(waitingCount()).toBe("4 need you");
});

it("plays a call straight through while the pass saves its next parts, and takes them up once the video stops", async () => {
  runningPass();
  const listen = vi.spyOn(player, "audition");
  const drafts = vi.spyOn(api, "cutReviewDraft");
  await show();
  await act(async () => {});
  await openCall("Repeated aside.");
  expect(usePlayerStore.getState().playing).toBe(true);
  expect(onVideo()).toBe("Showing cut at 0:11 · After");
  const listens = listen.mock.calls.length;
  const head = useShownCutStore.getState().head;
  const video = container.querySelector("video");
  // While the call plays, the next part applies a 1.5 s cut ahead of it and stages one more: a new working cut and a new
  // proposal on it. Neither reaches the card or the player yet, so the listen plays on as it began.
  await nextPart({ cutReasons: [STAGED[0]!, { start: 3.3, end: 3.6, reason: "A second try at the line." }, { ...STAGED[1]!, start: 4.5, end: 5.5 },
    { ...STAGED[2]!, start: 9.5, end: 10.5 }] }, [{ start: 4, end: 5.5, reason: "Dead air." }], { whilePlaying: true });
  await act(async () => {});
  expect(useShownCutStore.getState().head).toBe(head);
  expect(onVideo()).toBe("Showing cut at 0:11 · After");
  expect(call().querySelector(".edit-card-title")?.textContent).toBe("Repeated aside.");
  expect(listen).toHaveBeenCalledTimes(listens);
  expect(container.querySelector("video")).toBe(video);
  expect(container.querySelector(".caught-up-notice")?.textContent).toContain("New edits ready");
  // Nothing is drafted or prepared on the newer working cut meanwhile: the listen's own version stays as it is.
  expect(drafts.mock.calls.map(call => call[2])).not.toContain("ver_part2");
  // Paused, the card goes onto the newest part, on the same cut, now the fourth and 1.5 s earlier. The listen isn't
  // started again: it is taken up where it is, paused.
  await pauses();
  await act(async () => {});
  expect(useShownCutStore.getState().head).toBe("ver_part2");
  expect(onVideo()).toBe("Showing cut at 0:09 · After");
  expect(call().querySelector(".edit-card-title")?.textContent).toBe("Repeated aside.");
  expect(listen.mock.calls.slice(listens).every(call => call[2] === true)).toBe(true);
});

it("follows the call's cut, and a revision aimed at it, when the next part's confident cuts move it earlier", async () => {
  const { save, hold, release } = runningPass();
  const listen = vi.spyOn(player, "audition");
  await show();
  await act(async () => {});
  await openCall("Repeated aside.");
  await press("r");
  expect(container.querySelector(".simple-target")?.textContent).toContain("Revising the cut at 0:11");
  const aimedBefore = useUiStore.getState().agentContext;
  const listens = listen.mock.calls.length;
  // The next part applies a 1.5 s cut ahead of the call and another after it. On the new version the staged cuts
  // past the first sit 1.5 s earlier; the cut after the call doesn't move it.
  hold("chg_ready_part2");
  await nextPart({ cutReasons: [STAGED[0]!, { ...STAGED[1]!, start: 4.5, end: 5.5 }, { ...STAGED[2]!, start: 9.5, end: 10.5 }] },
    [{ start: 4, end: 5.5, reason: "Dead air." }, { start: 13, end: 14, reason: "A cough." }]);
  expect(call().querySelector(".edit-card-title")?.textContent).toBe("Repeated aside.");
  expect(onVideo()).toBe("Showing cut at 0:09 · After");
  // The listen waits for the new cut list and then starts once, on the cut where it is now.
  expect(listen).toHaveBeenCalledTimes(listens);
  await release();
  expect(listen).toHaveBeenCalledTimes(listens + 1);
  // The editor didn't choose it again: it is taken up where it is, and stays paused if they paused it.
  expect(listen).toHaveBeenLastCalledWith({ start: 7.5, end: 13.5, skips: [{ start: 9.5, end: 10.5, removed: true }] }, expect.any(Number), true);
  // The message box is still aimed at that cut, where it is now.
  expect(container.querySelector(".simple-target")?.textContent).toContain("Revising the cut at 0:09");
  expect(useUiStore.getState().agentContext).toMatchObject({ changeId: "chg_ready_part2", version: "ver_part2", cutIndex: 2, time: 9.5, end: 10.5 });
  // A message that was already on its way with the target as it was still clears it when it lands.
  const box = useUiStore.getState();
  await act(async () => box.clearSentDraft(box.draftOwner, { agentDraft: box.agentDraft, agentContext: aimedBefore }));
  expect(useUiStore.getState().agentContext).toBeNull();
  await press("k");
  expect(save).toHaveBeenLastCalledWith("chg_ready_part2", expect.objectContaining({ fromVersion: "ver_part2", choices: [{ index: 2, choice: "cut" }] }));
});

it("moves a Before listen once, onto the new working cut, when a part applies a cut ahead of the call", async () => {
  runningPass();
  const listen = vi.spyOn(player, "audition");
  await show();
  await act(async () => {});
  await openCall("Repeated aside.");
  await press("\\");
  expect(listen).toHaveBeenLastCalledWith({ start: 9, end: 14, skips: [] }, expect.any(Number));
  // The editor is a second into the listen.
  await act(async () => usePlayerStore.getState().setTime(10));
  const listens = listen.mock.calls.length;
  // The cut sits 1.5 s earlier on the new version. The listen waits for that working cut instead of playing the old one at the new place.
  await nextPart({ cutReasons: [STAGED[0]!, { ...STAGED[1]!, start: 4.5, end: 5.5 }, { ...STAGED[2]!, start: 9.5, end: 10.5 }] }, [{ start: 4, end: 5.5, reason: "Dead air." }]);
  await act(async () => {});
  expect(onVideo()).toBe("Showing cut at 0:09 · Before");
  expect(listen).toHaveBeenCalledTimes(listens + 1);
  expect(listen).toHaveBeenLastCalledWith({ start: 7.5, end: 12.5, skips: [] }, expect.any(Number), true);
  // The playhead is on the footage it was on, which sits 1.5 s earlier too.
  expect(usePlayerStore.getState().time).toBe(8.5);
});

/** Where each waiting call's dot sits on the timeline, in seconds of the working cut. */
const callDots = () => {
  const duration = timelineDuration(useProjectStore.getState().current!.timeline!);
  return [...container.querySelectorAll<HTMLElement>('.simple-timeline-mark[data-state="check"]')].map(d => Math.round(parseFloat(d.style.left) * duration) / 100);
};
/** A request in the pass's own thread (an undo, a revision of an applied cut) changes the edit while the pass's calls wait. The pass stays on its version. */
/** Another request moves the working cut on. A call that plays holds its working cut until it stops, so the editor has paused. */
const workingCutMoves = async (start: number, end: number) => {
  await pauses();
  await event(d => ({ ...d, project: { ...d.project, head: "ver_moved" },
    timeline: { ...applyOps(d.timeline!, [{ op: "rippleDelete" as const, start, end }]), version: "ver_moved" } }));
};
/**
 * Opens the open call's transcript, and says which footage its words are read from: the recording and the stretch of
 * it that the passage asks other takes for. Nothing when the row only waits, with no timeline to read on.
 */
const callWords = async () => {
  vi.mocked(api.retakes).mockClear();
  await click(call().querySelector(".edit-card-words")!);
  if (!call().querySelector('[aria-label="Words cut here"]')) return undefined;
  const [, mediaId, start, end] = vi.mocked(api.retakes).mock.lastCall!;
  return { mediaId, start: Math.round(start * 1000) / 1000, end: Math.round(end * 1000) / 1000 };
};
/** The footage a cut staged on `timeline` takes out, as callWords reports it. */
const footage = (timeline: ProjectData["timeline"], cut: Staged) => {
  const source = cutSource(timeline!, data.media, cut)!;
  return { mediaId: source.mediaId, start: Math.round(source.start * 1000) / 1000, end: Math.round(source.end * 1000) / 1000 };
};
const clickBand = () => act(async () => { container.querySelector<HTMLElement>(".simple-timeline-band")!
  .dispatchEvent(new PointerEvent("pointerdown", { pointerId: 1, isPrimary: true, button: 0, bubbles: true })); });

it("places a staged cut on the working cut by its footage, as the engine carries it, or not at all", () => {
  const cut = { start: 6, end: 7 };
  const onto = (map: TimeMap) => ({ map, timeline: data.timeline! });
  // The working cut is the pass's version: the cut is where it was staged.
  expect(cutOnWorkingCut(cut, undefined, 30)).toBe(cut);
  // Its start is read as the footage that begins there and its end as the footage that ends there.
  expect(cutOnWorkingCut(cut, onto((t, side) => t === 6 && side === "right" ? 5 : t === 7 && side === "left" ? 6 : null), 30)).toEqual({ start: 5, end: 6 });
  // An edge whose footage is gone.
  expect(cutOnWorkingCut(cut, onto(t => t === 6 ? null : t), 30)).toBeUndefined();
  expect(cutOnWorkingCut(cut, onto(t => t === 7 ? null : t), 30)).toBeUndefined();
  // Both edges are there and what lies between them isn't what was staged: some of it came out, or footage went back in.
  expect(cutOnWorkingCut(cut, onto(t => t > 6.5 ? t - 0.6 : t), 30)).toBeUndefined();
  expect(cutOnWorkingCut(cut, onto(t => t > 6.5 ? t + 2 : t), 30)).toBeUndefined();
  // The engine takes a cut whose length is off by up to a frame and a hundredth of a second, and no more.
  expect(cutOnWorkingCut(cut, onto(t => t > 6.5 ? t + 0.04 : t), 30)).toEqual({ start: 6, end: 7.04 });
  expect(cutOnWorkingCut(cut, onto(t => t > 6.5 ? t + 0.05 : t), 30)).toBeUndefined();
});

it("prepares waiting calls before the first click and skips a call the editor already decided", async () => {
  const prepare = vi.mocked(api.preparePlayback);
  const listen = vi.spyOn(player, "audition");
  runningPass();
  await event(d => ({ ...d, changes: d.changes.map(c => c.id === "chg_ready"
    ? { ...c, cutChoices: [{ index: 1, start: STAGED[1]!.start, end: STAGED[1]!.end, choice: "keep" }] } : c) }));
  await show();
  expect(call()).toBeNull();
  expect(listen).not.toHaveBeenCalled();
  // A call's Before asks for [lead-in, end, start]. Ordinary edits on this same
  // timeline ask for section starts in ascending order.
  const warmed = prepare.mock.calls.filter(([, version, times]) => version === data.timeline!.version && times[1]! > times[2]!)
    .map(([, , positions]) => positions);
  expect(warmed.sort((a, b) => a[0]! - b[0]!)).toEqual([[0, 3, 2], [9, 12, 11]]);
  await reviewCalls();
  expect(call().querySelector(".edit-card-count")?.textContent).toBe("Cut 0:02");
  const listens = listen.mock.calls.length;
  await act(async () => usePlayerStore.setState({ playing: true, playbackReady: true }));
  // The cut at 0:06 has a decision. While the one at 0:02 plays, prepare the uncut lead-in to the one at 0:11.
  await vi.waitFor(() => expect(prepare).toHaveBeenCalledWith(PRJ, data.timeline!.version, expect.arrayContaining([9]), expect.any(AbortSignal)));
  expect(listen).toHaveBeenCalledTimes(listens);
  expect(call().querySelector(".edit-card-count")?.textContent).toBe("Cut 0:02");
  await press("k");
  expect(call().querySelector(".edit-card-count")?.textContent).toBe("Cut 0:11");
});

it("marks, shades and plays a waiting call where its footage sits once the working cut has moved on from the pass's version", async () => {
  finishedPass();
  const listen = vi.spyOn(player, "audition");
  const stagedOn = data.timeline!;
  await show();
  await act(async () => {});
  expect(callDots()).toEqual([2, 6, 11]);
  // A second comes out ahead of every call. The calls are still staged on the version before that.
  await workingCutMoves(0.2, 1.2);
  await act(async () => {});
  const staged = useProjectStore.getState().current!.changes.find(c => c.id === "chg_ready")!.fromVersion;
  expect(staged).not.toBe("ver_moved");
  // Each dot is on the footage its call would take out, a second earlier than the pass's own clock says.
  expect(callDots()).toEqual([1, 5, 10]);
  // Both the splice and the uncut source are prepared on the new head before the first click.
  const draft = vi.mocked(api.cutReviewDraft);
  const warmRequestCount = draft.mock.calls.length;
  expect(draft).toHaveBeenCalledWith("chg_ready", [0, 1], "ver_moved", expect.any(AbortSignal));
  expect(api.preparePlayback).toHaveBeenCalledWith(PRJ, "only-chg_ready-2-ver_moved", expect.arrayContaining([8]), expect.any(AbortSignal));
  // The aside's call isn't parked. Its verified plan still starts it synchronously while the next cache lookup is pending.
  const readFiles = vi.spyOn(api, "renders").mockImplementation(async () => new Promise(() => {}));
  await openCall("Repeated aside.");
  expect(draft.mock.calls.length).toBe(warmRequestCount);
  readFiles.mockResolvedValue({ renders: [] });
  expect(call().querySelector(".edit-card-count")?.textContent).toBe("Cut 0:10");
  expect(onVideo()).toBe("Showing cut at 0:10 · After");
  expect(listen).toHaveBeenLastCalledWith({ start: 8, end: 14, skips: [{ start: 10, end: 11, removed: true }] }, expect.any(Number));
  expect(api.cutReviewDraft).toHaveBeenCalledWith("chg_ready", [0, 1], "ver_moved", expect.any(AbortSignal));
  expect(player.mediaTime(10.5)).toBe(10);
  expect(player.mediaTime(12)).toBe(11);
  // So is its shaded passage: a click inside it plays the cut footage from the passage's first frame.
  await clickBand();
  expect(listen).toHaveBeenLastCalledWith({ start: 8, end: 13, skips: [], from: 10, through: true }, expect.any(Number));
  await press("\\");
  expect(listen).toHaveBeenLastCalledWith({ start: 8, end: 14, skips: [{ start: 10, end: 11, removed: true }] }, expect.any(Number));
  // Its words are the cut's own footage, read where that sits on the working cut.
  expect(await callWords()).toEqual(footage(stagedOn, STAGED[2]!));
  // A revision is aimed as before, at the cut as it is staged on the pass's version. The line over the box names the
  // cut as the label on the video and its dot do.
  await press("r");
  expect(container.querySelector(".simple-target")?.textContent).toContain("Revising the cut at 0:10");
  expect(useUiStore.getState().agentContext).toMatchObject({ changeId: "chg_ready", cutIndex: 2, version: staged, time: 11, end: 12 });
});

it("starts a streamed audition on first opening a call under StrictMode", async () => {
  runningPass();
  const open = vi.spyOn(await import("../lib/cutStream"), "openCutStream").mockImplementation(() => ({
    seek: vi.fn(), finishSeek: vi.fn(), dispose: vi.fn(), sourceTime: () => 0, bufferThrough: vi.fn(async () => {}),
  }));
  const play = vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue(undefined);
  await act(async () => root.render(<StrictMode><MemoryRouter><SimpleWorkspace /></MemoryRouter></StrictMode>));
  await openCall("Repeated aside.");
  // StrictMode may dispose an idle preparation and the parked Before can open its own
  // decoder. The transport must start the live After on the visible element exactly once.
  const visible = player.element();
  expect(visible?.closest("[data-parked]")).toBeNull();
  const sessions = open.mock.calls.flatMap(([element], i) => element === visible ? [open.mock.results[i]!.value!] : []);
  const live = sessions.filter(session => !vi.mocked(session.dispose).mock.calls.length);
  expect(live).toHaveLength(1);
  expect(live[0]!.bufferThrough).toHaveBeenCalledTimes(1);
  expect(play.mock.contexts.filter(el => el === visible)).toHaveLength(1);
});

it("holds After for a single-call preview, lets Before play, and plays After over the working cut when the preview fails", async () => {
  runningPass();
  await event(d => ({ ...d, project: { ...d.project, mediaPaused: true } }));
  await show();
  await workingCutMoves(0.2, 1.2);
  const listen = vi.spyOn(player, "audition");
  let finish!: () => void;
  const draft = vi.mocked(api.cutReviewDraft);
  draft.mockImplementationOnce(async () => { await new Promise<void>(resolve => { finish = resolve; }); return {}; });
  await openCall("Repeated aside.");
  expect(listen).not.toHaveBeenCalled();
  await press("\\");
  expect(listen).toHaveBeenCalledTimes(1);
  expect(player.mediaTime(10.5)).toBe(10.5);
  await act(async () => finish());
  expect(listen).toHaveBeenCalledTimes(1);
  draft.mockRejectedValue(new Error("Preview unavailable"));
  await press("\\");
  // The engine couldn't build the one-cut version. After isn't held behind a Retry that asks for it again: it plays
  // over the working cut, stepping over the cut's footage, as it did before the engine built these.
  expect(listen).toHaveBeenCalledTimes(2);
  expect(listen).toHaveBeenLastCalledWith({ start: 8, end: 14, skips: [{ start: 10, end: 11, removed: true }] }, expect.any(Number));
  expect(container.querySelector(".watch-monitor")!.textContent).not.toContain("Couldn’t open this version.");
});

it("keeps an open call's listen on its footage when the working cut moves under it", async () => {
  finishedPass();
  const listen = vi.spyOn(player, "audition");
  await show();
  await act(async () => {});
  await openCall("Repeated aside.");
  expect(listen).toHaveBeenLastCalledWith({ start: 9, end: 15, skips: [{ start: 11, end: 12, removed: true }] }, expect.any(Number));
  // The editor is a second and a half into the listen, and has aimed a revision at the cut.
  await act(async () => usePlayerStore.getState().setTime(10.5));
  await press("r");
  expect(container.querySelector(".simple-target")?.textContent).toContain("Revising the cut at 0:11");
  const listens = listen.mock.calls.length;
  // The head moves first. Until the new working cut arrives the call is where it was.
  await event(d => ({ ...d, project: { ...d.project, head: "ver_moved" } }));
  expect(listen).toHaveBeenCalledTimes(listens);
  expect(onVideo()).toBe("Showing cut at 0:11 · After");
  // Then the working cut, a second shorter ahead of the call. The listen is taken up where the cut is now, not started
  // again, and the playhead goes with the footage it was on.
  await event(d => ({ ...d, timeline: { ...applyOps(d.timeline!, [{ op: "rippleDelete" as const, start: 0.2, end: 1.2 }]), version: "ver_moved" } }));
  await act(async () => {});
  expect(listen).toHaveBeenCalledTimes(listens + 1);
  expect(listen).toHaveBeenLastCalledWith({ start: 8, end: 14, skips: [{ start: 10, end: 11, removed: true }] }, expect.any(Number), true);
  expect(usePlayerStore.getState().time).toBe(9.5);
  expect(onVideo()).toBe("Showing cut at 0:10 · After");
  // The line over the box follows the cut as well, though the box was aimed before it moved.
  expect(container.querySelector(".simple-target")?.textContent).toContain("Revising the cut at 0:10");
});

it("leaves the playhead where the editor scrubbed it, away from an open call's listen, when the working cut moves", async () => {
  finishedPass();
  await show();
  await act(async () => {});
  await openCall("Repeated aside.");
  // The listen runs from 0:09. The editor has scrubbed back to 0:03, as they can while a call is open.
  await act(async () => usePlayerStore.getState().setTime(3));
  await workingCutMoves(0.2, 1.2);
  await act(async () => {});
  expect(onVideo()).toBe("Showing cut at 0:10 · After");
  expect(usePlayerStore.getState().time).toBe(3);
});

it("leaves a waiting call unmarked and unplayed once footage inside it is gone from the working cut", async () => {
  finishedPass();
  const listen = vi.spyOn(player, "audition");
  const stagedOn = data.timeline!;
  await show();
  await act(async () => {});
  // The edit changes inside the second call's footage, 6–7 s. The other two keep theirs.
  await workingCutMoves(5.5, 6.5);
  await act(async () => {});
  expect(callDots()).toEqual([2, 10]);
  const listens = listen.mock.calls.length;
  await openCall("Breath before the price.");
  // Its card is up, named by its row's time. Nothing is shaded or played in its place, and nothing on the video says it is.
  expect(call().querySelector(".edit-card-count")?.textContent).toBe("Cut 0:06");
  expect(container.querySelector(".simple-timeline-band")).toBeNull();
  expect(onVideo()).toBeUndefined();
  // There is nothing to play it on, so its icon is off and \ does nothing.
  expect(call().querySelector<HTMLButtonElement>(".edit-card-before")!.disabled).toBe(true);
  await press("\\");
  expect(beforeIcon(call())).toEqual(["BeforeAfter\\", "Before", "false", "Play Before (\\)"]);
  expect(listen).toHaveBeenCalledTimes(listens);
  // Its words are read on the pass's own version, which still has its footage.
  expect(await callWords()).toEqual(footage(stagedOn, STAGED[1]!));
});

it("leaves a waiting call unmarked when footage came out of its middle, both its edges still there", async () => {
  finishedPass();
  await show();
  await act(async () => {});
  await workingCutMoves(6.2, 6.8);
  await act(async () => {});
  // The second call would no longer take out what it was staged to. The third is 0.6 s earlier.
  expect(callDots()).toEqual([2, 10.4]);
});

it("keeps the pass's calls in their order when one of them can't be placed on the working cut, and lights no dot for it", async () => {
  finishedPass();
  await show();
  await act(async () => {});
  // All of the second call's footage comes out, and the third call's now sits before where the second was staged.
  await workingCutMoves(5.5, 10.9);
  await act(async () => {});
  expect(callDots()).toEqual([2, 5.6]);
  expect(passRows().map(r => r.textContent)).toEqual([expect.stringContaining("A clean retake."), expect.stringContaining("Breath before the price."),
    expect.stringContaining("Repeated aside.")]);
  // A row under the pointer lights its own dot. The second call has none, so its row lights nothing: not the first call's dot either.
  const lit = () => [...container.querySelectorAll('.simple-timeline-mark[data-state="check"]')].map(m => m.classList.contains("is-hot"));
  const hover = (row: Element, type: "pointerover" | "pointerout") => act(async () => { row.dispatchEvent(new PointerEvent(type, { bubbles: true })); });
  await hover(passRows()[0]!, "pointerover");
  expect(lit()).toEqual([true, false]);
  await hover(passRows()[0]!, "pointerout");
  await hover(passRows()[1]!, "pointerover");
  expect(lit()).toEqual([false, false]);
  await hover(passRows()[1]!, "pointerout");
  await hover(passRows()[2]!, "pointerover");
  expect(lit()).toEqual([false, true]);
});

/** A waiting pass whose cut list is of no help: it couldn't be loaded, or the pass has none of its own. */
const placedFromOwnVersion = async (review: "failed" | "none") => {
  finishedPass();
  const stagedOn = data.timeline!;
  if (review === "failed") vi.spyOn(api, "cutReview").mockRejectedValue(new Error("The engine is restarting."));
  else vi.spyOn(api, "cutReview").mockResolvedValue({ review: null });
  const version = vi.spyOn(api, "timeline").mockResolvedValue({ timeline: stagedOn } as never);
  const listen = vi.spyOn(player, "audition");
  await show();
  await act(async () => {});
  // While the working cut is the pass's version, its cuts are where they were staged, and nothing more is asked for.
  expect(callDots()).toEqual([2, 6, 11]);
  expect(version).not.toHaveBeenCalled();
  await workingCutMoves(0.2, 1.2);
  await act(async () => {});
  // The pass's own version is asked for by itself, and its calls are placed by it.
  expect(version).toHaveBeenCalledWith(PRJ, stagedOn.version);
  expect(callDots()).toEqual([1, 5, 10]);
  await openCall("Repeated aside.");
  await press("\\");
  expect(listen).toHaveBeenLastCalledWith({ start: 8, end: 13, skips: [] }, expect.any(Number));
};

it("places a pass's calls from the pass's own version when its cut list couldn't be loaded", () => placedFromOwnVersion("failed"));

it("places a pass's calls from the pass's own version when the pass has no cut list of its own", () => placedFromOwnVersion("none"));

it("places no call by the pass's own clock while the pass's version can't be loaded, and asks for it again from an open call", async () => {
  finishedPass();
  const stagedOn = data.timeline!;
  vi.spyOn(api, "cutReview").mockRejectedValue(new Error("The engine is restarting."));
  let arrive = () => {};
  const version = vi.spyOn(api, "timeline").mockRejectedValueOnce(new Error("The engine is restarting.")).mockImplementation(async () => {
    await new Promise<void>(resolve => { arrive = resolve; });
    return { timeline: stagedOn } as never;
  });
  const listen = vi.spyOn(player, "audition");
  await show();
  await act(async () => {});
  await workingCutMoves(0.2, 1.2);
  await act(async () => {});
  // Nothing says where the calls sit now, so none is marked.
  expect(version).toHaveBeenCalledTimes(1);
  expect(callDots()).toEqual([]);
  const listens = listen.mock.calls.length;
  await openCall("Repeated aside.");
  // The card is up, with nothing shaded or played, named by its row's time. Opening it asked for the pass's version
  // again, once.
  expect(call().querySelector(".edit-card-count")?.textContent).toBe("Cut 0:11");
  expect(container.querySelector(".simple-timeline-band")).toBeNull();
  expect(listen).toHaveBeenCalledTimes(listens);
  expect(version).toHaveBeenCalledTimes(2);
  await act(async () => { arrive(); });
  await act(async () => {});
  expect(listen).toHaveBeenLastCalledWith({ start: 8, end: 14, skips: [{ start: 10, end: 11, removed: true }] }, expect.any(Number));
  await press("Escape");
  await press("0");
  expect(callDots()).toEqual([1, 5, 10]);
});

it("asks for the pass's version again, once, for a call that was open when the pass fell behind and the version couldn't be loaded", async () => {
  finishedPass();
  const stagedOn = data.timeline!;
  vi.spyOn(api, "cutReview").mockRejectedValue(new Error("The engine is restarting."));
  const version = vi.spyOn(api, "timeline").mockRejectedValueOnce(new Error("The engine is restarting.")).mockResolvedValue({ timeline: stagedOn } as never);
  const listen = vi.spyOn(player, "audition");
  await show();
  await act(async () => {});
  // The pass is on the working cut, so its call opens and plays where it is staged.
  await openCall("Repeated aside.");
  await press("\\");
  expect(listen).toHaveBeenLastCalledWith({ start: 9, end: 14, skips: [] }, expect.any(Number));
  await workingCutMoves(0.2, 1.2);
  await act(async () => {});
  await act(async () => {});
  // The first try failed and the open call asked again: the listen is taken up where the cut is now.
  expect(version).toHaveBeenCalledTimes(2);
  expect(listen).toHaveBeenLastCalledWith({ start: 8, end: 13, skips: [] }, expect.any(Number), true);
});

it("asks twice for a pass's version that keeps failing, for one open call, and once more for the next call opened", async () => {
  finishedPass();
  vi.spyOn(api, "cutReview").mockRejectedValue(new Error("The engine is restarting."));
  const version = vi.spyOn(api, "timeline").mockRejectedValue(new Error("The engine is restarting."));
  await show();
  await act(async () => {});
  await openCall("Repeated aside.");
  await workingCutMoves(0.2, 1.2);
  for (let i = 0; i < 4; i++) await act(async () => {});
  // The try made as the pass fell behind, and the one the open call asked for. Not a loop.
  expect(version).toHaveBeenCalledTimes(2);
  expect(container.querySelector(".simple-timeline-band")).toBeNull();
  await openCall("A clean retake.");
  for (let i = 0; i < 4; i++) await act(async () => {});
  expect(version).toHaveBeenCalledTimes(3);
});

it("offers Retry transcript on a call's words when the pass's version can't be loaded, instead of loading without end", async () => {
  finishedPass();
  const stagedOn = data.timeline!;
  vi.spyOn(api, "cutReview").mockRejectedValue(new Error("The engine is restarting."));
  // The pass's version can't be read as the pass falls behind, nor when the open call asks again.
  const version = vi.spyOn(api, "timeline").mockRejectedValueOnce(new Error("The engine is restarting.")).mockRejectedValueOnce(new Error("The engine is restarting."))
    .mockResolvedValue({ timeline: stagedOn } as never);
  await show();
  await act(async () => {});
  await openCall("Repeated aside.");
  await workingCutMoves(0.2, 1.2);
  for (let i = 0; i < 4; i++) await act(async () => {});
  expect(version).toHaveBeenCalledTimes(2);
  await click(call().querySelector(".edit-card-words")!);
  const passage = () => call().querySelector<HTMLElement>(":scope > .thread-passage.is-call")!;
  // There is nothing to read the words on. The passage says so with the control a cut's words have, and why on hover.
  expect([passage().querySelector(".edit-passage-wait"), buttonIn(passage(), "Retry transcript")?.title]).toEqual([null, "The engine is restarting."]);
  // Asking again brings the version in: the words are read, and the call is marked where its footage sits.
  await click(buttonIn(passage(), "Retry transcript")!);
  for (let i = 0; i < 4; i++) await act(async () => {});
  expect(version).toHaveBeenCalledTimes(3);
  expect([passage().querySelector('[title="The engine is restarting."]'), !!passage().querySelector('[aria-label="Words cut here"]')]).toEqual([null, true]);
  expect(container.querySelector(".simple-timeline-band")).not.toBeNull();
});

it("closes a call when the next part decides its range again", async () => {
  runningPass();
  await show();
  await act(async () => {});
  await openCall("Repeated aside.");
  expect(call()).not.toBeNull();
  // The part plans a cut over that range, which takes the staged one's place. The old card closes; the new cut waits in the list.
  await nextPart({ cutReasons: [STAGED[0]!, STAGED[1]!, { start: 11.4, end: 12.5, reason: "Only the second half of the aside." }] });
  await act(async () => {});
  expect(call()).toBeNull();
  expect(onVideo()).toBeUndefined();
  expect(container.querySelector(".simple-timeline-band")).toBeNull();
  expect(waitingCount()).toBe("3 need you");
});

it("closes a call when its pass is applied", async () => {
  runningPass();
  await show();
  await act(async () => {});
  await openCall("Repeated aside.");
  expect(container.querySelector(".simple-timeline-band")).not.toBeNull();
  await act(async () => {
    data = { ...data, changes: data.changes.map(c => c.id === "chg_ready" ? { ...c, state: "approved" as const, appliedVersion: c.toVersion } : c),
      tasks: data.tasks.map(t => t.id === "task_done" ? { ...t, state: "done" as const, finishedAt: new Date().toISOString() } : t) };
    useProjectStore.setState({ current: data });
  });
  expect(call()).toBeNull();
  expect(onVideo()).toBeUndefined();
  expect(container.querySelector(".simple-timeline-band")).toBeNull();
});

it("marks the right call Revising… when its revision named an earlier part whose staged cuts touch", async () => {
  runningPass([...PAIR, STAGED[1]!, STAGED[2]!]);
  // The aside is the third cut of the pass: two of its four staged ranges touch.
  data = { ...data, tasks: [...data.tasks, callRequest("task_queued_revision", 2, { kind: "edit" as const, instruction: "Keep the aside." })] };
  useProjectStore.setState({ current: data });
  await show();
  await act(async () => {});
  await nextPart({ cutReasons: [...PAIR, STAGED[1]!, STAGED[2]!, { start: 14, end: 15, reason: "A cough." }] });
  await act(async () => {});
  // The call that waits is Needs review's, and the one sent back is Working's.
  expect(rowDetail(passRows().find(r => r.textContent?.includes("Breath before the price.")))).toBe("Cut");
  await showPart("Working");
  expect(passRows().filter(r => r.matches(NO_REQUEST)).map(r => [columnWords(r), rowDetail(r)])).toEqual([["Repeated aside.", "Up next"]]);
});

it("follows the call's cut when the next part applies a cut that ends exactly where it starts", async () => {
  const { save } = runningPass();
  await show();
  await act(async () => {});
  await openCall("Repeated aside.");
  await nextPart({ cutReasons: [STAGED[0]!, STAGED[1]!, { ...STAGED[2]!, start: 10, end: 11 }] }, [{ start: 10, end: 11, reason: "Dead air." }]);
  await act(async () => {});
  expect(onVideo()).toBe("Showing cut at 0:10 · After");
  await press("k");
  expect(save).toHaveBeenLastCalledWith("chg_ready_part2", expect.objectContaining({ choices: [{ index: 2, choice: "cut" }] }));
});

it("closes a call when the next part applies that very cut and stages the line after it", async () => {
  const { save } = runningPass();
  await show();
  await act(async () => {});
  await openCall("Repeated aside.");
  // Scarlet is sure of the aside now and takes it out. The second after it is staged, and on the new version it sits
  // where the aside was, just as long. It is another cut: the card closes instead of taking it for the aside.
  await nextPart({ cutReasons: [STAGED[0]!, STAGED[1]!, { start: 11, end: 12, reason: "The line after it." }] }, [{ start: 11, end: 12, reason: "Repeated aside." }]);
  await act(async () => {});
  expect(call()).toBeNull();
  expect(onVideo()).toBeUndefined();
  await press("k");
  expect(save).not.toHaveBeenCalled();
});

it("stays on its own cut among cuts a frame long and two frames apart", async () => {
  const frame = (n: number) => n / 60;
  const cuts: Staged[] = [{ start: frame(600), end: frame(601), reason: "A click." }, { start: frame(602), end: frame(603), reason: "A pop." }, STAGED[2]!];
  const { save } = runningPass(cuts);
  await show();
  await act(async () => {});
  await openCall("A pop.");
  await nextPart({ cutReasons: [...cuts, { start: 14, end: 15, reason: "A cough." }] });
  await act(async () => {});
  expect(call().querySelector(".edit-card-title")?.textContent).toBe("A pop.");
  await press("k");
  expect(save).toHaveBeenLastCalledWith("chg_ready_part2", expect.objectContaining({ choices: [{ index: 1, choice: "cut" }] }));
});

it("doesn't move a revision aimed at an applied pass's cut onto another request's pass", async () => {
  runningPass();
  const ready = data.changes.find(c => c.id === "chg_ready")!;
  const earlier = new Date(Date.parse(ready.createdAt!) - 3_600_000).toISOString();
  data = { ...data, changes: [{ ...ready, id: "chg_other_pass", taskId: undefined, noteIds: [], description: "An earlier pass", createdAt: earlier, updatedAt: earlier,
    cutReasons: [STAGED[2]!], cutAssessments: [{ index: 0, start: 11, end: 12, verdict: "ask" as const, reason: "The same words, in an earlier pass." }] }, ...data.changes] };
  useProjectStore.setState({ current: data });
  await show();
  await act(async () => {});
  await openCall("Repeated aside.");
  await press("r");
  expect(container.querySelector(".simple-target")?.textContent).toContain("Revising the cut at 0:11");
  await act(async () => useUiStore.getState().setAgentDraft("Start it"));
  await event(d => ({ ...d, changes: d.changes.map(c => c.id === "chg_ready" ? { ...c, state: "approved" as const, appliedVersion: c.toVersion } : c),
    tasks: d.tasks.map(t => t.id === "task_done" ? { ...t, state: "done" as const, finishedAt: new Date().toISOString() } : t) }));
  await act(async () => {});
  expect(useUiStore.getState().agentContext).toMatchObject({ changeId: "chg_ready", cutIndex: 2 });
});

/** A pass that finished, with Scarlet's note on every cut. */
const finishedPass = (cuts: Staged[] = STAGED) => {
  const { hold, release, save } = runningPass(cuts);
  data = { ...data, changes: data.changes.map(c => c.id === "chg_ready"
      ? { ...c, cutAssessments: cuts.map((r, index) => ({ index, start: r.start, end: r.end, verdict: "ask" as const, reason: r.reason })) } : c),
    tasks: data.tasks.map(t => t.id === "task_done" ? { ...t, state: "done" as const, finishedAt: new Date().toISOString() } : t) };
  useProjectStore.setState({ current: data });
  return { hold, release, save };
};
/** A request about one call of the pass, as the message box sends it. Scarlet revises one cut at a time, so a second one waits in the queue. */
const callRequest = (id: string, index: number, over: Partial<ProjectData["tasks"][number]>) => {
  const base = data.tasks.find(t => t.id === "task_done")!, cut = STAGED[index]!;
  return { ...base, id, state: "queued" as const, startedAt: undefined, finishedAt: undefined, summary: null, changeIds: [], instruction: "Start it later.",
    createdAt: new Date().toISOString(), context: { threadId: threadWith("chg_ready").id, changeId: "chg_ready", cutIndex: index, time: cut.start, end: cut.end, message: "Start it later." }, ...over };
};

it("doesn't say a queued request waits for the calls once they're all made and Scarlet rechecks one", async () => {
  finishedPass();
  idle();
  const at = (ms: number) => new Date(Date.now() + ms).toISOString();
  // Every call is made. Applying found the first cut's footage changed, so Scarlet rechecks it, and the pass goes in
  // after (2026-11-14: the queue said "Waits for your calls" with nothing left to call).
  const recheck = callRequest("task_recheck", 0, { kind: "revise" as const, state: "running" as const, createdAt: at(0), startedAt: at(0),
    createdBy: { type: "scarlet" as const, name: "Scarlet" }, cutConflict: { version: "v_head", approved: true as const } });
  const base = data.tasks.find(t => t.id === "task_done")!;
  const next = { ...base, id: "task_next", kind: "edit" as const, state: "queued" as const, instruction: "/frame-screen", changeIds: [], summary: null,
    context: { threadId: "task_next", message: "/frame-screen" }, createdAt: at(1000), startedAt: undefined, finishedAt: undefined };
  data = { ...data, tasks: [...data.tasks, recheck, next], changes: data.changes.map(c => c.id === "chg_ready" ? { ...c, state: "revising" as const,
    cutChoices: [{ index: 1, start: STAGED[1]!.start, end: STAGED[1]!.end, choice: "cut" as const }, { index: 2, start: STAGED[2]!.start, end: STAGED[2]!.end, choice: "keep" as const }] } : c) };
  useProjectStore.setState({ current: data });
  await show();
  await act(async () => {});
  await openConversationFor("/frame-screen");
  const tray = container.querySelector<HTMLElement>('[aria-label="Queued requests"]')!;
  expect(tray.textContent).not.toContain("Waits for your calls");
  expect(tray.getAttribute("title")).toBe("Starts when Scarlet finishes what it’s on");
  // Nothing of the editor's holds it, so it has no mark to start it before the calls.
  expect(tray.querySelector('[aria-label="Start now, before your calls"], [title="Start now, before your calls"]')).toBeNull();
});

it.each([
  // Resume carries a stopped request on, and the new attempt names the one it began as.
  ["Resume", { state: "cancelled" as const }, { resumeRootId: "task_lower" }],
  // Retry starts a request that failed with nothing saved over, and only the failed attempt names the new one.
  ["Retry", { state: "failed" as const, error: "unexpected status 500" }, {}],
])("says in its own block what holds back a request picked up again with %s, and starts it before the calls from there", async (_how, ended, pickedUp) => {
  finishedPass();
  idle();
  const at = (ms: number) => new Date(Date.now() + ms).toISOString();
  // A request about the whole video that ended early before the pass was made. With the pass waiting on its calls the
  // editor picks it up: the request is in line again under a new attempt, which the calls hold back.
  const base = data.tasks.find(t => t.id === "task_done")!;
  const stopped = { ...base, id: "task_lower", kind: "edit" as const, instruction: "Add a lower third with my name.", changeIds: [], summary: null,
    context: { threadId: "task_lower", message: "Add a lower third with my name." }, createdAt: at(-1_200_000), startedAt: at(-1_190_000), finishedAt: at(-1_180_000), retryTaskId: "task_lower_again", ...ended };
  const again = { ...stopped, id: "task_lower_again", state: "queued" as const, error: undefined, retryTaskId: undefined, createdAt: at(0), startedAt: undefined, finishedAt: undefined, ...pickedUp };
  data = { ...data, tasks: [...data.tasks, stopped, again] };
  // The engine marks the request as started before the calls, and they hold it no longer.
  const startBeforeCalls = vi.fn().mockImplementation(async (id: string) => {
    await event(d => ({ ...d, tasks: d.tasks.map(t => t.id === id ? { ...t, startsBeforeCalls: true } : t) }));
  });
  useProjectStore.setState({ current: data, startBeforeCalls });
  await show();
  await act(async () => {});
  expect(waitingCount()).toBe("3 need you");
  // The tray lists requests that haven't begun, and this one has: it is in the chat, in the block it began in.
  expect(container.querySelector('[aria-label="Queued requests"]')).toBeNull();
  const block = () => container.querySelector<HTMLElement>('.unit[data-run="task_lower"]')!;
  const mark = () => block().querySelector<HTMLButtonElement>(".req-status .req-right > button.queue-start");
  /** Its row's words, whether they are amber, and the name of the play mark at the row's right. */
  const row = () => {
    const status = block().querySelector<HTMLElement>(".req-status [role=status]");
    return [status?.textContent, status?.classList.contains("req-ask"), mark()?.title];
  };
  // So its row says what the queue would: it waits for the calls, in amber, with the queue's mark to start it without them.
  expect(row()).toEqual(["Waits for your calls", true, "Start now, before your calls"]);
  expect(mark()!.getAttribute("aria-label")).toBe("Start now");
  // With editing paused nothing starts until Resume: its band says Paused, and the row and its mark go.
  await event(d => ({ ...d, project: { ...d.project, editingPaused: true } }));
  expect([block().querySelector(".unit-msg .unit-word")?.textContent, block().querySelector(".req-status, .queue-start")]).toEqual(["Paused", null]);
  await event(d => ({ ...d, project: { ...d.project, editingPaused: false } }));
  expect(row()).toEqual(["Waits for your calls", true, "Start now, before your calls"]);
  // The mark starts this attempt, the one in line, without the calls. Nothing of the editor's holds it then: Queued.
  await click(mark()!);
  expect(startBeforeCalls).toHaveBeenCalledExactlyOnceWith("task_lower_again");
  expect(row()).toEqual(["Queued", false, undefined]);
  expect(waitingCount()).toBe("3 need you");
  // Scarlet's question in another request holds it next: the row says so, with no mark, since an answer isn't theirs to waive.
  await event(d => ({ ...d, tasks: d.tasks.map(t => t.id === "task_waiting" ? { ...t, state: "waiting_for_user" as const, question: "Purple or white?" } : t) }));
  expect(row()).toEqual(["Answer Scarlet first", true, undefined]);
  expect(startBeforeCalls).toHaveBeenCalledOnce();
});

it("says a request waits for the files still on their way from another computer, and starts it without them", async () => {
  idle();
  const asked = new Date(Date.now() - 60_000).toISOString(), chosen = new Date(Date.now() - 120_000).toISOString();
  const base = data.tasks.find(t => t.id === "task_done")!;
  const first = { ...base, id: "task_first", kind: "edit" as const, instruction: "Make a first cut.", changeIds: [], summary: null, state: "queued" as const,
    context: { threadId: "task_first", message: "Make a first cut." }, createdAt: asked, startedAt: undefined, finishedAt: undefined };
  data = { ...data, changes: data.changes.filter(c => c.state === "approved"), tasks: [...data.tasks, first] };
  const startBeforeCalls = vi.fn().mockResolvedValue(undefined);
  const files = vi.spyOn(api, "filesOnTheWay").mockResolvedValue({ files: [{ since: chosen, sent: 40, total: 100 }] });
  useProjectStore.setState({ current: data, startBeforeCalls });
  await show();
  await act(async () => {});
  await openConversationFor("Make a first cut.");
  const bubble = () => container.querySelector<HTMLElement>('[data-queued="task_first"]')!;
  await vi.waitFor(() => expect(bubble().querySelector(".queue-next")?.textContent).toBe("Waiting for files · 40%"));
  const start = bubble().querySelector<HTMLButtonElement>(".queue-start")!;
  expect(start.title).toBe("Start now, without waiting for the files");
  await click(start);
  expect(startBeforeCalls).toHaveBeenCalledExactlyOnceWith("task_first");
  // Once they are in, it starts as any request does.
  files.mockResolvedValue({ files: [] });
  await vi.waitFor(async () => {
    await act(async () => {});
    expect(bubble().querySelector(".queue-next")?.textContent).toBe("Waiting for an agent");
  }, { timeout: 5000 });
  expect(bubble().querySelector(".queue-start")).toBeNull();
});

it("plays another request's suggestion over a waiting pass: Revise is the suggestion's, and “N need you” goes back to the calls", async () => {
  finishedPass();
  // An earlier request left a suggestion that was never applied. The pass ran after it and waits on its three calls.
  const run = data.tasks.find(t => t.id === "task_done")!, pass = data.changes.find(c => c.id === "chg_ready")!;
  const early = new Date(Date.parse(run.createdAt!) - 60_000).toISOString();
  const asked = { ...run, id: "task_third", instruction: "Add a lower third with my name.", context: { threadId: "task_third", message: "Add a lower third with my name." },
    state: "done" as const, changeIds: ["chg_third"], summary: null, createdAt: early, startedAt: early, finishedAt: early };
  const third = { ...pass, id: "chg_third", taskId: "task_third", noteIds: [], description: "A lower third with your name over the intro.", cutReasons: undefined, cutAssessments: undefined,
    toVersion: "ver_third", ranges: [{ start: 0, end: 3 }], createdAt: early, updatedAt: early };
  data = { ...data, changes: [...data.changes, third],
    tasks: [...data.tasks.map(t => t.id !== "task_done" && ["queued", "claimed", "running", "waiting_for_user"].includes(t.state) ? { ...t, state: "done" as const } : t), asked] };
  useProjectStore.setState({ current: data });
  vi.spyOn(api, "timeline").mockImplementation(async (_, version = "head") => ({ timeline: { ...data.timeline!, version } }));
  await show();
  await act(async () => {});
  const need = waitingCount;
  const strip = () => container.querySelector<HTMLElement>('[aria-label="Suggestion"]');
  expect(threadWith("chg_third").id).not.toBe(threadWith("chg_ready").id);
  await click(suggestion("chg_third"));
  await act(async () => {});
  // The suggestion plays, and the pass still holds the bottom dock with its count.
  expect([strip()?.querySelector(".edit-card-title")?.textContent, need()]).toEqual(["A lower third with your name over the intro.", "3 need you"]);
  // Revise (R) is about what is in the player: the message box turns to the suggestion, in the request that left it.
  await press("r");
  expect(useUiStore.getState().agentContext).toMatchObject({ changeId: "chg_third", label: "Suggestion" });
  expect(useUiStore.getState().draftOwner).toBe(JSON.stringify([PRJ, threadWith("chg_third").id]));
  // "Needs review" reaches the first call, as it does with nothing playing: the suggestion closes and the call's card opens.
  await openWaiting();
  expect([strip(), call()?.textContent?.includes("A clean retake.")]).toEqual([null, true]);
});

/**
 * A cut comes back revised, in the engine's order: the new proposal, the pass it replaces marked (when that was still
 * waiting, as it is for a request that wasn't started as a revision), then the notes carried onto the new one.
 */
const revisedCut = async (taskId: string, from: string, index: number, range: { start: number; end: number }, reason: string) => {
  const old = useProjectStore.getState().current!.changes.find(c => c.id === from)!;
  const next = { ...old, id: "chg_revised", state: "ready" as const, taskId, toVersion: "ver_revised", createdAt: new Date().toISOString(),
    cutReasons: old.cutReasons!.map((r, i) => i === index ? { ...range, reason } : r),
    cutAssessments: old.cutAssessments!.map(a => a.index === index ? { index, ...range, verdict: "ask" as const, reason } : a) };
  await event(d => ({ ...d, changes: [...d.changes, { ...next, cutAssessments: undefined }] }));
  if (old.state === "ready") await event(d => ({ ...d, changes: d.changes.map(c => c.id !== from ? c : { ...c, state: "rejected" as const, rejectedFrom: "ready" as const,
    rejectReason: "Replaced by a later revision of the same cut.", replacedBy: next.id }) }));
  await event(d => ({ ...d, changes: d.changes.map(c => c.id === next.id ? next : c) }));
  await event(d => ({ ...d, tasks: d.tasks.map(t => t.id === taskId ? { ...t, changeIds: [...t.changeIds, next.id] } : t) }));
  await act(async () => {});
};
/** Scarlet finishes the pass with a note on every cut, and the next run in line starts. */
const passEnds = async (proposal: string, cuts: Staged[], starts: string) => {
  await event(d => ({ ...d, changes: d.changes.map(c => c.id === proposal
    ? { ...c, cutAssessments: cuts.map((r, index) => ({ index, start: r.start, end: r.end, verdict: "ask" as const, reason: r.reason })) } : c) }));
  await event(d => ({ ...d, tasks: d.tasks.map(t => t.id === "task_done" ? { ...t, state: "done" as const, finishedAt: new Date().toISOString() }
    : t.id === starts ? { ...t, state: "running" as const, startedAt: new Date().toISOString() } : t) }));
};
const runPasses = (from: string, to: string) => event(d => ({ ...d, tasks: d.tasks.map(t => t.id === from ? { ...t, state: "done" as const, finishedAt: new Date().toISOString() }
  : t.id === to ? { ...t, state: "running" as const, startedAt: new Date().toISOString() } : t) }));
const laterNote = { kind: "edit" as const, instruction: "And keep the breath.", createdAt: new Date(Date.now() + 5).toISOString() };

it("keeps a call Revising… when a request that waited its turn revised it and a second note on it still waits", async () => {
  runningPass();
  const approve = vi.fn().mockResolvedValue({ outcome: "applied" });
  useProjectStore.setState({ approve });
  await show();
  await act(async () => {});
  // Two notes on the cut at 0:02, sent while the pass still runs: each waits in the queue as a request about that cut.
  await event(d => ({ ...d, tasks: [...d.tasks, callRequest("task_note1", 0, { kind: "edit" as const }), callRequest("task_note2", 0, laterNote)] }));
  // The pass finishes. The first request starts and moves the cut, under its own run. The pass it revised is marked replaced.
  await passEnds("chg_ready", STAGED, "task_note1");
  await revisedCut("task_note1", "chg_ready", 0, { start: 1.5, end: 3 }, "Starts in the pause.");
  await runPasses("task_note1", "task_note2");
  await act(async () => {});
  // The second note is about that cut still: it waits on Scarlet, and the pass doesn't apply over it.
  expect(waitingCount()).toBe("2 need you");
  await showPart("Working");
  const row = passRows().find(r => r.textContent?.includes("Starts in the pause."))!;
  expect(row.closest("li")?.dataset.working).toBe("busy");
  expect(rowDetail(row)).toBe("Working on your edit");
  await openWaiting();
  await click(passRows().find(r => !r.disabled)!);
  await press("k");
  await press("k");
  await act(async () => {});
  expect(approve).not.toHaveBeenCalled();
});

it("marks no call for a request about footage the pass no longer stages, though a staged cut starts right where it ended", async () => {
  runningPass();
  await show();
  await act(async () => {});
  await event(d => ({ ...d, tasks: [...d.tasks, callRequest("task_note1", 0, { kind: "edit" as const })] }));
  // The next part leaves the retake at 0:02 in, and stages the breath right after it.
  const cuts = [{ start: 3, end: 3.5, reason: "A breath after the retake." }, STAGED[1]!, STAGED[2]!];
  await nextPart({ cutReasons: cuts });
  await act(async () => {});
  await passEnds("chg_ready_part2", cuts, "task_note1");
  expect(waitingCount()).toBe("3 need you");
  await openWaiting();
  expect(passRows().map(r => [rowDetail(r) ?? null, r.disabled])).toEqual([["Cut", false], ["Cut", false], ["Cut", false]]);
});

it("moves a second thought still in the box onto the revised cut, whichever kind of run revised it", async () => {
  runningPass();
  await show();
  await act(async () => {});
  // The editor presses Revise on the call at 0:02 and sends a note. The box stays aimed at the cut for a second thought.
  await openCall("A clean retake.");
  await act(async () => usePlayerStore.getState().setTime(1));
  await press("r");
  expect(container.querySelector(".simple-target")?.textContent).toContain("Revising the cut at 0:02");
  // The second thought is being written when the first note's revision comes back.
  await act(async () => useUiStore.getState().setAgentDraft("And"));
  await event(d => ({ ...d, tasks: [...d.tasks, callRequest("task_note1", 0, { kind: "edit" as const })] }));
  await passEnds("chg_ready", STAGED, "task_note1");
  await revisedCut("task_note1", "chg_ready", 0, { start: 1.5, end: 3 }, "Starts in the pause.");
  expect(container.querySelector(".simple-target")?.textContent).toContain("Revising the cut at 0:02");
  await event(d => ({ ...d, tasks: d.tasks.map(t => t.id === "task_note1" ? { ...t, state: "done" as const } : t) }));
  expect(useUiStore.getState().agentContext).toMatchObject({ changeId: "chg_revised", cutIndex: 0, time: 1.5, end: 3 });
  expect(container.querySelector(".simple-target")?.textContent).toContain("Revising the cut at 0:01");
  // The revised cut starts earlier on the same working cut. No footage moved, so the playhead stays where it was.
  expect(usePlayerStore.getState().time).toBe(1);
});

it("reads a revised call's earlier version by the pass's cut list when staged cuts touch", async () => {
  const cuts = [...PAIR, STAGED[1]!, STAGED[2]!];
  runningPass(cuts);
  const first = data.changes.find(c => c.id === "chg_ready")!;
  // The aside is the third cut of four staged ranges. It was sent back and came back shorter, with Scarlet's note.
  const revised = { ...first, id: "chg_revised", taskId: "task_revise", toVersion: "ver_revised", createdAt: new Date().toISOString(),
    cutReasons: [...PAIR, STAGED[1]!, { start: 11.2, end: 12, reason: "The aside, from the breath." }],
    cutAssessments: [{ index: 2, start: 11.2, end: 12, verdict: "ask" as const, reason: "The aside, from the breath." }] };
  data = { ...data, changes: [...data.changes.map(c => c.id === "chg_ready" ? { ...first, state: "revising" as const, cutAssessments: undefined } : c), revised],
    tasks: [...data.tasks.map(t => t.id === "task_done" ? { ...t, state: "done" as const, finishedAt: new Date().toISOString() } : t),
      callRequest("task_revise", 2, { kind: "revise" as const, state: "done" as const, finishedAt: new Date().toISOString(), changeIds: ["chg_revised"] })] };
  useProjectStore.setState({ current: data });
  await show();
  await act(async () => {});
  await openCall("The aside, from the breath.");
  expect(call().querySelector(".edit-version")?.getAttribute("title")).toBe("v1: Repeated aside.\nYou: “Start it later.”");
});

it("keeps a call Revising… when its revision named an earlier part and a later part moved the cut", async () => {
  runningPass();
  const threadId = threadWith("chg_ready").id;
  // The editor sent the aside back while the pass ran, so the request waits in the queue and names the part it saw.
  const base = data.tasks.find(t => t.id === "task_done")!;
  data = { ...data, tasks: [...data.tasks, { ...base, id: "task_queued_revision", kind: "edit" as const, state: "queued" as const,
    startedAt: undefined, finishedAt: undefined, summary: null, changeIds: [], instruction: "Keep the aside.", createdAt: new Date().toISOString(),
    context: { threadId, changeId: "chg_ready", cutIndex: 2, time: 11, end: 12, message: "Keep the aside." } }] };
  useProjectStore.setState({ current: data });
  await show();
  await act(async () => {});
  expect(waitingCount()).toBe("2 need you");
  await nextPart({ cutReasons: [STAGED[0]!, { ...STAGED[1]!, start: 4.5, end: 5.5 }, { ...STAGED[2]!, start: 9.5, end: 10.5 }] }, [{ start: 4, end: 5.5, reason: "Dead air." }]);
  await act(async () => {});
  expect(waitingCount()).toBe("2 need you");
  await showPart("Working");
  const row = passRows().find(r => r.textContent?.includes("Repeated aside."))!;
  expect(rowDetail(row)).toBe("Up next");
  expect(amber(row)).toBe(false);
});

/**
 * Scarlet's own edit between two parts of the pass: crossfades on the video's joins. Each join's sound is copied onto a
 * dialogue track of its own, run a quarter of a second into the clip on the other side and faded, and the video's own
 * sound is turned down. Clips' times change, the video's footage stays where it was, and the edit stages no cuts.
 */
const crossfadesBetweenParts = async () => {
  const old = data.changes.find(c => c.id === "chg_ready")!;
  const video = data.timeline!.tracks.find(t => t.kind === "video")!.clips as MediaClip[];
  const track = makeTrack("audio", "Dialogue", "trk_fades");
  const ops = [{ op: "addTrack" as const, track }, ...video.flatMap((clip, i) => {
    const pre = i > 0 ? 0.25 : 0, post = i < video.length - 1 ? 0.25 : 0;
    return [{ op: "addClip" as const, trackId: track.id, clip: makeMediaClip(clip.mediaId, clip.sourceIn - pre, clip.sourceOut + post, clip.timelineIn - pre,
      { id: `fade_${clip.id}`, audioFadeIn: pre && 0.5, audioFadeOut: post && 0.5 }) }, { op: "updateClip" as const, clipId: clip.id, patch: { volume: 0 } }];
  })];
  const fades = { ...old, id: "chg_fades", intent: "requested" as const, state: "approved" as const, description: "Crossfades on the joins.",
    appliedOnto: old.fromVersion, toVersion: "ver_fades", appliedVersion: "ver_fades", ops, ranges: [], cutReasons: undefined, cutAssessments: undefined,
    cutChoices: undefined, createdAt: new Date().toISOString() };
  await event(d => ({ ...d, changes: [...d.changes, fades], project: { ...d.project, head: "ver_fades" } }));
  await event(d => ({ ...d, timeline: { ...applyOps(d.timeline!, ops), version: "ver_fades" } }));
};
/** The next part, read on the video after the crossfades, stages one more cut ahead of the aside at 0:11. */
const partAfterCrossfades = () => nextPart({ fromVersion: "ver_fades",
  cutReasons: [STAGED[0]!, STAGED[1]!, { start: 8.5, end: 9.5, reason: "A second try at the line." }, STAGED[2]!] });

it("keeps the call on screen on its cut when the pass saves its next part after crossfades of Scarlet's own", async () => {
  const { save } = runningPass();
  await show();
  await act(async () => {});
  await openCall("Repeated aside.");
  expect(onVideo()).toBe("Showing cut at 0:11 · After");
  const card = call();
  await crossfadesBetweenParts();
  await partAfterCrossfades();
  await act(async () => {});
  // The card stays open on the same cut, now the fourth, and Skip still means it.
  expect(call()).toBe(card);
  expect(call().querySelector(".edit-card-title")?.textContent).toBe("Repeated aside.");
  expect(onVideo()).toBe("Showing cut at 0:11 · After");
  await press("x");
  expect(save).toHaveBeenLastCalledWith("chg_ready_part2", expect.objectContaining({ fromVersion: "ver_fades", choices: [{ index: 3, choice: "keep" }] }));
});

it("marks a call Up next in the need-you list once its revision is queued behind the running pass", async () => {
  flagged();
  const threadId = threadWith("chg_ready").id;
  data = { ...data,
    changes: data.changes.map(c => c.id === "chg_ready" ? { ...c, intent: "suggestion" as const, taskId: "task_done",
      cutReasons: [0, 1, 2].map(i => ({ start: i, end: i + 1, reason: ["A clean retake.", "Breath before the price.", "Repeated aside."][i]! })),
      cutAssessments: [{ index: 1, start: 230, end: 233, verdict: "ask" as const, reason: "Breath before the price." },
        { index: 2, start: 2, end: 3, verdict: "ask" as const, reason: "Repeated aside." }],
      cutChoices: [{ index: 0, start: 0, end: 1, choice: "cut" as const }] } : c),
    tasks: data.tasks.map(t => t.id === "task_done" ? { ...t, state: "running" as const, finishedAt: undefined,
      startedAt: new Date(Date.now() - 60_000).toISOString(), expectedSeconds: 660 } : t) };
  useProjectStore.setState({ current: data });
  await show();
  await act(async () => {});
  expect(waitingCount()).toBe("2 need you");
  // The editor revises the call at 3:50 while the pass still runs, so the request waits in the queue.
  const base = data.tasks.find(t => t.id === "task_done")!;
  data = { ...data, tasks: [...data.tasks, { ...base, id: "task_queued_revision", kind: "edit" as const, state: "queued" as const,
    startedAt: undefined, finishedAt: undefined, summary: null, changeIds: [], instruction: "Keep the breath.", createdAt: new Date().toISOString(),
    context: { threadId, changeId: "chg_ready", cutIndex: 1, time: 230, end: 233, message: "Keep the breath." } }] };
  await act(async () => { useProjectStore.setState({ current: data }); });
  expect(waitingCount()).toBe("1 needs you");
  // The call sent back moves immediately to Working as Up next, while the waiting call stays amber in Needs review.
  await openWaiting();
  expect(passRows().map(r => [columnWords(r), amber(r)])).toEqual([["Repeated aside.", true]]);
  await showPart("Working");
  const row = passRows().find(r => r.textContent?.includes("Breath before the price."))!;
  expect(rowDetail(row)).toBe("Up next");
  expect(amber(row)).toBe(false);
});

it("changes a queued revision's words in the message box, holding it from starting while they're there", async () => {
  runningPass();
  // The editor sent the aside back while the pass ran, so the revision waits in the queue.
  data = { ...data, tasks: [...data.tasks, callRequest("task_queued_revision", 2, { kind: "edit" as const, instruction: "Keep the aside.",
    context: { ...callRequest("task_queued_revision", 2, {}).context, message: "Keep the aside." } })] };
  const holdForRewording = vi.fn().mockResolvedValue(undefined);
  const rewordTask = vi.fn().mockResolvedValue(undefined);
  const cancelTask = vi.fn().mockResolvedValue(undefined);
  useProjectStore.setState({ current: data, holdForRewording, rewordTask, cancelTask });
  await show();
  await act(async () => {});
  await openConversationFor("Repeated aside.");
  const tray = () => container.querySelector<HTMLElement>('[aria-label="Queued requests"]')!;
  const pencil = () => tray().querySelector<HTMLButtonElement>(".queue-reword")!;
  // Its row has a pencil beside its ×. It puts the words in the message box, which they have to themselves.
  expect([pencil().getAttribute("title"), pencil().getAttribute("aria-pressed")]).toEqual(["Reword", "false"]);
  expect(composer.props?.rewording).toBeUndefined();
  await click(pencil());
  expect(composer.props?.rewording).toMatchObject({ id: "task_queued_revision", text: "Keep the aside." });
  expect(composer.props?.rewording).not.toHaveProperty("tag");
  // Scarlet doesn't start it while they're there. Its row is lit to say which request the box holds, and its pencil
  // is lit as the way back.
  expect(holdForRewording).toHaveBeenCalledWith("task_queued_revision", true);
  expect(tray().querySelector(".queue-row.is-rewording")).not.toBeNull();
  expect([pencil().getAttribute("title"), pencil().getAttribute("aria-pressed")]).toEqual(["Leave as it was (Esc)", "true"]);
  // Sending the new words saves them. The request keeps its place in the queue, and the box lets them go.
  await act(async () => composer.props!.rewording!.onChange("Keep the aside, but trim the breath before it."));
  expect(composer.props?.rewording?.text).toBe("Keep the aside, but trim the breath before it.");
  // The skills the new words name go with them, as they would with a send.
  await act(async () => composer.props!.rewording!.onSave("Keep the aside, but trim the breath before it.", ["skl_tighten"]));
  expect(rewordTask).toHaveBeenCalledWith("task_queued_revision", "Keep the aside, but trim the breath before it.", ["skl_tighten"]);
  expect(composer.props?.rewording).toBeUndefined();
  expect(holdForRewording).toHaveBeenLastCalledWith("task_queued_revision", false);
  await event(d => ({ ...d, tasks: d.tasks.map(t => t.id === "task_queued_revision"
    ? { ...t, instruction: "Keep the aside, but trim the breath before it.", context: { ...t.context, message: "Keep the aside, but trim the breath before it." } } : t) }));
  expect(tray().querySelector(".queue-text")?.textContent).toBe("Keep the aside, but trim the breath before it.");
  // A click on the words brings them back. Leaving them, or saving them unchanged, sends nothing.
  await click(tray().querySelector(".queue-text")!);
  expect(composer.props?.rewording?.text).toBe("Keep the aside, but trim the breath before it.");
  await act(async () => composer.props!.rewording!.onCancel());
  expect(composer.props?.rewording).toBeUndefined();
  await click(pencil());
  await act(async () => composer.props!.rewording!.onSave("Keep the aside, but trim the breath before it."));
  expect(rewordTask).toHaveBeenCalledTimes(1);
  // The lit pencil puts them back as they were, too.
  await click(pencil());
  await act(async () => composer.props!.rewording!.onChange("Never mind."));
  await click(pencil());
  expect(composer.props?.rewording).toBeUndefined();
  expect(rewordTask).toHaveBeenCalledTimes(1);
  expect(holdForRewording).toHaveBeenLastCalledWith("task_queued_revision", false);
  // Taken out of the queue while its words are in the box, it lets go of them.
  await click(tray().querySelector(".queue-reword")!);
  await event(d => ({ ...d, tasks: d.tasks.map(t => t.id === "task_queued_revision" ? { ...t, state: "cancelled" as const, finishedAt: new Date().toISOString() } : t) }));
  expect(composer.props?.rewording).toBeUndefined();
});

it("leaves the box as it is while a queued request's words are in it, and follows what opened once they are done with", async () => {
  appliedEdits();
  // Nothing runs and nothing is asked. One new edit waits its turn.
  const base = data.tasks.find(t => t.id === "task_done")!;
  data = { ...data, tasks: [...data.tasks.map(t => ["queued", "claimed", "running", "waiting_for_user"].includes(t.state) ? { ...t, state: "done" as const, question: null } : t),
    { ...base, id: "task_lower", kind: "edit" as const, state: "queued" as const, instruction: "Add a lower third with my name.", changeIds: [], summary: null,
      context: { threadId: "task_lower", message: "Add a lower third with my name." }, createdAt: new Date().toISOString(), startedAt: undefined, finishedAt: undefined }] };
  useProjectStore.setState({ current: data, holdForRewording: vi.fn().mockResolvedValue(undefined), rewordTask: vi.fn() });
  await show();
  await act(async () => {});
  // Which request the box is on. When that changes the box is built again, which drops its caret.
  const boxOn = () => useUiStore.getState().draftOwner;
  const newEdit = JSON.stringify([PRJ, null]);
  expect(boxOn()).toEqual(newEdit);
  await openConversationFor("Add a lower third with my name.");
  const inConversation = boxOn();
  await click(container.querySelector('[aria-label="Queued requests"] .queue-reword')!);
  await act(async () => composer.props!.rewording!.onChange("Add a lower third with my name and title."));
  // The editor opens an edit from the timeline while the words are in the box. The box isn't built again for it: the words keep the box,
  // and no caret is pulled back into it for the next Esc to throw them away.
  const dot = container.querySelector<HTMLElement>('.simple-timeline-mark[data-state="check"]')!;
  await pressStrip(parseFloat(dot.style.left) * 10);
  await act(async () => {});
  expect(editPanel()).not.toBeNull();
  expect(composer.props?.rewording?.text).toBe("Add a lower third with my name and title.");
  expect(boxOn()).toEqual(inConversation);
  // Once the words are done with and the conversation closes, the box talks to the edit that's open, as an empty box does.
  await act(async () => composer.props!.rewording!.onCancel());
  expect(composer.props?.rewording).toBeUndefined();
  await click(container.querySelector("#conversation-panel .conversation-back")!);
  await act(async () => {});
  expect(boxOn()).toEqual(JSON.stringify([PRJ, threadWith("chg_approved_2").id]));
  expect(boxTag()).toBe("Edit at 0:11");
});

it("keeps a queued request's new words when holding it fails for another reason, and asks for the hold again", async () => {
  runningPass();
  data = { ...data, tasks: [...data.tasks, callRequest("task_queued_revision", 2, { kind: "edit" as const, instruction: "Keep the aside.",
    context: { ...callRequest("task_queued_revision", 2, {}).context, message: "Keep the aside." } })] };
  // The engine restarts as the editor starts rewording: the first hold fails, and the one after it is taken.
  const holdForRewording = vi.fn().mockRejectedValueOnce(new TypeError("Failed to fetch")).mockResolvedValue(undefined);
  useProjectStore.setState({ current: data, holdForRewording, rewordTask: vi.fn() });
  await show();
  await act(async () => {});
  await openConversationFor("Repeated aside.");
  vi.useFakeTimers();
  try {
    await click(container.querySelector('[aria-label="Queued requests"] .queue-reword')!);
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(holdForRewording).toHaveBeenCalledTimes(1);
    // The words stay in the box, and the editor goes on changing them.
    expect(composer.props?.rewording).toMatchObject({ id: "task_queued_revision", text: "Keep the aside." });
    await act(async () => composer.props!.rewording!.onChange("Keep the aside, but trim the breath before it."));
    expect(composer.props?.rewording).toMatchObject({ id: "task_queued_revision", text: "Keep the aside, but trim the breath before it." });
    // The hold is asked for again shortly, well before the engine would let go of one it had.
    await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
    expect(holdForRewording.mock.calls).toEqual([["task_queued_revision", true], ["task_queued_revision", true]]);
    expect(composer.props?.rewording?.text).toBe("Keep the aside, but trim the breath before it.");
  } finally { vi.useRealTimers(); }
});

it("puts a queued request's words back in the box as they stood when Scarlet quit while they were being changed", async () => {
  runningPass();
  data = { ...data, tasks: [...data.tasks, callRequest("task_queued_revision", 2, { kind: "edit" as const, instruction: "Keep the aside.",
    context: { ...callRequest("task_queued_revision", 2, {}).context, message: "Keep the aside." } })] };
  const holdForRewording = vi.fn().mockResolvedValue(undefined);
  useProjectStore.setState({ current: data, holdForRewording, rewordTask: vi.fn() });
  await show();
  await act(async () => {});
  await openConversationFor("Repeated aside.");
  await click(container.querySelector('[aria-label="Queued requests"] .queue-reword')!);
  await act(async () => composer.props!.rewording!.onChange("Keep the aside, but trim the breath before it."));
  // Scarlet quits. Opened again, its conversation reopens automatically with the new words held in the box.
  holdForRewording.mockClear();
  await reopen(`/p/${PRJ}`);
  await act(async () => {});
  expect(composer.props?.rewording).toMatchObject({ id: "task_queued_revision", text: "Keep the aside, but trim the breath before it." });
  expect(holdForRewording).toHaveBeenCalledWith("task_queued_revision", true);
  // Left as they were with Esc, nothing is kept: the next launch has an empty box.
  await act(async () => composer.props!.rewording!.onCancel());
  await reopen(`/p/${PRJ}`);
  await act(async () => {});
  expect(composer.props?.rewording).toBeUndefined();
  // Words kept for a request Scarlet has started since are let go.
  localStorage.setItem(`scarlet.rewording.v1:${PRJ}`, JSON.stringify({ projectId: PRJ, id: "task_started_since", text: "Too late" }));
  await reopen(`/p/${PRJ}`);
  await act(async () => {});
  expect(composer.props?.rewording).toBeUndefined();
  expect(localStorage.getItem(`scarlet.rewording.v1:${PRJ}`)).toBeNull();
});

it("keeps the words being changed for each project's queued request apart, so rewording in one leaves another's alone", async () => {
  runningPass();
  const holdForRewording = vi.fn().mockResolvedValue(undefined);
  data = { ...data, tasks: [...data.tasks, callRequest("task_queued_revision", 2, { kind: "edit" as const, instruction: "Keep the aside.",
    context: { ...callRequest("task_queued_revision", 2, {}).context, message: "Keep the aside." } })] };
  useProjectStore.setState({ current: data, holdForRewording, rewordTask: vi.fn() });
  // Another project's words, being changed when it was last on screen.
  const other = JSON.stringify({ projectId: "prj_other", id: "task_other", text: "Shorter intro" });
  localStorage.setItem("scarlet.rewording.v1:prj_other", other);
  await show();
  await act(async () => {});
  await openConversationFor("Repeated aside.");
  await click(container.querySelector('[aria-label="Queued requests"] .queue-reword')!);
  await act(async () => composer.props!.rewording!.onChange("Keep the aside, but trim it."));
  expect(JSON.parse(localStorage.getItem(`scarlet.rewording.v1:${PRJ}`)!)).toMatchObject({ id: "task_queued_revision", text: "Keep the aside, but trim it." });
  expect(localStorage.getItem("scarlet.rewording.v1:prj_other")).toBe(other);
  // Words kept in the slot every project shared before come back for their own project, and move to its own slot.
  await act(async () => composer.props!.rewording!.onCancel());
  localStorage.setItem("scarlet.rewording.v1", JSON.stringify({ projectId: PRJ, id: "task_queued_revision", text: "Kept before" }));
  await reopen(`/p/${PRJ}`);
  await act(async () => {});
  expect(composer.props?.rewording).toMatchObject({ id: "task_queued_revision", text: "Kept before" });
  expect(localStorage.getItem("scarlet.rewording.v1")).toBeNull();
  expect(localStorage.getItem("scarlet.rewording.v1:prj_other")).toBe(other);
});

it("keeps newer wording in the box when an earlier save finishes", async () => {
  runningPass();
  data = { ...data, tasks: [...data.tasks, callRequest("task_queued_revision", 2, { kind: "edit" as const })] };
  let finish!: () => void;
  const rewordTask = vi.fn(() => new Promise<void>(resolve => { finish = resolve; }));
  useProjectStore.setState({ current: data, holdForRewording: vi.fn().mockResolvedValue(undefined), rewordTask });
  await show();
  await openConversationFor("Repeated aside.");
  await click(container.querySelector('[aria-label="Queued requests"] .queue-reword')!);
  await act(async () => { void composer.props!.rewording!.onSave("Use the shorter aside."); });
  await act(async () => composer.props!.rewording!.onChange("Keep the breath after it."));
  await act(async () => finish());
  expect(composer.props?.rewording?.text).toBe("Keep the breath after it.");
});

it("lets go of a queued request's words when Scarlet began it before they reached the box", async () => {
  runningPass();
  data = { ...data, tasks: [...data.tasks, callRequest("task_queued_revision", 2, { kind: "edit" as const })] };
  const holdForRewording = vi.fn().mockRejectedValue(new ScarletApiError(409, "already_started", "Scarlet has already started on this request."));
  useProjectStore.setState({ current: data, holdForRewording, rewordTask: vi.fn() });
  await show();
  await act(async () => {});
  await openConversationFor("Repeated aside.");
  await click(container.querySelector('[aria-label="Queued requests"] .queue-reword')!);
  await act(async () => {});
  expect(composer.props?.rewording).toBeUndefined();
  expect(container.querySelector(".simple-banner")?.textContent).toContain("Scarlet has already started on this request.");
  // A request Scarlet queued itself, such as a redo of a change that no longer fits, has no pencil: only its ×.
  await event(d => ({ ...d, tasks: d.tasks.map(t => t.id === "task_queued_revision" ? { ...t, createdBy: { type: "scarlet" as const, name: "Scarlet" } } : t) }));
  const row = container.querySelector('[aria-label="Queued requests"] .queue-row')!;
  expect(row.querySelector(".queue-reword")).toBeNull();
  expect(row.querySelector(".queue-text")?.classList.contains("is-rewordable")).toBe(false);
  expect(row.querySelector(".queue-remove")).not.toBeNull();
});

it("marks a revised call v2 in the list and in its card, with the earlier version on hover", async () => {
  flagged();
  const threadId = threadWith("chg_ready").id;
  const base = data.tasks.find(t => t.id === "task_done")!;
  // The editor sent the call at 9:58 back once. Its revision is the pass waiting now.
  const revision = { ...base, id: "task_revise", kind: "revise" as const, state: "done" as const, changeIds: ["chg_revised"],
    instruction: "The words don't line up.", context: { threadId, changeId: "chg_ready", cutIndex: 2, time: 598, end: 602.5, message: "The words don't line up." } };
  const first = data.changes.find(c => c.id === "chg_ready")!;
  const revised = { ...first, id: "chg_revised", taskId: "task_revise", threadId, createdAt: new Date().toISOString(),
    cutAssessments: first.cutAssessments!.map(a => a.index === 2 ? { ...a, reason: "The cut now starts in the pause." } : a) };
  data = { ...data, tasks: [...data.tasks, revision],
    changes: [...data.changes.map(c => c.id === "chg_ready" ? { ...c, state: "revising" as const } : c), revised] };
  useProjectStore.setState({ current: data });
  await show();
  await act(async () => {});
  // Among the calls, a revised one has its version after its note, as an edit's row has, and keeps its Cut tag.
  await openWaiting();
  expect(passRows().map(r => r.querySelector(".simple-pass-label > small.edit-version")?.textContent ?? "")).toEqual(["", "v2"]);
  expect(passRows().map(r => rowDetail(r) ?? "")).toEqual(["Cut", "Cut"]);
  await click(passRows()[1]!);
  // On the card it is the mark an edit's row has after its words, here before the note.
  const version = call().querySelector(".edit-version")!;
  expect([version.tagName, version.className, version.textContent, version.nextElementSibling?.querySelector(".edit-card-title") !== null]).toEqual(["SMALL", "edit-version", "v2", true]);
  expect(version.getAttribute("title")).toBe("v1: The corrected image-input take belongs here.\nYou: “The words don't line up.”");
});

it("waits for a staged revision to finish while the editor decides the other calls", async () => {
  const { save } = finishedPass();
  const approve = vi.fn().mockResolvedValue({ outcome: "applied" });
  useProjectStore.setState({ approve });
  await show();
  await act(async () => {});
  // The editor sends the first call back. Its revision stages the new cut and is still at work: it checks the cut and
  // says what it found after that (2026-11-09: the last call applied the pass over it, and the engine refused
  // Scarlet's verdict on the cut as stale).
  await event(d => ({ ...d, tasks: [...d.tasks, callRequest("task_revise", 0, { kind: "revise" as const, state: "running" as const, startedAt: new Date().toISOString(), expectedSeconds: undefined })] }));
  await event(d => ({ ...d, changes: d.changes.map(c => c.id === "chg_ready" ? { ...c, state: "revising" as const } : c) }));
  await revisedCut("task_revise", "chg_ready", 0, { start: 1.5, end: 3 }, "Starts in the pause.");
  await act(async () => {});
  expect(waitingCount()).toBe("2 need you");
  await click(passRow(STAGED[1]!.reason));
  await press("k");
  await press("k");
  expect(save).toHaveBeenLastCalledWith("chg_revised", expect.objectContaining({ applyWhenDone: false,
    choices: [1, 2].map(index => ({ index, choice: "cut" })) }));
  expect(approve).not.toHaveBeenCalled();
  await event(d => ({ ...d, tasks: d.tasks.map(t => t.id === "task_revise" ? { ...t, state: "done" as const } : t) }));
  expect(waitingCount()).toBe("1 needs you");
  await reviewCalls();
  expect(call().querySelector(".edit-card-title")?.textContent).toBe("Starts in the pause.");
  await press("k");
  expect(approve).toHaveBeenCalledWith("chg_revised", undefined, []);
});

/** A pass whose list has a moment: three edits on the cube's reveal that overlap on the timeline exactly, between two of their own. */
const passWithMoment = (flagged: boolean) => {
  const later = appliedPass(flagged);
  (later.lists[later.earlier] as object[]).splice(0, 1,
    { changeId: "chg_approved_2", spot: 3, label: "Cube reveal", range: { start: 4, end: 7.98 }, previous: [], kind: "zoom" },
    { changeId: "chg_approved_2", spot: 4, label: "Cube inset", range: { start: 4, end: 8 }, previous: [], kind: "reframe" },
    { changeId: "chg_approved_2", spot: 5, label: "First cube turn", range: { start: 4.02, end: 7.98 }, previous: [], kind: "zoom" });
  return later;
};
const listRows = () => [...(editsColumn() ?? turnFor("chg_approved_2")).querySelectorAll<HTMLElement>(".simple-pass-list:not(.is-moment) > li > button")];
const momentRows = () => [...(editsColumn() ?? turnFor("chg_approved_2")).querySelectorAll<HTMLElement>(".simple-pass-list.is-moment > li > button")];
const rowText = (row: HTMLElement) => columnWords(row) ?? "";
const openPassRow = () => { const row = editsColumn().querySelector('[aria-current="true"]'); return row ? columnWords(row) : undefined; };

it("lists a pass's edits that overlap as one moment, with its own edits under it on a press and arrow navigation", async () => {
  passWithMoment(false);
  await show();
  await act(async () => {});
  await act(async () => {});
  await showPart("Done");
  // Every edit: the moment is one row, at its first edit's time, named for its longest edit, with what else it holds.
  expect(listRows().map(row => [rowTime(row), rowText(row), row.querySelector(".simple-pass-more")?.textContent ?? ""]))
    .toEqual([["0:00", "captions", ""], ["0:04", "Cube inset", "+ 2 edits"], ["0:11", "wrap", ""]]);
  expect(momentRows()).toEqual([]);
  // "+ 2 edits" unfolds its edits under the row, with no times, in the order they play, and folds them again.
  const more = () => listRows()[1]!.querySelector<HTMLElement>(".simple-pass-more")!;
  await click(more());
  expect([more().getAttribute("aria-expanded"), editPanel()]).toEqual(["true", null]);
  expect(momentRows().map(row => [rowTime(row) ?? null, rowText(row)])).toEqual([[null, "Cube reveal"], [null, "Cube inset"], [null, "First cube turn"]]);
  await click(more());
  expect(momentRows()).toEqual([]);
  // The moment's row opens the moment: one card for all three, which says so, and the box is aimed at all of it.
  await click(listRows()[1]!);
  await act(async () => {});
  expect([openPassRow(), editPanel()?.querySelector(".edit-card-length")?.textContent]).toEqual(["Cube inset", "3 edits"]);
  const aim = useUiStore.getState().agentContext as AgentContext;
  expect([aim.editIndex, aim.time, aim.end, aim.momentEdits?.map(e => e.spot)]).toEqual([4, 4, 8, [3, 5]]);
  // ↑ and ↓ go from moment to moment, not through the moment's edits one by one.
  await press("ArrowUp");
  expect(openPassRow()).toBe("captions");
  await press("ArrowDown");
  expect([openPassRow(), editPanel()?.querySelector(".edit-card-length")?.textContent]).toEqual(["Cube inset", "3 edits"]);
  await press("ArrowDown");
  expect(openPassRow()).toBe("wrap");
  // One of its edits, picked from under the row, is that edit alone.
  await click(more());
  await click(momentRows()[2]!);
  await act(async () => {});
  expect([editPanel()?.querySelector(".edit-card-length"), momentRows()[2]!.getAttribute("aria-current")]).toEqual([null, "true"]);
  expect((useUiStore.getState().agentContext as AgentContext).momentEdits).toBeUndefined();
});

it("marks a call v2 when the request that revised it waited its turn behind the running pass", async () => {
  runningPass();
  await show();
  await act(async () => {});
  // The editor sends the call at 0:02 back while the pass still runs, so the request waits in the queue as an edit of
  // its own, not as a revision started from the pass. It runs once the pass ends, and the engine marks the pass it replaced.
  await event(d => ({ ...d, tasks: [...d.tasks, callRequest("task_note1", 0, { kind: "edit" as const })] }));
  await passEnds("chg_ready", STAGED, "task_note1");
  await revisedCut("task_note1", "chg_ready", 0, { start: 1.5, end: 3 }, "Starts in the pause.");
  await runPasses("task_note1", "");
  // The cut is a call again, and says it is its second version, in the list and on its card, with what it was and the
  // note that sent it back on hover: the same as a call revised from its card once the pass had finished.
  const row = passRow("Starts in the pause.");
  expect([row.querySelector(".simple-pass-label > small.edit-version")?.textContent, rowDetail(row)]).toEqual(["v2", "Cut"]);
  expect(passRows().filter(r => r !== row).map(r => rowDetail(r) ?? "")).toEqual(["Cut", "Cut"]);
  await click(row);
  const version = call().querySelector(".edit-version")!;
  expect([version.textContent, version.getAttribute("title")]).toEqual(["v2", "v1: A clean retake.\nYou: “Start it later.”"]);
});

it("shows the recorded local pause operation after a restart without loading the skill library", async () => {
  // After a relaunch nothing has read the library: no "/" typed, and Learnings never opened.
  const library = useSkillsStore.getState();
  useSkillsStore.setState({ skills: [], status: "idle", error: null });
  const read = vi.spyOn(api, "skills").mockResolvedValue({ skills: [skillNamed("skl_dialogue", "dialogue-pass")] });
  const now = new Date().toISOString();
  const pass = { ...data.tasks.find(t => t.id === "task_done")!, id: "task_pass", kind: "edit" as const, instruction: "/tighten-pauses-here",
    context: { threadId: "task_pass", message: "/tighten-pauses-here", dialogueOperation: "local-pauses" as const, skillIds: ["skl_dialogue"] }, state: "running" as const, changeIds: [], createdAt: now, startedAt: now, finishedAt: undefined };
  data = { ...data, tasks: [...data.tasks.map(t => ["queued", "claimed", "running", "waiting_for_user"].includes(t.state) ? { ...t, state: "done" as const } : t), pass] };
  useProjectStore.setState({ current: data });
  try {
    await show();
    // Once the workspace has opened it shows the pass at work, as one asked for as /dialogue-pass does.
    const active = container.querySelector<HTMLElement>('.simple-chat .unit[data-run="task_pass"]')!;
    expect(active.querySelector(".unit-msg")?.textContent).toContain("/tighten-pauses-here");
    expect(active.querySelector(".req-now .working-text")).not.toBeNull();
    // Rendering the saved operation never depends on the current guide library.
    await event(d => ({ ...d, tasks: d.tasks.map(t => t.id === "task_pass" ? { ...t, expectedSeconds: 600 } : t) }));
    expect(read).not.toHaveBeenCalled();
  } finally { await act(async () => useSkillsStore.setState(library, true)); }
});

it("steps through a pass's calls with ↑ and ↓, and Esc closes the call", async () => {
  flagged();
  useProjectStore.setState({ current: data });
  await show();
  await act(async () => {});
  // ↓ starts on the first call, and steps on from there. ↑ steps back.
  await press("ArrowDown");
  expect(container.querySelector(".simple-on-video")?.textContent).toBe("Showing cut at 3:50 · After");
  await press("ArrowDown");
  expect(container.querySelector(".simple-on-video")?.textContent).toBe("Showing cut at 9:58 · After");
  await press("ArrowUp");
  expect(container.querySelector(".simple-on-video")?.textContent).toBe("Showing cut at 3:50 · After");
  await press("Escape");
  expect(container.querySelector('[aria-label="Call"]')).toBeNull();
  expect(container.querySelector(".simple-on-video")).toBeNull();
  expect(container.querySelector('[aria-label="Suggestion"]')).toBeNull();
});

it("steps through a pass's calls with a modified next/previous edit shortcut", async () => {
  useShortcutsStore.getState().setBinding("nextEdit", "Alt+ArrowDown");
  useShortcutsStore.getState().setBinding("prevEdit", "Alt+ArrowUp");
  try {
    flagged();
    useProjectStore.setState({ current: data });
    await show();
    await act(async () => {});
    const altArrow = (key: "ArrowDown" | "ArrowUp") => act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key, code: key, altKey: true, bubbles: true, cancelable: true }));
    });
    await altArrow("ArrowDown");
    expect(container.querySelector(".simple-on-video")?.textContent).toBe("Showing cut at 3:50 · After");
    await altArrow("ArrowDown");
    expect(container.querySelector(".simple-on-video")?.textContent).toBe("Showing cut at 9:58 · After");
    await altArrow("ArrowUp");
    expect(container.querySelector(".simple-on-video")?.textContent).toBe("Showing cut at 3:50 · After");
  } finally {
    localStorage.clear();
    resetShortcutsStore();
  }
});

it("says why ⌘Z can't take back a call once its pass has gone in, and leaves the Keep made before it alone", async () => {
  appliedEdits();
  flagged();
  const approve = vi.fn().mockResolvedValue({ outcome: "applied" });
  useProjectStore.setState({ current: data, approve });
  const unkeep = vi.spyOn(api, "unkeepEdits").mockResolvedValue(undefined);
  const undoKey = () => act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "z", metaKey: true, bubbles: true, cancelable: true })); });
  await showFolded();
  await act(async () => {});
  await openWaiting();
  await act(async () => {});
  await press("k");
  await act(async () => {});
  // Both calls are made, and the last one applies the pass.
  await openWaiting();
  await press("k");
  await press("k");
  await act(async () => {});
  expect(approve).toHaveBeenCalledWith("chg_ready", undefined, []);
  await event(d => ({ ...d, changes: d.changes.map(c => c.id === "chg_ready" ? { ...c, state: "approved" as const, appliedVersion: c.toVersion } : c) }));
  // The pass is in the video with every cut of it: ⌘Z says so in the timeline's bottom row, and takes nothing else back.
  await undoKey();
  await act(async () => {});
  expect(container.querySelector(".timeline-foot .timeline-undo-error")?.textContent).toBe("Couldn’t undo keep: its pass has been applied since.");
  expect(unkeep).not.toHaveBeenCalled();
  // It says so once for the whole pass, not once a call: the next ⌘Z goes on to the Keep made before the calls.
  await undoKey();
  await act(async () => {});
  expect(container.querySelector(".timeline-foot .timeline-undo-error")).toBeNull();
  expect(unkeep.mock.calls).toEqual([[PRJ, { threadId: threadWith("chg_approved_2").id, edits: [{ changeId: "chg_approved_2", spot: 2 }] }]]);
});

it("labels a length in seconds under a minute, as minutes and seconds above and with its hours from an hour, carrying a rounded 60", () => {
  expect(lengthLabel(4.25)).toBe("4.3 s");
  expect(lengthLabel(42.4)).toBe("42 s");
  expect(lengthLabel(75)).toBe("1:15");
  expect(lengthLabel(119.6)).toBe("2:00");
  expect(lengthLabel(59.4)).toBe("59 s");
  expect(lengthLabel(59.7)).toBe("1:00");
  // From an hour a length reads as every clock in the app does, "1:12:15" and not "72:15". A rounded 60 minutes carries
  // to the hour.
  expect(lengthLabel(3599.4)).toBe("59:59");
  expect(lengthLabel(3599.7)).toBe("1:00:00");
  expect(lengthLabel(4335)).toBe("1:12:15");
});

it("plans each cut's listen on the uncut video: After closes the cut up, a long Before skips its middle", () => {
  expect(cutAudition({ start: 10, end: 70 }, "after", 600)).toEqual({ start: 8, end: 73, skips: [{ start: 10, end: 70, removed: true }] });
  expect(cutAudition({ start: 10, end: 15 }, "before", 600)).toEqual({ start: 8, end: 17, skips: [] });
  expect(cutAudition({ start: 10, end: 70 }, "before", 600)).toEqual({ start: 8, end: 72, skips: [{ start: 13, end: 67 }] });
  // Near the ends of the video the context is what there is.
  expect(cutAudition({ start: 1, end: 599 }, "after", 600)).toEqual({ start: 0, end: 600, skips: [{ start: 1, end: 599, removed: true }] });
  // After also steps over other cuts that came out nearby, in order. Before plays the original through.
  const others = [{ start: 30, end: 31 }, { start: 8.5, end: 9 }, { start: 16, end: 17 }];
  expect(cutAudition({ start: 10, end: 15 }, "after", 600, { others })).toEqual({ start: 8, end: 19,
    skips: [{ start: 8.5, end: 9, removed: true }, { start: 10, end: 15, removed: true }, { start: 16, end: 17, removed: true }] });
  expect(cutAudition({ start: 10, end: 15 }, "before", 600, { others })).toEqual({ start: 8, end: 17, skips: [] });
  // An applied cut's Before plays a long passage whole.
  expect(cutAudition({ start: 10, end: 70 }, "before", 600, { whole: true })).toEqual({ start: 8, end: 72, skips: [] });
});

it("plays three seconds of kept footage after a cut through overlapping and consecutive removals", () => {
  const cut = { start: 10, end: 15 };
  const others = [{ start: 23, end: 24 }, { start: 19, end: 22 }, { start: 25, end: 26 }, { start: 16, end: 20 }];
  const listen = cutAudition(cut, "after", 30, { others });
  expect(listen).toEqual({ start: 8, end: 25, skips: [
    { ...cut, removed: true }, { start: 16, end: 22, removed: true }, { start: 23, end: 24, removed: true },
  ] });
  expect(cutAudition(cut, "after", 24.5, { others }).end).toBe(24.5);
  // Switching back to After at another cut needs three kept seconds from that join, too.
  expect(cutAudition(cut, "after", 30, { others, tailFrom: 22 }).end).toBe(27);
  expect(cutAudition(cut, "before", 30, { others, tailFrom: 22 }).end).toBe(25);
  // Adding fractional source times can put the stop a few ulps inside the next removal.
  const fractional = cutAudition({ start: 6.8, end: 9.8 }, "after", 20, {
    others: [{ start: 10.8, end: 11.8 }, { start: 13.5, end: 16.6 }, { start: 16.9, end: 17 }],
  });
  expect(fractional.end).toBeCloseTo(16.9, 9);
  expect(fractional.skips).toHaveLength(3);
});

it("revises the one call that's playing, and says so", async () => {
  flagged();
  useProjectStore.setState({ current: data });
  await show();
  await act(async () => {});
  await reviewCalls();
  await press("r");
  expect(container.querySelector(".simple-target")?.textContent).toContain("Revising the cut at 3:50");
  expect(useUiStore.getState().agentContext).toMatchObject({ changeId: "chg_ready", cutIndex: 1, time: 230, end: 233 });
});

it("plays changed footage while the editor answers the question about that cut", async () => {
  finishedPass();
  const measured = data.timeline!;
  vi.spyOn(api, "timeline").mockResolvedValue({ timeline: measured });
  vi.spyOn(api, "transcript").mockResolvedValue(buildTranscript());
  const question = callRequest("task_pickup", 1, { kind: "revise", state: "waiting_for_user", question: "Keep the new pickup?",
    cutConflict: { version: data.project.head!, range: { start: 8, end: 10 } } });
  data = { ...data, tasks: [...data.tasks.filter(t => t.state !== "waiting_for_user"), question],
    changes: data.changes.map(c => c.id === "chg_ready" ? { ...c, state: "revising" as const } : c) };
  useProjectStore.setState({ current: data });
  const listen = vi.spyOn(player, "audition");
  await show();
  await click(columnRows("Needs review").find(row => row.classList.contains("is-asking"))!);
  expect(call().textContent).toContain("Needs your answer");
  expect(onVideo()).toBe("Current passage at 0:08");
  expect(listen).toHaveBeenLastCalledWith({ start: 6, end: 12, skips: [] }, expect.any(Number));
  expect(boxTag()).toBe("Answer");
  expect(useUiStore.getState().agentContext).toBeNull();
  await click(transcriptLink());
  const words = call().querySelector('[aria-label="Words in the current passage"]')!;
  expect(words.textContent?.trim()).not.toBe("");
  expect(words.querySelector("del, .edit-passage-cut")).toBeNull();
  // A later trim moves the passage during the question. Answer on the open card plays the new location.
  const shifted = { ...applyOps(measured, [{ op: "rippleDelete", start: 2, end: 3 }]), version: "newer" };
  await event(d => ({ ...d, project: { ...d.project, head: shifted.version }, timeline: shifted }));
  await click(call().querySelector('button[aria-label="Answer"]')!);
  expect(listen).toHaveBeenLastCalledWith({ start: 5, end: 11, skips: [] }, expect.any(Number));
  expect(onVideo()).toBe("Current passage at 0:07");
  expect(boxTag()).toBe("Answer");
  // When Scarlet has no unique passage, the same card can still take the editor's answer without seeking.
  listen.mockClear();
  await event(d => ({ ...d, tasks: d.tasks.map(t => t.id === question.id ? { ...t, cutConflict: { version: shifted.version } } : t) }));
  await click(call().querySelector('button[aria-label="Answer"]')!);
  expect(listen).not.toHaveBeenCalled();
  expect(onVideo()).toBeFalsy();
  expect(container.querySelector(".simple-timeline-band")).toBeNull();
  expect(boxTag()).toBe("Answer");
});

it("uses the reviewed footage and preview for a call revised on a newer timeline", async () => {
  finishedPass();
  vi.spyOn(api, "transcript").mockResolvedValue({ ...buildTranscript(), segments: [] });
  const before = data.timeline!;
  const range = { start: 8, end: 10 };
  const preview = { ...applyOps(before, [{ op: "rippleDelete", ...range }]), version: "pickup-preview" };
  const load = vi.spyOn(api, "timeline").mockImplementation(async (_, version) => ({ timeline: version === preview.version ? preview : before }));
  data = { ...data, changes: data.changes.map(c => c.id === "chg_ready" ? { ...c, fromVersion: "old-pass",
    cutEdits: [{ index: 0, version: before.version, range, previewVersion: preview.version }] } : c) };
  useProjectStore.setState({ current: data });
  const listen = vi.spyOn(player, "audition");
  await show();
  await reviewCalls();
  await click(passRow(STAGED[0]!.reason));
  expect(load.mock.calls.filter(([project, version]) => project === PRJ && version === preview.version)).toHaveLength(1);
  expect(onVideo()).toBe("Showing cut at 0:08 · After");
  expect(listen).toHaveBeenLastCalledWith({ start: 6, end: 13, skips: [{ ...range, removed: true }] }, expect.any(Number));
  expect(useUiStore.getState().agentContext).toMatchObject({ cutIndex: 0, version: before.version, time: 8, end: 10 });
  await click(call().querySelector(".edit-card-before")!);
  expect(listen).toHaveBeenLastCalledWith({ start: 6, end: 12, skips: [] }, expect.any(Number));
  await click(transcriptLink());
  expect(call().querySelector(".edit-passage-cut")?.textContent).toBe("2.0 s");
  await pauses();
  load.mockClear();
  await event(d => ({ ...d, project: { ...d.project, head: "newer" }, timeline: { ...d.timeline!, version: "newer" } }));
  // The version it was reviewed on was the working cut a moment ago: it is still in hand, and isn't read again. Reading
  // it again left a moment with no timeline, in which the card went back to the video and came up again.
  expect(load.mock.calls.filter(([project, version]) => project === PRJ && version === before.version)).toEqual([]);
  expect(onVideo()).toBe("Showing cut at 0:08 · Before · As reviewed");
});

it("leaves the pass's flagged edits off the timeline while a call shows as reviewed on an older version", async () => {
  finishedPass();
  vi.spyOn(api, "transcript").mockResolvedValue({ ...buildTranscript(), segments: [] });
  const before = data.timeline!;
  const range = { start: 8, end: 10 };
  const preview = { ...applyOps(before, [{ op: "rippleDelete", ...range }]), version: "pickup-preview" };
  vi.spyOn(api, "timeline").mockImplementation(async (_, version) => ({ timeline: version === preview.version ? preview : before }));
  // The pass's request has an edit in the video already.
  data = { ...data, changes: data.changes.map(c => c.id === "chg_ready" ? { ...c, fromVersion: "old-pass",
    cutEdits: [{ index: 0, version: before.version, range, previewVersion: preview.version }] }
    : c.id === "chg_pause_v1" ? { ...c, state: "approved" as const } : c) };
  useProjectStore.setState({ current: data });
  // The pass's request also made an edit that asks for a look, a title card at 0:14, listed on the working cut.
  const passThreadId = threadWith("chg_ready").id;
  vi.spyOn(api, "threadEdits").mockImplementation(async (_project, threadId) => ({ version: data.project.head!,
    edits: threadId !== passThreadId ? [] : [{ changeId: "chg_ready", spot: 0, label: "title card", range: { start: 14, end: 15 }, previous: [], check: "The title may cover the speaker" }] }));
  await show();
  await reviewCalls();
  await click(passRow(STAGED[0]!.reason));
  await press("0");
  const marks = () => [...container.querySelectorAll<HTMLElement>(".simple-timeline-mark")].map(m => m.style.left);
  // On the working cut, the title card's tick is with the calls'.
  expect(marks()).toContain("87.5%");
  await pauses();
  await event(d => ({ ...d, project: { ...d.project, head: "newer" }, timeline: { ...d.timeline!, version: "newer" } }));
  await press("0");
  // The call is now shown on the version it was reviewed on, where the title card's time on the working cut isn't
  // where its footage is. Its tick goes, as the other calls' do.
  expect(onVideo()).toContain("As reviewed");
  expect(marks()).not.toContain("87.5%");
});

it.each([false, true])("answers the carried cut after another part moved and renumbered it (saved current index: %s)", async savedIndex => {
  runningPass();
  const request = callRequest("task_queued_revision", 1, { kind: "revise" });
  data = { ...data, tasks: [...data.tasks.filter(t => t.state !== "waiting_for_user"), request] };
  useProjectStore.setState({ current: data });
  const listen = vi.spyOn(player, "audition");
  await show();
  // The run takes out one second before the call and stages a new cut ahead of it. Its second call is now third.
  const cuts = STAGED.map(c => ({ ...c, start: c.start - 1, end: c.end - 1 }));
  cuts.splice(1, 0, { start: 3, end: 4, reason: "Another pause." });
  await nextPart({ cutReasons: cuts }, [{ start: 0, end: 1, reason: "Opening pause." }]);
  const currentPass = "chg_ready_part2";
  await event(d => ({ ...d, changes: d.changes.map(c => c.id === currentPass
    ? { ...c, state: "revising" as const, revisionFrom: { state: "ready" as const, taskId: request.id } }
    // A timeline operation without a saved removal list needs the engine's resolved cut index.
    : savedIndex && c.id === "chg_part2_applied" ? { ...c, cutReasons: undefined } : c),
    tasks: d.tasks.map(t => t.id === request.id ? { ...t, state: "waiting_for_user" as const, question: "Keep the pickup?",
      cutConflict: { version: d.project.head!, range: { start: 8, end: 10 }, ...(savedIndex && { changeId: currentPass, index: 2 }) } }
      : t.id === "task_done" ? { ...t, state: "done" as const } : t) }));
  await click(columnRows("Needs review").find(row => row.classList.contains("is-asking"))!);
  // The card names the call by its row's time in the list, where the run's new cut put it.
  expect(call().querySelector(".edit-card-count")?.textContent).toBe("Cut 0:05");
  expect(call().textContent).toContain(STAGED[1]!.reason);
  expect(onVideo()).toBe("Current passage at 0:08");
  expect(boxTag()).toBe("Answer");
  await click(call().querySelector('button[aria-label="Answer"]')!);
  expect(listen).toHaveBeenLastCalledWith({ start: 6, end: 12, skips: [] }, expect.any(Number));
  expect(useUiStore.getState().agentContext).toBeNull();
});

it("revises just the applied edit that's showing, even with a pass waiting, and marks where its cut came out", async () => {
  flagged();
  useProjectStore.setState({ current: data });
  vi.spyOn(api, "threadEdits").mockResolvedValue({ version: data.project.head!, edits: [
    { changeId: "chg_approved_2", spot: 0, label: "Keep the image test", range: { start: 8, end: 12 }, at: 10,
      beforeCut: { version: "v_before", removed: { start: 10, end: 12.4 } }, previous: [] },
  ] });
  // This case opens the passage while its transcript request is still in flight.
  vi.spyOn(api, "transcript").mockReturnValue(new Promise(() => {}));
  const beforeTimeline = vi.spyOn(api, "timeline").mockResolvedValue({ timeline: { ...data.timeline!, version: "v_before" } } as never);
  const audition = vi.spyOn(player, "audition");
  await show();
  await click(buttonIn(turnFor("chg_approved_2"), "See edit")!);
  await act(async () => {});
  // The edit on screen hides the pass that's waiting. Its chat row says how much came out, and so does the timeline.
  expect(container.querySelector('[aria-label="Suggestion"]')).toBeNull();
  const bar = editPanel()!;
  expect(buttonIn(bar, "Apply")).toBeUndefined();
  expect(rowDetail(editsColumn()!.querySelector(".simple-pass-list button.is-on")!)).toBe("Applied");
  expect(container.textContent).toContain("Cut · 2.4 s");
  // It quotes what the cut took out, in red without strikethrough, and plays on the version before it: the timeline shades what came out
  // and After steps over it.
  expect(beforeTimeline).toHaveBeenCalledWith(PRJ, "v_before");
  expect(container.querySelector(".simple-timeline-band")?.textContent).toBe("Cut · 2.4 s");
  // The timeline is on the version before the cut, where the waiting pass's times don't hold: its calls draw no dot here.
  expect(container.querySelector(".simple-timeline-mark")).toBeNull();
  expect(container.querySelector(".simple-on-video")?.textContent).toBe("Showing “Keep the image test” · After");
  // A cut has no Before/After switch. One icon plays it with the cut footage: unlit while it plays as the video runs.
  expect(bar.querySelector(".compare-switch")).toBeNull();
  expect(beforeIcon(bar)).toEqual(["BeforeAfter\\", "Before", "false", "Play Before (\\)"]);
  // Hovering it names its key. Nothing is drawn between the card and the band.
  expect(bar.querySelector(".edit-card-before")?.getAttribute("aria-keyshortcuts")).toBe("\\");
  // The card is one row. The cut's words are folded behind a small icon.
  expect(bar.querySelector(".edit-card-script, .review-step, .edit-passage")).toBeNull();
  const script = transcriptLink();
  expect([...transcriptName(), script.getAttribute("aria-expanded")]).toEqual(["", "Show transcript", "Show transcript", "false"]);
  expect(openHead()!.querySelector(".edit-passage")).toBeNull();
  // Opened, the mark where the cut joins says how much came out, in red: it is applied. The icon folds it away again.
  await click(script);
  expect([...transcriptName(), transcriptLink().getAttribute("aria-expanded")]).toEqual(["", "Hide transcript", "Hide transcript", "true"]);
  expect(openHead()!.querySelector(".thread-passage:not(.is-call) .edit-passage-cut")?.textContent).toBe("2.4 s");
  // The words around it are still on their way, and the passage says so.
  expect(openHead()!.querySelector(".edit-passage-wait")?.textContent).toBe("Loading the words…");
  await click(transcriptLink());
  expect(openHead()!.querySelector(".edit-passage")).toBeNull();
  expect(container.querySelector(".simple-timeline-bracket")).toBeNull();
  expect(audition).toHaveBeenLastCalledWith({ start: 8, end: 15.4, skips: [{ start: 10, end: 12.4, removed: true }], beyond: waitingCallCuts }, expect.any(Number));
  // After steps over the shaded passage, so a click inside it plays it in Before from that point, and the icon lights
  // by itself, with a flash. Without layout the click lands on the passage's first frame.
  const band = () => container.querySelector<HTMLElement>(".simple-timeline-band")!;
  expect(band().classList.contains("is-live")).toBe(true);
  await act(async () => { band().dispatchEvent(new PointerEvent("pointerdown", { pointerId: 1, isPrimary: true, button: 0, bubbles: true })); });
  expect(audition).toHaveBeenLastCalledWith({ start: 8, end: 14.4, skips: [], from: 10, through: true }, expect.any(Number));
  expect(usePlayerStore.getState().scrubGesture).toBeUndefined();
  expect(beforeIcon(bar)).toEqual(["BeforeAfter\\", "Before", "true", "Back to After (\\)"]);
  expect(bar.querySelector(".edit-card-before.is-flash")).not.toBeNull();
  // It is this cut's own footage, so nothing above the card's row says whose it is.
  expect(container.querySelector(".edit-card-switched")).toBeNull();
  // On Before the passage plays, and scrubs as any footage.
  expect(band().classList.contains("is-live")).toBe(false);
  // \\ goes back, and plays the join from the top.
  await press("\\");
  expect(beforeIcon(bar)).toEqual(["BeforeAfter\\", "Before", "false", "Play Before (\\)"]);
  expect(bar.querySelector(".edit-card-before.is-flash")).toBeNull();
  expect(audition).toHaveBeenLastCalledWith({ start: 8, end: 15.4, skips: [{ start: 10, end: 12.4, removed: true }], beyond: waitingCallCuts }, expect.any(Number));
  // \\ switches to Before, which plays straight through the cut.
  await press("\\");
  expect(beforeIcon(bar)).toEqual(["BeforeAfter\\", "Before", "true", "Back to After (\\)"]);
  expect(container.querySelector(".simple-on-video")?.textContent).toBe("Showing “Keep the image test” · Before");
  expect(audition).toHaveBeenLastCalledWith({ start: 8, end: 14.4, skips: [] }, expect.any(Number));

  await click(buttonIn(bar, "Revise")!);
  expect(container.querySelector(".simple-target")?.textContent).toContain("Revising “Keep the image test” at 0:10");
  expect(useUiStore.getState().agentContext).toMatchObject({ changeId: "chg_approved_2" });

  // The pass that's waiting is still counted in the edits column.
  await press("Escape");
  expect(editPanel()).toBeNull();
  expect(waitingCount()).toBe("2 need you");
});

const menuItems = () => [...container.querySelectorAll('[role="menuitem"]')].map(i => i.textContent?.trim());
const menuItem = (text: string) => [...container.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(i => i.textContent?.trim() === text)!;

it("says when the chat is dragged near its narrowest, so its header can give its room to what matters most", async () => {
  vi.stubGlobal("innerWidth", 2000);
  // The editor left the chat at its narrowest.
  localStorage.setItem("scarlet.conversationsWidth", "320");
  try {
    await show();
    const rail = () => container.querySelector<HTMLElement>("#simple-chat")!;
    const divider = () => container.querySelector<HTMLElement>('[role="separator"][aria-label="Resize sidebar"]')!;
    /** How wide the chat is, and what it says of being narrow: an empty mark, or nothing at all. */
    const narrow = () => [rail().style.width, rail().getAttribute("data-narrow")];
    expect(narrow()).toEqual(["320px", ""]);
    divider().setPointerCapture = vi.fn();
    const pointer = (type: string, clientX: number) => new PointerEvent(type, { bubbles: true, button: 0, isPrimary: true, pointerId: 1, clientX });
    // Dragged wider it stops saying so from 360px, and says it again under that.
    await act(() => divider().dispatchEvent(pointer("pointerdown", 320)));
    await act(() => divider().dispatchEvent(pointer("pointermove", 380)));
    expect(narrow()).toEqual(["380px", null]);
    await act(() => divider().dispatchEvent(pointer("pointermove", 360)));
    expect(narrow()).toEqual(["360px", null]);
    await act(() => divider().dispatchEvent(pointer("pointermove", 359)));
    expect(narrow()).toEqual(["359px", ""]);
    await act(() => divider().dispatchEvent(pointer("pointerup", 380)));
    expect(narrow()).toEqual(["380px", null]);
    // Left there, it opens that way.
    await act(async () => root.render(null));
    await show();
    expect(narrow()).toEqual(["380px", null]);
    // A window too small for the sidebar beside the player lays it out another way, at no width of its own: it never says so.
    await act(async () => root.render(null));
    const lone = (compact: boolean) => act(async () => root.render(<ChatRail compact={compact} id="lone-chat" storageKey="scarlet.conversationsWidth" minWidth={320}>Chat</ChatRail>));
    const loneRail = () => container.querySelector<HTMLElement>("#lone-chat")!;
    localStorage.setItem("scarlet.conversationsWidth", "320");
    await lone(false);
    expect([loneRail().style.width, loneRail().getAttribute("data-narrow")]).toEqual(["320px", ""]);
    await lone(true);
    expect([loneRail().style.width, loneRail().hasAttribute("data-narrow")]).toEqual(["", false]);
    // Two columns either side of the player, both dragged as wide as they went: the second gives way to the first, and
    // the first leaves the second its narrowest, so the player keeps its 360px between them.
    await act(async () => root.render(null));
    localStorage.setItem("scarlet.conversationsWidth", "5000");
    localStorage.setItem("scarlet.pairWidth", "5000");
    const room = window.innerWidth;
    const measured = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      return { width: parseFloat(this.style.width) || 0 } as DOMRect;
    });
    try {
      await act(async () => root.render(<>
        <ChatRail compact={false} id="pair-chat" storageKey="scarlet.conversationsWidth" minWidth={320} reserve={260}>Chat</ChatRail>
        <ChatRail compact={false} id="pair-words" storageKey="scarlet.pairWidth" minWidth={260} maxWidth={available => available * 0.4} beside="pair-chat" side="right">Words</ChatRail>
      </>));
      const widths = ["#pair-chat", "#pair-words"].map(id => parseFloat(container.querySelector<HTMLElement>(id)!.style.width));
      expect(widths).toEqual([room - 620, 260]);
      expect(room - widths[0]! - widths[1]!).toBe(360);
    } finally { measured.mockRestore(); localStorage.removeItem("scarlet.pairWidth"); }
  } finally { localStorage.removeItem("scarlet.conversationsWidth"); }
});

const openMenu = () => click(container.querySelector('[aria-label="More"]')!);
const moreButton = () => container.querySelector<HTMLElement>('[aria-label="More"]')!;
const mediaButton = () => container.querySelector<HTMLButtonElement>('.simple-tools button.simple-media')!;
/** A row of the menu by its name, whatever status or mark follows the name. */
const menuRow = (name: string) => [...container.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(i => i.textContent?.trim().startsWith(name))!;
/** Open Media from the header icon button, or Export from the ⋯ menu. */
const openMedia = () => click(mediaButton());
const openExport = async () => { await openMenu(); await click(menuRow("Export")); };
const pickQuality = (name: string) => click(container.querySelector(`#export-quality button[aria-label="${name}"]`)!);
const pickedQuality = () => container.querySelector('#export-quality button[aria-pressed="true"]')!.getAttribute("aria-label");
/** The thin progress line at the foot of Media or ⋯ while videos cache or export, and how much of it is filled (0–100). */
const moreLine = () => moreButton().querySelector<HTMLElement>(".progress-line");
const mediaLine = () => mediaButton().querySelector<HTMLElement>(".progress-line");
const lineDrawn = (line = moreLine()) => Math.round(parseFloat(line?.querySelector<HTMLElement>("span")?.style.width || "0"));
/** The header's model selector button. */
const modelButton = () => container.querySelector<HTMLButtonElement>(".simple-tools .simple-model")!;
/** What hovering the menu's button says. */
const moreTitle = () => moreButton().querySelector<HTMLElement>(".simple-more")!.title;

it("keeps Back, the model selector, a compact Media icon and ⋯ in the chat header, and holds the project name, Export and project tools in ⋯", async () => {
  await show();
  const header = container.querySelector<HTMLElement>(".simple-rail .simple-header")!;
  const back = header.querySelector<HTMLAnchorElement>('a[href="/"]');
  expect(back?.getAttribute("aria-label")).toBe("Projects");
  expect(header.querySelector("h1")).toBeNull();
  const tools = header.querySelector(".simple-tools")!;
  expect([...tools.querySelectorAll(":scope > button, :scope > div > button")].map(b => b.getAttribute("aria-label") || b.textContent?.trim()))
    .toEqual(["Project usage", modelButton().getAttribute("aria-label") || modelButton().textContent?.trim(), "Media", "More"]);
  expect(mediaButton().title).toBe("Media");
  expect(mediaButton().classList.contains("needs-you")).toBe(false);
  expect(mediaButton().getAttribute("aria-description")).toBeNull();
  expect(buttonIn(tools, "Export")).toBeUndefined();
  expect(buttonIn(tools, "History")).toBeUndefined();
  expect(moreButton().querySelector(".needs-you")).toBeNull();
  expect(moreButton().getAttribute("aria-description")).toBeNull();
  await openMenu();
  expect(container.querySelector('[role="menu"] .simple-menu-project')?.textContent).toBe(data.project.name);
  expect(menuItems()).toEqual(["Export", "Learnings", "Transcript", "Transitions", "Project settings", `App settings${shortKeyLabel(OPEN_SETTINGS_BINDING)}`, "−", "100%", "+", "Updates"]);
  expect(container.querySelector('[role="menu"] .menu-dot')).toBeNull();
  await click(menuItem("Transitions"));
  expect(container.querySelector('[role="dialog"][aria-label="Transitions"]')).not.toBeNull();
  await click(container.querySelector('button[aria-label="Close transitions"]')!);
  expect(container.querySelector('[role="dialog"][aria-label="Transitions"]')).toBeNull();
  for (const [open, field] of [[openMedia, "#media-file-types"], [openExport, "#export-range"]] as const) {
    await open();
    await act(async () => { await vi.dynamicImportSettled(); });
    const dialog = container.querySelector("dialog[open]")!;
    expect(dialog.querySelector(field)).not.toBeNull();
    await click(dialog.querySelector('button[aria-label="Close"]')!);
  }
  await openMenu();
  expect(menuItem("Updates").title).toBe("Check for Scarlet updates");
  expect(menuItem("Updates").getAttribute("href")).toBe("/settings#updates");
  await click(menuItem("Project settings"));
  expect(useUiStore.getState().projectSettingsOpen).toBe(true);
  useUiStore.getState().setProjectSettingsOpen(false);
});

it("keeps project usage one icon wide after editing and updates the open breakdown as reports arrive", async () => {
  const done = Task.parse({
    id: "task_usage", projectId: PRJ, kind: "edit", agent: "codex", instruction: "Tighten the intro",
    state: "done", createdBy: { type: "human", name: "Editor" }, createdAt: new Date().toISOString(), workedMs: 42000,
  });
  const usage = { runs: 1, inputTokens: 10000, outputTokens: 2000, cacheReadTokens: 0, cacheWriteTokens: 0,
    reasoningTokens: 0, totalTokens: 12000, estimatedApiCostUsd: 0.14, firstAt: null, lastAt: null };
  useProjectStore.setState({ current: { ...data, tasks: [done], changes: [], notes: [], taskUsage: { [done.id]: usage } } });
  await show();
  const button = container.querySelector<HTMLButtonElement>('.simple-tools button[aria-label="Project usage"]')!;
  const dialog = () => container.querySelector<HTMLElement>('[role="dialog"][aria-label="Project usage"]');
  expect(button.textContent).toBe("");
  expect(button.querySelector("svg")).not.toBeNull();
  const price = (0.14).toLocaleString(undefined, { style: "currency", currency: "USD" });
  expect(button.title).toBe(`Project usage · 12K tokens · ${price} est.`);
  expect(dialog()).toBeNull();
  await click(button);
  expect(document.activeElement).toBe(dialog());
  expect([...dialog()!.querySelectorAll("dd")].map(el => el.textContent)).toEqual([(12000).toLocaleString(), "42s", price]);
  expect(dialog()!.querySelector("tbody th")?.textContent).toBe("Tighten the intro");
  if (process.platform === "darwin") {
    const { checkUsageLayout } = await import("../../test/usageLayout");
    checkUsageLayout(dialog()!.outerHTML);
  }
  await act(async () => useProjectStore.getState().applyEvent({
    type: "task.usage", projectId: PRJ, taskId: done.id, usage: { ...usage, inputTokens: 11000, totalTokens: 13000, estimatedApiCostUsd: null },
  }));
  expect(button.title).toBe("Project usage · 13K tokens · Cost unavailable");
  expect(dialog()!.querySelector("dd")?.textContent).toBe((13000).toLocaleString());
  expect(dialog()!.textContent).toContain("Unavailable");
  await act(async () => useProjectStore.setState(state => ({ current: { ...state.current!, taskUsageStatus: "error" } })));
  expect(button.title).toBe("Project usage · History unavailable");
  expect(dialog()!.textContent).toContain("These figures may be incomplete.");
  expect(dialog()!.textContent).not.toContain("Total tokens");
  await act(async () => { dialog()!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
  expect(dialog()).toBeNull();
  expect(document.activeElement).toBe(button);
});

const updateShortcut = () => container.querySelector<HTMLButtonElement>(".simple-tools button.update-trigger");

async function showWithSettings() {
  const { SettingsPage } = await import("./SettingsPage");
  const router = createMemoryRouter([
    { path: "/p/:id", element: <SimpleWorkspace /> },
    { path: "/settings", element: <SettingsPage /> },
  ], { initialEntries: [`/p/${PRJ}`] });
  await act(async () => root.render(<RouterProvider router={router} />));
  return router;
}

it("opens Updates from ⋯ even when no update is waiting", async () => {
  const check = vi.spyOn(desktop, "latestUpdateRevision");
  const router = await showWithSettings();
  expect(updateShortcut()).toBeNull();
  await openMenu();
  await click(menuItem("Updates"));
  expect(router.state.location).toMatchObject({ pathname: "/settings", hash: "#updates" });
  expect(container.querySelector(".settings-section-title")?.textContent).toBe("Updates");
  expect(container.querySelector('[aria-label="Check this computer for updates"]')).not.toBeNull();
  expect(container.querySelector(".computer-update-row button")).toBeNull();
  expect(container.querySelector("#changelog-heading")?.textContent).toBe("What’s new");
  expect(container.querySelector('[role="menu"], dialog[open]')).toBeNull();
  expect(check).not.toHaveBeenCalled();
});

it("can restart from the header and still open Updates from ⋯", async () => {
  vi.spyOn(updateStatus, "useUpdateStatus").mockReturnValue({ ready: "1.5.0", building: null, source: "release" });
  vi.spyOn(desktop, "updateChangelog").mockResolvedValue("");
  const restart = vi.spyOn(desktop, "restartForUpdate").mockRejectedValueOnce("An edit is running.");
  const router = await showWithSettings();
  const shortcut = updateShortcut()!;
  expect(shortcut.classList.contains("is-ready")).toBe(true);
  expect(shortcut.textContent).toBe("Update Scarlet");
  expect(shortcut.getAttribute("aria-description")).toBe("Scarlet v1.5.0 is ready to install");
  expect(shortcut.querySelector("svg")).not.toBeNull();
  expect(shortcut.getAttribute("aria-haspopup")).toBe("menu");
  expect(moreButton().querySelector(".needs-you")).toBeNull();
  await click(shortcut);
  const install = () => container.querySelector<HTMLButtonElement>('.computer-updates [aria-label="Update this computer"]')!;
  expect(router.state.location.pathname).not.toBe("/settings");
  expect(restart).not.toHaveBeenCalled();
  const action = document.querySelector<HTMLButtonElement>('[role="menu"] button')!;
  expect(action.getAttribute("aria-label")).toBe("Update this computer");
  expect(action.textContent).toBe("Update");
  await click(action);
  expect(document.querySelector('[role="menu"] [role="alert"]')?.textContent).toContain("An edit is running.");
  await click(shortcut);
  expect(updateShortcut()?.textContent).toBe("Update Scarlet");
  await openMenu();
  const row = menuRow("Updates");
  expect(row.textContent).toContain("v1.5.0");
  expect(row.title).toBe("Scarlet v1.5.0 is ready to install");
  expect(row.querySelector(".menu-dot.is-ok")).not.toBeNull();
  await click(row);
  expect(router.state.location).toMatchObject({ pathname: "/settings", hash: "#updates" });
  expect(install()).not.toBeNull();
  expect(container.querySelector(".computer-updates")?.textContent).not.toContain("An edit is running.");
  expect(restart).toHaveBeenCalledTimes(1);
});

it("shows download progress in the header dropdown and ⋯ without an attention dot", async () => {
  const building = { revision: "1.5.0", done: 0.42, step: 0, stepStarted: 0, stepSeconds: 0 };
  vi.spyOn(updateStatus, "useUpdateStatus").mockReturnValue({ ready: null, building, source: "release" });
  vi.spyOn(desktop, "updateChangelog").mockResolvedValue("");
  await showWithSettings();
  expect(updateShortcut()?.textContent).toBe("Update Scarlet 42%");
  await click(updateShortcut()!);
  expect(document.querySelector('[role="menu"] [role="progressbar"]')?.getAttribute("aria-valuenow")).toBe("42");
  expect(document.querySelector('[role="menu"] button')).toBeNull();
  await click(updateShortcut()!);
  expect(moreButton().querySelector(".needs-you")).toBeNull();
  expect(moreLine()).toBeNull();
  await openMenu();
  const row = menuRow("Updates");
  expect(row.textContent).toContain("Updating 42%");
  expect(row.title).toBe("Downloading Scarlet v1.5.0 · 42%");
  await click(row);
  const page = container.querySelector(".computer-updates")!;
  expect(page.textContent).toContain("Preparing 42%");
  expect(page.querySelector<HTMLElement>('[role="progressbar"]')?.getAttribute("aria-valuenow")).toBe("42");
  expect(page.querySelector<HTMLButtonElement>('button[aria-label="Update this computer"]')?.disabled).toBe(true);
});

/** The Transcript from the menu, once its pane and the words have loaded. */
const openTranscript = async () => {
  vi.spyOn(api, "transcript").mockImplementation(async mediaId => buildDb().transcripts[mediaId]!);
  await openMenu();
  await click(menuItem("Transcript"));
  await act(async () => { await vi.dynamicImportSettled(); });
  await vi.waitFor(() => expect(container.querySelector(".simple-transcript [data-w]")).not.toBeNull());
};

it("heads the Transcript as the chat is headed, with its name and a ×, and gives the column to the words alone", async () => {
  await show();
  await openTranscript();
  const rail = container.querySelector<HTMLElement>(".simple-transcript-rail")!;
  // It is a column of its own on the right of the player, not in the chat.
  expect(rail.previousElementSibling?.classList.contains("simple-stage")).toBe(true);
  expect(container.querySelector(".simple-rail .simple-transcript, .simple-thread .simple-transcript")).toBeNull();
  const head = rail.querySelector<HTMLElement>(".simple-header")!;
  expect([...head.children].map(c => c.textContent || c.getAttribute("aria-label"))).toEqual(["Transcript", "Close transcript"]);
  // No toolbar, figures, key box or notes: the words, and a dim line naming each turn's time.
  const pane = rail.querySelector<HTMLElement>(".simple-transcript")!;
  expect(pane.querySelector(".reading-toolbar, .reading-window, .reading-keys, [aria-label='Keyboard shortcuts'], .border-warn")).toBeNull();
  expect(pane.querySelector(".reading-turn-head")?.textContent).toBe("0:00");
  await click(head.querySelector('[aria-label="Close transcript"]')!);
  expect(container.querySelector(".simple-transcript-rail, .simple-transcript")).toBeNull();
});

it("shows the whole transcript, places the playhead on a clicked word, lights the sentence it is in, and finds words", async () => {
  await show();
  await openTranscript();
  const pane = container.querySelector<HTMLElement>(".simple-transcript")!;
  // The whole of it, with no pages to load and no offer to transcribe a file without words.
  expect(pane.textContent).not.toMatch(/Load (earlier|later) words|Transcribe/);
  const seek = vi.spyOn(player, "seek"), play = vi.spyOn(player, "play");
  const word = (i: number) => pane.querySelector<HTMLElement>(`[data-w="${i}"]`)!;
  await click(word(5));
  expect(seek).toHaveBeenCalled();
  expect(play).not.toHaveBeenCalled();
  await act(async () => usePlayerStore.setState({ time: seek.mock.calls.at(-1)![0] + 0.01 }));
  expect(word(5).hasAttribute("data-current")).toBe(true);
  expect(pane.querySelectorAll("[data-near]").length).toBeGreaterThan(1);
  // Search marks every match and Enter places the playhead on the one in hand.
  const field = pane.querySelector<HTMLInputElement>('input[type="search"]')!;
  await act(async () => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, "the"); field.dispatchEvent(new Event("input", { bubbles: true })); });
  const count = pane.querySelector(".transcript-search-count")!.textContent!;
  expect(count).toMatch(/^1 of \d+$/);
  expect(pane.querySelectorAll('[data-match="current"]').length).toBe(1);
  seek.mockClear();
  await act(async () => { field.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); });
  expect(seek).toHaveBeenCalledTimes(1);
  await act(async () => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, "zzzz"); field.dispatchEvent(new Event("input", { bubbles: true })); });
  expect(pane.querySelector(".transcript-search-count")!.textContent).toBe("No matches.");
});

it("closes the Transcript on one Esc from its search field once the field is empty, after Esc has cleared a search", async () => {
  appliedEdits();
  await show();
  const transcript = () => container.querySelector(".simple-transcript");
  const field = () => container.querySelector<HTMLInputElement>('.simple-transcript input[type="search"]')!;
  const esc = () => act(async () => { field().dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })); });
  await openTranscript();
  // With words in the field, Esc clears the search and the Transcript stays.
  await act(async () => {
    field().focus();
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field(), "the");
    field().dispatchEvent(new Event("input", { bubbles: true }));
  });
  await esc();
  expect([field().value, !!transcript()]).toEqual(["", true]);
  // Empty, the field has nothing of its own for Esc: one Esc closes the Transcript, as its × says.
  await esc();
  expect(transcript()).toBeNull();
  // An edit that's open still takes that Esc first, then the Transcript.
  await click(editRows()[1]!);
  await act(async () => {});
  await openTranscript();
  await openMenu();
  expect(menuRow("Hide transcript").querySelector(".menu-value")).toBeNull();
  await click(moreButton());
  await act(async () => field().focus());
  await esc();
  expect([!!editPanel(), !!transcript()]).toEqual([false, true]);
  await press("Escape");
  expect(transcript()).toBeNull();
});

it("keeps editing and preview progress out of the timeline while the request and background preview continue", async ({ onTestFinished }) => {
  vi.useFakeTimers();
  onTestFinished(() => { vi.useRealTimers(); });
  const preview = { ...data.renders.find(r => r.kind === "full")!, id: "rnd_caching", state: "running" as const, progress: 0.35 };
  const other = { ...preview, id: "rnd_delivery", quality: "delivery" as const, key: "current-delivery", progress: 0.62 };
  const renders = [other, preview];
  vi.mocked(api.renders).mockResolvedValue({ renders, fullRenderKeys: data.fullRenderKeys });
  const claim = vi.spyOn(api, "requestRender").mockImplementation(async () => ({
    render: useProjectStore.getState().current!.renders.find(r => r.id === preview.id)!,
  }));
  vi.spyOn(api, "releaseRender").mockResolvedValue();
  useProjectStore.setState({ current: { ...data, renders } });
  const checkFooter = () => {
    const foot = container.querySelector(".timeline-foot")!;
    expect(foot.querySelector(".timeline-clock")).not.toBeNull();
    expect(foot.querySelector('[aria-label="Timeline zoom"]')).not.toBeNull();
    expect(foot.textContent).not.toMatch(/Scarlet is editing|Rendering timeline/);
    expect(foot.querySelector('[role="progressbar"], .progress-line, .req-mark')).toBeNull();
  };
  const update = (state: "running" | "queued" | "done", value: number) => act(async () =>
    useProjectStore.setState({ current: { ...data, renders: [other, { ...preview, state, progress: value }] } }));
  await show();
  expect(container.querySelector(".simple-cache")).toBeNull();
  expect(mediaLine()).toBeNull();
  expect(moreLine()).toBeNull();
  expect(mediaButton().title).toBe("Media");
  expect(mediaButton().getAttribute("aria-description")).toBeNull();
  expect(runOf("task_running").querySelector(".req-now")).not.toBeNull();
  expect(container.querySelector(".timeline-editing-wash")).toBeNull();
  checkFooter();
  await update("queued", 0);
  await update("running", 0);
  checkFooter();
  await act(async () => { await vi.advanceTimersByTimeAsync(750); });
  expect(claim).toHaveBeenCalledOnce();
  await update("running", 0.999);
  checkFooter();
  await update("done", 1);
  checkFooter();
  expect(mediaLine()).toBeNull();
  expect(moreButton().getAttribute("aria-description")).toBeNull();
  await openMenu();
  expect(menuItems()).not.toContain("Pause media processing");
});

it("keeps background preview progress hidden when entering and leaving Notes mode", async ({ onTestFinished }) => {
  vi.useFakeTimers();
  onTestFinished(() => { vi.useRealTimers(); });
  const video = data.media.find(m => m.kind === "video")!;
  const preview = { ...data.renders.find(r => r.kind === "full")!, state: "running" as const, progress: 0.35 };
  vi.mocked(api.renders).mockResolvedValue({ renders: [preview], fullRenderKeys: data.fullRenderKeys });
  useProjectStore.setState({ current: { ...data, renders: [preview] } });
  await act(async () => root.render(<MemoryRouter initialEntries={[`/?resumeSource=${video.id}`]}><SimpleWorkspace /></MemoryRouter>));
  expect(container.querySelector(".notes-mode-head")).not.toBeNull();
  expect(container.querySelector('.timeline-foot [role="progressbar"]')).toBeNull();
  expect(mediaLine()).toBeNull();
  await click(container.querySelector<HTMLButtonElement>(".notes-mode-head button")!);
  expect(container.querySelector(".notes-mode-head")).toBeNull();
  expect(container.querySelector('.timeline-foot [role="progressbar"]')).toBeNull();
  expect(mediaLine()).toBeNull();
});

it("keeps a new video’s preparation visible in Media when a background preview is cancelled", async ({ onTestFinished }) => {
  vi.useFakeTimers();
  onTestFinished(() => { vi.useRealTimers(); });
  const video = data.media.find(m => m.kind === "video")!;
  const preview = { ...data.renders.find(r => r.kind === "full")!, state: "running" as const, progress: 0.35 };
  vi.mocked(api.renders).mockResolvedValue({ renders: [preview], fullRenderKeys: data.fullRenderKeys });
  vi.mocked(api.sourceCaches).mockResolvedValue({ caches: [{ mediaId: video.id, state: "caching", initial: true, progress: 0.71 }] });
  useProjectStore.setState({ current: { ...data, renders: [preview] } });
  await show();
  expect(lineDrawn(mediaLine())).toBe(71);
  expect(mediaButton().title).toBe("Media · Caching 71%");
  vi.spyOn(api, "requestRender").mockResolvedValue({ render: { ...preview, state: "queued", progress: 0 } });
  vi.spyOn(api, "releaseRender").mockResolvedValue();
  await act(async () => useProjectStore.setState({ current: { ...data, renders: [{ ...preview, state: "cancelled" }] } }));
  expect(container.querySelector('.timeline-foot [role="progressbar"]')).toBeNull();
  expect(lineDrawn(mediaLine())).toBe(71);
});

it("warns about pressure above the edit, keeps it visible in Media and clears on recovery", async () => {
  await show();
  const banner = () => document.querySelector(".resource-warning");
  expect(banner()).toBeNull();
  const disk = { level: "critical" as const, freeBytes: 1.5 * 1024 ** 3, criticalBytes: 4 * 1024 ** 3 };
  await act(async () => useProjectStore.setState({ current: { ...data, resources: { disk } } }));
  expect(banner()?.getAttribute("role")).toBe("alert");
  expect(banner()?.textContent).toContain("Low disk space on this computer · 1.50 GB free");
  expect(banner()?.textContent).toContain("Free up at least 2.50 GB on the library drive.");
  expect(mediaButton().title).toBe("Media · Low disk space");
  expect(mediaButton().classList.contains("needs-you")).toBe(true);
  await openMedia();
  expect(document.querySelectorAll(".resource-warning")).toHaveLength(1);
  expect(document.querySelector("dialog .resource-warning")?.textContent).toContain("Waiting jobs resume automatically.");
  await act(async () => useProjectStore.setState({ current: { ...data, resources: { memory: "low" } } }));
  expect(banner()?.getAttribute("role")).toBe("status");
  expect(banner()?.textContent).toContain("Low memory on this computer");
  expect(banner()?.textContent).not.toMatch(/disk|resume/i);
  await act(async () => useProjectStore.setState({ current: data }));
  expect(banner()).toBeNull();
  expect(mediaButton().classList.contains("needs-you")).toBe(false);
});

it("marks Media (and not ⋯) when a file couldn't be read or a transcription stopped, and not otherwise", async () => {
  await show();
  await act(async () => {});
  expect(mediaButton().classList.contains("needs-you")).toBe(false);
  expect(moreButton().querySelector(".needs-you")).toBeNull();
  // A file that couldn't be read is explained only in Media, so the Media icon says so.
  const [broken, silent] = data.media.filter(m => m.kind === "video" || m.kind === "audio");
  data = { ...data, media: data.media.map(m => m.id === broken!.id ? { ...m, status: "failed" as const, error: "moov atom not found" } : m) };
  await act(async () => useProjectStore.setState({ current: data }));
  expect(mediaButton().classList.contains("needs-you")).toBe(true);
  expect(mediaButton().getAttribute("aria-description")).toBe(`Couldn’t read ${broken!.name}`);
  expect(mediaButton().title).toBe(`Media · Couldn’t read ${broken!.name}`);
  expect(moreButton().querySelector(".needs-you")).toBeNull();
  // So is a recording whose transcription stopped before it had a transcript.
  const stopped = { ...data.tasks[0]!, id: "task_transcribe_stopped", kind: "transcribe" as const, agent: "api" as const, state: "failed" as const, interrupted: true,
    error: "Transcription was interrupted.", instruction: `Transcribe ${silent!.name}`, context: { mediaId: silent!.id }, changeIds: [], createdAt: new Date().toISOString() };
  data = { ...data, media: data.media.map(m => m.id === silent!.id ? { ...m, transcriptId: undefined } : m), tasks: [...data.tasks, stopped] };
  await act(async () => useProjectStore.setState({ current: data }));
  expect(mediaButton().getAttribute("aria-description")).toBe("2 files need attention");
  expect(mediaButton().title).toBe("Media · 2 files need attention");
  expect(moreButton().querySelector(".needs-you")).toBeNull();
});

it("marks Media when a file failed to import, until Media's list of imports lets it go", async () => {
  vi.spyOn(api, "importMedia").mockRejectedValue(new Error("Scarlet couldn’t read this file."));
  await show();
  await act(async () => { await enqueueImports(PRJ, ["/Users/me/Movies/drone.mov"]); });
  expect(mediaButton().classList.contains("needs-you")).toBe(true);
  expect(mediaButton().getAttribute("aria-description")).toBe("Some files need attention");
  expect(mediaButton().title).toBe("Media · Some files need attention");
  expect(moreButton().querySelector(".needs-you")).toBeNull();
  // Media lists the file with why it failed. Dismissed there, nothing is marked.
  await openMedia();
  await act(async () => { await vi.dynamicImportSettled(); });
  await vi.waitFor(() => expect(document.querySelector('dialog[open] [aria-label="Dismiss"]')).not.toBeNull());
  expect(document.querySelector("dialog[open]")?.textContent).toContain("Scarlet couldn’t read this file.");
  await click(document.querySelector('dialog[open] [aria-label="Dismiss"]')!);
  expect(mediaButton().classList.contains("needs-you")).toBe(false);
  expect(container.querySelector(".simple-banner")).toBeNull();
});

it("opens the model selector from the header button, keeps it in the window, and keeps the arrow keys in it", async () => {
  const hosts = useHostsStore.getState();
  vi.stubGlobal("innerWidth", 1280);
  vi.stubGlobal("innerHeight", 780);
  try {
    useHostsStore.setState({ hosts: buildDb().hosts, status: "ready" });
    await show();
    const trigger = modelButton();
    expect(trigger.textContent).toBe("");
    expect(trigger.querySelector("img")).toBeNull();
    expect(trigger.querySelector("svg")).not.toBeNull();
    expect(trigger.getAttribute("aria-label")).toContain("Claude · Opus 5.5");
    expect(trigger.title).toContain("Claude · Opus 5.5");
    vi.spyOn(trigger, "getBoundingClientRect").mockReturnValue(new DOMRect(280, 11, 90, 32));
    const selectorSize = (size: number) => function (this: HTMLElement) { return this.getAttribute("aria-label") === "Model selector" ? size : 0; };
    vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockImplementation(selectorSize(352));
    vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockImplementation(selectorSize(250));
    const key = (name: string) => act(async () => { document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key: name, bubbles: true, cancelable: true })); });
    const focused = () => document.activeElement?.getAttribute("aria-label");
    await click(trigger);
    const selector = container.querySelector<HTMLElement>('[role="dialog"][aria-label="Model selector"]')!;
    // Right-aligned to the header button, clamped inside the window and opening below the header.
    expect([selector.style.left, selector.style.top]).toEqual(["18px", "49px"]);
    expect(focused()).toBe("Model selector");
    await key("ArrowDown");
    expect(focused()).toBe("Claude Code · Opus 5.5");
    await key("ArrowDown");
    expect(focused()).toBe("Claude Code · Fable 5.1");
    await key("ArrowUp");
    expect(focused()).toBe("Claude Code · Opus 5.5");
    await key("ArrowUp");
    expect(focused()).toBe("Claude Code · Fable 5.1");
    for (const name of ["Home", "End"]) { await key(name); expect(focused()).toBe("Claude Code · Fable 5.1"); }
    await key("Escape");
    expect(container.querySelector('[role="dialog"][aria-label="Model selector"]')).toBeNull();
    expect(document.activeElement).toBe(trigger);
  } finally {
    await act(async () => { useHostsStore.setState(hosts, true); });
  }
});

it("keeps the header's model button while no model is ready, and marks it only once waiting won't bring one", async () => {
  const hosts = useHostsStore.getState();
  try {
    // The list of hosts hasn't arrived yet. That passes by itself: the button says so and nothing is marked.
    useHostsStore.setState({ hosts: [], status: "loading" });
    await show();
    expect(modelButton().textContent).toBe("Connecting…");
    expect(modelButton().classList.contains("needs-you")).toBe(false);
    expect(modelButton().querySelector(".menu-dot")).toBeNull();
    expect(moreButton().querySelector(".needs-you")).toBeNull();
    // A host that was signed in is offline: no request can run until the editor looks into it.
    await act(async () => useHostsStore.setState({ hosts: buildDb().hosts.map(h => ({ ...h, online: false })), status: "ready" }));
    expect(modelButton().textContent).toBe("Offline");
    expect(modelButton().classList.contains("needs-you")).toBe(true);
    expect(modelButton().querySelector(".menu-dot")?.getAttribute("aria-label")).toBe("No model is ready");
    expect(modelButton().getAttribute("aria-description")).toBe("No model is ready");
    expect(moreButton().querySelector(".needs-you")).toBeNull();
    // The button opens sign-in, which says what is wrong with the host.
    await click(modelButton());
    expect(useUiStore.getState().agentSetupOpen).toBe(true);
    await act(async () => useUiStore.getState().setAgentSetupOpen(false));
    // With no host configured at all, it invites sign-in and carries the same mark.
    await act(async () => useHostsStore.setState({ hosts: [], status: "ready" }));
    expect(modelButton().textContent).toBe("Set up a model");
    expect(modelButton().classList.contains("needs-you")).toBe(true);
    expect(modelButton().querySelector(".menu-dot")?.getAttribute("aria-label")).toBe("No model is ready");
    expect(moreButton().querySelector(".needs-you")).toBeNull();
    // Back online, the dial returns and the mark goes.
    await act(async () => useHostsStore.setState({ hosts: buildDb().hosts }));
    expect(modelButton().textContent).toBe("");
    expect(modelButton().title).toContain("Claude · Opus 5.5");
    expect(modelButton().classList.contains("needs-you")).toBe(false);
    expect(modelButton().querySelector(".menu-dot")).toBeNull();
    expect(moreButton().querySelector(".needs-you")).toBeNull();
  } finally {
    await act(async () => { useHostsStore.setState(hosts, true); useUiStore.getState().setAgentSetupOpen(false); });
  }
});

it("shows cache progress on Media, leaves ⋯ quiet, and offers Pause from More", async () => {
  const [first, ...rest] = data.media.filter(m => m.kind === "video");
  vi.spyOn(api, "sourceCaches").mockResolvedValue({ caches: [
    { mediaId: first!.id, state: "caching", initial: true, progress: 0.3 }, ...rest.map(m => ({ mediaId: m.id, state: "ready" as const })),
  ] });
  const updateProject = vi.fn().mockResolvedValue(undefined);
  useProjectStore.setState({ updateProject });
  await show();
  await act(async () => {});
  // Caching needs nothing from the editor, so nothing gets an amber dot. Media shows a thin progress line and names it on hover.
  expect(mediaButton().classList.contains("needs-you")).toBe(false);
  expect(moreButton().querySelector(".needs-you")).toBeNull();
  expect(moreLine()).toBeNull();
  expect(lineDrawn(mediaLine())).toBe(30);
  expect(mediaLine()!.classList.contains("is-unknown")).toBe(false);
  expect(mediaButton().title).toBe("Media · Caching 30%");
  expect(mediaButton().getAttribute("aria-description")).toBe("Caching 30%");
  await openMenu();
  // The menu's row says what it pauses: the chat's own Pause, on a request's band, is for editing.
  expect(menuItem("Pause")).toBeUndefined();
  await click(menuItem("Pause media processing"));
  expect(updateProject).toHaveBeenCalledWith({ mediaPaused: true }, PRJ);
  expect(container.querySelector('[role="menu"]')).toBeNull();
});

it("says in an empty chat that editing can start while the video caches, and stops once it's cached", async () => {
  const [first, ...rest] = data.media.filter(m => m.kind === "video");
  const caches = vi.spyOn(api, "sourceCaches").mockResolvedValue({ caches: [
    { mediaId: first!.id, state: "caching", progress: 0.3 }, ...rest.map(m => ({ mediaId: m.id, state: "ready" as const })),
  ] });
  data = { ...data, project: { ...data.project, head: null }, timeline: null, tasks: [], changes: [], notes: [] };
  useProjectStore.setState({ current: data });
  await show();
  await act(async () => {});
  const said = () => container.querySelector(".simple-chat .simple-empty")?.textContent;
  expect(said()).toBe("You can start editing while the video caches.");
  // Once every video is cached there is nothing to wait for: the chat stays clear and the message box glows softly
  // to say where to begin (Composer's own tests check the glow).
  caches.mockResolvedValue({ caches: data.media.filter(m => m.kind === "video").map(m => ({ mediaId: m.id, state: "ready" as const })) });
  await act(async () => useProjectStore.setState(s => ({ current: { ...s.current!, sourcePreviewRevisions: { [first!.id]: 1 } } })));
  await act(async () => {});
  expect(said()).toBeUndefined();
  expect(composer.props?.welcome).toBe(true);
});

it("keeps the single project's add button at the right end of the player controls", async () => {
  const desk = { singleProjectMenu: <button className="project-add">+</button>, leavingForLibrary: vi.fn(), reportStatus: vi.fn() };
  await act(async () => root.render(<MemoryRouter><ProjectDeskContext.Provider value={desk}>
    <SimpleWorkspace />
  </ProjectDeskContext.Provider></MemoryRouter>));
  expect(container.querySelector(".simple-header .project-add")).toBeNull();
  expect(container.querySelector(".stage-topbar-end > .project-add:last-child")).toBeTruthy();
});

it("moves the player tools into the project tabs without a duplicate heading above the picture", async () => {
  const playerToolsHost = document.createElement("div");
  const desk = { playerToolsHost, leavingForLibrary: vi.fn(), reportStatus: vi.fn() };
  await act(async () => root.render(<MemoryRouter><ProjectDeskContext.Provider value={desk}>
    <SimpleWorkspace />
  </ProjectDeskContext.Provider></MemoryRouter>));
  expect(container.querySelector(".cut-preview .stage-topbar")).toBeNull();
  expect(playerToolsHost.querySelector(".picture-mark-tools")).toBeTruthy();
  expect(playerToolsHost.querySelector(".version-pill")).toBeTruthy();
  expect(playerToolsHost.querySelector(".project-info-name")).toBeNull();
});

it("offers Versions over the footage as soon as a video has loaded, before any edit", async () => {
  vi.spyOn(api, "branches").mockResolvedValue({ branches: [{ name: "main", head: null, settings: data.project.settings }] });
  const loading = data.media.map(m => m.kind === "video" ? { ...m, status: "ingesting" as const } : m);
  data = { ...data, project: { ...data.project, head: null }, timeline: null, tasks: [], changes: [], notes: [], media: loading };
  useProjectStore.setState({ current: data });
  await show();
  await act(async () => {});
  const pill = () => container.querySelector(".stage-topbar-end .version-pill");
  // Nothing has loaded yet: there's no version to offer.
  expect(pill()).toBeNull();
  // The video loads: that's the project's first version, though nothing has been edited.
  await act(async () => useProjectStore.setState(s => ({ current: { ...s.current!,
    media: s.current!.media.map(m => m.kind === "video" ? { ...m, status: "ready" as const } : m) } })));
  await act(async () => {});
  expect(pill()?.textContent).toContain("Main");
});

it("draws a line at the foot of Media while new videos cache, and shows its status on hover", async () => {
  const [first, ...rest] = data.media.filter(m => m.kind === "video");
  const others = rest.map(m => ({ mediaId: m.id, state: "ready" as const }));
  const caches = vi.spyOn(api, "sourceCaches").mockResolvedValue({ caches: [{ mediaId: first!.id, state: "ready" }, ...others] });
  /** The engine's next answer, read as it is when footage or a cache changes. */
  const cachesBecome = async (cache: Omit<SourceCacheStatus, "mediaId">, change: Partial<typeof data> = {}) => {
    caches.mockResolvedValue({ caches: [{ mediaId: first!.id, ...cache }, ...others] });
    data = { ...data, ...change, sourcePreviewRevisions: { ...data.sourcePreviewRevisions, [first!.id]: (data.sourcePreviewRevisions?.[first!.id] ?? 0) + 1 } };
    await act(async () => useProjectStore.setState({ current: data }));
    await act(async () => {});
  };
  await show();
  await act(async () => {});
  // Every video cached: Media is quiet.
  expect(mediaLine()).toBeNull();
  expect(mediaButton().title).toBe("Media");
  expect(mediaButton().getAttribute("aria-description")).toBeNull();
  // A cache starts and the engine has no figure yet: a short stretch of the line, which slides.
  await cachesBecome({ state: "caching", initial: true });
  expect(mediaLine()!.classList.contains("is-unknown")).toBe(true);
  expect(lineDrawn(mediaLine())).toBe(0);
  expect(mediaButton().title).toBe("Media · Caching");
  await cachesBecome({ state: "caching", initial: true, progress: 0.71 });
  expect(mediaLine()!.classList.contains("is-unknown")).toBe(false);
  expect(lineDrawn(mediaLine())).toBe(71);
  expect(mediaButton().title).toBe("Media · Caching 71%");
  expect(mediaButton().textContent).toBe("Caching71%");
  // A file that needs the editor marks Media, puts the warning first, and keeps the caching line.
  const broken = rest[0] ?? first!;
  await cachesBecome({ state: "caching", initial: true, progress: 0.71 }, { media: data.media.map(m => m.id === broken.id ? { ...m, status: "failed" as const, error: "moov atom not found" } : m) });
  expect(mediaButton().classList.contains("needs-you")).toBe(true);
  expect(mediaLine()).not.toBeNull();
  expect(mediaButton().getAttribute("aria-description")).toBe(`Couldn’t read ${broken.name}. Caching 71%`);
  await cachesBecome({ state: "caching", initial: true, progress: 0.71 }, { media: data.media.map(m => m.id === broken.id ? { ...m, status: "ready" as const, error: undefined } : m) });
  // Paused, nothing is caching: the line is gone, and nothing under the header says so. The menu's Resume row does.
  await cachesBecome({ state: "uncached", queued: true }, { project: { ...data.project, mediaPaused: true } });
  expect(mediaLine()).toBeNull();
  expect(container.querySelector(".simple-banner")).toBeNull();
  // Cached: the line goes.
  await cachesBecome({ state: "caching", initial: true, progress: 0.9 }, { project: { ...data.project, mediaPaused: false } });
  expect(lineDrawn(mediaLine())).toBe(90);
  await cachesBecome({ state: "ready" });
  expect(mediaLine()).toBeNull();
  expect(mediaButton().title).toBe("Media");
});

it("shows Paused on Media and offers Resume from More while media processing is paused", async () => {
  data = { ...data, project: { ...data.project, mediaPaused: true } };
  const [video] = data.media.filter(m => m.kind === "video");
  vi.spyOn(api, "sourceCaches").mockResolvedValue({ caches: [{ mediaId: video!.id, state: "uncached", queued: true }] });
  const updateProject = vi.fn().mockResolvedValue(undefined);
  useProjectStore.setState({ current: data, updateProject });
  await show();
  await act(async () => {});
  // The editor paused it, so nothing under the header says so, and nothing is amber or marked for it.
  expect(container.querySelector(".simple-banner")).toBeNull();
  expect(container.querySelector(".simple-thread")!.textContent).not.toMatch(/paused|Resume/i);
  expect(mediaButton().classList.contains("needs-you")).toBe(false);
  expect(moreButton().querySelector(".needs-you")).toBeNull();
  expect(mediaButton().title).toBe("Media · Paused");
  expect(mediaButton().getAttribute("aria-description")).toBe("Media processing is paused");
  await openMenu();
  expect(menuItem("Resume")).toBeUndefined();
  await click(menuItem("Resume media processing"));
  expect(updateProject).toHaveBeenCalledExactlyOnceWith({ mediaPaused: false }, PRJ);
});

it("marks Export ready inside ⋯, with no amber dot, once the video has edits and nothing waits, until this version is exported", async () => {
  appliedEdits();
  // Nothing of Scarlet's runs or waits its turn, and no pass or question waits on the editor.
  const settled = data.tasks.filter(t => t.state === "done" || t.state === "failed" || t.state === "cancelled");
  data = { ...data, tasks: settled };
  useProjectStore.setState({ current: data });
  const file = { name: "Interview.mp4", format: "mp4" as const, video: { kind: "full" as const, quality: "delivery" as const } };
  const context = fullRenderContext(data.project);
  const exports = (job: ReturnType<typeof useExports.getState>["jobs"][string]) => act(async () => useExports.setState({ jobs: { [PRJ]: job } }));
  await show();
  await act(async () => {});
  const exportState = async () => {
    await openMenu();
    const row = menuRow("Export");
    const state = [row.classList.contains("ready"), row.getAttribute("aria-description"), row.querySelector(".menu-dot")?.getAttribute("aria-label") ?? null] as const;
    await openMenu();
    return state;
  };
  const need = waitingCount;
  expect(need()).toBe("1 needs you");
  expect(await exportState()).toEqual([false, null, null]);
  // Kept, nothing waits: Export is ready inside ⋯, with no dot on ⋯ or Export.
  await openWaiting();
  await act(async () => {});
  expect(openTitle()).toBe("wrap");
  await press("k");
  expect(need()).toBeNull();
  expect(moreButton().querySelector(".needs-you")).toBeNull();
  expect(await exportState()).toEqual([true, "Not exported since your last edit", null]);
  // While it exports, and once this version is exported, Export says so and is no longer marked unexported.
  await exports({ file, context, version: data.project.head!, phase: "rendering", progress: 0.42, cancel: () => {} });
  expect(await exportState()).toEqual([false, "Exporting 42%", null]);
  await exports({ file, context, version: data.project.head!, phase: "choosing", progress: 0, cancel: () => {} });
  expect((await exportState())[0]).toBe(false);
  await exports({ phase: "done", path: "/Users/me/Movies/Interview.mp4", context });
  expect(await exportState()).toEqual([false, "Exported · Interview.mp4", null]);
  // Captions saved since leave the video exported; captions alone don't make it so.
  await exports({ phase: "done", path: "/Users/me/Movies/Interview.srt", context, sidecar: "captions", video: { path: "/Users/me/Movies/Interview.mp4", context } });
  expect(await exportState()).toEqual([false, "Exported · Interview.mp4", null]);
  await exports({ phase: "done", path: "/Users/me/Movies/Interview.srt", context, sidecar: "captions" });
  expect(await exportState()).toEqual([true, "Not exported since your last edit", null]);
  // A file exported from an earlier version of the video isn't this one's.
  await exports({ phase: "done", path: "/Users/me/Movies/Interview.mp4", context: "an earlier video" });
  expect(await exportState()).toEqual([true, "Not exported since your last edit", null]);
  // One that stopped marks both ⋯ and Export, amber, not ready.
  await exports({ phase: "failed", error: "Disk full", file, context });
  expect(moreButton().querySelector(".needs-you")).not.toBeNull();
  expect(await exportState()).toEqual([false, "The export didn’t finish", "The export didn’t finish"]);
  await exports(undefined);
  expect((await exportState())[0]).toBe(true);
  // While Scarlet works on a request the video is still changing: Export is quiet again.
  const asked = settled.find(t => t.kind !== "transcribe")!;
  await act(async () => useProjectStore.setState({ current: { ...data, tasks: [...settled, { ...asked, id: "tsk_busy", state: "running" }] } }));
  expect(await exportState()).toEqual([false, null, null]);
});

it("says how an export is going on ⋯ and its Export row, and marks them for one that stopped until Export has shown why", async () => {
  const file = { name: "Interview.mp4", format: "mp4" as const, video: { kind: "full" as const, quality: "delivery" as const } };
  const context = fullRenderContext(data.project);
  const running: ExportJob = { file, context, version: data.project.head!, phase: "rendering", progress: 0.42, cancel: () => {} };
  const exports = (job: ReturnType<typeof useExports.getState>["jobs"][string]) => act(async () => useExports.setState({ jobs: { [PRJ]: job } }));
  await show();
  await openMenu();
  const rowSays = () => [menuRow("Export").getAttribute("aria-description"), menuRow("Export").querySelector(".menu-dot")?.getAttribute("aria-label") ?? null];
  expect(menuRow("Export").textContent).toBe("Export");
  expect(rowSays()).toEqual([null, null]);
  // A percent while its count moves, and the word alone while it waits to start or finishes: no figure that sits still.
  await exports(running);
  expect(rowSays()).toEqual(["Exporting 42%", null]);
  expect(mediaButton().textContent).toBe("Exporting42%");
  expect(menuRow("Export").querySelector(".menu-value")?.textContent).toBe("Exporting 42%");
  expect(moreButton().getAttribute("aria-description")).toBe("Exporting 42%");
  await exports({ ...running, waiting: true, progress: 0 });
  expect(rowSays()).toEqual(["Exporting", null]);
  await exports({ ...running, progress: 0.97 });
  expect(rowSays()).toEqual(["Exporting", null]);
  await exports({ ...running, phase: "saving", progress: 1 });
  expect(rowSays()).toEqual(["Exporting", null]);
  // An export under way needs nothing from the editor, so nothing gets an amber dot.
  expect(moreButton().querySelector(".needs-you")).toBeNull();
  await click(menuRow("Export"));
  const saving = container.querySelector("dialog[open]")!;
  expect(saving.textContent).toContain("Saving file…");
  expect(buttonIn(saving, "Cancel export")).toBeUndefined();
  await click(buttonIn(saving, "Continue editing")!);
  expect(container.querySelector("dialog[open]")).toBeNull();
  // Done: Export row says so with the file's name on hover, for as long as the video is the one that was exported.
  await exports({ phase: "done", path: "/Users/me/Movies/Interview.mp4", context });
  expect(moreButton().querySelector(".needs-you")).toBeNull();
  await openMenu();
  expect([...rowSays(), menuRow("Export").title, menuRow("Export").querySelector(".menu-value")?.textContent])
    .toEqual(["Exported · Interview.mp4", null, "Exported · Interview.mp4", "Exported"]);
  await exports({ phase: "done", path: "/Users/me/Movies/Interview.mp4", context: "an earlier video" });
  expect(rowSays()).toEqual([null, null]);
  // One that stopped marks both ⋯ and the Export row, with no count.
  await exports({ phase: "failed", error: "Disk full", file, context });
  expect(rowSays()).toEqual(["The export didn’t finish", "The export didn’t finish"]);
  expect(moreButton().querySelector(".needs-you")).not.toBeNull();
  expect(moreButton().getAttribute("aria-description")).toBe("The export didn’t finish");
  // Opening Export says why and offers Retry. With that in front of the editor the mark goes.
  await click(menuRow("Export"));
  const sheet = document.querySelector("dialog[open]")!;
  expect(sheet.textContent).toContain("Disk full");
  expect(buttonIn(sheet, "Retry")).toBeDefined();
  expect(moreButton().querySelector(".needs-you")).toBeNull();
  await click(buttonIn(sheet, "Cancel")!);
  await openMenu();
  expect(rowSays()).toEqual([null, null]);
});

it("continues editing during an export and reopens the original range, quality and resolution from the menu", async () => {
  const choose = vi.spyOn(desktop, "chooseVideoExport").mockResolvedValue({ ticket: 9, path: "/chosen/cut.mp4" });
  vi.spyOn(desktop, "keepVideoExport").mockResolvedValue();
  vi.spyOn(desktop, "discardVideoExport").mockResolvedValue();
  const release = vi.spyOn(api, "releaseRender").mockResolvedValue();
  const request = vi.spyOn(api, "requestRender").mockImplementation(async (_id, body) => ({ render: {
    ...data.renders[0]!, id: "custom-export", kind: body.kind!, version: body.version!, quality: body.quality,
    range: body.range!, exportOptions: body.exportOptions, state: "running", progress: 0.42,
  } }));
  await show();
  const sheet = () => container.querySelector<HTMLDialogElement>("dialog[open]")!;
  const field = (id: string) => sheet().querySelector<HTMLButtonElement>(id)!;
  await openExport();
  await click(buttonIn(sheet(), "Custom")!);
  expect(field("#export-captions")).toBeNull();
  await pickQuality("Compressed");
  await selectOption(field("#export-resolution"), / × 480$/);
  const resolution = field("#export-resolution").textContent!;
  const end = sheet().querySelector<HTMLInputElement>("#export-end")!.value;
  await click(buttonIn(sheet(), "Export")!);
  expect(request).toHaveBeenCalledWith(PRJ, expect.objectContaining({ kind: "export", quality: "preview",
    exportOptions: { height: 480 }, range: { start: 0, end: timelineDuration(data.timeline!) } }));
  await click(buttonIn(sheet(), "Continue editing")!);
  expect(sheet()).toBeNull();
  expect(release).not.toHaveBeenCalled();

  await openMedia();
  await act(async () => { await vi.dynamicImportSettled(); });
  expect(sheet().querySelector("#media-file-types")).not.toBeNull();
  await click(sheet().querySelector('button[aria-label="Close"]')!);
  const edited = buildDb().timelines.ver_4!;
  const settings = { ...data.project.settings, width: 1080, height: 1920, fps: 24 };
  await act(async () => useProjectStore.setState({ current: { ...data, project: { ...data.project, head: edited.version, settings }, timeline: edited } }));
  await openExport();
  expect(sheet().textContent).toContain("Exporting an earlier version · 42%");
  expect(sheet().querySelector<HTMLProgressElement>("progress")?.position).toBe(0.42);
  const meta = sheet().querySelector(".export-progress-meta")!.textContent!;
  expect(meta).toContain(resolution);
  expect(meta).toContain(`${data.project.settings.fps} fps`);
  expect(meta).toContain("Compressed");
  expect(meta).toContain(end);
  expect(sheet().querySelector('[role="alert"]')?.textContent ?? "").toBe("");
  expect(choose).toHaveBeenCalledTimes(1);
  // One export was asked for. The player may ask for its own playback render meanwhile, when the test runs slowly.
  const exportRequests = request.mock.calls.filter(([, body]) => !!body.export);
  expect(exportRequests).toHaveLength(1);
  await click(buttonIn(sheet(), "Cancel export")!);
  expect(sheet().querySelector("progress")).toBeNull();
  expect(pickedQuality()).toBe("Compressed");
  expect(sheet().querySelector('#export-range button[aria-pressed="true"]')!.textContent).toBe("Custom");
  expect(sheet().querySelector<HTMLInputElement>("#export-end")!.value).toBe(end);
  expect(release).toHaveBeenCalledWith("custom-export", exportRequests[0]![1].owner);
  expect(moreLine()).toBeNull();
});

it("exports at Original quality as a software encode, and reopens on it", async () => {
  vi.spyOn(desktop, "chooseVideoExport").mockResolvedValue({ ticket: 9, path: "/chosen/cut.mp4" });
  vi.spyOn(desktop, "keepVideoExport").mockResolvedValue();
  vi.spyOn(desktop, "discardVideoExport").mockResolvedValue();
  vi.spyOn(api, "releaseRender").mockResolvedValue();
  const request = vi.spyOn(api, "requestRender").mockImplementation(async (_id, body) => ({ render: {
    ...data.renders[0]!, id: "best-export", kind: body.kind!, version: body.version!, quality: body.quality,
    range: body.range ?? null, exportOptions: body.exportOptions, state: "running", progress: 0.1,
  } }));
  await show();
  const sheet = () => container.querySelector<HTMLDialogElement>("dialog[open]")!;
  await openExport();
  // High is the default, and each level says what it trades.
  expect(pickedQuality()).toBe("High");
  expect(sheet().textContent).toContain("Looks the same as the original, in a smaller file.");
  await pickQuality("Original quality");
  expect(sheet().textContent).toContain("Matches the original footage, for re-editing or grading. About the size of the original.");
  await click(buttonIn(sheet(), "Export")!);
  expect(request).toHaveBeenCalledWith(PRJ, expect.objectContaining({ kind: "export", quality: "delivery",
    exportOptions: { bestQuality: true } }));
  await click(buttonIn(sheet(), "Continue editing")!);
  await openExport();
  expect(sheet().querySelector(".export-progress-meta")!.textContent).toContain("Original quality");
});

it("opens Export on the quality the editor last picked", async () => {
  await show();
  const sheet = () => container.querySelector<HTMLDialogElement>("dialog[open]")!;
  await openExport();
  expect(pickedQuality()).toBe("High");
  await pickQuality("Original quality");
  await click(sheet().querySelector('button[aria-label="Close"]')!);
  expect(sheet()).toBeNull();
  await openExport();
  expect(pickedQuality()).toBe("Original quality");
  await pickQuality("Compressed");
  await click(sheet().querySelector('button[aria-label="Close"]')!);
  await openExport();
  expect(pickedQuality()).toBe("Compressed");
  // Going back to the default leaves nothing behind.
  await pickQuality("High");
  expect(localStorage.getItem("scarlet.exportQuality")).toBeNull();
});

it("updates ⋯ as an export job advances without drawing the player or chat again", async () => {
  const file = { name: "Interview.mp4", format: "mp4" as const, video: { kind: "full" as const, quality: "delivery" as const } };
  const context = fullRenderContext(data.project);
  const running: ExportJob = { file, context, version: data.project.head!, phase: "rendering", progress: 0.42, cancel: () => {} };
  const exports = (job: ReturnType<typeof useExports.getState>["jobs"][string]) => act(async () => useExports.setState({ jobs: { [PRJ]: job } }));
  const preview = vi.spyOn(watch, "CutPreview");
  await show();
  expect(preview).toHaveBeenCalled();
  preview.mockClear();
  const chat = composer.props;
  expect(chat).toBeDefined();
  const status = () => [moreTitle(), moreButton().getAttribute("aria-description")];
  expect(moreLine()).toBeNull();
  await exports({ ...running, phase: "choosing" });
  expect(moreLine()).toBeNull();
  await exports(running);
  expect(moreLine()?.getAttribute("aria-hidden")).toBe("true");
  expect(lineDrawn()).toBe(42);
  expect(status()).toEqual(["Exporting 42%", "Exporting 42%"]);
  await exports({ ...running, progress: 0.5 });
  expect(lineDrawn()).toBe(50);
  for (const job of [{ ...running, progress: 0 }, { ...running, progress: 0, waiting: true },
    { ...running, progress: 0.97 }, { ...running, phase: "saving" as const, progress: 1 }]) {
    await exports(job);
    expect(moreLine()?.classList.contains("is-unknown")).toBe(true);
    expect(status()).toEqual(["Exporting", "Exporting"]);
  }
  await exports({ phase: "done", path: file.name, context });
  expect(moreLine()).toBeNull();
  expect(preview).not.toHaveBeenCalled();
  expect(composer.props).toBe(chat);
  await exports({ phase: "failed", error: "Disk full", file, context });
  expect(moreLine()).toBeNull();
  expect(moreButton().querySelector(".needs-you")).not.toBeNull();
  expect(moreButton().getAttribute("aria-description")).toBe("The export didn’t finish");
  expect(preview).not.toHaveBeenCalled();
  expect(composer.props).toBe(chat);
});

const learning = (id: string, extra: Partial<Learning> = {}): Learning => ({
  id, projectId: PRJ, rule: "Leave the breath before a punchline.", said: "Keep the breath before the punchline.", taskId: data.tasks[0]!.id,
  skillId: "skl_dialogue", state: "suggested", ...extra,
});
const skillNamed = (id: string, name: string): Skill => ({ ...buildDb().skills[0]!, id, name, enabled: true });

it("marks the menu while a rule waits in Learnings, and lists each with its skill, Approve and a × that declines", async () => {
  useSkillsStore.setState({ skills: [skillNamed("skl_dialogue", "dialogue-pass"), skillNamed("skl_frame", "frame-screen")], status: "ready", error: null });
  const approveLearning = vi.fn().mockResolvedValue(undefined);
  const declineLearning = vi.fn().mockResolvedValue(undefined);
  data = { ...data, learnings: [learning("lrn_a", { replaces: ["Cut a breath to its first beat.", "Keep every pause short."] }),
    learning("lrn_b", { rule: "Keep a laugh in.", said: "Don’t cut the laugh.", skillId: "skl_frame" }),
    // One the editor has settled isn't listed and marks nothing.
    learning("lrn_c", { state: "declined" }), learning("lrn_d", { state: "saved" })] };
  useProjectStore.setState({ current: data, approveLearning, declineLearning });
  await show();
  expect(moreButton().querySelector(".needs-you")).not.toBeNull();
  expect(moreButton().getAttribute("aria-description")).toBe("2 rules to review in Learnings");
  // Each is said once in the chat, under the request it came from.
  const from = container.querySelector<HTMLElement>(`.unit[data-run="${data.tasks[0]!.id}"]`)!;
  expect([...from.querySelectorAll(".simple-learned")].map(l => l.textContent))
    .toEqual(["Learned for dialogue-pass “Leave the breath before a punchline.” Review Decline", "Learned for frame-screen “Keep a laugh in.” Review Decline"]);
  expect(container.querySelectorAll(".simple-learned")).toHaveLength(2);
  await openMenu();
  expect(menuRow("Learnings").querySelector(".menu-dot")?.getAttribute("aria-label")).toBe("2 rules to review");
  await click(menuRow("Learnings"));
  const panel = container.querySelector<HTMLElement>('[role="dialog"][aria-label="Learnings"]')!;
  const rows = [...panel.querySelectorAll<HTMLElement>(".learn-item")];
  expect(rows.map(r => [r.querySelector(".learn-rule")!.textContent, r.querySelector('[role="combobox"]')!.textContent, r.querySelector("button.learn-from")!.textContent]))
    .toEqual([["Leave the breath before a punchline.", "dialogue-pass", "Replaces 2 lines"],
      ["Keep a laugh in.", "frame-screen", "Details"]]);
  // Source words and replaced passages stay folded behind the quiet details toggle until opened.
  expect(rows[0]!.querySelector(".learn-details")).toBeNull();
  expect(rows[1]!.querySelector(".learn-details")).toBeNull();
  await click(rows[0]!.querySelector<HTMLButtonElement>("button.learn-from")!);
  expect(rows[0]!.querySelector(".learn-said")?.textContent).toBe("You said: “Keep the breath before the punchline.”");
  const replaces = rows[0]!.querySelector<HTMLElement>(".learn-said + .learn-replaces")!;
  expect(replaces.textContent).toBe("Replaces: “Cut a breath to its first beat.” and “Keep every pause short.”");
  expect(replaces.querySelector(".learn-replaces-label")?.textContent).toBe("Replaces:");
  expect(replaces.title).toBe("Replaces “Cut a breath to its first beat.” and “Keep every pause short.”");
  await click(rows[1]!.querySelector<HTMLButtonElement>("button.learn-from")!);
  expect(rows[1]!.querySelector(".learn-said")?.textContent).toBe("You said: “Don’t cut the laugh.”");
  expect(rows[1]!.querySelector(".learn-replaces")).toBeNull();
  // The rule itself is clicked directly to reword; the row's only decision buttons are Approve and the small × that declines.
  expect([...rows[0]!.querySelectorAll(".learn-decide button")].map(b => [b.textContent || b.getAttribute("aria-label"), b.className]))
    .toEqual([["Approve", "btn-primary"], ["Decline", "edit-card-icon"]]);
  await click(buttonIn(rows[0]!, "Approve")!);
  // It is saved by the model chosen now, whichever one the request ran on.
  expect(approveLearning).toHaveBeenCalledWith("lrn_a", "skl_dialogue", { agent: "claude", model: "opus" });
  await click(rows[1]!.querySelector('[aria-label="Decline"]')!);
  expect(declineLearning).toHaveBeenCalledWith("lrn_b");
  // The editor can send a rule to another skill.
  await click(rows[1]!.querySelector('[role="combobox"]')!);
  await click([...document.querySelectorAll<HTMLElement>('[role="option"]')].find(o => o.textContent === "dialogue-pass")!);
  await click(buttonIn(rows[1]!, "Approve")!);
  expect(approveLearning).toHaveBeenLastCalledWith("lrn_b", "skl_dialogue", { agent: "claude", model: "opus" });
  // Those passages are in the skill the rule was offered for. Sent to another, it replaces none of them.
  await click(rows[0]!.querySelector('[role="combobox"]')!);
  await click([...document.querySelectorAll<HTMLElement>('[role="option"]')].find(o => o.textContent === "frame-screen")!);
  expect(rows[0]!.querySelector(".learn-replaces")).toBeNull();
  expect(rows[0]!.querySelector("button.learn-from")!.textContent).toBe("Details");
  await click(rows[0]!.querySelector('[role="combobox"]')!);
  await click([...document.querySelectorAll<HTMLElement>('[role="option"]')].find(o => o.textContent === "dialogue-pass")!);
  expect(rows[0]!.querySelector(".learn-replaces")).not.toBeNull();
  expect(rows[0]!.querySelector("button.learn-from")!.textContent).toBe("Replaces 2 lines");
  // Esc closes the list and leaves the rest as it was.
  await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
  expect(container.querySelector('[role="dialog"][aria-label="Learnings"]')).toBeNull();
});

it("shows a rule learned from the editor's decisions as one line that unfolds into them, each time opening its edit", async () => {
  useSkillsStore.setState({ skills: [skillNamed("skl_dialogue", "dialogue-pass")], status: "ready", error: null });
  appliedEdits();
  const thread = threadWith("chg_approved_2").id;
  const decided = (spot: number, label: string, time: number, decision: "kept" | "rejected" = "rejected") =>
    ({ id: `${decision}:chg_approved_2:${spot}`, decision, label, projectId: PRJ, threadId: thread, ref: { changeId: "chg_approved_2", spot }, time });
  data = { ...data, learnings: [
    learning("lrn_from", { rule: "Leave a pause between sentences under about a second.", replaces: ["Bring every pause down to a quarter second."],
      learnedFrom: { what: "cuts you rejected", decisions: [decided(1, "captions", 72), decided(2, "wrap", 220),
        // One from another video says its time, but there's nothing here to open.
        { id: "rejected:chg_elsewhere:0", decision: "rejected", label: "Pause cut to 0.2 s", projectId: "prj_other", time: 302 }] } }),
    learning("lrn_said", { rule: "Keep a laugh in.", said: "Don’t cut the laugh." }),
  ] };
  useProjectStore.setState({ current: data });
  await show();
  // The chat's line is one line: the skill and the rule, whole on hover. What it was learned from is said in Learnings.
  const lines = [...container.querySelectorAll<HTMLElement>(".simple-learned")].map(l => l.textContent);
  expect(container.querySelector(".simple-learned .simple-learned-rule")?.getAttribute("title")).toBe("Leave a pause between sentences under about a second.");
  // The skill and the rule are each a line's own part (the stylesheet puts the rule on the second line, under the
  // skill with Review and Decline at its right), so a long rule is cut short there and never pushes the links away.
  expect([...container.querySelector(".simple-learned")!.children].map(part => part.getAttribute("class") ?? part.tagName))
    .toEqual(["svg", "simple-learned-lead", "simple-learned-rule", "simple-learned-review", "simple-learned-decline"]);
  expect(lines).toEqual(["Learned for dialogue-pass “Leave a pause between sentences under about a second.” Review Decline",
    "Learned for dialogue-pass “Keep a laugh in.” Review Decline"]);
  await openMenu();
  await click(menuRow("Learnings"));
  const panel = container.querySelector<HTMLElement>('[role="dialog"][aria-label="Learnings"]')!;
  const [fromDecisions, fromWords] = [...panel.querySelectorAll<HTMLElement>(".learn-item")];
  // Both decision-learned and message-learned rules fold their details behind one quiet footer toggle.
  expect(fromDecisions!.querySelector(".learn-details")).toBeNull();
  const toggle = fromDecisions!.querySelector<HTMLButtonElement>("button.learn-from")!;
  expect([toggle.textContent, toggle.getAttribute("aria-expanded"), !!toggle.querySelector("svg")]).toEqual(["From 3 cuts you rejected", "false", true]);
  expect(fromWords!.querySelector(".learn-details")).toBeNull();
  const wordsToggle = fromWords!.querySelector<HTMLButtonElement>("button.learn-from")!;
  expect([wordsToggle.textContent, wordsToggle.getAttribute("aria-expanded")]).toEqual(["Details", "false"]);
  expect([...fromDecisions!.querySelectorAll(".learn-decide button")].map(b => b.textContent || b.getAttribute("aria-label")))
    .toEqual(["Approve", "Decline"]);
  // Pressed, it unfolds one row per decision: its time, its summary and what the editor did, plus Replaces below it.
  await click(toggle);
  expect(toggle.getAttribute("aria-expanded")).toBe("true");
  const rows = () => [...fromDecisions!.querySelectorAll<HTMLElement>(".learn-decisions > .learn-decision")];
  expect(rows().map(r => [r.querySelector(".learn-decision-time")?.textContent, r.querySelector(".learn-decision-what")?.textContent]))
    .toEqual([["1:12", "captions · Rejected"], ["3:40", "wrap · Rejected"], ["5:02", "Pause cut to 0.2 s · Rejected"]]);
  expect(fromDecisions!.querySelector(".learn-decisions + .learn-replaces")?.textContent).toBe("Replaces: “Bring every pause down to a quarter second.”");
  // A time in this video is a link; one in another video is plain, and says where it is on hover.
  expect(rows().map(r => r.querySelector(".learn-decision-time")!.tagName)).toEqual(["BUTTON", "BUTTON", "SPAN"]);
  expect(rows()[2]!.querySelector(".learn-decision-time")!.getAttribute("title")).toBe("In another video");
  // A time pressed opens that edit on the timeline, its card on top of it, and the list stays open.
  await click(rows()[1]!.querySelector("button.learn-decision-time")!);
  await act(async () => {});
  expect(editPanel()).not.toBeNull();
  expect(openTitle()).toBe("wrap");
  expect(container.querySelector('[role="dialog"][aria-label="Learnings"]')).not.toBeNull();
  // Pressed again, the details fold.
  await click(toggle);
  expect([toggle.getAttribute("aria-expanded"), fromDecisions!.querySelector(".learn-details")]).toEqual(["false", null]);
  await click(wordsToggle);
  expect(fromWords!.querySelector(".learn-said")?.textContent).toBe("You said: “Don’t cut the laugh.”");
});

it("opens Learnings at a rule from Review on its line in the chat, and takes the line away once the rule is decided", async () => {
  useSkillsStore.setState({ skills: [skillNamed("skl_dialogue", "dialogue-pass")], status: "ready", error: null });
  data = { ...data, learnings: [learning("lrn_a"), learning("lrn_b", { rule: "Keep a laugh in.", said: "Don’t cut the laugh." })] };
  useProjectStore.setState({ current: data });
  await show();
  const line = () => [...container.querySelectorAll<HTMLElement>(".simple-learned")].find(l => l.textContent?.includes("laugh"));
  await click(buttonIn(line()!, "Review")!);
  const panel = container.querySelector<HTMLElement>('[role="dialog"][aria-label="Learnings"]')!;
  // The rule it came from is the one marked in the list.
  expect([...panel.querySelectorAll(".learn-item[aria-current=true] .learn-rule")].map(r => r.textContent)).toEqual(["Keep a laugh in."]);
  await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
  // Opened from the menu, no rule is singled out.
  await openMenu();
  await click(menuRow("Learnings"));
  expect(container.querySelector(".learn-item[aria-current=true]")).toBeNull();
  await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
  // Approved (saving) or declined, it has left the chat.
  await act(async () => {
    data = { ...data, learnings: [learning("lrn_a", { state: "saving" }), learning("lrn_b", { rule: "Keep a laugh in.", state: "declined" })] };
    useProjectStore.setState({ current: data });
  });
  expect(container.querySelector(".simple-learned")).toBeNull();
});

it("declines a rule from Decline on its line in the chat, and says why when that fails", async () => {
  useSkillsStore.setState({ skills: [skillNamed("skl_dialogue", "dialogue-pass")], status: "ready", error: null });
  const declineLearning = vi.fn().mockRejectedValueOnce(new Error("Scarlet is offline.")).mockResolvedValue(undefined);
  data = { ...data, learnings: [learning("lrn_a")] };
  useProjectStore.setState({ current: data, declineLearning });
  await show();
  const line = () => container.querySelector<HTMLElement>(".simple-learned");
  // Decline rests muted after Review, as the chat's other links do.
  expect([...line()!.querySelectorAll("button")].map(b => [b.textContent, b.className]))
    .toEqual([["Review", "simple-learned-review"], ["Decline", "simple-learned-decline"]]);
  await click(buttonIn(line()!, "Decline")!);
  expect(declineLearning).toHaveBeenCalledWith("lrn_a");
  expect(line()!.querySelector('[role="alert"]')?.textContent).toBe("Couldn’t decline. Scarlet is offline.");
  await click(buttonIn(line()!, "Decline")!);
  expect(line()!.querySelector('[role="alert"]')).toBeNull();
  // Declined, the line leaves the chat.
  await act(async () => {
    data = { ...data, learnings: [learning("lrn_a", { state: "declined" })] };
    useProjectStore.setState({ current: data });
  });
  expect(line()).toBeNull();
});

it("opens Learnings wider than the chat column, with a borderless skill picker and single-row footer", async () => {
  useSkillsStore.setState({ skills: [skillNamed("skl_dialogue", "dialogue-pass")], status: "ready", error: null });
  data = { ...data, learnings: [learning("lrn_a")] };
  useProjectStore.setState({ current: data });
  await withSimpleSheet(async () => {
    await show();
    await openMenu();
    await click(menuRow("Learnings"));
    const panel = container.querySelector<HTMLElement>('[role="dialog"][aria-label="Learnings"]')!;
    const actions = panel.querySelector<HTMLElement>(".learn-actions")!;
    const picker = actions.querySelector<HTMLElement>('[role="combobox"]')!;
    // The full skill name stays available on hover.
    expect([picker.textContent, picker.title]).toEqual(["dialogue-pass", "dialogue-pass"]);
    // One quiet footer: skill picker and folded details on the left, Approve and × together on the right.
    expect([...actions.children].map(part => part.className)).toEqual(["learn-meta", "learn-decide"]);
    expect([...actions.querySelector(".learn-decide")!.children].map(button => button.textContent || button.getAttribute("aria-label"))).toEqual(["Approve", "Decline"]);
    expect([...styled(panel, "width"), ...styled(actions, "flex-wrap"), ...styled(actions.querySelector(".learn-decide")!, "margin-left")])
      .toEqual(["580px", "wrap", "auto"]);
  });
});

it("lets the editor reword a rule in place by clicking it: Esc puts it back, Enter keeps it, and Approve saves the wording they wrote", async () => {
  useSkillsStore.setState({ skills: [skillNamed("skl_dialogue", "dialogue-pass")], status: "ready", error: null });
  const order: string[] = [];
  const saves: Array<() => Promise<void>> = [];
  const reviseLearning = vi.fn((id: string, rule: string) => new Promise<void>(resolve => saves.push(async () => {
    order.push(`revised: ${rule}`);
    data = { ...data, learnings: data.learnings!.map(l => l.id === id ? { ...l, rule, error: undefined } : l) };
    useProjectStore.setState({ current: data });
    resolve();
  })));
  const approveLearning = vi.fn(async (id: string) => { order.push(`approved ${id}`); });
  data = { ...data, learnings: [learning("lrn_a", { error: "It already says that." })] };
  useProjectStore.setState({ current: data, reviseLearning, approveLearning });
  await show();
  await openMenu();
  await click(menuRow("Learnings"));
  const panel = () => container.querySelector<HTMLElement>('[role="dialog"][aria-label="Learnings"]');
  const row = () => panel()!.querySelector<HTMLElement>(".learn-item")!;
  const field = () => row().querySelector<HTMLTextAreaElement>("textarea.learn-rule-edit");
  const ruleEl = () => row().querySelector<HTMLElement>("p.learn-rule");
  const rule = () => ruleEl()?.textContent;
  const write = (text: string) => act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(field()!, text);
    field()!.dispatchEvent(new Event("input", { bubbles: true }));
  });

  // Clicking the rule itself turns it into a line with the keyboard in it.
  expect([ruleEl()!.getAttribute("role"), ruleEl()!.title]).toEqual(["button", "Click to edit"]);
  await click(ruleEl()!);
  expect([field()?.value, document.activeElement === field()])
    .toEqual(["Leave the breath before a punchline.", true]);
  // Esc puts it back as it was, and the list stays open.
  await write("Keep every breath.");
  // While an input method composes, Esc puts its candidates away and Enter commits its words: the rewording goes on.
  await act(async () => { field()!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", isComposing: true, bubbles: true, cancelable: true })); });
  await act(async () => { field()!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", keyCode: 229, bubbles: true, cancelable: true })); });
  expect([field()?.value, document.activeElement === field(), panel() !== null]).toEqual(["Keep every breath.", true, true]);
  await press("Escape");
  expect([field(), rule(), panel() !== null, document.activeElement === ruleEl()]).toEqual([null, "Leave the breath before a punchline.", true, true]);
  expect(reviseLearning).not.toHaveBeenCalled();

  // Enter keeps the new wording, on one line however it was pasted, and it shows at once.
  await click(ruleEl()!);
  await write("Keep the breath\nbefore every punchline.");
  await act(async () => { field()!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); });
  expect([field(), rule()]).toEqual([null, "Keep the breath before every punchline."]);
  expect(reviseLearning).toHaveBeenLastCalledWith("lrn_a", "Keep the breath before every punchline.");
  await act(async () => saves.shift()!());
  // The reason it wasn't saved was about the old wording.
  expect(row().querySelector(".learn-problem")).toBeNull();

  // Approve pressed straight from the line keeps what was written and waits for it to be saved.
  await click(ruleEl()!);
  await write("Never cut the breath before a punchline.");
  const approve = buttonIn(row(), "Approve")!;
  await act(async () => approve.focus());
  await click(approve);
  expect(approveLearning).not.toHaveBeenCalled();
  await act(async () => saves.shift()!());
  expect(order).toEqual(["revised: Keep the breath before every punchline.", "revised: Never cut the breath before a punchline.", "approved lrn_a"]);
  expect(reviseLearning).toHaveBeenCalledTimes(2);
  // With no rule being reworded any more, Esc is the list's again and closes it. The row gave it back each time: one
  // that kept it would take every later Esc and leave the list open.
  await press("Escape");
  expect(panel()).toBeNull();
});

it("waits for Learnings and offers Retry before showing an empty list", async () => {
  useSkillsStore.setState({ skills: [], status: "ready", error: null });
  const loadLearnings = vi.fn(async () => {});
  useProjectStore.setState({ current: { ...data, learnings: undefined, learningsStatus: "loading" }, loadLearnings });
  await show();
  await openMenu();
  await click(menuRow("Learnings"));
  const panel = container.querySelector<HTMLElement>(".learn-panel")!;
  expect(panel.querySelector('[role="status"]')?.textContent).toContain("Loading");
  expect(panel.textContent).not.toContain("Nothing to learn yet.");
  await act(async () => useProjectStore.setState({ current: { ...data, learnings: undefined, learningsStatus: "error" } }));
  await click(buttonIn(panel, "Retry")!);
  expect(loadLearnings).toHaveBeenCalledOnce();
  await act(async () => useProjectStore.setState({ current: { ...data, learnings: [] } }));
  expect(panel.textContent).toContain("Nothing to learn yet.");
});

it("says Saving while Scarlet works an approved rule into its skill, why one wasn't saved, and when nothing waits", async () => {
  useSkillsStore.setState({ skills: [skillNamed("skl_dialogue", "dialogue-pass")], status: "ready", error: null });
  data = { ...data, learnings: [learning("lrn_a", { state: "saving" }), learning("lrn_b", { rule: "Keep a laugh in.", error: "It already says that." })] };
  useProjectStore.setState({ current: data });
  await show();
  // One being saved needs nothing more from the editor: only the other one counts.
  expect(moreButton().getAttribute("aria-description")).toBe("1 rule to review in Learnings");
  await openMenu();
  await click(menuRow("Learnings"));
  const [saving, back] = [...container.querySelectorAll<HTMLElement>(".learn-item")];
  expect(saving!.querySelector('[role="status"]')?.textContent).toBe("Saving…");
  expect(buttonIn(saving!, "Approve")).toBeUndefined();
  expect(saving!.querySelector<HTMLButtonElement>('[role="combobox"]')!.disabled).toBe(true);
  expect(back!.querySelector(".learn-problem")?.textContent).toBe("Not saved. It already says that.");
  expect(buttonIn(back!, "Approve")).toBeDefined();
  // A long reason reads as one quiet line, the whole of it folded under See why.
  const why = "The skill's browser-bar example sits inside this full bullet: “Illustrated visual props and metaphors drawn via graphic_render”. Approve changing that full bullet so I can remove it.";
  data = { ...data, learnings: [learning("lrn_b", { rule: "Keep a laugh in.", error: why })] };
  await act(async () => useProjectStore.setState({ current: data }));
  const long = container.querySelector<HTMLElement>(".learn-item")!;
  expect(long.querySelector(".learn-problem")?.textContent).toBe("Not saved. See why");
  expect(long.textContent).not.toContain("browser-bar");
  await click(buttonIn(long, "See why")!);
  expect(long.querySelector(".learn-details")?.textContent).toBe(why);
  await click(buttonIn(long, "See why")!);
  expect(long.textContent).not.toContain("browser-bar");
  // With nothing waiting the menu is unmarked, and the list says so.
  data = { ...data, learnings: [] };
  await act(async () => useProjectStore.setState({ current: data }));
  expect(moreButton().querySelector(".needs-you")).toBeNull();
  expect(container.querySelector(".learn-empty")?.textContent).toContain("Nothing to learn yet.");
});

it("leaves a rule's skill list open, with the keyboard on its picker, when the workspace draws again under Learnings", async () => {
  const library = useSkillsStore.getState();
  useSkillsStore.setState({ skills: [skillNamed("skl_dialogue", "dialogue-pass"), skillNamed("skl_frame", "frame-screen")], status: "ready", error: null });
  data = { ...data, learnings: [learning("lrn_a")] };
  useProjectStore.setState({ current: data });
  try {
    await show();
    await openMenu();
    await click(menuRow("Learnings"));
    const panel = () => container.querySelector<HTMLElement>('[role="dialog"][aria-label="Learnings"]');
    // Learnings takes the keyboard as it opens, and only then.
    expect(document.activeElement).toBe(panel());
    const picker = panel()!.querySelector<HTMLButtonElement>('[role="combobox"]')!;
    await click(picker);
    const pickerOpen = () => [document.querySelectorAll('[role="listbox"] [role="option"]').length, picker.getAttribute("aria-expanded"), document.activeElement === picker];
    expect(pickerOpen()).toEqual([2, "true", true]);
    // Scarlet works on, or a file transcribes or caches: each of the engine's events draws the workspace again.
    await event(d => ({ ...d, tasks: [...d.tasks] }));
    expect(pickerOpen()).toEqual([2, "true", true]);
    // Esc still closes the skill list first, and then Learnings.
    await act(async () => { picker.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
    expect([document.querySelector('[role="listbox"]'), panel() !== null]).toEqual([null, true]);
    await press("Escape");
    expect(panel()).toBeNull();
  } finally { await act(async () => useSkillsStore.setState(library, true)); }
});

it("asks for the skills again when Learnings opens after a read of them failed, so a rule still has a skill to be saved to", async () => {
  // The skills couldn't be read earlier, while the engine restarted, and nothing asks for them again by itself.
  const library = useSkillsStore.getState();
  useSkillsStore.setState({ skills: [], status: "error", error: "Engine is restarting" });
  const read = vi.spyOn(api, "skills").mockRejectedValueOnce(new Error("Engine is restarting"))
    .mockResolvedValue({ skills: [skillNamed("skl_dialogue", "dialogue-pass")] });
  data = { ...data, learnings: [learning("lrn_a")] };
  useProjectStore.setState({ current: data });
  const openPanel = async () => { await openMenu(); await click(menuRow("Learnings")); };
  const saveTo = () => {
    const row = container.querySelector<HTMLElement>(".learn-item")!;
    const picker = row.querySelector<HTMLButtonElement>('[role="combobox"]')!;
    return [picker.textContent, picker.disabled, buttonIn(row, "Approve")!.disabled];
  };
  try {
    await show();
    // Opening the list asks once. The engine is still away, so the rule has no skill yet.
    await openPanel();
    expect(read).toHaveBeenCalledTimes(1);
    // Opened again once the engine is back, it asks again: the picker names the skill Scarlet picked, and the rule can be approved.
    await press("Escape");
    await openPanel();
    expect(saveTo()).toEqual(["dialogue-pass", false, false]);
    expect(read).toHaveBeenCalledTimes(2);
  } finally { await act(async () => useSkillsStore.setState(library, true)); }
});

it("says why a rule has no skill to be saved to while the skills can't be read, with Retry", async () => {
  const library = useSkillsStore.getState();
  // The skills couldn't be read earlier, while the engine restarted, and opening Learnings can't read them either.
  useSkillsStore.setState({ skills: [], status: "error", error: "Engine is restarting" });
  const read = vi.spyOn(api, "skills").mockRejectedValueOnce(new Error("Engine is restarting"))
    .mockResolvedValue({ skills: [skillNamed("skl_dialogue", "dialogue-pass")] });
  data = { ...data, learnings: [learning("lrn_a")] };
  useProjectStore.setState({ current: data });
  const panel = () => container.querySelector<HTMLElement>('[role="dialog"][aria-label="Learnings"]')!;
  const said = () => panel().querySelector('[role="alert"]')?.textContent;
  try {
    await show();
    await openMenu();
    await click(menuRow("Learnings"));
    // The rule's picker and Approve are off, and the list says why.
    expect(said()).toBe("Couldn’t load skills. Engine is restarting Retry");
    // Retry asks again without leaving Learnings. Once the skills are in, the rule can be saved, and the reason goes.
    await click(buttonIn(panel(), "Retry")!);
    expect(read).toHaveBeenCalledTimes(2);
    const row = panel().querySelector<HTMLElement>(".learn-item")!;
    expect([row.querySelector('[role="combobox"]')!.textContent, buttonIn(row, "Approve")!.disabled, said()])
      .toEqual(["dialogue-pass", false, undefined]);
  } finally { await act(async () => useSkillsStore.setState(library, true)); }
});

const runOf = (taskId: string) => {
  const thread = buildThreads(data).find(t => t.tasks.some(task => task.id === taskId))!;
  const task = thread.tasks.find(t => t.id === taskId)!;
  // The request Scarlet is on draws above the message box, not in its thread.
  return container.querySelector<HTMLElement>(`.unit[data-run="${task.resumeRootId ?? task.id}"] .req`)!;
};

it("says what a run picked up again is doing while a request sent in its thread before that still waits", async () => {
  idle();
  const base = data.tasks.find(t => t.id === "task_done")!;
  const asked = new Date(Date.now() - 60_000).toISOString(), now = new Date().toISOString();
  // The run was interrupted. A follow-up in its thread was sent before it was picked up again, and waits its turn.
  const interrupted = { ...base, id: "task_zoom", kind: "edit" as const, state: "failed" as const, interrupted: true, summary: null, changeIds: [], retryTaskId: "task_zoom_again",
    instruction: "Zoom into the browser window.", createdAt: asked, startedAt: asked, finishedAt: asked, context: { message: "Zoom into the browser window." } };
  const followUp = { ...interrupted, id: "task_follow", state: "queued" as const, interrupted: undefined, retryTaskId: undefined, startedAt: undefined, finishedAt: undefined,
    instruction: "Hold on it for a beat.", createdAt: new Date(Date.now() - 30_000).toISOString(), context: { threadId: "task_zoom", message: "Hold on it for a beat." } };
  // The attempt that carries the run on is a later task than that request, and starts ahead of it.
  const resumed = { ...interrupted, id: "task_zoom_again", state: "running" as const, interrupted: undefined, retryTaskId: undefined, resumeRootId: "task_zoom",
    createdAt: now, startedAt: now, finishedAt: undefined, context: { threadId: "task_zoom", message: "Zoom into the browser window." } };
  data = { ...data, tasks: [...data.tasks, interrupted, followUp, resumed],
    taskEvents: { ...data.taskEvents, task_zoom_again: [{ type: "tool" as const, at: now, text: "timeline_get", data: { tool: "timeline_get", input: {} } }] } };
  useProjectStore.setState({ current: data });
  await show();
  await act(async () => {});
  // Its row names what Scarlet is doing this moment, as any working run's does.
  expect(runOf("task_zoom_again").querySelector('.req-now [role="status"]')?.textContent).toBe("Looking at the timeline");
});

it("keeps the sentence Scarlet opened a request with when the request is picked up again after a restart or a pause", async () => {
  idle();
  const base = data.tasks.find(t => t.id === "task_done")!;
  const asked = new Date(Date.now() - 60_000).toISOString(), now = new Date().toISOString();
  const OPENED = "I’ll zoom into the browser window and hold there while you read the page.";
  const interrupted = { ...base, id: "task_zoom", kind: "edit" as const, state: "failed" as const, interrupted: true, summary: null, changeIds: [], retryTaskId: "task_zoom_again",
    instruction: "Zoom into the browser window.", createdAt: asked, startedAt: asked, finishedAt: asked, context: { message: "Zoom into the browser window." } };
  const resumed = { ...interrupted, id: "task_zoom_again", state: "running" as const, interrupted: undefined, retryTaskId: undefined, resumeRootId: "task_zoom",
    createdAt: now, startedAt: now, finishedAt: undefined, context: { threadId: "task_zoom", message: "Zoom into the browser window." } };
  const first = [{ type: "log" as const, at: asked, text: OPENED }, { type: "tool" as const, at: asked, text: "timeline_get", data: { tool: "timeline_get", input: {} } },
    { type: "log" as const, at: asked, text: "The window is at the left of the frame.", data: { kind: "editor_progress" } }];
  // After a restart only what was said in the first attempt is here: its later update, which is no opening sentence.
  data = { ...data, tasks: [...data.tasks, interrupted, resumed], taskEvents: { ...data.taskEvents, task_zoom: [first[2]!], task_zoom_again: [] },
    taskEventScopes: { task_zoom: "conversation" as const } };
  const loadTaskEvents = vi.fn().mockResolvedValue(undefined);
  useProjectStore.setState({ current: data, loadTaskEvents });
  await show();
  await act(async () => {});
  const said = () => { const run = runOf("task_zoom_again"); return [run.querySelector(".req-lead")?.textContent, run.querySelector('.req-now [role="status"]')?.textContent]; };
  expect(said()).toEqual([undefined, "Picking up where it left off"]);
  // The whole of it is asked for, and once it is here the sentence is back as it was written.
  expect(loadTaskEvents).toHaveBeenCalledWith("task_zoom", "all");
  await event(d => ({ ...d, taskEvents: { ...d.taskEvents, task_zoom: first }, taskEventScopes: { ...d.taskEventScopes, task_zoom: "all" as const } }));
  expect(said()).toEqual([OPENED, "Picking up where it left off"]);
  // What the new attempt says as it begins doesn't take its place.
  await event(d => ({ ...d, taskEvents: { ...d.taskEvents, task_zoom_again: [{ type: "log" as const, at: now, text: "I’ll carry on with the zoom." }] } }));
  expect(said()).toEqual([OPENED, "Picking up where it left off"]);
  await event(d => ({ ...d, taskEvents: { ...d.taskEvents, task_zoom_again: [...d.taskEvents.task_zoom_again!,
    { type: "tool" as const, at: now, text: "timeline_get", data: { tool: "timeline_get", input: {} } }] } }));
  expect(said()).toEqual([OPENED, "Looking at the timeline"]);
});

it("keeps edits saved mid-run inside the run until it finishes", async () => {
  const running = data.tasks.find(t => t.id === "task_running")!;
  const assembled = { ...data.changes.find(c => c.state === "approved")!, id: "chg_mid_run", taskId: running.id, createdAt: running.startedAt, updatedAt: running.startedAt };
  data = { ...data, changes: [...data.changes, assembled], tasks: data.tasks.map(t => t.id === running.id ? { ...t, changeIds: [assembled.id] } : t) };
  useProjectStore.setState({ current: data });
  await show();
  const unit = runOf("task_running").closest(".unit")!;
  expect([...unit.querySelectorAll(".simple-msg.from-scarlet")].some(m => buttonIn(m, "Revise"))).toBe(false);
});

/** An applied cut of 10–12 seconds with a later edit on the working timeline. */
async function openCutWithLaterEdit(edit: "shot" | "caption" | "insert" | "unrelated" | "demos", cached: boolean, at = 10) {
  idle();
  const id = "chg_approved_2", camera = data.media.find(asset => asset.kind === "video")!.id;
  const before = { ...timelineFromKeepRanges(PRJ, camera, [{ start: 0, end: 30 }]), version: "review-original" };
  const cut = { op: "rippleDelete" as const, start: 10, end: 12 };
  const applied = { ...applyOps(before, [cut]), version: "review-applied" };
  const working = edit === "unrelated" ? { ...timelineFromKeepRanges(PRJ, camera, [{ start: 60, end: 90 }]), version: data.project.head! }
    : edit === "demos" ? { ...timelineFromKeepRanges(PRJ, camera, [
      { start: 0, end: 10 }, { start: 12, end: 16 }, // The join and the first four seconds after it.
      { start: 10.1, end: 10.7 }, { start: 11.1, end: 11.7 }, // Two excerpts reused from inside the cut.
      { start: 16, end: 30 },
    ]), version: data.project.head! }
    : edit === "insert" ? { ...timelineFromKeepRanges(PRJ, camera, [
      { start: 5, end: 9 }, { start: 40, end: 41 }, { start: 9, end: 10 }, { start: 12, end: 30 },
    ]), version: data.project.head! }
    : edit === "shot" ? { ...timelineFromKeepRanges(PRJ, camera, [
    { start: 0, end: 8.5 }, { start: 40, end: 41 }, { start: 9.5, end: 10 }, { start: 12, end: 30 },
  ]), version: data.project.head! } : { ...applied, version: data.project.head!, tracks: [...applied.tracks, {
    ...makeTrack("caption", "Later captions"), clips: [{ kind: "caption" as const, id: "caption", enabled: true,
      timelineIn: 9, timelineOut: 11, text: "Only on After" }],
  }] };
  data = { ...data, timeline: working, changes: data.changes.map(c => c.id === id ? { ...c, ops: [cut],
    fromVersion: before.version, toVersion: applied.version, appliedVersion: applied.version,
    timelineEdits: undefined, approvedSpots: undefined, appliedReview: undefined, cutReasons: [{ ...cut, reason: "Take out the aside" }] } : c) };
  useProjectStore.setState({ current: data });
  vi.mocked(api.threadEdits).mockResolvedValue({ version: working.version, edits: [
    { changeId: id, spot: 0, label: "Take out the aside", range: { start: at - 1.5, end: at + 1.5 }, at, previous: [],
      beforeCut: { version: before.version, removed: cut } },
  ] });
  vi.spyOn(api, "timeline").mockImplementation(async (_, version) => ({ timeline: version === before.version ? before : version === applied.version ? applied : working }));
  if (cached) vi.mocked(api.renders).mockImplementation(async (_, q) => ({
    renders: [{ ...data.renders[0]!, id: `file-${q?.version}`, version: q!.version!, kind: "full", state: "done", key: "preview" }],
    fullRenderKeys: { context: fullRenderContext(data.project), preview: "preview", delivery: "delivery" },
  }));
  await show();
  await click(buttonIn(turnFor(id), "See edit")!);
  await act(async () => { player.pause(); });
  return { before, working };
}

it.each([true, false])("plays the current shot in the lead-in to an older cut with a cached file: %s", async cached => {
  const preview = vi.spyOn(watch, "CutPreview");
  const { working } = await openCutWithLaterEdit("shot", cached);
  expect(onVideo()).toContain("After");
  expect(preview.mock.lastCall?.[0].joined?.version).toBe(working.version);
  expect(player.mediaTime(13)).toBe(11);
  if (cached) expect(player.element()?.getAttribute("src")).toBe(api.renderFileUrl(`file-${working.version}`));
  else expect(preview.mock.lastCall?.[0].joined?.file).toBeUndefined();
});

it("continues through demos reused from inside a cut when Play resumes after the review stop", async () => {
  const { working } = await openCutWithLaterEdit("demos", true);
  const video = player.element()!;
  Object.defineProperty(video, "duration", { configurable: true, value: timelineDuration(working) });
  await fileLoads();
  const frame = (time: number) => act(async () => {
    video.currentTime = time;
    video.dispatchEvent(new Event("timeupdate"));
  });
  await act(async () => player.toggle());
  await frame(12.9);
  expect(video.paused).toBe(false);
  await frame(13);
  expect(video.paused).toBe(true);
  expect(video.currentTime).toBeCloseTo(13);
  await act(async () => player.toggle());
  for (const at of [13.9, 14.1, 14.8, 15.3]) {
    await frame(at);
    expect(video.currentTime).toBeCloseTo(at);
    expect(video.paused).toBe(false);
  }
});

it("buffers both sides of a cut before playing After directly on the current video", async () => {
  data = { ...data, renders: [] };
  const bufferThrough = vi.fn(async () => {});
  vi.spyOn(await import("../lib/cutStream"), "openCutStream").mockImplementation(el => ({
    seek: vi.fn(), finishSeek: vi.fn(), dispose: vi.fn(), sourceTime: () => el.currentTime, bufferThrough,
  }));
  await openCutWithLaterEdit("unrelated", false);
  expect(container.querySelector(".cut-fallback-notice")).not.toBeNull();
  expect(bufferThrough).toHaveBeenCalledWith(8, 13, expect.any(AbortSignal), expect.any(Function));
});

it.each([true, false])("shows the entire removed passage at a moved join and opens its original footage on click (cached: %s)", async cached => {
  const preview = vi.spyOn(watch, "CutPreview");
  await openCutWithLaterEdit("unrelated", cached, 6);
  const band = () => container.querySelector<HTMLElement>(".simple-timeline-band");
  expect(band()?.classList.contains("is-live")).toBe(true);
  expect(container.querySelector(".simple-timeline-cut")).toBeNull();
  expect(container.querySelectorAll("[data-cut-handle][aria-disabled=true]")).toHaveLength(2);
  expect(preview.mock.lastCall?.[0].simple.focus?.band).toEqual({ start: 6, end: 8 });
  await act(async () => { player.seek(7, true); });
  expect(container.querySelector(".timeline-slider")?.getAttribute("aria-valuenow")).toBe("9");
  expect(player.mediaTime(7)).toBe(7);
  await clickBand();
  expect(onVideo()).toContain("Before");
  expect(container.querySelectorAll("[data-cut-handle][aria-disabled=true]")).toHaveLength(2);
  expect(preview.mock.lastCall?.[0].simple.focus?.band).toMatchObject({ start: 10, end: 12 });
  expect(playhead()).toBeCloseTo(10);
  await press("\\");
  expect(onVideo()).toContain("After");
  expect(band()?.classList.contains("is-live")).toBe(true);
  expect(preview.mock.lastCall?.[0].simple.focus?.band).toEqual({ start: 6, end: 8 });
});

it.each(["Before", "After"])("saves the same edge displacement on %s after a later insertion moves the cut", async side => {
  await openCutWithLaterEdit("insert", true, 6);
  expect(container.querySelector(".cut-fallback-notice")).not.toBeNull();
  if (side === "Before") await press("\\");
  const adjust = vi.spyOn(useProjectStore.getState(), "adjustCut").mockResolvedValue({ version: "adjusted", rejected: false });
  try {
    expect(container.querySelectorAll("[data-cut-handle]:not([aria-disabled])")).toHaveLength(2);
    const start = container.querySelector<HTMLButtonElement>('[data-cut-handle="start"]')!;
    await act(async () => { start.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true })); });
    expect(adjust).toHaveBeenCalledOnce();
    expect(adjust.mock.calls[0]![2].at).toBe(6);
    expect(adjust.mock.calls[0]![3].start).toBeCloseTo(10 + 1 / data.project.settings.fps);
    expect(adjust.mock.calls[0]![3].end).toBe(12);
  } finally { adjust.mockRestore(); }
});

it("plays the current video with a quiet notice when a cut's After can't lock onto the old ruler, and still switches cleanly to Before", async () => {
  const { before, working } = await openCutWithLaterEdit("unrelated", true);
  expect(container.querySelector(".cut-load-error")).toBeNull();
  const fallback = container.querySelector(".cut-fallback-notice");
  expect(fallback?.textContent).toContain("Footage around this cut changed later — playing your current video");
  expect(player.element()?.getAttribute("src")).toBe(api.renderFileUrl(`file-${working.version}`));
  await click(fallback!.querySelector("button")!);
  expect(onVideo()).toContain("Before");
  expect(container.querySelector(".cut-fallback-notice")).toBeNull();
  expect(container.querySelector(".cut-load-error")).toBeNull();
  expect(player.element()?.getAttribute("src")).toBe(api.renderFileUrl(`file-${before.version}`));
  await press("\\");
  expect(onVideo()).toContain("After");
  expect(container.querySelector(".cut-fallback-notice")).not.toBeNull();
  expect(player.element()?.getAttribute("src")).toBe(api.renderFileUrl(`file-${working.version}`));
});

it("reopens a marked frame on its own side after switching sides or closing the cut", async () => {
  const { before, working } = await openCutWithLaterEdit("caption", true);
  const mark = async (viewTime: number) => {
    await act(async () => { player.pause(); player.seek(viewTime, true); });
    await press("m");
    await act(async () => usePictureMarksStore.getState().add(markDraft(), { kind: "point", box: { x: 0.4, y: 0.3, w: 0, h: 0 } }));
    await press("m");
    return usePictureMarksStore.getState().byProject[markDraft()]!;
  };
  const restore = async (frame: MarkedFrame) => {
    await act(async () => { expect(composer.props?.onOpenMarked?.(frame)).toBe(true); });
    expect(player.element()?.getAttribute("src")).toBe(api.renderFileUrl(`file-${frame.version}`));
    expect(player.mediaTime(playhead())).toBe(frame.time);
    expect(usePictureMarksStore.getState().marking).toBe(markDraft());
    expect(container.querySelector(".picture-mark-point")).not.toBeNull();
  };
  const afterMark = await mark(12.5);
  expect(afterMark.version).toBe(working.version);
  await press("\\");
  await restore(afterMark);
  await press("m");
  await press("\\");
  const beforeMark = await mark(11);
  expect(beforeMark.version).toBe(before.version);
  await press("Escape");
  expect(editPanel()).toBeNull();
  await restore(beforeMark);
});

it("marks the actual captioned After frame and steps in the edited video's clock in either direction", async () => {
  const { before, working } = await openCutWithLaterEdit("caption", true);
  await act(async () => { player.seek(9.5, true); });
  await press("ArrowRight");
  expect(player.mediaTime(playhead())).toBe(10.5);
  await press("ArrowLeft");
  expect(player.mediaTime(playhead())).toBe(9.5);
  const slider = container.querySelector<HTMLElement>(".timeline-slider")!;
  await act(async () => { slider.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true })); });
  expect(player.mediaTime(playhead())).toBe(10.5);
  await press("m");
  const marked = () => usePictureMarksStore.getState().byProject[markDraft()];
  expect(marked()).toMatchObject({ version: working.version, time: 10.5 });
  const picture = new URL(marked()!.picture!);
  expect(picture.pathname).toContain(`/versions/${working.version}/frame`);
  expect(picture.searchParams.get("frame")).toBe(String(10.5 * data.project.settings.fps));
  await press("m");
  await press("\\");
  await act(async () => { player.pause(); player.seek(11, true); });
  await press("m");
  expect(marked()).toMatchObject({ version: before.version, time: 11 });
});

it("plays an applied cut's After from the version the cut made, so the join sounds exactly as it does in the edit", async () => {
  // A dialogue cut that took 10–12.4 s out of v_before and made the working cut.
  const cut = { op: "rippleDelete" as const, start: 10, end: 12.4 };
  const before = { ...data.timeline!, version: "v_before" };
  const working = { ...applyOps(before, [cut]), version: data.project.head! };
  data = { ...data, timeline: working, changes: data.changes.map(c => c.id === "chg_approved_2"
    ? { ...c, ops: [cut], fromVersion: "v_before", toVersion: working.version, appliedVersion: working.version,
      timelineEdits: undefined, approvedSpots: undefined, appliedReview: undefined, cutReasons: [{ ...cut, reason: "Keep the image test" }] } : c) };
  useProjectStore.setState({ current: data });
  vi.spyOn(api, "threadEdits").mockResolvedValue({ version: working.version, edits: [
    { changeId: "chg_approved_2", spot: 0, label: "Keep the image test", range: { start: 8.5, end: 11.5 }, at: 10,
      beforeCut: { version: "v_before", removed: { start: 10, end: 12.4 } }, previous: [] },
  ] });
  vi.spyOn(api, "timeline").mockImplementation(async (_, version) => ({ timeline: version === "v_before" ? before : working }));
  const audition = vi.spyOn(player, "audition");
  await show();
  await click(buttonIn(turnFor("chg_approved_2"), "See edit")!);
  await act(async () => {});
  // The timeline stays on the version before, shading what came out, and the listen is in its clock.
  expect(container.querySelector(".simple-timeline-band")?.textContent).toBe("Cut · 2.4 s");
  expect(audition).toHaveBeenLastCalledWith({ start: 8, end: 15.4, skips: [{ start: 10, end: 12.4, removed: true }] }, expect.any(Number));
  // The picture and sound come from the working cut, where the join is inside the rendered media.
  expect(player.mediaTime(9)).toBe(9);
  expect(player.mediaTime(13)).toBeCloseTo(10.6, 6);
  expect(player.mediaTime(11)).toBe(10);
  vi.spyOn(HTMLMediaElement.prototype, "readyState", "get").mockReturnValue(4);
  const frame = (seconds: number) => act(async () => {
    const video = player.element()!;
    video.currentTime = seconds;
    video.dispatchEvent(new Event("timeupdate"));
  });
  await frame(9.98);
  expect(playhead()).toBe(9.98);
  await frame(10.02);
  expect(playhead()).toBe(12.42);
  expect(container.querySelector(".timeline-playhead.is-gliding, .timeline-playhead-time.is-gliding")).toBeNull();
  // Before plays the version before, straight through.
  await press("\\");
  expect(audition).toHaveBeenLastCalledWith({ start: 8, end: 14.4, skips: [] }, expect.any(Number));
  expect(player.mediaTime(13)).toBe(13);
  await frame(11);
  expect(playhead()).toBe(11);
});

it("prepares the flagged passage and folded safe edits before a click, across requests", async () => {
  const timeline = { ...data.timeline!, tracks: [
    { ...makeTrack("video", "Video"), clips: [makeMediaClip(data.media.find(m => m.kind === "video")!.id, 0, 120, 0)] },
  ] };
  data = { ...data, timeline, renders: [], fullRenderKeys: undefined };
  useProjectStore.setState({ current: data });
  const changes = data.changes.filter(c => c.state === "approved");
  const first = changes.find(c => c.id === "chg_approved_2")!;
  const other = changes.find(c => threadWith(c.id).id !== threadWith(first.id).id)!;
  const edit = (changeId: string, start: number) => ({ changeId, spot: 0, label: "Graphic", range: { start, end: start + 1 }, previous: [] });
  vi.spyOn(api, "threadEdits").mockImplementation(async (_, thread) => ({ version: timeline.version,
    edits: thread === threadWith(first.id).id
      ? [{ ...edit(first.id, 10), check: CHECK, reviewRange: { start: 70, end: 71 } }]
      : thread === threadWith(other.id).id ? [edit(other.id, 30)] : [] }));
  const play = vi.spyOn(player, "previewRange");
  await showFolded();
  const prepared = () => vi.mocked(api.preparePlayback).mock.calls
    .filter(([, version]) => version === timeline.version).flatMap(([, , times]) => times);
  await vi.waitFor(() => expect(prepared()).toEqual(expect.arrayContaining([68, 72, 28, 32])));
  expect(prepared()).not.toContain(8);
  expect(play).not.toHaveBeenCalled();
  expect(editPanel()).toBeNull();
});

it("prepares every safe cut before opening the list and reuses the previous cut on ↑", async () => {
  const ranges = [{ start: 45.75, end: 46.25 }, { start: 60, end: 61 }, { start: 80, end: 82 }];
  const before = { ...data.timeline!, version: "v_before", tracks: [
    { ...makeTrack("video", "Video"), clips: [makeMediaClip(data.media.find(m => m.kind === "video")!.id, 0, 120, 0)] },
  ] };
  const ops = [...ranges].reverse().map(range => ({ op: "rippleDelete" as const, ...range }));
  const working = { ...applyOps(before, ops), version: data.project.head! };
  const edits = ranges.map((removed, spot) => ({
    changeId: "chg_approved_2", spot, label: `Trim pause ${spot + 1}`, beforeCut: { version: before.version, removed },
    range: removed, at: removed.start - [0, 0.5, 3.5][spot]!, previous: [],
  }));
  data = { ...data, timeline: working, changes: data.changes.map(c => c.id === "chg_approved_2"
    ? { ...c, ops, fromVersion: before.version, toVersion: working.version, appliedVersion: working.version,
      timelineEdits: undefined, approvedSpots: undefined, appliedReview: undefined, cutReasons: undefined } : c) };
  useProjectStore.setState({ current: data });
  vi.spyOn(api, "timeline").mockImplementation(async (_, version) => ({ timeline: version === before.version ? before : working }));
  vi.spyOn(api, "threadEdits").mockResolvedValue({ version: working.version, edits });
  await event(d => ({ ...d, changes: d.changes.filter(c => c.id === "chg_approved_2"),
    tasks: d.tasks.filter(t => t.changeIds.includes("chg_approved_2")), notes: [] }));
  await showFolded();
  const warmed = (at: number) => vi.mocked(api.preparePlayback).mock.calls.some(([, version, times]) => version === before.version && times.includes(at));
  for (const range of ranges) expect(warmed(range.start)).toBe(true);
  vi.mocked(api.preparePlayback).mockClear();
  await showPart("Done");
  await click(appliedRows()[2]!);
  await press("ArrowUp");
  expect(warmed(60)).toBe(false);
});

it("starts an applied cut's After once, on the player it stays on, and plays nothing on the working edit meanwhile", async () => {
  const cut = { op: "rippleDelete" as const, start: 10, end: 12.4 };
  const before = { ...data.timeline!, version: "v_before" };
  const working = { ...applyOps(before, [cut]), version: data.project.head! };
  data = { ...data, timeline: working, changes: data.changes.map(c => c.id === "chg_approved_2"
    ? { ...c, ops: [cut], fromVersion: "v_before", toVersion: working.version, appliedVersion: working.version,
      timelineEdits: undefined, approvedSpots: undefined, appliedReview: undefined, cutReasons: [{ ...cut, reason: "Keep the image test" }] } : c) };
  useProjectStore.setState({ current: data });
  vi.spyOn(api, "threadEdits").mockResolvedValue({ version: working.version, edits: [
    { changeId: "chg_approved_2", spot: 0, label: "Keep the image test", range: { start: 8.5, end: 11.5 }, at: 10,
      beforeCut: { version: "v_before", removed: { start: 10, end: 12.4 } }, previous: [] },
  ] });
  // The version before the cut, and whether the version it made has a saved file, each take a moment to arrive.
  let arrive = { before() {}, files() {} };
  vi.spyOn(api, "timeline").mockImplementation(async (_, version) => {
    if (version === "v_before") await new Promise<void>(done => { arrive.before = done; });
    return { timeline: version === "v_before" ? before : working };
  });
  await show();
  const waiting: (() => void)[] = [];
  arrive.files = () => waiting.splice(0).forEach(done => done());
  vi.spyOn(api, "renders").mockImplementation(async () => { await new Promise<void>(done => waiting.push(done)); return { renders: [] }; });
  const audition = vi.spyOn(player, "audition"), passage = vi.spyOn(player, "previewRange"), play = vi.spyOn(player, "play");
  await click(buttonIn(turnFor("chg_approved_2"), "See edit")!);
  await act(async () => {});
  // The working edit doesn't start on the passage while the cut's own version loads: that was a flash of the wrong
  // picture and a clipped sound before the listen.
  expect(passage).not.toHaveBeenCalled();
  expect(play).not.toHaveBeenCalled();
  await act(async () => arrive.before());
  // Not on the stream either, only to change to the saved file partway.
  expect(audition).not.toHaveBeenCalled();
  await act(async () => arrive.files());
  expect(audition).toHaveBeenCalledTimes(1);
  expect(audition).toHaveBeenLastCalledWith({ start: 8, end: 15.4, skips: [{ start: 10, end: 12.4, removed: true }] }, expect.any(Number));
  expect(player.mediaTime(13)).toBeCloseTo(10.6, 6);
  expect(passage).not.toHaveBeenCalled();
});

it("shades and steps over what a later batch of the pass took out, since the video as it runs now doesn't have it either", async () => {
  // This cut, 10–12.4 s, came out in the pass's first batch; a later batch took out 8.5–9.5 s of the same footage.
  const cut = { op: "rippleDelete" as const, start: 10, end: 12.4 };
  const later = { op: "rippleDelete" as const, start: 8.5, end: 9.5 };
  const before = { ...data.timeline!, version: "v_before" };
  const batch = { ...applyOps(before, [cut]), version: "v_batch" };
  const working = { ...applyOps(batch, [later]), version: data.project.head! };
  data = { ...data, timeline: working, changes: data.changes.map(c => c.id === "chg_approved_2"
    ? { ...c, ops: [cut], fromVersion: "v_before", toVersion: batch.version, appliedVersion: batch.version,
      timelineEdits: undefined, approvedSpots: undefined, appliedReview: undefined, cutReasons: [{ ...cut, reason: "Keep the image test" }] } : c) };
  useProjectStore.setState({ current: data });
  vi.spyOn(api, "threadEdits").mockResolvedValue({ version: working.version, edits: [
    { changeId: "chg_approved_2", spot: 0, label: "Keep the image test", range: { start: 8.5, end: 8.5 }, at: 8.5,
      beforeCut: { version: "v_before", removed: { start: 10, end: 12.4 } }, previous: [] },
    { changeId: "chg_approved_2", spot: 1, label: "Drop the long pause", range: { start: 8.5, end: 8.5 }, at: 8.5,
      beforeCut: { version: "v_batch", removed: { start: 8.5, end: 9.5 } }, previous: [] },
  ] });
  vi.spyOn(api, "timeline").mockImplementation(async (_, version) => ({ timeline: version === "v_before" ? before : version === "v_batch" ? batch : working }));
  const audition = vi.spyOn(player, "audition");
  await show();
  await click(rowNamed("Keep the image test"));
  await act(async () => {});
  const gap = container.querySelector<HTMLElement>(".simple-timeline-gap")!;
  expect(gap.classList.contains("is-skipped")).toBe(true);
  expect(gap.querySelector(".simple-timeline-gap-label")?.textContent).toBe("Cut at 0:08");
  // After plays as the video runs now: over the later cut as well as this one, on the working edit's own media.
  expect(audition).toHaveBeenLastCalledWith({ start: 8, end: 15.4, skips: [{ start: 8.5, end: 9.5, removed: true }, { start: 10, end: 12.4, removed: true }] }, expect.any(Number));
  expect(player.mediaTime(13)).toBeCloseTo(9.6, 6);
  // On Before, the other cut is only outlined; clicking it opens that edit instead of scrubbing.
  await click(container.querySelector<HTMLElement>('.edit-card button[aria-label="Before"]')!);
  await act(async () => {});
  const dotted = container.querySelector<HTMLElement>(".simple-timeline-gap")!;
  expect(dotted.classList.contains("is-skipped")).toBe(false);
  expect(dotted.classList.contains("is-clickable")).toBe(true);
  await act(async () => {
    dotted.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0, isPrimary: true, pointerId: 1 }));
    dotted.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, button: 0, isPrimary: true, pointerId: 1 }));
  });
  await act(async () => {});
  expect(container.querySelector(".edit-card")?.textContent).toContain("Drop the long pause");
});

it("names a cut another request made round the open cut, and opens it when its mapped edits arrive after the card", async () => {
  // This request's cut took 10–12.4 s out of v_before; another request, asked on its own, then took 6–7 s out of what
  // was left (Matt's \"1:59 – 2:00 cut this\" between a pass's cuts, 2026-12-01). Its gap was nameless, and a press
  // on it only played the footage: no row said which edit made it.
  const mine = { op: "rippleDelete" as const, start: 10, end: 12.4 };
  const theirs = { op: "rippleDelete" as const, start: 6, end: 7 };
  const before = { ...data.timeline!, version: "v_before" };
  const mid = { ...applyOps(before, [mine]), version: "v_mid" };
  const working = { ...applyOps(mid, [theirs]), version: data.project.head! };
  const other = data.changes.find(c => c.id === "chg_approved_1")!;
  data = { ...data, timeline: working, changes: data.changes.map(c => c.id === "chg_approved_2"
    ? { ...c, ops: [mine], fromVersion: "v_before", toVersion: mid.version, appliedVersion: mid.version,
      timelineEdits: undefined, approvedSpots: undefined, appliedReview: undefined, cutReasons: [{ ...mine, reason: "Keep the image test" }] }
    : c.id === other.id
      ? { ...c, ops: [theirs], fromVersion: mid.version, toVersion: working.version, appliedVersion: working.version, createdAt: new Date(Date.now() - 30 * 60_000).toISOString(),
        timelineEdits: undefined, approvedSpots: undefined, appliedReview: undefined, cutReasons: [{ ...theirs, reason: "Cut the repeated false start" }] }
      : c) };
  useProjectStore.setState({ current: data });
  const ownThread = threadWith("chg_approved_2").id, otherThread = threadWith(other.id).id;
  expect(otherThread).not.toBe(ownThread);
  let release!: () => void;
  const otherEdits = new Promise<void>(resolve => { release = resolve; });
  vi.spyOn(api, "threadEdits").mockImplementation(async (_project, threadId) => {
    if (threadId === otherThread) await otherEdits;
    return { version: working.version, edits:
    threadId === ownThread ? [{ changeId: "chg_approved_2", spot: 0, label: "Keep the image test", range: { start: 7.5, end: 10.5 }, at: 9,
      beforeCut: { version: "v_before", removed: { start: 10, end: 12.4 } }, previous: [] }]
    : threadId === otherThread ? [{ changeId: other.id, spot: 0, label: "Cut the repeated false start", range: { start: 4.5, end: 7.5 }, at: 6,
      beforeCut: { version: "v_mid", removed: { start: 6, end: 7 } }, previous: [] }]
    : [] }; });
  vi.spyOn(api, "timeline").mockImplementation(async (_, version) => ({ timeline: version === "v_before" ? before : version === "v_mid" ? mid : working }));
  await show();
  await act(async () => {});
  await click(buttonIn(turnFor("chg_approved_2"), "See edit")!);
  await act(async () => {});
  await act(async () => {});
  await act(async () => release());
  const gap = () => container.querySelector<HTMLElement>(".simple-timeline-gap")!;
  expect(gap().querySelector(".simple-timeline-gap-label")?.textContent).toBe("Cut at 0:06");
  // Pressed, it opens the other request's cut, as a press on its row does.
  await act(async () => {
    gap().dispatchEvent(new PointerEvent("pointerdown", { pointerId: 1, isPrimary: true, button: 0, bubbles: true }));
    gap().dispatchEvent(new PointerEvent("pointerup", { pointerId: 1, isPrimary: true, button: 0, bubbles: true }));
  });
  await act(async () => {});
  expect(usePlayerStore.getState().scrubGesture).toBeUndefined();
  expect(container.querySelector(".edit-card")?.textContent).toContain("Cut the repeated false start");
});

it("opens a cut on the version before an earlier batch's cut beside it, so that cut shows as a gap too", async () => {
  // The pass's first batch took out 14–16 s; its next batch took out 8.5–9.5 s, a few seconds before it.
  const first = { op: "rippleDelete" as const, start: 14, end: 16 };
  const next = { op: "rippleDelete" as const, start: 8.5, end: 9.5 };
  const before = { ...data.timeline!, version: "v_before" };
  const batch = { ...applyOps(before, [first]), version: "v_batch" };
  const working = { ...applyOps(batch, [next]), version: data.project.head! };
  const approved = data.changes.find(c => c.id === "chg_approved_2")!;
  data = { ...data, timeline: working, changes: [...data.changes.map(c => c.id === "chg_approved_2"
    ? { ...c, threadId: "thr_batches", ops: [first], fromVersion: "v_before", toVersion: batch.version, appliedVersion: batch.version,
      timelineEdits: undefined, approvedSpots: undefined, appliedReview: undefined, cutReasons: [{ ...first, reason: "Drop the retake" }] } : c),
  // The pass's next batch, saved a minute later in the same request.
  { ...approved, id: "chg_approved_2b", threadId: "thr_batches", ops: [next], fromVersion: batch.version, toVersion: working.version, appliedVersion: working.version,
    createdAt: new Date(Date.parse(approved.createdAt!) + 60_000).toISOString(),
    timelineEdits: undefined, approvedSpots: undefined, appliedReview: undefined, cutReasons: [{ ...next, reason: "Drop the long pause" }] }] };
  useProjectStore.setState({ current: data });
  vi.spyOn(api, "threadEdits").mockResolvedValue({ version: working.version, edits: [
    { changeId: "chg_approved_2b", spot: 0, label: "Drop the long pause", range: { start: 8.5, end: 8.5 }, at: 8.5,
      beforeCut: { version: "v_batch", removed: { start: 8.5, end: 9.5 } }, previous: [] },
    { changeId: "chg_approved_2", spot: 0, label: "Drop the retake", range: { start: 13, end: 13 }, at: 13,
      beforeCut: { version: "v_before", removed: { start: 14, end: 16 } }, previous: [] },
  ] });
  vi.spyOn(api, "timeline").mockImplementation(async (_, version) => ({ timeline: version === "v_before" ? before : version === "v_batch" ? batch : working }));
  await show();
  const row = [...editRows()].find(r => r.textContent?.includes("Drop the long pause"))!;
  await click(row);
  await act(async () => {});
  // Its own version no longer has the first batch's footage: the earlier one does, so both cuts are on the timeline.
  const gaps = [...container.querySelectorAll<HTMLElement>(".simple-timeline-gap")];
  expect(gaps.map(g => g.querySelector(".simple-timeline-gap-label")?.textContent)).toEqual(["Cut at 0:13"]);
});

it("keeps an open cut's listen on the same footage, and its band in view, when it moves onto another version (#686)", async () => {
  // The pass's first batch took out 2–4 s; its next took out 8.5–9.5 s of what was left, which is 10.5–11.5 s before
  // the first batch. The open cut is the second, shown on the version before both, where the first is a gap beside it.
  const first = { op: "rippleDelete" as const, start: 2, end: 4 };
  const next = { op: "rippleDelete" as const, start: 8.5, end: 9.5 };
  const before = { ...data.timeline!, version: "v_before" };
  const batch = { ...applyOps(before, [first]), version: "v_batch" };
  const working = { ...applyOps(batch, [next]), version: data.project.head! };
  const approved = data.changes.find(c => c.id === "chg_approved_2")!;
  data = { ...data, timeline: working, changes: [...data.changes.map(c => c.id === "chg_approved_2"
    ? { ...c, threadId: "thr_batches", ops: [first], fromVersion: "v_before", toVersion: batch.version, appliedVersion: batch.version,
      timelineEdits: undefined, approvedSpots: undefined, appliedReview: undefined, cutReasons: [{ ...first, reason: "Drop the retake" }] } : c),
  { ...approved, id: "chg_approved_2b", threadId: "thr_batches", ops: [next], fromVersion: batch.version, toVersion: working.version, appliedVersion: working.version,
    createdAt: new Date(Date.parse(approved.createdAt!) + 60_000).toISOString(),
    timelineEdits: undefined, approvedSpots: undefined, appliedReview: undefined, cutReasons: [{ ...next, reason: "Drop the long pause" }] }] };
  useProjectStore.setState({ current: data });
  const retake = { changeId: "chg_approved_2", spot: 0, label: "Drop the retake", range: { start: 2, end: 2 }, at: 2,
    beforeCut: { version: "v_before", removed: { start: 2, end: 4 } }, previous: [] };
  const pause = { changeId: "chg_approved_2b", spot: 0, label: "Drop the long pause", range: { start: 8.5, end: 8.5 }, at: 8.5,
    beforeCut: { version: "v_batch", removed: { start: 8.5, end: 9.5 } }, previous: [] };
  vi.spyOn(api, "threadEdits").mockResolvedValue({ version: working.version, edits: [pause, retake] });
  vi.spyOn(api, "timeline").mockImplementation(async (_, version) => ({ timeline: version === "v_before" ? before : version === "v_batch" ? batch : working }));
  const audition = vi.spyOn(player, "audition");
  await show();
  await click([...editRows()].find(r => r.textContent?.includes("Drop the long pause"))!);
  await act(async () => {});
  const band = () => container.querySelector<HTMLElement>(".simple-timeline-band");
  expect(band()?.textContent).toBe("Cut · 1.0 s");
  // Two seconds before the cut, as it sits on the version before both batches.
  expect(audition.mock.lastCall![0].start).toBeCloseTo(8.5, 2);
  // The listen plays to a second before the cut.
  await act(async () => player.seek(9.5, true));
  // The first batch's cut is undone, so the cut is shown on its own version, where it sits at 8.5 s.
  vi.mocked(api.threadEdits).mockResolvedValue({ version: working.version, edits: [pause, { ...retake, rejected: true }] });
  await event(d => ({ ...d, changes: d.changes.map(c => c.id === "chg_approved_2" ? { ...c, state: "rejected" as const } : c) }));
  await act(async () => {});
  expect(container.querySelector(".simple-timeline-gap")).toBeNull();
  // The listen goes on from the same footage, still a second before the cut. It stayed at 9.5 s, which on this
  // version is the end of the cut: the editor heard what came after it, and never the moment before.
  expect(audition).toHaveBeenLastCalledWith(expect.objectContaining({ start: 6.5 }), expect.any(Number), true);
  expect(playhead()).toBeCloseTo(7.5, 2);
  expect(band()?.textContent).toBe("Cut · 1.0 s");
});

it("waits for the latest version with captions when opening an older cut, and retries when that version fails to load", async () => {
  const cut = { op: "rippleDelete" as const, start: 10, end: 12.4 };
  const before = { ...data.timeline!, version: "v_before" };
  const after = { ...applyOps(before, [cut]), version: data.project.head! };
  const working = { ...after, version: "v_captions", tracks: [...after.tracks, {
    ...makeTrack("caption", "Later captions"),
    clips: [{ kind: "caption" as const, id: "new-caption", enabled: true, timelineIn: 9, timelineOut: 11, text: "We arrived at noon." }],
  }] };
  // The engine has announced the new head, but the general workspace refresh is still pending.
  data = { ...data, timeline: after, project: { ...data.project, head: working.version }, changes: data.changes.map(c => c.id === "chg_approved_2"
    ? { ...c, ops: [cut], fromVersion: before.version, toVersion: after.version, appliedVersion: after.version,
      timelineEdits: undefined, approvedSpots: undefined, appliedReview: undefined, cutReasons: [{ ...cut, reason: "Keep the image test" }] } : c) };
  useProjectStore.setState({ current: data });
  const edits = [
    { changeId: "chg_approved_2", spot: 0, label: "Keep the image test", range: { start: 10, end: 10 }, at: 10,
      beforeCut: { version: before.version, removed: { start: 10, end: 12.4 } }, previous: [] },
  ];
  vi.spyOn(api, "threadEdits").mockResolvedValue({ version: working.version, edits });
  let failing = true;
  let loadNext: ((timeline: typeof working) => void) | undefined;
  vi.spyOn(api, "timeline").mockImplementation(async (_, version) => {
    if (version === "v_captions_again") return new Promise(resolve => { loadNext = timeline => resolve({ timeline }); });
    if (version === working.version && failing) throw new Error("The engine is restarting.");
    return { timeline: version === working.version ? working : version === before.version ? before : after };
  });
  const audition = vi.spyOn(player, "audition");
  const cache = { ...data.renders[0]!, id: "with-later-captions", version: working.version, kind: "full" as const, state: "done" as const };
  const originalCache = { ...cache, id: "without-later-captions", version: after.version };
  vi.mocked(api.renders).mockImplementation(async (_, query) => ({
    renders: query?.version === working.version ? [cache] : query?.version === after.version ? [originalCache] : [],
    fullRenderKeys: { context: fullRenderContext(data.project), preview: cache.key, delivery: "delivery" },
  }));
  await show();
  await click(buttonIn(turnFor("chg_approved_2"), "See edit")!);
  const monitor = container.querySelector<HTMLElement>(".watch-monitor")!;
  const alerts = () => [...monitor.querySelectorAll('[role="alert"]')].filter(el => !el.closest('[aria-hidden="true"]')).map(el => el.textContent);
  expect(alerts()).toContain("Couldn’t open After.");
  expect(audition).not.toHaveBeenCalled();
  expect(monitor.querySelector('video[src*="without-later-captions"]')).toBeNull();
  failing = false;
  await click(monitor.querySelector<HTMLButtonElement>(".cut-load-error button")!);
  expect(alerts()).not.toContain("Couldn’t open After.");
  expect(player.element()?.getAttribute("src")).toBe(api.renderFileUrl(cache.id));
  expect(player.mediaTime(13)).toBeCloseTo(10.6, 6);

  // Another head arrives while the editor has the old cut paused. Keep the source-clock position when its new After opens.
  const next = { ...working, version: "v_captions_again" };
  await act(() => { player.pause(); player.seek(13, true); });
  vi.mocked(api.threadEdits).mockResolvedValue({ version: next.version, edits });
  await event(d => ({ ...d, project: { ...d.project, head: next.version } }));
  const plays = vi.spyOn(player, "play");
  expect(editPanel()).not.toBeNull();
  await act(async () => loadNext!(next));
  expect(audition).toHaveBeenLastCalledWith(expect.anything(), expect.any(Number), true);
  expect([playhead(), player.element()?.paused]).toEqual([13, true]);
  expect(plays).not.toHaveBeenCalled();
});

it("gives the timeline to a request that arrived while an earlier request's edit was open, when that edit's markers then fail", async () => {
  earlierRequestOnly();
  const later = laterRequest();
  await show();
  await act(async () => {});
  await click(rowNamed("captions"));
  await act(async () => {});
  expect(openTitle()).toBe("captions");
  await event(d => ({ ...d, changes: [...d.changes, later.change] }));
  await act(async () => {});
  expect(openTitle()).toBe("captions");
  // The working cut moves on with the new edit, and the open edit's markers fail to load. Its request has "wrap" to check.
  await pauses();
  later.lists[later.earlier] = new Error("Engine unreachable");
  await headMoves("ver_failed");
  await act(async () => {});
  expect(editPanel()).toBeNull();
  await press("0");
  expect(markStates()).toEqual(["check"]);
});

it("keeps every request in one conversation, and starts a new edit when nothing is open or asked", async () => {
  appliedEdits();
  // Scarlet isn't on anything in this project, and hasn't asked anything.
  data = { ...data, tasks: data.tasks.map(t => ["queued", "claimed", "running", "waiting_for_user"].includes(t.state) ? { ...t, state: "done" as const, question: null } : t) };
  useProjectStore.setState({ current: data });
  await show();
  // There is no list of edits beside the chat: one column with every request in it, oldest first, none hidden.
  expect(container.querySelector('nav[aria-label="Edit list"], .edits-col')).toBeNull();
  const titles = buildThreads(data).sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt)).map(t => t.title);
  expect(turns().map(t => [t.getAttribute("aria-label"), t.hidden])).toEqual(titles.map(title => [title, false]));
  expect(units().some(u => u.hidden)).toBe(false);
  // Nothing is in flight, so nothing is fixed above the box. The box starts a new edit: no tag in it, no line over it.
  expect(container.querySelector(".simple-pin .unit")).toBeNull();
  expect(container.querySelector(".simple-target")).toBeNull();
  expect(boxTag()).toBeUndefined();
  expect(useUiStore.getState().draftOwner).toBe(JSON.stringify([PRJ, null]));
});

it("aims the message box at the cut that's open, and lets go of it when the cut closes", async () => {
  flagged();
  useProjectStore.setState({ current: data });
  await show();
  await act(async () => {});
  await reviewCalls();
  expect(useUiStore.getState().agentContext).toMatchObject({ changeId: "chg_ready", cutIndex: 1 });
  // The tag is the call's time, as on its card and its line in the list.
  expect(boxTag()).toBe("Cut at 3:50");
  // Esc puts the cut away, and a message no longer goes to it.
  await press("Escape");
  expect(container.querySelector('[aria-label="Call"]')).toBeNull();
  expect(useUiStore.getState().agentContext).toBeNull();
  expect(boxTag()).not.toBe("Cut at 3:50");
});

/** The line that names where the message box is aimed, for screen readers only. */
const aimLine = () => container.querySelector<HTMLElement>(".simple-target")?.textContent ?? null;
const boxNow = () => { const ui = useUiStore.getState(); return [ui.agentDraft, ui.agentContext, ui.draftOwner]; };

it("leaves a message being written aimed where it was, and offers nothing above the box to move it", async () => {
  appliedEdits();
  // Scarlet hasn't asked anything, so with nothing open the box starts a new edit.
  data = { ...data, tasks: data.tasks.map(t => t.state === "waiting_for_user" ? { ...t, state: "done" as const, question: null } : t) };
  useProjectStore.setState({ current: data });
  await show();
  await click(rowNamed("captions"));
  await act(async () => {});
  // The box is on the edit that's open, and its tag says so. The line that names it is for screen readers.
  expect(aimLine()).toBe("Revising “captions” at 0:00");
  expect(boxTag()).toBe("Edit at 0:00");
  await act(async () => useUiStore.getState().setAgentDraft("Make the captions smaller"));
  // Esc closes the edit, but the message is still about the captions: its tag stays, and nothing offers to move it.
  await press("Escape");
  expect(editPanel()).toBeNull();
  expect(aimLine()).toBe("Revising “captions” at 0:00");
  expect(boxTag()).toBe("Edit at 0:00");
  expect(container.querySelector(".simple-target button")).toBeNull();
  expect(useUiStore.getState().agentContext).toMatchObject({ changeId: "chg_approved_2", editIndex: 1 });
  // The × on the tag parks the unfinished revision with its edit and starts a clean new conversation.
  await act(async () => composer.props!.onClearTarget!());
  expect(boxNow()).toEqual(["", null, JSON.stringify([PRJ, null])]);
  expect(aimLine()).toBeNull();
  expect(boxTag()).toBeUndefined();
  // Typing a new edit there stays aimed at a new edit even when another edit opens, while the parked revision stays with captions.
  await act(async () => useUiStore.getState().setAgentDraft("Start fresh"));
  await click(rowNamed("wrap"));
  await act(async () => {});
  expect(aimLine()).toBe("Starting a new edit");
  expect(container.querySelector(".simple-target button")).toBeNull();
  expect(boxNow()).toEqual(["Start fresh", null, JSON.stringify([PRJ, null])]);
  expect(editPanel()).not.toBeNull();
});

it("puts the tag taken off an empty box back on ⌘Z, until the box is aimed again or written in", async () => {
  appliedEdits();
  data = { ...data, tasks: data.tasks.map(t => t.state === "waiting_for_user" ? { ...t, state: "done" as const, question: null } : t) };
  useProjectStore.setState({ current: data });
  await show();
  await click(rowNamed("wrap"));
  await act(async () => {});
  expect(boxTag()).toBe("Edit at 0:11");
  const aimedThere = boxNow();
  // Backspace in the empty box takes the tag off: a new edit, with the edit still open.
  await act(async () => composer.props!.onClearTarget!());
  expect(boxTag()).toBeUndefined();
  expect(editPanel()).not.toBeNull();
  // ⌘Z puts the box back on the edit, as it was.
  let restored = false;
  await act(async () => { restored = composer.props!.onRestoreTarget!(); });
  expect(restored).toBe(true);
  expect(boxTag()).toBe("Edit at 0:11");
  expect(boxNow()).toEqual(aimedThere);
  expect(Object.keys(useUiStore.getState().savedDrafts)).toEqual([]);
  // Only once: a second ⌘Z has nothing to put back.
  await act(async () => { restored = composer.props!.onRestoreTarget!(); });
  expect(restored).toBe(false);
  // Words written before the tag came off keep their own ⌘Z too, also once the editor has deleted them: it brings the
  // words back, and never puts the tag back in their place.
  await act(async () => useUiStore.getState().setAgentDraft("Tighter"));
  await act(async () => composer.props!.onClearTarget!());
  expect(boxTag()).toBeUndefined();
  await act(async () => useUiStore.getState().setAgentDraft(""));
  await act(async () => { restored = composer.props!.onRestoreTarget!(); });
  expect(restored).toBe(false);
  expect(boxTag()).toBeUndefined();
  // Words typed since the tag came off are the message: ⌘Z is theirs.
  await act(async () => composer.props!.onClearTarget!());
  await act(async () => useUiStore.getState().setAgentDraft("Bigger"));
  await act(async () => useUiStore.getState().setAgentDraft(""));
  await act(async () => { restored = composer.props!.onRestoreTarget!(); });
  expect(restored).toBe(false);
  expect(boxTag()).toBeUndefined();
});

it("keeps the revising bar off for an open dialogue call after clearing it and sending a message", async () => {
  runningPass();
  idle();
  await show();
  await act(async () => {});
  const newEdit = JSON.stringify([PRJ, null]);
  const firstCall = passRows()[0]!;
  await click(firstCall);
  await act(async () => {});
  expect(boxTag()).toBe("Cut at 0:02");
  await act(async () => composer.props!.onClearTarget!());
  expect(boxTag()).toBeUndefined();
  await act(async () => useUiStore.getState().setAgentDraft("Add background music"));
  await act(async () => {
    useUiStore.getState().clearSentDraft(newEdit, { agentDraft: "Add background music", agentContext: "whole" });
    composer.props!.onSent!();
  });
  expect(boxTag()).toBeUndefined();
  expect(useUiStore.getState().draftOwner).toBe(newEdit);
  // Clicking another cut brings the Revising bar back for that cut.
  await click(passRows()[1]!);
  await act(async () => {});
  expect(boxTag()).toBe("Cut at 0:06");
});

it("keeps the revising bar off in the three-column layout after clearing and sending, until another edit is clicked", async () => {
  appliedEdits();
  data = { ...data, tasks: data.tasks.map(t => t.state === "waiting_for_user" ? { ...t, state: "done" as const, question: null } : t) };
  useProjectStore.setState({ current: data });
  await showFolded();
  await act(async () => {});
  const newEdit = JSON.stringify([PRJ, null]);
  await click(columnRows("Needs review").find(row => columnWords(row) === "wrap")!);
  await act(async () => {});
  expect(boxTag()).toBe("Edit at 0:11");
  // Remove Revising bar, type and send a new message: the bar stays gone.
  await act(async () => composer.props!.onClearTarget!());
  expect(boxTag()).toBeUndefined();
  await act(async () => useUiStore.getState().setAgentDraft("Add a smooth fade at the end"));
  await act(async () => {
    useUiStore.getState().clearSentDraft(newEdit, { agentDraft: "Add a smooth fade at the end", agentContext: "whole" });
    composer.props!.onSent!();
  });
  expect(boxTag()).toBeUndefined();
  expect(useUiStore.getState().draftOwner).toBe(newEdit);
  // Clicking the same row again (or another edit row) brings the Revising bar back.
  await click(columnRows("Needs review").find(row => columnWords(row) === "wrap")!);
  await act(async () => {});
  expect(boxTag()).toBe("Edit at 0:11");
});

it("keeps the box where it was while the editor speaks into it, and follows what opened once the message is sent", async () => {
  appliedEdits();
  // Scarlet hasn't asked anything, so with nothing open the box starts a new edit.
  data = { ...data, tasks: data.tasks.map(t => t.state === "waiting_for_user" ? { ...t, state: "done" as const, question: null } : t) };
  useProjectStore.setState({ current: data });
  await show();
  const newEdit = JSON.stringify([PRJ, null]);
  expect([boxTag(), useUiStore.getState().draftOwner]).toEqual([undefined, newEdit]);
  // The editor starts talking, with nothing typed. Scarlet asks a question while they speak. Aiming the box at it would
  // build the box again, dropping the recording, or send the rest of what they say as the answer.
  await act(async () => useUiStore.getState().setSpeaking(true));
  const base = data.tasks.find(t => t.kind !== "transcribe")!;
  const now = new Date().toISOString();
  await event(d => ({ ...d, tasks: [...d.tasks, { ...base, id: "task_asking", state: "waiting_for_user" as const, createdAt: now, startedAt: now,
    finishedAt: undefined, summary: null, changeIds: [], question: "Smaller by how much?", context: { changeId: "chg_approved_2", message: "Carry on" } }] }));
  expect(threadWith("chg_approved_2").question?.id).toBe("task_asking");
  expect([boxTag(), useUiStore.getState().draftOwner]).toEqual([undefined, newEdit]);
  expect(aimLine()).toBe("Starting a new edit");
  // Opening an edit while they speak leaves it there too, as it does a message being typed.
  await click(editRows()[1]!);
  await act(async () => {});
  expect(editPanel()).not.toBeNull();
  expect([boxTag(), useUiStore.getState().draftOwner]).toEqual([undefined, newEdit]);
  // Once what they said has gone out, or was dropped, the box follows what's open: the edit.
  await act(async () => useUiStore.getState().setSpeaking(false));
  expect(boxTag()).toBe("Edit at 0:00");
  expect(useUiStore.getState().draftOwner).toBe(JSON.stringify([PRJ, threadWith("chg_approved_2").id]));
  // Spoken again with the edit open, the box stays on the edit when it closes, and goes to the question after.
  await act(async () => useUiStore.getState().setSpeaking(true));
  await press("Escape");
  expect(editPanel()).toBeNull();
  expect(boxTag()).toBe("Edit at 0:00");
  await act(async () => useUiStore.getState().setSpeaking(false));
  expect(boxTag()).toBe("Answer");
});

it("leaves a spoken message where it was said: the tag's × and words typed and sent meanwhile wait until it is out", async () => {
  appliedEdits();
  // Scarlet hasn't asked anything, so with nothing open the box starts a new edit.
  data = { ...data, tasks: data.tasks.map(t => t.state === "waiting_for_user" ? { ...t, state: "done" as const, question: null } : t) };
  useProjectStore.setState({ current: data });
  await show();
  const onEdit = JSON.stringify([PRJ, threadWith("chg_approved_2").id]), newEdit = JSON.stringify([PRJ, null]);
  await click(rowNamed("captions"));
  await act(async () => {});
  expect([boxTag(), useUiStore.getState().draftOwner]).toEqual(["Edit at 0:00", onEdit]);
  // The editor speaks into the box about the edit, and closes it meanwhile. The box stays on the edit.
  await act(async () => useUiStore.getState().setSpeaking(true));
  await press("Escape");
  expect(editPanel()).toBeNull();
  expect([boxTag(), useUiStore.getState().draftOwner]).toEqual(["Edit at 0:00", onEdit]);
  // The tag's × can't take the box elsewhere: building the box again would drop the recording.
  expect(aimLine()).toBe("Revising “captions” at 0:00");
  await act(async () => composer.props!.onClearTarget!());
  expect([boxTag(), useUiStore.getState().draftOwner]).toEqual(["Edit at 0:00", onEdit]);
  // Words typed and sent while it records don't free the box: the recording is still in it.
  await act(async () => composer.props!.onSent!());
  expect([boxTag(), useUiStore.getState().draftOwner]).toEqual(["Edit at 0:00", onEdit]);
  // Once the spoken message is out, the box follows the chat: nothing is open or asked, so it starts a new edit.
  await act(async () => useUiStore.getState().setSpeaking(false));
  expect([boxTag(), useUiStore.getState().draftOwner, useUiStore.getState().agentContext]).toEqual([undefined, newEdit, null]);
  expect(aimLine()).toBeNull();
});

it("takes the box off a suggestion when its card closes after Revise, as off a cut or an edit", async () => {
  vi.spyOn(api, "timeline").mockImplementation(async (_, version = "head") => ({ timeline: { ...data.timeline!, version } }));
  await show();
  // Scarlet's question waits, so with nothing open the box answers it.
  expect(boxTag()).toBe("Answer");
  await click(suggestion("chg_ready"));
  await act(async () => {});
  // Revise (R) aims the box at the suggestion on the card. That is what's open, so the line naming it is for screen readers.
  await press("r");
  expect([boxTag(), useUiStore.getState().agentContext]).toMatchObject(["Whole edit", { changeId: "chg_ready", label: "Suggestion" }]);
  expect(aimLine()).toBe("Revising this suggestion");
  // Esc closes the card, and the empty box goes back to Scarlet's question.
  await press("Escape");
  expect(container.querySelector('[aria-label="Suggestion"]')).toBeNull();
  expect([boxTag(), useUiStore.getState().agentContext]).toEqual(["Answer", null]);
  // A message written to the suggestion stays aimed at it when the card closes.
  await click(suggestion("chg_ready"));
  await act(async () => {});
  await press("r");
  await act(async () => useUiStore.getState().setAgentDraft("Make it shorter"));
  await press("Escape");
  expect(container.querySelector('[aria-label="Suggestion"]')).toBeNull();
  expect([boxTag(), useUiStore.getState().agentContext]).toMatchObject(["Whole edit", { changeId: "chg_ready", label: "Suggestion" }]);
  expect(aimLine()).toBe("Revising this suggestion");
});

it("lets a box that holds only a space follow the edit that opens, as an empty box does", async () => {
  appliedEdits();
  await show();
  await click(rowNamed("captions"));
  await act(async () => {});
  expect(boxTag()).toBe("Edit at 0:00");
  // Space landed in the box. Nothing is written, so there is no message to keep aimed at the captions.
  await act(async () => useUiStore.getState().setAgentDraft(" "));
  await click(rowNamed("wrap"));
  await act(async () => {});
  expect(openTitle()).toBe("wrap");
  // The box is on the edit that's open now: its tag says so, and no line offers to move anything.
  expect(boxTag()).toBe("Edit at 0:11");
  expect(useUiStore.getState().agentContext).toMatchObject({ changeId: "chg_approved_2", editIndex: 2 });
  expect(aimLine()).toBe("Revising “wrap” at 0:11");
});

it("keeps the message box on an edit that's opened again while it's open", async () => {
  appliedEdits();
  await show();
  await openWaiting();
  await act(async () => {});
  const aimed = aimLine();
  expect(aimed).toContain("Revising “wrap”");
  expect(boxTag()).toBe("Edit at 0:11");
  // Its own row pressed again, as a press on its dot on the timeline is: the edit stays open and the box stays on it.
  await click(editsColumn().querySelector('.simple-pass-list > li > button[aria-current="true"]')!);
  await act(async () => {});
  expect(editPanel()).not.toBeNull();
  expect(aimLine()).toEqual(aimed);
  expect(useUiStore.getState().agentContext).toMatchObject({ changeId: "chg_approved_2", editIndex: 2 });
  expect(boxTag()).toBe("Edit at 0:11");
});

/**
 * An earlier part of the waiting pass's own request applied an edit Scarlet flagged, so the request's "N need you"
 * counts it with the pass's calls, while Scarlet still works on the pass too. It sits after the last staged cut.
 */
const flaggedPart = () => {
  const part = { ...data.changes.find(c => c.id === "chg_approved_2")!, id: "chg_part", taskId: "task_done", threadId: undefined, noteIds: [],
    timelineEdits: [{ label: "wrap", range: { start: 13, end: 16 }, check: CHECK, summary: SUMMARY }] };
  data = { ...data, changes: [...data.changes, part], tasks: data.tasks.map(t => t.id === "task_done" ? { ...t, changeIds: [...t.changeIds, part.id] } : t) };
  useProjectStore.setState({ current: data });
  const request = threadWith("chg_ready").id;
  vi.spyOn(api, "threadEdits").mockImplementation(async (_project, threadId) => ({ version: useProjectStore.getState().current!.project.head!,
    edits: threadId !== request ? [] : [{ changeId: "chg_part", spot: 0, label: "wrap", range: { start: 13, end: 16 }, previous: [], check: CHECK, summary: SUMMARY }] }));
};
const needYou = () => waitingCount();

it("opens the request's flagged edit after its last call, where need you still counts it", async ({ onTestFinished }) => {
  const { save } = runningPass();
  flaggedPart();
  await show();
  await act(async () => {});
  // Three calls and one flagged edit wait. "4 need you" opens the first of them, a call.
  expect(needYou()).toBe("4 need you");
  await reviewCalls();
  // Check all four decisions before the first row's brief stay ends, even when rendering each press is slow.
  vi.useFakeTimers();
  onTestFinished(() => { vi.useRealTimers(); });
  await press("k");
  await press("k");
  expect([call().querySelector(".edit-card-count")?.textContent, needYou()]).toEqual(["Cut 0:11", "2 need you"]);
  // The last call schedules the pass, since Scarlet is still on it. The flagged edit still waits, so it opens in the
  // call's place: the card doesn't close on "1 needs you".
  await press("k");
  await act(async () => {});
  expect(save).toHaveBeenLastCalledWith("chg_ready", expect.objectContaining({ applyWhenDone: true }));
  expect(container.querySelector('[aria-label="Call"]')).toBeNull();
  // Its card opens without a counter, and the box names it by its time, as its line in the chat does.
  expect([editPanel()?.querySelector(".edit-card-title")?.textContent, cardCount(), needYou()]).toEqual([CHECK, undefined, "1 needs you"]);
  expect(boxTag()).toBe("Edit at 0:13");
  // Kept, nothing of the request waits and the card closes, while every call and the flagged edit stay in Needs review marked Kept.
  await press("k");
  expect([editPanel(), needYou()]).toEqual([null, null]);
  expect(passRows().map(r => [r.classList.contains("is-decided"), rowDetail(r)]))
    .toEqual([[true, "Kept"], [true, "Kept"], [true, "Kept"], [true, "Kept"]]);
});

it("keeps the names of a call and a flagged edit, their times, when another call arrives before the edit", async () => {
  runningPass();
  flaggedPart();
  // Scarlet has asked about two of the three staged cuts so far.
  const asked = (n: number) => askAll(STAGED).slice(0, n).map((a, i) => ({ ...a, askOrder: i + 1 }));
  data = { ...data, changes: data.changes.map(c => c.id === "chg_ready" ? { ...c, cutAssessments: asked(2) } : c) };
  useProjectStore.setState({ current: data });
  await show();
  await act(async () => {});
  const rows = () => passRows().map(r => columnWords(r));
  const marks = markStates;
  expect([rows(), marks()]).toEqual([["A clean retake.", "Breath before the price.", "wrap"], ["check", "check", "check"]]);
  // It asks about the third. Each is named by its time, so nothing already shown is renamed under the editor.
  await event(d => ({ ...d, changes: d.changes.map(c => c.id === "chg_ready" ? { ...c, cutAssessments: asked(3) } : c) }));
  // The list goes by time, so the new call sits in its place before the edit.
  expect([needYou(), rows()]).toEqual(["4 need you", ["A clean retake.", "Breath before the price.", "Repeated aside.", "wrap"]]);
  expect(marks()).toEqual(["check", "check", "check", "check"]);
  // Hovered, each shows the cut or edit's title instead of "Cut at … needs you".
  const strip = () => { const el = container.querySelector<HTMLElement>(".simple-timeline-hover")!; el.getBoundingClientRect = () => ({ left: 0, width: 1000 }) as DOMRect; return el; };
  const tip = async (n: number) => {
    const dot = [...container.querySelectorAll<HTMLElement>(".simple-timeline-mark")][n]!;
    await act(async () => { strip().dispatchEvent(new PointerEvent("pointermove", { bubbles: true, pointerId: 1, clientX: parseFloat(dot.style.left) * 10 })); });
    return container.querySelector(".simple-timeline-need")?.textContent;
  };
  expect([await tip(1), await tip(2), await tip(3)]).toEqual(["Breath before the price.", "Repeated aside.", "wrap"]);
  // Opened again, the project shows the same dots.
  await act(async () => root.unmount());
  root = createRoot(container);
  await show();
  await act(async () => {});
  expect(marks()).toEqual(["check", "check", "check", "check"]);
});

it("prefers a waiting cut's short summary over its longer reason in the timeline hover preview", async () => {
  runningPass();
  data = {
    ...data,
    changes: data.changes.map(c => c.id === "chg_ready" ? {
      ...c,
      cutAssessments: askAll(STAGED).map((a, i) => i === 1
        ? { ...a, summary: "Removed “I’m going to try one more intro”", reason: "Longer explanation of why this cut needs a look." }
        : a),
    } : c),
  };
  useProjectStore.setState({ current: data });
  await show();
  await act(async () => {});
  const strip = container.querySelector<HTMLElement>(".simple-timeline-hover")!;
  strip.getBoundingClientRect = () => ({ left: 0, width: 1000 }) as DOMRect;
  const dot = [...container.querySelectorAll<HTMLElement>(".simple-timeline-mark")][1]!;
  await act(async () => { strip.dispatchEvent(new PointerEvent("pointermove", { bubbles: true, pointerId: 1, clientX: parseFloat(dot.style.left) * 10 })); });
  expect(container.querySelector(".simple-timeline-need")?.textContent).toBe("Removed “I’m going to try one more intro”");
});

it("leaves the flagged edit open and playing when the last call applies the pass under it", async () => {
  finishedPass();
  flaggedPart();
  let applied!: () => void;
  const approve = vi.fn(() => new Promise(resolve => { applied = () => resolve({ outcome: "applied" }); }));
  useProjectStore.setState({ approve: approve as never });
  await show();
  await act(async () => {});
  await reviewCalls();
  await press("k");
  await press("k");
  // The pass has finished, so its last call applies it. The flagged edit opens at once, while the pass applies.
  await press("k");
  await act(async () => {});
  expect(approve).toHaveBeenCalledWith("chg_ready", undefined, []);
  expect([editPanel()?.querySelector(".edit-card-title")?.textContent, cardCount()]).toEqual([CHECK, undefined]);
  // Applied, the edit is still open and nothing pauses it.
  const pause = vi.spyOn(player, "pause");
  await act(async () => applied());
  expect(pause).not.toHaveBeenCalled();
  expect(editPanel()?.querySelector(".edit-card-title")?.textContent).toBe(CHECK);
  expect(editPanel()?.querySelector(".edit-card-title")?.getAttribute("title")).toContain(SUMMARY);
});

it("keeps an open call in place when the engine publishes an earlier cut and backfills its order", async () => {
  runningPass();
  const [early, , later] = askAll(STAGED);
  const update = (cutAssessments: NonNullable<ProjectData["changes"][number]["cutAssessments"]>) =>
    event(d => ({ ...d, changes: d.changes.map(c => c.id === "chg_ready" ? { ...c, cutAssessments } : c) }));
  await update([later!]);
  await showFolded();
  await reviewCalls();
  const first = passRows()[0], card = call();
  expect([rowTime(first), columnWords(first!), rowDetail(first)]).toEqual(["0:11", later!.reason, "Cut"]);
  await update([{ ...early!, askOrder: 2 }, { ...later!, askOrder: 1 }]);
  // The earlier cut takes its place in time before it; the open call keeps its row and its name.
  expect(passRows().map(r => [rowTime(r), columnWords(r)])).toEqual([["0:02", early!.reason], ["0:11", later!.reason]]);
  expect(passRows()[1]).toBe(first);
  expect(call()).toBe(card);
  expect(card.querySelector(".edit-card-count")?.textContent).toBe("Cut 0:11");
});

it("hands the editor the cuts a pass never checked beside its asks, in timeline order", async () => {
  finishedPass();
  // Scarlet asked about the cuts at 0:06 and 0:11 and stopped before it checked the one at 0:02.
  data = { ...data, changes: data.changes.map(c => c.id === "chg_ready" ? { ...c, cutAssessments: askAll(STAGED).slice(1).map((a, i) => ({ ...a, askOrder: i + 1 })) } : c) };
  useProjectStore.setState({ current: data });
  await show();
  await act(async () => {});
  // The cut no one checked is the editor's call now, beside the two asks: the list and the timeline have it in its
  // place in time.
  expect(passRows().map(r => [rowTime(r), columnWords(r)]))
    .toEqual([["0:02", STAGED[0]!.reason], ["0:06", STAGED[1]!.reason], ["0:11", STAGED[2]!.reason]]);
  expect(markStates()).toEqual(["check", "check", "check"]);
  await click(passRow(STAGED[0]!.reason));
  expect([call().querySelector(".edit-card-count")?.textContent, call().querySelector(".edit-card-title")?.textContent?.startsWith("Not checked yet.")]).toEqual(["Cut 0:02", true]);
});

it("shows Scarlet's recheck of an approved cut under that call, with why and none of the earlier replies", async () => {
  finishedPass();
  data = { ...data, changes: data.changes.map(c => c.id === "chg_ready" ? { ...c, cutReasons: STAGED.map(r => ({ start: r.start, end: r.end, reason: r.reason })) } : c) };
  useProjectStore.setState({ current: data });
  await show();
  await act(async () => {});
  const at = (ms: number) => new Date(Date.now() + ms).toISOString();
  // The editor asked to keep the third cut, and that saved the pass again. Then their approval found the first cut's
  // footage changed, so Scarlet sent that one back to itself (2026-11-14: it chained under "keep" with every reply).
  const keep = callRequest("task_keep", 2, { kind: "revise" as const, state: "done" as const, createdAt: at(-60_000), startedAt: at(-60_000), finishedAt: at(-30_000),
    changeIds: ["chg_ready"], instruction: "keep", reply: "Kept the original delivery.", context: { ...callRequest("x", 2, {}).context, message: "keep" } });
  const recheck = callRequest("task_recheck", 0, { kind: "revise" as const, state: "running" as const, createdAt: at(0), startedAt: at(0),
    createdBy: { type: "scarlet" as const, name: "Scarlet" }, cutConflict: { version: "v_head", approved: true as const },
    instruction: "The editor approved this cut. The passage changed before it could apply.", context: { ...callRequest("x", 0, {}).context, message: "Recheck this cut" } });
  await event(d => ({ ...d, tasks: [...d.tasks, keep, recheck] }));
  const under = container.querySelector<HTMLElement>('.unit[data-run="task_recheck"]');
  expect(under).not.toBeNull();
  expect(under!.parentElement?.closest('[data-run="task_keep"]')).toBeNull();
  // Scarlet's reason appears once on its own recheck run, without earlier replies, and the call's Working row notes Rechecking….
  expect(under!.textContent!.split("The footage changed after you kept it.").length - 1).toBe(1);
  expect(under!.textContent).not.toMatch(/keep|Kept the original delivery|The video changed|Recheck this cut/);
  await showPart("Working");
  const row = columnRows("Working").find(r => columnWords(r) === STAGED[0]!.reason)!;
  expect(row.closest("li")?.dataset.working).toBe("busy");
});

it("keeps a request about one cut in the conversation while it waits for a transcript, with or without its cut revised", async () => {
  finishedPass();
  await show();
  await act(async () => {});
  // The request ended without a transcript it waited for, having said nothing and saved nothing.
  const waited = data.media.find(m => m.kind === "audio" && !m.transcriptId)!;
  const now = new Date().toISOString();
  await event(d => ({ ...d, tasks: [...d.tasks, callRequest("task_about", 0, { kind: "revise" as const, state: "done" as const, startedAt: now, finishedAt: now, needsTranscripts: [waited.id] })] }));
  // Waiting for a transcript is stopped early: its call keeps its row with an interruption indicator, and its conversation run
  // says what it needs with its one action (Transcribe, not Paused).
  const about = () => container.querySelector<HTMLElement>('.unit[data-run="task_about"]');
  const stands = () => [columnWords(passRow(STAGED[0]!.reason)),
    about()?.querySelector(".unit-msg .unit-state")?.textContent, about()?.querySelector(".run-wait button")?.textContent];
  expect(stands()).toEqual([STAGED[0]!.reason, "Needs transcript", "Transcribe"]);
  // Waiting with the cut already revised: the pass comes back with it, and the request is still there to finish.
  await event(d => ({ ...d, tasks: d.tasks.map(t => t.id === "task_about" ? { ...t, changeIds: ["chg_revised"] } : t),
    changes: [...d.changes.map(c => c.id === "chg_ready" ? { ...c, state: "rejected" as const, replacedBy: "chg_revised" } : c),
      { ...d.changes.find(c => c.id === "chg_ready")!, id: "chg_revised", taskId: "task_about", createdAt: new Date().toISOString() }] }));
  expect(stands()).toEqual([STAGED[0]!.reason, "Needs transcript", "Transcribe"]);
});

it("keeps the way to finish a request about one cut that is paused for a transcript, through later requests in the pass", async () => {
  finishedPass();
  data = { ...data, changes: data.changes.map(c => c.id === "chg_ready" ? { ...c, cutReasons: STAGED.map(r => ({ start: r.start, end: r.end, reason: r.reason })) } : c) };
  const continueWhenReady = vi.fn().mockResolvedValue(undefined);
  useProjectStore.setState({ current: data, continueWhenReady });
  await show();
  await act(async () => {});
  const waited = data.media.find(m => m.kind === "audio" && !m.transcriptId)!;
  const at = (ms: number) => new Date(Date.now() + ms).toISOString();
  await event(d => ({ ...d, tasks: [...d.tasks, callRequest("task_about", 0, { kind: "revise" as const, state: "done" as const, startedAt: at(0), finishedAt: at(0), needsTranscripts: [waited.id] })] }));
  const action = () => container.querySelector<HTMLElement>('.unit[data-run="task_about"] .run-wait button');
  expect(action()?.textContent).toBe("Transcribe");
  // The editor asks about another call. While Scarlet has that one, this one has no action, as with Resume.
  await event(d => ({ ...d, tasks: [...d.tasks, callRequest("task_other", 1, { kind: "revise" as const, state: "running" as const, createdAt: at(1000), startedAt: at(1000) })] }));
  expect(action()).toBeNull();
  // That one ended. This one is no longer the last thing asked in the pass, and can still be finished.
  await event(d => ({ ...d, tasks: d.tasks.map(t => t.id === "task_other" ? { ...t, state: "cancelled" as const, finishedAt: at(2000) } : t) }));
  expect(action()?.textContent).toBe("Transcribe");
  await click(action()!);
  expect(continueWhenReady).toHaveBeenCalledWith("task_about", true);
});

it.each(["request", "task model"])("shows why playback could not be checked by the %s, until a later check clears it", async by => {
  finishedPass();
  const warning = "Scarlet couldn’t check playback at every join. No transcription is set up to read the edit back.";
  const receipt = { version: "v2", checkedAt: "2026-12-01T08:00:00Z", remaining: 0, noFindings: false, unavailable: [warning], returns: 0 };
  const owner = data.tasks.find(t => t.id === "task_done")!;
  data = { ...data, tasks: data.tasks.map(t => t === owner
    ? { ...t, reply: "Saved a tighter first cut.", repeatAudit: by === "request" ? receipt : undefined } : t),
    handOffs: by === "request" ? [] : [{ ...owner, id: "helper", kind: "hand_off", context: { checksTaskId: owner.id }, repeatAudit: receipt }] };
  useProjectStore.setState({ current: data });
  await show();
  const unit = container.querySelector<HTMLElement>('.unit[data-run="task_done"]')!;
  expect([...unit.querySelectorAll(".req-say.is-note")].map(row => row.textContent)).toEqual([warning]);
  expect(unit.textContent).toContain("Saved a tighter first cut.");
  expect(buttonIn(unit, "Retry")).toBeFalsy();
  await event(d => ({ ...d, tasks: d.tasks.map(t => t.id === "task_done" ? { ...t, repeatAudit: { ...receipt, checkedAt: "2026-12-01T08:05:00Z", noFindings: true, unavailable: [] } } : t) }));
  expect(unit.textContent).not.toContain(warning);
});

it("keeps a pass finished when its closing check couldn't run, with Retry after the line that says so", async () => {
  finishedPass();
  data = { ...data, tasks: data.tasks.map(t => t.id === "task_done"
    ? { ...t, reply: "Saved a tighter first cut.", repeatAudit: { version: "v2", returns: 1, failed: "unexpected status 401 Unauthorized" } } : t) };
  const retryTask = vi.fn().mockResolvedValue(undefined);
  useProjectStore.setState({ current: data, retryTask });
  await show();
  await act(async () => {});
  const unit = container.querySelector<HTMLElement>('.unit[data-run="task_done"]')!;
  expect(unit.querySelector(".unit-msg .unit-state")?.textContent ?? "").not.toBe("Couldn’t finish");
  const line = [...unit.querySelectorAll(".req-say.is-note")].find(p => p.textContent?.startsWith("The closing check for repeats didn’t run."))!;
  expect(line.textContent).toBe("The closing check for repeats didn’t run.Retry");
  await click(buttonIn(line as HTMLElement, "Retry")!);
  expect(retryTask).toHaveBeenCalledWith("task_done", { agent: "claude", model: "opus" });
});

it("says Scarlet's note on a revised cut once, on its call's row, when the revision stopped after saving the cut", async () => {
  finishedPass();
  data = { ...data, changes: data.changes.map(c => c.id === "chg_ready" ? { ...c, cutReasons: STAGED.map(r => ({ start: r.start, end: r.end, reason: r.reason })) } : c) };
  useProjectStore.setState({ current: data, retryTask: vi.fn().mockResolvedValue(undefined) });
  await show();
  await act(async () => {});
  const now = new Date().toISOString();
  // The editor sends the first call back. Scarlet saves the revised cut, and the editor stops the request before it ends.
  await event(d => ({ ...d, tasks: [...d.tasks, callRequest("task_about", 0, { kind: "revise" as const, state: "running" as const, startedAt: now })] }));
  await revisedCut("task_about", "chg_ready", 0, { start: 2.2, end: 3 }, "A cleaner retake, from its first word.");
  await event(d => ({ ...d, tasks: d.tasks.map(t => t.id === "task_about" ? { ...t, state: "cancelled" as const, finishedAt: new Date().toISOString() } : t) }));
  const about = () => container.querySelector<HTMLElement>('.unit[data-run="task_about"]')!;
  // Its call row has the revised cut and Scarlet's note on it; the stopped conversation run shows its status, saved cut summary, and Resume.
  expect(columnWords(passRow("A cleaner retake, from its first word."))).toBe("A cleaner retake, from its first word.");
  expect([about().querySelector(".unit-msg .unit-state")?.textContent, ...[...about().querySelectorAll(".req-row")].map(row => row.textContent)])
    .toEqual(["Stopped", "A cleaner retake, from its first word.", "Resume"]);
});

it("keeps a request about one call that couldn't finish under its cut, whatever call is on that cut, until the pass is applied", async () => {
  finishedPass();
  // The editor approved the second cut, then sent it back with a note.
  data = { ...data, changes: data.changes.map(c => c.id === "chg_ready" ? { ...c, cutReasons: STAGED.map(r => ({ start: r.start, end: r.end, reason: r.reason })),
    cutChoices: [{ index: 1, start: STAGED[1]!.start, end: STAGED[1]!.end, choice: "cut" as const }] } : c) };
  useProjectStore.setState({ current: data });
  await show();
  await act(async () => {});
  const now = new Date().toISOString();
  await event(d => ({ ...d, tasks: [...d.tasks, callRequest("task_about", 1, { kind: "revise" as const, state: "failed" as const, error: "The model refused the request.", startedAt: now, finishedAt: now })] }));
  const about = () => container.querySelector<HTMLElement>('.unit[data-run="task_about"]');
  /** What the call row says, its label, where the failed revision stands, and its one action. */
  const stands = () => [rowDetail(passRow(STAGED[1]!.reason)), columnWords(passRow(STAGED[1]!.reason)),
    about()?.querySelector(".unit-msg .unit-state")?.textContent, about() && buttonIn(about()!, "Retry")?.textContent];
  // The revision couldn't finish, so the cut is as the editor approved it. The request doesn't leave with the call that
  // was already on the cut: its conversation says it couldn't finish with Retry.
  expect(stands()).toEqual(["Kept", STAGED[1]!.reason, "Couldn’t finish", "Retry"]);
  // A call made since leaves it there too: nothing says which call came after the request.
  await click(passRow(STAGED[1]!.reason));
  expect(call().querySelector(".edit-card-count")?.textContent).toBe("Cut 0:06");
  await press("x");
  await act(async () => {});
  expect(stands()).toEqual(["Skipped", STAGED[1]!.reason, "Couldn’t finish", "Retry"]);
  // The pass is applied: every call is made, and the request leaves with them.
  await event(d => ({ ...d, changes: d.changes.map(c => c.id === "chg_ready" ? { ...c, state: "approved" as const, appliedVersion: c.toVersion } : c) }));
  await act(async () => {});
  expect(container.querySelector('[data-run="task_about"]')).toBeNull();
  expect(container.querySelector(".simple-thread")!.textContent).not.toContain("Start it later.");
});

it("reads a cut that one revision saved twice as revised once, from the cut the editor sent back", async () => {
  finishedPass();
  data = { ...data, changes: data.changes.map(c => c.id === "chg_ready" ? { ...c, cutReasons: STAGED.map(r => ({ start: r.start, end: r.end, reason: r.reason })) } : c) };
  useProjectStore.setState({ current: data });
  await show();
  await act(async () => {});
  const at = (ms: number) => new Date(Date.now() + ms).toISOString();
  // The second call is sent back from its card.
  await event(d => ({ ...d, tasks: [...d.tasks, callRequest("task_revise", 1, { kind: "revise" as const, state: "running" as const, createdAt: at(0), startedAt: at(0) })],
    changes: d.changes.map(c => c.id === "chg_ready" ? { ...c, state: "revising" as const } : c) }));
  // Scarlet saves the cut, looks again and saves it a second time in the same run. The engine puts the first attempt
  // away as replaced by the second, so one pass waits.
  await revisedCut("task_revise", "chg_ready", 1, { start: 6.2, end: 7 }, "Starts after the breath.");
  const first = useProjectStore.getState().current!.changes.find(c => c.id === "chg_revised")!;
  const second = { ...first, id: "chg_again", toVersion: "ver_again", createdAt: at(1000),
    cutReasons: first.cutReasons!.map((r, i) => i === 1 ? { start: 6.4, end: 7, reason: "Starts on the next word." } : r),
    cutAssessments: first.cutAssessments!.map(a => a.index === 1 ? { ...a, start: 6.4, end: 7, reason: "Starts on the next word." } : a) };
  await event(d => ({ ...d, changes: [...d.changes.map(c => c.id === "chg_revised" ? { ...c, state: "rejected" as const, rejectedFrom: "ready" as const, replacedBy: "chg_again" } : c), second],
    tasks: d.tasks.map(t => t.id === "task_revise" ? { ...t, state: "done" as const, finishedAt: at(2000), changeIds: ["chg_revised", "chg_again"] } : t) }));
  await act(async () => {});
  // The editor sent it back once. Its row says v2, and its card gives the cut they sent back as the earlier version,
  // not Scarlet's own first attempt (2026-11-09: v3, with that attempt as v2).
  const row = passRow("Starts on the next word.");
  expect(row.querySelector(".simple-pass-label > small.edit-version")?.textContent).toBe("v2");
  await click(row);
  const version = call().querySelector(".edit-version");
  expect([version?.textContent, version?.getAttribute("title")]).toEqual(["v2", `v1: ${STAGED[1]!.reason}\nYou: “Start it later.”`]);
});

it("asks the engine for a request's edits once", async () => {
  const asked = markers();
  await show();
  await act(async () => {});
  const times = new Map<string, number>();
  for (const [, threadId] of asked.mock.calls) times.set(threadId, (times.get(threadId) ?? 0) + 1);
  expect([...times.values()].filter(n => n > 1)).toEqual([]);
});

/** What was scrolled into view while `during` ran. */
const scrolledIntoView = async (during: (scrolled: Element[]) => Promise<void>) => {
  const scrolled: Element[] = [];
  const scroll = Object.getOwnPropertyDescriptor(Element.prototype, "scrollIntoView");
  Element.prototype.scrollIntoView = function (this: Element) { scrolled.push(this); };
  try { await during(scrolled); } finally {
    if (scroll) Object.defineProperty(Element.prototype, "scrollIntoView", scroll);
    else delete (Element.prototype as { scrollIntoView?: unknown }).scrollIntoView;
  }
};

it("keeps the open cut's row in view while the arrows step through a pass's list", async () => {
  flagged();
  useProjectStore.setState({ current: data });
  const scrolled: string[] = [];
  const scroll = Object.getOwnPropertyDescriptor(Element.prototype, "scrollIntoView");
  Element.prototype.scrollIntoView = function (this: Element) { scrolled.push(rowTime(this) ?? ""); };
  try {
    await show();
    await act(async () => {});
    await openWaiting();
    expect(scrolled.at(-1)).toBe("3:50");
    await press("ArrowDown");
    expect(passRows().map(r => r.getAttribute("aria-current"))).toEqual([null, "true"]);
    expect(scrolled.at(-1)).toBe("9:58");
  } finally {
    if (scroll) Object.defineProperty(Element.prototype, "scrollIntoView", scroll);
    else delete (Element.prototype as { scrollIntoView?: unknown }).scrollIntoView;
  }
});

it("keeps the selected edit row in view when stepping with Keep and doesn't let change.updated yank the chat to the bottom", async () => {
  const { lists, earlier } = laterRequest("chg_later", true);
  lists[earlier] = (lists[earlier] as Record<string, unknown>[]).map(e => ({ check: "Check it.", ...e }));
  await scrolledIntoView(async scrolled => {
    await show();
    await act(async () => {});
    const chat = container.querySelector<HTMLElement>(".simple-chat")!;
    Object.defineProperty(chat, "scrollHeight", { configurable: true, value: 1200 });
    Object.defineProperty(chat, "clientHeight", { configurable: true, value: 400 });
    // The chat lays out 1200 px tall, at its bottom.
    await act(async () => { chat.dispatchEvent(new Event("scroll")); });
    const rows = () => columnRows("Needs review");
    await click(rows()[0]!);
    expect(scrolled.at(-1)?.textContent).toContain("music bed");
    // The editor scrolls up to read; the browser fires scroll so the chat stops following the newest message.
    await act(async () => { chat.scrollTop = 120; chat.dispatchEvent(new Event("scroll")); });
    await press("k");
    expect(openTitle()).toBe("captions");
    expect(scrolled.at(-1)?.textContent).toContain("captions");
    // keepEdits bumps the change's updatedAt on the server: that activity update must not yank .simple-chat to scrollHeight.
    const later = new Date(Date.now() + 60_000).toISOString();
    await event(d => ({ ...d, changes: d.changes.map(c => c.id === "chg_approved_2" ? { ...c, updatedAt: later } : c) }));
    expect(chat.scrollTop).toBe(120);
    await press("k");
    expect(openTitle()).toBe("wrap");
    expect(scrolled.at(-1)?.textContent).toContain("wrap");
  });
});

it("keeps the selected pass row in view across Keep in the Priority list", async () => {
  const { lists } = appliedPass(true);
  lists[threadWith("chg_approved_2").id] = [
    { changeId: "chg_approved_2", spot: 0, label: "Cut 1", range: { start: 1, end: 2 }, previous: [], check: CHECK },
    { changeId: "chg_approved_2", spot: 1, label: "Unflagged", range: { start: 3, end: 4 }, previous: [] },
    { changeId: "chg_approved_2", spot: 2, label: "Cut 2", range: { start: 5, end: 6 }, previous: [], check: CHECK },
    { changeId: "chg_approved_2", spot: 3, label: "Cut 3", range: { start: 7, end: 8 }, previous: [], check: CHECK },
  ];
  await scrolledIntoView(async scrolled => {
    await showFolded();
    await act(async () => {});
    const pass = editsColumn();
    await openWaiting();
    expect(scrolled.at(-1)?.textContent).toContain("Cut 1");
    await press("k");
    expect(scrolled.at(-1)?.textContent).toContain("Cut 2");
    expect(pass.querySelector('.simple-pass-list > li > button[aria-current="true"]')?.textContent).toContain("Cut 2");
  });
});

it("doesn't offer Resume on a stopped request that was asked again and finished", async () => {
  const base = data.tasks.find(t => t.id === "task_done")!;
  const stopped = { ...base, id: "task_stopped", kind: "edit" as const, state: "cancelled" as const, instruction: "/dialogue-pass", summary: null, changeIds: [],
    context: { threadId: "task_stopped", message: "/dialogue-pass" }, createdAt: new Date(Date.now() - 60_000).toISOString(), startedAt: new Date(Date.now() - 60_000).toISOString(),
    finishedAt: new Date(Date.now() - 50_000).toISOString() };
  data = { ...data, tasks: [...data.tasks, stopped] };
  useProjectStore.setState({ current: data });
  await show();
  await act(async () => {});
  const unit = () => units().find(u => u.dataset.run === "task_stopped")!;
  expect(buttonIn(unit(), "Resume")).toBeDefined();
  // The same request, asked again and done: picking the stopped one up would do the work twice.
  await act(async () => useProjectStore.setState(s => ({ current: { ...s.current!, tasks: [...s.current!.tasks,
    { ...stopped, id: "task_again", state: "done" as const, context: { threadId: "task_again", message: "/dialogue-pass" }, createdAt: new Date().toISOString(), finishedAt: new Date().toISOString() }] } })));
  expect(unit().textContent).toContain("Stopped");
  expect(buttonIn(unit(), "Resume")).toBeUndefined();
});

it("keeps Resume on a stopped request about one cut when the same words finish on another request's edit", async () => {
  finishedPass();
  await show();
  await act(async () => {});
  const sent = new Date(Date.now() - 60_000).toISOString();
  await event(d => ({ ...d, tasks: [...d.tasks, callRequest("task_about", 0, { kind: "revise" as const, state: "cancelled" as const, createdAt: sent, startedAt: sent, finishedAt: sent })] }));
  const about = () => container.querySelector<HTMLElement>('.unit[data-run="task_about"]')!;
  expect(buttonIn(about(), "Resume")).toBeDefined();
  // The same words, sent later about an edit of another request, and done. That work was on the other edit: this
  // cut's revision was never done, so it can still be picked up.
  const now = new Date().toISOString();
  await event(d => ({ ...d, tasks: [...d.tasks, callRequest("task_elsewhere", 0, { kind: "edit" as const, state: "done" as const, startedAt: now, finishedAt: now,
    context: { threadId: threadWith("chg_approved_2").id, changeId: "chg_approved_2", editIndex: 1, message: "Start it later." } })] }));
  expect(about().querySelector(".unit-msg .unit-state")?.textContent).toBe("Stopped");
  expect(buttonIn(about(), "Resume")).toBeDefined();
});

it("ends a finished dialogue pass on its calls, without Scarlet's closing message under it", async () => {
  finishedPass();
  const closing = "The first dialogue pass is saved: the recording now runs 27:12.\n\n- **Applied:** the mic check.\n- **Staged, not applied:** three cuts.";
  data = { ...data, taskEvents: { ...data.taskEvents, task_done: [...(data.taskEvents.task_done ?? []), { type: "log" as const, at: new Date().toISOString(), text: closing }] } };
  useProjectStore.setState({ current: data });
  await show();
  await act(async () => {});
  // The pass ends on what needs the editor: its calls. Scarlet's closing message isn't under it.
  expect(waitingCount()).toMatch(/^\d+ need you$/);
  expect(passRows().length).toBeGreaterThan(0);
  expect(container.querySelector(".req-report")).toBeNull();
  expect(container.textContent).not.toContain("The first dialogue pass is saved");
});

it("leaves ← and → to the player, and ↑ and ↓ too while a pass has no call to step to", async () => {
  // Scarlet has asked about nothing: every staged cut is its own pick.
  data = { ...data, changes: data.changes.map(c => c.id === "chg_ready" ? { ...c, cutAssessments: [
    { index: 0, start: 0, end: 220, verdict: "cut" as const, reason: "A clean retake." }] } : c) };
  vi.spyOn(api, "cutReview").mockResolvedValue({ review: { cuts: [{ at: 0, removed: { start: 0, end: 1 }, beforeClip: 0 }],
    original: data.timeline!, proposed: data.timeline!, firstCut: false } });
  useProjectStore.setState({ current: data });
  await show();
  await act(async () => {});
  // The workspace's capture listener runs first. It must not take ← or →, or the player never skips.
  let taken: boolean | undefined;
  const after = (e: KeyboardEvent) => { taken = e.defaultPrevented; };
  const arrow = async (key: string) => {
    await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true })); });
    return taken;
  };
  window.addEventListener("keydown", after, true);
  try {
    expect([await arrow("ArrowRight"), await arrow("ArrowDown")]).toEqual([false, false]);
    expect(container.querySelector('[aria-label="Call"]')).toBeNull();
    // With calls waiting, ↑ and ↓ step between them. ← and → still go to the player, so watching never opens a call.
    flagged();
    await event(d => ({ ...d, changes: data.changes }));
    await act(async () => {});
    expect([await arrow("ArrowRight"), await arrow("ArrowLeft")]).toEqual([false, false]);
    expect(container.querySelector('[aria-label="Call"]')).toBeNull();
    expect(await arrow("ArrowDown")).toBe(true);
    expect(container.querySelector('[aria-label="Call"]')).not.toBeNull();
    // And with a call open, ← and → leave it open.
    expect(await arrow("ArrowRight")).toBe(false);
    expect(container.querySelector('[aria-label="Call"]')).not.toBeNull();
  } finally { window.removeEventListener("keydown", after, true); }
});

it("opens a clip from Media at its start, without the cut's marks, and returns the cut to where it was", async () => {
  // Two calls wait, at 0:02 and 0:06 of the cut.
  data = { ...data, changes: data.changes.map(c => c.id === "chg_ready" ? { ...c, cutAssessments: [
    { index: 0, start: 2, end: 3, verdict: "ask" as const, reason: "A clean retake." },
    { index: 1, start: 6, end: 7, verdict: "ask" as const, reason: "Breath before the price." }] } : c) };
  vi.spyOn(api, "cutReview").mockResolvedValue({ review: { cuts: [0, 1].map(i => ({ at: i, removed: { start: i, end: i + 1 }, beforeClip: 0 })),
    original: data.timeline!, proposed: data.timeline!, firstCut: false } });
  useProjectStore.setState({ current: data });
  await show();
  await act(async () => {});
  expect(container.querySelectorAll(".simple-timeline-mark").length).toBeGreaterThan(0);
  usePlayerStore.setState({ time: 12.5 });
  await openMedia();
  await act(async () => { await vi.dynamicImportSettled(); });
  const play = await vi.waitFor(() => { const b = container.querySelector<HTMLButtonElement>('button[aria-label^="Preview source"]'); if (!b) throw new Error("no Media row yet"); return b; });
  await click(play);
  expect(container.querySelector('[aria-label="Source preview"]')).not.toBeNull();
  // The clip starts at its own beginning, and the pass's amber dots aren't drawn on its timeline.
  expect(usePlayerStore.getState().time).toBe(0);
  expect(container.querySelectorAll(".simple-timeline-mark").length).toBe(0);
  usePlayerStore.setState({ time: 3 });
  await click(container.querySelector(".notes-mode-back")!);
  expect(usePlayerStore.getState().time).toBe(12.5);
  expect(container.querySelectorAll(".simple-timeline-mark").length).toBeGreaterThan(0);
});

it("returns the cut to an open cut's join when a clip from Media was played over it", async () => {
  // The cut's footage sat at 0:10 on the version before it, where its card plays. An earlier cut of the same pass took
  // 4 s out ahead of it, so in the video as it runs now the join is at 0:06.
  vi.spyOn(api, "threadEdits").mockImplementation(async (_project, threadId) => ({ version: data.project.head!,
    edits: threadId !== threadWith("chg_approved_2").id ? [] : [
      { changeId: "chg_approved_2", spot: 0, label: "Keep the image test", range: { start: 4, end: 8 }, at: 6,
        beforeCut: { version: "v_before", removed: { start: 10, end: 12.4 } }, previous: [] }] }));
  vi.spyOn(api, "timeline").mockImplementation(async (_, version = "head") => ({ timeline: { ...data.timeline!, version } }));
  await show();
  await click(buttonIn(turnFor("chg_approved_2"), "See edit")!);
  await act(async () => {});
  expect(container.querySelector(".simple-on-video")?.textContent).toBe("Showing “Keep the image test” · After");
  // The editor is inside the cut's passage, on that earlier version's clock.
  await act(async () => usePlayerStore.setState({ time: 11 }));
  await openMedia();
  await act(async () => { await vi.dynamicImportSettled(); });
  const play = await vi.waitFor(() => { const b = container.querySelector<HTMLButtonElement>('button[aria-label^="Preview source"]'); if (!b) throw new Error("no Media row yet"); return b; });
  await click(play);
  expect(container.querySelector('[aria-label="Source preview"]')).not.toBeNull();
  expect(usePlayerStore.getState().time).toBe(0);
  await act(async () => usePlayerStore.setState({ time: 3 }));
  // Back on the video the playhead is where closing the cut leaves it, at its join: 0:11 was a time on a version that no longer plays.
  await click(container.querySelector(".notes-mode-back")!);
  expect(usePlayerStore.getState().time).toBe(6);
  expect(editPanel()).toBeNull();
});

it("tells Settings and a restart to update where the video is, and opens there on the way back", async () => {
  // Both ask the project's page, before it goes, to add where the editor is to the address they come back to.
  const { captureProjectPlace } = await import("../lib/updatePlace");
  await show();
  await act(async () => usePlayerStore.setState({ time: 9.5 }));
  expect(captureProjectPlace({ pathname: `/p/${PRJ}`, search: "", hash: "" })).toBe(`/p/${PRJ}?t=9.5`);
  // The page goes, and the playhead with it.
  await act(async () => root.unmount());
  usePlayerStore.setState({ time: 0 });
  // Back at that address the video is where it was.
  root = createRoot(container);
  await act(async () => root.render(<MemoryRouter initialEntries={[`/p/${PRJ}?t=9.5`]}><SimpleWorkspace /></MemoryRouter>));
  expect(usePlayerStore.getState().time).toBe(9.5);
});

it("bookmarks a place in the video itself while a suggestion, an open cut or a clip from Media has the player", async () => {
  const { captureProjectPlace } = await import("../lib/updatePlace");
  const place = () => captureProjectPlace({ pathname: `/p/${PRJ}`, search: "", hash: "" });
  // A cut whose join is at 0:06 in the video. Its footage sat at 0:10 on the version before it, where its card plays.
  vi.spyOn(api, "threadEdits").mockImplementation(async (_project, threadId) => ({ version: data.project.head!,
    edits: threadId !== threadWith("chg_approved_2").id ? [] : [
      { changeId: "chg_approved_2", spot: 0, label: "Keep the image test", range: { start: 4, end: 8 }, at: 6,
        beforeCut: { version: "v_before", removed: { start: 10, end: 12.4 } }, previous: [] }] }));
  vi.spyOn(api, "timeline").mockImplementation(async (_, version = "head") => ({ timeline: { ...data.timeline!, version } }));
  await show();
  // A suggestion's After plays a version that isn't the video yet, so there is no time in the video to give.
  await click(suggestion("chg_ready"));
  await act(async () => {});
  await act(async () => usePlayerStore.setState({ time: 5.5 }));
  expect(place()).toBe(`/p/${PRJ}`);
  // Its Before is the video.
  await click(compareButton(container.querySelector('[aria-label="Suggestion"]')!));
  await act(async () => usePlayerStore.setState({ time: 4.5 }));
  expect(place()).toBe(`/p/${PRJ}?t=4.5`);
  await press("Escape");
  expect(container.querySelector('[aria-label="Suggestion"]')).toBeNull();
  // An open cut plays on the version before it. Its place is its join, where closing it goes.
  await click(buttonIn(turnFor("chg_approved_2"), "See edit")!);
  await act(async () => {});
  expect(container.querySelector(".simple-on-video")?.textContent).toBe("Showing “Keep the image test” · After");
  await act(async () => usePlayerStore.setState({ time: 11 }));
  // The cut that's open goes with the place, so a launch after a quit opens it again.
  expect(place()).toBe(`/p/${PRJ}?t=6&open=${encodeURIComponent(`edit:${threadWith("chg_approved_2").id}:chg_approved_2:0`)}`);
  await press("Escape");
  expect(editPanel()).toBeNull();
  // Behind a clip from Media, it is where the video was left.
  await act(async () => usePlayerStore.setState({ time: 12.5 }));
  await openMedia();
  await act(async () => { await vi.dynamicImportSettled(); });
  const play = await vi.waitFor(() => { const b = container.querySelector<HTMLButtonElement>('button[aria-label^="Preview source"]'); if (!b) throw new Error("no Media row yet"); return b; });
  await click(play);
  expect(container.querySelector('[aria-label="Source preview"]')).not.toBeNull();
  await act(async () => usePlayerStore.setState({ time: 3 }));
  const saved = place()!;
  const params = new URLSearchParams(saved.split("?")[1]);
  expect(params.get("t")).toBe("12.5");
  expect(params.get("resumeSource")).toBeTruthy();
  expect(params.get("sourceTime")).toBe("3");
  await reopen(saved);
  expect(container.querySelector(".notes-mode-back")).not.toBeNull();
  expect(usePlayerStore.getState()).toMatchObject({ time: 3, playing: false });
  expect(container.querySelector("#address")?.textContent).toBe(`/p/${PRJ}`);
  await click(container.querySelector(".notes-mode-back")!);
  expect(usePlayerStore.getState().time).toBe(12.5);
});

/** The Transcript's heading row, part by part, and the pane under it. */
const transcriptHeading = () => {
  const head = container.querySelector<HTMLElement>(".simple-transcript-rail .simple-header > h1")!, pane = container.querySelector<HTMLElement>(".simple-transcript")!;
  return { row: head.textContent, pane, said: (head.textContent! + pane.textContent!).match(/Transcript|interview-take2\.mp4/g) };
};

it("names a clip from Media once on the Transcript's heading, and keeps Mark unused words on a row under it", async () => {
  await show();
  await act(async () => {});
  await openMedia();
  await act(async () => { await vi.dynamicImportSettled(); });
  const play = await vi.waitFor(() => { const b = container.querySelector<HTMLButtonElement>('button[aria-label^="Preview source"]'); if (!b) throw new Error("no Media row yet"); return b; });
  await click(play);
  await openTranscript();
  // The clip's name is on the heading with the clip's own figures, and the pane has no title to say it again.
  const { row, pane, said } = transcriptHeading();
  expect(row).toBe("Transcript · interview-take2.mp4");
  expect(said).toEqual(["Transcript", "interview-take2.mp4"]);
  // What else the pane's toolbar held for a clip stays in the pane, on a row under the heading.
  expect(pane.querySelector(".transcript-search .btn-quiet")?.textContent).toBe("Mark unused words");
});

it("names the footage on the Transcript's heading before the first cut, where the pane's title did", async () => {
  data = { ...data, project: { ...data.project, head: null }, timeline: null, tasks: [], changes: [], notes: [] };
  useProjectStore.setState({ current: data });
  await show();
  await openTranscript();
  const { row, pane, said } = transcriptHeading();
  expect(row).toBe("Transcript · interview-take2.mp4");
  expect(said).toEqual(["Transcript", "interview-take2.mp4"]);
  // With no cut there are no unused words to mark, so nothing sits under the heading.
  expect(pane.querySelector(".transcript-search .btn-quiet")).toBeNull();
});

it("writes a time past the first hour with its hour, over the player as on the line that names the box's aim", async () => {
  const save = flagged();
  // Scarlet is sure of the other two cuts: the one it asks about is the pass's only call.
  data = { ...data, changes: data.changes.map(c => c.id === "chg_ready" ? { ...c, cutAssessments: [
    { index: 0, start: 0, end: 220, verdict: "cut" as const, reason: "A clean retake." },
    { index: 1, start: 3727, end: 3730, verdict: "ask" as const, reason: "Breath before the price." },
    { index: 2, start: 3800, end: 3802, verdict: "cut" as const, reason: "A clean retake." }] } : c) };
  useProjectStore.setState({ current: data });
  await show();
  await act(async () => {});
  await reviewCalls();
  expect(save).not.toHaveBeenCalled();
  expect(container.querySelector(".simple-on-video")?.textContent).toBe("Showing cut at 1:02:07 · After");
  // The call goes by its time in the box, past the hour too, as the line that names the aim does.
  expect(boxTag()).toBe("Cut at 1:02:07");
  expect(container.querySelector(".simple-target")?.textContent).toContain("Revising the cut at 1:02:07");
});

it("opens Media for a project that was just made without footage, and draws no banner when caching is paused", async () => {
  // The library sends a new, empty project here with ?panel=media.
  await act(async () => root.render(<MemoryRouter initialEntries={["/p/x?panel=media"]}><SimpleWorkspace /></MemoryRouter>));
  await act(async () => { await vi.dynamicImportSettled(); });
  // The drawer has the name of the menu row that opens it.
  await vi.waitFor(() => expect(container.querySelector("dialog[open] h2")?.textContent).toBe("Media"));
  // Pausing changes nothing under the header: Media's rows and the menu say it.
  await event(d => ({ ...d, project: { ...d.project, mediaPaused: true } }));
  expect(container.querySelector(".simple-banner")).toBeNull();
});

it("takes a queued revision's words out of the chat with it when it is removed from the queue", async () => {
  // The editor sent a suggestion back while Scarlet was busy, then took that request out of the queue. Its words were
  // saved as a note on the suggestion.
  const base = data.tasks.find(t => t.id === "task_done")!;
  const words = { ...data.notes[0]!, id: "note_feedback", changeId: "chg_ready", text: "Make the intro shorter still.", state: "open" as const, createdAt: new Date().toISOString() };
  const removed = { ...base, id: "task_removed", kind: "revise" as const, state: "cancelled" as const, startedAt: undefined, hostId: null, summary: null, changeIds: [],
    instruction: words.text, createdAt: words.createdAt, finishedAt: words.createdAt,
    context: { ...base.context, changeId: "chg_ready", threadId: threadWith("chg_ready").id, noteIds: [words.id], message: words.text } };
  data = { ...data, notes: [...data.notes, words], tasks: [...data.tasks, removed] };
  useProjectStore.setState({ current: data });
  await show();
  expect(container.querySelector(".simple-thread")?.textContent).not.toContain("Make the intro shorter still.");
});

it("keeps a request in the conversation once its question is answered, instead of moving it to the queue", async () => {
  const base = data.tasks.find(t => t.kind !== "transcribe")!;
  const now = new Date().toISOString();
  // Scarlet asked a question in this request. Nothing else is running.
  data = { ...data, tasks: [...data.tasks.map(t => ["queued", "claimed", "running", "waiting_for_user"].includes(t.state) ? { ...t, state: "done" as const } : t),
    { ...base, id: "task_asking", state: "waiting_for_user" as const, createdAt: now, startedAt: now, finishedAt: undefined, summary: null, changeIds: [],
      question: "Smaller by how much?", instruction: "Make the logo smaller.", context: { threadId: "task_asking", message: "Make the logo smaller." } }] };
  useProjectStore.setState({ current: data });
  await show();
  const active = () => container.querySelector<HTMLElement>('.simple-chat .unit[data-run="task_asking"]');
  expect(active()?.textContent).toContain("Make the logo smaller.");
  // The editor answers. The engine puts the request back in line until Scarlet picks it up again.
  await event(d => ({ ...d, tasks: d.tasks.map(t => t.id === "task_asking" ? { ...t, state: "queued" as const, question: null, hostId: null } : t) }));
  // It is still the request Scarlet is on: in its place in the chat, not a new entry in the queue with a × to remove it.
  expect(active()?.textContent).toContain("Make the logo smaller.");
  expect(container.querySelector('[aria-label="Queued requests"]')).toBeNull();
});

/** Nothing is running and Scarlet has asked nothing, so the message box starts a new edit. */
const idle = () => {
  data = { ...data, tasks: data.tasks.map(t => ["queued", "claimed", "running", "waiting_for_user"].includes(t.state) ? { ...t, state: "done" as const, question: null } : t) };
  useProjectStore.setState({ current: data });
};
it("leaves a box aimed at an edit or at Scarlet's question as it is when a point is picked", async () => {
  // Scarlet has asked a question: the box answers it, and skipping through the video doesn't change that.
  await show();
  expect(boxTag()).toBe("Answer");
  await press("ArrowRight");
  expect([boxTag(), useUiStore.getState().agentContext]).toEqual(["Answer", null]);
  // With an edit open the box revises that edit, wherever the playhead goes.
  appliedEdits();
  await show();
  await click(rowNamed("captions"));
  await act(async () => {});
  expect(boxTag()).toBe("Edit at 0:00");
  await press("ArrowRight");
  expect(boxTag()).toBe("Edit at 0:00");
  expect(useUiStore.getState().agentContext).toMatchObject({ changeId: "chg_approved_2", editIndex: 1 });
});

it("doesn't bring back a point picked in an earlier visit on an empty box, and keeps one with its message", async () => {
  idle();
  const owner = JSON.stringify([PRJ, null]);
  useUiStore.setState({ savedDrafts: { [owner]: { agentDraft: "", agentContext: { time: 7, clipIds: [] } } } });
  await show();
  expect([useUiStore.getState().agentContext, boxTag()]).toEqual([null, undefined]);
  await act(async () => root.unmount());
  root = createRoot(container);
  useUiStore.setState({ agentDraft: "", agentContext: null, draftOwner: null, savedDrafts: { [owner]: { agentDraft: "Cut this", agentContext: { time: 7, clipIds: [] } } } });
  await show();
  expect(boxTag()).toBe("At 0:07");
});

/** Words chosen in the transcript, as its "Ask about this" aims the message box at them (Composer shows them in its Range tag). */
const chosenWords = () => ({ version: data.project.head!, time: 4.2, end: 6.8, clipIds: [], label: "“three things”" });

/** Words chosen in the Transcript by a double click on one, then asked about. */
const askAboutWord = async (index: number) => {
  const word = container.querySelector<HTMLElement>(`.simple-transcript [data-w="${index}"]`)!;
  await act(async () => { word.dispatchEvent(new MouseEvent("dblclick", { bubbles: true })); });
  await click(buttonIn(container.querySelector(".simple-transcript")!, "Ask about this")!);
};

it("aims words chosen in the transcript with a call open at that call when they're in its passage, and at a new edit when not", async () => {
  runningPass();
  idle();
  await show();
  await act(async () => {});
  // "N need you" opens the first call: Scarlet's cut from 2 s to 3 s.
  await openWaiting();
  expect(call().querySelector(".edit-card-title")?.textContent).toBe("A clean retake.");
  expect(boxTag()).toBe("Cut at 0:02");
  await openTranscript();
  // "I", from 2.3 s to 2.5 s, is inside the open call's cut. The message is about that call, and says where the editor
  // was looking. A message being written comes along.
  await act(async () => useUiStore.getState().setAgentDraft("Keep this word"));
  await askAboutWord(4);
  expect(boxTag()).toBe("Cut at 0:02");
  expect(useUiStore.getState().agentContext).toMatchObject({ changeId: "chg_ready", cutIndex: 0, version: data.project.head, time: expect.closeTo(2.3, 1), end: expect.closeTo(2.5, 1), label: "“I”" });
  expect(useUiStore.getState().agentDraft).toBe("Keep this word");
  expect(aimLine()).toBe("Revising the cut at 0:02");
  // "is", at 14.2 s, is in no cut: the words start a new edit while parking the open call's revision draft with that call.
  await askAboutWord(30);
  expect(boxTag()).toBeUndefined();
  expect(boxNow()).toEqual(["", { version: data.project.head, time: expect.closeTo(14.2, 1), end: expect.closeTo(14.5, 1), clipIds: expect.any(Array), label: "“is”" }, JSON.stringify([PRJ, null])]);
  expect(aimLine()).toBe("Starting a new edit");
  // So do words in another call's cut: "useful" is in the second call's, 6 s to 7 s.
  await askAboutWord(13);
  expect(boxTag()).toBeUndefined();
  expect(useUiStore.getState().agentContext).toMatchObject({ time: expect.closeTo(6, 1), end: expect.closeTo(6.5, 1), label: "“useful”" });
  expect(useUiStore.getState().agentContext).not.toHaveProperty("changeId");
  // The call is still open. Words chosen in its passage bring the message back to it.
  expect(call().querySelector(".edit-card-title")?.textContent).toBe("A clean retake.");
  await askAboutWord(4);
  expect(boxTag()).toBe("Cut at 0:02");
  expect(useUiStore.getState().agentDraft).toBe("Keep this word");
});

it("keeps words chosen in the transcript with a call open on an empty box, for the message typed next", async () => {
  runningPass();
  idle();
  await show();
  await act(async () => {});
  await openWaiting();
  expect(boxTag()).toBe("Cut at 0:02");
  await openTranscript();
  // Words outside the call, with nothing typed: the box leaves the call for a new edit about those words, and keeps them
  // through the move, as an empty box with nothing open does.
  await askAboutWord(30);
  expect(boxTag()).toBeUndefined();
  expect(boxNow()).toEqual(["", { version: data.project.head, time: expect.closeTo(14.2, 1), end: expect.closeTo(14.5, 1), clipIds: expect.any(Array), label: "“is”" }, JSON.stringify([PRJ, null])]);
  await act(async () => {});
  await act(async () => useUiStore.getState().setAgentDraft("Cut this"));
  expect(boxNow()).toEqual(["Cut this", expect.objectContaining({ label: "“is”", time: expect.closeTo(14.2, 1) }), JSON.stringify([PRJ, null])]);
  // Words inside the call, with nothing typed: the box is that call's, about those words, never the whole pass.
  await act(async () => useUiStore.getState().setAgentDraft(""));
  await askAboutWord(4);
  expect(boxTag()).toBe("Cut at 0:02");
  expect(useUiStore.getState().agentContext).toMatchObject({ changeId: "chg_ready", cutIndex: 0, label: "“I”", time: expect.closeTo(2.3, 1) });
});

it("keeps an applied cut aimed when asking about transcript words in its passage, and shows its cut on every queued request", async () => {
  idle();
  const before = { ...data.timeline!, version: "v_before" };
  const cut = { op: "rippleDelete" as const, start: 10, end: 12.4 };
  const other = { op: "rippleDelete" as const, start: 6, end: 7 };
  const working = { ...applyOps(before, [cut, other]), version: data.project.head! };
  data = { ...data, timeline: working, changes: data.changes.map(c => c.id === "chg_approved_2"
    ? { ...c, ops: [cut, other], fromVersion: "v_before", toVersion: working.version, appliedVersion: working.version,
      approvedSpots: undefined, appliedReview: undefined,
      timelineEdits: [
        { label: "Trim the stumble", range: { start: 8.5, end: 11.5 }, kind: "cut" as const },
        { label: "Earlier pause", range: { start: 5.5, end: 6.5 }, kind: "cut" as const },
      ],
      cutReasons: [{ ...cut, reason: "Trim the stumble" }, { ...other, reason: "Earlier pause" }] } : c) };
  useProjectStore.setState({ current: data });
  vi.spyOn(api, "threadEdits").mockResolvedValue({ version: working.version, edits: [
    { changeId: "chg_approved_2", spot: 0, label: "Trim the stumble", range: { start: 8.5, end: 11.5 }, at: 10,
      beforeCut: { version: "v_before", removed: { start: 10, end: 12.4 } }, previous: [] },
    { changeId: "chg_approved_2", spot: 1, label: "Earlier pause", range: { start: 5.5, end: 6.5 }, at: 6,
      beforeCut: { version: "v_before", removed: { start: 6, end: 7 } }, previous: [] },
  ] });
  vi.spyOn(api, "timeline").mockImplementation(async (_, version) => ({ timeline: version === "v_before" ? before : working }));
  await show();
  const cutRow = () => [...editsColumn().querySelectorAll<HTMLButtonElement>(".simple-pass-list button, .simple-pass-list > li > button")]
    .find(b => b.textContent?.includes("Trim the stumble"))!;
  await click(cutRow());
  await act(async () => {});
  expect(boxTag()).toBe("Cut at 0:10");
  await openTranscript();
  const wordAt = (min: number, max: number) => {
    const words = [...container.querySelectorAll<HTMLElement>(".simple-transcript [data-w]")];
    return Number(words.find(w => {
      const m = /^(\d+):(\d\d)/.exec(w.title);
      if (!m) return false;
      const secs = Number(m[1]) * 60 + Number(m[2]);
      return secs >= min && secs <= max;
    })!.dataset.w);
  };
  // Words inside the applied cut stay aimed at that cut, on the version before it.
  await act(async () => useUiStore.getState().setAgentDraft("Keep this word"));
  await askAboutWord(wordAt(10, 12));
  expect(boxTag()).toBe("Cut at 0:10");
  expect(useUiStore.getState().agentContext).toMatchObject({ changeId: "chg_approved_2", editIndex: 0, version: "v_before" });
  expect(useUiStore.getState().agentDraft).toBe("Keep this word");
  // Words flanking the cut in its audition (outside other cuts) also stay aimed at that cut so "cut this" / "add this" keeps its cut tag.
  await askAboutWord(wordAt(8, 9));
  expect(boxTag()).toBe("Cut at 0:10");
  expect(useUiStore.getState().agentContext).toMatchObject({ changeId: "chg_approved_2", editIndex: 0, version: "v_before" });
  const asked = useUiStore.getState().agentContext as AgentContext;
  // Words in another cut, or far outside the audition, leave the open cut to start a new edit.
  await askAboutWord(wordAt(6, 6));
  expect(boxTag()).toBeUndefined();
  expect(useUiStore.getState().agentContext).not.toHaveProperty("changeId");
  await askAboutWord(wordAt(1, 3));
  expect(boxTag()).toBeUndefined();
  expect(useUiStore.getState().agentContext).not.toHaveProperty("changeId");
  // Both queued requests associated with this cut show its cut badge in the queue tray (including Next).
  const base = data.tasks.find(t => t.id === "task_done")!;
  const now = new Date().toISOString();
  const queuedCut = (id: string, text: string, context: Task["context"]) => ({
    ...base, id, kind: "edit" as const, state: "queued" as const, startedAt: undefined, finishedAt: undefined,
    hostId: null, summary: null, changeIds: [], instruction: text, createdAt: now, context: { ...context, message: text },
  });
  await event(d => ({ ...d, tasks: [...d.tasks,
    queuedCut("task_cut_1", "cut this", { threadId: "task_done", changeId: asked.changeId, editIndex: asked.editIndex, version: asked.version, time: asked.time, end: asked.end }),
    queuedCut("task_cut_2", "add this to the cut section", { threadId: "task_done", changeId: "chg_approved_2", editIndex: 0, version: working.version, time: 8.5, end: 11.5 }),
  ] }));
});

it("re-aims an empty box at the open applied cut or call when its row is pressed again after clearing the tag", async () => {
  runningPass();
  idle();
  const before = { ...data.timeline!, version: "v_before" };
  const cut = { op: "rippleDelete" as const, start: 10, end: 12.4 };
  const other = { op: "rippleDelete" as const, start: 6, end: 7 };
  const working = { ...applyOps(before, [cut, other]), version: data.project.head! };
  data = { ...data, timeline: working, changes: data.changes.map(c => c.id === "chg_approved_2"
    ? { ...c, ops: [cut, other], fromVersion: "v_before", toVersion: working.version, appliedVersion: working.version,
      approvedSpots: undefined, appliedReview: undefined,
      timelineEdits: [
        { label: "Trim the stumble", range: { start: 8.5, end: 11.5 }, kind: "cut" as const },
        { label: "Earlier pause", range: { start: 5.5, end: 6.5 }, kind: "cut" as const },
      ],
      cutReasons: [{ ...cut, reason: "Trim the stumble" }, { ...other, reason: "Earlier pause" }] } : c) };
  useProjectStore.setState({ current: data });
  vi.spyOn(api, "threadEdits").mockResolvedValue({ version: working.version, edits: [
    { changeId: "chg_approved_2", spot: 0, label: "Trim the stumble", range: { start: 8.5, end: 11.5 }, at: 10,
      beforeCut: { version: "v_before", removed: { start: 10, end: 12.4 } }, previous: [] },
    { changeId: "chg_approved_2", spot: 1, label: "Earlier pause", range: { start: 5.5, end: 6.5 }, at: 6,
      beforeCut: { version: "v_before", removed: { start: 6, end: 7 } }, previous: [] },
  ] });
  vi.spyOn(api, "timeline").mockImplementation(async (_, version) => ({ timeline: version === "v_before" ? before : working }));
  await show();
  // Staged call row pressed again after clearing the tag re-aims the empty box at that call.
  const firstCall = passRows()[0]!;
  await click(firstCall);
  await act(async () => {});
  expect(boxTag()).toBe("Cut at 0:02");
  await act(async () => composer.props!.onClearTarget!());
  expect(boxTag()).toBeUndefined();
  await click(firstCall);
  await act(async () => {});
  expect(boxTag()).toBe("Cut at 0:02");
  // Applied cut row pressed again after clearing the tag re-aims the empty box at that cut.
  const cutRow = () => rowNamed("Trim the stumble");
  await click(cutRow());
  await act(async () => {});
  expect(boxTag()).toBe("Cut at 0:10");
  await act(async () => composer.props!.onClearTarget!());
  expect(boxTag()).toBeUndefined();
  await click(cutRow());
  await act(async () => {});
  expect(boxTag()).toBe("Cut at 0:10");
});

it("doesn't bring back words chosen in an earlier visit on an empty box, and keeps them with their message", async () => {
  idle();
  const owner = JSON.stringify([PRJ, null]);
  useUiStore.setState({ savedDrafts: { [owner]: { agentDraft: "", agentContext: chosenWords() } } });
  await show();
  expect(boxNow()).toEqual(["", null, owner]);
  await act(async () => root.unmount());
  root = createRoot(container);
  useUiStore.setState({ agentDraft: "", agentContext: null, draftOwner: null, savedDrafts: { [owner]: { agentDraft: "Tighten this", agentContext: chosenWords() } } });
  await show();
  expect(boxNow()).toEqual(["Tighten this", chosenWords(), owner]);
});

it("leaves the point's tag off the request in the queue and in the chat", async () => {
  const base = data.tasks.find(t => t.id === "task_done")!;
  const now = new Date().toISOString();
  const asked = (id: string, state: "queued" | "done", text: string, time: number) => ({ ...base, id, kind: "note" as const, state, createdAt: now,
    startedAt: state === "done" ? now : undefined, finishedAt: state === "done" ? now : undefined, hostId: null, summary: null, changeIds: [],
    instruction: text, context: { version: data.project.head!, time, clipIds: [], threadId: id, message: text } });
  data = { ...data, tasks: [...data.tasks, asked("task_point_done", "done", "Zoom in on the abstract.", 9), asked("task_point_queued", "queued", "Hold on the chart.", 12)] };
  useProjectStore.setState({ current: data });
  await show();
  const said = [...container.querySelectorAll<HTMLElement>(".simple-chat .unit-msg")].find(m => m.textContent?.includes("Zoom in on the abstract."));
  expect([said?.textContent?.includes("Zoom in on the abstract."), said?.querySelector(".simple-revising")]).toEqual([true, null]);
  await openConversationFor("Hold on the chart.");
  const queued = [...container.querySelectorAll<HTMLElement>(".queue-row, .queue-head")].find(r => r.textContent?.includes("Hold on the chart."));
  expect([queued?.textContent?.includes("Hold on the chart."), queued?.querySelector(".queue-target")]).toEqual([true, null]);
});

/** A press with the mouse: unlike a key or `click()`, it carries a click count, and in WebView2 it leaves the button focused. */
const pointerClick = (element: HTMLElement) => act(async () => {
  element.focus();
  element.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, detail: 1 }));
});
/**
 * Space, pressed wherever the focus is, with the video paused: while it plays, Space pauses from anywhere. True when
 * the page took it, so the browser doesn't press a focused button with it.
 */
const spaceWhilePaused = async () => {
  await act(async () => usePlayerStore.setState({ playing: false }));
  const key = new KeyboardEvent("keydown", { key: " ", bubbles: true, cancelable: true });
  await act(async () => { (document.activeElement ?? document.body).dispatchEvent(key); });
  return key.defaultPrevented;
};

it("gives Space back to the player after a decision is clicked, so it can't press Approve or Skip on the next call", async () => {
  const save = flagged();
  // Four calls, so three can be made with the card still up.
  data = { ...data, changes: data.changes.map(c => c.id === "chg_ready" ? { ...c, cutAssessments: [...c.cutAssessments!.map(a => ({ ...a, verdict: "ask" as const })),
    { index: 3, start: 700, end: 705, verdict: "ask" as const, reason: "A long pause." }] } : c) };
  useProjectStore.setState({ current: data });
  await show();
  await act(async () => {});
  await reviewCalls();
  // Approve stays on the card for the next call. Pressed with the keyboard it keeps the focus: Tab goes on from there.
  const approve = buttonIn(call(), "Keep")!;
  approve.focus();
  await act(async () => { approve.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, detail: 0 })); });
  expect(save).toHaveBeenCalledTimes(1);
  expect(buttonIn(call(), "Keep")).toBe(approve);
  expect(document.activeElement).toBe(approve);
  // Clicked, it lets go of the focus, so Space is the player's while the video is paused, where a focused button
  // would have been pressed again by it.
  await pointerClick(approve);
  expect(save).toHaveBeenCalledTimes(2);
  expect(document.activeElement).not.toBe(approve);
  expect(await spaceWhilePaused()).toBe(true);
  // Skip is the same.
  const skip = call().querySelector<HTMLButtonElement>('[aria-label="Reject edit"]')!;
  await pointerClick(skip);
  expect(save).toHaveBeenCalledTimes(3);
  expect(document.activeElement).not.toBe(skip);
  expect(await spaceWhilePaused()).toBe(true);
  // Space decided nothing: the last call still waits.
  expect(save).toHaveBeenCalledTimes(3);
  expect(waitingCount()).toBe("1 needs you");
});

it("gives Space back to the player after a row of the menu is clicked", async () => {
  await show();
  const more = moreButton();
  // A row that changes the page in place: the menu closes and lets go of the focus, so Space is the player's, where
  // it would have pressed ⋯ and opened the menu again.
  await pointerClick(more);
  await pointerClick(menuItem("Transcript"));
  expect(container.querySelector('[role="menu"]')).toBeNull();
  expect(document.activeElement).toBe(document.body);
  expect(await spaceWhilePaused()).toBe(true);
  // Chosen with the keyboard, a row hands focus back to ⋯, and Tab goes on from there. Esc on the open menu does too.
  await click(more);
  expect(menuRow("Hide transcript").querySelector(".menu-value")?.textContent).toBe("Esc");
  await click(menuRow("Hide transcript"));
  expect(document.activeElement).toBe(more);
  await click(more);
  await press("Escape");
  expect(container.querySelector('[role="menu"]')).toBeNull();
  expect(document.activeElement).toBe(more);
});

it("marks the fixes a pass's final check applies as New in its list while the check runs", async () => {
  const ready = { ...data.changes.find(c => c.id === "chg_ready")!, intent: "suggestion" as const, taskId: "task_done",
    cutAssessments: [{ index: 0, start: 0, end: 220, verdict: "cut" as const, reason: "A clean retake." }] };
  const started = new Date().toISOString();
  const before = new Date(Date.parse(started) - 600_000).toISOString(), after = new Date(Date.parse(started) + 5_000).toISOString();
  const cut = { ...ready, id: "chg_part", fromVersion: "ver_2", toVersion: data.project.head!, intent: "requested" as const, state: "approved" as const, cutAssessments: undefined,
    cutReasons: [{ start: 4, end: 5, reason: "An um." }], createdAt: before };
  const fix = { ...cut, id: "chg_fix", cutReasons: [{ start: 8, end: 9, reason: "A repeated line." }], createdAt: after };
  data = { ...data, changes: data.changes.flatMap(c => c.id === "chg_ready" ? [cut, fix, ready] : [c]),
    tasks: data.tasks.map(t => t.id === "task_done" ? { ...t, state: "running" as const, finishedAt: undefined, summary: null, startedAt: started,
      repeatAudit: { version: data.project.head!, returns: 1 }, instruction: "/dialogue-pass", context: { message: "/dialogue-pass" }, changeIds: [cut.id, fix.id, ...t.changeIds] } : t) };
  useProjectStore.setState({ current: data });
  vi.spyOn(api, "cutReview").mockResolvedValue({ review: { cuts: [{ at: 0, removed: { start: 0, end: 1 }, beforeClip: 0 }], original: data.timeline!, proposed: data.timeline!, firstCut: false } });
  vi.spyOn(api, "timeline").mockImplementation(async (_, version = "head") => ({ timeline: { ...data.timeline!, version } }));
  const passThread = threadWith("chg_ready").id;
  vi.spyOn(api, "threadEdits").mockImplementation(async (_project, threadId) => ({ version: data.project.head!, edits: threadId === passThread
    ? data.changes.filter(c => c.taskId === "task_done" && c.state === "approved").flatMap(c => (c.cutReasons ?? []).map(({ start, end, reason }, spot) => ({
      changeId: c.id, spot, label: reason, at: start, range: { start, end }, beforeCut: { version: c.fromVersion, removed: { start, end } }, previous: [],
    }))) : [] }));
  await show();
  await act(async () => {});
  await act(async () => {});
  expect([...editsColumn().querySelectorAll(`.simple-pass-list > li:has(> button${NO_REQUEST})`)].map(li => [columnWords(li), li.querySelector(".is-new")?.textContent ?? null]))
    .toEqual([["An um.", null], ["A repeated line.", "New"]]);
});

it("shows no scheduled status line on a pass scheduled while Scarlet still works", async () => {
  flagged();
  // The pass has applied a part and is still at work. It asked about one cut, and the editor's call on it scheduled the
  // pass to apply when Scarlet finishes.
  const ready = { ...data.changes.find(c => c.id === "chg_ready")!, intent: "suggestion" as const, taskId: "task_done",
    cutReasons: [0, 1, 2].map(i => ({ start: i, end: i + 1, reason: ["A clean retake.", "Breath before the price.", "Repeated aside."][i]! })),
    cutAssessments: [{ index: 1, start: 230, end: 233, verdict: "ask" as const, reason: "Breath before the price." }],
    cutChoices: [{ index: 0, start: 0, end: 1, choice: "cut" as const }, { index: 1, start: 230, end: 233, choice: "cut" as const }],
    applyWhenDone: { userId: "usr_editor", at: new Date().toISOString() } };
  const part = { ...ready, id: "chg_part", intent: "requested" as const, state: "approved" as const, cutAssessments: undefined, cutChoices: undefined, applyWhenDone: undefined,
    cutReasons: [{ start: 4, end: 5, reason: "An um." }], createdAt: new Date(Date.parse(ready.createdAt!) - 60_000).toISOString() };
  data = { ...data, changes: data.changes.flatMap(c => c.id === "chg_ready" ? [part, ready] : [c]),
    tasks: data.tasks.map(t => t.id === "task_done" ? { ...t, state: "running" as const, finishedAt: undefined, summary: null, startedAt: new Date(Date.now() - 60_000).toISOString(),
      instruction: "/dialogue-pass", context: { message: "/dialogue-pass" }, changeIds: [part.id, ...t.changeIds] } : t) };
  useProjectStore.setState({ current: data });
  const passThread = threadWith("chg_ready").id;
  vi.spyOn(api, "threadEdits").mockImplementation(async (_project, threadId) => ({ version: data.project.head!, edits: threadId === passThread
    ? [{ changeId: "chg_part", spot: 0, label: "An um.", range: { start: 4, end: 5 }, previous: [] }] : [] }));
  await withSimpleSheet(async () => {
    await show();
    await act(async () => {});
    const pass = editsColumn()!;
    const line = turnFor("chg_ready").querySelector<HTMLElement>(".simple-pass-line");
    // The decided call stays in Needs review with its tabs above it, and nothing extra renders on the line below.
    expect(line ? [...line.children].map(part => part.textContent) : [""]).toEqual([""]);
    expect(pass.querySelector(".simple-pass-ok")).toBeNull();
  });
});

it("says in the banner why a queued request couldn't be taken out, until one is", async () => {
  const base = data.tasks.find(t => t.id === "task_done")!;
  const queued = { ...base, id: "task_queued_lower", kind: "edit" as const, state: "queued" as const, startedAt: undefined, finishedAt: undefined, hostId: null, summary: null, changeIds: [],
    instruction: "Add a lower third with my name.", createdAt: new Date(Date.now() + 1000).toISOString(), context: { threadId: "task_queued_lower", message: "Add a lower third with my name." } };
  data = { ...data, tasks: [...data.tasks, queued] };
  const cancelTask = vi.fn().mockRejectedValueOnce(new Error("Scarlet has already started on it.")).mockResolvedValue(undefined);
  useProjectStore.setState({ current: data, cancelTask });
  await show();
  await openConversationFor("Add a lower third with my name.");
  const remove = () => [...container.querySelectorAll<HTMLElement>('[aria-label="Queued requests"] .queue-row')]
    .find(r => r.textContent?.includes("Add a lower third with my name."))!.querySelector<HTMLButtonElement>(".queue-remove")!;
  const banner = () => container.querySelector('.simple-banner[role="status"]')?.textContent;
  if (!container.querySelector('[aria-label="Queued requests"] .queue-list, [aria-label="Queued requests"] .queue-row')) await click(container.querySelector(".queue-head")!);
  expect(banner()).toBeUndefined();
  await click(remove());
  expect(cancelTask).toHaveBeenCalledWith("task_queued_lower", true);
  // The request is still in the queue, and the banner under the header says why.
  expect(banner()).toBe("Scarlet has already started on it.");
  await click(remove());
  expect(cancelTask).toHaveBeenCalledTimes(2);
  expect(banner()).toBeUndefined();
});

it("takes the banner about a queued request away once that request moves on, with nothing left in the tray to press", async () => {
  const base = data.tasks.find(t => t.id === "task_done")!;
  const queued = { ...base, id: "task_queued_lower", kind: "edit" as const, state: "queued" as const, startedAt: undefined, finishedAt: undefined, hostId: null, summary: null, changeIds: [],
    instruction: "Add a lower third with my name.", createdAt: new Date(Date.now() + 1000).toISOString(), context: { threadId: "task_queued_lower", message: "Add a lower third with my name." } };
  data = { ...data, tasks: [...data.tasks, queued] };
  const cancelTask = vi.fn().mockRejectedValue(new Error("Scarlet has already started on it."));
  useProjectStore.setState({ current: data, cancelTask });
  await show();
  await openConversationFor("Add a lower third with my name.");
  const banner = () => container.querySelector('.simple-banner[role="status"]')?.textContent;
  if (!container.querySelector('[aria-label="Queued requests"] .queue-list, [aria-label="Queued requests"] .queue-row')) await click(container.querySelector(".queue-head")!);
  await click([...container.querySelectorAll<HTMLElement>('[aria-label="Queued requests"] .queue-row')]
    .find(r => r.textContent?.includes("Add a lower third with my name."))!.querySelector<HTMLButtonElement>(".queue-remove")!);
  expect(banner()).toBe("Scarlet has already started on it.");
  // Scarlet did start it, then finished: the queue is empty, and the line about it has nothing left to say.
  await act(async () => useProjectStore.setState({ current: { ...data, tasks: data.tasks.map(t => t.id === "task_queued_lower"
    ? { ...t, state: "done" as const, startedAt: new Date().toISOString(), finishedAt: new Date().toISOString() } : t) } }));
  expect(banner()).toBeUndefined();
});

/** What the app log says the editor did while `during` runs, without each line's clock: `[action] keep-edit …`. */
const loggedActions = async (during: () => Promise<void>) => {
  const lines: string[] = [];
  startAppLog(written => lines.push(...written));
  try { await during(); } finally { stopAppLog(); }
  return lines.filter(line => line.startsWith("[action] ")).map(line => line.replace(/ \d\d:\d\d:\d\d\.\d{3} \+\d+ms/, ""));
};

it("logs which call a shortcut decided or stepped to, by its number and time, never by Scarlet's note or the footage's words", async () => {
  flagged();
  useProjectStore.setState({ current: data, approve: vi.fn().mockResolvedValue({ outcome: "applied" }) });
  await show();
  await act(async () => {});
  const lines = await loggedActions(async () => {
    await press("ArrowDown");
    await press("ArrowDown");
    await press("ArrowUp");
    await press("k");
    await press("x");
    await act(async () => {});
  });
  expect(lines).toEqual([
    "[action] step to=call call=1 of=2 change=chg_ready cut=1",
    "[action] step to=call call=2 of=2 change=chg_ready cut=2",
    "[action] step to=call call=1 of=2 change=chg_ready cut=1",
    "[action] approve-call change=chg_ready cut=1 at=230 left=1",
    "[action] skip-call change=chg_ready cut=2 at=598 left=0",
  ]);
  expect(lines.join("\n")).not.toMatch(/Breath|image-input/);
});

it("says the pass's cuts couldn't be loaded instead of applying without them, and asks for them again", async () => {
  flagged();
  // Both calls were made in an earlier session, so the pass goes in by itself once its cut list is in.
  data = { ...data, changes: data.changes.map(c => c.id === "chg_ready" ? { ...c, cutChoices: [
    { index: 1, start: 230, end: 233, choice: "cut" as const }, { index: 2, start: 598, end: 602.5, choice: "keep" as const }] } : c) };
  const review = { cuts: [0, 1, 2].map(i => ({ at: i, removed: { start: i, end: i + 1 }, beforeClip: 0 })),
    original: data.timeline!, proposed: data.timeline!, firstCut: false };
  const cuts = vi.spyOn(api, "cutReview").mockRejectedValueOnce(new Error("The engine is restarting.")).mockResolvedValue({ review });
  const approve = vi.fn().mockResolvedValue({ outcome: "applied" });
  useProjectStore.setState({ current: data, approve });
  await show();
  await act(async () => {});
  await act(async () => {});
  // Without the list nothing would be put back, so the skipped cut would apply with the rest. It says why it didn't
  // apply, and asks for the list again, so Retry works.
  expect(approve).not.toHaveBeenCalled();
  expect([...turnFor("chg_ready").querySelector('[role="alert"]')!.childNodes].map(node => node.textContent)).toEqual(["Couldn’t load this pass’s cuts: The engine is restarting.", "Retry"]);
  expect(cuts).toHaveBeenCalledTimes(2);
  await click(buttonIn(turnFor("chg_ready"), "Retry")!);
  expect(approve).toHaveBeenCalledWith("chg_ready", undefined, [2]);
});

it("says under a suggestion's decisions why it couldn't be applied, and leaves it open to try again", async () => {
  vi.spyOn(api, "timeline").mockImplementation(async (_, version = "head") => ({ timeline: { ...data.timeline!, version } }));
  let fail!: (reason: Error) => void;
  const approve = vi.fn().mockImplementationOnce(() => new Promise((_resolve, reject) => { fail = reject; })).mockResolvedValueOnce({ outcome: "conflict" })
    .mockResolvedValue({ outcome: "applied" });
  useProjectStore.setState({ approve });
  await show();
  await click(suggestion("chg_ready"));
  await act(async () => {});
  const decide = () => container.querySelector('[aria-label="Suggestion"]');
  const said = () => decide()?.querySelector('[role="alert"]')?.textContent;
  await click(buttonIn(decide()!, "Apply")!);
  // While it applies, the button says so and nothing can be pressed twice.
  const applying = buttonIn(decide()!, "Applying…")!;
  expect([applying.disabled, buttonIn(decide()!, "Revise")!.disabled]).toEqual([true, true]);
  await press("a");
  expect(approve).toHaveBeenCalledTimes(1);
  // Esc closes the card, but not while it applies: the card stays up until the apply lands.
  await press("Escape");
  expect(buttonIn(decide()!, "Applying…")).toBeDefined();
  await act(async () => fail(new Error("The engine stopped.")));
  expect(said()).toBe("The engine stopped.");
  expect(buttonIn(decide()!, "Apply")?.disabled).toBe(false);
  // The working cut moved on while it waited: Scarlet redoes it, and the strip says so in place of the last reason.
  await press("a");
  expect(said()).toBe("The video changed while this was waiting. Scarlet is redoing it on the video as it is now.");
  await click(buttonIn(decide()!, "Apply")!);
  expect(approve).toHaveBeenCalledTimes(3);
  expect(decide()).toBeNull();
});

it("plays a suggestion a pass left before it saved its calls, as it does one left after them", async () => {
  finishedPass();
  // The pass proposed a reframing of its own, then saved the part that staged its three calls.
  const pass = data.changes.find(c => c.id === "chg_ready")!;
  const reframe = { ...pass, id: "chg_reframe", description: "Show the host camera full-frame for the intro.", cutReasons: undefined, cutAssessments: undefined,
    ops: [{ op: "updateClip", clipId: "clip_a", patch: { transform: { x: 0, y: 0, scale: 1 } } }], toVersion: "ver_reframe", ranges: [{ start: 0, end: 1 }],
    createdAt: new Date(Date.parse(pass.createdAt!) - 60_000).toISOString() };
  data = { ...data, changes: [...data.changes, reframe],
    tasks: data.tasks.map(t => t.id !== "task_done" ? ["queued", "claimed", "running", "waiting_for_user"].includes(t.state) ? { ...t, state: "done" as const } : t
      : { ...t, instruction: "/dialogue-pass", context: { ...t.context, message: "/dialogue-pass" }, changeIds: [reframe.id, ...t.changeIds] }) };
  useProjectStore.setState({ current: data, refreshHead: vi.fn().mockResolvedValue(undefined) });
  vi.spyOn(api, "timeline").mockImplementation(async (_, version = "head") => ({ timeline: { ...data.timeline!, version } }));
  await show();
  await act(async () => {});
  const unit = () => turnFor("chg_ready").querySelector<HTMLElement>(".unit")!;
  // Its calls wait. The suggestion is in the pass's block with its play mark, and its heading says one waits to be
  // played (2026-11-10: it read as plain words until the pass was applied).
  expect(waitingCount()).toBe("3 need you");
  expect([unit().querySelector(".unit-state")?.textContent, unit().querySelector(".simple-suggest")?.textContent])
    .toEqual(["Suggestion", "Show the host camera full-frame for the intro."]);
  // The line plays it, and the calls stay where they were.
  await click(unit().querySelector(".simple-suggest")!);
  expect(container.querySelector('.edit-card[aria-label="Suggestion"] .edit-card-title')?.textContent).toBe("Show the host camera full-frame for the intro.");
  expect(waitingCount()).toBe("3 need you");
  await press("Escape");
  // The editor sends the first call back, and Scarlet makes the pass again with that cut revised, under the revision's
  // own request. The suggestion is still the pass's, and still plays.
  await event(d => ({ ...d, tasks: [...d.tasks, callRequest("task_revise", 0, { kind: "revise" as const, state: "running" as const, startedAt: new Date().toISOString() })] }));
  await revisedCut("task_revise", "chg_ready", 0, { start: 2.2, end: 3 }, "A cleaner retake, from its first word.");
  await event(d => ({ ...d, tasks: d.tasks.map(t => t.id === "task_revise" ? { ...t, state: "done" as const, finishedAt: new Date().toISOString() } : t) }));
  expect(container.querySelector('.edit-card[aria-label="Suggestion"]')).toBeNull();
  expect([unit().querySelector(".unit-state")?.textContent, unit().querySelector(".simple-suggest")?.textContent])
    .toEqual(["Suggestion", "Show the host camera full-frame for the intro."]);
  await click(unit().querySelector(".simple-suggest")!);
  expect(container.querySelector('.edit-card[aria-label="Suggestion"] .edit-card-title')?.textContent).toBe("Show the host camera full-frame for the intro.");
});

it("closes only the suggestion it applied when the apply lands: a call opened meanwhile is left as it was, open and not paused", async () => {
  finishedPass();
  // The pass left a suggestion besides its calls, and nothing else runs in the project.
  const pass = data.changes.find(c => c.id === "chg_ready")!;
  const reframe = { ...pass, id: "chg_reframe", description: "Show the host camera full-frame for the intro.", cutReasons: undefined, cutAssessments: undefined,
    ops: [{ op: "updateClip", clipId: "clip_a", patch: { transform: { x: 0, y: 0, scale: 1 } } }], toVersion: "ver_reframe", ranges: [{ start: 0, end: 1 }],
    createdAt: new Date(Date.now() + 1000).toISOString() };
  data = { ...data, changes: [...data.changes, reframe],
    tasks: data.tasks.map(t => t.id !== "task_done" ? ["queued", "claimed", "running", "waiting_for_user"].includes(t.state) ? { ...t, state: "done" as const } : t
      : { ...t, instruction: "/dialogue-pass", context: { ...t.context, message: "/dialogue-pass" }, changeIds: [...t.changeIds, reframe.id] }) };
  // The store's own apply: it marks the suggestion applied at the press, and the engine answers later.
  let land!: (answer: unknown) => void;
  vi.spyOn(api, "approveChange").mockImplementation(() => new Promise(resolve => { land = resolve; }) as never);
  useProjectStore.setState({ current: data, refreshHead: vi.fn().mockResolvedValue(undefined) });
  vi.spyOn(api, "timeline").mockImplementation(async (_, version = "head") => ({ timeline: { ...data.timeline!, version } }));
  await show();
  await act(async () => {});
  await click(container.querySelector(".simple-chat .unit .simple-suggest")!);
  await act(async () => {});
  await click(buttonIn(container.querySelector('[aria-label="Suggestion"]')!, "Apply")!);
  expect(container.querySelector('[aria-label="Suggestion"]')).toBeNull();
  // While the engine works, ↓ opens the pass's first call. It can't be decided until the apply has landed.
  await press("ArrowDown");
  expect(call().textContent).toContain("A clean retake.");
  expect(buttonIn(call(), "Keep")!.disabled).toBe(true);
  const pause = vi.spyOn(player, "pause");
  await act(async () => land({ change: { ...reframe, state: "approved" }, project: data.project, outcome: "applied" }));
  expect(call().textContent).toContain("A clean retake.");
  expect(buttonIn(call(), "Keep")!.disabled).toBe(false);
  expect(pause).not.toHaveBeenCalled();
});

it("leaves a clip the editor started from Media playing when a suggestion's apply lands", async () => {
  vi.spyOn(api, "timeline").mockImplementation(async (_, version = "head") => ({ timeline: { ...data.timeline!, version } }));
  // The store marks the suggestion applied at the press, and the engine answers later.
  let land!: (answer: unknown) => void;
  vi.spyOn(api, "approveChange").mockImplementation(() => new Promise(resolve => { land = resolve; }) as never);
  useProjectStore.setState({ refreshHead: vi.fn().mockResolvedValue(undefined) });
  await show();
  await click(suggestion("chg_ready"));
  await act(async () => {});
  await click(buttonIn(container.querySelector('[aria-label="Suggestion"]')!, "Apply")!);
  expect(container.querySelector('[aria-label="Suggestion"]')).toBeNull();
  // While the engine works, the editor plays a clip from Media. Nothing they review is on screen then.
  await openMedia();
  await act(async () => { await vi.dynamicImportSettled(); });
  await click(await vi.waitFor(() => { const b = container.querySelector<HTMLButtonElement>('button[aria-label^="Preview source"]'); if (!b) throw new Error("no Media row yet"); return b; }));
  expect(container.querySelector('[aria-label="Source preview"]')).not.toBeNull();
  const pause = vi.spyOn(player, "pause");
  await act(async () => land({ change: { ...data.changes.find(c => c.id === "chg_ready")!, state: "approved" }, project: data.project, outcome: "applied" }));
  // The clip isn't the change that was applied: the landing leaves it up and doesn't pause it.
  expect(container.querySelector('[aria-label="Source preview"]')).not.toBeNull();
  expect(pause).not.toHaveBeenCalled();
});

it("keeps Scarlet's reply to two lines however long it is, and opens it in full on a click", async () => {
  // A reply that runs past its two lines, as the window measures it.
  const tooLong = vi.spyOn(Element.prototype, "scrollHeight", "get").mockReturnValue(900);
  await show();
  const reply = () => container.querySelector<HTMLElement>(".simple-chat .said")!;
  const words = reply().textContent;
  expect(words!.length).toBeGreaterThan(0);
  // Folded, it says there is more to it only by its ellipsis and the pointer: there is no button.
  expect([reply().classList.contains("is-clipped"), reply().getAttribute("aria-expanded"), reply().title]).toEqual([true, "false", "Show all of it"]);
  expect(reply().closest(".unit, .simple-turn")!.querySelector(".said button, .said + button")).toBeNull();
  // A click opens the whole reply, and the next folds it again. The words are the same either way.
  await click(reply());
  expect([reply().classList.contains("is-open"), reply().getAttribute("aria-expanded"), reply().title, reply().textContent]).toEqual([true, "true", "", words]);
  await click(reply());
  expect([reply().classList.contains("is-open"), reply().getAttribute("aria-expanded")]).toEqual([false, "false"]);
  // A reply that fits is plain words: nothing to open.
  tooLong.mockRestore();
  await act(async () => root.unmount());
  root = createRoot(container);
  await show();
  expect([reply().className.includes("is-clipped"), reply().getAttribute("aria-expanded"), reply().onclick]).toEqual([false, null, null]);
});

it("leaves a flagged edit that's open where it is when need you is pressed, as a pass does", async () => {
  appliedEdits();
  // Two of the request's three edits ask for a look.
  vi.spyOn(api, "threadEdits").mockImplementation(async (_project, threadId) => ({ version: data.project.head!,
    edits: threadId !== threadWith("chg_approved_2").id ? [] : [
      { changeId: "chg_approved_2", spot: 0, label: "music bed", range: { start: 0, end: 16 }, previous: [] },
      { changeId: "chg_approved_2", spot: 1, label: "captions", range: { start: 0.2, end: 2.4 }, previous: [], check: "The second line runs long" },
      { changeId: "chg_approved_2", spot: 2, label: "wrap", range: { start: 11.5, end: 16 }, previous: [], check: CHECK, summary: SUMMARY },
    ] }));
  await show();
  await act(async () => {});
  const rows = () => [...editRows()];
  // The editor opens the second of the flagged edits in the Priority list, then presses Needs review.
  await click(rowNamed("wrap"));
  await act(async () => {});
  expect(openTitle()).toBe("wrap");
  await openWaiting();
  await act(async () => {});
  // All stays active, and the flagged edit they had open stays open: it doesn't jump back to the first.
  expect(rows().map(columnWords)).toEqual(["captions", "wrap", "music bed"]);
  expect(openTitle()).toBe("wrap");
  // With a confident edit open, pressing Needs review jumps to the first waiting edit.
  await click(rowNamed("music bed"));
  await act(async () => {});
  expect(openTitle()).toBe("music bed");
  await openWaiting();
  await act(async () => {});
  expect(openTitle()).toBe("captions");
});

/** One applied cut, 10–12.4 s on the version before it, as its request's only edit. */
const oneAppliedCut = () => {
  flagged();
  useProjectStore.setState({ current: data });
  vi.spyOn(api, "threadEdits").mockResolvedValue({ version: data.project.head!, edits: [
    { changeId: "chg_approved_2", spot: 0, label: "Keep the image test", range: { start: 8, end: 12 }, at: 10,
      beforeCut: { version: "v_before", removed: { start: 10, end: 12.4 } }, previous: [] },
  ] });
};
it("plays the calls still waiting round an open edit as Scarlet staged them, and shows each as a gap that opens it", async () => {
  // Retakes a waiting call takes out looked missed while the editor reviewed a zoom over them (2026-11-23).
  flagged();
  data = { ...data, changes: data.changes.map(c => c.id === "chg_ready" ? { ...c, cutAssessments: c.cutAssessments!.map(a =>
    a.index === 1 ? { ...a, start: 9, end: 11 } : a) } : c) };
  useProjectStore.setState({ current: data });
  vi.spyOn(api, "threadEdits").mockResolvedValue({ version: data.project.head!, edits: [
    { changeId: "chg_approved_2", spot: 0, label: "Zoom in on the price", range: { start: 8, end: 14 }, previous: [] },
  ] });
  const passage = vi.spyOn(player, "previewRange");
  await show();
  await click(buttonIn(turnFor("chg_approved_2"), "See edit")!);
  await act(async () => {});
  expect(passage.mock.lastCall?.[5]).toEqual([{ start: 9, end: 11 }, { start: 598, end: 602.5 }]);
  const gap = container.querySelector<HTMLElement>(".simple-timeline-gap.is-call")!;
  expect(gap.classList.contains("is-skipped")).toBe(true);
  expect(gap.textContent).toBe("Cut at 0:09");
  // A press on it opens the call.
  await act(async () => { gap.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0, isPrimary: true })); });
  await act(async () => {});
  expect(container.querySelector(".edit-card")?.textContent).toContain("Cut 0:09");
});
/** The waiting pass's two calls, which an open applied cut's After steps over as staged once the editor plays on. */
const waitingCallCuts = [{ start: 230, end: 233 }, { start: 598, end: 602.5 }];

it("plays a cut again from the top when the line of the request that made it is pressed again: unlit, its words still open", async () => {
  idle();
  // A request made an edit. A follow-up in the same conversation, about no one cut or edit, then took a cut out.
  const base = data.tasks.find(t => t.id === "task_done")!;
  const now = new Date().toISOString();
  const asked = (id: string, text: string, changeId: string, at = base.createdAt) => ({ ...base, id, kind: "edit" as const, summary: null, instruction: text,
    createdAt: at, startedAt: at, finishedAt: at, context: { threadId: "task_made", message: text }, changeIds: [changeId] });
  data = { ...data, tasks: [...data.tasks, asked("task_made", "Add a music bed.", "chg_approved_2"), asked("task_follow", "Take out the false start too.", "chg_follow", now)],
    changes: [...data.changes, { ...data.changes.find(c => c.id === "chg_approved_2")!, id: "chg_follow", taskId: "task_follow", threadId: "task_made",
      description: "Cut the false start", timelineEdits: [{ label: "The false start", range: { start: 8, end: 12 } }], createdAt: now, updatedAt: now }] };
  useProjectStore.setState({ current: data });
  vi.spyOn(api, "threadEdits").mockImplementation(async (_project, threadId) => ({ version: data.project.head!, edits: threadId !== "task_made" ? [] : [
    { changeId: "chg_approved_2", spot: 0, label: "music bed", range: { start: 0, end: 16 }, previous: [] },
    { changeId: "chg_follow", spot: 0, label: "The false start", range: { start: 8, end: 12 }, at: 10,
      beforeCut: { version: "v_before", removed: { start: 10, end: 12.4 } }, previous: [] },
  ] }));
  vi.spyOn(api, "timeline").mockResolvedValue({ timeline: { ...data.timeline!, version: "v_before" } } as never);
  const audition = vi.spyOn(player, "audition");
  await show();
  await act(async () => {});
  // The follow-up has no list of its own: its line opens the cut it made.
  const line = () => container.querySelector<HTMLButtonElement>('.unit[data-run="task_follow"] .req-result button')!;
  expect([line().textContent, line().title]).toEqual(["The false start", "Show on the timeline"]);
  await click(line());
  await act(async () => {});
  expect(container.querySelector(".simple-on-video")?.textContent).toBe("Showing “The false start” · After");
  expect(boxTag()).toBe("Cut at 0:10");
  await press("\\");
  await click(transcriptLink());
  expect([beforeIcon(editPanel()!)?.[2], transcriptLink().getAttribute("aria-expanded")]).toEqual(["true", "true"]);
  const plays = audition.mock.calls.length, band = container.querySelector(".simple-timeline-band")?.getAttribute("style");
  // Pressed again, the line plays the cut again from the top as its row would: as the video runs, unlit, with its
  // words still open, the timeline still on the cut and the message box still on it.
  await click(line());
  await act(async () => {});
  expect([beforeIcon(editPanel()!)?.[2], transcriptLink().getAttribute("aria-expanded")]).toEqual(["false", "true"]);
  expect(audition.mock.calls.length).toBe(plays + 1);
  expect(audition.mock.lastCall?.[0]).toEqual({ start: 8, end: 15.4, skips: [{ start: 10, end: 12.4, removed: true }] });
  expect(container.querySelector(".simple-timeline-band")?.getAttribute("style")).toBe(band);
  expect(boxTag()).toBe("Cut at 0:10");
  // Every press of the line aims an empty box at its cut, as the first did: a tag taken off the box is back.
  await act(async () => composer.props!.onClearTarget!());
  expect(boxTag()).toBeUndefined();
  await click(line());
  await act(async () => {});
  expect([boxTag(), beforeIcon(editPanel()!)?.[2]]).toEqual(["Cut at 0:10", "false"]);
  // Esc is what closes it. Opened again from the line, it plays as the video runs, with its words folded.
  await press("Escape");
  expect(editPanel()).toBeNull();
  await click(line());
  await act(async () => {});
  expect([beforeIcon(editPanel()!)?.[2], transcriptLink().getAttribute("aria-expanded")]).toEqual(["false", "false"]);
});

it("folds a call's words again when the call is opened again", async () => {
  flagged();
  useProjectStore.setState({ current: data });
  await show();
  await act(async () => {});
  await reviewCalls();
  const words = () => call().querySelector<HTMLButtonElement>(".edit-card-words")!;
  await click(words());
  expect(words().getAttribute("aria-expanded")).toBe("true");
  await press("Escape");
  await reviewCalls();
  expect(words().getAttribute("aria-expanded")).toBe("false");
});

it("plays a call again when its open row is pressed again, and leaves it open with its words and the timeline where they are", async () => {
  finishedPass();
  const audition = vi.spyOn(player, "audition");
  await show();
  await act(async () => {});
  await reviewCalls();
  const row = () => passRows().find(r => r.getAttribute("aria-current"))!;
  const words = () => call().querySelector<HTMLButtonElement>(".edit-card-words")!;
  await click(words());
  const plays = audition.mock.calls.length, band = container.querySelector(".simple-timeline-band")?.getAttribute("style");
  expect(plays).toBeGreaterThan(0);
  await click(row());
  await act(async () => {});
  expect(container.querySelector('[aria-label="Call"]')).not.toBeNull();
  expect(row()).toBeDefined();
  expect(words().getAttribute("aria-expanded")).toBe("true");
  // The same listen, started over.
  expect(audition.mock.calls.length).toBe(plays + 1);
  expect(audition.mock.lastCall).toEqual([audition.mock.calls[plays - 1]![0], expect.any(Number)]);
  expect(container.querySelector(".simple-timeline-band")?.getAttribute("style")).toBe(band);
  // Esc is what closes it.
  await press("Escape");
  expect(container.querySelector('[aria-label="Call"]')).toBeNull();
});

it("leaves the Before key alone until the version before a cut has arrived", async () => {
  oneAppliedCut();
  let arrive = () => {};
  vi.spyOn(api, "timeline").mockImplementation(() => new Promise(resolve => { arrive = () => resolve({ timeline: { ...data.timeline!, version: "v_before" } } as never); }));
  const audition = vi.spyOn(player, "audition");
  await show();
  await click(buttonIn(turnFor("chg_approved_2"), "See edit")!);
  await act(async () => {});
  // Nothing to play Before on yet: the key does what the disabled icon does, nothing.
  const shown = container.querySelector(".watch-monitor")!.textContent;
  await press("\\");
  expect(container.querySelector(".watch-monitor")!.textContent).toBe(shown);
  expect(container.textContent).not.toContain("Opening Before");
  await act(async () => arrive());
  await act(async () => {});
  expect(beforeIcon(editPanel()!)?.[2]).toBe("false");
  expect(audition).toHaveBeenLastCalledWith({ start: 8, end: 15.4, skips: [{ start: 10, end: 12.4, removed: true }], beyond: waitingCallCuts }, expect.any(Number));
});

it("keeps a cut's card open while the version before it loads: ← → and the timeline are the player's, and only Esc closes it", async () => {
  oneAppliedCut();
  let arrive = () => {};
  vi.spyOn(api, "timeline").mockImplementation((_, version = "head") => new Promise(resolve => {
    const answer = () => resolve({ timeline: { ...data.timeline!, version } } as never);
    if (version === "v_before") arrive = answer; else answer();
  }));
  const seek = vi.spyOn(player, "seek");
  const audition = vi.spyOn(player, "audition");
  await show();
  await click(buttonIn(turnFor("chg_approved_2"), "See edit")!);
  await act(async () => {});
  expect(editPanel()).not.toBeNull();
  expect(audition).not.toHaveBeenCalled();
  // → skips one second while the version before the cut is on its way. The card stays open.
  seek.mockClear();
  await press("ArrowRight");
  expect(seek).toHaveBeenCalledWith(1, true);
  expect(editPanel()).not.toBeNull();
  // A press on the timeline moves the player, and the card stays open too.
  seek.mockClear();
  const slider = container.querySelector<HTMLElement>(".timeline-slider")!;
  slider.getBoundingClientRect = () => ({ left: 0, width: 1000 }) as DOMRect;
  slider.setPointerCapture = () => {};
  for (const type of ["pointerdown", "pointerup"]) {
    await act(async () => { slider.dispatchEvent(new PointerEvent(type, { bubbles: true, isPrimary: true, button: 0, pointerId: 1, clientX: 250 })); });
  }
  expect(seek).toHaveBeenCalledWith(expect.any(Number), true);
  expect(editPanel()).not.toBeNull();
  // Once the version arrives, the cut plays on it as it does when it opens.
  await act(async () => arrive());
  for (let i = 0; i < 4; i++) await act(async () => {});
  expect(audition).toHaveBeenLastCalledWith({ start: 8, end: 15.4, skips: [{ start: 10, end: 12.4, removed: true }], beyond: waitingCallCuts }, expect.any(Number));
  // Esc is what closes it.
  await press("Escape");
  expect(editPanel()).toBeNull();
});

it("says so in a cut's words when the version before it can't be loaded, offers Retry transcript, and gives its card no Before/After", async () => {
  oneAppliedCut();
  // Two people speak around the join, which would tag the words with their names.
  vi.spyOn(api, "transcript").mockImplementation(async mediaId => {
    const transcript = buildDb().transcripts[mediaId]!;
    return { ...transcript, segments: transcript.segments.map(s => ({ ...s, words: s.words.map((w, i) => ({ ...w, speaker: i % 2 ? "Guest" : "Matt" })) })) };
  });
  let failing = true;
  const version = vi.spyOn(api, "timeline").mockImplementation(async (_, v = "head") => {
    if (v === "v_before" && failing) throw new Error("The engine is restarting.");
    return { timeline: { ...data.timeline!, version: v } } as never;
  });
  const audition = vi.spyOn(player, "audition");
  await show();
  await click(buttonIn(turnFor("chg_approved_2"), "See edit")!);
  for (let i = 0; i < 4; i++) await act(async () => {});
  expect(version.mock.calls.filter(([, v]) => v === "v_before").length).toBeGreaterThan(0);
  const monitor = container.querySelector<HTMLElement>(".watch-monitor")!;
  expect(monitor.querySelector('[role="alert"]')?.textContent).toBe("Couldn’t open Before.");
  // Every retry on the picture reads just "Retry", so this one is told apart by the bar it is on.
  const loadRetry = () => monitor.querySelector<HTMLButtonElement>(".cut-load-error button");
  expect(loadRetry()?.textContent).toBe("Retry");
  // A cut's card has no Before/After switch: its one icon waits for a version to play it on, as while that loads,
  // and \ plays no Before of anyone else's meanwhile.
  const card = editPanel()!;
  expect(card.querySelector(".compare-switch")).toBeNull();
  expect(beforeIcon(card)).toEqual(["BeforeAfter\\", "Before", "false", "Play Before (\\)"]);
  expect(card.querySelector<HTMLButtonElement>(".edit-card-before")!.disabled).toBe(true);
  await press("\\");
  for (let i = 0; i < 4; i++) await act(async () => {});
  expect(container.textContent).not.toMatch(/Opening Before…|Retry Before/);
  expect(audition).not.toHaveBeenCalled();
  // Its words say there is nothing to read them on, with why on hover, and ask again, as a call's do. Nothing is
  // read on the video as it runs now meanwhile: no speaker tags and no second join mark.
  await click(transcriptLink());
  for (let i = 0; i < 4; i++) await act(async () => {});
  const passage = () => editPanel()!.querySelector<HTMLElement>(".thread-passage")!;
  expect([passage().querySelector(".edit-passage-cut")?.textContent, passage().querySelector(".edit-passage-wait"),
    buttonIn(passage(), "Retry transcript")?.title]).toEqual(["2.4 s", null, "The engine is restarting."]);
  expect(passage().querySelector(".review-voice, .review-join, .review-passage")).toBeNull();
  // Asked again, the version comes in: the cut plays on it and its icon works.
  failing = false;
  await click(buttonIn(passage(), "Retry transcript")!);
  for (let i = 0; i < 4; i++) await act(async () => {});
  expect(buttonIn(passage(), "Retry transcript")).toBeUndefined();
  expect(loadRetry()).toBeNull();
  expect(editPanel()!.querySelector<HTMLButtonElement>(".edit-card-before")!.disabled).toBe(false);
  expect(audition).toHaveBeenLastCalledWith({ start: 8, end: 15.4, skips: [{ start: 10, end: 12.4, removed: true }], beyond: waitingCallCuts }, expect.any(Number));
});

it("reads nothing of a cut's words on the video as it runs now while the version before it loads", async () => {
  oneAppliedCut();
  // Two people speak around the join, which would tag the words with their names.
  vi.spyOn(api, "transcript").mockImplementation(async mediaId => {
    const transcript = buildDb().transcripts[mediaId]!;
    return { ...transcript, segments: transcript.segments.map(s => ({ ...s, words: s.words.map((w, i) => ({ ...w, speaker: i % 2 ? "Guest" : "Matt" })) })) };
  });
  vi.spyOn(api, "timeline").mockImplementation((_, version = "head") => version === "v_before" ? new Promise(() => {})
    : Promise.resolve({ timeline: { ...data.timeline!, version } } as never));
  await show();
  await click(buttonIn(turnFor("chg_approved_2"), "See edit")!);
  await act(async () => {});
  await click(transcriptLink());
  for (let i = 0; i < 6; i++) await act(async () => {});
  // The mark stands alone and says the words are on their way: no words, speaker tags or join mark of the working cut.
  const passage = editPanel()!.querySelector<HTMLElement>(".thread-passage")!;
  expect([passage.querySelector(".edit-passage-cut")?.textContent, passage.querySelector(".edit-passage-wait")?.textContent]).toEqual(["2.4 s", "Loading the words…"]);
  expect(passage.querySelector(".review-voice, .review-join, .review-passage")).toBeNull();
});

it("works the suggestion's card as an edit's: it plays as it opens, its keys are named on hover, and \\ switches Before and After", async () => {
  vi.spyOn(api, "timeline").mockImplementation(async (_, version = "head") => ({ timeline: { ...data.timeline!, version } }));
  const play = vi.spyOn(player, "play");
  await show();
  // The line says "Play this suggestion", and it does, as an edit's row plays its edit: once the suggested version is up.
  expect(suggestion("chg_ready").title).toBe("Play this suggestion");
  await click(suggestion("chg_ready"));
  await act(async () => {});
  expect(play).toHaveBeenCalledTimes(1);
  const strip = container.querySelector<HTMLElement>('[aria-label="Suggestion"]')!;
  // There is no Close: Esc closes it. Revise and Apply show their keys beside their labels and name them on hover, and
  // Before/After shows its key inside it.
  expect(buttonIn(strip, "Close")).toBeUndefined();
  expect([...strip.querySelectorAll(".simple-key, kbd")].map(k => k.closest(".edit-card-before") ? k.textContent : "elsewhere")).toEqual(["\\"]);
  expect([...strip.querySelectorAll(".review-actions button")].map(b => [b.textContent, b.getAttribute("aria-keyshortcuts"), b.getAttribute("title")]))
    .toEqual([["Revise", "R", "Revise (R)"], ["Apply", "A", "Apply (A)"]]);
  expect(compareButton(strip).getAttribute("aria-keyshortcuts")).toBe("\\");
  expect(beforeIcon(strip)).toEqual(["BeforeAfter\\", "Before", "false", "Play Before (\\)"]);
  await press("\\");
  expect(beforeIcon(strip)).toEqual(["BeforeAfter\\", "Before", "true", "Back to After (\\)"]);
  await press("\\");
  await act(async () => {});
  expect(beforeIcon(strip)).toEqual(["BeforeAfter\\", "Before", "false", "Play Before (\\)"]);
  // Only the press on the line played it: a switch of sides is no press to play.
  expect(play).toHaveBeenCalledTimes(1);
});

it("plays a suggestion only on the editor's press on its line: its card comes back paused after an apply the engine refused", async () => {
  vi.spyOn(api, "timeline").mockImplementation(async (_, version = "head") => ({ timeline: { ...data.timeline!, version } }));
  // The store's own apply runs: it takes the suggestion off the screen at the press, and puts it back when the engine refuses.
  let refuse!: (reason: Error) => void;
  vi.spyOn(api, "approveChange").mockImplementation(() => new Promise((_resolve, reject) => { refuse = reject; }) as never);
  const play = vi.spyOn(player, "play");
  await show();
  await click(suggestion("chg_ready"));
  await act(async () => {});
  expect(play).toHaveBeenCalledTimes(1);
  const strip = () => container.querySelector<HTMLElement>('[aria-label="Suggestion"]');
  await click(buttonIn(strip()!, "Apply")!);
  expect(strip()).toBeNull();
  await act(async () => refuse(new Error("The engine stopped.")));
  await act(async () => {});
  // The strip is back with the reason. Nobody pressed play, so it waits where it begins.
  expect(strip()?.querySelector('[role="alert"]')?.textContent).toBe("The engine stopped.");
  expect(play).toHaveBeenCalledTimes(1);
  // A revision that changes nothing brings it back the same way: the suggestion leaves while Scarlet has it and
  // returns as it was, paused.
  await event(d => ({ ...d, changes: d.changes.map(c => c.id === "chg_ready" ? { ...c, state: "revising" as const } : c) }));
  expect(strip()).toBeNull();
  await event(d => ({ ...d, changes: d.changes.map(c => c.id === "chg_ready" ? { ...c, state: "ready" as const } : c) }));
  await act(async () => {});
  expect(strip()).not.toBeNull();
  expect(play).toHaveBeenCalledTimes(1);
  // Its line puts it away, and pressed again plays it from where it begins.
  await click(suggestion("chg_ready"));
  expect(strip()).toBeNull();
  await click(suggestion("chg_ready"));
  await act(async () => {});
  expect(play).toHaveBeenCalledTimes(2);
});

it("keeps an open edit's card up, paused, while its markers load again for a new working cut", async () => {
  earlierRequestOnly(false);
  const later = laterRequest("chg_later", false);
  await show();
  await act(async () => {});
  await click(editRows()[1]!);
  await act(async () => {});
  expect(openTitle()).toBe("captions");
  // The editor paused it. Another request's edit then lands, and every request's markers are asked for again.
  await act(async () => player.pause());
  const play = vi.spyOn(player, "play");
  const passage = vi.spyOn(player, "previewRange");
  later.hold(later.earlier);
  await headMoves("ver_next");
  // While they load the card stays where it is: it doesn't blink out and come back.
  expect(editPanel()).not.toBeNull();
  expect(openTitle()).toBe("captions");
  await later.release();
  await act(async () => {});
  expect(openTitle()).toBe("captions");
  // And the edit isn't played again from its top.
  expect(play).not.toHaveBeenCalled();
  expect(passage.mock.calls.filter(call => call[2] !== undefined)).toEqual([]);
});

/**
 * An applied cut that is open, and what the engine lists once a revision of it lands: `revised` takes its place, linked
 * to it through `previous`, and the edit moves on to the version the revision made.
 */
const openCutThenRevise = async () => {
  const cut = { op: "rippleDelete" as const, start: 10, end: 12.4 };
  const before = { ...data.timeline!, version: "v_before" };
  const working = { ...applyOps(before, [cut]), version: data.project.head! };
  data = { ...data, timeline: working, changes: data.changes.map(c => c.id === "chg_approved_2"
    ? { ...c, ops: [cut], fromVersion: "v_before", toVersion: working.version, appliedVersion: working.version,
      timelineEdits: undefined, approvedSpots: undefined, appliedReview: undefined, cutReasons: [{ ...cut, reason: "Keep the image test" }] } : c) };
  useProjectStore.setState({ current: data });
  let listed: object[] = [{ changeId: "chg_approved_2", spot: 0, label: "Keep the image test", range: { start: 8.5, end: 11.5 }, at: 10,
    beforeCut: { version: "v_before", removed: { start: 10, end: 12.4 } }, previous: [] }];
  vi.spyOn(api, "threadEdits").mockImplementation(async () => ({ version: useProjectStore.getState().current!.project.head!, edits: listed as never }));
  vi.spyOn(api, "timeline").mockImplementation(async (_, version) => ({ timeline: version === "v_before" ? before : { ...working, version: version! } }));
  const spies = { audition: vi.spyOn(player, "audition"), passage: vi.spyOn(player, "previewRange"), play: vi.spyOn(player, "play") };
  await show();
  await click(buttonIn(turnFor("chg_approved_2"), "See edit")!);
  await act(async () => {});
  // Opening it played it once. The editor then paused it and sent a note on it.
  expect(spies.play).toHaveBeenCalledTimes(1);
  await act(async () => player.pause());
  spies.play.mockClear();
  const lands = async (revised: object) => {
    listed = [{ label: "Keep the image test", ...revised, changeId: "chg_revised", spot: 0, previous: [{ changeId: "chg_approved_2", spot: 0 }] }];
    await headMoves("ver_revised");
    await act(async () => {});
    await act(async () => {});
  };
  return { ...spies, lands, was: working.version };
};

it("keeps an open cut's timeline and the editor's zoom as they were when another request's save lands, until its new earlier version is in", async () => {
  const { play } = await openCutThenRevise();
  const zoomed = async () => { await act(async () => { await new Promise(done => setTimeout(done, 400)); }); };
  const zoom = () => container.querySelector(".timeline-zoom-level")!.textContent;
  const band = () => container.querySelector(".simple-timeline-band")?.getAttribute("style");
  await zoomed();
  await click(container.querySelector('[aria-label="Zoom in"]')!);
  await zoomed();
  const panel = container.querySelector(".timeline-panel"), was = zoom(), cutBand = band();
  expect(panel).not.toBeNull();
  expect(cutBand).toBeTruthy();
  // Another request's edit is saved. The engine lays the open cut's earlier version on the latest video, which is a new
  // version of it, and the window has yet to read that one.
  const { timeline: before } = await api.timeline(data.id, "v_before");
  let arrives!: () => void;
  const read = new Promise<void>(done => { arrives = done; });
  const others = vi.mocked(api.timeline).getMockImplementation()!;
  vi.mocked(api.timeline).mockImplementation(async (id, version, signal) => {
    if (version !== "v_before_latest") return others(id, version, signal);
    await read;
    return { timeline: { ...before, version } };
  });
  vi.mocked(api.threadEdits).mockImplementation(async () => ({ version: useProjectStore.getState().current!.project.head!, edits: [
    { changeId: "chg_approved_2", spot: 0, label: "Keep the image test", range: { start: 8.5, end: 11.5 }, at: 10,
      beforeCut: { version: "v_before_latest", removed: { start: 10, end: 12.4 } }, previous: [] }] }));
  await headMoves("ver_another");
  await act(async () => {});
  await act(async () => {});
  expect(vi.mocked(api.timeline).mock.calls.some(call => call[1] === "v_before_latest")).toBe(true);
  // The cut stays on screen on the version it was on: the timeline isn't built for the video without it, and back.
  expect(container.querySelector(".timeline-panel")).toBe(panel);
  expect(band()).toBe(cutBand);
  await act(async () => arrives());
  await act(async () => {});
  await zoomed();
  expect(band()).toBe(cutBand);
  expect(zoom()).toBe(was);
  expect(play).not.toHaveBeenCalled();
});

it("takes up an open cut as it was when its revision lands, and doesn't play it again", async () => {
  const { audition, play, lands, was } = await openCutThenRevise();
  // The revised cut takes out less, on the version the edit was on before the revision. Both take a moment to arrive.
  await lands({ range: { start: 8.9, end: 11.9 }, at: 10.4, beforeCut: { version: was, removed: { start: 10.4, end: 10.8 } } });
  expect([openTitle(), editsColumn().querySelector(".simple-pass-list > li > button.is-on .edit-version")?.textContent]).toEqual(["Keep the image test", "v2"]);
  // It is the listen the editor started: the new cut is taken up where the playhead was, and nothing tells it to play.
  expect(play).not.toHaveBeenCalled();
  expect(audition).toHaveBeenLastCalledWith(expect.objectContaining({ start: 8.4, skips: [{ start: 10.4, end: 10.8, removed: true }] }), expect.any(Number), true);
  // The side the editor was on stays theirs too, and pressing the row again plays the cut from its top.
  expect(beforeIcon(editPanel()!)).toEqual(["BeforeAfter\\", "Before", "false", "Play Before (\\)"]);
  await click(rowNamed("Keep the image test"));
  expect(play).toHaveBeenCalledTimes(1);
  expect(audition.mock.calls.at(-1)).toHaveLength(2);
});

it("takes up an open cut as it was when its revision puts footage back, so it is no longer a cut", async () => {
  const { audition, passage, play, lands } = await openCutThenRevise();
  const listens = audition.mock.calls.length;
  await lands({ range: { start: 9.6, end: 10.8 }, kind: "restore" });
  // The card now has an edit's Before/After controls and the player includes the restored footage, with two seconds before it and up to three after.
  // It takes up the listen already in progress.
  expect(editPanel()!.querySelector(".edit-card-length")).toBeNull();
  expect(editPanel()!.querySelector(".edit-card-words")).toBeNull();
  expect(beforeIcon(editPanel()!)).toEqual(["BeforeAfter\\", "Before", "false", "Play Before (\\)"]);
  expect(audition).toHaveBeenCalledTimes(listens);
  expect(passage).toHaveBeenLastCalledWith({ start: 7.6, end: 13.6 }, expect.any(Number), undefined, true);
  expect(play).not.toHaveBeenCalled();
  // Its row pressed again plays the passage from its top, as any edit's does.
  await click(rowNamed("Keep the image test"));
  expect(passage).toHaveBeenLastCalledWith({ start: 7.6, end: 13.6 }, expect.any(Number), undefined, false);
  expect(play).toHaveBeenCalledTimes(1);
});

it("takes up an open edit that isn't a cut as it was when its revision moves its passage", async () => {
  const edits = appliedEdits();
  const passage = vi.spyOn(player, "previewRange"), play = vi.spyOn(player, "play");
  await show();
  await click(rowNamed("captions"));
  await act(async () => {});
  expect(openTitle()).toBe("captions");
  expect(passage).toHaveBeenLastCalledWith({ start: 0, end: 5.4 }, expect.any(Number), undefined, false);
  // The editor paused it, part-way through.
  await act(async () => { player.seek(1.5, true); player.pause(); });
  play.mockClear();
  // The revision moves the captions and their surrounding preview later. The engine lists it in the same edit's place.
  edits.mockImplementation(async (_project, threadId) => ({ version: useProjectStore.getState().current!.project.head!,
    edits: threadId !== threadWith("chg_approved_2").id ? [] : [
      { changeId: "chg_approved_2", spot: 0, label: "music bed", range: { start: 0, end: 16 }, previous: [] },
      { changeId: "chg_revised", spot: 0, label: "captions", range: { start: 1.25, end: 2.75 }, previous: [{ changeId: "chg_approved_2", spot: 1 }] },
      { changeId: "chg_approved_2", spot: 2, label: "wrap", range: { start: 11.5, end: 16 }, previous: [], check: CHECK, summary: SUMMARY },
    ] }));
  await headMoves("ver_revised");
  await act(async () => {});
  expect(openTitle()).toBe("captions");
  expect(passage).toHaveBeenLastCalledWith({ start: 0, end: 5.75 }, expect.any(Number), undefined, true);
  expect(play).not.toHaveBeenCalled();
  // Closed and opened again, it plays from its top.
  await press("Escape");
  await click(rowNamed("captions"));
  await act(async () => {});
  expect(passage).toHaveBeenLastCalledWith({ start: 0, end: 5.75 }, expect.any(Number), undefined, false);
  expect(play).toHaveBeenCalledTimes(1);
});

it("plays an open edit on without a break when a new working cut lands while it plays, and takes the new one up once paused", async () => {
  appliedEdits();
  const passage = vi.spyOn(player, "previewRange");
  await show();
  await click(rowNamed("captions"));
  await act(async () => {});
  await fileLoads();
  expect(passage).toHaveBeenLastCalledWith({ start: 0, end: 5.4 }, expect.any(Number), undefined, false);
  await act(async () => player.seek(1.5, true));
  const was = player.element()!;
  expect(was.paused).toBe(false);
  const listens = passage.mock.calls.length;
  // Another request's edit lands while it plays, as a pass's saves do a few times a second: the same player plays on.
  await headMoves("ver_next");
  await headMoves("ver_after_next");
  await act(async () => {});
  expect(player.element()).toBe(was);
  expect(passage).toHaveBeenCalledTimes(listens);
  expect([was.paused, usePlayerStore.getState().time]).toEqual([false, 1.5]);
  // Paused, the newest working cut is put up where it was, and stays paused.
  await pauses();
  await act(async () => {});
  expect(player.element()).not.toBe(was);
  expect(passage).toHaveBeenLastCalledWith({ start: 0, end: 5.4 }, expect.any(Number), undefined, true);
  expect([player.element()!.paused, usePlayerStore.getState().time]).toEqual([true, 1.5]);
});

it("plays an open edit on without a break when a request about another of its edits lands while it plays", async () => {
  madeRequest();
  // The engine lists a request's edits on the working cut as it is now, not the one held on screen while the video plays.
  vi.mocked(api.threadEdits).mockImplementation(async (_project, threadId) => ({ version: useProjectStore.getState().current!.project.head!,
    edits: threadId !== threadWith("chg_approved_2").id ? [] : [
      { changeId: "chg_approved_2", spot: 0, label: "music bed", range: { start: 0, end: 16 }, previous: [] },
      { changeId: "chg_approved_2", spot: 1, label: "captions", range: { start: 0.2, end: 2.4 }, previous: [] },
      { changeId: "chg_approved_2", spot: 2, label: "wrap", range: { start: 11.5, end: 16 }, previous: [], check: CHECK, summary: SUMMARY },
    ] }));
  const passage = vi.spyOn(player, "previewRange");
  await show();
  await click(rowNamed("captions"));
  await act(async () => {});
  await fileLoads();
  expect(openTitle()).toBe("captions");
  await act(async () => player.seek(1.5, true));
  const was = player.element()!;
  expect(was.paused).toBe(false);
  const listens = passage.mock.calls.length;
  // A note on the wrap, sent earlier, lands as a new edit of the same request while the captions play.
  const made = data.changes.find(c => c.id === "chg_approved_2")!;
  const wrapFix = { ...made, id: "chg_wrap_fix", taskId: "task_made", fromVersion: made.appliedVersion ?? made.toVersion, toVersion: "ver_next", appliedVersion: "ver_next",
    description: "Let the wrap's last word finish", timelineEdits: [{ label: "wrap", range: { start: 11.5, end: 16 } }],
    createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
  await event(d => ({ ...d, changes: [...d.changes, wrapFix], project: { ...d.project, head: "ver_next" }, timeline: { ...d.timeline!, version: "ver_next" } }));
  await act(async () => {});
  await act(async () => {});
  // The card stays open on the captions and the same listen plays on.
  expect(openTitle()).toBe("captions");
  expect(editPanel()).not.toBeNull();
  expect(player.element()).toBe(was);
  expect(passage).toHaveBeenCalledTimes(listens);
  expect([was.paused, usePlayerStore.getState().time]).toEqual([false, 1.5]);
  // Paused, the newest working cut comes up, with the card still on the captions and the video still paused.
  await pauses();
  await act(async () => {});
  await act(async () => {});
  expect(useShownCutStore.getState().head).toBe("ver_next");
  expect(openTitle()).toBe("captions");
  expect(player.element()!.paused).toBe(true);
});

it("plays the video on without a break while a pass saves new working cuts, and shows the newest once paused", async () => {
  appliedEdits();
  await show();
  await act(async () => {});
  await fileLoads();
  await act(async () => { player.seek(4, true); player.play(); });
  const was = player.element()!;
  expect([editPanel(), was.paused]).toEqual([null, false]);
  await headMoves("ver_next");
  await headMoves("ver_after_next");
  await act(async () => {});
  expect([player.element(), was.paused, usePlayerStore.getState().time]).toEqual([was, false, 4]);
  // The picture says the new edits are ready, and how to see them.
  expect(container.querySelector(".watch-monitor .caught-up-notice")?.textContent).toBe("New edits ready · pause to see them");
  await pauses();
  await act(async () => {});
  expect(player.element()).not.toBe(was);
  expect(useShownCutStore.getState().head).toBe("ver_after_next");
  expect(container.querySelector(".caught-up-notice")).toBeNull();
});

/** A request that made the three edits, with Scarlet's closing words, and nothing running. */
const madeRequest = () => {
  appliedEdits();
  idle();
  const base = data.tasks.find(t => t.id === "task_done")!;
  data = { ...data, tasks: [...data.tasks, { ...base, id: "task_made", kind: "edit" as const, instruction: "Tighten the wrap, add music and captions.",
    summary: "Check edit 3 to hear how the ending lands.", context: { message: "Tighten the wrap, add music and captions." }, changeIds: ["chg_approved_2"] }] };
  useProjectStore.setState({ current: data });
  return { base, thread: threadWith("chg_approved_2") };
};
/** A revision of the request's second edit, as a task in its thread. */
const captionFix = (base: ProjectData["tasks"][number], threadId: string, over: Partial<ProjectData["tasks"][number]> = {}) => {
  const now = new Date().toISOString();
  return { ...base, id: "task_fix", kind: "edit" as const, state: "running" as const, summary: null, changeIds: [], instruction: "Make the captions bigger.",
    createdAt: now, startedAt: now, finishedAt: undefined, expectedSeconds: undefined,
    context: { threadId, changeId: "chg_approved_2", editIndex: 1, time: 0.2, end: 2.4, message: "Make the captions bigger." }, ...over };
};

it("keeps a revision whose new version couldn't be prepared, since nothing else would say it came to nothing", async () => {
  const { base, thread } = madeRequest();
  data = { ...data, tasks: [...data.tasks, captionFix(base, thread.id)] };
  useProjectStore.setState({ current: data });
  await showFolded();
  await act(async () => {});
  // The revision finishes, and the version it made failed to render: the edit is as it was, and no row or card says so.
  await event(d => ({ ...d, tasks: d.tasks.map(t => t.id === "task_fix" ? { ...t, state: "done" as const, finishedAt: new Date().toISOString(), changeIds: ["chg_fixed"] } : t),
    changes: [...d.changes, { ...d.changes.find(c => c.id === "chg_approved_2")!, id: "chg_fixed", taskId: "task_fix", threadId: thread.id, state: "failed" as const,
      createdAt: new Date().toISOString(), timelineEdits: [{ label: "captions", range: { start: 0.2, end: 2.4 } }] }] }));
  await act(async () => {});
  const fix = container.querySelector<HTMLElement>('[data-run="task_fix"]');
  expect(fix?.textContent).toContain("Make the captions bigger.");
  // Scarlet's words are all it has: no row under them names the edit again or offers to open a version that isn't there.
  expect([...fix!.querySelectorAll(".req > *")].map(row => row.className)).toEqual(["req-said"]);
  expect(fix!.querySelector(".req-said .said")?.textContent).toBe("Scarlet couldn’t prepare the preview for this edit.");
});

it("moves a request's closing words with its block to the place above the message box, and back", async () => {
  const { base, thread } = madeRequest();
  await showFolded();
  await act(async () => {});
  const block = () => container.querySelector<HTMLElement>('.unit[data-run="task_made"]')!;
  expect(block().closest(".simple-chat")).not.toBeNull();
  // Scarlet starts on a revision of one of its edits: the block and its closing words stay together in the chat while lists stay docked below.
  await event(d => ({ ...d, tasks: [...d.tasks, captionFix(base, thread.id)] }));
  await act(async () => {});
  expect(block().closest(".simple-chat")).not.toBeNull();
  expect(block().nextElementSibling?.textContent).toContain("Check edit 3 to hear how the ending lands.");
});

it("keeps a request that is tried again in its one block, and out of the queue", async () => {
  idle();
  const base = data.tasks.find(t => t.id === "task_done")!;
  const asked = new Date().toISOString();
  // It failed before saving anything, and wasn't interrupted: Retry tries it again from the start, as a new task.
  const failed = { ...base, id: "task_zoom", kind: "edit" as const, state: "failed" as const, error: "The model refused the request.", summary: null, changeIds: [],
    instruction: "Zoom into the browser window.", createdAt: asked, startedAt: asked, finishedAt: asked, context: { message: "Zoom into the browser window." } };
  data = { ...data, tasks: [...data.tasks, failed] };
  useProjectStore.setState({ current: data });
  await show();
  await act(async () => {});
  const blocks = () => units().filter(u => u.querySelector(".unit-msg p")?.textContent === "Zoom into the browser window.");
  expect(blocks().map(b => b.querySelector(".unit-state")?.textContent)).toEqual(["Couldn’t finish"]);
  // The retry waits its turn behind another request.
  const busy = { ...failed, id: "task_busy", state: "running" as const, error: undefined, instruction: "Add captions.", context: { message: "Add captions." }, finishedAt: undefined };
  const retry = { ...failed, id: "task_zoom_again", state: "queued" as const, error: undefined, startedAt: undefined, finishedAt: undefined,
    createdAt: new Date(Date.now() + 1000).toISOString(), context: { threadId: "task_zoom", message: "Zoom into the browser window." } };
  await event(d => ({ ...d, tasks: [...d.tasks.map(t => t.id === "task_zoom" ? { ...t, retryTaskId: "task_zoom_again" } : t), busy, retry] }));
  await act(async () => {});
  // One block, now in line again: it says Queued, as a cut's card and the queue do. It isn't a second request in the queue.
  expect(blocks().length).toBe(1);
  expect(blocks()[0]!.getAttribute("data-run")).toBe("task_zoom");
  expect(blocks()[0]!.querySelector('.req-status [role="status"]')?.textContent).toBe("Queued");
  expect(container.querySelector(".queue-row")).toBeNull();
  // Once Scarlet is on it, the same block holds the place above the message box.
  await event(d => ({ ...d, tasks: d.tasks.map(t => t.id === "task_busy" ? { ...t, state: "done" as const, finishedAt: new Date().toISOString() }
    : t.id === "task_zoom_again" ? { ...t, state: "running" as const, startedAt: new Date().toISOString() } : t) }));
  await act(async () => {});
  expect(blocks().length).toBe(1);
  expect(blocks()[0]!.closest(".simple-chat")).not.toBeNull();
});

it("shows all of Scarlet's reply to a request that changed nothing, kept to two lines until it's opened", async () => {
  idle();
  const base = data.tasks.find(t => t.id === "task_done")!;
  const asked = new Date().toISOString();
  const reply = ["I left both pauses in.", "The one at 2:05 is <1 s, so cutting it would clip the breath.", "The one at 2:31 runs 1.4 s.",
    "It sits before a new thought.", "Cutting it would run the two ideas together.", "Say the word and I’ll trim either one."];
  data = { ...data, tasks: [...data.tasks, { ...base, id: "task_asked", kind: "edit" as const, state: "done" as const, summary: reply.join(" "), changeIds: [],
    instruction: "Should the pauses in the intro go?", createdAt: asked, startedAt: asked, finishedAt: asked, context: { message: "Should the pauses in the intro go?" } }] };
  useProjectStore.setState({ current: data });
  await show();
  await act(async () => {});
  const block = units().find(u => u.querySelector(".unit-msg p")?.textContent === "Should the pauses in the intro go?")!;
  // Every sentence is there to open, the one with "<1 s" in it too.
  expect(block.querySelector(".req-say")?.textContent).toBe(reply.join(" "));
});

it.each(["window", "document"])("returns directly to the grid from a full-screen video (%s)", async mode => {
  const returnToGrid = vi.fn();
  const desk = { returnToGrid, leavingForLibrary: vi.fn(), reportStatus: vi.fn() };
  await act(async () => root.render(<MemoryRouter><ProjectDeskContext.Provider value={desk}>
    <SimpleWorkspace />
  </ProjectDeskContext.Provider></MemoryRouter>));
  const back = () => container.querySelector<HTMLButtonElement>('.monitor-controls [aria-label="Back to grid"]');
  const stage = container.querySelector(".cut-preview")!;
  expect(back()).toBeNull();
  await click(container.querySelector('[aria-label="Full screen"]')!);
  await click(container.querySelector('[aria-label="Exit full screen"]')!);
  expect(returnToGrid).not.toHaveBeenCalled();
  const exit = vi.fn(async () => {
    Reflect.deleteProperty(document, "fullscreenElement");
    document.dispatchEvent(new Event("fullscreenchange"));
  });
  try {
    if (mode === "document") {
      Object.defineProperty(document, "fullscreenElement", { configurable: true, value: stage });
      Object.defineProperty(document, "exitFullscreen", { configurable: true, value: exit });
      await act(async () => { document.dispatchEvent(new Event("fullscreenchange")); });
    } else await click(container.querySelector('[aria-label="Full screen"]')!);
    expect(back()?.title).toBe("Back to grid");
    await click(back()!);
    expect(exit).toHaveBeenCalledTimes(mode === "document" ? 1 : 0);
    expect(returnToGrid).toHaveBeenCalledOnce();
    expect(stage.hasAttribute("data-expanded")).toBe(false);
  } finally {
    Reflect.deleteProperty(document, "fullscreenElement");
    Reflect.deleteProperty(document, "exitFullscreen");
  }
});

it("leaves full screen on the first Esc and keeps the open edit, which the next Esc closes", async () => {
  appliedEdits();
  await show();
  await act(async () => {});
  await click(editsColumn().querySelector(".simple-pass-list > li > button")!);
  expect(editPanel()).not.toBeNull();
  // This window has no full screen of its own, so the page stands in for it.
  await click(container.querySelector('button[aria-label="Full screen"]')!);
  await act(async () => {});
  expect(container.querySelector(".cut-preview")!.hasAttribute("data-expanded")).toBe(true);
  expect(container.querySelector('[aria-label="Back to grid"]')).toBeNull();
  const speed = container.querySelector<HTMLButtonElement>(".monitor-controls .playback-speed-trigger")!;
  await click(speed);
  await act(async () => { speed.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })); });
  expect(speed.getAttribute("aria-expanded")).toBe("false");
  expect(container.querySelector(".cut-preview")!.hasAttribute("data-expanded")).toBe(true);
  await press("Escape");
  expect(container.querySelector(".cut-preview")!.hasAttribute("data-expanded")).toBe(false);
  expect(editPanel()).not.toBeNull();
  await press("Escape");
  expect(editPanel()).toBeNull();
});

it("shows only the video in full screen, hides the transport and marking tools, and fades the player pills on pointer stillness", async () => {
  appliedEdits();
  await show();
  await act(async () => {});
  await click(editsColumn().querySelector(".simple-pass-list > li > button")!);
  expect(editPanel()).not.toBeNull();
  const stage = container.querySelector<HTMLElement>(".cut-preview")!;
  const transport = container.querySelector<HTMLElement>(".cut-transport")!;
  const zoomText = () => container.querySelector<HTMLElement>(".timeline-zoom-level")?.textContent;
  expect(container.contains(transport)).toBe(true);
  expect(container.querySelector(".picture-mark-tools")).not.toBeNull();
  expect(container.querySelector(".ambient-light")).toBeNull();

  // Start marking and place a mark on the frame so full screen hiding `.picture-marks` is non-vacuous.
  await press("m");
  await act(async () => { usePictureMarksStore.getState().add(markDraft(), { kind: "point", box: { x: 0.5, y: 0.5, w: 0, h: 0 } }); });
  expect(usePictureMarksStore.getState().marking).toBe(markDraft());
  expect(container.querySelector(".picture-marks")).not.toBeNull();
  expect(container.querySelector(".picture-mark-point")).not.toBeNull();
  const zoomBefore = zoomText();
  // The label says what is in view: the stretch shown while an edit is open, or "Fit".
  expect(zoomBefore).toMatch(/^(?:Fit|[\d.]+ s|[\d:]+)$/);

  vi.useFakeTimers();
  try {
    await click(container.querySelector('button[aria-label="Full screen"]')!);
    await act(async () => {});
    expect(stage.dataset.expanded).toBe("true");
    // Entering full screen shows the pills first, then fades them after 2 s of stillness.
    expect(stage.dataset.idle).toBeUndefined();
    // The transport, edit card and timeline stay mounted (laid out, hidden by CSS).
    expect(container.contains(transport)).toBe(true);
    expect(editPanel()).not.toBeNull();
    expect(container.querySelector(".timeline-panel")).not.toBeNull();
    // Drawing tools and drawn marks step aside, marking stops, and M does nothing.
    expect(container.querySelector(".ambient-light")).toBeNull();
    expect(container.querySelector(".picture-mark-tools")).toBeNull();
    expect(container.querySelector(".picture-marks")).toBeNull();
    expect(usePictureMarksStore.getState().marking).toBeNull();
    await press("m");
    expect(usePictureMarksStore.getState().marking).toBeNull();
    expect(container.querySelector(".picture-marks")).toBeNull();
    // Hidden timeline shortcuts do not act while full screen is on.
    await press("+");
    expect(zoomText()).toBe(zoomBefore);

    // 2 s of stillness fades the pills.
    await act(async () => { await vi.advanceTimersByTimeAsync(1999); });
    expect(stage.dataset.idle).toBeUndefined();
    await act(async () => { await vi.advanceTimersByTimeAsync(1); });
    expect(stage.dataset.idle).toBe("true");

    // A press while idle wakes the pills again and restarts the 2 s timer.
    await act(async () => {
      stage.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, clientX: 120, clientY: 80 }));
    });
    expect(stage.dataset.idle).toBeUndefined();
    await act(async () => { await vi.advanceTimersByTimeAsync(1999); });
    expect(stage.dataset.idle).toBeUndefined();
    await act(async () => { await vi.advanceTimersByTimeAsync(1); });
    expect(stage.dataset.idle).toBe("true");

    // Moving the pointer also wakes the pills, and 2 s of stillness hides them again.
    await act(async () => {
      stage.dispatchEvent(new PointerEvent("pointermove", { bubbles: true, clientX: 120, clientY: 80 }));
    });
    expect(stage.dataset.idle).toBeUndefined();
    await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
    expect(stage.dataset.idle).toBe("true");

    // Leaving full screen brings the drawing tools and resting mark back, and timeline zoom + M work again.
    await click(container.querySelector('button[aria-label="Exit full screen"]')!);
    await act(async () => {});
    expect(stage.dataset.expanded).toBeUndefined();
    expect(stage.dataset.idle).toBeUndefined();
    expect(container.contains(transport)).toBe(true);
    expect(editPanel()).not.toBeNull();
    expect(container.querySelector(".timeline-panel")).not.toBeNull();
    expect(container.querySelector(".picture-mark-tools")).not.toBeNull();
    expect(container.querySelector(".ambient-light")).toBeNull();
    // Marking ended on unmount, while the drawn mark resting on the frame returns.
    expect(usePictureMarksStore.getState().marking).toBeNull();
    expect(container.querySelector(".picture-marks")).not.toBeNull();
    expect(container.querySelector(".picture-mark-point")).not.toBeNull();
    await press("+");
    expect(zoomText()).not.toBe(zoomBefore);
    await press("m");
    expect(usePictureMarksStore.getState().marking).toBe(markDraft());
  } finally {
    vi.useRealTimers();
  }
});

function Address() {
  const { pathname, search } = useLocation();
  return <output id="address">{pathname}{search}</output>;
}

/** Settings opening, or a restart for an update, bookmarks the project's page. The page adds where the editor is. */
const bookmark = () => captureProjectPlace({ pathname: `/p/${PRJ}`, search: "", hash: "" })!;
/** The project's view closes, which puts the player back at the start at 1×, and opens again at the bookmark. */
const reopen = async (at: string) => {
  await act(async () => root.unmount());
  usePlayerStore.setState({ time: 0, duration: 0, playing: false, rate: 1, speedUpRate: 1.5 });
  root = createRoot(container);
  await act(async () => root.render(<MemoryRouter initialEntries={[at]}><SimpleWorkspace /><Address /></MemoryRouter>));
};

it("leaves the incoming tab’s bookmark untouched while the outgoing project is still visible", async () => {
  idle();
  const address = "/p/next?t=12.5&speed=1.5";
  await act(async () => root.render(<MemoryRouter initialEntries={[address]}><Routes>
    <Route path="/p/:id" element={<><SimpleWorkspace /><Address /></>} />
  </Routes></MemoryRouter>));
  expect(container.querySelector("#address")?.textContent).toBe(address);
  expect([usePlayerStore.getState().time, usePlayerStore.getState().rate]).toEqual([0, 1]);
});

it("comes back from Settings or a restart to update at the speed the editor was watching at, on the frame they left", async () => {
  idle();
  await show();
  await act(async () => { usePlayerStore.setState({ time: 12.5 }); player.setRate(1.5); });
  const place = bookmark();
  expect(place).toBe(`/p/${PRJ}?t=12.5&speed=1.5`);
  // A video that still plays as a stream shows the frame it opened on until it is asked for another. Coming back,
  // it is asked for the one at the bookmark, so the picture is the moment the clock and the playhead say.
  const asked: number[] = [];
  vi.spyOn(player, "prepare").mockImplementation(() => { asked.push(usePlayerStore.getState().time); });
  await reopen(place);
  expect(asked).toEqual([12.5]);
  expect([usePlayerStore.getState().time, usePlayerStore.getState().rate]).toEqual([12.5, 1.5]);
  expect(container.querySelector(".monitor-controls .playback-speed-toggle")?.textContent).toBe("1.5×");
  // The place is used once: the address is the project's own again.
  expect(container.querySelector("#address")?.textContent).toBe(`/p/${PRJ}`);
  // At the ordinary speed the way back says only where.
  await act(async () => { usePlayerStore.setState({ time: 3 }); player.setRate(1); });
  expect(bookmark()).toBe(`/p/${PRJ}?t=3`);
  // A speed the picker doesn't offer is left alone.
  await reopen(`/p/${PRJ}?t=4&speed=9`);
  expect([usePlayerStore.getState().time, usePlayerStore.getState().rate]).toEqual([4, 1]);
});

it("opens again, after a quit, the call or the cut that was open, without playing it", async () => {
  runningPass();
  const listen = vi.spyOn(player, "audition");
  await show();
  await act(async () => {});
  await openCall("Repeated aside.");
  await act(async () => {});
  const card = () => container.querySelector<HTMLElement>('[aria-label="Call"]');
  const note = card()!.querySelector(".edit-note")?.textContent ?? card()!.textContent;
  // The editor opened it, so it played.
  expect(listen.mock.calls.length).toBeGreaterThan(0);
  expect(listen.mock.calls.every(call => !call[2])).toBe(true);
  // They were half-way through saying what to change about it.
  await act(async () => useUiStore.getState().setAgentDraft("Leave the breath in"));
  const aim = useUiStore.getState().draftOwner;
  const place = bookmark();
  expect(new URLSearchParams(place.split("?")[1]).get("open")).toMatch(/^call:[\w-]+:\d+$/);
  // Scarlet quits and opens at that place: the call's card is back, and nothing plays until the editor says so.
  listen.mockClear();
  await act(async () => root.unmount());
  // The project's page closing puts the message away under what it was aimed at.
  await act(async () => useUiStore.getState().openDraft(null));
  await reopen(place);
  await act(async () => {});
  expect(card()?.textContent).toContain(note);
  // The message is in the box again, still aimed at that call.
  expect([useUiStore.getState().agentDraft, useUiStore.getState().draftOwner]).toEqual(["Leave the breath in", aim]);
  expect(listen.mock.calls.length).toBeGreaterThan(0);
  expect(listen.mock.calls.every(call => call[2] === true)).toBe(true);
  expect(usePlayerStore.getState().playing).toBe(false);
  // What was open is read once, like the place.
  expect(container.querySelector("#address")?.textContent).toBe(`/p/${PRJ}`);
  // The editor's own press plays it as ever.
  listen.mockClear();
  await press("\\");
  expect(listen.mock.calls.some(call => !call[2])).toBe(true);
  // A call that is gone since opens nothing, and nothing is left waiting to open.
  await reopen(`/p/${PRJ}?open=${encodeURIComponent("call:chg_gone:0")}`);
  await act(async () => {});
  expect(card()).toBeNull();
  expect(bookmark()).not.toContain("open=");
});

it("opens again, after a quit, the applied cut that was open, on its card and paused", async () => {
  vi.spyOn(api, "threadEdits").mockImplementation(async (_project, threadId) => ({ version: data.project.head!,
    edits: threadId !== threadWith("chg_approved_2").id ? [] : [
      { changeId: "chg_approved_2", spot: 0, label: "Keep the image test", range: { start: 4, end: 8 }, at: 6,
        beforeCut: { version: "v_before", removed: { start: 10, end: 12.4 } }, previous: [] }] }));
  vi.spyOn(api, "timeline").mockImplementation(async (_, version = "head") => ({ timeline: { ...data.timeline!, version } }));
  const listen = vi.spyOn(player, "audition");
  await show();
  await click(buttonIn(turnFor("chg_approved_2"), "See edit")!);
  await act(async () => {});
  expect(editPanel()).not.toBeNull();
  const place = bookmark();
  expect(place).toContain("open=edit");
  listen.mockClear();
  // At launch the page is up before the project's requests and edits have been read. The cut opens once they are.
  const read = useProjectStore.getState().current!;
  useProjectStore.setState({ current: { ...read, changes: [], tasks: [], reviewStatus: "loading" } });
  await reopen(place);
  await act(async () => {});
  expect(editPanel()).toBeNull();
  await act(async () => useProjectStore.setState({ current: read }));
  await act(async () => {});
  expect(editPanel()).not.toBeNull();
  expect(listen.mock.calls.every(call => call[2] === true)).toBe(true);
  expect(usePlayerStore.getState().playing).toBe(false);
});

it("aims an emptied box at the edit that's open now, not the one its deleted message was about", async () => {
  appliedEdits();
  vi.spyOn(api, "threadEdits").mockImplementation(async (_project, threadId) => ({ version: data.project.head!,
    edits: threadId !== threadWith("chg_approved_2").id ? [] : [
      { changeId: "chg_approved_2", spot: 0, label: "music bed", range: { start: 0, end: 16 }, previous: [] },
      { changeId: "chg_approved_2", spot: 1, label: "captions", range: { start: 0.2, end: 2.4 }, previous: [], check: "Check captions" },
      { changeId: "chg_approved_2", spot: 2, label: "wrap", range: { start: 11.5, end: 16 }, previous: [], check: CHECK, summary: SUMMARY },
    ] }));
  data = { ...data, tasks: data.tasks.map(t => t.state === "waiting_for_user" ? { ...t, state: "done" as const, question: null } : t) };
  useProjectStore.setState({ current: data });
  await show();
  const rows = () => columnRows("Needs review");
  await click(rows()[0]!);
  await act(async () => {});
  const first = boxTag();
  expect(first).toBe("Edit at 0:00");
  // A note is begun on this edit, and the editor steps to the one under it: the note stays aimed where it was written.
  await act(async () => useUiStore.getState().setAgentDraft("Make it shorter"));
  await press("ArrowDown");
  await act(async () => {});
  expect(rows()[1]!.getAttribute("aria-current")).toBe("true");
  expect(boxTag()).toBe(first);
  // They delete it instead. Nothing is being written any more, so the box talks to the edit on screen: the next note
  // typed must not revise the edit they left.
  await act(async () => useUiStore.getState().setAgentDraft(""));
  expect(boxTag()).not.toBe(first);
});

it("leaves the box where it is on Revise and Answer while a message is being spoken into it", async () => {
  vi.spyOn(api, "timeline").mockImplementation(async (_, version = "head") => ({ timeline: { ...data.timeline!, version } }));
  await show();
  expect(boxTag()).toBe("Answer");
  await click(suggestion("chg_ready"));
  await act(async () => {});
  const before = boxNow();
  // Aiming the box builds it again, which would drop the recording without a word. R waits until it is out.
  await act(async () => useUiStore.getState().setSpeaking(true));
  await press("r");
  expect([boxTag(), boxNow()]).toEqual(["Answer", before]);
  await act(async () => useUiStore.getState().setSpeaking(false));
  await press("r");
  expect(boxTag()).toBe("Whole edit");
});

it("keeps the call the editor is on, and the list of calls, when another call's revision lands with more still queued", async () => {
  finishedPass();
  await show();
  await act(async () => {});
  // The editor sent the first and the last call back. Scarlet is on the first; the last waits its turn.
  await event(d => ({ ...d, tasks: [...d.tasks,
    callRequest("task_note1", 0, { kind: "edit" as const, state: "running" as const, startedAt: new Date().toISOString() }),
    callRequest("task_note2", 2, laterNote)] }));
  // They open the one call still theirs, to listen before sending it back too.
  await reviewCalls();
  expect(call().querySelector(".edit-card-title")?.textContent).toContain("Breath before the price.");
  // The first call comes back revised, as a new proposal that takes the pass's place. The engine announces it once,
  // with its notes on it, and then marks the pass it replaces: the card and the list stay as they are at each step.
  const old = data.changes.find(c => c.id === "chg_ready")!;
  const revised = { ...old, id: "chg_revised", taskId: "task_note1", toVersion: "ver_revised", createdAt: new Date().toISOString(),
    cutReasons: old.cutReasons!.map((r, i) => i === 0 ? { start: 1.5, end: 3, reason: "Starts in the pause." } : r),
    cutAssessments: old.cutAssessments!.map(a => a.index === 0 ? { index: 0, start: 1.5, end: 3, verdict: "ask" as const, reason: "Starts in the pause." } : a) };
  const asItWas = () => {
    expect(call()?.querySelector(".edit-card-title")?.textContent).toContain("Breath before the price.");
    expect(buttonIn(call(), "Keep")).toBeDefined();
    expect(columnRows("Needs review").map(columnWords)).toEqual([STAGED[1]!.reason]);
    expect(columnRows("Working").filter(r => r.matches(NO_REQUEST)).map(columnWords)).toEqual([STAGED[0]!.reason, STAGED[2]!.reason]);
  };
  await event(d => ({ ...d, changes: [...d.changes, revised] }));
  asItWas();
  await event(d => ({ ...d, changes: d.changes.map(c => c.id !== "chg_ready" ? c : { ...c, state: "rejected" as const, rejectedFrom: "ready" as const,
    rejectReason: "Replaced by a later revision of the same cut.", replacedBy: revised.id }) }));
  asItWas();
  await event(d => ({ ...d, tasks: d.tasks.map(t => t.id === "task_note1" ? { ...t, changeIds: [revised.id] } : t) }));
  await act(async () => {});
  asItWas();
  // Scarlet moves on to the last call. Nothing changes for the one that's open: the pass it plays on holds STAGED[0]'s old label until paused.
  await runPasses("task_note1", "task_note2");
  await act(async () => {});
  expect(call()?.querySelector(".edit-card-title")?.textContent).toContain("Breath before the price.");
  expect(buttonIn(call(), "Keep")).toBeDefined();
  expect(columnRows("Needs review").map(columnWords)).toEqual([STAGED[0]!.reason, STAGED[1]!.reason]);
  expect(columnRows("Working").filter(r => r.matches(NO_REQUEST)).map(columnWords)).toEqual([STAGED[2]!.reason]);
  await pauses();
  expect(call()?.querySelector(".edit-card-title")?.textContent).toContain("Breath before the price.");
  expect([...columnRows("Needs review"), ...columnRows("Working").filter(r => r.matches(NO_REQUEST))]
    .map(r => [columnWords(r), r.querySelector(".simple-pass-label > small.edit-version")?.textContent]))
    .toEqual([["Starts in the pause.", "v2"], ["Breath before the price.", undefined], ["Repeated aside.", undefined]]);
});

it("keeps the playhead where a skip put it through a reload of its edit's markers, and onto an edit that came back moved", async () => {
  earlierRequestOnly();
  const later = laterRequest();
  await show();
  await act(async () => {});
  const passages = vi.spyOn(player, "previewRange");
  await click(rowNamed("captions"));
  await act(async () => {});
  expect(openTitle()).toBe("captions");
  expect(passages).toHaveBeenLastCalledWith({ start: 0, end: 5.4 }, expect.any(Number), undefined, false);
  // Skipping one second from the start is a plain seek: the passage stays as it was, and lets the playhead go.
  await act(async () => { player.pause(); });
  passages.mockClear();
  await press("ArrowRight");
  expect([passages.mock.calls.length, playhead()]).toEqual([0, 1]);
  // The working cut moves on, and the edit is where it was. Its passage is taken up again, with the playhead where it was.
  later.hold(later.earlier);
  await headMoves("ver_moved");
  await later.release();
  expect(openTitle()).toBe("captions");
  expect(passages.mock.calls.at(-1)).toMatchObject([{ start: 0, end: 5.4 }, expect.any(Number), undefined, true]);
  expect(playhead()).toBe(1);
  // It moves on again, and this time the edit comes back shorter: it was revised. Its new passage is taken up, still as
  // the edit it was, not as one newly chosen.
  passages.mockClear();
  (later.lists[later.earlier] as { range: object }[])[1]!.range = { start: 0.2, end: 1.8 };
  later.hold(later.earlier);
  await headMoves("ver_moved_again");
  await later.release();
  expect(openTitle()).toBe("captions");
  expect(passages.mock.calls.at(-1)).toMatchObject([{ start: 0, end: 4.8 }, expect.any(Number), undefined, true]);
  expect(playhead()).toBe(1);
});

it("leaves full screen when Revise hands the keyboard to the message box, which full screen hides", async () => {
  appliedEdits();
  await show();
  await click(rowNamed("music bed"));
  await act(async () => {});
  const stage = container.querySelector<HTMLElement>(".cut-preview")!;
  await click(container.querySelector<HTMLButtonElement>('.monitor-controls [aria-label="Full screen"]')!);
  expect(stage.dataset.expanded).toBe("true");
  // Revise still works while full screen hides the card. R aims the box at the edit and puts the caret in it.
  useUiStore.setState({ composerFocus: 0 });
  await press("r");
  expect(useUiStore.getState().composerFocus).toBe(1);
  expect(boxTag()).toBe("Edit at 0:00");
  // The box is in the chat, behind the player: typed into unseen, the message went to Scarlet on Enter.
  expect(stage.dataset.expanded).toBeUndefined();
  expect(editPanel()).not.toBeNull();
});

it("leaves full screen when N aims the message box at the playhead", async () => {
  await show();
  const stage = container.querySelector<HTMLElement>(".cut-preview")!;
  await click(container.querySelector<HTMLButtonElement>('.monitor-controls [aria-label="Full screen"]')!);
  expect(stage.dataset.expanded).toBe("true");
  useUiStore.setState({ composerFocus: 0 });
  await press("n");
  expect(useUiStore.getState().composerFocus).toBe(1);
  expect(stage.dataset.expanded).toBeUndefined();
});

it("leaves full screen when holding V starts talking to the message box", async () => {
  await show();
  const stage = container.querySelector<HTMLElement>(".cut-preview")!;
  await click(container.querySelector<HTMLButtonElement>('.monitor-controls [aria-label="Full screen"]')!);
  expect(stage.dataset.expanded).toBe("true");
  useUiStore.setState({ voiceHold: false });
  try {
    await act(async () => useUiStore.getState().setVoiceHold(true));
    expect(stage.dataset.expanded).toBeUndefined();
  } finally {
    await act(async () => useUiStore.getState().setVoiceHold(false));
  }
});

it("ignores hidden edit card and undo keys in full screen while keeping Before/After working", async () => {
  appliedEdits();
  vi.spyOn(api, "threadEdits").mockImplementation(async (_project, threadId) => ({ version: data.project.head!,
    edits: threadId !== threadWith("chg_approved_2").id ? [] : [
      { changeId: "chg_approved_2", spot: 0, label: "music bed", range: { start: 0, end: 16 }, previous: [], check: "Check music" },
      { changeId: "chg_approved_2", spot: 1, label: "captions", range: { start: 0.2, end: 2.4 }, previous: [], check: "Check captions" },
      { changeId: "chg_approved_2", spot: 2, label: "wrap", range: { start: 11.5, end: 16 }, previous: [], check: CHECK, summary: SUMMARY },
    ] }));
  const rejectEdits = vi.fn(async () => "ver_back");
  const createTask = vi.fn(async () => ({ id: "task_x" }));
  useProjectStore.setState({ createTask: createTask as never, rejectEdits: rejectEdits as never });
  const unkeep = vi.spyOn(api, "unkeepEdits").mockResolvedValue(undefined);
  await show();
  await click(rowNamed("music bed"));
  await act(async () => {});
  // One Keep before full screen so ⌘Z has a step on the undo stack.
  await press("k");
  await act(async () => {});
  const reviews = () => vi.mocked(api.recordEditReview).mock.calls.length;
  const keptBefore = reviews();
  const open = openTitle();
  const stepsBefore = useUndoStore.getState().steps.length;
  expect(stepsBefore).toBeGreaterThan(0);
  const stage = container.querySelector<HTMLElement>(".cut-preview")!;
  await click(container.querySelector<HTMLButtonElement>('.monitor-controls [aria-label="Full screen"]')!);
  expect(stage.dataset.expanded).toBe("true");

  await press("ArrowUp");
  expect(openTitle()).toBe(open);
  await press("ArrowDown");
  expect(openTitle()).toBe(open);

  await press("k");
  await act(async () => {});
  expect(reviews()).toBe(keptBefore);
  expect(openTitle()).toBe(open);

  await press("x");
  await act(async () => {});
  expect(rejectEdits).not.toHaveBeenCalled();
  expect(createTask).not.toHaveBeenCalled();

  const undoEvent = new KeyboardEvent("keydown", { key: "z", metaKey: true, bubbles: true, cancelable: true });
  await act(async () => { window.dispatchEvent(undoEvent); });
  await act(async () => {});
  expect(undoEvent.defaultPrevented).toBe(false);
  expect(useUndoStore.getState().steps.length).toBe(stepsBefore);
  expect(unkeep).not.toHaveBeenCalled();

  // Before/After still switches sides in full screen because its label shows on the monitor.
  const sideBefore = sideShown();
  await press("\\");
  expect(sideShown()).not.toBe(sideBefore);
  expect(stage.dataset.expanded).toBe("true");

  // Leaving full screen brings Keep back.
  await click(container.querySelector<HTMLButtonElement>('.monitor-controls [aria-label="Exit full screen"]')!);
  expect(stage.dataset.expanded).toBeUndefined();
  await press("k");
  await act(async () => {});
  expect(reviews()).toBeGreaterThan(keptBefore);
});

it("keeps a marked stretch through Delete, Backspace and Alt+X while full screen hides the timeline", async () => {
  idle();
  await show();
  await markOnRuler(11, 16);
  const marked = () => (useUiStore.getState().agentContext as AgentContext | null)?.markedRange;
  expect(marked()).toBeDefined();
  const stage = container.querySelector<HTMLElement>(".cut-preview")!;
  await click(container.querySelector<HTMLButtonElement>('.monitor-controls [aria-label="Full screen"]')!);
  expect(stage.dataset.expanded).toBe("true");

  await press("Delete");
  expect(marked()).toBeDefined();
  await press("Backspace");
  expect(marked()).toBeDefined();
  await act(async () => {
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "x", code: "KeyX", altKey: true, bubbles: true, cancelable: true }));
  });
  expect(marked()).toBeDefined();
  expect(stage.dataset.expanded).toBe("true");

  await click(container.querySelector<HTMLButtonElement>('.monitor-controls [aria-label="Exit full screen"]')!);
  expect(stage.dataset.expanded).toBeUndefined();
  await press("Delete");
  expect(marked()).toBeUndefined();
});

it("ignores hidden call card Keep, Reject edit and arrow stepping while full screen is on", async () => {
  const save = flagged();
  const approve = vi.fn().mockResolvedValue({ outcome: "applied" });
  useProjectStore.setState({ current: data, approve });
  await show();
  await act(async () => {});
  await press("ArrowDown");
  expect(call()).not.toBeNull();
  const callTitle = () => call().querySelector(".edit-card-title")?.textContent;
  const firstCall = callTitle();
  const stage = container.querySelector<HTMLElement>(".cut-preview")!;
  await click(container.querySelector<HTMLButtonElement>('.monitor-controls [aria-label="Full screen"]')!);
  expect(stage.dataset.expanded).toBe("true");

  await press("ArrowDown");
  expect(callTitle()).toBe(firstCall);

  await press("k");
  await act(async () => {});
  await press("x");
  await act(async () => {});
  expect(save).not.toHaveBeenCalled();
  expect(approve).not.toHaveBeenCalled();
  expect(callTitle()).toBe(firstCall);
  expect(stage.dataset.expanded).toBe("true");

  await click(container.querySelector<HTMLButtonElement>('.monitor-controls [aria-label="Exit full screen"]')!);
  expect(stage.dataset.expanded).toBeUndefined();
  await press("k");
  await act(async () => {});
  expect(save).toHaveBeenCalledTimes(1);
});

/** A drag along the timeline's ruler, on a timeline one pixel a second wide. */
async function markOnRuler(from: number, to: number) {
  const slider = container.querySelector<HTMLElement>(".timeline-slider")!;
  slider.getBoundingClientRect = () => ({ left: 0, top: 0, height: 40, width: Number(slider.getAttribute("aria-valuemax")) }) as DOMRect;
  const pointer = (type: string, x: number) => new PointerEvent(type, { bubbles: true, button: 0, isPrimary: true, pointerId: 1, clientX: x });
  await act(async () => {
    container.querySelector(".timeline-range-zone")!.dispatchEvent(pointer("pointerdown", from));
    document.dispatchEvent(pointer("pointermove", to));
    document.dispatchEvent(pointer("pointerup", to));
  });
}

it("starts a new edit about a stretch marked on the ruler, and keeps it while the editor looks around", async () => {
  idle();
  await show();
  await markOnRuler(11, 16);
  const marked = useUiStore.getState().agentContext as AgentContext;
  expect(marked).toMatchObject({ time: 11, end: 16, markedRange: { start: 11, end: 16 } });
  expect(marked.changeId).toBeUndefined();
  // It is the message's own aim, with no tag of a cut or an edit, and no moment is offered beside it.
  expect(boxTag()).toBeUndefined();
  expect(container.querySelector(".timeline-range")).not.toBeNull();
  // A skip moves the video, not the stretch: it stays until it is sent or taken off.
  await press("ArrowRight");
  expect(useUiStore.getState().agentContext).toBe(marked);
  // Esc on a handle takes it off.
  await act(async () => { container.querySelector(".timeline-range-handle")!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })); });
  expect(useUiStore.getState().agentContext).toBeNull();
  expect(container.querySelector(".timeline-range")).toBeNull();
});

it("takes a marked stretch off on a click in the chat, and keeps it through clicks on the player and the timeline", async () => {
  idle();
  await show();
  await markOnRuler(11, 16);
  const click = (el: Element, x = 5) => act(async () => {
    el.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0, isPrimary: true, pointerId: 7, clientX: x, clientY: 5 }));
    el.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, button: 0, isPrimary: true, pointerId: 7, clientX: x, clientY: 5 }));
  });
  const marked = () => (useUiStore.getState().agentContext as AgentContext | null)?.markedRange;
  // Playing it, pausing it and pressing the picture keep it, so the editor can listen to it and adjust it.
  await click(container.querySelector(".monitor-playback > button")!);
  await click(container.querySelector(".simple-stage")!);
  const tools = document.createElement("div");
  tools.className = "project-tab-tools";
  container.append(tools);
  await click(tools);
  expect(marked()).toBeDefined();
  // The message box is where the message about it is written: a click there keeps it.
  await click(document.querySelector(".simple-thread") ?? container);
  expect(marked()).toBeUndefined();
  await markOnRuler(11, 16);
  expect(marked()).toBeDefined();
  // A press that moves isn't a click.
  const chat = container.querySelector(".simple-chat")!;
  await act(async () => {
    chat.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0, isPrimary: true, pointerId: 8, clientX: 5, clientY: 5 }));
    chat.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, button: 0, isPrimary: true, pointerId: 8, clientX: 5, clientY: 60 }));
  });
  expect(marked()).toBeDefined();
  await click(chat);
  expect(marked()).toBeUndefined();
  // Esc takes it off too.
  await markOnRuler(11, 16);
  expect(marked()).toBeDefined();
  await press("Escape");
  expect(marked()).toBeUndefined();
});

it("clears a marked stretch via its timeline × pill, ruler double-click, right-click menu, Delete, Backspace, and Option/Alt+X", async () => {
  beforeClipReady();
  await show();
  const marked = () => (useUiStore.getState().agentContext as AgentContext | null)?.markedRange;

  // Clicking × on the floating pill above the timeline range clears it while keeping an open edit intact.
  await click(appliedRows().find(r => r.textContent?.includes("captions"))!);
  await act(async () => {});
  const edit = useUiStore.getState().agentContext as AgentContext;
  await markOnRuler(11, 16);
  expect(marked()).toBeDefined();
  expect(container.querySelector(".timeline-range-pill")).not.toBeNull();
  expect(container.querySelector(".timeline-message-time")).not.toBeNull();
  await act(async () => { container.querySelector<HTMLButtonElement>(".timeline-range-clear")!.click(); });
  expect(marked()).toBeUndefined();
  expect(container.querySelector(".timeline-message-time")).toBeNull();
  expect(useUiStore.getState().agentContext).toMatchObject({ changeId: edit.changeId });
  expect(openTitle()).toBe("captions");

  // Double-clicking the ruler clears the range.
  await markOnRuler(11, 16);
  expect(marked()).toBeDefined();
  await act(async () => {
    container.querySelector(".timeline-range-zone")!.dispatchEvent(new MouseEvent("dblclick", { bubbles: true, cancelable: true }));
  });
  expect(marked()).toBeUndefined();

  // Right-clicking the range opens the menu; Esc closes only the menu, then Clear range clears the stretch.
  await markOnRuler(11, 16);
  expect(marked()).toBeDefined();
  await act(async () => {
    container.querySelector(".timeline-range-pill")!.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 50, clientY: 10 }));
  });
  const menu = () => document.querySelector<HTMLElement>('[role="menu"][aria-label="Marked range"]');
  expect(menu()).not.toBeNull();
  await press("Escape");
  expect(menu()).toBeNull();
  expect(marked()).toBeDefined();
  await act(async () => {
    container.querySelector(".timeline-range-pill")!.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 50, clientY: 10 }));
  });
  await act(async () => { menu()!.querySelector<HTMLButtonElement>('[role="menuitem"]')!.click(); });
  expect(marked()).toBeUndefined();

  // Delete, Backspace, and Option/Alt+X (macOS reports `≈` with code KeyX) clear the stretch from outside the box.
  for (const init of [
    { key: "Delete" },
    { key: "Backspace" },
    { key: "x", altKey: true },
    { key: "≈", code: "KeyX", altKey: true },
  ]) {
    await markOnRuler(11, 16);
    expect(marked()).toBeDefined();
    await act(async () => { (document.activeElement as HTMLElement | null)?.blur?.(); });
    await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init })); });
    expect(marked()).toBeUndefined();
  }
});

it("puts a marked stretch on the message beside the edit that's open, which stays what the message revises", async () => {
  beforeClipReady();
  await show();
  await click(appliedRows().find(r => r.textContent?.includes("captions"))!);
  await act(async () => {});
  const edit = useUiStore.getState().agentContext as AgentContext;
  expect([openTitle(), boxTag()]).toEqual(["captions", "Edit at 0:04"]);
  // Outside the edit's own passage: Scarlet is told both and works out which the words mean.
  await markOnRuler(11, 16);
  const both = useUiStore.getState().agentContext as AgentContext;
  expect(both).toMatchObject({ changeId: edit.changeId, editIndex: edit.editIndex, time: edit.time, end: edit.end });
  // The stretch began a few pixels past the edit's passage, which ends at 0:10, and landed on its edge.
  const stretch = both.markedRange!;
  expect(stretch.start).toBe(10);
  expect(stretch.end).toBeGreaterThan(10);
  expect([openTitle(), boxTag()]).toEqual(["captions", "Edit at 0:04"]);
  // Esc takes the stretch off first, and leaves the edit open.
  await press("Escape");
  expect(useUiStore.getState().agentContext).toMatchObject({ changeId: edit.changeId });
  expect((useUiStore.getState().agentContext as AgentContext).markedRange).toBeUndefined();
  expect(openTitle()).toBe("captions");
  // The next Esc closes the edit.
  await press("Escape");
  expect(openTitle()).toBeUndefined();
});

it("ends the marking of a frame on Esc and nothing else: the marked stretch and the open edit each take an Esc of their own after it", async () => {
  beforeClipReady();
  await show();
  await click(appliedRows().find(r => r.textContent?.includes("captions"))!);
  await act(async () => {});
  await markOnRuler(11, 16);
  const stretch = () => (useUiStore.getState().agentContext as AgentContext | null)?.markedRange;
  const marking = () => usePictureMarksStore.getState().marking;
  expect([openTitle(), !!stretch()]).toEqual(["captions", true]);
  // M marks the frame under the playhead. Esc ends the marking, and the stretch and the edit's card stay.
  await pauses();
  await press("m");
  expect(marking()).toBe(markDraft());
  await press("Escape");
  expect([marking(), openTitle(), !!stretch()]).toEqual([null, "captions", true]);
  // Then the stretch goes, and with none marked the card still outlasts the marking: it closes on the Esc after.
  await press("Escape");
  expect([openTitle(), !!stretch()]).toEqual(["captions", false]);
  await press("m");
  expect(marking()).toBe(markDraft());
  await press("Escape");
  expect([marking(), openTitle()]).toEqual([null, "captions"]);
  await press("Escape");
  expect(openTitle()).toBeUndefined();
});

it("shows the whole timeline on any press on a request's band", async () => {
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockImplementation(function (this: HTMLElement) { return this.classList.contains("timeline-slider") ? 1000 : 0; });
  earlierRequestOnly(false);
  const later = laterRequest("chg_later", false);
  const at = new Date(Date.now() - 60_000).toISOString();
  const request = (id: string, instruction: string, changeId: string) => Task.parse({ id, projectId: PRJ, kind: "edit", agent: "claude",
    instruction, state: "done", createdBy: { type: "human", name: "Editor" }, changeIds: [changeId], createdAt: at, finishedAt: at });
  const change = { ...later.change, taskId: "task_fades", timelineEdits: [{ label: "outro fade", range: { start: 13, end: 15 } }] };
  data = { ...data, changes: [...data.changes.map(c => c.id === "chg_approved_2" ? { ...c, taskId: "task_zooms" } : c), change],
    tasks: [request("task_zooms", "Frame the screen", "chg_approved_2"), request("task_fades", "Fade both ends", "chg_later")] };
  useProjectStore.setState({ current: data });
  await showFolded();
  await act(async () => {});
  const ruler = () => container.querySelector(".timeline-ruler")!.textContent;
  const whole = ruler();
  const band = (changeId: string) => turnFor(changeId).querySelector<HTMLElement>(".unit-msg")!;
  // The band of the request already marked, then an earlier one's.
  for (const changeId of ["chg_later", "chg_approved_2"]) {
    for (let i = 0; i < 3; i++) await press("+");
    expect(ruler()).not.toBe(whole);
    await click(band(changeId));
    await act(async () => {});
    expect(ruler()).toBe(whole);
  }
});

it("shows draft timestamps on the player timeline, with seeking reserved for the timestamp click", async () => {
  idle();
  await show();
  const clock = composer.props!.messageClock!;
  const start = usePlayerStore.getState().time;
  await act(() => {
    useUiStore.getState().setAgentContext({ time: 5, version: clock.version, clipIds: [], fromMessage: true });
    useUiStore.getState().setAgentDraft("Compare 0:05, 0:08 and 0:05");
  });
  const marks = () => Array.from(container.querySelectorAll<HTMLElement>(".timeline-message-time")).map(mark => mark.dataset.time);
  expect(marks()).toEqual(["5", "8"]);
  expect(usePlayerStore.getState().time).toBe(start);
  await act(() => clock.seek(8));
  expect(usePlayerStore.getState().time).toBe(8);
  await act(() => useUiStore.getState().setAgentDraft(""));
  expect(marks()).toEqual([]);
});

it("keeps Add primary on a to-do, leaves L for playback and still aims the box at it with R", async () => {
  appliedEdits();
  vi.spyOn(api, "threadEdits").mockImplementation(async (_project, threadId) => ({ version: data.project.head!,
    edits: threadId !== threadWith("chg_approved_2").id ? [] : [
      { changeId: "chg_approved_2", spot: 0, label: "music bed", range: { start: 0, end: 16 }, previous: [] },
      { changeId: "chg_approved_2", spot: 1, label: "Add studio B-roll", range: { start: 4, end: 6 }, previous: [], marker: true, check: "Add B-roll here" },
      { changeId: "chg_approved_2", spot: 2, label: "intro title", range: { start: 9, end: 11 }, previous: [], check: "Check the intro title" },
    ] }));
  const keepSpy = vi.spyOn(api, "keepEdits").mockResolvedValue(undefined);
  await showFolded();
  await act(async () => {});
  const need = waitingCount;
  const rows = () => Array.from(editRows());
  const actions = () => [...editPanel()!.querySelectorAll(".edit-card-acts button")].map(b => [b.textContent, b.getAttribute("title")]);
  expect(need()).toBe("2 need you");

  await click(rows()[0]!);
  await act(async () => {});
  expect(actions()).toEqual([["Add", "Have Scarlet add it (A)"], ["Reject", "Reject edit (X)"], ["", null]]);
  expect([...editPanel()!.querySelectorAll(".edit-card-acts button.btn-primary")].map(b => b.textContent)).toEqual(["Add"]);
  // L no longer parks it: the to-do still waits, and its card stays open.
  await press("l");
  await act(async () => {});
  expect(keepSpy).not.toHaveBeenCalled();
  expect(need()).toBe("2 need you");
  expect(rowDetail(rows()[0])).toBe("To do");
  expect(editPanel()?.querySelector(".edit-card-title")?.textContent).toContain("Add B-roll here");
  // Revise aims the message box at the to-do. It waits on the editor until a revision actually goes out.
  await press("r");
  expect(useUiStore.getState().agentContext).toMatchObject({ changeId: "chg_approved_2" });
  expect(need()).toBe("2 need you");
});

it("puts kept and rejected flagged edits in Done while a dialogue pass waits on calls", async () => {
  runningPass();
  const thread = threadWith("chg_ready");
  const part = { ...data.changes.find(c => c.id === "chg_approved_2")!, id: "chg_part", taskId: "task_done", threadId: thread.id,
    createdAt: new Date(Date.now() - 30_000).toISOString() };
  data = { ...data, changes: [...data.changes.filter(c => c.id !== "chg_approved_2"), part],
    tasks: data.tasks.map(t => t.id === "task_done" ? { ...t, changeIds: [part.id, ...t.changeIds] } : t) };
  useProjectStore.setState({ current: data });
  vi.spyOn(api, "threadEdits").mockImplementation(async (_project, threadId) => ({ version: data.project.head!,
    edits: threadId !== thread.id ? [] : [
      { changeId: "chg_part", spot: 0, label: "wrap", range: { start: 11.5, end: 16 }, previous: [], check: CHECK, summary: SUMMARY },
      { changeId: "chg_part", spot: 1, label: "intro music", range: { start: 0, end: 4 }, previous: [], rejected: true as const, wasCheck: true as const },
    ] }));
  await show();
  await act(async () => {});
  // 3 calls + 1 waiting flagged edit = 4 need you. The already-rejected flagged edit is Done's row, marked Rejected.
  expect(needYou()).toBe("4 need you");
  expect(passRows().some(r => r.textContent?.includes("intro music"))).toBe(false);
  await showPart("Done");
  const intro = passRows().find(r => r.textContent?.includes("intro music"))!;
  expect([intro.classList.contains("is-rejected"), rowDetail(intro)])
    .toEqual([true, "Rejected"]);
  await showPart("Needs review");
  // Keep wrap: it is Done's too, and stays in Needs review for its moment marked Kept, dimmed and ticked, while the 3 calls
  // stay waiting.
  await click(passRows().find(r => r.textContent?.includes("wrap"))!);
  await act(async () => {});
  await press("k");
  await act(async () => {});
  expect(needYou()).toBe("3 need you");
  const wrap = passRows().find(r => r.textContent?.includes("wrap"))!;
  expect([wrap.classList.contains("is-decided"), ticked(wrap), rowDetail(wrap)])
    .toEqual([true, true, "Kept"]);
});

it("keeps the active retry in its original conversation block", async () => {
  // The request failed and was tried again. Its one block keeps the first attempt's name, and Scarlet works under the second.
  const again = data.tasks.find(t => t.id === "task_running")!;
  const failed = { ...again, id: "task_tried", state: "failed" as const, error: "unexpected status 500", retryTaskId: again.id,
    createdAt: new Date(Date.now() - 600_000).toISOString(), startedAt: new Date(Date.now() - 590_000).toISOString(), finishedAt: new Date(Date.now() - 580_000).toISOString() };
  data = { ...data, tasks: [failed, ...data.tasks] };
  useProjectStore.setState({ current: data });
  await show();
  const block = container.querySelector<HTMLElement>('.unit[data-run="task_tried"]')!;
  expect(block.querySelector(".req-now")).not.toBeNull();
  expect(container.querySelector('.unit[data-run="task_running"]')).toBeNull();
});

it("dashes every undecided Needs review cut and edit on the timeline, and draws decided or unflagged ones solid", async () => {
  runningPass();
  const ready = data.changes.find(c => c.id === "chg_ready")!;
  const part = { ...ready, id: "chg_part", intent: "requested" as const, state: "approved" as const, cutAssessments: undefined, cutChoices: undefined,
    createdAt: new Date(Date.parse(ready.createdAt!) - 60_000).toISOString() };
  data = { ...data, changes: data.changes.flatMap(c => c.id === "chg_ready" ? [part, c] : [c]),
    tasks: data.tasks.map(t => t.id === "task_done" ? { ...t, changeIds: [part.id, ...t.changeIds] } : t) };
  useProjectStore.setState({ current: data });
  const thread = threadWith("chg_ready");
  vi.spyOn(api, "timeline").mockResolvedValue({ timeline: { ...data.timeline!, version: "ver_1" } } as never);
  vi.spyOn(api, "threadEdits").mockImplementation(async (_project, threadId) => ({ version: data.project.head!,
    edits: threadId !== thread.id ? [] : [
      { changeId: "chg_part", spot: 0, label: "Flagged cut", range: { start: 8, end: 9 }, at: 8.5, kind: "cut" as const,
        beforeCut: { version: "ver_1", removed: { start: 8, end: 9 } }, previous: [], check: "Check the breath before this line." },
      { changeId: "chg_part", spot: 1, label: "Settled cut", range: { start: 10, end: 11 }, at: 10.5, kind: "cut" as const,
        beforeCut: { version: "ver_1", removed: { start: 10, end: 11 } }, previous: [] },
      { changeId: "chg_part", spot: 2, label: "Flagged zoom", range: { start: 12, end: 14 }, kind: "zoom" as const,
        previous: [], check: "Check framing." },
    ] }));
  const dashed = () => container.querySelector(".simple-timeline-band")?.classList.contains("is-proposed");
  // A decided row is Done's, and opening it from where it still is in Needs review shows Done: Needs review is pressed again
  // to go on to the next one that waits.
  const forYou = async () => { await showPart("Needs review"); await act(async () => {}); };
  await show();
  await act(async () => {});
  // 1. Waiting call: dashed.
  await openCall("Breath before the price.");
  expect(dashed()).toBe(true);
  // Decide it (Keep), then reopen it from Needs review: solid now that it's decided.
  await press("k");
  await act(async () => {});
  await openCall("Breath before the price.");
  expect(dashed()).toBe(false);
  await forYou();
  // 2. Waiting flagged applied cut in Needs review: dashed, matching waiting calls.
  await click(passRows().find(r => r.textContent?.includes("Flagged cut"))!);
  await act(async () => {});
  expect(dashed()).toBe(true);
  // Keep it, then reopen it from Needs review: solid once decided.
  await press("k");
  await act(async () => {});
  await click(passRows().find(r => r.textContent?.includes("Flagged cut"))!);
  await act(async () => {});
  expect(dashed()).toBe(false);
  await forYou();
  // 3. Waiting flagged non-cut edit: dashed while waiting, solid once kept.
  await click(passRows().find(r => r.textContent?.includes("Flagged zoom"))!);
  await act(async () => {});
  expect(dashed()).toBe(true);
  await press("k");
  await act(async () => {});
  await click(passRows().find(r => r.textContent?.includes("Flagged zoom"))!);
  await act(async () => {});
  expect(dashed()).toBe(false);
  await forYou();
  // 4. Unflagged cut opened from Confident edits in Needs review: solid.
  await click(rowNamed("Settled cut")!);
  await act(async () => {});
  expect(dashed()).toBe(false);
});

it("lights the row of the call Scarlet's question is about in the column of edits, whatever the call's place in the pass", async () => {
  finishedPass();
  idle();
  data = { ...data, changes: data.changes.map(c => c.id === "chg_ready" ? { ...c, cutReasons: STAGED.map(r => ({ start: r.start, end: r.end, reason: r.reason })) } : c) };
  const at = (ms: number) => new Date(Date.now() + ms).toISOString();
  // Scarlet revises two cuts of the pass at once, and asks about each. The box answers the first.
  const first = callRequest("task_first", 0, { kind: "revise" as const, state: "waiting_for_user" as const, question: "Cut after the breath, or before it?", createdAt: at(0), startedAt: at(0) });
  const second = callRequest("task_second", 1, { kind: "revise" as const, state: "waiting_for_user" as const, question: "Keep the price in?", createdAt: at(1000), startedAt: at(1000) });
  data = { ...data, tasks: [...data.tasks, first, second] };
  useProjectStore.setState({ current: data });
  await showFolded();
  await act(async () => {});
  const lit = () => columnRows("Needs review").map(row => [columnWords(row), row.classList.contains("is-asking-current")]);
  expect([boxTag(), composer.props!.targetTagNote]).toEqual(["Answer", "1 of 2"]);
  // The first call is the one asked about: its row is lit, and no other.
  expect(lit()).toEqual([["A clean retake.", true], ["Breath before the price.", false], ["Repeated aside.", false]]);
  // Answered, the first call moves immediately to Working. The box is on the second question, and so is the light.
  await onTestClock(async wait => {
    await event(d => ({ ...d, tasks: d.tasks.map(t => t.id === "task_first" ? { ...t, state: "running" as const, question: null } : t) }));
    await wait(0);
    expect(lit()).toEqual([["Breath before the price.", true], ["Repeated aside.", false]]);
  });
});

/** The heading of Working or Done at the column's foot, which opens and folds its rows. */
const columnPart = (name: "Working" | "Done") => [...editsColumn().querySelectorAll<HTMLButtonElement>(".review-sec")].find(b => b.querySelector("span")?.textContent === name)!;
it("shows the sample edits on first open and remembers folding them", async () => {
  const db = buildDb(true);
  const sample = db.tasks.find(t => t.id === "task_chat_direct")!;
  const tasks: ProjectData["tasks"] = [{ ...sample, context: { ...sample.context, sample: true } }];
  data = {
    ...data, tasks,
    changes: db.changes.filter(c => c.taskId === sample.id),
  };
  useProjectStore.setState({ current: data });
  await show();
  expect(columnPart("Done").getAttribute("aria-expanded")).toBe("true");
  expect(columnRows("Done").length).toBeGreaterThan(0);
  const realRequest = { ...sample, id: "my_request", changeIds: [], instruction: "Add titles" };
  await event(d => ({ ...d, tasks: [...tasks, realRequest] }));
  expect(columnPart("Done").getAttribute("aria-expanded")).toBe("false");
  await event(d => ({ ...d, tasks }));
  expect(columnPart("Done").getAttribute("aria-expanded")).toBe("true");
  await click(columnPart("Done"));
  expect(columnPart("Done").getAttribute("aria-expanded")).toBe("false");
  await act(async () => root.render(null));
  await show();
  expect(columnPart("Done").getAttribute("aria-expanded")).toBe("false");
  await click(columnPart("Done"));
  await event(d => ({ ...d, tasks: [...tasks, realRequest] }));
  expect(columnPart("Done").getAttribute("aria-expanded")).toBe("true");
  expect(columnRows("Done").length).toBeGreaterThan(0);
});

/** The row lit in the column: the cut or edit open on the card. */
const columnOpen = () => { const row = editsColumn().querySelector('[aria-current="true"]'); return row ? columnWords(row) : undefined; };

it("keeps ↑ and ↓ within Done in the column of edits: past its last row they stay, and don't go to another request's row that waits", async () => {
  flagged();
  appliedEdits();
  vi.spyOn(api, "threadEdits").mockImplementation(async (_project, threadId) => ({ version: data.project.head!,
    edits: threadId !== threadWith("chg_approved_2").id ? [] : [
      { changeId: "chg_approved_2", spot: 2, label: "wrap", range: { start: 11.5, end: 16 }, previous: [], check: CHECK, summary: SUMMARY },
    ] }));
  idle();
  await showFolded();
  await act(async () => {});
  // The pass has two calls that wait (0:18, 0:48) and a later request has a flagged edit (0:11): unified Needs review sorts them by video time.
  expect(columnRows("Needs review").map(columnWords)).toEqual(["wrap", "Breath before the price.", "The corrected image-input take belongs here."]);
  // The first call is kept: it lingers briefly marked Kept in Needs review, then moves to Done while the card goes on to the next waiting row.
  await click(columnRows("Needs review").find(row => columnWords(row) === "Breath before the price.")!);
  await onTestClock(async wait => {
    await press("k");
    await wait(0);
    expect(columnRows("Done")).toHaveLength(0);
    await wait(2800);
  });
  await click(columnPart("Done"));
  expect(columnRows("Done").map(columnWords)).toEqual(["Breath before the price."]);
  await click(columnRows("Done")[0]!);
  await act(async () => {});
  expect(columnOpen()).toBe("Breath before the price.");
  // ↓ from Done's last row stays there: the flagged edit of the request after it is Needs review's, not Done's.
  await press("ArrowDown");
  await act(async () => {});
  expect(columnOpen()).toBe("Breath before the price.");
  await press("ArrowUp");
  await act(async () => {});
  expect(columnOpen()).toBe("Breath before the price.");
  // Done is one unified list sorted by video time: ↑ from "wrap" (0:11) stops at Done's top without jumping to Needs review,
  // ↓ steps to the later Done row ("Breath before the price.", 0:18), and ↓ again stays at Done's bottom.
  await click(columnRows("Needs review").find(row => columnWords(row) === "wrap")!);
  await act(async () => {});
  await onTestClock(async wait => {
    await press("k");
    await wait(0);
    await wait(2800);
  });
  expect(columnRows("Done").map(columnWords)).toEqual(["wrap", "Breath before the price."]);
  await click(columnRows("Done").find(row => columnWords(row) === "wrap")!);
  await act(async () => {});
  expect(columnOpen()).toBe("wrap");
  await press("ArrowUp");
  await act(async () => {});
  expect(columnOpen()).toBe("wrap");
  await press("ArrowDown");
  await act(async () => {});
  expect(columnOpen()).toBe("Breath before the price.");
  await press("ArrowDown");
  await act(async () => {});
  expect(columnOpen()).toBe("Breath before the price.");
});

/**
 * Rows move for the rest of a test, as they do with motion on: the fade of a row leaving Needs review, and its room closing.
 * `closings` are the rows whose room was asked to close, each with what stops it.
 */
const withMotion = () => {
  vi.mocked(window.matchMedia).mockImplementation(query => ({ matches: false, media: query, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} }) as unknown as MediaQueryList);
  const closings: { row: Element; cancel: ReturnType<typeof vi.fn> }[] = [];
  vi.spyOn(Element.prototype, "animate").mockImplementation(function (this: Element) {
    const cancel = vi.fn();
    if (this.matches("li")) closings.push({ row: this, cancel });
    return { cancel, finished: new Promise(() => {}) } as unknown as Animation;
  });
  return closings;
};
/** Runs `see` on a clock the test moves: `wait` lets that long go by. */
const onTestClock = async (see: (wait: (ms: number) => Promise<void>) => Promise<void>) => {
  vi.useFakeTimers();
  try { await see(ms => act(async () => { await vi.advanceTimersByTimeAsync(ms); })); } finally { vi.useRealTimers(); }
};

it("opens a row's room again when ⌘Z takes its Keep back while it fades out of Needs review", async () => {
  appliedEdits();
  vi.spyOn(api, "unkeepEdits").mockResolvedValue(undefined);
  await showFolded();
  await act(async () => {});
  await openWaiting();
  await act(async () => {});
  await onTestClock(async wait => {
    await click(buttonIn(editPanel()!, "Keep")!);
    const closings = withMotion();
    const row = () => editsColumn().querySelector<HTMLElement>(".simple-pass-list > li")!;
    // Its moment over, the row fades and its room closes, so the rows under it don't jump.
    await wait(2500);
    expect([row().classList.contains("is-leaving"), closings.map(c => c.row === row()), row().dataset.closing, row().style.overflowY]).toEqual([true, [true], "", "clip"]);
    // ⌘Z takes the Keep back before it has gone: the row waits again, at its own height.
    await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "z", metaKey: true, bubbles: true, cancelable: true })); });
    await wait(0);
    expect([openTitle(), waitingCount()]).toEqual(["wrap", "1 needs you"]);
    expect([row().classList.contains("is-leaving"), closings[0]!.cancel.mock.calls.length, row().dataset.closing, row().style.overflowY]).toEqual([false, 1, undefined, ""]);
  });
});

it("goes on from the last edit kept to another request's edit that says Needs your answer", async () => {
  appliedEdits();
  idle();
  const asking = threadWith("chg_approved_2"), other = threadWith("chg_approved_1");
  // Two requests, each with one row in Needs review: an edit that waits, and one whose revision has stopped to ask something.
  vi.spyOn(api, "threadEdits").mockImplementation(async (_project, threadId) => ({ version: data.project.head!,
    edits: threadId === asking.id ? [{ changeId: "chg_approved_2", spot: 2, label: "wrap", range: { start: 11.5, end: 16 }, previous: [], check: CHECK, summary: SUMMARY }]
      : threadId === other.id ? [{ changeId: "chg_approved_1", spot: 0, label: "false start", range: { start: 1, end: 2 }, previous: [], check: "The join may click" }] : [] }));
  const base = data.tasks.find(t => t.id === "task_done")!, now = new Date().toISOString();
  data = { ...data, tasks: [...data.tasks, { ...base, id: "task_fix", kind: "edit" as const, state: "waiting_for_user" as const, question: "Keep the new pickup?", summary: null, changeIds: [],
    instruction: "Keep the last word.", createdAt: now, startedAt: now, finishedAt: undefined, expectedSeconds: undefined,
    context: { threadId: asking.id, changeId: "chg_approved_2", editIndex: 2, time: 11.5, end: 16, message: "Keep the last word." } }] };
  useProjectStore.setState({ current: data });
  await showFolded();
  await act(async () => {});
  const rows = () => columnRows("Needs review").map(row => [columnWords(row), rowDetail(row)]);
  expect([rows(), waitingCount()]).toEqual([[["false start", undefined], ["wrap", "Needs your answer"]], "2 need you"]);
  await click(columnRows("Needs review")[0]!);
  await act(async () => {});
  expect(columnOpen()).toBe("false start");
  // Kept, it is the last that simply waits. The card goes on to the one row left in Needs review, which asks for an answer,
  // while the kept row lingers briefly in place before moving cleanly to Done.
  await onTestClock(async wait => {
    await press("k");
    await wait(0);
    expect(columnOpen()).toBe("wrap");
    expect(rows()).toEqual([["false start", "Kept"], ["wrap", "Needs your answer"]]);
    await wait(2800);
    expect([rows(), columnOpen()]).toEqual([[["wrap", "Needs your answer"]], "wrap"]);
  });
});

it("keeps an edit's card up with Scarlet's question while its revision waits on the editor, and answers it in the chat", async () => {
  appliedEdits();
  idle();
  const asking = threadWith("chg_approved_2");
  vi.spyOn(api, "threadEdits").mockImplementation(async (_project, threadId) => ({ version: data.project.head!,
    edits: threadId === asking.id ? [{ changeId: "chg_approved_2", spot: 2, label: "wrap", range: { start: 11.5, end: 16 }, previous: [], check: CHECK, summary: SUMMARY }] : [] }));
  const base = data.tasks.find(t => t.id === "task_done")!, now = new Date().toISOString();
  data = { ...data, tasks: [...data.tasks, { ...base, id: "task_fix", kind: "edit" as const, state: "waiting_for_user" as const, question: "Keep the new pickup?",
    questionChoices: ["Keep it", "Drop it"], summary: null, changeIds: [], instruction: "Keep the last word.", createdAt: now, startedAt: now, finishedAt: undefined,
    expectedSeconds: undefined, context: { threadId: asking.id, changeId: "chg_approved_2", editIndex: 2, time: 11.5, end: 16, message: "Keep the last word." } }] };
  useProjectStore.setState({ current: data });
  await showFolded();
  await act(async () => {});
  await click(columnRows("Needs review").find(row => columnWords(row) === "wrap")!);
  await act(async () => {});
  expect(columnOpen()).toBe("wrap");
  // The card is up, with the question on it. Nothing about this version is the editor's to decide until they answer:
  // Needs your answer stands where Revise, Keep and Reject were.
  const card = editPanel()!;
  expect(card).not.toBeNull();
  expect(card.querySelector(".edit-card-ask")?.textContent).toBe("Scarlet asks Keep the new pickup?");
  expect([...card.querySelectorAll("button")].map(b => b.textContent?.trim())).not.toContain("Keep");
  expect(card.querySelector(".edit-card-skip, .review-actions")).toBeNull();
  const answer = card.querySelector<HTMLButtonElement>(".edit-card-status.is-ask")!;
  expect([answer.tagName, answer.textContent]).toEqual(["BUTTON", "Needs your answer"]);
  // The answer is written in the chat: the message box is on the question, and nothing on the card picks an answer.
  const onQuestion = () => [composer.props?.targetTag, (composer.props as { askedTask?: { id: string } }).askedTask?.id];
  expect(onQuestion()).toEqual(["Answer", "task_fix"]);
  expect(card.querySelector(".composer-ask-choice")).toBeNull();
  // Taken off the box, Needs your answer puts it back on the question.
  await act(async () => composer.props!.onClearTarget!());
  expect(onQuestion()).toEqual([undefined, undefined]);
  expect(editPanel()).not.toBeNull();
  await click(editPanel()!.querySelector<HTMLButtonElement>(".edit-card-status.is-ask")!);
  await act(async () => {});
  expect(onQuestion()).toEqual(["Answer", "task_fix"]);
});

it("omits the N-of-M counter on flagged edit cards while stepping through Needs review", async () => {
  appliedEdits();
  idle();
  const wrap = threadWith("chg_approved_2"), other = threadWith("chg_approved_1");
  // Two requests: one with two flagged edits and one with a third, between them on the timeline.
  vi.spyOn(api, "threadEdits").mockImplementation(async (_project, threadId) => ({ version: data.project.head!,
    edits: threadId === wrap.id ? [{ changeId: "chg_approved_2", spot: 2, label: "wrap", range: { start: 11.5, end: 16 }, previous: [], check: CHECK, summary: SUMMARY }]
      : threadId === other.id ? [{ changeId: "chg_approved_1", spot: 0, label: "false start", range: { start: 1, end: 2 }, previous: [], check: "The join may click" },
        { changeId: "chg_approved_1", spot: 1, label: "long pause", range: { start: 18, end: 19 }, previous: [], check: "The pause may be meant" }] : [] }));
  await showFolded();
  await act(async () => {});
  const place = () => editPanel()?.querySelector(".edit-card-count")?.textContent;
  expect([columnRows("Needs review").map(columnWords), waitingCount()]).toEqual([["false start", "wrap", "long pause"], "3 need you"]);
  // ↑ ↓ still step through everything in Needs review, while the card stays free of a "1 of 3" counter.
  await click(columnRows("Needs review")[0]!);
  await act(async () => {});
  expect([columnOpen(), place()]).toEqual(["false start", undefined]);
  await press("ArrowDown");
  await act(async () => {});
  expect([columnOpen(), place()]).toEqual(["wrap", undefined]);
  await press("ArrowDown");
  await act(async () => {});
  expect([columnOpen(), place()]).toEqual(["long pause", undefined]);
});

it("keeps the column of edits, and no \u201cNothing waits on you.\u201d, for a kept edit whose revision stopped early and offers Resume", async () => {
  appliedEdits();
  idle();
  const thread = threadWith("chg_approved_2");
  // The project's one edit, kept. The editor sent it back, and that request stopped early: it is the only row there is.
  vi.spyOn(api, "threadEdits").mockImplementation(async (_project, threadId) => ({ version: data.project.head!,
    edits: threadId === thread.id ? [{ changeId: "chg_approved_2", spot: 1, label: "captions", range: { start: 0.2, end: 2.4 }, previous: [] }] : [] }));
  const base = data.tasks.find(t => t.id === "task_done")!, now = new Date().toISOString();
  data = { ...data, changes: data.changes.filter(c => c.id === "chg_approved_2"),
    tasks: [...data.tasks, { ...base, id: "task_made", kind: "edit" as const, instruction: "Tighten the wrap, add music and captions.",
      context: { message: "Tighten the wrap, add music and captions." }, changeIds: ["chg_approved_2"] },
    { ...base, id: "task_fix", kind: "edit" as const, state: "cancelled" as const, question: null, summary: null, changeIds: [],
      instruction: "Bigger captions.", createdAt: now, startedAt: now, finishedAt: now, expectedSeconds: undefined,
      context: { threadId: thread.id, changeId: "chg_approved_2", editIndex: 1, time: 0.2, end: 2.4, message: "Bigger captions." } }] };
  useProjectStore.setState({ current: data });
  localStorage.setItem(`scarlet.kept-edits.v1/${PRJ}/${thread.id}`, JSON.stringify(["chg_approved_2/1"]));
  await showFolded();
  await act(async () => {});
  const forYou = () => editsColumn().querySelector('[role="group"][aria-label="Needs review"]')!;
  const says = () => [editsColumn().hidden, columnRows("Needs review").map(columnWords),
    !!forYou().querySelector('.edit-conversation button[data-undo-notice]'),
    forYou().querySelector(".simple-review-empty")?.textContent, container.querySelector(".simple-header h2.review-sec .review-sec-num")?.textContent];
  // Its row is in Needs review with the interrupted-conversation link (whose conversation holds Resume).
  // Nothing is counted: only calls and flagged edits are.
  expect(says()).toEqual([false, ["captions"], true, undefined, "0"]);
  expect(buttonIn(container.querySelector('.unit[data-run="task_fix"]')!, "Resume")?.textContent).toBe("Resume");
  // Picked up again, the edit moves immediately to Working while Needs review shows "Nothing waits on you.".
  await onTestClock(async wait => {
    await event(d => ({ ...d, tasks: d.tasks.map(t => t.id === "task_fix" ? { ...t, state: "running" as const, finishedAt: undefined } : t) }));
    await wait(0);
    expect(says()).toEqual([false, [], false, "Nothing waits on you.", "0"]);
    expect(columnRows("Working").map(columnWords)).toEqual(["captions"]);
  });
  localStorage.clear();
});

it("reopens a cut's card with Keep and Revise when ⌘Z immediately takes back Reject edit", async () => {
  appliedEdits();
  const head = data.project.head!;
  vi.spyOn(api, "timeline").mockImplementation(async (_, version = "head") => ({ timeline: { ...data.timeline!, version } }));
  const cutList = (over: object = {}) => vi.spyOn(api, "threadEdits").mockImplementation(async (_project, threadId) => ({
    version: data.project.head!,
    edits: threadId !== threadWith("chg_approved_2").id ? [] : [
      { changeId: "chg_approved_2", spot: 0, label: "music bed", range: { start: 0, end: 16 }, previous: [] },
      { changeId: "chg_approved_2", spot: 1, label: "captions", range: { start: 0.5, end: 3.5 }, at: 2, kind: "cut" as const, previous: [],
        check: "Check cut.", beforeCut: { version: head, removed: { start: 2, end: 2.4 } }, ...over },
      { changeId: "chg_approved_2", spot: 2, label: "wrap", range: { start: 11.5, end: 16 }, previous: [], check: CHECK, summary: SUMMARY },
    ],
  }));
  let listed = cutList();
  const land = (version: string) => {
    const cur = useProjectStore.getState().current!;
    data = { ...cur, project: { ...cur.project, head: version }, timeline: cur.timeline && { ...cur.timeline, version } };
    useProjectStore.setState({ current: data });
  };
  const rejectEdits = vi.fn(async () => {
    listed.mockRestore();
    listed = cutList({ rejected: true, beforeCut: undefined, at: undefined, kind: "restore" as const, range: { start: 2, end: 2.4 } });
    land("ver_back");
    return "ver_back";
  });
  const historyEdit = vi.fn(async () => {
    listed.mockRestore();
    listed = cutList();
    land("ver_cut_again");
  });
  useProjectStore.setState({ createTask: vi.fn(), rejectEdits: rejectEdits as never, historyEdit: historyEdit as never });
  await show();
  const row = rowNamed("captions");
  await click(row);
  await act(async () => {});
  expect(buttonIn(editPanel()!, "Keep")).not.toBeUndefined();
  await click(openHead()!.querySelector<HTMLButtonElement>('.edit-card-acts > .edit-card-reject[aria-label="Reject edit"]')!);
  await act(async () => {});
  // Rejecting closes the card to show the timeline without that edit, with no Rejected card.
  expect([openTitle(), editPanel(), container.querySelector('.cut-transport > .edit-card[aria-label="Rejected edit"]')]).toEqual([undefined, null, null]);
  await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "z", metaKey: true, bubbles: true, cancelable: true })); });
  await act(async () => {});
  await act(async () => {});
  expect(historyEdit.mock.calls).toEqual([["ver_back", "revert"]]);
  expect([openTitle(), container.querySelector('.cut-transport > .edit-card[aria-label="Rejected edit"]'), !!editPanel() && !!buttonIn(editPanel()!, "Keep")])
    .toEqual(["captions", null, true]);
});

/** A request whose two edits are flagged, with the captions sent back and that revision stopped to ask the editor something. */
const flaggedPairOneAsking = () => {
  appliedEdits();
  idle();
  const thread = threadWith("chg_approved_2");
  vi.spyOn(api, "threadEdits").mockImplementation(async (_project, threadId) => ({
    version: data.project.head!,
    edits: threadId !== thread.id ? [] : [
      { changeId: "chg_approved_2", spot: 1, label: "captions", range: { start: 0.2, end: 2.4 }, previous: [], check: "The second line runs long" },
      { changeId: "chg_approved_2", spot: 2, label: "wrap", range: { start: 11.5, end: 16 }, previous: [], check: CHECK, summary: SUMMARY },
    ],
  }));
  const base = data.tasks.find(t => t.id === "task_done")!, now = new Date().toISOString();
  data = {
    ...data,
    changes: data.changes.filter(c => c.id === "chg_approved_2"),
    tasks: [...data.tasks,
      { ...base, id: "task_made", kind: "edit" as const, instruction: "Add captions and tighten the wrap.",
        context: { message: "Add captions and tighten the wrap." }, changeIds: ["chg_approved_2"] },
      { ...base, id: "task_ask", kind: "edit" as const, state: "waiting_for_user" as const, question: "Upper or lower third?", summary: null, changeIds: [],
        instruction: "Move the captions.", createdAt: now, startedAt: now, finishedAt: undefined, expectedSeconds: undefined,
        context: { threadId: thread.id, changeId: "chg_approved_2", editIndex: 1, time: 0.2, end: 2.4, message: "Move the captions." } }],
  };
  useProjectStore.setState({ current: data });
};

it.each(["before", "after"])("answers an edit card's own revision even when it was asked %s another question in the same thread", async order => {
  flaggedPairOneAsking();
  await showFolded();
  await act(async () => {});
  await openWaiting();
  await click(editRows().find(row => columnWords(row) === "wrap")!);
  expect(openTitle()).toBe("wrap");

  const first = data.tasks.find(task => task.id === "task_ask")!;
  // The wrap question arrives in this window second. A delayed update can carry an earlier question timestamp.
  const questionAt = new Date(Date.parse(first.startedAt!) + (order === "before" ? -1000 : 1000)).toISOString();
  const wrap = { ...first, id: "task_wrap", question: "Keep the final line?", questionAt,
    context: { ...first.context, editIndex: 2, time: 11.5, end: 16 } };
  data = { ...data, tasks: [...data.tasks, wrap] };
  await act(async () => useProjectStore.setState({ current: data }));
  expect(editPanel()?.querySelector(".edit-card-ask")?.textContent).toContain(wrap.question);
  const answer = editPanel()!.querySelector<HTMLButtonElement>("button.edit-card-status.is-ask");
  expect(answer).not.toBeNull();
  await click(answer!);
  expect((composer.props as { askedTask?: { id: string } }).askedTask?.id).toBe(wrap.id);
});

it("goes on from the last flagged edit kept to the same request's edit that says Needs your answer", async () => {
  flaggedPairOneAsking();
  await showFolded();
  await act(async () => {});
  expect(waitingCount()).toBe("2 need you");
  await click(columnRows("Needs review").find(row => columnWords(row) === "wrap")!);
  await act(async () => {});
  expect(columnOpen()).toBe("wrap");
  // Kept, it was the last that simply waits: the card goes on to the captions, which ask for an answer, and doesn't close.
  await press("k");
  await act(async () => {});
  expect(columnOpen()).toBe("captions");
  localStorage.clear();
});

it("loads without crashing when the focused waiting pass has a flagged edit on the timeline", async () => {
  runningPass();
  const ready = data.changes.find(c => c.id === "chg_ready")!;
  const part = { ...ready, id: "chg_part", intent: "requested" as const, state: "approved" as const, cutAssessments: undefined, cutChoices: undefined,
    createdAt: new Date(Date.parse(ready.createdAt!) - 60_000).toISOString() };
  data = { ...data, changes: data.changes.flatMap(c => c.id === "chg_ready" ? [part, c] : [c]),
    tasks: data.tasks.map(t => t.id === "task_done" ? { ...t, changeIds: [part.id, ...t.changeIds] } : t) };
  useProjectStore.setState({ current: data });
  const thread = threadWith("chg_ready");
  vi.spyOn(api, "threadEdits").mockImplementation(async (_project, threadId) => ({ version: data.project.head!,
    edits: threadId !== thread.id ? [] : [
      { changeId: "chg_part", spot: 0, label: "Flagged zoom", range: { start: 12, end: 14 }, kind: "zoom" as const, previous: [], check: "Check framing." },
      { changeId: "chg_part", spot: 1, label: "Settled zoom", range: { start: 20, end: 22 }, kind: "zoom" as const, previous: [] },
    ] }));
  await showFolded();
  await act(async () => {});
  // Focusing the waiting pass (as opening or reopening its flagged edit on load does) builds timeline dots with passEditNum.
  await click(columnRows("Needs review").find(row => columnWords(row) === "Flagged zoom")!);
  await act(async () => {});
  expect(columnOpen()).toBe("Flagged zoom");
});

it("merges review items from multiple requests in timeline order in the fixed bottom dock and steps across them", async () => {
  appliedEdits();
  const later = laterRequest("chg_later");
  data = { ...data, changes: [...data.changes, later.change] };
  idle();
  useProjectStore.setState({ current: data });
  await showFolded();
  await act(async () => {});

  expect(waitingCount()).toBe("2 need you");
  const labels = () => editRows().map(columnWords);
  expect(labels()).toEqual(["wrap", "outro fade", "music bed", "captions"]);

  // Clicking Needs review opens the earliest waiting row across requests, and ArrowDown steps straight to the next request's row.
  await openWaiting();
  await act(async () => {});
  expect(openTitle()).toBe("wrap");
  await press("ArrowDown");
  await act(async () => {});
  expect(openTitle()).toBe("outro fade");
  await press("ArrowUp");
  await act(async () => {});
  expect(openTitle()).toBe("wrap");
});

it("clears an untouched range from an otherwise empty draft so its times leave the timeline", async () => {
  idle();
  await show();
  await markOnRuler(11, 16);
  expect(useUiStore.getState().agentDraft.trim()).toBe("0:11 – 0:16");
  await markOnRuler(10, 15);
  expect(useUiStore.getState().agentDraft.trim()).toBe("0:10 – 0:15");
  await act(async () => { container.querySelector<HTMLButtonElement>(".timeline-range-clear")!.click(); });
  expect(useUiStore.getState().agentDraft).toBe("");
  expect(useUiStore.getState().agentContext).toBeNull();
  expect(container.querySelector(".timeline-range, .timeline-range-handle, .timeline-message-time")).toBeNull();
});

it("preserves an editor's own timestamps even if they match a cleared range", async () => {
  idle();
  await show();
  await markOnRuler(11, 16);
  const words = useUiStore.getState().agentDraft;
  await act(async () => useUiStore.getState().setAgentDraft("Keep " + words));
  await act(async () => useUiStore.getState().setAgentDraft(words));
  await act(async () => { container.querySelector<HTMLButtonElement>(".timeline-range-clear")!.click(); });
  expect(useUiStore.getState().agentDraft).toBe(words);
  expect(container.querySelector(".timeline-range")).toBeNull();
});

it("leaves the times a marked stretch wrote into the message when the stretch is taken off", async () => {
  beforeClipReady();
  await show();
  const marked = () => (useUiStore.getState().agentContext as AgentContext | null)?.markedRange;
  await act(async () => useUiStore.getState().setAgentDraft("Tighten the pauses here "));
  await markOnRuler(11, 16);
  expect(marked()).toBeDefined();
  const written = useUiStore.getState().agentDraft;
  expect(written).not.toBe("Tighten the pauses here ");
  // The × on the stretch takes the stretch off the timeline; the words stay as the editor has them.
  await act(async () => { container.querySelector<HTMLButtonElement>(".timeline-range-clear")!.click(); });
  expect(marked()).toBeUndefined();
  expect(useUiStore.getState().agentDraft).toBe(written);
});

it("tells the message box to leave focus where it is when ← or → steps a marked stretch's end, not when a drag marks it", async () => {
  idle();
  await show();
  const wasInsert = draftInserter.insert;
  const insert = vi.fn();
  draftInserter.insert = insert;
  try {
    await markOnRuler(4, 10);
    expect(insert).toHaveBeenCalledTimes(1);
    expect([insert.mock.calls[0]![0], insert.mock.calls[0]![1], !!insert.mock.calls[0]![2]]).toEqual(["0:04 – 0:10", undefined, false]);
    const handle = container.querySelector<HTMLButtonElement>(".timeline-range-handle.is-end")!;
    handle.focus();
    for (let i = 0; i < 60 && insert.mock.calls.length === 1; i++) {
      await act(async () => { handle.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true, cancelable: true })); });
    }
    expect(insert).toHaveBeenCalledTimes(2);
    expect(insert).toHaveBeenLastCalledWith("0:04 – 0:11", "0:04 – 0:10", true);
  } finally {
    draftInserter.insert = wasInsert;
  }
});

it("keeps an unchecked cut open across manual edge saves until Done, even when the live update arrives first", async () => {
  const { save } = runningPass([STAGED[1]!]);
  await event(d => ({ ...d, tasks: d.tasks.map(t => t.id === "task_done" ? { ...t, state: "done" } : t),
    changes: d.changes.map(c => c.id === "chg_ready" ? { ...c, cutAssessments: undefined, threadId: "task_done" } : c) }));
  const approve = vi.fn().mockResolvedValue({ outcome: "applied" });
  useProjectStore.setState({ approve });
  let finish!: () => void;
  const revise = vi.spyOn(api, "reviseStagedCut").mockImplementation(async (id, index, body) => {
    const current = useProjectStore.getState().current!;
    const old = current.changes.find(c => c.id === id)!;
    const cuts = [{ start: body.start, end: body.end, reason: body.reason }];
    const change: typeof old = { ...old, id: id + "_moved", toVersion: old.toVersion + "_moved", taskId: undefined,
      adjustedCut: { changeId: id, index }, cutReasons: cuts, cutAssessments: askAll(cuts), createdAt: new Date().toISOString() };
    useProjectStore.setState({ current: { ...current, changes: [...current.changes, change] } });
    await new Promise<void>(resolve => { finish = resolve; });
    return { change, index };
  });
  await show();
  await openCall(STAGED[1]!.reason);
  await pauses();
  for (const [edge, key] of [["start", "ArrowLeft"], ["end", "ArrowRight"]] as const) {
    const handle = container.querySelector<HTMLElement>(`[data-cut-handle="${edge}"]`)!;
    await act(async () => { handle.dispatchEvent(new KeyboardEvent("keydown", { key, shiftKey: true, bubbles: true })); });
    expect(call()).not.toBeNull();
    await act(async () => finish());
    expect(buttonIn(call(), "Done")).toBeDefined();
    expect(passRows()).toHaveLength(1);
    expect(approve).not.toHaveBeenCalled();
    expect(save).not.toHaveBeenCalled();
  }
  expect(revise.mock.calls.map(([id]) => id)).toEqual(["chg_ready", "chg_ready_moved"]);
  await click(buttonIn(call(), "Done")!);
  expect(save).toHaveBeenCalledWith("chg_ready_moved_moved", expect.objectContaining({ choices: [{ index: 0, choice: "cut" }] }));
  expect(approve).toHaveBeenCalledOnce();
  expect(call()).toBeNull();
});

it("keeps a call's timeline and its pictures while a dragged edge's revision comes back", async () => {
  appliedPart();
  // Calls keep the order they reached the editor in across a revision, which carries the open call onto it.
  const ordered = (cuts: Staged[]) => askAll(cuts).map((a, i) => ({ ...a, askOrder: i + 1 }));
  data = { ...data, changes: data.changes.map(c => c.id === "chg_ready" ? { ...c, cutAssessments: ordered(STAGED) } : c) };
  useProjectStore.setState({ current: data });
  const moved = STAGED.map((c, i) => i === 1 ? { ...c, start: 5.8 } : c);
  const revise = vi.spyOn(api, "reviseStagedCut").mockImplementation(async () => {
    const old = useProjectStore.getState().current!.changes.find(c => c.id === "chg_ready")!;
    return { change: { ...old, id: "chg_ready_moved", toVersion: "ver_moved_review", cutReasons: moved, cutAssessments: ordered(moved), createdAt: new Date().toISOString() }, index: 1 };
  });
  await show();
  await act(async () => {});
  await openCall("Breath before the price.");
  await act(async () => {});
  // The call is shown on the version that still has the footage of the cut beside it.
  expect(container.querySelector(".simple-timeline-gap")).not.toBeNull();
  const panel = container.querySelector(".timeline-panel");
  const slider = container.querySelector<HTMLElement>(".timeline-slider")!;
  slider.getBoundingClientRect = () => ({ left: 0, top: 0, width: 800, height: 100, right: 800, bottom: 100 }) as DOMRect;
  const handle = container.querySelector<HTMLElement>('[data-cut-handle="start"]')!;
  const x = parseFloat(handle.style.left) * 8;
  await act(async () => { handle.dispatchEvent(new PointerEvent("pointerdown", { pointerId: 7, button: 0, isPrimary: true, clientX: x, bubbles: true })); });
  await act(async () => { document.dispatchEvent(new PointerEvent("pointermove", { pointerId: 7, clientX: x - 20, bubbles: true })); await new Promise(requestAnimationFrame); });
  await act(async () => { document.dispatchEvent(new PointerEvent("pointerup", { pointerId: 7, clientX: x - 20, bubbles: true })); });
  await act(async () => {});
  await act(async () => {});
  expect(revise).toHaveBeenCalledTimes(1);
  // The pass's edits are read again for the revised proposal. Meanwhile the call stays on that version: the timeline
  // isn't built again for the working cut and back, which loaded every still on it twice.
  expect(container.querySelector(".timeline-panel")).toBe(panel);
  expect(container.querySelector(".simple-timeline-gap")).not.toBeNull();
});

it("holds the last picture while opening a cached clip in Notes and returning to the video", async () => {
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({ drawImage: vi.fn() } as unknown as CanvasRenderingContext2D);
  vi.spyOn(api, "sourceCache").mockResolvedValue({ state: "ready", fileKey: "k" } as never);
  const full = data.renders.find(r => r.kind === "full")!;
  vi.spyOn(api, "renders").mockResolvedValue({ renders: [{ ...full, key: "preview", state: "done" }],
    fullRenderKeys: { context: "c", preview: "preview", delivery: "d" } });
  const held = () => container.querySelector(".monitor-load-held canvas");
  const decode = async () => {
    const video = player.element()!;
    Object.defineProperties(video, { readyState: { value: 4 }, videoWidth: { value: 1920 }, videoHeight: { value: 1080 } });
    await act(async () => { video.dispatchEvent(new Event("loadeddata")); });
    expect(held()).toBeNull();
    return video;
  };
  await show();
  const edit = await decode();
  await openMedia();
  const file = data.media.find(m => m.kind === "video")!;
  await click(container.querySelector(`button[aria-label="Take notes on ${file.name}"]`)!);
  expect(player.element()).not.toBe(edit);
  expect(held()).not.toBeNull();
  const note = await decode();
  await click(container.querySelector(".notes-mode-back")!);
  expect(player.element()).not.toBe(note);
  expect(held()).not.toBeNull();
  await decode();
});

it("returns the picture and playhead together when Notes reuses the project's unedited clip", async () => {
  data = { ...data, project: { ...data.project, head: null }, timeline: null, tasks: [], changes: [], notes: [] };
  useProjectStore.setState({ current: data });
  vi.spyOn(api, "sourceCache").mockResolvedValue({ state: "ready", fileKey: "k" } as never);
  await show();
  const video = player.element()!;
  Object.defineProperties(video, { readyState: { value: 4 }, duration: { value: 20 } });
  await act(async () => { video.dispatchEvent(new Event("loadedmetadata")); player.seek(8, true); });
  expect(video.currentTime).toBe(8);
  await openMedia();
  const file = data.media.find(m => m.kind === "video")!;
  await click(container.querySelector(`button[aria-label="Take notes on ${file.name}"]`)!);
  await act(async () => { player.pause(); player.seek(3, true); });
  expect(video.currentTime).toBe(3);
  await click(container.querySelector(".notes-mode-back")!);
  expect(player.element()).toBe(video);
  expect(usePlayerStore.getState().time).toBe(8);
  expect(video.currentTime).toBe(8);
});

it("opens Notes mode on a raw file from Media's Take notes, with Esc or Back to your edit to return", async () => {
  const file = data.media.find(m => m.kind === "video")!;
  useProjectStore.setState({ current: { ...data, notes: [...data.notes,
    { id: "note_raw", projectId: data.id, version: data.project.head!, mediaId: file.id, time: 4, clipIds: [], text: "Best take", author: { type: "human", name: "Ana" }, state: "open" }] } });
  await show();
  await act(async () => {});
  // Nothing over the player picks what it shows: a raw file is opened from Media.
  expect(container.querySelector(".stage-topbar-end .preference-select")).toBeNull();
  expect(container.querySelector(".notes-mode-head")).toBeNull();
  expect(composer.props!.notes).toBeUndefined();
  const takeNotes = async () => {
    await openMedia();
    await act(async () => { await vi.dynamicImportSettled(); });
    return vi.waitFor(() => {
      const b = container.querySelector<HTMLButtonElement>(`button[aria-label="Take notes on ${file.name}"]`);
      if (!b) throw new Error("no Take notes yet");
      return b;
    });
  };

  // Each video or sound file's row in Media says how many notes it has, and Take notes opens it.
  const open = await takeNotes();
  expect(open.closest(".media-row")?.textContent).toContain("1 note");
  await click(open);
  const heading = container.querySelector(".notes-mode-head")!;
  expect(heading.textContent).toContain("Notes mode");
  expect(heading.querySelector('[role="tooltip"]')?.textContent).toContain("Nothing gets edited now.");
  expect(heading.querySelector(".notes-mode-file")?.textContent).toBe(`${file.name} · 1 note`);
  expect(heading.querySelector(".preference-select")).toBeNull();
  // It is a mode of its own: the edits column steps aside, and the chat's column lists the file's notes instead of the
  // conversation. A press on a note goes to it; its × takes it off.
  expect(container.querySelector<HTMLElement>("#simple-review-rail")?.hidden).toBe(true);
  expect(container.querySelector<HTMLElement>(".simple-chat")?.hidden).toBe(true);
  const notesList = container.querySelector(".notes-list")!;
  expect(notesList.textContent).toContain("You’re in Notes mode");
  expect(notesList.textContent).toContain(file.name);
  expect(notesList.querySelector(".notes-list-row")?.textContent).toContain("Best take");
  await click(notesList.querySelector(".notes-list-row")!);
  expect(usePlayerStore.getState().time).toBeCloseTo(4);
  const dismiss = vi.spyOn(useProjectStore.getState(), "dismissNote").mockResolvedValue();
  await click(notesList.querySelector(".notes-list-remove")!);
  expect(dismiss).toHaveBeenCalledWith(data.id, "note_raw");
  dismiss.mockRestore();
  // The box saves notes on that file, and the file's notes are dots on its timeline.
  expect(composer.props!.notes).toMatchObject({ mediaId: file.id, name: file.name });
  expect(container.querySelectorAll(".simple-timeline-mark").length).toBeGreaterThan(0);

  // Conversion failure leaves the original on the file. Retrying sends that same note once.
  const note = useProjectStore.getState().current!.notes.find(n => n.id === "note_raw")!;
  const create = vi.spyOn(api, "createTask").mockRejectedValueOnce(new Error("Engine unavailable"))
    .mockResolvedValueOnce({ task: data.tasks[0]!, note: { ...note, state: "dismissed" } });
  await act(async () => composer.props!.notes!.onSaved!(note, note.text));
  await click(container.querySelector(".note-saved-notice button")!);
  expect(notesList.querySelector(".notes-list-row")?.textContent).toContain(note.text);
  expect(container.querySelector(".note-saved-notice [role=alert]")?.textContent).toContain("Engine unavailable");
  await click(container.querySelector(".note-saved-notice button")!);
  expect(create).toHaveBeenLastCalledWith(data.id, expect.objectContaining({ fromNoteId: note.id, instruction: note.text,
    context: expect.objectContaining({ mediaId: file.id, time: note.time, branch: "main" }) }));
  expect(notesList.querySelector(".notes-list-row")).toBeNull();
  expect(container.querySelector(".note-saved-notice")?.textContent).toContain("Sent to Scarlet");
  create.mockRestore();

  // The tag's × makes the message an edit; another file, or sending it, puts Notes mode back.
  await act(async () => composer.props!.notes!.onEditInstead());
  expect(composer.props!.notes).toBeUndefined();
  await act(async () => composer.props!.onSent!());
  expect(composer.props!.notes).toMatchObject({ mediaId: file.id });

  await click(container.querySelector(".notes-mode-back")!);
  expect(container.querySelector(".notes-mode-head")).toBeNull();
  expect(composer.props!.notes).toBeUndefined();
  expect(container.querySelector(".notes-list")).toBeNull();
  expect(container.querySelector<HTMLElement>("#simple-review-rail")?.hidden).toBe(false);
  expect(container.querySelector<HTMLElement>(".simple-chat")?.hidden).toBe(false);

  // Esc goes back too.
  await click(await takeNotes());
  expect(container.querySelector(".notes-mode-head")).not.toBeNull();
  await act(async () => window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
  expect(container.querySelector(".notes-mode-head")).toBeNull();
});

it("closes the card and keeps Done folded after deciding the last waiting call", async () => {
  flagged();
  appliedEdits();
  idle();
  const approve = vi.fn().mockResolvedValue({ outcome: "applied" });
  useProjectStore.setState({ current: data, approve });
  await showFolded();
  await act(async () => {});

  const doneToggle = () => [...editsColumn().querySelectorAll<HTMLButtonElement>(".review-rail-foot .review-sec")].find(b => b.textContent?.startsWith("Done"))!;
  const doneBody = () => editsColumn().querySelector<HTMLElement>('.review-sec-body[aria-label="Done"]')!;
  expect(columnRows("Needs review").map(columnWords)).toEqual(["wrap", "Breath before the price.", "The corrected image-input take belongs here."]);
  expect(doneToggle().getAttribute("aria-expanded")).toBe("false");
  expect(doneBody().hidden).toBe(true);

  // Go through every waiting row in Needs review: flagged edit, then both pass calls.
  await click(columnRows("Needs review")[0]!);
  await act(async () => {});
  expect(columnOpen()).toBe("wrap");
  await press("k");
  await act(async () => {});
  expect(columnOpen()).toBe("Breath before the price.");
  expect(doneToggle().getAttribute("aria-expanded")).toBe("false");

  await press("k");
  await act(async () => {});
  expect(columnOpen()).toBe("The corrected image-input take belongs here.");
  expect(doneToggle().getAttribute("aria-expanded")).toBe("false");

  await press("k");
  await act(async () => {});
  await act(async () => {});
  expect(editPanel()).toBeNull();
  expect(columnOpen()).toBeUndefined();
  expect(doneToggle().getAttribute("aria-expanded")).toBe("false");
  expect(doneBody().hidden).toBe(true);
});

it("keeps the timeline ruler, clock, and typed times on the working video's clock when an applied cut opens on an earlier version", async () => {
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockImplementation(function (this: HTMLElement) { return this.classList.contains("timeline-slider") ? 800 : 0; });
  idle();
  // 300s recording (5:00). Earlier cuts removed 20.8s ahead of a 14s pause cut at working 1:53 (before 2:13.8..2:27.8).
  // Working duration is 300 - 34.8 = 265.2s (4:25).
  const vid = data.media.find(m => m.kind === "video")!.id;
  const before = { ...data.timeline!, version: "v_before", tracks: [
    { ...makeTrack("video", "Video"), clips: [makeMediaClip(vid, 0, 300, 0, { id: "v_main" })] },
  ] };
  const cuts = [
    { op: "rippleDelete" as const, start: 133.8, end: 147.8 }, // 14.0s -> working 113.0 (1:53)
    { op: "rippleDelete" as const, start: 129.6, end: 130.4 }, // 0.8s  -> working 109.6 (1:49)
    { op: "rippleDelete" as const, start: 126.1, end: 127.6 }, // 1.5s  -> working 107.6 (1:47)
    { op: "rippleDelete" as const, start: 20, end: 38.5 },      // 18.5s -> working 0:20
  ];
  const working = { ...applyOps(before, cuts), version: data.project.head! };
  data = { ...data, timeline: working, changes: data.changes.filter(c => c.id === "chg_approved_2").map(c => ({
    ...c, ops: cuts, fromVersion: before.version, toVersion: working.version, appliedVersion: working.version,
    timelineEdits: undefined, approvedSpots: undefined, appliedReview: undefined, cutReasons: undefined,
  })), tasks: data.tasks.filter(t => t.changeIds.includes("chg_approved_2")), notes: [] };
  useProjectStore.setState({ current: data });
  vi.spyOn(api, "timeline").mockImplementation(async (_, version) => ({ timeline: version === before.version ? before : working }));
  vi.spyOn(api, "threadEdits").mockResolvedValue({ version: working.version, edits: [
    { changeId: "chg_approved_2", spot: 0, label: "Cut 14-second pause", range: { start: 111.5, end: 114.5 }, at: 113.0,
      beforeCut: { version: before.version, removed: { start: 133.8, end: 147.8 } }, previous: [], kind: "cut",
      check: "Check this pause." },
    { changeId: "chg_approved_2", spot: 1, label: "Earlier short cut", range: { start: 106.1, end: 109.1 }, at: 107.6,
      beforeCut: { version: before.version, removed: { start: 126.1, end: 127.6 } }, previous: [], kind: "cut" },
  ] });

  await show();
  await act(async () => {});

  const row = columnRows("Needs review")[0]!;
  expect(rowTime(row)).toBe("1:53");
  await click(row);
  await act(async () => {});

  // The red cut band is visible on the earlier version, and the ruler shows working times (around 1:53, never 2:15/2:20).
  expect(container.querySelector(".simple-timeline-band")?.textContent).toBe("Cut · 14 s");
  const rulerLabels = () => [...container.querySelectorAll(".ruler-major > span")].map(el => el.textContent);
  expect(rulerLabels()).toContain("1:50");
  expect(rulerLabels()).toContain("1:55");
  expect(rulerLabels().some(t => t === "2:10" || t === "2:15" || t === "2:20")).toBe(false);

  // Playhead at view 132.4 (1.4s before the cut) reads working 1:51 / 4:25, not before-timeline 2:12 / 5:00.
  await act(async () => usePlayerStore.setState({ time: 132.4 }));
  expect(container.querySelector(".timeline-clock")?.textContent).toBe("1:51 / 4:25");

  // The transcript labels that same footage in working time, and still seeks in the player's pre-cut clock.
  vi.spyOn(api, "transcript").mockResolvedValue({ ...buildTranscript(), mediaId: vid, segments: [{
    id: "s1", start: 132.4, end: 133, text: "Review.", words: [{ text: "Review.", start: 132.4, end: 133 }],
  }] });
  await openMenu();
  await click(menuItem("Transcript"));
  await act(async () => { await vi.dynamicImportSettled(); });
  await vi.waitFor(() => expect(container.querySelector(".reading-time")).not.toBeNull());
  const transcriptTime = container.querySelector(".reading-time")!;
  expect(transcriptTime.textContent).toBe("1:51");
  expect(transcriptTime.getAttribute("aria-label")).toBe("Seek to 1:51");
  expect(container.querySelector('[data-w="0"]')?.getAttribute("title")).toMatch(/^1:51/);
  const transcriptSeek = vi.spyOn(player, "seek");
  await click(transcriptTime);
  expect(transcriptSeek).toHaveBeenCalledWith(132.4);

  // Inside the 14s cut (view 138.0 = 4.2s into the cut) stays anchored to 1:53 with its +0:04 cut offset.
  await act(async () => usePlayerStore.setState({ time: 138.0 }));
  expect(container.querySelector(".timeline-clock")?.textContent).toBe("1:53 +0:04 / 4:25");

  // Typing "1:50" in the composer marks the timeline at view 130.8 (where 1:50 sits on the ruler), not raw 110.
  await act(async () => useUiStore.getState().setAgentDraft("Look at 1:50"));
  const typedMark = container.querySelector<HTMLElement>(".timeline-message-time");
  expect(Number(typedMark?.dataset.time)).toBeCloseTo(130.8, 1);

  // Clicking the 1:50 chip seeks to view 130.8 (where working 1:50 plays), not raw 110.
  const seek = vi.spyOn(player, "seek");
  await act(async () => composer.props!.chipClock!.seek(110));
  expect(seek).toHaveBeenCalledWith(expect.closeTo(130.8, 1), true);

  // The mark and its request keep Before coordinates, while the draft remembers the working-clock text the ruler wrote.
  await act(async () => useUiStore.getState().setAgentDraft(""));
  await markOnRuler(35, 75);
  const marked = (useUiStore.getState().agentContext as AgentContext)?.markedRange;
  expect(marked?.version).toBe(before.version);
  expect(marked?.display?.words).toBe(useUiStore.getState().agentDraft.trim());
  expect(marked?.display?.words).not.toBe(preciseRange(marked!.start, marked!.end));
});

it("goes to a Working row's time on the video as it runs now when it is pressed while an applied cut is open on an earlier version", async () => {
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockImplementation(function (this: HTMLElement) { return this.classList.contains("timeline-slider") ? 800 : 0; });
  idle();
  const vid = data.media.find(m => m.kind === "video")!.id;
  const before = { ...data.timeline!, version: "v_before", tracks: [
    { ...makeTrack("video", "Video"), clips: [makeMediaClip(vid, 0, 300, 0, { id: "v_main" })] },
  ] };
  const cuts = [
    { op: "rippleDelete" as const, start: 133.8, end: 147.8 }, // 14.0s -> working 1:53
    { op: "rippleDelete" as const, start: 20, end: 38.5 },      // 18.5s ahead of it
  ];
  const working = { ...applyOps(before, cuts), version: data.project.head! };
  data = { ...data, timeline: working, changes: data.changes.filter(c => c.id === "chg_approved_2").map(c => ({
    ...c, ops: cuts, fromVersion: before.version, toVersion: working.version, appliedVersion: working.version,
    timelineEdits: undefined, approvedSpots: undefined, appliedReview: undefined, cutReasons: undefined,
  })), tasks: data.tasks.filter(t => t.changeIds.includes("chg_approved_2")), notes: [] };
  useProjectStore.setState({ current: data });
  vi.spyOn(api, "timeline").mockImplementation(async (_, version) => ({ timeline: version === before.version ? before : working }));
  vi.spyOn(api, "threadEdits").mockResolvedValue({ version: working.version, edits: [
    { changeId: "chg_approved_2", spot: 0, label: "Cut 14-second pause", range: { start: 111.5, end: 114.5 }, at: 113.0,
      beforeCut: { version: before.version, removed: { start: 133.8, end: 147.8 } }, previous: [], kind: "cut",
      check: "Check this pause." },
  ] });

  await show();
  await act(async () => {});
  await click(columnRows("Needs review")[0]!);
  await act(async () => {});
  expect(container.querySelector(".simple-timeline-band")?.textContent).toBe("Cut · 14 s");

  // A request about 3:20 on the video as it runs now is at work, and its row in Working is pressed.
  const spot = Task.parse({ id: "task_spot_320", projectId: PRJ, kind: "edit", agent: "claude", instruction: "Tighten this",
    state: "running", createdBy: { type: "human", name: "Editor" }, changeIds: [],
    context: { branch: "main", time: 200, end: 204, version: working.version },
    createdAt: new Date().toISOString(), startedAt: new Date().toISOString() });
  await act(async () => {
    data = { ...data, tasks: [...data.tasks, spot] };
    useProjectStore.setState({ current: data });
  });
  await showPart("Working");
  const row = columnRows("Working").find(r => r.textContent?.includes("3:20"))!;
  expect(row).toBeTruthy();
  await click(row);
  await act(async () => {});
  await act(async () => {});
  // The cut closed, and the playhead is at 3:20 on the video as it runs now, not back at the cut's join.
  expect(container.querySelector(".simple-timeline-band")?.textContent).not.toBe("Cut · 14 s");
  expect(usePlayerStore.getState().time).toBeCloseTo(200, 3);
});

it("keeps the timeline ruler and clock on the working video's clock when a waiting call opens in callView on an earlier version", async () => {
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockImplementation(function (this: HTMLElement) { return this.classList.contains("timeline-slider") ? 800 : 0; });
  // 20s cut already applied at 20..40 + 1s cut at 129..130 (on ver_base -> working).
  // Waiting call is at working 1:53 (113..120), sitting at 134..141 on ver_base right beside the applied cut at working 1:49 (109).
  const vid = data.media.find(m => m.kind === "video")!.id;
  const base = { ...data.timeline!, version: "ver_base", tracks: [
    { ...makeTrack("video", "Video"), clips: [makeMediaClip(vid, 0, 300, 0, { id: "v_main" })] },
  ] };
  const appliedOps = [
    { op: "rippleDelete" as const, start: 129, end: 130 },
    { op: "rippleDelete" as const, start: 20, end: 40 },
  ];
  const working = { ...applyOps(base, appliedOps), version: data.project.head! }; // 279s (4:39)
  data = { ...data, timeline: working };
  useProjectStore.setState({ current: data });
  runningPass();
  idle();
  const callCut = { start: 113, end: 120 }; // working 1:53..2:00 -> ver_base 134..141
  const proposed = { ...applyOps(working, [{ op: "rippleDelete", ...callCut }]), version: "ver_prop" };
  const ready = data.changes.find(c => c.id === "chg_ready")!;
  const part = { ...ready, id: "chg_part", intent: "requested" as const, state: "approved" as const, cutAssessments: undefined, cutChoices: undefined,
    fromVersion: "ver_base", toVersion: working.version, appliedVersion: working.version, ops: appliedOps,
    cutReasons: [{ start: 129, end: 130, reason: "Earlier pause" }], createdAt: new Date(Date.parse(ready.createdAt!) - 60_000).toISOString() };
  data = {
    ...data,
    changes: data.changes.flatMap(c => c.id === "chg_ready"
      ? [part, { ...c, fromVersion: working.version, toVersion: proposed.version,
        cutReasons: [{ ...callCut, summary: "Cut 7s pause", reason: "Long silence" }],
        cutAssessments: [{ index: 0, ...callCut, verdict: "ask" as const, summary: "Cut 7s pause", reason: "Check pause", askedAt: new Date().toISOString() }] }]
      : [c]),
    tasks: data.tasks.map(t => t.id === "task_done" ? { ...t, changeIds: [part.id, ...t.changeIds] } : t),
  };
  useProjectStore.setState({ current: data });
  vi.spyOn(api, "timeline").mockImplementation(async (_, version) => ({ timeline: version === "ver_base" ? base : version === proposed.version ? proposed : working }));
  vi.spyOn(api, "cutReview").mockResolvedValue({ review: { original: working, proposed, firstCut: false,
    cuts: [{ at: callCut.start, removed: callCut, beforeClip: 0 }] } });
  const passThread = threadWith("chg_ready").id;
  vi.spyOn(api, "threadEdits").mockImplementation(async (_project, threadId) => ({ version: working.version,
    edits: threadId === passThread ? [
      { changeId: "chg_part", spot: 0, label: "Earlier pause", range: { start: 108, end: 110 }, at: 109,
        beforeCut: { version: "ver_base", removed: { start: 129, end: 130 } }, previous: [], kind: "cut" },
    ] : [] }));

  await show();
  await act(async () => {});

  const callRow = columnRows("Needs review").find(r => r.textContent?.includes("Cut 7s pause"))!;
  expect(rowTime(callRow)).toBe("1:53");
  await click(callRow);
  await act(async () => {});

  // callView opened on ver_base (grey gap for the 1:49 cut is drawn), yet ruler and clock stay on working time!
  expect(container.querySelector(".simple-timeline-gap")).not.toBeNull();
  const rulerLabels = () => [...container.querySelectorAll(".ruler-major > span")].map(el => el.textContent);
  expect(rulerLabels()).toContain("1:50");
  expect(rulerLabels().some(t => t === "2:10" || t === "2:15" || t === "2:20")).toBe(false);
  await act(async () => usePlayerStore.setState({ time: 132 })); // 2s before callCut on ver_base = working 1:51
  expect(container.querySelector(".timeline-clock")?.textContent).toBe("1:51 / 4:39");
});

it("retries the same cut decision when Undo loses its connection", async () => {
  const { save } = finishedPass();
  const undo = () => act(async () => {
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "z", metaKey: true, bubbles: true, cancelable: true }));
  });
  await show();
  await reviewCalls();
  await press("k");
  await press("k");
  const steps = useUndoStore.getState().steps;
  expect(steps).toMatchObject([{ index: 0 }, { index: 1 }]);

  save.mockRejectedValueOnce(new TypeError("Failed to fetch"));
  await undo();
  expect(useUndoStore.getState().steps).toEqual(steps);
  expect(useUndoStore.getState().error?.text).toContain("Couldn’t undo");
  await undo();
  // Both attempts leave the first decision in place.
  expect(save.mock.calls.slice(-2).map(([, body]) => body.choices)).toEqual([
    [{ index: 0, choice: "cut" }], [{ index: 0, choice: "cut" }],
  ]);
  expect(useUndoStore.getState().steps).toEqual(steps.slice(0, 1));
  expect(useUndoStore.getState().error).toBeUndefined();
});

it("keeps a delayed saved-note action off a different file", async () => {
  const first = data.media.find(m => m.kind === "video")!;
  const second = { ...first, id: "med_second", name: "Other.mov" };
  useProjectStore.setState({ current: { ...data, media: [first, second] } });
  await show();
  const openFile = async (name: string) => {
    await openMedia();
    await act(async () => { await vi.dynamicImportSettled(); });
    await click(await vi.waitFor(() => {
      const button = container.querySelector<HTMLButtonElement>(`button[aria-label="Take notes on ${name}"]`);
      if (!button) throw new Error("No Take notes button yet");
      return button;
    }));
  };
  await openFile(first.name);
  const saved = composer.props!.notes!.onSaved!;
  await openFile(second.name);
  const note = { ...data.notes[0]!, mediaId: first.id, time: 17, text: "Trim this" };
  await act(async () => saved(note, note.text));
  expect(container.querySelector(".notes-mode-file")?.textContent).toContain(second.name);
  expect(container.querySelector(".note-saved-notice")).toBeNull();
});

it("restores the transcript paused and falls back to the cut if a raw file is gone", async () => {
  idle();
  await show();
  await openTranscript();
  await act(async () => usePlayerStore.setState({ time: 7 }));
  const place = bookmark();
  expect(place).toContain("transcript=1");
  await reopen(place + "&resumeSource=missing&sourceTime=18");
  expect(container.querySelector(".simple-transcript-rail")).not.toBeNull();
  expect(container.querySelector(".notes-mode-back")).toBeNull();
  expect(usePlayerStore.getState()).toMatchObject({ time: 7, playing: false });
  expect(container.querySelector("#address")?.textContent).toBe(`/p/${PRJ}`);
  await press("Escape");
  expect(bookmark()).not.toContain("transcript");
});
