// @vitest-environment happy-dom
import { readFileSync } from "node:fs";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { emptyTimeline, makeMediaClip, type MediaAsset, type Timeline, type Transcript } from "@scarlet/timeline";
import { api } from "../../lib/client";
import { forgetTranscriptPages } from "../transcript/useTranscriptWindow";
import { CutWordsLine, EditPassage } from "./CutTranscript";
import { OtherTakes } from "./OtherTakes";
import { cutSource, otherTakes } from "./retakeLookup";

const mic: MediaAsset = { id: "mic", name: "Mic", path: "mic.wav", kind: "audio", hasAudio: true, duration: 120, transcriptId: "tr_mic" };

/** The recording plays 0–40 s, then 60–120 s. Its 40–60 s were cut earlier. */
function timeline(): Timeline {
  const tl = emptyTimeline("prj");
  tl.version = "v1";
  tl.tracks[1]!.clips = [makeMediaClip("mic", 0, 40, 0), makeMediaClip("mic", 60, 120, 40)];
  return tl;
}

function spoken(text: string, start: number, step = .4) {
  const words = text.split(" ").map((w, i) => ({ text: w, start: start + i * step, end: start + i * step + .3 }));
  return { id: `s${start}`, text, start, end: words.at(-1)!.end, words };
}

let container: HTMLDivElement;
let root: Root;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  forgetTranscriptPages();
  container = document.createElement("div");
  root = createRoot(container);
});
afterEach(async () => {
  await act(() => root.unmount());
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
const settle = () => act(async () => { for (let i = 0; i < 5; i++) await Promise.resolve(); });

const line = (label: string) => container.querySelector<HTMLElement>(`[data-label="${label}"] .edit-card-what`);
async function compare(start: number, end: number, options: { others?: { start: number; end: number }[]; showAfter?: boolean } = {}) {
  await act(async () => root.render(<CutWordsLine timeline={timeline()} media={[mic]} range={{ start, end }} length={`${end - start} s`} {...options} />));
  await settle();
}

it("shows the precise repeated words that came out and updates the join when a trim moves", async () => {
  const segment = spoken("bug, which was which was j- which was just a couple", 10, 1);
  vi.spyOn(api, "transcript").mockResolvedValue({ id: "tr_mic", mediaId: "mic", segments: [segment] } as Transcript);
  await compare(11, 16);
  expect(line("Before")?.textContent).toBe("…bug, which was which was j- which was just a couple…");
  expect(line("Before")?.querySelector("del")?.textContent).toBe("which was which was j-");
  expect(line("After")?.textContent).toBe("…bug, which was just a couple…");
  await compare(13, 16);
  expect(line("Before")?.querySelector("del")?.textContent).toBe("which was j-");
  expect(line("After")?.textContent).toBe("…bug, which was which was just a couple…");
});

// Fixed-width type for these tests, with four extra units for the scissors and padding.
function comparisonWidth(available: number) {
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockImplementation(() => available);
  vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockImplementation(function(this: HTMLElement) {
    return (this.textContent ?? "").length + 4;
  });
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
    measureText: (text: string) => ({ width: text.length }),
  } as unknown as CanvasRenderingContext2D);
  const observers = new Set<() => void>();
  vi.stubGlobal("ResizeObserver", class {
    constructor(private fit: () => void) {}
    observe() { observers.add(this.fit); }
    disconnect() { observers.delete(this.fit); }
  });
  return (width: number) => {
    available = width;
    act(() => observers.forEach(fit => fit()));
  };
}

it("fits the join beside the decisions and restores the whole excerpt when the player widens", async () => {
  const segment = spoken("to stop bullying. Pulling someone down will never take you to great heights. Teamwork makes the dream work at school.", 10, 1);
  vi.spyOn(api, "transcript").mockResolvedValue({ id: "tr_mic", mediaId: "mic", segments: [segment] } as Transcript);

  const compact = "…to stop bullying. Pulling someone … great heights. Teamwork makes…";
  const resize = comparisonWidth(compact.length + 5);
  await compare(13, 23);
  const full = "…to stop bullying. Pulling someone down will never take you to great heights. Teamwork makes the dream work at…";
  expect(line("Before")?.title).toBe(full);
  expect(line("Before")?.textContent).toBe(compact);
  expect(line("After")?.textContent).toBe("…to stop bullying. Teamwork makes the dream work at…");

  resize(36);
  expect(line("Before")?.textContent).toBe("…bullying. 10 s Teamwork…");
  expect(line("After")?.textContent).toContain("bullying. Teamwork");
  expect(line("Before")?.title).toBe(full);
  resize(200);
  expect(line("Before")?.textContent).toBe(full);
  expect(line("After")?.textContent).toBe("…to stop bullying. Teamwork makes the dream work at…");
});

it.each([
  ["counterrevolutionaries", "uncharacteristically"],
  ["والاستراتيجياتالمختلفة", "والمبادراتالمتنوعة"],
])("keeps both sides of an oversized join in reading order for %s", async (left, right) => {
  const segment = spoken(`${left} um ${right}`, 10, 1);
  vi.spyOn(api, "transcript").mockResolvedValue({ id: "tr_mic", mediaId: "mic", segments: [segment] } as Transcript);
  const resize = comparisonWidth(26);
  await compare(11, 12);
  for (const label of ["Before", "After"]) {
    const row = line(label)!;
    expect(row.dir).toBe("auto");
    expect(row.hasAttribute("data-clip-join")).toBe(true);
    expect(row.querySelector(".join-lead")?.textContent).toBe(`…${left}`);
    expect(row.lastElementChild?.textContent).toBe(`${right}…`);
  }
  expect(line("Before")?.querySelector("del")?.textContent).toBe("1 s");
  expect(line("Before")?.title).toBe(`…${left} um ${right}…`);
  resize(200);
  expect(line("Before")?.hasAttribute("data-clip-join")).toBe(false);
  expect(line("After")?.hasAttribute("data-clip-join")).toBe(false);
  expect(line("Before")?.textContent).toBe(`…${left} um ${right}…`);
  expect(line("After")?.textContent).toBe(`…${left} ${right}…`);
});

it("skips other cuts only in After and selects the nearest surviving context on either side", async () => {
  const segment = spoken("one two three four five six remove seven eight nine ten eleven twelve thirteen.", 10, 1);
  vi.spyOn(api, "transcript").mockResolvedValue({ id: "tr_mic", mediaId: "mic", segments: [segment] } as Transcript);
  await compare(16, 17, { others: [{ start: 13, end: 16 }, { start: 17, end: 23 }] });
  expect(line("Before")?.textContent).toBe("…four five six remove seven eight nine ten eleven twelve…");
  expect(line("After")?.textContent).toBe("…one two three thirteen.");
});

it("places words by their midpoints across an earlier cut and stops at the sentence end", async () => {
  const segments = [spoken("still um", 38, 1), spoken("gone", 50), spoken("here. Next sentence.", 60, 1)];
  vi.spyOn(api, "transcript").mockResolvedValue({ id: "tr_mic", mediaId: "mic", segments } as Transcript);
  // The earlier cut puts source second 60 at second 40 on this timeline.
  await compare(39.15, 40.15);
  expect(line("Before")?.textContent).toBe("…still um here.");
  expect(line("Before")?.querySelector("del")?.textContent).toBe("um");
  expect(line("After")?.textContent).toBe("…still here.");
});

it("shows an interior pause as a duration, and uses a single Cut row without a reliable join", async () => {
  vi.spyOn(api, "transcript").mockResolvedValue({ id: "tr_mic", mediaId: "mic", segments: [spoken("wait", 10), spoken("here.", 13)] } as Transcript);
  await compare(11, 13);
  expect(line("Before")?.querySelector("del")?.textContent).toBe("2 s");
  expect(line("Before")?.querySelector('del svg[aria-hidden="true"]')).toBeTruthy();
  expect(line("After")?.querySelector("del")).toBeNull();
  expect(line("After")?.textContent).toBe("…wait here.");
  await compare(10, 11, { showAfter: false });
  expect(line("Cut")?.textContent).toBe("“wait”");
  expect(line("After")).toBeNull();
  await compare(10, 14);
  expect(line("Cut")?.textContent).toBe("“wait here.”");
  await compare(14, 16);
  expect(line("Cut")?.textContent).toBe("2 s");
  expect(line("Before")).toBeNull();
});

it("keeps both ends of a long cut and shows only real context at a boundary", async () => {
  const segment = spoken("a b c d e f g h i j k l finish.", 0, 1);
  vi.spyOn(api, "transcript").mockResolvedValue({ id: "tr_mic", mediaId: "mic", segments: [segment] } as Transcript);
  await compare(0, 12);
  expect(line("Before")?.querySelector("del")?.textContent).toBe("a b c d e … h i j k l");
  expect(line("Before")?.title).toBe(segment.text);
  expect(line("After")?.textContent).toBe("finish.");
});

it("does not invent a comparison when the transcript is unavailable", async () => {
  vi.spyOn(api, "transcript").mockRejectedValue(new Error("Transcript unavailable"));
  await compare(1, 3);
  expect(line("Cut")?.textContent).toBe("2 s");
  expect(line("Before")).toBeNull();
  expect(line("After")).toBeNull();
});

it("reads an edit card's cut as the words either side of one mark, which opens a long cut's words, with no speaker tags", async () => {
  const segment = spoken("It broke last week. click the problem is still building on my computer okay test the new model from Deepseek flew under the radar.", 10);
  // Two speakers each hold the floor, which used to tag the passage with their names.
  segment.words = segment.words.map((w, i) => ({ ...w, speaker: i < 9 ? "Speaker 1" : "Speaker 2" }));
  vi.spyOn(api, "transcript").mockResolvedValue({ id: "tr_mic", mediaId: "mic", segments: [segment] } as Transcript);
  // “click” starts at 11.6 s and “test” ends at 15.9 s: eleven words, more than the mark shows.
  await act(async () => root.render(<EditPassage timeline={timeline()} media={[mic]} range={{ start: 11.55, end: 15.95 }} length="4.4 s" />));
  await settle();
  const group = () => container.querySelector('[aria-label="Words cut here"]')!;
  const mark = () => group().querySelector<HTMLButtonElement>("button.edit-passage-cut")!;
  expect(group().textContent).toBe("… It broke last week. 4.4 s the new model from Deepseek flew under the radar.");
  expect(group().querySelector(".review-voice")).toBeNull();
  expect(mark().getAttribute("aria-expanded")).toBe("false");
  await act(async () => mark().click());
  expect(mark().getAttribute("aria-expanded")).toBe("true");
  expect(group().querySelector("del.review-removed")?.textContent).toBe("click the problem is still building on my computer okay test");
  await act(async () => mark().click());
  expect(group().querySelector("del")).toBeNull();

  // A short cut shows its words inline in the mark, with its length on hover.
  await act(async () => root.render(<EditPassage key="short" timeline={timeline()} media={[mic]} range={{ start: 11.55, end: 12.35 }} length="0.8 s" />));
  await settle();
  const short = group().querySelector(".edit-passage-cut")!;
  expect(short.matches(".is-words")).toBe(true);
  expect(short.getAttribute("title")).toBe("0.8 s");
  expect(short.querySelector("del")?.textContent).toBe("click the");
});

it("styles cut words in red (and calls in amber) without a strikethrough", async () => {
  const segment = spoken("Cryptography is the thing that lets the entire internet operate.", 10);
  vi.spyOn(api, "transcript").mockResolvedValue({ id: "tr_mic", mediaId: "mic", segments: [segment] } as Transcript);
  const style = document.createElement("style");
  style.textContent = [
    ":root { --color-fg: #f1f1f1; --color-bad: #ffa09c; --color-warn: #edc285; }",
    readFileSync(`${import.meta.dirname}/../../workspace.css`, "utf8"),
    readFileSync(`${import.meta.dirname}/../../simple.css`, "utf8"),
  ].join("\n");
  document.head.appendChild(style);
  document.body.appendChild(container);
  try {
    await act(async () => root.render(<>
      <section className="edit-card">
        <CutWordsLine timeline={timeline()} media={[mic]} range={{ start: 9.9, end: 14.5 }} length="4.6 s" />
        <div className="thread-passage">
          <EditPassage timeline={timeline()} media={[mic]} range={{ start: 9.9, end: 11.5 }} length="1.6 s" />
        </div>
      </section>
      <section className="edit-card is-call">
        <CutWordsLine timeline={timeline()} media={[mic]} range={{ start: 9.9, end: 14.5 }} length="4.6 s" />
      </section>
    </>));
    await settle();
    const cardCut = container.querySelector<HTMLElement>(".edit-card:not(.is-call) .edit-card-what .review-removed")!;
    const passageCut = container.querySelector<HTMLElement>(".edit-card:not(.is-call) .edit-passage .review-removed")!;
    const callCut = container.querySelector<HTMLElement>(".edit-card.is-call .edit-card-what .review-removed")!;
    for (const el of [cardCut, passageCut, callCut]) {
      expect(getComputedStyle(el).textDecoration).toBe("none");
    }
    expect(getComputedStyle(cardCut).color).toBe("#ffa09c");
    expect(getComputedStyle(passageCut).color).toBe("#ffa09c");
    expect(getComputedStyle(callCut).color).toBe("#edc285");
  } finally {
    style.remove();
    container.remove();
  }
});

it("finds the other attempts at the line a cut removes and where each plays", () => {
  const tl = timeline();
  const groups = [{ score: .9, takes: [
    { start: 5, end: 8, text: "So today we are going to edit." },
    { start: 12, end: 15, text: "So today we're going to edit." },
    { start: 45, end: 48, text: "So today we are editing a video." },
    { start: 70, end: 73, text: "Today we are going to edit a video." },
  ] }];
  // The cut removes the first attempt, played at 5–8 s on the timeline.
  const source = cutSource(tl, [mic], { start: 4.9, end: 8.1 })!;
  expect(source).toMatchObject({ mediaId: "mic", start: 4.9, end: expect.closeTo(8.1) });
  expect(otherTakes(groups, source, tl)).toEqual([
    { start: 12, end: 15, text: "So today we're going to edit.", at: 12 },
    // An earlier cut already removed this take.
    { start: 45, end: 48, text: "So today we are editing a video." },
    { start: 70, end: 73, text: "Today we are going to edit a video.", at: 50 },
  ]);
  // A filler inside a take is not a take of its own.
  expect(otherTakes(groups, cutSource(tl, [mic], { start: 6, end: 6.3 })!, tl)).toEqual([]);
  // Media without a transcript has no retakes to look up.
  expect(cutSource(tl, [{ ...mic, transcriptId: undefined }], { start: 5, end: 8 })).toBeUndefined();
});

it("lists other takes with timeline times from the engine's retake route", async () => {
  const retakes = vi.spyOn(api, "retakes").mockResolvedValue({ mediaId: "mic", groups: [{ score: .9, takes: [
    { start: 5, end: 8, text: "So today we are going to edit." },
    { start: 45, end: 48, text: "So today we are editing." },
    { start: 70, end: 73, text: "Today we are going to edit." },
  ] }] });
  await act(async () => root.render(<OtherTakes projectId="prj" timeline={timeline()} media={[mic]} range={{ start: 5, end: 8 }} />));
  await settle();
  expect(retakes).toHaveBeenCalledWith("prj", "mic", 5, 8);
  const list = container.querySelector('[aria-label="Other takes"]')!;
  expect(list.querySelector(".other-takes-head")?.textContent).toBe("Other takes · 2");
  expect([...list.querySelectorAll("li")].map(li => li.textContent)).toEqual(["CutSo today we are editing.", "0:50Today we are going to edit."]);
});

it("shows nothing when the line has no other takes", async () => {
  vi.spyOn(api, "retakes").mockResolvedValue({ mediaId: "mic", groups: [] });
  await act(async () => root.render(<OtherTakes projectId="prj" timeline={timeline()} media={[mic]} range={{ start: 5, end: 8 }} />));
  await settle();
  expect(container.innerHTML).toBe("");
});
