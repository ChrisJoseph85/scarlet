// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { pauseForScrub, player } from "../../lib/player";
import { usePlayerStore } from "../../stores/player";
import { ReviewBar, type ReviewBarProps } from "./ReviewBar";

let root: Root;
let host: HTMLDivElement;
const openCut = vi.fn(), openEdit = vi.fn(), openOther = vi.fn();
const seek = vi.fn((time: number) => usePlayerStore.getState().setTime(time, true));
const select = vi.fn(), finish = vi.fn();
const start = vi.fn((_signal: AbortSignal) => finish);
const frameAt = vi.fn((_time: number, _exact?: boolean) => undefined);

const marks: ReviewBarProps["marks"] = [
  { start: 20, end: 40, kind: "asset", label: "Graphic" },
  { start: 20, end: 30, kind: "edit", label: "Name and title", open: openEdit },
  { start: 25, kind: "cut", label: "Cut · 1.0 s", open: openCut },
  { start: 25.5, kind: "cut", label: "Cut · 0.3 s", open: openOther },
];
const render = (props: Partial<ReviewBarProps> = {}) => act(async () => {
  root.render(<ReviewBar duration={100} marks={marks} frameAt={frameAt} onSeek={seek}
    onSelectTime={select} onScrubStart={start} {...props} />);
});
const slider = () => host.querySelector<HTMLElement>('[role="slider"]')!;
const pointer = (type: string, x: number, init: PointerEventInit = {}) => act(async () => {
  slider().dispatchEvent(new PointerEvent(type, { bubbles: true, isPrimary: true, pointerId: 1,
    pointerType: "mouse", clientX: 50 + x, clientY: 16, button: 0, ...init }));
});
const key = (key: string, init: KeyboardEventInit = {}) => act(async () => {
  slider().dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, key, ...init }));
});
const tick = () => act(async () => { vi.advanceTimersByTime(16); });

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => window.setTimeout(() => cb(performance.now()), 16));
  vi.stubGlobal("cancelAnimationFrame", (id: number) => window.clearTimeout(id));
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(new DOMRect(50, 0, 1000, 64));
  Object.defineProperty(HTMLElement.prototype, "setPointerCapture", { configurable: true, value() {} });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  usePlayerStore.setState({ time: 0, playing: false });
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  Reflect.deleteProperty(HTMLElement.prototype, "setPointerCapture");
  vi.restoreAllMocks();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it("scrubs the whole video without review controls and follows the mapped video clock", async () => {
  await render({ marks: undefined, timeAt: t => t - 2 });
  expect(slider().getAttribute("aria-label")).toBe("Full video scrubber");
  expect(host.querySelector(".review-bar-dot, .review-bar-asset, .review-bar-scale, .review-bar-elapsed")).toBeNull();
  usePlayerStore.getState().setTime(42);
  expect(slider().getAttribute("aria-valuenow")).toBe("40");
  expect(host.querySelector<HTMLElement>(".review-bar-progress > span")!.style.transform).toBe("scaleX(0.4)");
  await pointer("pointermove", 250);
  await tick();
  expect(host.querySelector(".review-bar-time")?.textContent).toBe("0:25");
  expect(host.querySelector(".review-bar-note, .review-bar-broll")).toBeNull();
  await pointer("pointerdown", 200);
  await pointer("pointermove", 500);
  await tick();
  await pointer("pointerup", 800);
  expect(seek.mock.calls).toEqual([[20], [50], [80]]);
  expect(finish).toHaveBeenCalledOnce();
  await key("Home");
  await key("End");
  expect(select.mock.calls).toEqual([[80], [0], [100]]);
  expect(openEdit).not.toHaveBeenCalled();
});

it.each(["pointerup", "pointercancel", "lostpointercapture"])("keeps the grabber active until %s", async end => {
  await render({ marks: undefined });
  expect(slider().hasAttribute("data-pressed")).toBe(false);
  await pointer("pointerdown", 200);
  await pointer("pointermove", 1050);
  await pointer("pointerup", 500, { pointerId: 2, isPrimary: false });
  expect(slider().hasAttribute("data-pressed")).toBe(true);
  await pointer(end, 1050);
  expect(slider().hasAttribute("data-pressed")).toBe(false);
});

it("shows both rows without a label column and keeps B-roll after human approval", async () => {
  await render({ timeAt: t => t - 2, assetColor: "#89d2aa" });
  expect(host.textContent).not.toMatch(/To review|B-roll/);
  expect(slider().getAttribute("aria-description")).toContain("The lower row shows B-roll and graphics.");
  expect([...host.querySelectorAll<HTMLElement>(".review-bar-dot")].map(el => el.style.left)).toEqual(["200px", "252.5px"]);
  expect(host.querySelector<HTMLElement>(".review-bar")!.style.getPropertyValue("--review-asset")).toBe("#89d2aa");
  usePlayerStore.getState().setTime(42);
  expect(slider().getAttribute("aria-valuenow")).toBe("40");
  expect(host.querySelector<HTMLElement>(".review-bar-head")!.style.getPropertyValue("--position")).toBe("40cqw");
  expect(host.querySelector(".review-bar-elapsed")?.textContent).toBe("0:40");
  expect(host.querySelector<HTMLElement>(".review-bar-progress > span")!.style.transform).toBe("scaleX(0.4)");
  expect([...host.querySelectorAll<HTMLElement>(".review-bar-scale > span")].find(el => el.textContent === "0:40")?.hidden).toBe(true);
  await render({ marks: marks.filter(m => m.kind === "asset") });
  expect(host.querySelector(".review-bar-dot")).toBeNull();
  expect(host.querySelector<HTMLElement>(".review-bar-asset")!.style.width).toBe("200px");
  await render({ duration: 0 });
  expect(slider()).toBeNull();
});

it("previews the closest cut at its join, then the edit or the asset without moving the playhead", async () => {
  await render();
  const note = () => host.querySelector(".review-bar-note")?.textContent;
  await pointer("pointermove", 253);
  await tick();
  expect(frameAt).toHaveBeenLastCalledWith(25.5, false);
  const roll = () => host.querySelector(".review-bar-broll")?.textContent;
  expect(note()).toBe("2 cuts");
  expect(roll()).toBe("B-roll");
  expect(host.querySelector(".review-bar-time")?.textContent).toBe("0:25");
  await pointer("pointermove", 200);
  await tick();
  expect(note()).toBe("1 edit");
  expect(roll()).toBe("B-roll");
  await pointer("pointermove", 340);
  expect(note()).toBeUndefined();
  expect(roll()).toBe("B-roll");
  await pointer("pointermove", 600);
  expect(note()).toBeUndefined();
  expect(roll()).toBeUndefined();
  expect(host.querySelector(".review-bar-time")?.textContent).toBe("1:00");
  expect(seek).not.toHaveBeenCalled();
  expect(openCut).not.toHaveBeenCalled();
});

it("keeps the preview off the opened card until the pointer moves again", async () => {
  await render();
  const bubble = host.querySelector<HTMLElement>(".scrub-preview")!;
  await pointer("pointermove", 250);
  await tick();
  expect(bubble.hidden).toBe(false);
  await pointer("pointerdown", 250);
  await pointer("pointerup", 250);
  // WebKit sends enter after the card resizes the workspace, even with the pointer stationary.
  await act(async () => {
    slider().parentElement!.dispatchEvent(new PointerEvent("pointerenter", { clientX: 300, pointerType: "mouse" }));
  });
  await tick();
  expect(bubble.hidden).toBe(true);
  await pointer("pointermove", 251);
  await tick();
  expect(bubble.hidden).toBe(false);
});

it("a click opens just the selected red mark, while bare assets and white space seek", async () => {
  await render();
  await pointer("pointerdown", 251);
  await pointer("pointerup", 253);
  expect(openCut).toHaveBeenCalledOnce();
  await pointer("pointerdown", 200);
  await pointer("pointerup", 200);
  expect(openEdit).toHaveBeenCalledOnce();
  expect(start).not.toHaveBeenCalled();
  expect(seek).not.toHaveBeenCalled();
  for (const x of [340, 750]) {
    await pointer("pointerdown", x);
    await pointer("pointerup", x);
  }
  expect(seek.mock.calls).toEqual([[34], [75]]);
  expect(select.mock.calls).toEqual([[34], [75]]);
  expect(finish).toHaveBeenCalledTimes(2);
});

it("dragging from red across a cut and back flushes the release position and resumes only once", async () => {
  await render();
  await pointer("pointerdown", 200);
  await pointer("pointermove", 202);
  expect(start).not.toHaveBeenCalled();
  await pointer("pointermove", 250);
  await pointer("pointermove", 270);
  await tick();
  expect(seek.mock.calls).toEqual([[27]]);
  await pointer("pointermove", 600);
  await pointer("pointerup", 200);
  await pointer("lostpointercapture", 0);
  await tick();
  expect(seek.mock.calls).toEqual([[27], [20]]);
  expect(select.mock.calls).toEqual([[20]]);
  expect(start).toHaveBeenCalledOnce();
  expect(start.mock.calls[0]![0].aborted).toBe(true);
  expect(finish).toHaveBeenCalledOnce();
  expect(openEdit).not.toHaveBeenCalled();
  expect(openCut).not.toHaveBeenCalled();
});

it("recognizes a touch drag even if no move arrived, and ignores other pointers and cancellations", async () => {
  await render();
  const touch = { pointerType: "touch" };
  await pointer("pointerdown", 246, touch);
  await pointer("pointerup", 246, { ...touch, isPrimary: false, pointerId: 2 });
  expect(openCut).not.toHaveBeenCalled();
  await pointer("pointerup", -30, touch);
  expect(select.mock.calls).toEqual([[0]]);
  await pointer("pointerdown", 250, touch);
  await pointer("pointercancel", 250, touch);
  expect(openCut).not.toHaveBeenCalled();
  await pointer("pointerdown", 720);
  await pointer("pointercancel", 910);
  expect(select).toHaveBeenCalledOnce();
  expect(finish).toHaveBeenCalledTimes(2);
});

it("releases a captured scrub if the timeline disappears and cancels delayed seeks", async () => {
  await render();
  await pointer("pointerdown", 800);
  await pointer("pointermove", 255);
  await act(async () => root.render(null));
  await tick();
  expect(finish).toHaveBeenCalledOnce();
  expect(start.mock.calls[0]![0].aborted).toBe(true);
  expect(seek.mock.calls).toEqual([[80]]);
  expect(select).not.toHaveBeenCalled();
});

it("supports keyboard seeking, frame steps, and opening the current edit without sending a second seek", async () => {
  await render({ fps: 24 });
  usePlayerStore.getState().setTime(24);
  await key("ArrowRight");
  await key("Enter");
  expect(openCut).toHaveBeenCalledOnce();
  await key("ArrowRight", { shiftKey: true });
  expect(seek).toHaveBeenLastCalledWith(25 + 1 / 24);
  await key("End");
  await key("Home");
  expect(select.mock.calls).toEqual([[25], [25 + 1 / 24], [100], [0]]);
});

it.each([false, true])("restores the transport after scrubbing with playback initially %s", async playing => {
  const video = document.createElement("video");
  vi.spyOn(video, "readyState", "get").mockReturnValue(4);
  document.body.append(video);
  player.attach(video);
  try {
    await render({ onScrubStart: pauseForScrub });
    if (playing) await video.play();
    await pointer("pointerdown", 250);
    await pointer("pointermove", 350);
    expect(video.paused).toBe(true);
    expect(usePlayerStore.getState().scrubGesture).toBeDefined();
    await pointer("pointerup", 410);
    expect(usePlayerStore.getState().scrubGesture).toBeUndefined();
    expect(video.paused).toBe(!playing);
    expect(openCut).not.toHaveBeenCalled();
    await pointer("pointermove", 252);
    await tick();
    expect(frameAt).toHaveBeenLastCalledWith(25, false);
  } finally {
    player.detach();
    video.remove();
  }
});

it("does not open a retired cut if a decision arrives between press and release", async () => {
  await render();
  await pointer("pointerdown", 250);
  await render({ marks: [] });
  await pointer("pointerup", 250);
  expect(openCut).not.toHaveBeenCalled();
});

it("keeps a subpixel edit clickable and refreshes its hover label after approval", async () => {
  const asset = { kind: "asset" as const, start: 9, end: 21, label: "Graphic" };
  await render({ marks: [asset, { kind: "edit", start: 10, end: 10.01, label: "Brief flash", open: openEdit }] });
  await pointer("pointerdown", 100.8);
  await pointer("pointerup", 100.8);
  expect(openEdit).toHaveBeenCalledOnce();
  await pointer("pointermove", 100.8);
  expect(host.querySelector(".review-bar-note")?.textContent).toBe("1 edit");
  await render({ marks: [asset] });
  expect(host.querySelector(".review-bar-note")).toBeNull();
  expect(host.querySelector(".review-bar-broll")?.textContent).toBe("B-roll");
});

it("scrubs straight through the other rows even when a red dot is aligned with them", async () => {
  await render();
  for (const clientY of [2, 33, 54]) {
    await pointer("pointerdown", 250, { clientY });
    await pointer("pointerup", 250, { clientY });
  }
  expect(openCut).not.toHaveBeenCalled();
  expect(select.mock.calls).toEqual([[25], [25], [25]]);
});

it("clamps the moving clock to the track, including at the end of a multi-hour video", async () => {
  await render({ duration: 7200 });
  const current = host.querySelector<HTMLElement>(".review-bar-elapsed")!;
  expect(current.style.transform).toContain("(0px,");
  usePlayerStore.getState().setTime(7200);
  expect(current.textContent).toBe("2:00:00");
  expect(current.style.transform).toContain("(936px,");
  expect(host.querySelector<HTMLElement>(".review-bar-scale > span:last-child")?.hidden).toBe(true);
});

it("keeps the frame, time and B-roll note on the same moment when only the dot snaps to a cut", async () => {
  await render({ duration: 2000, marks: [
    { kind: "cut", label: "Cut", start: 500, open: openCut },
    { kind: "asset", label: "Map", start: 504, end: 520 },
  ] });
  await pointer("pointermove", 255);
  await tick();
  expect(frameAt).toHaveBeenLastCalledWith(500, false);
  expect(host.querySelector(".review-bar-time")?.textContent).toBe("8:20");
  expect(host.querySelector(".review-bar-broll")).toBeNull();
  await pointer("pointermove", 255, { clientY: 33 });
  await tick();
  expect(frameAt).toHaveBeenLastCalledWith(510, false);
  expect(host.querySelector(".review-bar-time")?.textContent).toBe("8:30");
  expect(host.querySelector(".review-bar-broll")?.textContent).toBe("B-roll");
});
