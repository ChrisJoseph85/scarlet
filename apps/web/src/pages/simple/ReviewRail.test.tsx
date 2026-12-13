// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { buildThreads, Task, type ThreadEdit } from "@scarlet/shared";
import { AimHostContext } from "../../components/review/AimRow";
import { QueuedImg, STILL_CONNECTIONS } from "../../components/review/QueuedImg";
import { ProjectDeskContext } from "../../components/shell/ProjectDeskContext";
import { ProjectTabCache } from "../../stores/projectTabCache";
import { buildDb, PRJ } from "../../lib/mock/fixtures";
import { useProjectStore, type ProjectData } from "../../stores/project";
import type { ConversationList } from "./Conversations";
import { RailStore, type RailRow } from "./railStore";
import { ReviewRail } from "./ReviewRail";

const oldProject = useProjectStore.getState();
let root: Root;
let container: HTMLDivElement;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers();
  localStorage.clear();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  const db = buildDb();
  const project = db.projects.find(p => p.id === PRJ)!;
  const current: ProjectData = { id: PRJ, project, timeline: db.timelines[project.head!]!, media: project.media, notes: [], changes: db.changes,
    tasks: [], taskEvents: {}, renders: [], versions: db.versions[PRJ]! };
  useProjectStore.setState({ current });
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  localStorage.clear();
  useProjectStore.setState(oldProject, true);
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function graphic(spot: number, at: number, label: string, over: Partial<RailRow> = {}): RailRow {
  const edit: Omit<ThreadEdit, "at"> = { changeId: "chg", spot, label, range: { start: at, end: at + 3 }, previous: [], kind: "graphic" };
  return {
    key: `chg/${spot}`, threadId: "t1", threadOrder: 0, at, displayAt: at, place: "optional", label, rawLabel: label, editKind: "graphic", stretch: edit.range,
    combinable: true, value: "Graphic", needs: false, asks: false, isAskingCurrent: false, pending: false, busy: false, revised: false, decided: false,
    rejected: false, skipped: false, countsAsNeed: false, hasNeedNest: false, on: false, version: 0, logControl: "open-edit", logLabel: "Edit",
    members: [{ threadId: "t1", edit }], nests: [], open: vi.fn(), ...over,
  };
}
const emptyConversations = (over: Partial<ConversationList> = {}): ConversationList => ({
  rows: [], open: vi.fn(), close: vi.fn(), thumbnail: () => undefined, threadForRow: () => undefined, ...over,
});
const titles = ["Haiku title", "Sonnet title", "Hydrogen title"];
const report = (store: RailStore, open?: number) => store.report("t1", {
  threadOrder: 0, listLoaded: true,
  rows: titles.map((label, i) => graphic(i, 10 + i * 20, label, { on: i === open })),
});
const show = (store: RailStore, open = { working: false, done: false }) =>
  act(async () => root.render(<ReviewRail projectId={PRJ} conversations={emptyConversations()} store={store} open={open} onOpen={() => {}} />));

it("skips the entry fades of a restored tab without stopping live activity or later arrivals", async () => {
  const store = new RailStore();
  report(store);
  const cache = new ProjectTabCache();
  cache.remember(useProjectStore.getState().current!);
  const desk = { cache, reportStatus: vi.fn(), leavingForLibrary: vi.fn() };
  const render = (done: boolean) => act(async () => root.render(
    <ProjectDeskContext.Provider value={desk}>
      <ReviewRail projectId={PRJ} conversations={emptyConversations()} store={store}
        open={{ working: false, done }} onOpen={vi.fn()} />
    </ProjectDeskContext.Provider>,
  ));
  await render(true);
  const animations = ["polish-rise-in", "polish-fade-in", "review-poster-shimmer-cw"]
    .map(animationName => ({ animationName, finish: vi.fn() }));
  const rail = container.querySelector(".review-rail")!;
  const getAnimations = vi.fn(() => animations);
  Object.defineProperty(rail, "getAnimations", { value: getAnimations });
  act(() => { vi.advanceTimersByTime(32); });
  expect(getAnimations).toHaveBeenCalledWith({ subtree: true });
  expect(animations.map(a => a.finish.mock.calls.length)).toEqual([1, 1, 0]);
  await render(false);
  await render(true);
  act(() => { vi.advanceTimersByTime(32); });
  expect(getAnimations).toHaveBeenCalledOnce();
  store.dispose();
});

it("shares one report link below Working until all delayed requests advance", async () => {
  vi.stubGlobal("__TAURI_INTERNALS__", {});
  const tasks = ["one", "two"].map((id): Task => ({ ...buildDb().tasks[0]!, id, state: "running", changeIds: [], instruction: id }));
  const threads = buildThreads({ changes: [], tasks, notes: [] });
  const conversations = emptyConversations({ rows: threads.map(thread => ({ thread, section: "working" })) });
  const store = new RailStore();
  const tick = (ms: number) => act(() => { vi.advanceTimersByTime(ms); });
  const advance = (id: string) => act(() => useProjectStore.setState(s => ({ current: { ...s.current!,
    taskEvents: { ...s.current!.taskEvents, [id]: [{ type: "log", text: "Checking timing." }] },
  } })));
  const links = () => container.querySelectorAll('.review-sec-body[aria-label="Working"] [data-log-control="report-problem"]');
  await act(async () => root.render(<ReviewRail projectId={PRJ} store={store} conversations={conversations}
    open={{ working: true, done: false }} onOpen={vi.fn()} />));
  tick(59_999);
  expect(links()).toHaveLength(0);
  tick(1);
  expect(links()).toHaveLength(1);
  expect(links()[0]!.closest(".conversation-row")).toBeNull();
  advance("one");
  expect(links()).toHaveLength(1);
  advance("two");
  expect(links()).toHaveLength(0);
});

it("lists every safe edit as a row of its own in Done, each at its own time, and the heading counts the rows", async () => {
  const store = new RailStore();
  report(store);
  await show(store, { working: false, done: true });
  const rows = [...container.querySelectorAll<HTMLButtonElement>('.review-sec-body[aria-label="Done"] ol > li > button')];
  expect(rows.map(r => [r.querySelector(".review-poster-meta")?.textContent, r.querySelector(".simple-pass-words")?.firstChild?.textContent]))
    .toEqual([["0:10 · Graphic", "Haiku title"], ["0:30 · Graphic", "Sonnet title"], ["0:50 · Graphic", "Hydrogen title"]]);
  expect(container.querySelector(".review-rail-foot > .review-sec:last-of-type")?.textContent).toBe("Done3");
  expect(container.querySelector(".review-rail-end")?.textContent).toBe("That’s everything for now");
  store.dispose();
});

it("opens an interior cut from the original sample and guides the comparison only there", async () => {
  const store = new RailStore();
  const cuts = [0, 25, 27, 31].map((at, i) => {
    const row = graphic(i, at, `Sample cut ${i}`, { editKind: "cut" });
    row.editRef = { ...row.members[0]!.edit, kind: "cut", beforeCut: { version: "original", removed: { start: at, end: at + 1 } } };
    return row;
  });
  store.report("t1", { threadOrder: 0, listLoaded: true, rows: cuts });
  const onOpen = vi.fn();
  const render = (changeId: string, selected?: string) => act(async () => root.render(
    <ReviewRail projectId={PRJ} store={store} conversations={emptyConversations()} open={{ working: false, done: false }}
      onOpen={onOpen} selected={selected} sample={{ changeId, before: 43.71, after: 31.53 }} />,
  ));
  await render("another");
  expect(container.textContent).not.toContain("See what changed");
  await render("chg");
  expect(container.textContent).toContain("I cut this from 44 to 31 seconds.");
  expect(container.querySelector(".review-rail-end")).toBeNull();
  const button = container.querySelector<HTMLButtonElement>(".review-rail-list button")!;
  expect(button.textContent).toContain("See what changed");
  await act(async () => button.click());
  expect(onOpen).toHaveBeenCalledWith("done", true);
  expect(cuts[0]!.open).not.toHaveBeenCalled();
  expect(cuts[1]!.open).toHaveBeenCalledOnce();
  await render("chg", cuts[1]!.key);
  expect(container.textContent).toContain("Compare Before and After under the video.");
  expect(container.textContent).not.toContain("See what changed");
  store.dispose();
});

it("shows the empty state and Done count but hides Working until something is underway", async () => {
  const store = new RailStore();
  await show(store);
  expect(container.querySelector(".simple-review-empty")?.textContent).toBe("Edits Scarlet makes show up here.");
  const sections = [...container.querySelectorAll<HTMLButtonElement>(".review-rail-foot .review-sec")];
  expect(sections.map(b => b.textContent)).toEqual(["Working0", "Done0"]);
  expect(sections.every(b => b.disabled && b.getAttribute("aria-expanded") === "false" && !!b.querySelector("svg"))).toBe(true);
  expect(sections.filter(b => !b.hidden).map(b => b.textContent)).toEqual(["Done0"]);
  await act(async () => { report(store); });
  await show(store);
  const mixed = [...container.querySelectorAll<HTMLButtonElement>(".review-rail-foot .review-sec")];
  expect(mixed.filter(b => !b.hidden).map(b => [b.textContent, b.disabled, !!b.querySelector("svg")])).toEqual([
    ["Done3", false, true],
  ]);
  expect(container.querySelector("h2.review-sec svg")).toBeNull();
  store.dispose();
});

it("only stops or removes the chosen Working row and keeps timestamps and handed-off model labels", async () => {
  const store = new RailStore();
  const onStopWorking = vi.fn();
  store.report("t1", {
    threadOrder: 0, listLoaded: true,
    rows: [
      graphic(0, 80, "Online payment checkout", {
        place: "working", pending: true, busy: true, word: "Adding…", workingStatus: "Adding…",
        workingTaskIds: ["task_0"], workingRunId: "task_0", isCardAction: true, tipDetail: "Looking through your edits",
      }),
      graphic(1, 343, "A plain message and its scrambled text", {
        place: "working", pending: true, busy: true, word: "Adding…", workingStatus: "Opus 5.5",
        workingTaskIds: ["task_1"], workingRunId: "task_1", isCardAction: true,
      }),
      graphic(2, 661, "Public key exchange diagram", {
        place: "working", pending: true, busy: false, word: "Up next", workingStatus: "Up next",
        workingTaskIds: ["task_2"], workingRunId: "task_2", isCardAction: true,
      }),
    ],
  });
  await act(async () => root.render(<ReviewRail projectId={PRJ} conversations={emptyConversations()} store={store} open={{ working: true, done: false }} onOpen={() => {}} onStopWorking={onStopWorking} />));

  expect(container.textContent).not.toContain("Stop all");
  expect(container.textContent).not.toContain("That’s everything for now");
  const rows = [...container.querySelectorAll<HTMLLIElement>('.review-sec-body[aria-label="Working"] ol > li')];
  expect(rows.map(li => [
    li.dataset.run,
    li.querySelector(".review-poster-time")?.textContent,
    li.querySelector(".simple-pass-words")?.firstChild?.textContent,
    li.querySelector(".review-work-step")?.textContent,
    !!li.querySelector(".review-poster.is-working .review-poster-shimmer"),
    li.querySelector(".simple-stop")?.textContent,
  ])).toEqual([
    ["task_0", "1:20", "Online payment checkout", "Adding…", true, "Stop"],
    ["task_1", "5:43", "A plain message and its scrambled text", "Opus 5.5", true, "Stop"],
    ["task_2", "11:01", "Public key exchange diagram", "Up next", false, "Remove"],
  ]);
  expect(container.querySelector(".review-work-spin")).toBeNull();

  await act(async () => rows[0]!.querySelector<HTMLButtonElement>(".simple-stop")!.click());
  expect(onStopWorking).toHaveBeenLastCalledWith(["task_0"], false);
  await act(async () => rows[2]!.querySelector<HTMLButtonElement>(".simple-stop")!.click());
  expect(onStopWorking).toHaveBeenLastCalledWith(["task_2"], true);
  expect(onStopWorking).toHaveBeenCalledTimes(2);
  store.dispose();
});

it("keeps Working timestamps and status visible and gives Stop and Remove their own space beside Open conversation", async () => {
  const { readFileSync } = await import("node:fs");
  const conversationsCss = readFileSync(`${import.meta.dirname}/conversations.css`, "utf8");
  const simpleCss = readFileSync(`${import.meta.dirname}/../../simple.css`, "utf8");
  const workspaceCss = readFileSync(`${import.meta.dirname}/simpleWorkspace.css`, "utf8");
  const styleEl = document.createElement("style");
  styleEl.textContent = `:root { --color-fg: rgb(241, 241, 241); --color-muted: rgb(178, 178, 178); --color-dim: rgb(146, 146, 146); --color-warn: rgb(237, 194, 133); --color-line: rgb(50, 50, 50); --color-raised: rgb(36, 36, 36); }\n${conversationsCss}\n${simpleCss}\n${workspaceCss}`;
  document.head.appendChild(styleEl);

  const store = new RailStore();
  try {
    store.report("t1", {
      threadOrder: 0, listLoaded: true,
      rows: [
        graphic(0, 80, "Marked where to drop in browser lock icon", {
          place: "working", pending: true, busy: true, word: "Adding…", workingStatus: "Adding…",
          workingTaskIds: ["task_0"], workingRunId: "task_0", isCardAction: true,
        }),
        graphic(1, 661, "Public key exchange diagram with a very long title", {
          place: "working", pending: true, busy: false, word: "Up next", workingStatus: "Up next",
          workingTaskIds: ["task_1"], workingRunId: "task_1", isCardAction: true,
        }),
      ],
    });
    const thread = buildThreads(buildDb())[0]!;
    await act(async () => root.render(
      <div data-workspace="">
        <ReviewRail projectId={PRJ} store={store} open={{ working: true, done: false }} onOpen={vi.fn()} onStopWorking={vi.fn()}
          conversations={emptyConversations({ threadForRow: () => thread })} />
      </div>,
    ));

    const rows = [...container.querySelectorAll<HTMLLIElement>('.review-sec-body[aria-label="Working"] ol > li')];
    expect(rows).toHaveLength(2);

    const busyRow = rows[0]!;
    const busyBtn = busyRow.querySelector<HTMLButtonElement>("button.simple-edit")!;
    const busyTime = busyRow.querySelector<HTMLElement>(".review-poster-time")!;
    const busyStep = busyRow.querySelector<HTMLElement>(".review-work-step")!;
    const busyStop = busyRow.querySelector<HTMLElement>(".simple-row-stop")!;

    expect(busyTime.textContent).toBe("1:20");
    expect(busyStep.textContent).toBe("Adding…");
    expect(busyRow.querySelector(".review-work-line")?.textContent).toBe("1:20·Adding…");
    expect(busyRow.querySelector(".review-poster.is-working .review-poster-shimmer")).not.toBeNull();
    expect(busyRow.querySelector(".review-work-spin")).toBeNull();
    // Guard against `:is(:has(...), [data-working="busy"])` out-ranking `.review-sec-body[aria-label="Working"]` in real browsers.
    expect(workspaceCss).not.toMatch(/>\s*li:is\([^;\n]*\[data-working="busy"\]\)[^;\n]*>\s*button\s*>\s*:is\([^;\n]*\.simple-pass-check/);
    expect(workspaceCss).not.toMatch(/>\s*li:is\([^;\n]*\[data-working="busy"\][^;\n]*\)\s*>\s*button\s+:is\(\.simple-pass-time,\s*\.edit-row-time\)/);

    expect(getComputedStyle(busyBtn).gridRow).toMatch(/^1\b/);
    expect(getComputedStyle(busyStop).position).not.toBe("absolute");
    expect(getComputedStyle(busyStop).gridRow).toMatch(/^1\b/);

    const working = container.querySelectorAll('.review-sec-body[aria-label="Working"] li.has-stop');
    expect(working).toHaveLength(2);
    for (const row of working) {
      expect(getComputedStyle(row.querySelector(".simple-row-stop")!).gridColumn).toBe("-3 / -2");
      expect(getComputedStyle(row.querySelector(".edit-conversation")!).gridColumn).toBe("-2 / -1");
    }
  } finally {
    store.dispose();
    styleEl.remove();
  }
});

it("always renders a thumbnail swirl and shimmer on busy Working rows, respects reduced motion, and stops hidden ::after animations", async () => {
  const { readFileSync } = await import("node:fs");
  const conversationsCss = readFileSync(`${import.meta.dirname}/conversations.css`, "utf8");
  const simpleCss = readFileSync(`${import.meta.dirname}/../../simple.css`, "utf8");
  const workspaceCss = readFileSync(`${import.meta.dirname}/simpleWorkspace.css`, "utf8");
  const styleEl = document.createElement("style");
  styleEl.textContent = `${conversationsCss}\n${simpleCss}\n${workspaceCss}`;
  document.head.appendChild(styleEl);

  const store = new RailStore();
  try {
    store.report("t1", {
      threadOrder: 0, listLoaded: true,
      rows: [
        graphic(0, 80, "Value-only busy row", {
          place: "working", pending: true, busy: true, word: undefined, workingStatus: undefined, value: "Graphic",
          workingTaskIds: ["task_0"], workingRunId: "task_0",
        }),
        graphic(1, 140, "Bare busy row", {
          place: "working", pending: true, busy: true, word: undefined, workingStatus: undefined, value: undefined,
          workingTaskIds: ["task_1"], workingRunId: "task_1",
        }),
        graphic(2, 200, "Revision in progress", {
          place: "working", pending: true, busy: true, word: "Revising…", workingStatus: "Revising…",
          workingTaskIds: ["task_2"], workingRunId: "task_2",
          nests: [{ key: "chg/2" }],
        }),
      ],
    });
    let seed = 0;
    vi.spyOn(Math, "random").mockImplementation(() => (++seed % 10) / 10);
    const render = () => act(async () => root.render(
      <div data-workspace="">
        <ReviewRail projectId={PRJ} conversations={emptyConversations()} store={store} open={{ working: true, done: false }} onOpen={() => {}} onStopWorking={() => {}} />
      </div>,
    ));

    await render();
    const rows = [...container.querySelectorAll<HTMLLIElement>('.review-sec-body[aria-label="Working"] ol > li')];
    expect(rows).toHaveLength(3);
    // Every busy Working row renders the swirl and shimmer overlay on its thumbnail even without a statusWord or value.
    expect(rows.map(li => !!li.querySelector(".review-poster.is-working .review-poster-shimmer"))).toEqual([true, true, true]);
    expect(rows.every(li => li.querySelector(".review-work-spin") === null)).toBe(true);
    expect(rows[0]!.querySelector(".review-work-step")?.textContent).toBe("Working…");
    expect(rows[1]!.querySelector(".review-poster-shimmer .review-poster-shimmer-swirl")).not.toBeNull();
    expect(rows[1]!.querySelector(".review-poster-shimmer .review-poster-shimmer-counter")).not.toBeNull();
    expect(rows[1]!.querySelector(".review-poster-shimmer .review-poster-shimmer-rim")).not.toBeNull();

    // Frames start apart and drift independently, without jumping on a progress update.
    const timings = () => [...container.querySelectorAll<HTMLElement>(".review-poster-shimmer")]
      .map(({ style }) => [style.getPropertyValue("--work-delay"), style.getPropertyValue("--work-duration")]);
    const initial = timings();
    expect(new Set(initial.map(([delay]) => delay)).size).toBe(3);
    expect(new Set(initial.map(([, duration]) => duration)).size).toBe(3);
    await render();
    expect(timings()).toEqual(initial);

    // A revision keeps its own visible status and a single Stop control.
    const revision = rows[2]!;
    expect(revision.dataset.run).toBe("task_2");
    expect(revision.querySelector(".review-work-step")?.textContent).toBe("Revising…");
    expect(revision.querySelectorAll(".simple-row-stop")).toHaveLength(1);

    // Swirl keyframes animate GPU transform, reduced motion keeps a breathing glow with !important while
    // hiding moving layers, and no legacy ::after spinner animation exists on time slots.
    expect(simpleCss).toMatch(/@keyframes req-mark-turn\s*\{\s*from\s*\{\s*transform:\s*rotate\(0deg\);\s*\}\s*to\s*\{\s*transform:\s*rotate\(360deg\);\s*\}\s*\}/);
    expect(conversationsCss).toMatch(/@keyframes review-poster-shimmer-cw\s*\{/);
    expect(conversationsCss).toMatch(/@keyframes review-poster-shimmer-ccw\s*\{/);
    expect(workspaceCss).not.toMatch(/:is\(\.simple-pass-time,\s*\.edit-row-time\)::after/);
    const reducedBlocks = [...conversationsCss.matchAll(/@media \(prefers-reduced-motion: reduce\) \{((?:[^{}]|\{[^{}]*\})*)\}/g)].map(m => m[1]!).join("\n");
    expect(reducedBlocks).toMatch(/\[data-workspace\]\s+\.review-poster-shimmer\s*\{[^}]*animation:\s*media-link-breathe 2\.4s ease-in-out infinite !important;\s*\}/);
    expect(reducedBlocks).toMatch(/\.review-poster-shimmer-rim\)\s*\{\s*display:\s*none;\s*\}/);
  } finally {
    store.dispose();
    styleEl.remove();
  }
});

it("spotlights only the selected reply’s rows", async () => {
  const { readFileSync } = await import("node:fs");
  const workspaceCss = readFileSync(`${import.meta.dirname}/simpleWorkspace.css`, "utf8");
  const store = new RailStore();
  try {
    store.report("t1", {
      threadOrder: 0, listLoaded: true,
      rows: [
        graphic(0, 12, "Move segue", { threadId: "t1", threadOrder: 0 }),
        graphic(1, 48, "Trim intro", { threadId: "t1", threadOrder: 0 }),
      ],
    });
    store.report("t2", {
      threadOrder: 1, listLoaded: true,
      rows: [
        graphic(2, 24, "Swap B-roll", { threadId: "t2", threadOrder: 1 }),
      ],
    });
    await act(async () => root.render(
      <div data-workspace="">
        <ReviewRail projectId={PRJ} conversations={emptyConversations()} store={store} open={{ working: false, done: true }} onOpen={() => {}} spotlightRows={new Set([store.view().findForEdit("t1", { changeId: "chg", spot: 1 })!.key])} />
      </div>,
    ));

    const items = [...container.querySelectorAll<HTMLLIElement>('.review-sec-body[aria-label="Done"] ol > li')];
    expect(items.map(li => [li.querySelector(".simple-pass-words")?.firstChild?.textContent, li.dataset.spotlight])).toEqual([
      ["Move segue", "dim"],
      ["Swap B-roll", "dim"],
      ["Trim intro", "match"],
    ]);

    // Clearing spotlight removes data-spotlight attributes from every row.
    await act(async () => root.render(
      <div data-workspace="">
        <ReviewRail projectId={PRJ} conversations={emptyConversations()} store={store} open={{ working: false, done: true }} onOpen={() => {}} />
      </div>,
    ));
    expect([...container.querySelectorAll<HTMLLIElement>("li[data-spotlight]")]).toHaveLength(0);

    expect(workspaceCss).toMatch(/li\[data-spotlight="dim"\]\s*\{\s*opacity:/);
  } finally {
    store.dispose();
  }
});

it("shows the edit kind with any review decision in chronological order in Done", async () => {
  const store = new RailStore();
  const onOpen = vi.fn(), first = vi.fn(), last = vi.fn();
  try {
    store.report("t1", { threadOrder: 0, listLoaded: true, rows: [
      graphic(0, 10, "Opening", { open: first }),
      graphic(1, 20, "Close-up", { place: "done", decided: true }),
    ] });
    store.report("t2", { threadOrder: 1, listLoaded: true, rows: [
      graphic(2, 30, "Credits", { threadId: "t2", threadOrder: 1, open: last }),
    ] });
    const render = (done: boolean) => act(async () => root.render(
      <ReviewRail projectId={PRJ} store={store} open={{ working: false, done }} onOpen={onOpen}
        conversations={{ rows: [], open: vi.fn(), close: vi.fn(), thumbnail: t => `/frame/${t}`, threadForRow: () => undefined }} />,
    ));
    await render(false);
    const heading = container.querySelector<HTMLButtonElement>(".review-rail-foot > .review-sec:last-of-type")!;
    expect(heading.textContent).toBe("Done3");
    expect(container.querySelector(".review-rail-foot img")).toBeNull();
    await act(async () => heading.click());
    expect(onOpen).toHaveBeenCalledWith("done", true);
    await render(true);
    expect(first).not.toHaveBeenCalled();
    const done = container.querySelector<HTMLElement>('.review-sec-body[aria-label="Done"]')!;
    expect(done.hidden).toBe(false);
    expect(done.querySelectorAll("ol")).toHaveLength(1);
    expect(container.querySelector(".review-low-body, .review-head-keep, .review-sort-seg, .review-request-sep")).toBeNull();
    expect(container.textContent).not.toMatch(/safe edits/i);
    const rows = [...done.querySelectorAll<HTMLButtonElement>("button.simple-edit")];
    expect(rows.map(r => r.querySelector(".review-poster-meta")?.textContent))
      .toEqual(["0:10 · Graphic", "0:20 · Graphic · Kept", "0:30 · Graphic"]);
    const frame = rows[0]!.querySelector<HTMLImageElement>(".review-poster img")!;
    expect(frame.getAttribute("src")).toBe("/frame/10");
    expect(frame.hasAttribute("data-loaded")).toBe(false);
    await act(async () => { frame.dispatchEvent(new Event("load")); });
    expect(frame.hasAttribute("data-loaded")).toBe(true);
    await act(async () => rows[2]!.click());
    expect(last).toHaveBeenCalledOnce();
    expect(first).not.toHaveBeenCalled();
    expect(onOpen).toHaveBeenCalledTimes(1);
  } finally {
    store.dispose();
  }
});

it("shows the kind of a previously kept safe edit and no Unkeep on any Done row", async () => {
  const store = new RailStore();
  try {
    const safeEdit: Omit<ThreadEdit, "at"> = { changeId: "chg", spot: 0, label: "Sync count", range: { start: 0, end: 44 }, previous: [], kind: "cut" };
    const flaggedEdit: Omit<ThreadEdit, "at"> = { changeId: "chg", spot: 1, label: "Tighten pause", range: { start: 10, end: 12 }, previous: [], kind: "cut", check: "Check the join." };
    store.report("t1", {
      threadOrder: 0, listLoaded: true,
      rows: [
        graphic(0, 0, "Sync count", {
          place: "done", decided: true, decision: "Kept", safeEdit: true, editKind: "cut", value: "Cut",
          tipMeta: "Cut 0:00 – 0:44 · 44 s · Kept",
          members: [{ threadId: "t1", edit: safeEdit }],
        }),
        graphic(1, 10, "Tighten pause", {
          place: "done", decided: true, decision: "Kept", safeEdit: false, editKind: "cut", value: "Cut",
          tipMeta: "Cut 0:10 – 0:12 · 2 s · Kept",
          members: [{ threadId: "t1", edit: flaggedEdit }],
        }),
      ],
    });
    await act(async () => root.render(
      <ReviewRail projectId={PRJ} store={store} open={{ working: false, done: true }} onOpen={() => {}}
        conversations={{ rows: [], open: vi.fn(), close: vi.fn(), thumbnail: () => undefined, threadForRow: () => undefined }} />,
    ));
    const items = [...container.querySelectorAll<HTMLLIElement>('.review-sec-body[aria-label="Done"] ol > li')];
    expect(items).toHaveLength(2);
    expect(items.map(li => li.querySelector(".review-poster-meta")?.textContent)).toEqual(["0:00 · Cut", "0:10 · Cut · Kept"]);
    expect(items.every(li => li.querySelector("button.simple-edit")?.getAttribute("data-row-meta") === null)).toBe(true);
    expect(container.querySelector(".simple-unkeep")).toBeNull();
    expect(items[0]!.querySelector("button.simple-edit")?.getAttribute("aria-label")).toBe("0:00: Sync count, Cut");
  } finally {
    store.dispose();
  }
});

it("confirms Keep over the picture only while leaving, then restores the thumbnail in Done", async () => {
  const { readFileSync } = await import("node:fs");
  const conversationsCss = readFileSync(`${import.meta.dirname}/conversations.css`, "utf8");
  expect(conversationsCss).toMatch(/\.review-poster-kept\s+svg\s*\{[^}]*--color-ok/);
  expect(conversationsCss).toMatch(/\.review-poster-rejected\s+path\s*\{[^}]*stroke-dasharray:\s*30/);

  const store = new RailStore();
  const update = (kept: boolean) => store.report("t1", {
    threadOrder: 0, listLoaded: true,
    rows: [graphic(0, 10, "Opening", { place: kept ? "done" : "you", needs: !kept, countsAsNeed: !kept, decided: kept })],
  });
  try {
    update(false);
    await act(async () => root.render(<ReviewRail projectId={PRJ} store={store} open={{ working: false, done: true }} onOpen={() => {}}
      conversations={{ rows: [], open: vi.fn(), close: vi.fn(), thumbnail: () => "/frame", threadForRow: () => undefined }} />));
    expect(container.textContent).not.toContain("That’s everything for now");
    await act(async () => update(true));
    const row = container.querySelector('.review-rail-list li[data-lingering="done"]')!;
    expect(row.querySelector(".review-poster .review-poster-kept")).toBeTruthy();
    expect(row.querySelector(".review-poster .review-poster-rejected")).toBeNull();
    expect(container.textContent).not.toContain("That’s everything for now");
    expect(row.querySelector(".simple-pass-tick")).toBeNull();
    expect(row.querySelector(".review-poster-time")?.textContent).toBe("0:10");
    await act(async () => { vi.advanceTimersByTime(4000); });
    expect(container.querySelector(".review-poster-kept")).toBeNull();
    expect(container.querySelector(".review-rail-list")?.textContent).toBe("That’s everything for now");
    expect(container.querySelector(".review-rail-foot .review-poster img")).toBeTruthy();
    expect(container.querySelector(".review-rail-foot .review-poster-meta")?.textContent).toBe("0:10 · Graphic · Kept");
  } finally {
    store.dispose();
  }
});

it("confirms Reject over the picture with an X while leaving for both rejected edits and skipped calls, then restores the thumbnail in Done", async () => {
  const store = new RailStore();
  const report = (phase: "waiting" | "decided") => store.report("t1", {
    threadOrder: 0, listLoaded: true,
    rows: [
      phase === "waiting"
        ? graphic(0, 10, "Cut pause", { place: "you", needs: true, countsAsNeed: true, decided: false })
        : graphic(0, 10, "Cut pause", {
          key: "chg_rej/0", was: ["chg/0"], place: "done", needs: false, countsAsNeed: false,
          decided: false, rejected: true, decision: "Rejected", editKind: "cut", value: "Cut",
        }),
      phase === "waiting"
        ? graphic(1, 20, "Cut filler", { key: "call/0", isCall: true, callIndex: 0, place: "you", needs: true, countsAsNeed: true, decided: false })
        : graphic(1, 20, "Cut filler", {
          key: "call/0", isCall: true, callIndex: 0, place: "done", needs: false, countsAsNeed: false,
          decided: true, skipped: true, decision: "Rejected", value: "Rejected",
        }),
    ],
  });
  try {
    report("waiting");
    await act(async () => root.render(<ReviewRail projectId={PRJ} store={store} open={{ working: false, done: true }} onOpen={() => {}}
      conversations={{ rows: [], open: vi.fn(), close: vi.fn(), thumbnail: () => "/frame", threadForRow: () => undefined }} />));
    await act(async () => report("decided"));
    const rows = [...container.querySelectorAll('.review-rail-list li[data-lingering="done"]')];
    expect(rows).toHaveLength(2);
    for (const row of rows) {
      expect(row.querySelector(".review-poster .review-poster-rejected svg path")?.getAttribute("d")).toBe("M3 3l10 10M13 3L3 13");
      expect(row.querySelector(".review-poster .review-poster-kept")).toBeNull();
      expect(row.querySelector("button.simple-edit")?.classList.contains("is-rejected")).toBe(true);
      expect(row.querySelector("button.simple-edit")?.classList.contains("is-decided")).toBe(false);
    }
    expect(rows[0]!.querySelector("button.simple-edit")?.getAttribute("aria-label")).toBe("0:10 Cut pause, rejected");
    expect(rows[1]!.querySelector("button.simple-edit")?.getAttribute("aria-label")).toBe("0:20 Cut filler, skipped");
    await act(async () => { vi.advanceTimersByTime(4000); });
    expect(container.querySelector(".review-poster-rejected")).toBeNull();
    expect(container.querySelector(".review-rail-list")?.textContent).toBe("That’s everything for now");
    expect(container.querySelectorAll(".review-rail-foot .review-poster img")).toHaveLength(2);
    expect([...container.querySelectorAll(".review-rail-foot .review-poster-meta")].map(m => m.textContent))
      .toEqual(["0:10 · Cut · Rejected", "0:20 · Skipped"]);
  } finally {
    store.dispose();
  }
});

it("keeps a Done row in place and the total stable through Keep and undo", async () => {
  const store = new RailStore();
  const update = (kept: boolean) => store.report("t1", {
    threadOrder: 0, listLoaded: true,
    rows: [graphic(0, 10, "Opening", kept ? { place: "done", decided: true } : {}),
      graphic(1, 20, "Outro", { place: "done", decided: true })],
  });
  try {
    update(false);
    await act(async () => root.render(<ReviewRail projectId={PRJ} store={store}
      open={{ working: false, done: true }} onOpen={() => {}}
      conversations={{ rows: [], open: vi.fn(), close: vi.fn(), thumbnail: () => "/frame", threadForRow: () => undefined }} />));
    const first = () => container.querySelector('[aria-label="Done"] button.simple-edit');
    const opening = first();
    for (const kept of [true, false]) {
      await act(async () => update(kept));
      expect(first()).toBe(opening);
      expect(first()?.querySelector(".review-poster-meta")?.textContent).toBe(kept ? "0:10 · Graphic · Kept" : "0:10 · Graphic");
      expect(container.querySelector(".review-rail-foot > .review-sec:last-of-type")?.textContent).toBe("Done2");
      expect(container.querySelectorAll('[aria-label="Done"] button.simple-edit')).toHaveLength(2);
      expect(container.querySelector("li.is-leaving")).toBeNull();
    }
  } finally {
    store.dispose();
  }
});

it("shares the filmstrip’s two image slots across 70 review items and cancels obsolete frames", async () => {
  const store = new RailStore();
  const requests: { url: string; signal: AbortSignal }[] = [];
  const visible = new Map<Element, (near: boolean) => void>();
  vi.stubGlobal("IntersectionObserver", class {
    constructor(private callback: IntersectionObserverCallback) {}
    observe(element: Element) {
      visible.set(element, near => this.callback([{ isIntersecting: near } as IntersectionObserverEntry], this as never));
    }
    disconnect() {}
  });
  vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
    requests.push({ url: String(input), signal: init!.signal! });
    return new Promise(() => {});
  });
  try {
    const rows = Array.from({ length: 70 }, (_, i) => graphic(i, i, "Edit " + i, {
      place: "you", needs: true, countsAsNeed: true,
    }));
    store.report("t1", { threadOrder: 0, listLoaded: true, rows });
    const frame = (version: string, time: number) => `/projects/p/versions/${version}/frame?frame=${time * 30}`;
    const show = (version: string) => act(async () => root.render(<>
      <QueuedImg src={frame("strip", 0)} alt="" />
      <ReviewRail projectId={PRJ} store={store} open={{ working: false, done: false }} onOpen={vi.fn()}
        conversations={emptyConversations({ thumbnail: time => frame(version, time) })} />
    </>));
    const active = () => requests.filter(r => !r.signal.aborted).map(r => r.url);
    await show("v1");
    expect(container.querySelectorAll(".review-rail-list .review-poster img")).toHaveLength(rows.length);
    // Versioned frames must go through cancellable reads. A direct image URL bypasses both limits.
    expect(container.querySelectorAll('img[src*="/versions/"]')).toHaveLength(0);
    expect(active()).toEqual([frame("strip", 0), frame("v1", 0)]);
    await show("v2");
    expect(active()).toHaveLength(STILL_CONNECTIONS);
    expect(active()).toEqual([frame("strip", 0), frame("v2", 0)]);
    // A scroll to the last row should skip every waiting picture above it.
    const last = container.querySelector(".review-rail-list li:last-child .review-poster img");
    await act(async () => { visible.forEach((report, img) => report(img === last)); });
    expect(active()).toEqual([frame("strip", 0), frame("v2", 69)]);
    await act(async () => root.render(null));
    expect(active()).toEqual([]);
  } finally {
    store.dispose();
  }
});

it("keeps both still slots free when Working returns to a loaded picture before its replacement starts", async () => {
  const store = new RailStore();
  try {
    store.report("t1", {
      threadOrder: 0, listLoaded: true,
      rows: [graphic(0, 0, "Check footage", { place: "working", placeLabel: "All", busy: true })],
    });
    const show = (src: string, strip: boolean) => act(async () => root.render(<>
      <ReviewRail projectId={PRJ} store={store} open={{ working: true, done: false }} onOpen={vi.fn()}
        conversations={emptyConversations({ workingThumbnail: () => src })} />
      {strip && Array.from({ length: STILL_CONNECTIONS }, (_, i) => <QueuedImg key={i} src={"/strip/" + i} alt="" />)}
    </>));
    const loading = () => container.querySelectorAll('img[src^="/strip/"]').length;
    await show("/media/a", false);
    const poster = container.querySelector<HTMLImageElement>(".review-poster img")!;
    await act(async () => { poster.dispatchEvent(new Event("load")); });
    await show("/media/a", true);
    expect(loading()).toBe(STILL_CONNECTIONS);
    await show("/media/b", true);
    expect(poster.getAttribute("src")).toBe("/media/a");
    await show("/media/a", true);
    // The same image remains on screen, so no second load event will arrive.
    await show("/media/a", false);
    await show("/media/a", true);
    expect(loading()).toBe(STILL_CONNECTIONS);
  } finally {
    store.dispose();
  }
});

it("retries failed review thumbnails on reconnect while keeping loaded pictures in place", async () => {
  const store = new RailStore();
  try {
    const rows = Array.from({ length: 23 }, (_, i) => graphic(i, i, "Edit " + i, {
      place: "you", needs: true, countsAsNeed: true,
    }));
    store.report("t1", { threadOrder: 0, listLoaded: true, rows });
    const request = vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response("picture"));
    const thumbnail = (t: number) => `/projects/p/versions/v1/frame?frame=${t * 30}`;
    const conversations = emptyConversations({ thumbnail });
    const pictures = () => [...container.querySelectorAll<HTMLImageElement>(".review-rail-list .review-poster img")];
    const reconnect = () => act(async () => { window.dispatchEvent(new Event("scarlet:reconnected")); });
    await act(async () => root.render(<ReviewRail projectId={PRJ} store={store} conversations={conversations}
      open={{ working: false, done: false }} onOpen={vi.fn()} />));
    const before = pictures();
    expect(before).toHaveLength(rows.length);
    const loaded = before[0]!;
    const settle = (img: HTMLImageElement, event: "load" | "error") => act(async () => {
      expect(img.src).toMatch(/^blob:/);
      img.dispatchEvent(new Event(event));
    });
    await settle(loaded, "load");
    for (const img of before.slice(1)) await settle(img, "error");
    expect(pictures()).toEqual([loaded]);
    request.mockClear();
    await reconnect();
    const retried = pictures();
    expect(retried[0]).toBe(loaded);
    expect(loaded.hasAttribute("data-loaded")).toBe(true);
    expect(request).toHaveBeenCalledTimes(STILL_CONNECTIONS);

    // If the host drops out again, wait for the next connection without looping.
    await settle(retried[1]!, "error");
    for (const img of retried.slice(2)) await settle(img, "load");
    expect(request.mock.calls.map(([url]) => url)).toEqual(rows.slice(1).map(row => thumbnail(row.displayAt)));
    await act(async () => { vi.advanceTimersByTime(30_000); });
    expect(pictures()).toHaveLength(rows.length - 1);
    await reconnect();
    expect(pictures()).toHaveLength(rows.length);
    expect(pictures()[1]).not.toBe(retried[1]);
    expect(request.mock.calls.at(-1)?.[0]).toBe(thumbnail(1));
  } finally {
    store.dispose();
  }
});

it("keeps a loaded poster mounted across version updates and recovers after a failed frame", async () => {
  const store = new RailStore();
  try {
    store.report("t1", {
      threadOrder: 0, listLoaded: true,
      rows: [graphic(0, 10, "NSA advisory")],
    });
    const render = (url: string) => act(async () => root.render(
      <ReviewRail projectId={PRJ} store={store} open={{ working: false, done: true }} onOpen={() => {}}
        conversations={{ rows: [], open: vi.fn(), close: vi.fn(), thumbnail: () => url, threadForRow: () => undefined }} />,
    ));
    const request = vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response("picture"));
    await render("/projects/p/versions/v1/frame?frame=300");
    const firstImg = container.querySelector<HTMLImageElement>(".review-poster img")!;
    await act(async () => { firstImg.dispatchEvent(new Event("load")); });
    expect(firstImg.hasAttribute("data-loaded")).toBe(true);
    const firstFrame = firstImg.src;
    let replace!: (response: Response) => void;
    request.mockReturnValueOnce(new Promise(resolve => { replace = resolve; }));
    // Version bump updates src on the same <img> so the thumbnail doesn't flash blank.
    await render("/projects/p/versions/v2/frame?frame=300");
    const updatedImg = container.querySelector<HTMLImageElement>(".review-poster img")!;
    expect(updatedImg).toBe(firstImg);
    expect(request.mock.calls.at(-1)?.[0]).toBe("/projects/p/versions/v2/frame?frame=300");
    expect(updatedImg.src).toBe(firstFrame);
    expect(updatedImg.hasAttribute("data-loaded")).toBe(true);
    await act(async () => replace(new Response("updated picture")));
    expect(updatedImg.src).not.toBe(firstFrame);
    // A failed frame hides cleanly and recovers once a later version succeeds.
    await act(async () => { updatedImg.dispatchEvent(new Event("error")); });
    expect(container.querySelector(".review-poster img")).toBeNull();
    await render("/projects/p/versions/v3/frame?frame=300");
    expect(request.mock.calls.at(-1)?.[0]).toBe("/projects/p/versions/v3/frame?frame=300");
    expect(container.querySelector<HTMLImageElement>(".review-poster img")?.src).toMatch(/^blob:/);
  } finally {
    store.dispose();
  }
});

it("starts a conversation timer on the first claim and never counts time in the queue", async () => {
  const store = new RailStore();
  const queued = Task.parse({
    id: "waiting", projectId: PRJ, kind: "edit", agent: "claude", instruction: "Check the outro",
    createdBy: { type: "human", name: "Editor" }, state: "queued", createdAt: new Date(Date.now() - 30_000).toISOString(),
  });
  const display = async (task: Task) => {
    const thread = buildThreads({ changes: [], tasks: [task], notes: [] })[0]!;
    const conversations = emptyConversations({ rows: [{ thread, section: "working" }] });
    await act(async () => root.render(<ReviewRail projectId={PRJ} store={store} conversations={conversations}
      open={{ working: true, done: false }} onOpen={vi.fn()} />));
  };
  const tick = (ms: number) => act(() => { vi.advanceTimersByTime(ms); });
  const elapsed = () => container.querySelector(".conversation-row .review-work-elapsed-time")?.textContent;
  try {
    await display(queued);
    tick(8000);
    expect(container.querySelector(".conversation-row .review-work-step")?.textContent).toBe("Queued");
    expect(container.querySelector(".conversation-row .review-work-elapsed")).toBeNull();
    await display({ ...queued, state: "claimed" });
    expect(elapsed()).toBeUndefined();
    const startedAt = new Date().toISOString();
    await display({ ...queued, state: "claimed", startedAt, workedMs: 0 });
    expect(elapsed()).toBe("0s");
    await display({ ...queued, state: "running", startedAt, workedMs: 0 });
    tick(3000);
    expect(elapsed()).toBe("3s");
    await display({ ...queued, startedAt, workedMs: 3000 });
    tick(6000);
    expect(elapsed()).toBe("3s");
    await display({ ...queued, state: "running", startedAt: new Date().toISOString(), workedMs: 3000 });
    tick(2000);
    expect(elapsed()).toBe("5s");
  } finally {
    store.dispose();
  }
});

it("shows only elapsed work on edits, sums resumed attempts and freezes when paused", async () => {
  const { readFileSync } = await import("node:fs");
  const conversationsCss = readFileSync(`${import.meta.dirname}/conversations.css`, "utf8");
  const simpleCss = readFileSync(`${import.meta.dirname}/../../simple.css`, "utf8");
  const workspaceCss = readFileSync(`${import.meta.dirname}/simpleWorkspace.css`, "utf8");
  const styleEl = document.createElement("style");
  styleEl.textContent = `:root { --color-fg: rgb(241, 241, 241); --color-muted: rgb(178, 178, 178); --color-dim: rgb(146, 146, 146); --color-warn: rgb(237, 194, 133); --color-line: rgb(50, 50, 50); --color-raised: rgb(36, 36, 36); }\n${conversationsCss}\n${simpleCss}\n${workspaceCss}`;
  document.head.appendChild(styleEl);

  const now = Date.parse("2026-12-05T15:20:00.000Z");
  vi.setSystemTime(now);
  const makeTask = (id: string, over: Partial<Task> = {}) => Task.parse({
    id, projectId: PRJ, kind: "edit", agent: "claude", instruction: "Polish edit",
    createdBy: { type: "human", name: "Editor" }, state: "running", changeIds: [],
    createdAt: new Date(now - 60_000).toISOString(), ...over,
  });
  // Run 1: resumed attempt (worked 9s earlier + 3s running now = 12s) + unrelated finished run in same thread (must not be summed).
  const unrelated = makeTask("task_old", { state: "done", workedMs: 120_000, startedAt: new Date(now - 180_000).toISOString(), finishedAt: new Date(now - 60_000).toISOString() });
  const prevAttempt = makeTask("task_run1_a", { state: "cancelled", workedMs: 9000, startedAt: new Date(now - 30_000).toISOString(), finishedAt: new Date(now - 21_000).toISOString(), retryTaskId: "task_run1_b" });
  const activeAttempt = makeTask("task_run1_b", { state: "running", resumeRootId: "task_run1_a", workedMs: 0, startedAt: new Date(now - 3000).toISOString() });
  // Run 2: paused/re-queued after working 45s -> shows frozen 45s, does not tick.
  const pausedTask = makeTask("task_paused", { state: "queued", workedMs: 45_000, startedAt: new Date(now - 50_000).toISOString() });
  // Run 3: freshly queued, waiting since 10s ago -> no timer until work begins.
  const queuedTask = makeTask("task_queued", { state: "queued", createdAt: new Date(now - 10_000).toISOString() });
  // Run 4: working conversation without an edit row (ConversationButton) with an active task.
  const convTask = makeTask("task_conv", { instruction: "Trim the outro", state: "running", workedMs: 0, startedAt: new Date(now - 75_000).toISOString() });
  const current = useProjectStore.getState().current!;
  // Run 5: working conversation with a proposed/rendering change and no active task (e.g. demo proposed change).
  const proposedChange = {
    ...current.changes[0]!,
    id: "chg_working_only",
    taskId: undefined,
    description: "Alternate: open on the hook",
    state: "proposed" as const,
    createdAt: new Date(now - 110 * 60_000).toISOString(),
    updatedAt: new Date(now - 110 * 60_000).toISOString(),
  };
  // Run 6: working change rendering after its agent task finished (30s task work + 4s rendering = 34s).
  const finishedTask = makeTask("task_render_src", { instruction: "Render lower-third", state: "done", workedMs: 30_000, startedAt: new Date(now - 34_000).toISOString(), finishedAt: new Date(now - 4000).toISOString() });
  const renderingChange = {
    ...current.changes[0]!,
    id: "chg_rendering_after",
    taskId: finishedTask.id,
    description: "Render lower-third",
    state: "rendering" as const,
    createdAt: new Date(now - 5000).toISOString(),
    updatedAt: new Date(now - 4000).toISOString(),
  };

  useProjectStore.setState({
    current: { ...current, tasks: [unrelated, prevAttempt, activeAttempt, pausedTask, queuedTask, convTask, finishedTask], taskEvents: {} },
  });
  const thread = { ...buildThreads({ changes: [], tasks: [unrelated, prevAttempt, activeAttempt], notes: [] })[0]!, id: "t_run1" };
  const convThread = { ...buildThreads({ changes: [], tasks: [convTask], notes: [] })[0]!, id: "t_conv", active: convTask, status: "working" as const };
  const proposedThread = { ...buildThreads({ changes: [proposedChange], tasks: [], notes: [] })[0]!, id: "t_proposed", status: "working" as const };
  const renderingThread = { ...buildThreads({ changes: [renderingChange], tasks: [finishedTask], notes: [] })[0]!, id: "t_rendering", status: "working" as const };

  const store = new RailStore();
  try {
    store.report("t1", {
      threadOrder: 0, listLoaded: true,
      rows: [
        graphic(0, 10, "/matt-talking-head", {
          place: "working", pending: true, busy: true, word: "Working…", workingStatus: "Working…",
          workingTaskIds: [activeAttempt.id], workingRunId: prevAttempt.id, open: undefined, tipMeta: "Whole video",
        }),
        graphic(1, 25, "Paused zoom", {
          place: "working", pending: true, busy: false, word: "Paused", workingStatus: "Paused",
          workingTaskIds: [pausedTask.id], workingRunId: pausedTask.id,
        }),
        graphic(2, 40, "Queued caption", {
          place: "working", pending: true, busy: false, word: "Up next", workingStatus: "Up next",
          workingTaskIds: [queuedTask.id], workingRunId: queuedTask.id,
        }),
      ],
    });

    const conversations = {
      rows: [
        { thread: convThread, section: "working" as const },
        { thread: proposedThread, section: "working" as const },
        { thread: renderingThread, section: "working" as const },
      ],
      open: vi.fn(), close: vi.fn(), thumbnail: () => undefined,
      threadForRow: (row: { workingRunId?: string }) => row.workingRunId === prevAttempt.id ? thread : undefined,
    };

    // Collapsed Working section does not tick until opened.
    await act(async () => root.render(
      <div data-workspace="">
        <ReviewRail projectId={PRJ} store={store} open={{ working: false, done: false }} onOpen={vi.fn()} onStopWorking={vi.fn()} conversations={conversations} />
      </div>,
    ));
    const elapsedText = (selector: string) => container.querySelector(`${selector} .review-work-elapsed-time`)?.textContent ?? null;
    const convElapsed = (title: string) => [...container.querySelectorAll<HTMLButtonElement>(".conversation-row")]
      .find(b => b.querySelector(".conversation-label > span")?.textContent === title)?.querySelector(".review-work-elapsed-time")?.textContent ?? null;
    expect(elapsedText(`li[data-run="${prevAttempt.id}"]`)).toBe("12s");
    await act(async () => { vi.advanceTimersByTime(5000); });
    expect(elapsedText(`li[data-run="${prevAttempt.id}"]`)).toBe("12s");

    // Expanding Working syncs immediately and ticks live every second across every Working row type.
    await act(async () => root.render(
      <div data-workspace="">
        <ReviewRail projectId={PRJ} store={store} open={{ working: true, done: false }} onOpen={vi.fn()} onStopWorking={vi.fn()} conversations={conversations} />
      </div>,
    ));
    expect(elapsedText(`li[data-run="${prevAttempt.id}"]`)).toBe("17s");
    expect(elapsedText(`li[data-run="${pausedTask.id}"]`)).toBe("45s");
    expect(elapsedText(`li[data-run="${queuedTask.id}"]`)).toBeNull();
    expect(convElapsed("Trim the outro")).toBe("1m 20s");
    expect(convElapsed("Alternate: open on the hook")).toBe("1h 50m");
    expect(convElapsed("Render lower-third")).toBe("39s");

    // Elapsed time sits in the status line directly before the live step (active steps shimmer beside the poster),
    // leaving Stop in its own column; timed rows separate timestamp, elapsed, and step with middle dots.
    const activeLi = container.querySelector<HTMLLIElement>(`li[data-run="${prevAttempt.id}"]`)!;
    const workLineChildren = [...activeLi.querySelector(".review-work-line")!.children].map(el => el.className);
    expect(workLineChildren).toEqual(["review-work-elapsed", "review-work-step working-text"]);
    expect(activeLi.querySelector(".review-poster.is-working .review-poster-shimmer")).not.toBeNull();
    expect(container.querySelector(`li[data-run="${pausedTask.id}"] .review-poster-shimmer`)).toBeNull();
    expect(container.querySelector(`li[data-run="${queuedTask.id}"] .review-poster-shimmer`)).toBeNull();
    expect(container.querySelector(`li[data-run="${pausedTask.id}"] .review-work-step.working-text`)).toBeNull();
    expect([...container.querySelectorAll(`li[data-run="${queuedTask.id}"] .review-work-line > *`)].map(el => el.className))
      .toEqual(["review-poster-time", "review-work-dot", "review-work-step"]);
    const convRow = [...container.querySelectorAll<HTMLButtonElement>(".conversation-row")]
      .find(b => b.querySelector(".conversation-label > span")?.textContent === "Trim the outro")!;
    expect(convRow.querySelector(".review-poster.is-working .review-poster-shimmer")).not.toBeNull();
    expect(convRow.querySelector(".review-work-step.working-text")).not.toBeNull();
    expect(getComputedStyle(activeLi.querySelector(".simple-row-stop")!).gridColumn).toBe("-3 / -2");

    // Cards in the combined Edits and conversations layout show no hover tooltip; inner controls (Stop) keep theirs.
    const activeBtn = activeLi.querySelector<HTMLButtonElement>("button.simple-edit")!;
    await act(async () => {
      activeBtn.dispatchEvent(new PointerEvent("pointerover", { bubbles: true, pointerType: "mouse" }));
      vi.advanceTimersByTime(220);
    });
    expect(container.querySelector(".review-rail-tip")).toBeNull();
    expect(activeBtn.getAttribute("aria-describedby")).toBeNull();
    expect(activeBtn.getAttribute("title")).toBeNull();
    expect([...container.querySelectorAll<HTMLButtonElement>(".conversation-row")].every(b => b.getAttribute("title") === null)).toBe(true);
    expect(activeLi.querySelector<HTMLButtonElement>(".simple-stop")?.getAttribute("title")).toBe("Stop this edit");

    await act(async () => { vi.advanceTimersByTime(3000); });
    expect(elapsedText(`li[data-run="${prevAttempt.id}"]`)).toBe("20s");
    expect(elapsedText(`li[data-run="${queuedTask.id}"]`)).toBeNull();
    expect(convElapsed("Trim the outro")).toBe("1m 23s");
    expect(convElapsed("Render lower-third")).toBe("42s");
    expect(elapsedText(`li[data-run="${pausedTask.id}"]`)).toBe("45s");
  } finally {
    store.dispose();
    styleEl.remove();
  }
});

it("omits hover and focus tooltips on edit and conversation cards in Edits and conversations", async () => {
  vi.useFakeTimers();
  const store = new RailStore();
  try {
    const task = Task.parse({
      id: "t_conv_tip", projectId: PRJ, kind: "edit", agent: "claude",
      instruction: "Add lower third for the intro", createdBy: { type: "human", name: "Editor" },
      state: "done", changeIds: [], createdAt: "2026-12-05T10:00:00.000Z", updatedAt: "2026-12-05T10:00:05.000Z",
    });
    const thread = { ...buildThreads({ changes: [], tasks: [task], notes: [] })[0]!, id: "thread_tip" };
    store.report("t1", {
      threadOrder: 0, listLoaded: true,
      rows: [
        graphic(0, 12, "Trim awkward pause", {
          place: "you", needs: true, tipMeta: "Cut 0:12 – 0:14 · 2 s", tipDetail: "Check the join.",
        }),
        graphic(1, 30, "Punch in on reveal", {
          place: "done", decided: true, decision: "Kept", tipMeta: "Zoom · 120% · Kept",
        }),
      ],
    });
    const conversations = {
      rows: [{ thread, section: "you" as const, status: "Needs your answer" }],
      open: vi.fn(), close: vi.fn(), thumbnail: () => undefined,
      threadForRow: () => thread,
    };
    await act(async () => root.render(
      <div data-workspace="">
        <ReviewRail projectId={PRJ} store={store} open={{ working: false, done: true }} onOpen={vi.fn()} conversations={conversations} />
      </div>,
    ));

    const cards = [...container.querySelectorAll<HTMLButtonElement>("button.simple-edit, button.conversation-row")];
    expect(cards).toHaveLength(3);
    for (const card of cards) {
      expect(card.getAttribute("title")).toBeNull();
      expect(card.getAttribute("data-row-tip")).toBeNull();
      expect(card.getAttribute("data-row-meta")).toBeNull();
      expect(card.getAttribute("data-row-detail")).toBeNull();
      await act(async () => {
        card.dispatchEvent(new PointerEvent("pointerover", { bubbles: true, pointerType: "mouse" }));
        vi.advanceTimersByTime(250);
      });
      expect(container.querySelector(".review-rail-tip")).toBeNull();
      expect(card.getAttribute("aria-describedby")).toBeNull();
      await act(async () => {
        card.dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
      });
      expect(container.querySelector(".review-rail-tip")).toBeNull();
    }

    // Inner icon controls on a card still keep their own hover titles.
    const convButtons = [...container.querySelectorAll<HTMLButtonElement>(".edit-conversation button")];
    expect(convButtons.length).toBeGreaterThan(0);
    expect(convButtons.every(b => b.getAttribute("title") === "Open conversation")).toBe(true);
  } finally {
    store.dispose();
  }
});

it("renders a guessed thumbnail for whole-video and raw-file Working rows while keeping chat icons on conversations", async () => {
  const store = new RailStore();
  try {
    const current = useProjectStore.getState().current!;
    const mainVideo = current.media.find(m => m.kind === "video")!;
    const rootTask = Task.parse({
      id: "t_whole_root", projectId: PRJ, kind: "edit", agent: "claude",
      instruction: "/matt-talking-head", createdBy: { type: "human", name: "Editor" },
      state: "cancelled", changeIds: [], retryTaskId: "t_whole_active",
      context: { mediaId: mainVideo.id },
      createdAt: "2026-12-06T16:40:00.000Z",
    });
    const activeTask = Task.parse({
      id: "t_whole_active", projectId: PRJ, kind: "edit", agent: "claude",
      instruction: "/matt-talking-head", createdBy: { type: "human", name: "Editor" },
      state: "running", changeIds: [], resumeRootId: rootTask.id,
      createdAt: "2026-12-06T16:42:00.000Z", startedAt: "2026-12-06T16:42:01.000Z",
    });
    const convTask = Task.parse({
      id: "t_pure_chat", projectId: PRJ, kind: "edit", agent: "claude",
      instruction: "What font is the brand guide using?", createdBy: { type: "human", name: "Editor" },
      state: "waiting_for_user", question: "Should I check the PDF?", changeIds: [],
      createdAt: "2026-12-06T16:41:00.000Z",
    });
    useProjectStore.setState({
      current: {
        ...current,
        tasks: [rootTask, activeTask, convTask],
        taskEvents: {
          [activeTask.id]: [
            { id: "ev_mp", taskId: activeTask.id, at: "2026-12-06T16:42:05.000Z", type: "tool", text: "media_profile", data: { tool: "media_profile", input: { mediaId: mainVideo.id } } },
          ],
        },
      },
    });
    const wholeThread = { ...buildThreads({ changes: [], tasks: [rootTask, activeTask], notes: [] })[0]!, id: "th_whole" };
    const convThread = { ...buildThreads({ changes: [], tasks: [convTask], notes: [] })[0]!, id: "th_chat", question: convTask };

    store.report("__pending_spots__", {
      threadOrder: 0, listLoaded: true,
      rows: [
        graphic(0, 0, "/matt-talking-head", {
          key: `spot/${activeTask.id}`,
          place: "working", placeLabel: "All", pending: true, busy: true, open: undefined,
          workingTaskIds: [activeTask.id], workingRunId: rootTask.id,
        }),
      ],
    });

    const workingThumbnail = vi.fn((task?: Task, inspectedMediaId?: string) =>
      task || inspectedMediaId ? `/guessed/${task?.context.mediaId ?? "none"}/${inspectedMediaId ?? "none"}` : undefined,
    );
    const conversations = {
      rows: [{ thread: convThread, section: "you" as const, status: "Needs your answer" }],
      open: vi.fn(), close: vi.fn(), thumbnail: () => "/timed-frame",
      workingThumbnail,
      threadForRow: (row: { workingRunId?: string }) => row.workingRunId === rootTask.id ? wholeThread : undefined,
    };

    // Folded Working does not mount or resolve working thumbnails.
    await act(async () => root.render(
      <ReviewRail projectId={PRJ} store={store} open={{ working: false, done: false }} onOpen={vi.fn()} conversations={conversations} />,
    ));
    expect(workingThumbnail).not.toHaveBeenCalled();
    expect(container.querySelector('.review-sec-body[aria-label="Working"] .review-poster img')).toBeNull();

    // Expanded Working renders the guessed thumbnail, inheriting rootTask context and active inspected mediaId.
    await act(async () => root.render(
      <ReviewRail projectId={PRJ} store={store} open={{ working: true, done: false }} onOpen={vi.fn()} conversations={conversations} />,
    ));
    const workingImg = container.querySelector<HTMLImageElement>('.review-sec-body[aria-label="Working"] .review-poster img');
    expect(workingImg?.getAttribute("src")).toBe(`/guessed/${mainVideo.id}/${mainVideo.id}`);

    // Pure conversation rows still keep their speech-bubble icon with no image.
    expect(container.querySelector(".conversation-row .review-poster img")).toBeNull();

    // When no visual footage exists (workingThumbnail returns undefined), no img is rendered so the filmstrip icon stays.
    workingThumbnail.mockReturnValue(undefined);
    await act(async () => root.render(
      <ReviewRail projectId={PRJ} store={store} open={{ working: true, done: false }} onOpen={vi.fn()} conversations={{ ...conversations, workingThumbnail }} />,
    ));
    expect(container.querySelector('.review-sec-body[aria-label="Working"] .review-poster img')).toBeNull();
  } finally {
    store.dispose();
  }
});

it("shimmers active rows in Needs review and Working on their poster while keeping the composer aim copy and queued conversations calm", async () => {
  const store = new RailStore();
  const aimHost = document.createElement("div");
  document.body.append(aimHost);
  try {
    const baseTask = buildDb().tasks[0]!;
    const queuedTask = Task.parse({
      ...baseTask,
      id: "t_conv_queued", projectId: PRJ, kind: "edit",
      instruction: "Check pacing later", createdBy: { type: "human", name: "Editor" },
      state: "queued", changeIds: [], createdAt: "2026-12-08T10:00:00.000Z", startedAt: undefined, finishedAt: undefined,
    });
    const busyTask = Task.parse({
      ...baseTask,
      id: "t_conv_busy", projectId: PRJ, kind: "edit",
      instruction: "Review audio levels", createdBy: { type: "human", name: "Editor" },
      state: "running", changeIds: [], createdAt: "2026-12-08T10:01:00.000Z", startedAt: "2026-12-08T10:01:02.000Z", finishedAt: undefined,
    });
    const queuedThread = { ...buildThreads({ changes: [], tasks: [queuedTask], notes: [] })[0]!, id: "th_conv_q", active: queuedTask, status: "working" as const };
    const busyThread = { ...buildThreads({ changes: [], tasks: [busyTask], notes: [] })[0]!, id: "th_conv_b", active: busyTask, status: "working" as const };

    const conversations: ConversationList = {
      rows: [
        { thread: busyThread, section: "working" },
        { thread: queuedThread, section: "working" },
      ],
      open: vi.fn(), close: vi.fn(), thumbnail: () => "/frame", threadForRow: () => undefined,
    };

    // Active work on a row still displayed in Needs review shimmers over its poster (no inline title spinner)
    // while the composer's AimRow copy stays calm and still.
    store.report("t1", {
      threadOrder: 0, listLoaded: true,
      rows: [graphic(0, 15, "Lower third", { place: "you", needs: true, countsAsNeed: true, pending: true, busy: true, on: true })],
    });
    await act(async () => root.render(
      <AimHostContext.Provider value={aimHost}>
        <ReviewRail projectId={PRJ} store={store} open={{ working: true, done: false }} onOpen={vi.fn()} conversations={conversations} />
      </AimHostContext.Provider>,
    ));
    const needRow = container.querySelector(".review-rail-list ol > li")!;
    expect(needRow.querySelector(".review-poster.is-working .review-poster-shimmer")).not.toBeNull();
    expect(needRow.querySelector(".simple-pass-spin")).toBeNull();
    expect(aimHost.querySelector(".composer-aim-rowcopy .review-poster")).toBeNull();
    expect(aimHost.querySelector(".composer-aim-words")?.textContent).toBe("Lower third");

    // Moving into Working preserves the shimmer on the row's poster while AimRow remains calm.
    await act(async () => {
      store.report("t1", {
        threadOrder: 0, listLoaded: true,
        rows: [graphic(0, 15, "Lower third", {
          place: "working", pending: true, busy: true, on: true, word: "Revising…", workingStatus: "Revising…",
        })],
      });
    });
    const workingRow = container.querySelector('.review-sec-body[aria-label="Working"] ol > li')!;
    expect(workingRow.querySelector(".review-poster.is-working .review-poster-shimmer")).not.toBeNull();
    expect(workingRow.querySelector(".review-work-spin")).toBeNull();
    expect(aimHost.querySelector(".composer-aim-rowcopy .review-poster")).toBeNull();
    expect(aimHost.querySelector(".composer-aim-words")?.textContent).toBe("Lower third");

    // Busy working conversations shimmer over their chat poster and live status; queued ones stay calm.
    const convButtons = [...container.querySelectorAll<HTMLButtonElement>('.review-sec-body[aria-label="Working"] > .conversation-row')];
    expect(convButtons).toHaveLength(2);
    expect(convButtons[0]!.querySelector(".review-poster.is-working .review-poster-shimmer")).not.toBeNull();
    expect(convButtons[0]!.querySelector(".review-work-step.working-text")).not.toBeNull();
    expect(convButtons[1]!.querySelector(".review-poster-shimmer")).toBeNull();
    expect(convButtons[1]!.querySelector(".review-work-step.working-text")).toBeNull();
    expect(workingRow.querySelector(".review-work-step.working-text")?.textContent).toBe("Revising…");
  } finally {
    aimHost.remove();
    store.dispose();
  }
});

it("shimmers Thinking and other live Working step summaries while keeping queued, paused, and elapsed text still", async () => {
  const { readFileSync } = await import("node:fs");
  const workspaceCss = readFileSync(`${import.meta.dirname}/../../workspace.css`, "utf8");
  const conversationsCss = readFileSync(`${import.meta.dirname}/conversations.css`, "utf8");

  const current = useProjectStore.getState().current!;
  const db = buildDb();
  const baseTask = db.tasks[0]!;
  const thinkingTask: Task = { ...baseTask, id: "tsk_thinking", instruction: "/talk-through", state: "running", summary: null, startedAt: "2026-12-09T09:00:00.000Z" };
  const summaryTask: Task = { ...baseTask, id: "tsk_summary", instruction: "Tighten the intro", state: "running", summary: null, startedAt: "2026-12-09T09:05:00.000Z" };
  const queuedTask: Task = { ...baseTask, id: "tsk_queued_step", instruction: "Add chapter titles", state: "queued", summary: null };
  const threads = buildThreads({ changes: [], tasks: [thinkingTask, summaryTask, queuedTask], notes: [] });
  const thinkingThread = threads.find(t => t.tasks.some(x => x.id === thinkingTask.id))!;
  const summaryThread = threads.find(t => t.tasks.some(x => x.id === summaryTask.id))!;
  const queuedThread = threads.find(t => t.tasks.some(x => x.id === queuedTask.id))!;

  useProjectStore.setState({
    current: {
      ...current,
      tasks: [thinkingTask, summaryTask, queuedTask],
      taskEvents: {
        [thinkingTask.id]: [{ type: "log", text: "", data: { kind: "reasoning" } }],
        [summaryTask.id]: [{ type: "tool", text: "scarlet.timeline_transcript", data: { tool: "scarlet.timeline_transcript", input: {} } }],
      },
      handOffs: [],
    },
  });

  const store = new RailStore();
  try {
    store.report("t1", {
      threadOrder: 0, listLoaded: true,
      rows: [
        graphic(0, 15, "Lingering revision", {
          place: "you", needs: true, countsAsNeed: true, pending: true, busy: true, word: "Revising…",
        }),
        graphic(1, 0, "/talk-through", {
          place: "working", placeLabel: "All", pending: true, busy: true, open: undefined,
          workingTaskIds: [thinkingTask.id], workingRunId: thinkingTask.id,
        }),
        graphic(2, 80, "Tighten the intro", {
          place: "working", pending: true, busy: true,
          workingTaskIds: [summaryTask.id], workingRunId: summaryTask.id,
        }),
        graphic(3, 140, "Add chapter titles", {
          place: "working", pending: true, busy: false, word: "Queued", workingStatus: "Queued",
          workingTaskIds: [queuedTask.id], workingRunId: queuedTask.id,
        }),
      ],
    });
    const byRun = new Map([
      [thinkingTask.id, thinkingThread],
      [summaryTask.id, summaryThread],
      [queuedTask.id, queuedThread],
    ]);
    await act(async () => root.render(
      <div data-workspace="">
        <ReviewRail projectId={PRJ} store={store} open={{ working: true, done: false }} onOpen={vi.fn()} onStopWorking={vi.fn()}
          conversations={emptyConversations({ threadForRow: row => row.workingRunId ? byRun.get(row.workingRunId) : undefined })} />
      </div>,
    ));

    const thinkingLi = container.querySelector<HTMLLIElement>(`li[data-run="${thinkingTask.id}"]`)!;
    const summaryLi = container.querySelector<HTMLLIElement>(`li[data-run="${summaryTask.id}"]`)!;
    const queuedLi = container.querySelector<HTMLLIElement>(`li[data-run="${queuedTask.id}"]`)!;
    const lingeringLi = container.querySelector<HTMLLIElement>(".review-rail-list ol > li")!;

    expect(thinkingLi.querySelector(".review-work-step.working-text")?.textContent).toBe("Thinking");
    expect(thinkingLi.querySelector(".review-work-elapsed.working-text")).toBeNull();
    expect(summaryLi.querySelector(".review-work-step.working-text")?.textContent).toBe("Reading the video’s words");
    expect(queuedLi.querySelector(".review-work-step")?.textContent).toBe("Queued");
    expect(queuedLi.querySelector(".review-work-step.working-text")).toBeNull();
    expect(lingeringLi.querySelector(".review-poster-status.working-text")?.textContent).toBe("Revising…");

    // Shimmer stays behind prefers-reduced-motion: no-preference and preserves ellipsis visibility in WebKit.
    expect(workspaceCss).toMatch(/@media \(prefers-reduced-motion: no-preference\) and \(forced-colors: none\)\s*\{\s*\.working-text\s*\{[^}]*animation:\s*working-text-sweep/);
    expect(conversationsCss).toMatch(/\[data-workspace\]\s+\.review-work-step\.working-text\s*\{\s*color:\s*var\(--color-muted\);\s*\}/);
  } finally {
    store.dispose();
  }
});
