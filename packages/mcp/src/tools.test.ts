/** Tools and failure paths server.test.ts leaves alone: sync, crossfades, comparisons, auditions, notes, annotations and what goes to stderr. */
import "./cutSummaries.testkit.js";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { agentCapabilities, EDITING_TOOL_GROUPS, ScarletApiError, ScarletClient, Task } from "@scarlet/shared";
import { applyOps, emptyTimeline, makeMediaClip, OpError, timelineDuration, type MediaClip, type Note, type Timeline, type Transcript } from "@scarlet/timeline";
import { z } from "zod/v3";
import { toolAnnotations } from "./annotations.js";
import { syncRate } from "./audio-sync.js";
import { relativeLinks } from "./graphics-tools.js";
import { ALWAYS_LOADED_TOOLS, createScarletMcpServer, transcriptionNote, validateOps, type ScarletMcpContext } from "./server.js";
import { describeError, formatZodError } from "./tool-result.js";
import { makeState, startMockServer, type MockServer, type RecordedRequest } from "./mock-server.js";
import { reachableTools } from "./reachable-tools.testkit.js";

const transcript: Transcript = { id: "t1", mediaId: "m1", segments: [{ id: "s1", start: 0, end: 6, text: "Hello everyone welcome back.", words: [
  { text: "Hello", start: 0.2, end: 0.5 }, { text: "everyone", start: 0.6, end: 1.0 }, { text: "welcome", start: 1.1, end: 1.4 }, { text: "back.", start: 1.5, end: 1.8 }] }] };

let mock: MockServer;
let stderr: ReturnType<typeof vi.spyOn>;
const textOf = (r: CallToolResult) => r.content.filter(c => c.type === "text").map(c => (c as { text: string }).text).join("\n");
/** What the server wrote to stderr, one line each. */
const logged = () => stderr.mock.calls.map(args => args.join(" "));

async function connect(ctx: Partial<ScarletMcpContext> = {}) {
  const server = createScarletMcpServer(new ScarletClient({ baseUrl: mock.url, token: "tok" }), {
    projectId: "prj_test", agent: "claude", author: { type: "agent", id: "claude", name: "claude", model: "opus" }, ...ctx });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  const c = new Client({ name: "test", version: "0" });
  await c.connect(b);
  return c;
}
/** A harness that delivers audio to its model. */
const hearing = () => connect({ agent: "codex", capabilities: { images: true, audio: true, files: true }, author: { type: "agent", name: "codex" } });
const call = async (c: Client, name: string, args: Record<string, unknown> = {}) => await c.callTool({ name, arguments: args }) as CallToolResult;
const ok = async (c: Client, name: string, args: Record<string, unknown> = {}) => {
  const r = await call(c, name, args);
  expect(r.isError, textOf(r)).toBeFalsy();
  return r;
};
const reply = (res: Parameters<NonNullable<MockServer["state"]["extra"]>>[1], body: unknown, status = 200) => {
  res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
  return true;
};
const sent = (path: string, method = "POST") => mock.requests.filter(r => r.method === method && r.path === path);

beforeAll(async () => { mock = await startMockServer(makeState({ transcripts: { m1: transcript } })); });
afterAll(() => mock.close());

let pristine: { media: MockServer["state"]["project"]["media"]; waveform: MockServer["state"]["waveform"]; head: string | undefined };
beforeEach(() => {
  pristine = { media: mock.state.project.media, waveform: mock.state.waveform, head: mock.state.project.head };
  mock.requests.length = 0;
  stderr = vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  stderr.mockRestore();
  mock.state.project.media = pristine.media;
  mock.state.project.head = pristine.head;
  Object.assign(mock.state, { waveform: pristine.waveform, extra: undefined, timeline: null, notes: [], events: [], transcripts: { m1: transcript } });
});

it("sends the exact review range and timeline version when flagging a named edit", async () => {
  mock.state.timeline = { ...emptyTimeline("prj_test"), version: "reviewed-cut" };
  const path = "/projects/prj_test/edit-flags";
  mock.state.extra = (req, res) => req.method === "POST" && req.path === path && reply(res, { flagged: { changeId: "opening", spot: 0 } });
  const c = await connect({ taskId: "task-review" });
  try {
    await ok(c, "timeline_at", { time: 0 });
    const edit = { check: "Check the picture at the comparison", changeId: "opening", spot: 0 };
    const range = { start: 518.4, end: 520 };
    await ok(c, "edit_flag", { ...edit, range });
    await ok(c, "edit_flag", { ...edit, range, version: "other-cut" });
    const missingRange = await call(c, "edit_flag", { ...edit, version: "other-cut" });
    expect(missingRange.isError).toBe(true);
    expect(textOf(missingRange)).toContain("Give range with version.");
    expect(sent(path).map(req => req.body)).toEqual([
      { ...edit, range, version: "reviewed-cut", taskId: "task-review" },
      { ...edit, range, version: "other-cut", taskId: "task-review" },
    ]);
  } finally { await c.close(); }
});

it("takes back the run's doubt about a named edit with edit_flag withdraw, and asks for the edit", async () => {
  const path = "/projects/prj_test/edit-flags";
  mock.state.extra = (req, res) => req.method === "POST" && req.path === path && reply(res, { withdrawn: 1, changeId: "opening", spot: 0 });
  const c = await connect({ taskId: "task-review" });
  try {
    await ok(c, "edit_flag", { withdraw: true, changeId: "opening", spot: 0 });
    const unnamed = await call(c, "edit_flag", { withdraw: true, range: { start: 1, end: 2 } });
    expect([unnamed.isError, textOf(unnamed)]).toEqual([true, expect.stringContaining("Give changeId and spot with withdraw.")]);
    const neither = await call(c, "edit_flag", { changeId: "opening", spot: 0 });
    expect([neither.isError, textOf(neither)]).toEqual([true, expect.stringContaining("Give check, or withdraw")]);
    expect(sent(path).map(req => req.body)).toEqual([{ withdraw: true, changeId: "opening", spot: 0, taskId: "task-review" }]);
  } finally { await c.close(); }
});

describe("audio_sync", () => {
  function envelope(seed: number, length: number) {
    return Array.from({ length }, () => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed / 2 ** 32;
    });
  }
  // A 210 s session recording; a camera that rolled for its last 30 s; a microphone started 2.5 s after the camera.
  const session = envelope(41, 210 * syncRate);
  const camera = session.slice(180 * syncRate);
  const mic = camera.slice(2.5 * syncRate).map((n, i) => 0.1 + n * 0.55 + 0.02 * Math.cos(i));
  const levels: Record<string, number[]> = { session, m1: camera, m2: mic };

  beforeEach(() => {
    mock.state.project.media = [
      { id: "m1", kind: "video", name: "camera.mp4", path: "camera.mp4", duration: 30, hasAudio: true },
      { id: "m2", kind: "audio", name: "mic.wav", path: "mic.wav", duration: 27.5, hasAudio: true },
      { id: "session", kind: "audio", name: "session.wav", path: "session.wav", duration: 210, hasAudio: true },
      { id: "silent", kind: "video", name: "screen.mp4", path: "screen.mp4", duration: 30, hasAudio: false },
    ];
    mock.state.waveform = (mediaId, from, to, points) => ({ mediaId, from, to, peaks: levels[mediaId]!.slice(Math.round(from * syncRate), Math.round(from * syncRate) + points) });
  });
  const windows = (id: string) => mock.requests.filter(r => r.path.endsWith(`/media/${id}/waveform`)).map(r => [Number(r.query.get("from")), Number(r.query.get("to")), Number(r.query.get("points"))]);

  it("measures how long after the reference the secondary starts, in either order", async () => {
    const c = await connect();
    try {
      expect(JSON.parse(textOf(await ok(c, "audio_sync", { referenceId: "m1", secondaryId: "m2" })))).toMatchObject({ secondaryStartRelativeToReference: 2.5, resolutionSeconds: .02 });
      expect(JSON.parse(textOf(await ok(c, "audio_sync", { referenceId: "m2", secondaryId: "m1" }))).secondaryStartRelativeToReference).toBe(-2.5);
      // Each recording is read whole, at one level per 20 ms.
      expect(windows("m1")[0]).toEqual([0, 30, 1500]);
      expect(windows("m2")[0]).toEqual([0, 27.5, 1375]);
    } finally { await c.close(); }
  });

  it("reads a long recording in parts and matches across where they meet", async () => {
    const c = await connect();
    try {
      const match = JSON.parse(textOf(await ok(c, "audio_sync", { referenceId: "session", secondaryId: "m1" })));
      expect(match.secondaryStartRelativeToReference).toBe(180);
      expect(match.matchedWindows).toBeGreaterThanOrEqual(2);
      expect(windows("session")).toEqual([[0, 200, 10000], [200, 210, 500]]);
    } finally { await c.close(); }
  });

  it("keeps the no-match result when a video without an audio track has no matching preview", async () => {
    const path = "/projects/prj_test/media/m1/preview-sync/silent";
    mock.state.extra = (req, res) => req.path === path && reply(res, { match: null });
    const c = await connect();
    try {
      expect(JSON.parse(textOf(await ok(c, "audio_sync", { referenceId: "m1", secondaryId: "silent" }))))
        .toEqual({ matchedWindows: 0, reason: "No unambiguous constant offset from shared audio." });
      expect(sent(path, "GET")).toHaveLength(1);
      expect(windows("silent")).toEqual([]);
    } finally { await c.close(); }
  });

  // A pass judged a screen recording from thirty frames, left it out and made a To do of every quote read off it (2026-11-23).
  describe("words said on the other recording's screen", () => {
    const said: Transcript = { id: "t1", mediaId: "m1", segments: [{ id: "s1", start: 0, end: 30, text: "", words: [
      { text: "Here's", start: 4, end: 4.3 }, { text: "Elon:", start: 4.4, end: 4.8 },
      ...["superintelligence", "has", "arrived,", "welcome", "to", "the", "singularity."].map((text, i) => ({ text, start: 10 + i * .5, end: 10.4 + i * .5 })),
      { text: "Anyway,", start: 20, end: 20.4 }, { text: "moving", start: 20.5, end: 20.9 }, { text: "on.", start: 21, end: 21.3 }] }] };
    // The screen rolled 2.5 s after the camera, and its sound is the mic's: the tweet is up from its 6 s to 12 s.
    const tweet = { start: 6, end: 12, text: "Superintelligence has arrived. Welcome to the singularity.", box: [0.3, 0.4, 0.7, 0.45] };
    beforeEach(() => {
      mock.state.project.media = [...mock.state.project.media, { id: "scr", kind: "video", name: "screen.mp4", path: "screen.mp4", duration: 27.5, width: 3840, height: 2160, hasAudio: true }];
      levels.scr = mic;
      mock.state.transcripts = { m1: said };
      mock.state.extra = (req, res) => req.path === "/projects/prj_test/media/scr/screen-text"
        ? reply(res, { from: 0, to: 27.5, readSeconds: 27.5, done: true, spans: [tweet, { start: 0, end: 27.5, text: "Here's my outline of the talk", box: [0, 0, 0.2, 0.05] }] }) : false;
    });
    afterEach(() => { mock.state.extra = undefined; mock.state.transcripts = {}; delete levels.scr; });

    it("lists where they are, in the speech's seconds and the picture's, whichever is the reference", async () => {
      const c = await connect();
      try {
        const forward = JSON.parse(textOf(await ok(c, "audio_sync", { referenceId: "m1", secondaryId: "scr" })));
        expect(forward.secondaryStartRelativeToReference).toBe(2.5);
        expect(forward.saidOnScreen).toEqual({ speech: "m1", picture: "scr", readings: 1,
          list: [{ from: 10, to: 13.4, pictureAt: [7.5, 10.9], said: "superintelligence has arrived, welcome to the singularity." }] });
        const back = JSON.parse(textOf(await ok(c, "audio_sync", { referenceId: "scr", secondaryId: "m1" })));
        expect(back.saidOnScreen.list).toEqual(forward.saidOnScreen.list);
        expect(mock.requests.some(r => r.path.includes("/preview-sync/"))).toBe(false);
        // Only the screen's text is read, never the camera's.
        expect(mock.requests.filter(r => r.path.endsWith("/screen-text")).map(r => r.path)).toEqual(Array(2).fill("/projects/prj_test/media/scr/screen-text"));
      } finally { await c.close(); }
    });

    it.each([true, false])("estimates sync from a silent camera preview in either order (audio track: %s)", async hasAudio => {
      mock.state.project.media.find(m => m.id === "scr")!.hasAudio = hasAudio;
      levels.scr = Array(mic.length).fill(0);
      const path = "/projects/prj_test/media/m1/preview-sync/scr";
      const read = mock.state.extra!;
      mock.state.extra = (req, res) => req.path === path
        ? reply(res, { match: { offset: 2.5, matchedWindows: 3, support: 0.9, uncertainty: 0.04 } }) : read(req, res);
      const c = await connect();
      try {
        const forward = JSON.parse(textOf(await ok(c, "audio_sync", { referenceId: "m1", secondaryId: "scr" })));
        const back = JSON.parse(textOf(await ok(c, "audio_sync", { referenceId: "scr", secondaryId: "m1" })));
        expect(forward).toMatchObject({ method: "visual", secondaryStartRelativeToReference: 2.5, matchedWindows: 3,
          support: 0.9, uncertaintySeconds: 0.04, note: expect.stringContaining("Display lag") });
        expect(back.secondaryStartRelativeToReference).toBe(-2.5);
        expect(forward.saidOnScreen.list[0].pictureAt).toEqual([7.5, 10.9]);
        expect(back.saidOnScreen).toEqual(forward.saidOnScreen);
        expect(sent(path, "GET")).toHaveLength(2);
        if (!hasAudio) expect(windows("scr")).toEqual([]);
      } finally { await c.close(); }
    });

    it("keeps the unclear audio result if preview matching is unavailable", async () => {
      levels.scr = Array(mic.length).fill(0);
      const c = await connect();
      try {
        const result = JSON.parse(textOf(await ok(c, "audio_sync", { referenceId: "m1", secondaryId: "scr" })));
        expect(result).toMatchObject({ matchedWindows: 0, fit: { kind: "unclear" }, points: [] });
        expect(result.secondaryStartRelativeToReference).toBeUndefined();
        expect(sent("/projects/prj_test/media/m1/preview-sync/scr", "GET")).toHaveLength(1);
      } finally { await c.close(); }
    });

    it("skips preview matching for unrelated sound, two silent videos, an audio file or missing duration", async () => {
      levels.scr = envelope(17, mic.length);
      const c = await connect();
      try {
        await ok(c, "audio_sync", { referenceId: "m1", secondaryId: "scr" });
        await ok(c, "audio_sync", { referenceId: "m2", secondaryId: "silent" });
        levels.scr = Array(mic.length).fill(0);
        await ok(c, "audio_sync", { referenceId: "scr", secondaryId: "silent" });
        delete mock.state.project.media.find(m => m.id === "scr")!.duration;
        await ok(c, "audio_sync", { referenceId: "m1", secondaryId: "scr" });
        expect(mock.requests.some(r => r.path.includes("/preview-sync/"))).toBe(false);
      } finally { await c.close(); }
    });

    it("says how far a screen's text is read, and adds nothing beside a recording with no picture", async () => {
      mock.state.extra = (req, res) => req.path === "/projects/prj_test/media/scr/screen-text"
        ? reply(res, { from: 0, to: 27.5, readSeconds: 8, done: false, spans: [] }) : false;
      const c = await connect();
      try {
        const partial = JSON.parse(textOf(await ok(c, "audio_sync", { referenceId: "m1", secondaryId: "scr" })));
        expect(partial.saidOnScreen).toMatchObject({ readings: 0, list: [], textRead: "8 of 28 s of scr's text read so far: call audio_sync again for the rest" });
        expect(JSON.parse(textOf(await ok(c, "audio_sync", { referenceId: "m1", secondaryId: "m2" }))).saidOnScreen).toBeUndefined();
      } finally { await c.close(); }
    });
  });

  it("says what to do about the same recording twice, an unknown one, and levels that stop short", async () => {
    const c = await connect();
    try {
      const same = await call(c, "audio_sync", { referenceId: "m1", secondaryId: "m1" });
      expect(same.isError).toBe(true);
      expect(textOf(same)).toContain("Choose two different recordings.");
      const unknown = await call(c, "audio_sync", { referenceId: "m1", secondaryId: "m9" });
      expect(unknown.isError).toBe(true);
      expect(textOf(unknown)).toContain("Media m9 is not in this project. Use project_get for media ids.");
      mock.state.waveform = (mediaId, from, to, points) => ({ mediaId, from, to, peaks: levels[mediaId]!.slice(0, mediaId === "m2" ? 1000 : points) });
      const short = await call(c, "audio_sync", { referenceId: "m1", secondaryId: "m2" });
      expect(short.isError).toBe(true);
      expect(textOf(short)).toContain("The waveform of m2 covered 1000 of 1375 samples from 0.0 s.");
    } finally { await c.close(); }
  });
});

describe("timeline_framing", () => {
  const screen = { id: "scr", kind: "video" as const, name: "screen.mp4", path: "screen.mp4", duration: 120, fps: 30, width: 3840, height: 2160 };
  const inset = { scale: 0.3, x: 0.326, y: 0.315, cropLeft: 0.105, cropRight: 0.05, cornerRadius: 0.095 };
  beforeEach(() => {
    // A screen demo cut in two at 10 s, with the camera in the corner over it.
    mock.state.project.media = [...mock.state.project.media, screen];
    const tl = emptyTimeline("prj_test");
    tl.version = "cut";
    tl.tracks[0]!.clips = [makeMediaClip("scr", 0, 10, 0, { id: "s0", volume: 0 }), makeMediaClip("scr", 12, 32, 10, { id: "s1", volume: 0 })];
    tl.tracks.splice(1, 0, { id: "v2", kind: "video", name: "Camera", muted: false, hidden: false,
      clips: [makeMediaClip("m1", 0, 30, 0, { id: "cam", transform: inset as MediaClip["transform"] })] });
    mock.state.timeline = tl;
    mock.state.extra = (req, res) => {
      if (req.method === "POST" && req.path === "/projects/prj_test/timeline-pictures") {
        const times = (req.body as { times: number[] }).times;
        return reply(res, { pictures: times.map(time => ({ time, jpeg: "/9j/4A==" })) });
      }
      if (req.method === "GET" && req.path === "/projects/prj_test/media/scr/screen-text") return reply(res, { from: 0, to: 1, readSeconds: 1, done: true, spans: [
        { start: 0, end: 30, text: "Pass@1 vs. cost per task", box: [0.3, 0.3, 0.5, 0.32] },
        { start: 0, end: 30, text: "Claude Fable 5", box: [0.62, 0.62, 0.68, 0.635] },
        { start: 0, end: 30, text: "GPT-6 Sol max", box: [0.72, 0.62, 0.78, 0.635] },
        { start: 0, end: 30, text: "A sentence whose end runs under the inset", box: [0.4, 0.6, 0.76, 0.615] },
        { start: 0, end: 30, text: "Recycle Bin", box: [0.0, 0.04, 0.03, 0.05] }] });
      return false;
    };
  });
  afterEach(() => { mock.state.extra = undefined; });
  const proposed = () => sent("/projects/prj_test/changes").map(r => r.body as { ops: Array<{ op: string; clipId: string; patch: { transform: Record<string, number>; keyframes: unknown[] } }> });
  const framings = [{ at: 0, show: [25, 20, 70, 70], within: [20, 5, 90, 95] }, { at: 9.5, show: [30, 28, 52, 40] }];

  it("saves a framing-only proposal once, with or without an empty ops list", async () => {
    const c = await connect();
    try {
      const first = { mediaId: "scr", framings: [framings[0]], to: 10 };
      const second = { mediaId: "scr", framings: [{ at: 10, show: [10, 10, 60, 60] }] };
      const edit = { description: "Zoomed in on the chart", reason: "Make the labels readable.", intent: "suggestion" };
      await ok(c, "timeline_get");
      await ok(c, "timeline_propose", { ...edit, framing: [first, second] });
      expect(proposed()).toMatchObject([{ fromVersion: "cut", intent: "suggestion",
        ops: [{ op: "updateClip", clipId: "s0" }, { op: "updateClip", clipId: "s1" }] }]);
      expect(proposed()[0]).not.toHaveProperty("timeline");
      await ok(c, "timeline_propose", { ...edit, ops: [], framing: first });
      expect(proposed()[1]!.ops).toMatchObject([{ op: "updateClip", clipId: "s0" }]);
    } finally { await c.close(); }
  });

  it("leaves the timeline alone if any framing fails or the proposal is empty", async () => {
    mock.state.timeline!.tracks = mock.state.timeline!.tracks.filter(t => t.id !== "v2");
    const original = structuredClone(mock.state.timeline);
    const c = await connect();
    try {
      const edit = { description: "Reframed the demo", reason: "Keep the menu in view." };
      const first = { mediaId: "scr", framings: [framings[0]], to: 10 };
      const invalid = { mediaId: "scr", framings: [{ at: 32, show: [15, 25, 65, 75] }] };
      const emptySide = { mediaId: "scr", framings: [{ at: 10, show: [35, 5, 65, 85], align: "left" }] };
      await ok(c, "timeline_get");
      for (const args of [{ ops: [] }, { framing: [] }, { framing: first, ops: [], range: { start: 0, end: 10 } }]) {
        expect((await call(c, "timeline_propose", { ...edit, ...args })).isError).toBe(true);
      }
      expect(textOf(await call(c, "timeline_propose", { ...edit, framing: [first, invalid] }))).toContain("doesn't play there");
      expect(textOf(await call(c, "timeline_propose", { ...edit, framing: emptySide }))).toContain("withoutVisual");
      expect(proposed()).toEqual([]);
      expect(mock.state.timeline).toEqual(original);
    } finally { await c.close(); }
  });

  it("previews and saves the same opening move when given a duration, and starts settled otherwise", async () => {
    mock.state.timeline!.tracks = mock.state.timeline!.tracks.filter(t => t.id !== "v2");
    const c = await connect();
    try {
      await ok(c, "timeline_get");
      const opening = { at: 0, show: [24, 0, 100, 76] };
      const preview = async (over?: number) => {
        const result = await ok(c, "timeline_framing", { mediaId: "scr", framings: [{ ...opening, over }], preview: true });
        return JSON.parse(textOf(result).split("\n")[0]!).framings[0];
      };
      expect(await preview()).toMatchObject({ arrives: "cut", settles: 0 });
      expect(await preview(0)).toMatchObject({ arrives: "cut", settles: 0 });
      expect(await preview(0.75)).toMatchObject({ arrives: "move", settles: 0.75 });
      expect(proposed()).toHaveLength(0);
      const pictures = sent("/projects/prj_test/timeline-pictures").at(-1)!.body as { ops: unknown[] };
      await ok(c, "timeline_framing", { mediaId: "scr", framings: [{ ...opening, over: 0.75 }], reason: "Move in as the video opens." });
      const { ops } = proposed()[0]!;
      expect(ops).toEqual(pictures.ops);
      expect(ops[0]!.patch.keyframes).toMatchObject([{ time: 0 }, { time: 0.75 }]);
    } finally { await c.close(); }
  });

  it("fills the video around each area, moves between them across the cut, and reports each frame with its picture", async () => {
    const c = await connect();
    try {
      await ok(c, "timeline_get");
      const result = await ok(c, "timeline_framing", { mediaId: "scr", framings, reason: "The chart is what the narration is about." });
      const { ops } = proposed()[0]!;
      expect(ops.map(o => [o.op, o.clipId])).toEqual([["updateClip", "s0"], ["updateClip", "s1"]]);
      // Each clip is cropped to the canvas's shape or larger, so the picture covers the video.
      for (const { patch } of ops) {
        const t = patch.transform;
        expect(t.scale).toBeGreaterThanOrEqual(1);
        expect((1 - t.cropLeft! - t.cropRight!) / (1 - t.cropTop! - t.cropBottom!)).toBeGreaterThan(0.99);
      }
      expect(ops[0]!.patch.keyframes).toHaveLength(2);
      expect(ops[1]!.patch.keyframes).toHaveLength(2);
      const report = JSON.parse(result.content.filter(x => x.type === "text").map(x => (x as { text: string }).text).find(t => t.includes('"framings"'))!);
      expect(report).toMatchObject({ mediaId: "scr", clips: 2, video: "1920x1080", textUnderCover: [0] });
      expect(report.framings[0]).toMatchObject({ at: 0, arrives: "cut", holds: 9.5, covers: [[expect.any(Number), expect.any(Number), expect.any(Number), expect.any(Number)]] });
      expect(report.framings[0].hidden).toBeUndefined();
      expect(report.framings[0].beyondWithin).toBeUndefined();
      // The chart's title is in the area shown; the label under the inset is named; the desktop's text is neither.
      expect(report.framings[0].text.lines).toBe(3);
      expect(report.framings[0].text.underCover).toEqual(["GPT-6 Sol max", "A sentence whose end runs under the inset"]);
      // The one corner where the camera would sit on none of the frame's text.
      expect(report.framings[0].text.cornersClearOfText).toEqual(["top-right"]);
      expect(report.framings[1]).toMatchObject({ arrives: "move", settles: 10.5, holds: 19.5 });
      expect(report.framings[1].zoom).toBeGreaterThan(2.5);
      expect(report.framings[1].text).toMatchObject({ lines: 1, smallest: expect.any(Number) });
      expect(result.content.filter(x => x.type === "image")).toHaveLength(2);
      const pictures = sent("/projects/prj_test/timeline-pictures")[0]!.body as { version: string; ops: unknown[]; times: number[] };
      expect(pictures.version).toBe("cut");
      expect(pictures.ops).toHaveLength(2);
      expect(pictures.times).toEqual([0.1, 10.6]);
    } finally { await c.close(); }
  });

  it("shows a preview without saving, and names a framing that falls where the recording doesn't play", async () => {
    const c = await connect();
    try {
      await ok(c, "timeline_get");
      const result = await ok(c, "timeline_framing", { mediaId: "scr", framings, preview: true });
      expect(sent("/projects/prj_test/changes")).toHaveLength(0);
      expect(textOf(result)).toContain('"preview":true,"saved":false');
      expect(result.content.filter(x => x.type === "image")).toHaveLength(2);
      // Moved to the corner the text leaves free, the camera covers no line, and its clip is part of the edit.
      const moved = await ok(c, "timeline_framing", { mediaId: "scr", framings: [{ ...framings[0], inset: "top-right" }], preview: true });
      const there = JSON.parse(textOf(moved).split("\n")[0]!);
      expect(there).toMatchObject({ insetClips: 1 });
      expect(there.textUnderCover).toBeUndefined();
      expect(there.framings[0].text.underCover).toBeUndefined();
      expect((sent("/projects/prj_test/timeline-pictures").at(-1)!.body as { ops: Array<{ clipId: string }> }).ops.map(o => o.clipId)).toEqual(["s0", "s1", "cam"]);
      // Asked to keep clear of text, the camera goes to that corner by itself, and comes home once nothing is under it there.
      const cleared = JSON.parse(textOf(await ok(c, "timeline_framing", { mediaId: "scr", preview: true,
        framings: [{ ...framings[0], inset: "clear" }, { at: 9.5, show: [30, 28, 52, 40], inset: "clear" }] })).split("\n")[0]!);
      expect(cleared.framings.map((f: { inset: string }) => f.inset)).toEqual(["top-right", "bottom-right"]);
      expect(cleared.textUnderCover).toBeUndefined();
      expect(cleared.insetClips).toBe(1);
      const refused = await call(c, "timeline_framing", { mediaId: "scr", framings: [{ at: 45, show: [0, 0, 50, 50] }], preview: true });
      expect(refused.isError).toBe(true);
      expect(textOf(refused)).toContain("framings[0].at 45 s: scr doesn't play there");
    } finally { await c.close(); }
  });

  it("flags a glide that crosses a screen change in picture-cuts", async () => {
    const others = mock.state.extra!;
    mock.state.extra = (req, res) => {
      if (req.method === "GET" && req.path === "/projects/prj_test/media/scr/picture-cuts") {
        // A screen change inside the 9.5..10.5 s move (source time 12.1 s on clip s1 at timeline 10.1 s).
        return reply(res, { from: 0, to: 120, readSeconds: 120, done: true, cuts: [{ at: 12.1, cells: Buffer.alloc(288, 0xff).toString("base64") }] });
      }
      return others(req, res);
    };
    const c = await connect();
    try {
      await ok(c, "timeline_get");
      const preview = JSON.parse(textOf(await ok(c, "timeline_framing", { mediaId: "scr", framings, preview: true })).split("\n")[0]!);
      expect(preview.movesAcrossScreenChange).toEqual([1]);
      expect(preview.framings[1]).toMatchObject({ screenChanged: true, screenChangeAt: 10.1 });
      // Switching that framing to a straight cut (over: 0) clears the flag.
      const cut = JSON.parse(textOf(await ok(c, "timeline_framing", {
        mediaId: "scr", preview: true,
        framings: [framings[0], { ...framings[1], at: 10.1, over: 0 }],
      })).split("\n")[0]!);
      expect(cut.movesAcrossScreenChange).toBeUndefined();
      expect(cut.framings[1].screenChanged).toBeUndefined();
    } finally { await c.close(); }
  });

  it("keeps each shot's last saved picture through unrelated saves, sheet retries and unsaved previews", async () => {
    const c = await connect();
    const prior = mock.state.extra!;
    let save = 0;
    mock.state.extra = (req, res) => {
      if (req.path.endsWith("/contact-sheet")) return reply(res, { state: "ready", windows: [
        { clock: "timeline", id: "survey", range: { start: 0, end: 20 }, timestamps: [2, 5, 10, 14], columns: 2, jpeg: "eA==" },
      ] });
      if (req.method === "POST" && req.path.endsWith("/changes")) {
        const toVersion = `edit${++save}`;
        return reply(res, { change: { id: toVersion, state: "approved", fromVersion: "cut", toVersion, ranges: [] } });
      }
      return prior(req, res);
    };
    const frame = (clipId: string) => ok(c, "timeline_propose", {
      description: "Frame the chart", reason: "Keep the labels clear.",
      ops: [{ op: "updateClip", clipId, patch: { transform: { scale: 1.1 } } }],
    });
    try {
      const sheet = await ok(c, "frame_contact_sheet_batch", { windows: [{ version: "survey", from: 0, to: 20 }] });
      const batchId = JSON.parse((sheet.content[0] as { text: string }).text).batchId;
      await ok(c, "timeline_frame", { version: "closer", times: [5] });
      await ok(c, "frame_contact_sheet_batch", { batchId, cursor: 0 });
      await ok(c, "timeline_frame", { version: "draft-base", times: [2, 5], ops: [{ op: "removeClip", clipId: "cam" }] });
      await frame("s1");
      await frame("s0");
      await frame("s0");
      expect(proposed()).toMatchObject([
        { framingReads: [{ version: "survey", times: [10, 14] }] },
        { framingReads: [{ version: "survey", times: [2] }, { version: "closer", times: [5] }] },
        { framingReads: [{ version: "edit2", times: [2, 5] }] },
      ]);
    } finally { await c.close(); }
  });

  it("frames into a split-screen canvas region and reports the region in percent", async () => {
    const c = await connect();
    try {
      await ok(c, "timeline_get");
      const result = await ok(c, "timeline_framing", {
        mediaId: "scr",
        framings: [{ at: 0, show: [20, 10, 80, 90], region: [0, 0, 66.7, 100], over: 0 }],
        preview: true,
      });
      const report = JSON.parse(textOf(result).split("\n")[0]!);
      expect(report.framings[0].region).toEqual([0, 0, 66.7, 100]);
      const pictures = sent("/projects/prj_test/timeline-pictures").at(-1)!.body as { ops: Array<{ patch: { mask?: { shape: string; width: number } } }> };
      expect(pictures.ops[0]!.patch.mask?.shape).toBe("rect");
      expect(pictures.ops[0]!.patch.mask?.width).toBeCloseTo(0.6672, 3);
    } finally { await c.close(); }
  });

  it("shifts a subject smoothly to one half via align while keeping the frame edge-to-edge", async () => {
    const c = await connect();
    try {
      await ok(c, "timeline_get");
      // Align left on scr (clear of the bottom-right camera inset): crops from the right so subject sits in the left half.
      const leftRes = await ok(c, "timeline_framing", {
        mediaId: "scr",
        framings: [{ at: 0, show: [35, 5, 65, 85], align: "left", over: 0 }],
        preview: true,
      });
      const leftReport = JSON.parse(textOf(leftRes).split("\n")[0]!);
      const [ll, lt, lr] = leftReport.framings[0].frame as [number, number, number, number];
      expect(ll).toBeGreaterThan(15);
      expect(lr).toBeGreaterThan(95);
      expect(lt).toBeLessThanOrEqual(5.5);
      expect((50 - ll) / (lr - ll)).toBeLessThan(0.4);

      // Align right on cam (top track, no cover): crops from the left so subject sits in the right half.
      const rightRes = await ok(c, "timeline_framing", {
        mediaId: "m1",
        framings: [{ at: 0, show: [35, 5, 65, 85], align: "right", over: 0 }],
        preview: true,
      });
      const rightReport = JSON.parse(textOf(rightRes).split("\n")[0]!);
      const [rl, rt, rr] = rightReport.framings[0].frame as [number, number, number, number];
      expect(rl).toBeLessThan(5);
      expect(rr).toBeLessThan(85);
      expect(rt).toBeLessThanOrEqual(5.5);
      expect((50 - rl) / (rr - rl)).toBeGreaterThan(0.6);
    } finally { await c.close(); }
  });

  it("can place a shoulder graphic across a straight cut without changing either camera shot", async () => {
    mock.state.project.media.push({ id: "card", kind: "graphic", name: "Card.mov", path: "card.mov",
      duration: 6, width: 1920, height: 1080, hasAlpha: true, hasAudio: false });
    mock.state.timeline.tracks = [
      { id: "v1", kind: "video", name: "Camera", muted: false, hidden: false, clips: [
        makeMediaClip("m1", 0, 10, 0, { id: "first", volume: 0 }),
        makeMediaClip("m1", 12, 22, 10, { id: "second", volume: 0 }),
      ] },
      { id: "v2", kind: "video", name: "Graphics", muted: false, hidden: false, clips: [] },
    ];
    const c = await connect();
    try {
      await ok(c, "timeline_get");
      await ok(c, "timeline_propose", {
        description: "Show the card over the speaker’s shoulder", reason: "The card fits beside the speaker.",
        ops: [{ op: "addClip", trackId: "v2", clip: makeMediaClip("card", 0, 6, 7, { id: "overlay", volume: 0 }) }],
      });
      expect(proposed()).toMatchObject([{ ops: [{ op: "addClip", trackId: "v2", clip: { id: "overlay" } }] }]);
    } finally { await c.close(); }
  });

  it("keeps the visual's identity when its supporting camera plan becomes ordinary timeline ops", async () => {
    const c = await connect();
    try {
      mock.state.timeline.tracks = [
        { id: "v1", kind: "video", name: "Camera", muted: false, hidden: false,
          clips: [makeMediaClip("m1", 0, 30, 0, { id: "speaker", volume: 0 })] },
      ];
      await ok(c, "timeline_get");
      await ok(c, "timeline_propose", {
        description: "Show the demo beside the speaker", reason: "Keep both in view.",
        ops: [
          { op: "addTrack", track: { id: "visuals", kind: "video", name: "Inserts", muted: false, hidden: false, clips: [] } },
          { op: "addClip", trackId: "visuals", clip: { kind: "media", id: "demo", mediaId: "scr", timelineIn: 5, sourceIn: 0, sourceOut: 5, volume: 0 } },
        ],
        framing: { mediaId: "m1", trackId: "v1", framings: [
          { at: 4.5, show: [35, 5, 65, 85], align: "left", over: 0.5 },
          { at: 10, show: [0, 0, 100, 100], over: 0.5 },
        ], to: 10.5 },
      });
      expect(proposed()).toMatchObject([{ framedVisualId: "demo" }]);
      expect(proposed()[0]!.ops.some(op => op.op === "updateClip")).toBe(true);
    } finally { await c.close(); }
  });

  it("refuses saving an empty side-shift via timeline_framing ahead of graphics, and bundles graphic + framing atomically in timeline_propose", async () => {
    mock.state.project.media.push(
      { id: "gfx_rumor", kind: "graphic", name: "Rumor.png", path: "gfx_rumor.png", duration: 9, width: 1920, height: 1080, hasAlpha: true, hasAudio: false },
      { id: "gfx_reply", kind: "graphic", name: "Reply.png", path: "gfx_reply.png", duration: 4, width: 1920, height: 1080, hasAlpha: true, hasAudio: false },
      { id: "gfx_cirg", kind: "graphic", name: "CIRG.mov", path: "gfx_cirg.mov", duration: 10, width: 1920, height: 1080, hasAlpha: true, hasAudio: false },
    );
    // Clean single camera track so no opaque inset sits over m1.
    mock.state.timeline.tracks = [
      { id: "v1", kind: "video", name: "Camera", muted: false, hidden: false, clips: [
        makeMediaClip("m1", 0, 40, 0, { id: "cam_1", volume: 0 }),
      ] },
    ];
    let savedBody: Record<string, unknown> | undefined;
    const others = mock.state.extra!;
    mock.state.extra = (req, res) => {
      if (req.method === "POST" && req.path === "/projects/prj_test/changes") {
        savedBody = req.body as Record<string, unknown>;
      }
      return others(req, res);
    };
    const c = await connect();
    try {
      await ok(c, "timeline_get");

      // 1. Standalone timeline_framing refuses saving an empty side-shift when no graphic is placed yet.
      const refused = await call(c, "timeline_framing", {
        mediaId: "m1",
        trackId: "v1",
        framings: [
          { at: 4, show: [35, 5, 65, 85], align: "left", over: 0.75 },
          { at: 26, show: [0, 0, 100, 100], over: 0.75 },
        ],
        to: 27,
        reason: "Make room for upcoming graphics.",
      });
      expect(refused.isError).toBe(true);
      expect(textOf(refused)).toContain("graphic_render");
      expect(textOf(refused)).toContain("timeline_propose");
      expect(savedBody).toBeUndefined();

      // 2. timeline_propose with framing ALSO refuses when part of the side-shifted hold has a >= 2s uncovered gap
      //    (e.g., shifting at 4 s when the only placed graphic starts at 16 s — the exact 12 s empty-zoom bug).
      const partialRefused = await call(c, "timeline_propose", {
        description: "Show CIRG beside you",
        reason: "Keep your face clear while viewers read CIRG.",
        ops: [
          { op: "addTrack", track: { id: "visuals", kind: "video", name: "Graphics", muted: false, hidden: false, clips: [] } },
          { op: "addClip", trackId: "visuals", clip: { kind: "media", id: "c_cirg", mediaId: "gfx_cirg", timelineIn: 16, sourceIn: 0, sourceOut: 10, volume: 0 } },
        ],
        framing: {
          mediaId: "m1",
          trackId: "v1",
          framings: [
            { at: 4, show: [35, 5, 65, 85], align: "left", over: 0.75 },
            { at: 26, show: [0, 0, 100, 100], over: 0.75 },
          ],
          to: 27,
        },
        timelineEdits: [{ kind: "graphic", label: "CIRG", range: { start: 16, end: 26 }, reason: "Shows the CIRG card." }],
      });
      expect(partialRefused.isError).toBe(true);
      expect(textOf(partialRefused)).toContain("4.75–16.00 s");
      expect(savedBody).toBeUndefined();

      // 3. Bundling the entire back-to-back cluster (Rumor -> Reply -> CIRG) with one shared left-shift hold
      //    succeeds in a SINGLE atomic timeline_propose save with zero empty zoom and zero bounce.
      const bundled = await ok(c, "timeline_propose", {
        description: "Show Rumor, Reply, and CIRG beside you",
        reason: "Keep your face clear beside the three consecutive graphics.",
        ops: [
          { op: "addTrack", track: { id: "visuals", kind: "video", name: "Graphics", muted: false, hidden: false, clips: [] } },
          { op: "addClip", trackId: "visuals", clip: { kind: "media", id: "c_rumor", mediaId: "gfx_rumor", timelineIn: 4.5, sourceIn: 0, sourceOut: 7.5, volume: 0 } },
          { op: "addClip", trackId: "visuals", clip: { kind: "media", id: "c_reply", mediaId: "gfx_reply", timelineIn: 12.1, sourceIn: 0, sourceOut: 3.8, volume: 0 } },
          { op: "addClip", trackId: "visuals", clip: { kind: "media", id: "c_cirg", mediaId: "gfx_cirg", timelineIn: 16, sourceIn: 0, sourceOut: 10, volume: 0 } },
        ],
        framing: {
          mediaId: "m1",
          trackId: "v1",
          framings: [
            { at: 4, show: [35, 5, 65, 85], align: "left", over: 0.75, ease: [0.3, 0, 0.2, 1] },
            { at: 26, show: [0, 0, 100, 100], over: 0.75, ease: [0.3, 0, 0.2, 1] },
          ],
          to: 27,
        },
        timelineEdits: [
          { kind: "graphic", label: "Rumor", range: { start: 4.5, end: 12 }, reason: "Shows the rumor card." },
          { kind: "graphic", label: "Reply", range: { start: 12.1, end: 15.9 }, reason: "Shows the reply card." },
          { kind: "graphic", label: "CIRG", range: { start: 16, end: 26 }, reason: "Shows the CIRG card." },
        ],
      });
      expect(bundled.isError).toBeFalsy();
      expect(savedBody).not.toHaveProperty("framedVisualId"); // A shared move has no single owner.
      expect(savedBody!.timelineEdits).toMatchObject([{ kind: "graphic" }, { kind: "graphic" }, { kind: "graphic" }]);
      const submittedOps = savedBody!.ops as Array<{ op: string }>;
      expect(submittedOps.some(o => o.op === "addClip")).toBe(true);
      expect(submittedOps.some(o => o.op === "updateClip")).toBe(true);

      // 4. Explicit escape hatch withoutVisual: true still allows standalone empty side-shift when requested.
      savedBody = undefined;
      await ok(c, "timeline_get");
      const explicit = await ok(c, "timeline_framing", {
        mediaId: "m1",
        trackId: "v1",
        framings: [{ at: 30, show: [35, 5, 65, 85], align: "left", over: 0.75 }],
        to: 35,
        withoutVisual: true,
        reason: "Editor asked to sit on the left with open studio space on the right.",
      });
      expect(explicit.isError).toBeFalsy();
      expect(savedBody).toBeDefined();
    } finally { await c.close(); }
  });

  it("skips video-only beside picture reads for still image overlays", async () => {
    mock.state.project.media.push({ id: "photo", kind: "image", name: "photo.jpg", path: "photo.jpg", width: 1200, height: 800, hasAudio: false });
    const others = mock.state.extra!;
    const photoReads: string[] = [];
    mock.state.extra = (req, res) => {
      if (req.method === "GET" && /^\/projects\/prj_test\/media\/photo\/(screen-text|screen-motion|picture-cuts|faces)$/.test(req.path)) {
        photoReads.push(req.path);
        return reply(res, { error: "no_picture", message: "Only a video has a picture to read." }, 400);
      }
      return others(req, res);
    };
    const c = await connect();
    try {
      await ok(c, "timeline_get");
      const result = JSON.parse(textOf(await ok(c, "timeline_propose", {
        description: "Place a framed still photo over the video.",
        reason: "Highlight the photo beside the narration.",
        ops: [
          { op: "addTrack", track: { id: "v_photo", kind: "video", name: "Photo", muted: false, hidden: false, clips: [] } },
          { op: "addClip", trackId: "v_photo", clip: {
            kind: "media", id: "photo_clip", mediaId: "photo", sourceIn: 0, sourceOut: 4, timelineIn: 2,
            transform: { x: 0, y: 0, scale: 1.2, rotation: 0, cropLeft: 0, cropRight: 0, cropTop: 0, cropBottom: 0 },
          } },
        ],
      })).split("\n")[0]!);
      expect(result.framed?.some((f: { mediaId: string }) => f.mediaId === "photo")).toBe(true);
      expect(photoReads).toEqual([]);
    } finally { await c.close(); }
  });

  it("saves a stretch as one edit in the agent's words, and a second framing of it as that edit revised", async () => {
    let saves = 0;
    const others = mock.state.extra!;
    // An engine that applies what was asked for, as it does for a request the editor made.
    mock.state.extra = (req, res) => {
      if (req.method !== "POST" || req.path !== "/projects/prj_test/changes") return others(req, res);
      const body = req.body as { ops: Parameters<typeof applyOps>[1]; description: string; timelineEdits?: unknown };
      const after = { ...applyOps(mock.state.timeline!, body.ops), version: `framed${++saves}` };
      mock.state.timeline = after;
      return reply(res, { change: { id: `chg_framed${saves}`, projectId: "prj_test", fromVersion: "cut", toVersion: after.version, description: body.description,
        author: { type: "agent", name: "mock" }, noteIds: [], ranges: [], state: "approved", renders: [], timelineEdits: body.timelineEdits }, timeline: after });
    };
    const c = await connect({ taskId: "task-framing" });
    try {
      await ok(c, "timeline_get");
      const edits = () => sent("/projects/prj_test/changes").map(r => (r.body as { timelineEdits?: unknown[] }).timelineEdits);
      await ok(c, "timeline_framing", { intent: "requested", mediaId: "scr", framings, description: "Framed the chart", reason: "The chart is what the narration is about." });
      expect(edits()[0]).toEqual([{ label: "Framed the chart", range: { start: 0, end: 30 }, reason: "The chart is what the narration is about." }]);
      // Having seen it, the agent frames the same stretch wider: the editor's list keeps one row for it.
      await ok(c, "timeline_framing", { intent: "requested", mediaId: "scr", framings: [{ at: 0, show: [20, 10, 80, 80] }], description: "Widened the chart", reason: "The axis labels were cut off." });
      expect(edits()[1]).toEqual([{ label: "Widened the chart", range: { start: 0, end: 30 }, reason: "The axis labels were cut off.", replaces: { changeId: "chg_framed1", spot: 0 } }]);
      // A framing of part of it is an edit of its own, and one of the whole stretch after that revises the whole stretch's row.
      await ok(c, "timeline_framing", { intent: "requested", mediaId: "scr", framings: [{ at: 12, show: [30, 30, 50, 50] }], to: 20, description: "Pushed in on the title", reason: "He reads the title aloud." });
      expect(edits()[2]).toEqual([{ label: "Pushed in on the title", range: { start: 12, end: 20 }, reason: "He reads the title aloud." }]);
      await ok(c, "timeline_framing", { intent: "requested", mediaId: "scr", framings: [{ at: 0, show: [20, 10, 80, 80] }], description: "Held the wide chart", reason: "The push-in hid the legend." });
      expect((edits()[3] as Array<{ replaces?: unknown }>)[0]!.replaces).toEqual({ changeId: "chg_framed2", spot: 0 });
      // The editor undid that edit meanwhile, so the engine won't revise it: the framing is saved as an edit of its own.
      const applying = mock.state.extra!;
      mock.state.extra = (req, res) => req.method === "POST" && req.path === "/projects/prj_test/changes" && (req.body as { timelineEdits?: Array<{ replaces?: unknown }> }).timelineEdits?.[0]?.replaces
        ? reply(res, { error: { code: "invalid_replacement", message: "Choose an individual edit in this thread to revise." } }, 400) : applying(req, res);
      await ok(c, "timeline_framing", { intent: "requested", mediaId: "scr", framings: [{ at: 0, show: [10, 10, 90, 90] }], description: "Showed the whole chart", reason: "He compares both ends." });
      expect(edits().slice(4).map(list => (list as Array<{ replaces?: unknown }>)[0]!.replaces)).toEqual([{ changeId: "chg_framed4", spot: 0 }, undefined]);
      // A demo layout over the same footage is a separate decision, even if it covers an earlier zoom.
      await ok(c, "timeline_framing", { intent: "requested", reviewGroup: "demo", mediaId: "scr", framings,
        description: "Frame the example", reason: "The presenter has room to point to it." });
      expect(sent("/projects/prj_test/changes").at(-1)!.body).toMatchObject({ reviewGroup: "demo" });
      expect(edits().slice(6)).toHaveLength(1);
      expect(edits()[6]![0]).not.toHaveProperty("replaces");
    } finally { await c.close(); }
  });

  it("says where an edit leaves a picture on screen for a few frames between two others", async () => {
    const c = await connect();
    try {
      await ok(c, "timeline_get");
      const tight = { scale: 1.18, x: 0, y: -0.06 };
      const camera = (id: string, from: number, to: number, at: number, transform?: object) =>
        ({ op: "addClip", trackId: "v3", clip: { id, kind: "media", mediaId: "m1", sourceIn: from, sourceOut: to, timelineIn: at, volume: 0, ...(transform && { transform }) } });
      // The wide camera ends four frames before the punch-in, so the screen and inset show through for 0.13 s.
      const result = JSON.parse(textOf(await ok(c, "timeline_propose", { ops: [{ op: "addTrack", track: { id: "v3", kind: "video", name: "Full camera", clips: [] } },
        camera("wide", 0, 9.87, 0), camera("punch", 10, 30, 10, tight)], description: "Punched in on the camera", reason: "He makes the main point here." })).split("\n")[0]!);
      expect(result.briefPictures).toEqual([{ from: 9.87, to: 10, seconds: 0.13, shows: ["cam", "s0"], before: ["wide"], after: ["punch"] }]);
      expect(result.briefNext).toContain("run the shot before or after over it");
      expect(result.metCut).toBeUndefined();
    } finally { await c.close(); }
  });

  it("reports a brief A-roll flash when fading out of one full-screen graphic and straight into another", async () => {
    mock.state.project.media = [
      ...mock.state.project.media,
      { id: "g1", kind: "graphic", name: "Card 1.mov", path: "g1.mov", duration: 5, width: 1920, height: 1080, hasAudio: false, hasAlpha: true, graphic: { source: "graphics/g1/index.html", fullFrame: true } },
      { id: "g2", kind: "graphic", name: "Card 2.mov", path: "g2.mov", duration: 5, width: 1920, height: 1080, hasAudio: false, hasAlpha: true, graphic: { source: "graphics/g2/index.html", fullFrame: true } },
    ];
    const c = await connect();
    try {
      await ok(c, "timeline_get");
      const result = JSON.parse(textOf(await ok(c, "timeline_propose", {
        ops: [
          { op: "addTrack", track: { id: "v3", kind: "video", name: "Graphics", clips: [] } },
          { op: "addClip", trackId: "v3", clip: { id: "gfx1", kind: "media", mediaId: "g1", sourceIn: 0, sourceOut: 4, timelineIn: 2, videoFadeOut: 0.3, volume: 0 } },
          { op: "addClip", trackId: "v3", clip: { id: "gfx2", kind: "media", mediaId: "g2", sourceIn: 0, sourceOut: 4, timelineIn: 6.4, videoFadeIn: 0.3, volume: 0 } },
        ],
        description: "Added two full-screen graphics",
        reason: "Visualizes the two steps.",
      })).split("\n")[0]!);
      expect(result.briefPictures).toEqual([
        { from: 6, to: 6.4, seconds: 0.4, shows: ["cam", "s0"], before: ["gfx1"], after: ["gfx2"], throughFade: true },
      ]);
      expect(result.briefNext).toContain("reveals the picture beneath");
      expect(result.clearanceNext).toBeUndefined();
      expect(result.metCut).toBeUndefined();
    } finally { await c.close(); }
  });

  it("identifies a built-in fade between separately saved overlays and clears it after a direct switch", async () => {
    mock.state.project.media = [...mock.state.project.media];
    for (const id of ["chart", "panel"]) mock.state.project.media.push({
      id, kind: "graphic", name: id, path: id + ".mov", duration: 5, width: 1920, height: 1080, hasAudio: false, hasAlpha: true,
      graphic: { source: id + ".html", opaqueShare: 0.3, ...(id === "chart" && { fadesOut: true }) },
    });
    const c = await connect();
    const save = async (ops: object[]) => JSON.parse(textOf(await ok(c, "timeline_propose", {
      ops, fromVersion: mock.state.timeline!.version, description: "Illustrate the comparison", reason: "Show each source on its cue.",
    })).split("\n")[0]!);
    try {
      await ok(c, "timeline_get");
      await save([
        { op: "addTrack", track: { id: "v3", kind: "video", name: "Cards", clips: [] } },
        { op: "addClip", trackId: "v3", clip: { id: "first", kind: "media", mediaId: "chart", sourceIn: 0, sourceOut: 5, timelineIn: 2, volume: 0 } },
      ]);
      const result = await save([
        { op: "addClip", trackId: "v3", clip: { id: "next", kind: "media", mediaId: "panel", sourceIn: 0, sourceOut: 5, timelineIn: 7, volume: 0 } },
      ]);
      expect(result.briefPictures).toEqual([
        { from: 7, to: 7, seconds: 0, shows: ["cam", "s0"], before: ["first"], after: ["next"], throughFade: true },
      ]);
      expect(result.briefNext).toContain("zero gap");
      expect(result.metCut).toBeUndefined();
      const direct = await save([
        { op: "updateClip", clipId: "first", patch: { sourceOut: 4 } },
        { op: "updateClip", clipId: "next", patch: { timelineIn: 6 } },
      ]);
      expect(direct.briefPictures).toBeUndefined();
    } finally { await c.close(); }
  });

  it("reports returnFraming on timeline_propose and in dialogue_check_repeats when full-screen B-roll ends right before a camera zoom, and respects returnFramingUnder", async () => {
    mock.state.project.media = [
      ...mock.state.project.media,
      { id: "g_full", kind: "graphic", name: "Full B-roll.mp4", path: "g_full.mp4", duration: 6, width: 1920, height: 1080, hasAudio: false, hasAlpha: false, graphic: { source: "graphics/g_full/index.html", fullFrame: true } },
    ];
    mock.state.timeline = {
      ...mock.state.timeline,
      version: "v_ret",
      tracks: [
        {
          id: "v1", kind: "video", name: "Camera", muted: false, hidden: false,
          clips: [
            { id: "cam1", kind: "media", mediaId: "m1", sourceIn: 0, sourceOut: 12.4, timelineIn: 0, volume: 1, opacity: 1, enabled: true, speed: 1, audioFadeIn: 0, audioFadeOut: 0, videoFadeIn: 0, videoFadeOut: 0 },
            { id: "cam2", kind: "media", mediaId: "m1", sourceIn: 14, sourceOut: 24, timelineIn: 12.4, volume: 1, opacity: 1, enabled: true, speed: 1, audioFadeIn: 0, audioFadeOut: 0, videoFadeIn: 0, videoFadeOut: 0,
              transform: { x: 0, y: 0, scale: 1.15, rotation: 0, cropLeft: 0, cropRight: 0, cropTop: 0, cropBottom: 0 } },
          ],
        },
      ],
    };
    const audits: Array<{ pictures?: { findings: Array<{ kind: string; id: string }> } }> = [];
    const prevExtra = mock.state.extra;
    mock.state.extra = (req, res) => {
      if (req.method === "POST" && req.path.endsWith("/repeat-audit")) {
        const body = req.body as { version: string; pictures?: { findings: Array<{ kind: string; id: string }> } };
        audits.push(body);
        return reply(res, { version: body.version, heard: 0, staged: 0, remaining: body.pictures?.findings.length ?? 0, repeats: [], pictures: body.pictures?.findings });
      }
      return prevExtra ? prevExtra(req, res) : false;
    };
    const c = await connect({ taskId: "tsk_ret" });
    try {
      await ok(c, "timeline_get");
      const res = JSON.parse(textOf(await ok(c, "timeline_propose", {
        intent: "requested",
        ops: [
          { op: "addTrack", track: { id: "v2", kind: "video", name: "B-roll", clips: [] } },
          { op: "addClip", trackId: "v2", clip: { id: "b1", kind: "media", mediaId: "g_full", sourceIn: 0, sourceOut: 6, timelineIn: 4, volume: 0 } },
        ],
        description: "Added full-screen B-roll",
        reason: "Illustrates the point.",
      })).split("\n")[0]!);
      expect(res.returnFraming).toEqual([{
        from: 10, to: 12.4, seconds: 2.4, change: "framingCut",
        overlay: "b1", shows: "cam1", mediaId: "m1", afterClip: "cam2",
        fromZoom: 1, toZoom: 1.15,
      }]);
      expect(res.returnFramingNext).toContain("land already in the target framing");

      // Closing picture check lists returnFraming by default, and returnFramingUnder: 0 disables it.
      await ok(c, "dialogue_check_repeats", { version: res.toVersion });
      expect(audits.at(-1)?.pictures?.findings).toContainEqual(expect.objectContaining({ kind: "returnFraming", id: "picture-return:m1@10.0" }));
      await ok(c, "dialogue_check_repeats", { version: res.toVersion, returnFramingUnder: 0 });
      expect(audits.at(-1)?.pictures?.findings.filter(f => f.kind === "returnFraming")).toEqual([]);
    } finally {
      mock.state.extra = prevExtra;
      await c.close();
    }
  });

  it("reports cameraMotion on timeline_propose, timeline_framing preview/save, and dialogue_check_repeats for double zoom-outs and quick zoom reversals", async () => {
    mock.state.project.media = [
      ...mock.state.project.media,
      { id: "g_rail", kind: "graphic", name: "Rail.mov", path: "g_rail.mov", duration: 10, width: 1920, height: 1080, hasAudio: false, hasAlpha: true, graphic: { source: "graphics/rail/index.html" } },
    ];
    mock.state.timeline = {
      ...mock.state.timeline,
      version: "v_cm",
      tracks: [
        {
          id: "v1", kind: "video", name: "Camera", muted: false, hidden: false,
          clips: [
            { id: "cam1", kind: "media", mediaId: "m1", sourceIn: 0, sourceOut: 26, timelineIn: 0, volume: 1, opacity: 1, enabled: true, speed: 1, audioFadeIn: 0, audioFadeOut: 0, videoFadeIn: 0, videoFadeOut: 0 },
            // Orphaned zoom-out left on the next clip after a cut (reproduces 0:26 double zoom-out).
            { id: "cam_orphan", kind: "media", mediaId: "m1", sourceIn: 30, sourceOut: 30.75, timelineIn: 26, volume: 1, opacity: 1, enabled: true, speed: 1, audioFadeIn: 0, audioFadeOut: 0, videoFadeIn: 0, videoFadeOut: 0,
              transform: { x: -0.1584, y: 0.1584, scale: 1.3197, rotation: 0, cropLeft: 0, cropRight: 0, cropTop: 0, cropBottom: 0 },
              keyframes: [
                { time: 0, transform: { x: -0.1584, y: 0.1584, scale: 1.3197 }, ease: [0.3, 0, 0.2, 1] },
                { time: 0.75, transform: { x: 0, y: 0, scale: 1.003 }, ease: "linear" },
              ] },
            { id: "cam_mid", kind: "media", mediaId: "m1", sourceIn: 30.75, sourceOut: 40.95, timelineIn: 26.75, volume: 1, opacity: 1, enabled: true, speed: 1, audioFadeIn: 0, audioFadeOut: 0, videoFadeIn: 0, videoFadeOut: 0 },
            // Upcoming graphic zoom-in starting at 36.95 (reproduces 0:36 quick zoom out/in).
            { id: "cam_next_gfx", kind: "media", mediaId: "m1", sourceIn: 40.95, sourceOut: 50, timelineIn: 36.95, volume: 1, opacity: 1, enabled: true, speed: 1, audioFadeIn: 0, audioFadeOut: 0, videoFadeIn: 0, videoFadeOut: 0,
              transform: { x: 0, y: 0, scale: 1.003, rotation: 0, cropLeft: 0, cropRight: 0, cropTop: 0, cropBottom: 0 },
              keyframes: [
                { time: 0, transform: { x: 0, y: 0, scale: 1.003 }, ease: [0.3, 0, 0.2, 1] },
                { time: 0.75, transform: { x: 0.2253, y: 0.2253, scale: 1.4536 }, ease: "linear" },
              ] },
          ],
        },
        {
          id: "v2", kind: "video", name: "Graphics", muted: false, hidden: false,
          clips: [
            { id: "g2", kind: "media", mediaId: "g_rail", sourceIn: 0, sourceOut: 10, timelineIn: 36.95, volume: 0, opacity: 1, enabled: true, speed: 1, audioFadeIn: 0, audioFadeOut: 0, videoFadeIn: 0, videoFadeOut: 0 },
          ],
        },
      ],
    };
    const audits: Array<{ pictures?: { findings: Array<{ kind: string; issue?: string }> } }> = [];
    const prevExtra = mock.state.extra;
    mock.state.extra = (req, res) => {
      if (req.method === "POST" && req.path.endsWith("/repeat-audit")) {
        const body = req.body as { version: string; pictures?: { findings: Array<{ kind: string; issue?: string }> } };
        audits.push(body);
        return reply(res, { version: body.version, heard: 0, staged: 0, remaining: body.pictures?.findings.length ?? 0, repeats: [], pictures: body.pictures?.findings });
      }
      return prevExtra ? prevExtra(req, res) : false;
    };
    const c = await connect({ taskId: "tsk_cm" });
    try {
      await ok(c, "timeline_get");
      // 1. Shifting a graphic earlier with framing ending at 26.0 surfaces doubleMove against cam_orphan (26.0..26.75).
      const shifted = JSON.parse(textOf(await ok(c, "timeline_propose", {
        intent: "requested",
        ops: [{ op: "addClip", trackId: "v2", clip: { id: "g1", kind: "media", mediaId: "g_rail", sourceIn: 0, sourceOut: 5.2, timelineIn: 20.8, volume: 0 } }],
        framing: {
          mediaId: "m1", trackId: "v1", to: 26,
          framings: [
            { at: 20.8, show: [24, 0, 100, 76], over: 0.75, ease: [0.3, 0, 0.2, 1] },
            { at: 25.25, show: [0, 0, 100, 100], over: 0.75, ease: [0.3, 0, 0.2, 1] },
          ],
        },
        description: "Shifted Musk graphic earlier",
        reason: "Lands right after the chart.",
      })).split("\n")[0]!);
      expect(shifted.cameraMotion).toEqual([expect.objectContaining({
        issue: "doubleMove",
        snapAt: 26,
        nextClip: "cam_orphan",
        fromZoom: 1.32,
        toZoom: 1,
        nextFromZoom: 1.32,
        nextToZoom: 1,
      })]);
      expect(shifted.cameraMotionNext).toContain("doubleMove");

      // 2. Previewing an emphasis zoom-out at 35.55..36.30 (0.65 s before cam_next_gfx at 36.95) warns BEFORE saving.
      const preview = JSON.parse(textOf(await ok(c, "timeline_framing", {
        intent: "requested",
        mediaId: "m1", trackId: "v1", preview: true, to: 36.3,
        framings: [
          { at: 28.6, show: [9, 0, 91, 82], over: 0.75, ease: [0.3, 0, 0.2, 1] },
          { at: 35.55, show: [0, 0, 100, 100], over: 0.75, ease: [0.3, 0, 0.2, 1] },
        ],
      })).split("\n")[0]!);
      expect(preview.cameraMotion).toEqual([
        expect.objectContaining({
          issue: "quickReversal",
          clip: "cam_orphan",
          gap: 1.85,
          fromZoom: 1.32,
          toZoom: 1,
          nextFromZoom: 1,
          nextToZoom: 1.22,
        }),
        expect.objectContaining({
          issue: "quickReversal",
          gap: 0.65,
          nextClip: "cam_next_gfx",
          fromZoom: 1.22,
          toZoom: 1,
          nextFromZoom: 1,
          nextToZoom: 1.45,
        }),
      ]);
      expect(preview.cameraMotionNext).toContain("quickReversal");

      // 3. Closing check lists cameraMotion in pictures.
      await ok(c, "dialogue_check_repeats", { version: shifted.toVersion });
      expect(audits.at(-1)?.pictures?.findings).toContainEqual(expect.objectContaining({
        kind: "cameraMotion",
        issue: "doubleMove",
      }));
    } finally {
      mock.state.extra = prevExtra;
      await c.close();
    }
  });

  it("pairs the saved insert picture with the reading around its actual edges", async () => {
    mock.state.project.media.push({ id: "card", kind: "graphic", name: "Title", path: "title.mov", duration: 2, hasAudio: false });
    let rev = 0;
    const others = mock.state.extra!;
    mock.state.extra = (req, res) => {
      if (req.method !== "POST" || req.path !== "/projects/prj_test/changes") return others(req, res);
      const body = req.body as { ops: Parameters<typeof applyOps>[1] };
      const version = ++rev === 1 ? "placed" : `placed_${rev}`;
      const after = { ...applyOps(mock.state.timeline!, body.ops), version };
      // The service returned a compact receipt and saved a shorter shot than requested.
      const placed = after.tracks.at(-1)!.clips[0] as MediaClip;
      placed.sourceOut = 1;
      mock.state.timeline = after;
      return reply(res, { change: { id: version, fromVersion: "cut", toVersion: version, state: "approved", ranges: [] } });
    };
    const c = await connect();
    try {
      await ok(c, "timeline_get");
      const res = await ok(c, "timeline_propose", {
        ops: [{ op: "addTrack", track: { id: "cards", kind: "video", name: "Titles", clips: [] } },
          { op: "addClip", trackId: "cards", clip: { id: "title", kind: "media", mediaId: "card", sourceIn: 0, sourceOut: 2, timelineIn: 0, volume: 0 } }],
        description: "Added title", reason: "Introduce the discussion.",
      });
      expect(JSON.parse(textOf(res).split("\n")[0]!).visualCues).toMatchObject({
        version: "placed", inserts: [{ name: "Title", from: 0, to: 1, during: "Hello everyone", after: "welcome back." }],
      });
      const shots = sent("/projects/prj_test/timeline-pictures").map(r => r.body);
      expect(shots).toContainEqual({ version: "placed", times: [.5], width: 640,
        ops: [{ op: "updateClip", clipId: "title", patch: { enabled: false } }] });
      expect(shots).toContainEqual({ version: "placed", times: [.5], width: 640 });
      expect(textOf(res)).toContain("shoulders");
      expect(res.content.filter(p => p.type === "image")).toHaveLength(2);
      expect(mock.state.timeline!.tracks.at(-1)!.clips[0]!.enabled).not.toBe(false);
      expect(res.content.at(-1)).toMatchObject({ type: "image", data: "/9j/4A==" });

      // Re-cropping the placed insert without changing its timing still returns updated visualCues and a composition picture.
      await ok(c, "timeline_get");
      const cropped = await ok(c, "timeline_propose", {
        ops: [{ op: "updateClip", clipId: "title", patch: { transform: { x: 0, y: 0, scale: 1.15, cropLeft: 0.1 } } }],
        description: "Cropped title", reason: "Tighten the card crop.",
      });
      expect(JSON.parse(textOf(cropped).split("\n")[0]!).visualCues).toMatchObject({
        version: "placed_2", inserts: [{ name: "Title", from: 0, to: 1 }],
      });
      expect(cropped.content.at(-1)).toMatchObject({ type: "image", data: "/9j/4A==" });
    } finally { await c.close(); }
  });

  it("samples opening, midpoint and ending frames of a silent demo even when no transcript words are nearby", async () => {
    mock.state.project.media.push({ id: "demo_vid", kind: "video", name: "App demo", path: "demo.mp4", duration: 10, hasAudio: false });
    mock.state.transcripts = {};
    const c = await connect();
    try {
      await ok(c, "timeline_get");
      const res = await ok(c, "timeline_propose", {
        ops: [{ op: "addTrack", track: { id: "demos", kind: "video", name: "Demos", clips: [] } },
          { op: "addClip", trackId: "demos", clip: { id: "demo1", kind: "media", mediaId: "demo_vid", sourceIn: 0, sourceOut: 4, timelineIn: 0, volume: 0 } }],
        description: "Added silent demo", reason: "Show the feature working.",
      });
      expect(JSON.parse(textOf(res).split("\n")[0]!).visualCues).toMatchObject({
        inserts: [{ kind: "video", name: "App demo", from: 0, to: 4 }],
      });
      expect(sent("/projects/prj_test/timeline-pictures").at(-1)?.body).toMatchObject({ times: [0.1, 2, 3.9] });
    } finally { await c.close(); }
  });

  it("reports graphic exit timing and distinguishes a camera return across a jump cut from one into a new layout", async () => {
    mock.state.project.media = [
      ...mock.state.project.media,
      { id: "lt1", kind: "graphic", name: "Lower third.mov", path: "lt1.mov", duration: 5, width: 1920, height: 1080, hasAudio: false, hasAlpha: true, graphic: { source: "graphics/lt1/index.html" } },
    ];
    let saves = 0;
    const others = mock.state.extra!;
    mock.state.extra = (req, res) => {
      if (req.method !== "POST" || req.path !== "/projects/prj_test/changes") return others(req, res);
      const body = req.body as { ops: Parameters<typeof applyOps>[1]; description: string; timelineEdits?: unknown };
      const after = { ...applyOps(mock.state.timeline!, body.ops), version: `gfx${++saves}` };
      mock.state.timeline = after;
      return reply(res, { change: { id: `chg_gfx${saves}`, projectId: "prj_test", fromVersion: "cut", toVersion: after.version, description: body.description,
        author: { type: "agent", name: "mock" }, noteIds: [], ranges: [], state: "approved", renders: [], timelineEdits: body.timelineEdits }, timeline: after });
    };
    const c = await connect();
    try {
      await ok(c, "timeline_get");
      // Put a same-framing jump cut on v3 (covering v1/v2) at t = 10 and a fading lower third on v4 ending at t = 10.
      const first = JSON.parse(textOf(await ok(c, "timeline_propose", {
        ops: [
          { op: "addTrack", track: { id: "v3", kind: "video", name: "Full camera", clips: [] } },
          { op: "addTrack", track: { id: "v4", kind: "video", name: "Graphics", clips: [] } },
          { op: "addClip", trackId: "v3", clip: { id: "cam_a", kind: "media", mediaId: "m1", sourceIn: 0, sourceOut: 10, timelineIn: 0, volume: 0 } },
          { op: "addClip", trackId: "v3", clip: { id: "cam_b", kind: "media", mediaId: "m1", sourceIn: 18, sourceOut: 30, timelineIn: 10, volume: 0 } },
          { op: "addClip", trackId: "v4", clip: { id: "gfx_lt", kind: "media", mediaId: "lt1", sourceIn: 0, sourceOut: 5, timelineIn: 5, videoFadeOut: 0.3, volume: 0 } },
        ],
        description: "Added lower third before jump cut",
        reason: "Names the topic.",
      })).split("\n")[0]!);
      expect(first.graphicEndsBeforeCut).toEqual([
        { clip: "gfx_lt", mediaId: "lt1", graphicEnd: 10, cutAt: 10, gap: 0, fade: "clip", videoFadeOut: 0.3 },
      ]);
      expect(first.graphicEndsBeforeCutNext).toContain("survive at full presence right up to the cut");

      const fixed = JSON.parse(textOf(await ok(c, "timeline_propose", {
        ops: [{ op: "updateClip", clipId: "gfx_lt", patch: { videoFadeOut: 0 } }],
        description: "Let lower third hold to the cut",
        reason: "Survives cleanly until the jump cut.",
      })).split("\n")[0]!);
      expect(fixed.graphicEndsBeforeCut).toBeUndefined();
      expect(fixed.graphicEndsBeforeCutNext).toBeUndefined();

      // Now add a smooth return-to-full-screen move beneath the frozen overlay: surfaces graphicHoldsDuringReturn, not graphicEndsBeforeCut.
      const heldOverReturn = JSON.parse(textOf(await ok(c, "timeline_propose", {
        ops: [{
          op: "updateClip",
          clipId: "cam_a",
          patch: {
            transform: { x: -0.22, y: 0.27, scale: 1.6, rotation: 0, cropLeft: 0, cropRight: 0, cropTop: 0, cropBottom: 0 },
            keyframes: [
              { time: 9.25, transform: { x: -0.22, y: 0.27, scale: 1.6 }, ease: [0.3, 0, 0.2, 1] },
              { time: 10, transform: { x: 0, y: 0, scale: 1 }, ease: "linear" },
            ],
          },
        }],
        description: "Transitioned camera smoothly back to full screen",
        reason: "Removes the 1/3 side layout.",
      })).split("\n")[0]!);
      expect(heldOverReturn.graphicEndsBeforeCut).toBeUndefined();
      expect(heldOverReturn.graphicHoldsDuringReturn).toEqual([
        { clip: "gfx_lt", mediaId: "lt1", graphicEnd: 10, moveFrom: 9.25, moveTo: 10, underClip: "cam_a", underMediaId: "m1" },
      ]);
      expect(heldOverReturn.graphicHoldsDuringReturnNext).toContain("exit seamlessly together all at once");
      expect(heldOverReturn.moveBeforeSwitch).toBeUndefined();

      // Giving the overlay a smooth exit clears graphicHoldsDuringReturn without triggering graphicEndsBeforeCut.
      const smoothExit = JSON.parse(textOf(await ok(c, "timeline_propose", {
        ops: [{ op: "updateClip", clipId: "gfx_lt", patch: { videoFadeOut: 0.7 } }],
        description: "Faded overlay smoothly with camera return",
        reason: "Overlay leaves smoothly as speaker returns to full screen.",
      })).split("\n")[0]!);
      expect(smoothExit.graphicHoldsDuringReturn).toBeUndefined();
      expect(smoothExit.graphicEndsBeforeCut).toBeUndefined();

      // The same zoom now ends on the very frame the screen takes over with the camera in the corner.
      const switched = JSON.parse(textOf(await ok(c, "timeline_propose", {
        ops: [
          { op: "addTrack", track: { id: "v5", kind: "video", name: "Notes", clips: [] } },
          { op: "addTrack", track: { id: "v6", kind: "video", name: "Presenter", clips: [] } },
          { op: "addClip", trackId: "v5", clip: { id: "notes", kind: "media", mediaId: "scr", sourceIn: 12, sourceOut: 24, timelineIn: 10, volume: 0 } },
          { op: "addClip", trackId: "v6", clip: { id: "corner", kind: "media", mediaId: "m1", sourceIn: 18, sourceOut: 30, timelineIn: 10, volume: 0, transform: inset } },
        ],
        description: "Switched to the notes with the speaker in the corner",
        reason: "The speaker starts reading the notes here.",
      })).split("\n")[0]!);
      expect(switched.moveBeforeSwitch).toMatchObject([
        { clip: "cam_a", moveFrom: 9.25, moveTo: 10, switchAt: 10, gap: 0, nextClip: "notes", inset: "corner" },
      ]);
      expect(switched.moveBeforeSwitchNext).toEqual(expect.any(String));

      const steady = JSON.parse(textOf(await ok(c, "timeline_propose", {
        ops: [
          { op: "updateClip", clipId: "cam_a", patch: { keyframes: [] } },
          { op: "updateClip", clipId: "gfx_lt", patch: { videoFadeOut: 0 } },
        ],
        description: "Held the camera and graphic through the cut",
        reason: "Go straight to the notes.",
      })).split("\n")[0]!);
      expect(steady.moveBeforeSwitch).toBeUndefined();
      expect(steady.moveBeforeSwitchNext).toBeUndefined();
    } finally { await c.close(); }
  });

  it("moves a picture laid over the edit onto the cut beside it when it would flash for a tenth of a second or less", async () => {
    const c = await connect();
    try {
      await ok(c, "timeline_get");
      const tight = { scale: 1.18, x: 0, y: -0.06 };
      const camera = (id: string, from: number, to: number, at: number, transform?: object) =>
        ({ op: "addClip", trackId: "v3", clip: { id, kind: "media", mediaId: "m1", sourceIn: from, sourceOut: to, timelineIn: at, volume: 0, ...(transform && { transform }) } });
      // Three frames short: the screen and inset would show through for 0.1 s.
      const res = await ok(c, "timeline_propose", { ops: [{ op: "addTrack", track: { id: "v3", kind: "video", name: "Full camera", clips: [] } },
        camera("wide", 0, 9.9, 0), camera("punch", 10, 30, 10, tight)], description: "Punched in on the camera", reason: "He makes the main point here." });
      const result = JSON.parse(textOf(res).split("\n")[0]!);
      expect(result.briefPictures).toBeUndefined();
      expect(result.metCut).toEqual([{ from: 9.9, to: 10, seconds: 0.1, clips: ["wide"] }]);
      expect(result.metCutNext).toContain("onto the cut beside it");
      // Scarlet automatically renders the frame before and first frame at the snapped cut so the model verifies the snap.
      const snapReq = sent("/projects/prj_test/timeline-pictures").at(-1)?.body as { times: number[] } | undefined;
      expect(snapReq?.times).toEqual([9.9833, 10.0083]);
      expect(res.content.filter(part => part.type === "image")).toHaveLength(2);
      expect(textOf(res)).toContain("snapped cut (9.9 s -> 10 s) — frame before cut:");
      expect(textOf(res)).toContain("snapped cut — first frame at cut (10 s):");
    } finally { await c.close(); }
  });

  it("snaps a lingering corner inset created inline via addTrack onto the screen cut", async () => {
    const c = await connect();
    try {
      await ok(c, "timeline_get");
      const pip = { scale: 0.25, x: 0.35, y: 0.35, rotation: 0, cropLeft: 0, cropRight: 0, cropTop: 0, cropBottom: 0 };
      const res = await ok(c, "timeline_propose", {
        ops: [
          {
            op: "addTrack",
            track: {
              id: "v_scr", kind: "video", name: "Screen",
              clips: [{ id: "scr_1", kind: "media", mediaId: "m1", sourceIn: 2, sourceOut: 8, timelineIn: 2, volume: 0 }],
            },
          },
          {
            op: "addTrack",
            track: {
              id: "v_pip", kind: "video", name: "Camera inset",
              clips: [{ id: "pip_1", kind: "media", mediaId: "m1", sourceIn: 2, sourceOut: 8.033, timelineIn: 2, volume: 0, transform: pip }],
            },
          },
        ],
        description: "Show screen with camera inset",
        reason: "Walk through the page with camera in corner.",
      });
      const result = JSON.parse(textOf(res).split("\n")[0]!);
      expect(result.briefPictures).toBeUndefined();
      expect(result.metCut).toEqual([{ from: 8, to: 8.033, seconds: 0.033, clips: ["pip_1"] }]);
    } finally { await c.close(); }
  });

  it("keeps a flash's edges where the save placed them with briefPictures keep, and says how in the moved cut's next", async () => {
    const c = await connect();
    try {
      await ok(c, "timeline_get");
      const tight = { scale: 1.18, x: 0, y: -0.06 };
      const camera = (id: string, from: number, to: number, at: number, transform?: object) =>
        ({ op: "addClip", trackId: "v3", clip: { id, kind: "media", mediaId: "m1", sourceIn: from, sourceOut: to, timelineIn: at, volume: 0, ...(transform && { transform }) } });
      const ops = [{ op: "addTrack", track: { id: "v3", kind: "video", name: "Full camera", clips: [] } }, camera("wide", 0, 9.9, 0), camera("punch", 10, 30, 10, tight)];
      const base = structuredClone(mock.state.timeline);
      const moved = JSON.parse(textOf(await ok(c, "timeline_propose", { ops, description: "Punched in on the camera", reason: "He makes the main point here." })).split("\n")[0]!);
      expect(moved.metCutNext).toContain('save with briefPictures: "keep", which leaves every edge of that save as placed');
      // Put back as placed, with keep: the 0.1 s of screen stays, and is reported.
      mock.state.timeline = structuredClone(base);
      await ok(c, "timeline_get");
      const kept = JSON.parse(textOf(await ok(c, "timeline_propose", { ops, description: "Punched in on the camera", reason: "He makes the main point here.", briefPictures: "keep" })).split("\n")[0]!);
      expect(kept.metCut).toBeUndefined();
      expect(kept.briefPictures).toEqual([expect.objectContaining({ from: 9.9, to: 10, seconds: 0.1, before: ["wide"], after: ["punch"] })]);
      const sentOps = (sent("/projects/prj_test/changes").at(-1)!.body as { ops: Array<{ op: string; clip?: { id: string; sourceOut: number } }> }).ops;
      expect(sentOps.find(op => op.clip?.id === "wide")!.clip!.sourceOut).toBe(9.9);
      expect(sentOps.some(op => op.op === "updateClip")).toBe(false);
    } finally { await c.close(); }
  });

  it("reports snapped framing cuts and attaches exact before/at-cut pictures to verify the snap", async () => {
    const c = await connect();
    try {
      await ok(c, "timeline_get");
      // Clip s1 starts at exact 10 s; asking at 10.01 s snaps back onto 10 s and renders both boundary frames.
      const res = await ok(c, "timeline_framing", {
        mediaId: "scr",
        framings: [
          { at: 0, show: [25, 20, 70, 70], over: 0 },
          { at: 10.01, show: [30, 28, 52, 40], over: 0 },
        ],
        preview: true,
      });
      const report = JSON.parse(textOf(res).split("\n")[0]!);
      expect(report.snappedEdges).toEqual([{ what: 1, asked: 10.01, snappedTo: 10, edge: "clip" }]);
      expect(report.snappedEdgesNext).toContain("watch_video or watch");
      // 2 framing previews + 2 snapped-cut verification frames (frame before cut + first frame at cut).
      expect(res.content.filter(part => part.type === "image")).toHaveLength(4);
      const pictureCalls = sent("/projects/prj_test/timeline-pictures").map(r => (r.body as { times: number[] }).times);
      expect(pictureCalls).toContainEqual([9.9833, 10.0083]);
      expect(textOf(res)).toContain("snapped framings[1] (asked 10.01 s -> clip cut 10 s) — frame before cut:");
      expect(textOf(res)).toContain("snapped framings[1] — first frame at clip cut (10 s):");
    } finally { await c.close(); }
  });

  it("says where a crop made with timeline_propose leaves the background showing", async () => {
    const c = await connect();
    try {
      await ok(c, "timeline_get");
      const crop = { x: 0, y: 0, scale: 1, cropLeft: 0.355, cropRight: 0.27, cropTop: 0.096, cropBottom: 0.1 };
      const result = JSON.parse(textOf(await ok(c, "timeline_propose", { ops: [{ op: "updateClip", clipId: "s0", patch: { transform: crop } }, { op: "updateClip", clipId: "s1", patch: { transform: crop } }],
        description: "Framed the phone demo", reason: "The phone is what the narration is about." })).split("\n")[0]!);
      expect(result.backgroundShows).toEqual([{ from: 0, to: 30, clipId: "s0", clips: 2, share: expect.any(Number), sides: expect.objectContaining({ left: expect.any(Number) }) }]);
      expect(result.backgroundShows[0].share).toBeGreaterThan(0.4);
      expect(result.backgroundNext).toContain("timeline_framing");
    } finally { await c.close(); }
  });

  it("says where the frame drawn after a save has a strip along its edge that the boxes don't show", async () => {
    // The render puts the crop's rounding at the bottom of the frame: two rows of black under the zoomed demo.
    mock.state.edgeStrips = time => time < 10 ? { bottom: 2 } : {};
    const c = await connect();
    try {
      await ok(c, "timeline_get");
      const zoom = { x: 0, y: 0, scale: 1, cropLeft: 0.04775, cropRight: 0.04775, cropTop: 0.0955, cropBottom: 0 };
      const result = JSON.parse(textOf(await ok(c, "timeline_propose", { ops: [{ op: "updateClip", clipId: "s0", patch: { transform: zoom } }, { op: "updateClip", clipId: "s1", patch: { transform: zoom } }],
        description: "Zoomed in on the chart", reason: "The chart is what the narration is about." })).split("\n")[0]!);
      // One look for both clips, so one frame is drawn: s0's first.
      expect((sent("/projects/prj_test/timeline-edges").at(-1)!.body as { times: number[] }).times).toEqual([0.05]);
      expect(result.backgroundShows).toBeUndefined();
      expect(result.edgeStrips).toEqual([{ clipId: "s0", mediaId: "scr", at: [0.05], sides: { bottom: 2 } }]);
      expect(result.edgeStripsNext).toContain("updateClip");
      // A save that only cuts draws nothing.
      const before = sent("/projects/prj_test/timeline-edges").length;
      await ok(c, "timeline_propose", { ops: [{ op: "splitClip", clipId: "s1", at: 20, newClipId: "s1b" }], description: "Split the demo", reason: "Two parts." });
      expect(sent("/projects/prj_test/timeline-edges")).toHaveLength(before);
    } finally { mock.state.edgeStrips = undefined; await c.close(); }
  });

  it("shows all an inset shows of its recording, close up, when an edit crops it anew", async () => {
    const c = await connect();
    try {
      await ok(c, "timeline_get");
      const tighter = { ...inset, cropTop: 0.02, cropBottom: 0.25, cropLeft: 0.2, cropRight: 0.2 };
      const result = await ok(c, "timeline_propose", { ops: [{ op: "updateClip", clipId: "cam", patch: { transform: tighter } }],
        description: "Tightened the camera inset", reason: "He asked for more of his face." });
      const report = JSON.parse(textOf(result).split("\n")[0]!);
      expect(report.insetLook).toEqual([{ mediaId: "m1", trackId: "v2", clips: 1, crop: [20, 2, 80, 75], at: [15] }]);
      expect(report.insetLookNext).toContain("close up");
      const asked = mock.requests.filter(r => r.path.endsWith("/media/m1/frame"));
      expect(asked.map(r => Object.fromEntries(r.query))).toEqual([expect.objectContaining({ t: "15", w: "640", area: "20,2,80,75" })]);
      expect(result.content.filter(part => part.type === "image")).toHaveLength(1);
      // Moving it to another corner keeps its crop and size: nothing new to look at.
      mock.requests.length = 0;
      const moved = await ok(c, "timeline_propose", { ops: [{ op: "updateClip", clipId: "cam", patch: { transform: { ...inset, x: -0.326 } } }],
        description: "Moved the camera inset left", reason: "The chart's legend is on the right." });
      expect(JSON.parse(textOf(moved).split("\n")[0]!).insetLook).toBeUndefined();
      expect(mock.requests.filter(r => r.path.endsWith("/media/m1/frame"))).toEqual([]);
    } finally { await c.close(); }
  });

  it("waits within one tool call's time across every measurement a save waits for", async () => {
    // The engine takes each wait it is given in full: the recording's cuts, then its edges, then a look at a frame.
    const waited: Array<[string, number]> = [];
    const others = mock.state.extra!;
    vi.useFakeTimers({ toFake: ["Date"] });
    mock.state.extra = (req, res) => {
      const wait = Number(req.query.get("wait") ?? 0);
      const answer = (body: object) => {
        waited.push([req.path.split("/").slice(-2).join("/"), wait]);
        vi.setSystemTime(Date.now() + wait * 1000);
        return reply(res, body);
      };
      if (req.path.endsWith("/picture-cuts")) return answer({ from: 0, to: 120, readSeconds: 1, done: false, cuts: [] });
      if (req.path.endsWith("/show-area")) return answer({ mediaId: "scr", step: 5, done: true, areas: [], unset: [[0, 120]] });
      if (req.path.endsWith("/show-area/ask")) return answer({ mediaId: "scr", step: 5, done: true, areas: [], unset: [[0, 120]], asked: 1, answered: 1 });
      return others(req, res);
    };
    const c = await connect({ taskId: "task-waits" });
    try {
      await ok(c, "timeline_get");
      const refused = await call(c, "timeline_propose", { ops: [{ op: "updateClip", clipId: "s0", patch: { transform: { cropLeft: 0.1, cropTop: 0.1, cropRight: 0.2, cropBottom: 0.1 } } }],
        intent: "requested", description: "Cropped the demo.", reason: "The window is the subject." });
      expect(textOf(refused)).toContain("no area says what viewers may see");
      expect(waited.map(([what]) => what)).toEqual(expect.arrayContaining(["scr/picture-cuts", "scr/show-area"]));
      // Claude Code's calls wait 240 s at most: each wait has what the ones before it left.
      expect(waited.reduce((sum, [, wait]) => sum + wait, 0)).toBeLessThanOrEqual(240);
    } finally {
      vi.useRealTimers();
      await c.close();
    }
  });

  it("saves a framing with no area on record as asked, and says so, when the request's model can't see pictures", async () => {
    const others = mock.state.extra!;
    mock.state.extra = (req, res) => {
      if (req.path.endsWith("/picture-cuts")) return reply(res, { from: 0, to: 120, readSeconds: 1, done: true, cuts: [] });
      if (req.path.endsWith("/show-area")) return reply(res, { mediaId: "scr", step: 5, done: true, areas: [], unset: [[0, 120]] });
      if (req.path.endsWith("/show-area/ask")) return reply(res, { mediaId: "scr", step: 5, done: true, areas: [], unset: [[0, 120]], asked: 0, answered: 0, waiting: 0, cannotLook: true });
      return others(req, res);
    };
    const c = await connect({ taskId: "task-blind" });
    try {
      await ok(c, "timeline_get");
      const saved = JSON.parse(textOf(await ok(c, "timeline_propose", { ops: [{ op: "updateClip", clipId: "s0", patch: { transform: { cropLeft: 0.1, cropTop: 0.1, cropRight: 0.2, cropBottom: 0.1 } } }],
        intent: "requested", description: "Cropped the demo.", reason: "The window is the subject." })));
      expect(saved.noAreaUnchecked).toEqual([expect.objectContaining({ mediaId: "scr" })]);
      expect(saved.noAreaUncheckedNext).toContain("doesn't see pictures");
    } finally {
      await c.close();
    }
  });

  describe("with areas viewers may see on record", () => {
    // One window from 0 to 60 s of the screen recording: 10-80% across, 10-90% down. Nothing is set after that.
    const window = { at: 5, area: [0.1, 0.1, 0.8, 0.9], noLine: [], holds: [[0, 60]] };
    let posted: unknown[];
    beforeEach(() => {
      posted = [];
      const earlier = mock.state.extra!;
      mock.state.extra = (req, res) => {
        if (req.path === "/projects/prj_test/media/scr/show-area") {
          if (req.method === "POST") posted.push(req.body);
          return reply(res, { mediaId: "scr", step: 5, done: true, areas: [window], unset: [[60, 120]] });
        }
        if (req.path.endsWith("/show-area")) return reply(res, { mediaId: "m1", step: 5, done: true, areas: [], unset: [[0, 60]] });
        return earlier(req, res);
      };
    });

    it("saves an area in fractions and lists the areas, where they hold and what is unset", async () => {
      const c = await connect();
      try {
        await ok(c, "timeline_get");
        const result = JSON.parse(textOf(await ok(c, "screen_area", { mediaId: "scr", set: [{ at: 5, area: [10, 10, 80, 90] }], pictures: 0 })));
        expect(posted).toEqual([{ set: [{ at: 5, area: [0.1, 0.1, 0.8, 0.9] }] }]);
        expect(result.areas).toEqual([{ at: 5, area: [10, 10, 80, 90], holds: [[0, 60]], heldSeconds: 60 }]);
        // The edit plays nothing of the recording past 30 s, so the unset stretch is not on picture.
        expect(result.unset).toEqual([{ from: 60, to: 120, onPicture: 0, look: 90 }]);
        expect(textOf(await call(c, "screen_area", { mediaId: "scr", set: [{ at: 5, area: [10, 10, 12, 90] }] }))).toContain("set[0].area is [left, top, right, bottom] in percent, at least 5 percent each way");
        // Every area too small is named in one refusal.
        const several = textOf(await call(c, "screen_area", { mediaId: "scr", set: [{ at: 5, area: [10, 10, 12, 90] }, { at: 9, area: [10, 10, 80, 90] }, { at: 20, area: [10, 10, 80, 11] }] }));
        expect(several).toContain("set[0].area and set[2].area are each [left, top, right, bottom] in percent");
      } finally { await c.close(); }
    });

    it("lets a request's run give an area, and says what each given area rests on: the frame it saw, or none", async () => {
      const c = await connect({ taskId: "task-areas" });
      try {
        await ok(c, "timeline_get");
        const tools = (await c.listTools()).tools.find(t => t.name === "screen_area")!;
        expect(Object.keys(tools.inputSchema.properties ?? {})).toEqual(expect.arrayContaining(["set", "remove", "ask"]));
        const unseen = JSON.parse(textOf(await ok(c, "screen_area", { mediaId: "scr", set: [{ at: 5, area: [10, 10, 80, 90] }] })));
        expect(posted).toEqual([{ set: [{ at: 5, area: [0.1, 0.1, 0.8, 0.9] }] }]);
        expect(unseen.given).toEqual([{ at: 5, area: [10, 10, 80, 90], heldSeconds: 60, unseen: true }]);
        // A request's run reads the areas without pictures unless it asks for them.
        expect(unseen.pictures).toBeUndefined();
        await ok(c, "media_frame", { mediaId: "scr", t: 4.5, width: 1920 });
        const seen = JSON.parse(textOf(await ok(c, "screen_area", { mediaId: "scr", set: [{ at: 5, area: [10, 10, 80, 90] }] })));
        expect(seen.given).toEqual([{ at: 5, area: [10, 10, 80, 90], heldSeconds: 60, seen: { at: 4.5, width: 1920 } }]);
        // Reading the areas gives nothing.
        expect(JSON.parse(textOf(await ok(c, "screen_area", { mediaId: "scr" }))).given).toBeUndefined();
      } finally { await c.close(); }
    });

    it("uses an area saved by another request while the frame check was waiting", async () => {
      const earlier = mock.state.extra!;
      mock.state.extra = (req, res) => {
        if (req.path.endsWith("/scr/show-area")) return reply(res, { mediaId: "scr", step: 5, done: true, areas: [], unset: [[0, 120]] });
        if (req.path.endsWith("/scr/show-area/ask")) return reply(res, { mediaId: "scr", step: 5, done: true, areas: [window],
          unset: [[60, 120]], asked: 1, answered: 0, waiting: 0 });
        return earlier(req, res);
      };
      const c = await connect({ taskId: "task-concurrent-area" });
      try {
        await ok(c, "timeline_get");
        await ok(c, "timeline_propose", { ops: [{ op: "updateClip", clipId: "s0", patch: { transform: { cropLeft: 0.1, cropTop: 0.1, cropRight: 0.2, cropBottom: 0.1 } } }],
          intent: "requested", description: "Cropped the demo.", reason: "The window is the subject." });
        expect(mock.requests.filter(r => r.path.endsWith("/scr/show-area/ask"))).toHaveLength(1);
        expect(proposed()).toHaveLength(1);
      } finally { await c.close(); }
    });

    it("refuses a save that frames the recording past its area, and one that frames part of a picture with no area", async () => {
      const c = await connect();
      try {
        await ok(c, "timeline_get");
        const past = textOf(await call(c, "timeline_propose", { ops: [{ op: "updateClip", clipId: "s0", patch: { transform: { cropLeft: 0.1, cropTop: 0.1, cropBottom: 0.1 } } }],
          intent: "requested", description: "Cropped the demo.", reason: "The window is the subject." }));
        expect(past).toContain("Not saved.");
        expect(past).toContain("past it right 20%");
        const none = textOf(await call(c, "timeline_propose", { ops: [{ op: "updateClip", clipId: "cam", patch: { transform: { scale: 1.4 } } }],
          intent: "requested", description: "Punched in.", reason: "Emphasis." }));
        expect(none).toContain("no area says what viewers may see");
        expect(none).toContain("m1 source 0-60 s");
        expect(proposed()).toHaveLength(0);
        // Inside the area it saves.
        await ok(c, "timeline_propose", { ops: [{ op: "updateClip", clipId: "s0", patch: { transform: { cropLeft: 0.1, cropTop: 0.1, cropRight: 0.2, cropBottom: 0.1 } } }],
          intent: "requested", description: "Cropped the demo.", reason: "The window is the subject." });
        expect(proposed()).toHaveLength(1);
      } finally { await c.close(); }
    });

    it("keeps a frame with no `within` inside the area on record", async () => {
      const c = await connect();
      try {
        await ok(c, "timeline_get");
        const result = JSON.parse(textOf(await ok(c, "timeline_framing", { mediaId: "scr", framings: [{ at: 0, show: [30, 30, 60, 60] }], preview: true })).split("\n")[0]!);
        const [left, top, right, bottom] = result.framings[0].frame as number[];
        expect(left).toBeGreaterThanOrEqual(10);
        expect(top).toBeGreaterThanOrEqual(10);
        expect(right).toBeLessThanOrEqual(80);
        expect(bottom).toBeLessThanOrEqual(90);
      } finally { await c.close(); }
    });
  });
});

describe("media_frame", () => {
  it("asks for one area of the picture with labelled percent lines", async () => {
    const c = await connect();
    try {
      const result = await ok(c, "media_frame", { mediaId: "m1", t: 12, width: 1280, area: [30, 10, 80, 90], grid: true });
      const asked = mock.requests.find(r => r.path.endsWith("/media/m1/frame"))!;
      expect(Object.fromEntries(asked.query)).toMatchObject({ t: "12", w: "1280", area: "30,10,80,90", grid: "1" });
      // A closer look is drawn from the original, never its smaller copy.
      expect(asked.query.has("preview")).toBe(false);
      expect(textOf(result)).toContain("30–80% across and 10–90% down, lines in percent of the whole picture");
      expect(textOf(await call(c, "media_frame", { mediaId: "m1", t: 12, area: [30, 10, 30.5, 90] }))).toContain("at least 1 percent each way");
    } finally { await c.close(); }
  });

  it("allows widths above 1920 and saves a full-native-resolution lossless PNG to the task folder when path is given", async () => {
    const dir = mkdtempSync(join(tmpdir(), "scarlet-media-frame-save-"));
    const pngHeader = Buffer.alloc(24);
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(pngHeader, 0);
    pngHeader.writeUInt32BE(3840, 16);
    pngHeader.writeUInt32BE(2160, 20);
    mock.state.extra = (req, res) => {
      if (req.path.endsWith("/media/m1/frame") && req.query.get("format") === "png") {
        res.writeHead(200, { "Content-Type": "image/png" });
        res.end(pngHeader);
        return true;
      }
      return false;
    };
    const c = await connect({ workDir: dir, capabilities: { images: true, audio: false, files: true, shell: true, plan: false } });
    try {
      await ok(c, "media_frame", { mediaId: "m1", t: 4, width: 2880 });
      expect(mock.requests.findLast(r => r.path.endsWith("/media/m1/frame"))?.query.get("w")).toBe("2880");

      const saved = await ok(c, "media_frame", { mediaId: "m1", t: 8.5, area: [10, 15, 70, 85], path: "shots/post.png" });
      const pngReq = mock.requests.find(r => r.path.endsWith("/media/m1/frame") && r.query.get("format") === "png")!;
      expect(Object.fromEntries(pngReq.query)).toMatchObject({ t: "8.5", w: "source", format: "png", area: "10,15,70,85" });
      const meta = JSON.parse(textOf(saved));
      expect(meta).toMatchObject({ mediaId: "m1", t: 8.5, width: 3840, height: 2160, format: "png", native: true, area: [10, 15, 70, 85] });
      expect(readFileSync(meta.path)).toEqual(pngHeader);

      // Passing a small `width` alongside `path` sizes only the inline preview; the saved file stays full native resolution.
      mock.requests.length = 0;
      const savedWithSmallPreview = await ok(c, "media_frame", { mediaId: "m1", t: 866, path: "866.png", width: 200 });
      const savedReq = mock.requests.find(r => r.path.endsWith("/media/m1/frame") && r.query.get("format") === "png")!;
      const previewReq = mock.requests.find(r => r.path.endsWith("/media/m1/frame") && !r.query.get("format"))!;
      expect(Object.fromEntries(savedReq.query)).toMatchObject({ t: "866", w: "source", format: "png" });
      expect(Object.fromEntries(previewReq.query)).toMatchObject({ t: "866", w: "200" });
      const smallMeta = JSON.parse(textOf(savedWithSmallPreview));
      expect(smallMeta).toMatchObject({ mediaId: "m1", t: 866, width: 3840, height: 2160, format: "png", native: true });
      expect(readFileSync(smallMeta.path)).toEqual(pngHeader);
    } finally {
      await c.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("timeline_transition", () => {
  let first: MediaClip, second: MediaClip;
  beforeEach(() => {
    // Two pieces of the talk on the picture track, cut together at 2 s.
    first = makeMediaClip("m1", 1, 3, 0);
    second = makeMediaClip("m1", 10, 14, 2);
    const tl = emptyTimeline("prj_test");
    tl.version = "cut";
    tl.tracks[0]!.clips = [first, second];
    mock.state.timeline = tl;
  });
  const proposed = () => sent("/projects/prj_test/changes").map(r => r.body as { ops: Array<{ op: string; clipId: string; patch: Record<string, unknown> }>; description: string });
  it("carries the same review key from a transition to its separately saved sound and leaves the next save independent", async () => {
    mock.state.project.media = [...mock.state.project.media, { id: "swoosh", kind: "audio", name: "return.wav", path: "return.wav", duration: 0.4, hasAudio: true }];
    const c = await connect({ taskId: "task-return" });
    try {
      await ok(c, "timeline_get");
      const wipe = { intent: "requested", joins: [{ clipId: second.id }], type: "wipe", reason: "Return from the sponsor." };
      for (const reviewGroup of ["   ", "a".repeat(101)]) {
        expect((await call(c, "timeline_transition", { ...wipe, reviewGroup })).isError).toBe(true);
      }
      const receipt = await ok(c, "timeline_transition", { ...wipe, reviewGroup: "  return-1  " });
      expect(JSON.parse(textOf(receipt).split("\n")[0]!)).toMatchObject({ reviewGroup: "return-1" });
      await ok(c, "timeline_propose", { intent: "requested", reviewGroup: "return-1", description: "Added a swoosh",
        reason: "It marks the return.", ops: [{ op: "addClip", trackId: "a1", clip: makeMediaClip("swoosh", 0, 0.4, 1.8) }] });
      await ok(c, "timeline_propose", { intent: "requested", description: "Added a reminder",
        reason: "Check the name here.", ops: [{ op: "addMarker", marker: { id: "name", kind: "todo", time: 2, text: "Verify the name." } }] });
      expect(proposed()).toHaveLength(3);
      expect(proposed().slice(0, 2)).toMatchObject([{ reviewGroup: "return-1" }, { reviewGroup: "return-1" }]);
      expect(proposed()[2]).not.toHaveProperty("reviewGroup");
    } finally { await c.close(); }
  });

  it("takes a type and duration, says where the nearest join is when none is at the time given, and takes a transition off", async () => {
    const c = await connect();
    try {
      await ok(c, "timeline_get");
      expect(textOf(await call(c, "timeline_transition", { joins: [{ at: 1 }], type: "dissolve" }))).toContain("No join on v1 at 0:01.00. The nearest is at 0:02.00 (2.000 s).");
      await ok(c, "timeline_transition", { joins: [{ clipId: second.id }], type: "dip", duration: 0.6,
        reason: "A dip marks the passage of time between scenes." });
      expect(proposed()[0]!.ops[0]!.patch).toEqual({ transitionIn: { type: "dip", duration: 0.6, direction: "left" } });
      await ok(c, "timeline_transition", { joins: [{ clipId: second.id }], none: true,
        reason: "The two angles show continuous action." });
      expect(proposed()[1]!.ops[0]!.patch).toEqual({ transitionIn: null });
    } finally { await c.close(); }
  });

  it("supports the graduated pro styles and imported transition packs directly without an alpha flag", async () => {
    mock.state.extra = (req, res) => req.method === "GET" && req.path === "/transitions"
      && reply(res, {
        packs: [{
          id: "txp_burn",
          name: "35mm film burn",
          fileName: "35mm-film_burn.mp4",
          path: "txp_burn.mp4",
          mode: "screen",
          duration: 0.6,
          hasAlpha: false,
          createdAt: "2026-12-03T00:00:00.000Z",
        }],
      });
    const c = await connect();
    try {
      await ok(c, "timeline_get");
      for (const [type, expectedDir] of [
        ["zoom", "in"],
        ["blur", "left"],
        ["light", "left"],
        ["burn", "left"],
        ["wipe", "left"],
        ["spin", "left"],
      ] as const) {
        await ok(c, "timeline_transition", { joins: [{ clipId: second.id }], type, reason: `Use ${type} transition.` });
        expect(proposed().at(-1)!.ops[0]!.patch).toMatchObject({ transitionIn: { type, direction: expectedDir } });
      }
      await ok(c, "timeline_transition", { joins: [{ clipId: second.id }], packName: "35mm film burn", reason: "Bridge sections with the imported film burn pack." });
      expect(proposed().at(-1)!.ops[0]!.patch).toEqual({
        transitionIn: { type: "pack", duration: 0.6, direction: "left", packId: "txp_burn", packName: "35mm film burn", packMode: "screen" },
      });
    } finally { await c.close(); }
  });
});

describe("timeline_crossfade_audio", () => {
  let left: MediaClip, right: MediaClip, tl: Timeline;
  beforeEach(() => {
    // Two takes of the microphone, cut together at 2 s.
    left = makeMediaClip("m2", 0, 2, 0);
    right = makeMediaClip("m2", 3, 5, 2);
    tl = emptyTimeline("prj_test");
    tl.version = "cut";
    tl.tracks[1]!.clips = [left, right];
    mock.state.timeline = tl;
  });
  const proposed = () => sent("/projects/prj_test/changes").map(r => r.body as { ops: Array<{ op: string; clipId: string; patch: Record<string, number> }>; description: string; fromVersion?: string });

  it("overlaps the two clips around the join by two frames of real source, as one proposal on the version read", async () => {
    const c = await connect();
    try {
      await ok(c, "timeline_get");
      const reason = "The abrupt room-tone change makes the join audible.";
      const result = JSON.parse(textOf(await ok(c, "timeline_crossfade_audio", { joins: [{ leftClipId: left.id, rightClipId: right.id }], reason })));
      const [body] = proposed();
      expect(body).toMatchObject({ description: "Smooth the selected dialogue joins", reason, fromVersion: "cut" });
      const patch = (id: string) => body!.ops.find(op => op.op === "updateClip" && op.clipId === id)!.patch;
      // At 30 fps the overlap is 2/30 s, half of it from each side's handle.
      expect(patch(left.id)).toMatchObject({ timelineIn: 0, sourceIn: 0, sourceOut: expect.closeTo(2 + 1 / 30, 9), audioFadeOut: expect.closeTo(2 / 30, 9) });
      expect(patch(right.id)).toMatchObject({ timelineIn: expect.closeTo(2 - 1 / 30, 9), sourceIn: expect.closeTo(3 - 1 / 30, 9), sourceOut: 5, audioFadeIn: expect.closeTo(2 / 30, 9) });
      // The picture's timing holds: the edit is as long as it was.
      expect(result).toMatchObject({ state: "proposed", fromVersion: "cut" });
      expect(timelineDuration(mock.state.timeline!)).toBeCloseTo(4, 9);
    } finally { await c.close(); }
  });

  it("takes the overlap asked for", async () => {
    const c = await connect();
    try {
      await ok(c, "timeline_crossfade_audio", { joins: [{ leftClipId: left.id, rightClipId: right.id }], duration: .2, description: "Soften the join",
        reason: "The editor asked for a longer transition into the answer." });
      const [body] = proposed();
      expect(body!.description).toBe("Soften the join");
      expect(body!.ops.find(op => op.clipId === right.id)!.patch).toMatchObject({ timelineIn: expect.closeTo(1.9, 9), sourceIn: expect.closeTo(2.9, 9), audioFadeIn: .2 });
    } finally { await c.close(); }
  });

  it("proposes nothing for clips that don't meet or a source with no handle left", async () => {
    const c = await connect();
    try {
      const apart = await call(c, "timeline_crossfade_audio", { joins: [{ leftClipId: right.id, rightClipId: left.id }] });
      expect(apart.isError).toBe(true);
      expect(textOf(apart)).toContain(`Choose touching audible clips on the same track: ${right.id}, ${left.id}`);
    } finally { await c.close(); }
    // The outgoing take runs to the last sample of the recording.
    const last = makeMediaClip("m2", 118, 120, 0);
    tl.tracks[1]!.clips = [last, right];
    const fresh = await connect();
    try {
      const short = await call(fresh, "timeline_crossfade_audio", { joins: [{ leftClipId: last.id, rightClipId: right.id }] });
      expect(short.isError).toBe(true);
      expect(textOf(short)).toContain(`Insufficient audio handles on ${last.id} for a ${2 / 30} s crossfade`);
      expect(proposed()).toEqual([]);
    } finally { await fresh.close(); }
  });
});

describe("timeline_propose: duckUnderSpeech", () => {
  let talk: MediaClip, music: MediaClip;
  beforeEach(() => {
    // The talk's words run 0.2–1.8 s with short gaps, over a music bed on A1.
    talk = makeMediaClip("m1", 0, 6, 0);
    music = makeMediaClip("m2", 10, 16, 0, { volume: 0.5 });
    const tl = emptyTimeline("prj_test");
    tl.version = "mixed";
    tl.tracks[0]!.clips = [talk];
    tl.tracks[1]!.clips = [music];
    mock.state.timeline = tl;
  });
  const proposed = () => sent("/projects/prj_test/changes").map(r => r.body as { ops: Array<{ op: string; clipId: string; patch: Record<string, unknown> }> });
  const dips = (result: Awaited<ReturnType<typeof ok>>) => JSON.parse(textOf(result).split("\n").find(l => l.startsWith("musicDips: "))!.slice(11));

  it("saves the dips as the clip's volume keyframes, shaped as the skill's defaults, under the transcribed speech of the others", async () => {
    const c = await connect();
    try {
      const result = await ok(c, "timeline_propose", { intent: "requested", description: "Dip the music under speech", reason: "The music covers the words.",
        ops: [{ op: "duckUnderSpeech", clipId: music.id }] });
      // The stored change holds only timeline ops: put-back, the card and export read volumeKeyframes as before.
      expect(proposed()[0]!.ops).toEqual([{ op: "updateClip", clipId: music.id, patch: { volumeKeyframes: [
        { time: expect.closeTo(-0.1, 9), db: 0, ease: "easeInOut" }, { time: 0.2, db: -18, ease: "linear" },
        { time: 1.8, db: -18, ease: "easeInOut" }, { time: expect.closeTo(2.6, 9), db: 0, ease: "linear" }] } }]);
      expect(dips(result)).toEqual([{ clipId: music.id, under: "speech", depthDb: -18, dips: [{ start: 0.2, end: 1.8 }] }]);
    } finally { await c.close(); }
  });

  it("takes the ranges, depth and fades asked for, says which speech still plays over the music at its level, and refuses what can't be", async () => {
    const c = await connect();
    try {
      const result = await ok(c, "timeline_propose", { intent: "requested", description: "Deeper under the answer", reason: "The editor asked.",
        ops: [{ op: "duckUnderSpeech", clipId: music.id, ranges: [[1, 1.8]], depthDb: -24, fadeDown: 0.5, fadeUp: 1 }] });
      expect(dips(result)).toEqual([{ clipId: music.id, under: "ranges", depthDb: -24, dips: [{ start: 1, end: 1.8 }], speechNotUnder: [{ start: 0.2, end: 1 }] }]);
      expect(proposed()[0]!.ops[0]!.patch.volumeKeyframes).toEqual([
        { time: 0.5, db: 0, ease: "easeInOut" }, { time: 1, db: -24, ease: "linear" }, { time: 1.8, db: -24, ease: "easeInOut" }, { time: 2.8, db: 0, ease: "linear" }]);
      const refused = async (op: Record<string, unknown>) => textOf(await call(c, "timeline_propose", { intent: "requested", description: "d", reason: "r",
        ops: [{ op: "duckUnderSpeech", clipId: music.id, ...op }] }));
      expect(await refused({ ranges: [[2, 1]] })).toContain("each range must be [start, end]");
      expect(await refused({ depthDb: 6 })).toContain("depthDb");
      expect(await refused({ clipId: "nope" })).toContain("no media clip nope");
      expect(proposed()).toHaveLength(1);
    } finally { await c.close(); }
  });

  it("dips music added by an earlier step of the same proposal", async () => {
    mock.state.timeline!.tracks[1]!.clips = [];
    const c = await connect();
    try {
      const bed = makeMediaClip("m2", 0, 4, 0);
      await ok(c, "timeline_propose", { intent: "requested", description: "Add a bed under the talk", reason: "r",
        ops: [{ op: "addClip", trackId: mock.state.timeline!.tracks[1]!.id, clip: bed }, { op: "duckUnderSpeech", clipId: bed.id, fadeDown: 0, fadeUp: 0 }] });
      expect(proposed()[0]!.ops.map(o => o.op)).toEqual(["addClip", "updateClip"]);
      expect(proposed()[0]!.ops[1]!.patch.volumeKeyframes).toHaveLength(4);
    } finally { await c.close(); }
  });
});

describe("change_review_cut", () => {
  const window = (label: string, id: string, jpeg: string) => ({ label, clock: "timeline", id, range: { start: 2, end: 5 }, focus: 3.5, timestamps: [2, 3.5, 5], columns: 3, jpeg });
  const reviews = () => sent("/projects/prj_test/review-cut").map(r => r.body);

  it("waits for the comparison to render, then returns each side's frames and what is new at the cut", async () => {
    let asked = 0;
    mock.state.extra = (req, res) => req.path !== "/projects/prj_test/review-cut" ? false
      : reply(res, asked++ ? { state: "ready", index: 1, total: 3, newEvents: [{ kind: "black", start: 3.5, end: 3.6 }], windows: [window("Before", "v1", "QkVGT1JF"), window("After", "v2", "QUZURVI=")] }
        : { state: "preparing", renderIds: ["rnd_compare"] });
    const c = await connect();
    try {
      const r = await ok(c, "change_review_cut", { changeId: "chg_1", index: 1 });
      // A harness that delivers no audio never asks the engine for it.
      expect(reviews()).toEqual(Array(2).fill({ changeId: "chg_1", index: 1, edge: "start", handles: 1.5, includeAudio: false }));
      expect(sent("/projects/prj_test/renders/rnd_compare", "GET")).toHaveLength(1);
      expect(r.content.map(part => part.type)).toEqual(["text", "text", "image", "text", "image"]);
      expect(JSON.parse((r.content[0] as { text: string }).text)).toEqual({ index: 1, total: 3, newEvents: [{ kind: "black", start: 3.5, end: 3.6 }],
        comparison: "Potential new events on the proposed timeline. Check the images before acting." });
      // Each window's facts are text beside its picture, without the picture's bytes in them.
      expect(JSON.parse((r.content[1] as { text: string }).text)).toEqual({ label: "Before", clock: "timeline", id: "v1", range: { start: 2, end: 5 }, focus: 3.5, timestamps: [2, 3.5, 5], columns: 3 });
      expect(r.content[4]).toEqual({ type: "image", mimeType: "image/jpeg", data: "QUZURVI=" });
    } finally { await c.close(); }
  });

  it.each([false, true])("keeps measurements available without delivering pictures (audio %s)", async audio => {
    mock.state.extra = (req, res) => req.path !== "/projects/prj_test/review-cut" ? false
      : reply(res, { state: "ready", index: 0, total: 1, newEvents: [{ kind: "black" }], windows: [{ ...window("After", "v2", "QUZURVI="), wav: "UklGRg==" }] });
    const c = await connect({ capabilities: { images: false, audio, files: false, plan: false } });
    try {
      const tools = (await c.listTools()).tools;
      expect(tools.find(tool => tool.name === "dialogue_review_inspect")?.inputSchema.properties).not.toHaveProperty("wholePicture");
      const list = tools.map(tool => tool.name);
      for (const name of ["media_frame", "frame_contact_sheet", "frame_contact_sheet_batch", "sound_picture"]) expect(list).not.toContain(name);
      const result = await ok(c, "change_review_cut", { changeId: "chg_1", includeAudio: audio });
      expect(result.content.map(part => part.type)).toEqual(audio ? ["text", "text", "audio"] : ["text", "text"]);
      expect(textOf(result)).toContain('"kind":"black"');
      expect(textOf(result)).not.toContain("Check the images");
    } finally { await c.close(); }
  });

  it("passes a hearing model's request for audio on and returns each side's audition", async () => {
    mock.state.extra = (req, res) => req.path !== "/projects/prj_test/review-cut" ? false
      : reply(res, { state: "ready", index: 0, total: 1, windows: [{ ...window("After", "v2", "QUZURVI="), wav: "UklGRg==" }] });
    const c = await hearing();
    try {
      const r = await ok(c, "change_review_cut", { changeId: "chg_1", includeAudio: true, edge: "end", handles: .5 });
      expect(reviews()).toEqual([{ changeId: "chg_1", index: 0, edge: "end", handles: .5, includeAudio: true }]);
      expect(r.content.at(-1)).toEqual({ type: "audio", mimeType: "audio/wav", data: "UklGRg==" });
      // With nothing flagged on either side, the comparison says only one side plays.
      expect(JSON.parse((r.content[0] as { text: string }).text).comparison).toBe("Only one side has playable footage.");
    } finally { await c.close(); }
  });

  it("reports why a comparison could not be rendered", async () => {
    mock.state.extra = (req, res) => req.path === "/projects/prj_test/review-cut" ? reply(res, { state: "preparing", renderIds: ["rnd_bad"] })
      : req.path === "/projects/prj_test/renders/rnd_bad" ? reply(res, { render: { id: "rnd_bad", state: "failed", error: "The source file is offline." } }) : false;
    const c = await connect();
    try {
      const r = await call(c, "change_review_cut", { changeId: "chg_1" });
      expect(r.isError).toBe(true);
      expect(textOf(r)).toContain("The source file is offline.");
    } finally { await c.close(); }
  });

  it("gives the renderer's own words for a comparison that failed, not the sentence the editor reads", async () => {
    const detail = "ffmpeg exited with code 1:\n/data/media/med_a.mov: Invalid data found when processing input";
    mock.state.extra = (req, res) => req.path === "/projects/prj_test/review-cut" ? reply(res, { state: "preparing", renderIds: ["rnd_bad"] })
      : req.path === "/projects/prj_test/renders/rnd_bad" ? reply(res, { render: { id: "rnd_bad", state: "failed",
        error: "Scarlet can’t read “Interview” in this project’s files.", errorDetail: detail } }) : false;
    const c = await connect();
    try {
      const r = await call(c, "change_review_cut", { changeId: "chg_1" });
      expect(r.isError).toBe(true);
      expect(textOf(r)).toContain(detail);
      expect(textOf(r)).not.toContain("in this project’s files");
    } finally { await c.close(); }
  });
});

describe("source_audio", () => {
  it("returns the asked window of the original recording as audio, for a model that can hear", async () => {
    mock.state.extra = (req, res) => req.path !== "/projects/prj_test/source-audio" ? false
      : (req.body as { to: number }).to > 100 ? reply(res, { error: { code: "bad_request", message: "Choose a window inside the recording." } }, 400)
      : reply(res, { wav: "UklGRg==" });
    const c = await hearing();
    try {
      const r = await ok(c, "source_audio", { mediaId: "m2", from: 12, to: 16, voice: "me" });
      expect(r.content).toEqual([{ type: "audio", mimeType: "audio/wav", data: "UklGRg==" }]);
      expect(sent("/projects/prj_test/source-audio")[0]!.body).toEqual({ mediaId: "m2", from: 12, to: 16, voice: "me" });
      const outside = await call(c, "source_audio", { mediaId: "m2", from: 118, to: 124 });
      expect(outside.isError).toBe(true);
      expect(textOf(outside)).toBe("Scarlet server error 400 (bad_request): Choose a window inside the recording.");
    } finally { await c.close(); }
  });
  // agy gives Gemini no audio from a tool's result, but its own file viewer plays it a WAV from its folder (2026-11-22).
  it("writes the passage to the task folder for a model that hears a file it opens there, up to 60 s", async () => {
    const { mkdtemp, readFile, realpath, rm } = await import("node:fs/promises");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const workDir = await realpath(await mkdtemp(join(tmpdir(), "scarlet-listen-")));
    const layout = { width: 1280, height: 384, pixelsPerSecond: 80, rows: [] };
    mock.state.extra = (req, res) => req.path === "/projects/prj_test/source-audio" ? reply(res, { wav: Buffer.from("RIFF-wav").toString("base64") })
      : req.path === "/projects/prj_test/sound-picture" ? reply(res, { jpeg: "/9j/", layout }) : false;
    mock.state.transcripts = { m1: transcript };
    const byFile = (files: boolean) => connect({ agent: "gemini", workDir, capabilities: { images: true, audio: false, audioFiles: true, files, plan: false }, author: { type: "agent", name: "gemini" } });
    const c = await byFile(true);
    try {
      const r = await ok(c, "source_audio", { mediaId: "m2", from: 1074.5, to: 1089.75 });
      const said = JSON.parse(textOf(r)) as { listen: string; from: number; to: number; seconds: number; how: string };
      expect(r.content).toHaveLength(1);
      expect(said).toMatchObject({ from: 1074.5, to: 1089.75, seconds: 15.25 });
      expect(said.listen).toBe(join(workDir, "listen", "m2-1074.50-1089.75.wav"));
      expect(said.how).toMatch(/file viewer/);
      expect(await readFile(said.listen, "utf8")).toBe("RIFF-wav");
      const long = await call(c, "source_audio", { mediaId: "m2", from: 0, to: 65 });
      expect(textOf(long)).toBe("Choose a passage of up to 60 s: m2 0–65 is 65.00 s. Split a longer passage into consecutive windows of up to 60 s.");
      expect(sent("/projects/prj_test/source-audio")).toHaveLength(1);
      const { tools } = await c.listTools();
      expect(tools.find(t => t.name === "source_audio")?.description).toMatch(/^Listen to up to 60 seconds .*open it with your own file viewer/s);
      // The sound picture of a passage comes with its file too.
      const pic = await ok(c, "sound_picture", { mediaId: "m1", from: 0.4, to: 12.4 });
      expect(pic.content.map(c => c.type)).toEqual(["text", "image", "text"]);
      expect(JSON.parse((pic.content[2] as { text: string }).text).listen).toBe(join(workDir, "listen", "m1-0.40-12.40.wav"));
    } finally { await c.close(); }
    // A side check has no file tools to open it with, so it has no way to listen.
    const sideCheck = await byFile(false);
    try {
      expect((await sideCheck.listTools()).tools.map(t => t.name)).not.toContain("source_audio");
    } finally { await sideCheck.close(); await rm(workDir, { recursive: true, force: true }); }
  });
});

// Claude and most Codex models can't hear: a model that can (Gemini first) listens for them and answers in words (2026-11-22).
// Task models: the editor gives a kind of work to a model of their choosing, and the request hands such work to it (2026-11-24).
describe("hand_off", () => {
  const base = { state: "running", projectId: "prj_test", agent: "claude", hostId: "host_a", createdBy: { type: "human", name: "Editor" } } as const;
  const edit = Task.parse({ ...base, id: "edit-task", kind: "edit", instruction: "Add a lower third", context: {} });
  const helper = Task.parse({ ...base, id: "hand-task", kind: "hand_off", agent: "gemini", instruction: "Add a lower third",
    context: { checksTaskId: "edit-task", handOff: { typeId: "motion-graphics", name: "Motion graphics", brief: "Add a lower third" } } });
  const offers = [{ id: "motion-graphics", name: "Motion graphics", description: "Titles and lower thirds.", by: { agent: "gemini", model: "gemini-3-pro" } }];
  it("hands a kind of work to the model the editor chose, says so once in the chat, and gives back what it saved", async () => {
    let answer: unknown = { state: "working", handoffId: "hand-task", by: { agent: "gemini", model: "gemini-3-pro" } };
    mock.state.extra = (req, res) => req.path === "/projects/prj_test/hand-off" ? reply(res, answer) : false;
    const c = await connect({ taskId: edit.id, task: edit, taskModels: offers });
    try {
      const listed = (await c.listTools()).tools.find(t => t.name === "hand_off");
      expect(listed?.description).toContain("listed in the prompt under Work the editor gives to other models");
      // Tool schema stays static (no live model names or per-kind text) so prompt caches survive model changes.
      expect(listed?.description).not.toContain("gemini-3-pro");
      // Told to say what each model did, all four replies after a hand-off credited the model, not Scarlet (2026-11-30).
      expect(listed?.description).toContain("In your updates and closing words, speak of the handed-off work as yours and don't name the model");
      expect(listed?.description).not.toContain("what each model did");
      expect(textOf(await ok(c, "hand_off", { type: "Motion graphics", brief: "Lower third for Ana from 5 s to 9 s" })))
        .toBe("gemini-3-pro is still working on it (handoffId hand-task). Carry on with the rest of the request, then call hand_off again with this handoffId for what it saved.");
      expect(sent("/projects/prj_test/hand-off")[0]!.body).toEqual({ taskId: "edit-task", type: "Motion graphics", brief: "Lower third for Ana from 5 s to 9 s" });
      answer = { state: "done", handoffId: "hand-task", summary: "Saved chg_1.", changeIds: ["chg_1"], by: { agent: "gemini", model: "gemini-3-pro" } };
      const done = JSON.parse(textOf(await ok(c, "hand_off", { handoffId: "hand-task" }))) as { by: string; saved: string[]; said: string; next?: string };
      expect(done).toMatchObject({ by: "gemini-3-pro", saved: ["chg_1"], said: "Saved chg_1." });
      expect(done.next).toContain("edit_flag");
      const told = mock.requests.filter(r => r.path.endsWith("/tasks/edit-task/events") && (r.body as { text?: string }).text?.startsWith("Handed"));
      expect(told.map(r => (r.body as { text: string }).text)).toEqual(["Handed motion graphics to gemini-3-pro."]);
    } finally { await c.close(); }
  });
  it("doesn't say the work was handed over again when a resumed run asks after a hand-off it already started", async () => {
    mock.state.extra = (req, res) => req.path === "/projects/prj_test/hand-off"
      ? reply(res, { state: "done", handoffId: "hand-task", summary: "Saved chg_1.", changeIds: ["chg_1"], by: { agent: "gemini", model: "gemini-3-pro" } }) : false;
    // A run that carries on after a restart is a new session: it knows the hand-off only by its id.
    const c = await connect({ taskId: edit.id, task: edit, taskModels: offers });
    try {
      expect(JSON.parse(textOf(await ok(c, "hand_off", { handoffId: "hand-task" })))).toMatchObject({ saved: ["chg_1"] });
      expect(mock.requests.filter(r => r.path.endsWith("/tasks/edit-task/events")).map(r => (r.body as { text?: string }).text)).toEqual([]);
    } finally { await c.close(); }
  });
  it("is offered only to a request with work given to another model, and a hand-off can't ask the editor or hand off again", async () => {
    const sessions = [await connect({ taskId: edit.id, task: edit }), await connect({ taskId: helper.id, task: helper, taskModels: offers })];
    try {
      const [none, handing] = await Promise.all(sessions.map(async c => (await c.listTools()).tools.map(t => t.name)));
      expect(none).not.toContain("hand_off");
      expect(handing).not.toContain("hand_off");
      expect(handing).not.toContain("task_question");
      expect(handing).toContain("timeline_propose");
    } finally { await Promise.all(sessions.map(c => c.close())); }
  });
});

describe("hearing and seeing the edit itself", () => {
  it("hears the edit as the viewer will with source_audio and no mediaId, after its preview is made", async () => {
    let made = false;
    mock.state.extra = (req, res) => req.path === "/projects/prj_test/edit-audio"
      ? reply(res, made ? { state: "ready", wav: "UklGRg==", version: (req.body as { version: string }).version, from: 10, to: 14 } : { state: "preparing", renderIds: ["rnd_edit"], version: (req.body as { version: string }).version })
      : req.path === "/projects/prj_test/renders/rnd_edit" ? (made = true, reply(res, { render: { id: "rnd_edit", state: "done" } })) : false;
    mock.state.project.head = "v7";
    const c = await hearing();
    try {
      const r = await ok(c, "source_audio", { from: 10, to: 14 });
      expect(r.content).toEqual([{ type: "text", text: JSON.stringify({ clock: "edit", version: "v7", from: 10, to: 14 }) }, { type: "audio", mimeType: "audio/wav", data: "UklGRg==" }]);
      const olderAudio = await ok(c, "source_audio", { version: "v_old", from: 10, to: 14 });
      expect(JSON.parse(textOf(olderAudio))).toMatchObject({ clock: "edit", version: "v_old", currentVersion: "v7", earlierVersion: expect.stringContaining("different cut") });
      expect(sent("/projects/prj_test/edit-audio")[0]!.body).toEqual({ version: "v7", from: 10, to: 14 });
      expect(sent("/projects/prj_test/source-audio")).toHaveLength(0);
      expect(textOf(await call(c, "source_audio", { mediaId: "m2", version: "v7", from: 10, to: 14 }))).toBe("Give a recording (mediaId) or a version of the edit, not both.");
    } finally { await c.close(); mock.state.project.head = pristine.head; }
  });

  it("never counts a failed write or an unopened WAV as hearing the edit", async () => {
    const { writeFile, unlink } = await import("node:fs/promises");
    const workDir = mkdtempSync(join(tmpdir(), "scarlet-playback-"));
    const taskId = "no-playback";
    const c = await connect({ agent: "gemini", taskId, workDir, capabilities: { images: true, audio: false, files: true, audioFiles: true } });
    mock.state.extra = (req, res) => req.path === "/projects/prj_test/edit-audio"
      ? reply(res, { state: "ready", wav: "UklGRg==", version: "v7", from: 10, to: 14 }) : false;
    const heard = () => sent("/projects/prj_test/tasks/no-playback/events").filter(r => (r.body as { data?: { kind?: string } }).data?.kind === "edit_heard");
    const args = { version: "v7", from: 10, to: 14 };
    try {
      await writeFile(join(workDir, "listen"), "block directory creation");
      const failed = await call(c, "source_audio", args);
      expect(textOf(failed)).not.toContain("receipt");
      expect(heard()).toHaveLength(0);
      await unlink(join(workDir, "listen"));
      const delivery = JSON.parse(textOf(await ok(c, "source_audio", args)));
      expect(delivery.receipt).toBeTruthy();
      expect(heard()).toHaveLength(0);
      await ok(c, "playback_confirm", { receipt: delivery.receipt, heard: "The speaker repeats the line." });
      expect(heard()).toHaveLength(1);
    } finally { await c.close(); rmSync(workDir, { recursive: true, force: true }); }
  });

  it("records each stretch of the edit a run hears, and asks the closing check for the joins it hasn't", async () => {
    mock.state.extra = (req, res) => req.path === "/projects/prj_test/edit-audio"
      ? reply(res, { state: "ready", wav: "UklGRg==", version: (req.body as { version: string }).version, from: 10, to: 14 })
      : req.path.endsWith("/repeat-audit") ? reply(res, { version: (req.body as { version: string }).version, heard: 0, staged: 0, remaining: 0, repeats: [] }) : false;
    mock.state.project.head = "v7";
    const c = await connect({ agent: "codex", taskId: "edit-task", capabilities: { images: true, audio: true, files: true }, author: { type: "agent", name: "codex" } });
    try {
      const { receipt } = JSON.parse(textOf(await ok(c, "source_audio", { from: 10, to: 14 })));
      const events = () => sent("/projects/prj_test/tasks/edit-task/events").filter(r => (r.body as { data?: { kind?: string } }).data?.kind === "edit_heard");
      expect(events()).toHaveLength(0);
      expect(textOf(await ok(c, "playback_confirm", { receipt, saw: "A card." }))).toContain("only what you heard or saw");
      expect(events()).toHaveLength(0);
      expect(textOf(await ok(c, "playback_confirm", { receipt, heard: "NOT HEARD" }))).toContain("unconfirmed");
      expect(events()).toHaveLength(0);
      mock.state.project.head = "v8";
      const confirmation = { receipt, heard: "The speaker repeats the word twice." };
      await ok(c, "playback_confirm", confirmation);
      expect(events()[0]?.body).toMatchObject({ data: { kind: "edit_heard", confirmed: true, version: "v7", from: 10, to: 14 } });
      expect(textOf(await ok(c, "playback_confirm", confirmation))).toContain("already confirmed");
      expect(events()).toHaveLength(1);
      await ok(c, "dialogue_check_repeats", { version: "v7" });
      expect(sent("/projects/prj_test/tasks/edit-task/repeat-audit").at(-1)!.body).toMatchObject({ listenSeconds: 8 });
    } finally { await c.close(); mock.state.project.head = pristine.head; }
    // A run that can't hear isn't asked for joins it hasn't heard.
    const deaf = await connect({ taskId: "edit-task" });
    try {
      await ok(deaf, "dialogue_check_repeats", { version: "v7" });
      expect(sent("/projects/prj_test/tasks/edit-task/repeat-audit").at(-1)!.body).not.toHaveProperty("listenSeconds");
    } finally { await deaf.close(); }
  });

  it("shows the edit sharp, every layer drawn, at the timeline seconds asked for", async () => {
    mock.state.extra = (req, res) => req.path === "/projects/prj_test/timeline-pictures"
      ? reply(res, { pictures: (req.body as { times: number[] }).times.map(time => ({ time, jpeg: "/9j/" })) }) : false;
    mock.state.project.head = "v7";
    const c = await connect();
    try {
      const r = await ok(c, "timeline_frame", { times: [3.5, 12] });
      expect(r.content.map(part => part.type)).toEqual(["text", "image", "image"]);
      expect(textOf(r)).toBe("The edit (version v7) at 3.500 s, 12.000 s, 1280px wide, in that order.");
      expect(sent("/projects/prj_test/timeline-pictures")[0]!.body).toEqual({ version: "v7", times: [3.5, 12], width: 1280 });
    } finally { await c.close(); mock.state.project.head = pristine.head; }
  });

  it.each(["standalone", "edit", "hand_off"])("previews camera and graphic ops together without saving or recording review evidence (%s)", async kind => {
    const path = "/projects/prj_test/timeline-pictures";
    mock.state.extra = (req, res) => req.path === path && reply(res, { pictures: [{ time: 4, jpeg: "/9j/" }] });
    mock.state.project.head = "v8";
    const task = kind === "standalone" ? undefined : Task.parse({
      id: "preview", kind, state: "running", projectId: "prj_test", agent: "claude", hostId: "host_a",
      createdBy: { type: "human", name: "Editor" }, instruction: "Place a graphic", context: {},
    });
    const c = await connect({ taskId: task?.id, task });
    try {
      const ops = [
        { op: "updateClip", clipId: "camera", patch: { transform: { scale: 1.2, x: -.09 } } },
        { op: "updateClip", clipId: "card", patch: { transform: { x: -.08 }, keyframes: [
          { time: 3, transform: { x: -.08 } }, { time: 4, transform: { x: 0 } },
        ] } },
      ];
      const r = await ok(c, "timeline_frame", { version: "v7", times: [4], width: 960, ops });
      expect(textOf(r)).toContain("Unsaved preview based on version v7");
      expect(r.content[1]).toMatchObject({ type: "image", data: "/9j/" });
      expect(sent(path).map(req => req.body)).toEqual([{ version: "v7", times: [4], width: 960, ops }]);
      expect(sent("/projects/prj_test/changes")).toHaveLength(0);
      expect(mock.state.project.head).toBe("v8");
      expect(mock.state.events.some(e => e.data?.kind === "instruction_evidence")).toBe(false);
    } finally { await c.close(); }
  });
});

describe("listen", () => {
  const base = { state: "running", projectId: "prj_test", agent: "claude", hostId: "host_a", createdBy: { type: "human", name: "Editor" } } as const;
  const edit = Task.parse({ ...base, id: "edit-task", kind: "edit", instruction: "Cut the dialogue", context: {} });
  it("has a model that can hear listen to a passage for a request whose model can't, and gives its words", async () => {
    let answer: unknown = { state: "heard", answer: "The first try runs 1075.2–1077.9 s and trails off on “pace”; the kept line starts at 1078.4 s.", by: { agent: "gemini" } };
    mock.state.extra = (req, res) => req.path === "/projects/prj_test/listen" ? reply(res, answer) : false;
    const c = await connect({ taskId: edit.id, task: edit, listener: { agent: "gemini" } });
    try {
      const names = (await c.listTools()).tools.map(t => t.name);
      expect(names).toContain("listen");
      expect(names).not.toContain("source_audio");
      const r = await ok(c, "listen", { mediaId: "m2", from: 1074.5, to: 1089.75, question: "Where does the abandoned first try end?" });
      expect(JSON.parse(textOf(r))).toEqual({ mediaId: "m2", from: 1074.5, to: 1089.75, heardBy: "Gemini",
        heard: "The first try runs 1075.2–1077.9 s and trails off on “pace”; the kept line starts at 1078.4 s." });
      expect(sent("/projects/prj_test/listen")[0]!.body).toEqual({ taskId: "edit-task", mediaId: "m2", from: 1074.5, to: 1089.75, question: "Where does the abandoned first try end?" });
      answer = { state: "listening", by: { agent: "gemini" } };
      expect(textOf(await ok(c, "listen", { mediaId: "m2", from: 1074.5, to: 1089.75, question: "Where does the abandoned first try end?" })))
        .toBe("Gemini is still listening to m2 1074.5–1089.75 s. Call listen again with the same passage and question for its answer.");
      // The edit itself, pinned to its head, for a question about a join it cut; and a fresh listen when asked again.
      mock.state.project.head = "v7";
      answer = { state: "heard", answer: "“about ‖ we can verify” plays cleanly.", by: { agent: "gemini" } };
      expect(JSON.parse(textOf(await ok(c, "listen", { from: 578, to: 584, question: "What is said, and does any point sound like a rough edit?" }))))
        .toEqual({ version: "v7", from: 578, to: 584, heardBy: "Gemini", heard: "“about ‖ we can verify” plays cleanly." });
      await ok(c, "listen", { from: 578, to: 584, question: "What is said, and does any point sound like a rough edit?", again: true });
      const edits = sent("/projects/prj_test/listen").slice(-2).map(r => r.body);
      expect(edits).toEqual([{ taskId: "edit-task", version: "v7", from: 578, to: 584, question: "What is said, and does any point sound like a rough edit?" },
        { taskId: "edit-task", version: "v7", from: 578, to: 584, question: "What is said, and does any point sound like a rough edit?", again: true }]);
      mock.state.project.head = pristine.head;
      const long = await call(c, "listen", { mediaId: "m2", from: 0, to: 65, question: "What is said?" });
      expect(textOf(long)).toBe("Choose a passage of up to 60 s: m2 0–65 is 65.00 s. Split a longer passage into consecutive windows of up to 60 s.");
      expect(sent("/projects/prj_test/listen")).toHaveLength(4);
    } finally { await c.close(); }
  });
  it("is offered only where it helps: never to a model that hears, nor with no listener signed in", async () => {
    const gemini = Task.parse({ ...edit, agent: "gemini", model: "gemini-4-neon" });
    const agyClaude = Task.parse({ ...edit, agent: "gemini", model: "claude-opus-5-5" });
    const sessions = [
      await connect({ taskId: edit.id, task: edit }),
      await connect({ agent: "gemini", taskId: gemini.id, task: gemini, capabilities: { ...agentCapabilities("gemini", undefined, "gemini-4-neon"), files: true, briefTools: false }, listener: { agent: "gemini" } }),
      await connect({ agent: "gemini", taskId: agyClaude.id, task: agyClaude, capabilities: { ...agentCapabilities("gemini", undefined, "claude-opus-5-5"), files: true, briefTools: false }, listener: { agent: "gemini" } }),
    ];
    try {
      const [none, hears, agyThirdParty] = await Promise.all(sessions.map(async c => (await c.listTools()).tools.map(t => t.name)));
      expect(none).not.toContain("listen");
      expect(none).not.toContain("source_audio");
      expect(hears).not.toContain("listen");
      expect(hears).toContain("source_audio");
      expect(agyThirdParty).toContain("listen");
      expect(agyThirdParty).not.toContain("source_audio");
    } finally { await Promise.all(sessions.map(c => c.close())); }
  });
  it("is offered to work handed to a model that can't hear, by the same rule: only with a listener signed in", async () => {
    const handOff = Task.parse({ ...base, id: "hand-off-task", kind: "hand_off", instruction: "Cut the dialogue",
      context: { checksTaskId: edit.id, handOff: { typeId: "cutting", name: "Cutting", brief: "Cut the dialogue" } } });
    const sessions = [
      await connect({ taskId: handOff.id, task: handOff, listener: { agent: "gemini" } }),
      await connect({ taskId: handOff.id, task: handOff }),
    ];
    try {
      const [withListener, none] = await Promise.all(sessions.map(async c => (await c.listTools()).tools.map(t => t.name)));
      expect(withListener).toContain("listen");
      expect(none).not.toContain("listen");
    } finally { await Promise.all(sessions.map(c => c.close())); }
  });
  it("gives the run that listens the passage as a file and nothing else", async () => {
    mock.state.extra = (req, res) => req.path === "/projects/prj_test/source-audio" ? reply(res, { wav: "UklGRg==" })
      : req.path === "/projects/prj_test/edit-audio" ? reply(res, { state: "ready", wav: "UklGRg==", version: "v8", from: 10, to: 14 }) : false;
    const check = Task.parse({ ...base, id: "listen-task", agent: "gemini", kind: "listen_check", instruction: "Hear m2",
      context: { checksTaskId: "edit-task", listenCheck: { mediaId: "m2", from: 1074.5, to: 1089.75, question: "Where does the first try end?" } } });
    const c = await connect({ agent: "gemini", taskId: check.id, task: check, capabilities: agentCapabilities("gemini"), author: { type: "agent", name: "gemini" } });
    try {
      expect((await c.listTools()).tools.map(t => t.name)).toEqual(["source_audio"]);
      await ok(c, "source_audio", { mediaId: "m2", from: 1074.5, to: 1089.75 });
      await ok(c, "source_audio", { version: "v8", from: 10, to: 14 });
      const events = sent("/projects/prj_test/tasks/listen-task/events").map(r => (r.body as { data: unknown }).data);
      expect(events).toEqual([
        { kind: "helper_delivery", mediaId: "m2", from: 1074.5, to: 1089.75, audio: true, video: false },
        { kind: "helper_delivery", version: "v8", from: 10, to: 14, audio: true, video: false },
      ]);
    } finally { await c.close(); }
  });
});

// agy's file viewer gives Gemini 4 Neon an MP4 as a frame a second with its sound (2026-11-29): it watches a clip
// Scarlet writes to its folder, and watches for a request whose model can't.
describe("watch_video and watch", () => {
  const base = { state: "running", projectId: "prj_test", agent: "claude", hostId: "host_a", createdBy: { type: "human", name: "Editor" } } as const;
  const edit = Task.parse({ ...base, id: "edit-task", kind: "edit", instruction: "Check the lower third", context: {} });
  const clip = (body: { mediaId?: string; version?: string; from: number; to: number; slow?: number }) => ({ state: "ready", mp4: Buffer.from("mp4-bytes").toString("base64"),
    clock: body.mediaId ? "source" : "edit", id: body.mediaId ?? body.version, from: body.from, to: body.to, sound: !body.slow, labelled: true, slow: body.slow ?? 1 });

  it.each([false, true])("uses the assigned video input and records sound only if offered (audio=%s)", async audio => {
    mock.state.extra = (req, res) => req.path === "/projects/prj_test/watch-clip"
      ? reply(res, clip(req.body as Parameters<typeof clip>[0])) : false;
    const task = Task.parse({ ...edit, inputModalities: audio ? ["video", "audio"] : ["video"] });
    const c = await connect({ taskId: task.id, task });
    try {
      const tools = (await c.listTools()).tools;
      expect(tools.some(t => t.name === "source_audio")).toBe(audio);
      expect(tools.find(t => t.name === "watch_video")?.description).toContain(audio ? "with sound" : "without sound");
      const { receipt } = JSON.parse(textOf(await ok(c, "watch_video", { version: "v1", from: 0, to: 2 })));
      if (!audio) expect(textOf(await ok(c, "playback_confirm", { receipt, heard: "Speech" }))).toContain("Describe only");
      await ok(c, "playback_confirm", { receipt, saw: "A title", ...(audio && { heard: "Speech" }) });
      expect(sent("/projects/prj_test/tasks/edit-task/events").at(-1)?.body).toMatchObject({
        data: { kind: audio ? "edit_heard" : "edit_watched", watched: true, confirmed: true },
      });
    } finally { await c.close(); }
  });

  it("writes a stretch of a recording, or of the edit, to the task folder as an MP4 for a model that watches", async () => {
    const { mkdtemp, readFile, realpath, rm } = await import("node:fs/promises");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const workDir = await realpath(await mkdtemp(join(tmpdir(), "scarlet-watch-")));
    let renders = 0;
    mock.state.extra = (req, res) => {
      if (req.path === "/projects/prj_test/watch-clip") {
        const body = req.body as { mediaId?: string; version?: string; from: number; to: number; slow?: number };
        // The edit's stretch is drawn from its preview: the first ask waits on the render.
        return reply(res, !body.mediaId && renders++ === 0 ? { state: "preparing", renderIds: ["r1"] } : clip(body));
      }
      return req.path === "/renders/r1" ? reply(res, { render: { id: "r1", state: "done" } }) : false;
    };
    mock.state.project.head = "v_watch";
    const c = await connect({ agent: "gemini", workDir, capabilities: { ...agentCapabilities("gemini", undefined, "gemini-4-neon"), files: true, briefTools: false }, author: { type: "agent", name: "gemini" } });
    try {
      const names = (await c.listTools()).tools.map(t => t.name);
      expect(names).toContain("watch_video");
      expect(names).not.toContain("watch");
      const source = JSON.parse(textOf(await ok(c, "watch_video", { mediaId: "m2", from: 20, to: 32 }))) as { watch: string; clock: string; seconds: number; how: string };
      expect(source).toMatchObject({ clock: "source", mediaId: "m2", from: 20, to: 32, seconds: 12 });
      expect(source.watch).toBe(join(workDir, "watch", "source-m2-20.00-32.00.mp4"));
      expect(source.how).toMatch(/file viewer.*top-left corner/s);
      expect(await readFile(source.watch, "utf8")).toBe("mp4-bytes");
      const head = mock.state.project.head!;
      const edited = JSON.parse(textOf(await ok(c, "watch_video", { from: 0, to: 8 }))) as { watch: string; version: string; earlierVersion?: string };
      expect(edited).toMatchObject({ clock: "edit", version: head, next: expect.stringContaining("only the editor can supply") });
      expect(edited.earlierVersion).toBeUndefined();
      const older = JSON.parse(textOf(await ok(c, "watch_video", { version: "older", from: 0, to: 8 }))) as { version: string; currentVersion?: string; earlierVersion?: string };
      expect(older).toMatchObject({ version: "older", currentVersion: head, earlierVersion: expect.stringContaining("different cut") });
      expect(sent("/projects/prj_test/watch-clip").map(r => r.body)).toEqual([
        { mediaId: "m2", from: 20, to: 32 },
        { version: head, from: 0, to: 8 },
        { version: head, from: 0, to: 8 },
        { version: "older", from: 0, to: 8 },
      ]);
      // Slowed for a closer look: the clip plays that many times longer, without sound.
      const slowed = JSON.parse(textOf(await ok(c, "watch_video", { mediaId: "m2", from: 20, to: 24, slow: 4 }))) as { watch: string; slow: number; plays: number; sound: string };
      expect(slowed).toMatchObject({ slow: 4, plays: 16, seconds: 4, sound: "A slowed clip has no sound." });
      expect(slowed.watch).toBe(join(workDir, "watch", "source-m2-20.00-24.00-slow4.mp4"));
      expect(sent("/projects/prj_test/watch-clip").at(-1)!.body).toEqual({ mediaId: "m2", from: 20, to: 24, slow: 4 });
      // Half an hour a clip, as it plays.
      expect(textOf(await call(c, "watch_video", { mediaId: "m2", from: 0, to: 1900 }))).toBe("Choose a stretch that plays for up to 30 minutes: 0–1900 plays for 31.7.");
      expect(textOf(await call(c, "watch_video", { mediaId: "m2", from: 0, to: 600, slow: 4 }))).toBe("Choose a stretch that plays for up to 30 minutes: 0–600 slowed 4 times plays for 40.0.");
    } finally { await c.close(); await rm(workDir, { recursive: true, force: true }); }
  });

  it("has a model that watches watch for a request whose model can't, and gives its words", async () => {
    let answer: unknown = { state: "seen", answer: "The lower third slides in at 4.0 s, just as he says “take action”.", by: { agent: "gemini", model: "gemini-4-neon" } };
    mock.state.extra = (req, res) => req.path === "/projects/prj_test/watch" ? reply(res, answer) : false;
    mock.state.project.head = "v_watch";
    const c = await connect({ taskId: edit.id, task: edit, watcher: { agent: "gemini", model: "gemini-4-neon" } });
    try {
      const names = (await c.listTools()).tools.map(t => t.name);
      expect(names).toContain("watch");
      expect(names).not.toContain("watch_video");
      const r = await ok(c, "watch", { mediaId: "m2", from: 20, to: 32, question: "When does the lower third land?" });
      expect(JSON.parse(textOf(r))).toEqual({ mediaId: "m2", from: 20, to: 32, seenBy: "gemini-4-neon", seen: "The lower third slides in at 4.0 s, just as he says “take action”." });
      expect(sent("/projects/prj_test/watch")[0]!.body).toEqual({ taskId: "edit-task", mediaId: "m2", from: 20, to: 32, question: "When does the lower third land?" });
      answer = { state: "watching", by: { agent: "gemini", model: "gemini-4-neon" } };
      expect(textOf(await ok(c, "watch", { from: 0, to: 8, question: "Does the cut at 4 s feel abrupt?" })))
        .toBe(`gemini-4-neon is still watching the edit (version ${mock.state.project.head}) 0–8 s. Call watch again with the same stretch and question for its answer.`);
      expect(sent("/projects/prj_test/watch")[1]!.body).toMatchObject({ version: mock.state.project.head });
      // “head” is the request's own latest version, as its task's header reads it, and never sent as the word itself.
      await ok(c, "watch", { version: "head", from: 0, to: 8, question: "Does the cut at 4 s feel abrupt?" });
      expect(sent("/projects/prj_test/watch")[2]!.body).toMatchObject({ version: mock.state.project.head });
      answer = { state: "seen", answer: "The chart follows the title.", by: { agent: "gemini", model: "gemini-4-neon" } };
      const earlier = JSON.parse(textOf(await ok(c, "watch", { version: "older", from: 1, to: 3, question: "What plays here?" })));
      expect(earlier).toMatchObject({ version: "older", currentVersion: "v_watch", earlierVersion: expect.stringContaining("different cut") });
      const latest = JSON.parse(textOf(await ok(c, "watch", { from: 1, to: 3, question: "What plays here?" })));
      expect(latest.next).toContain("only the editor can supply");
      expect(latest.earlierVersion).toBeUndefined();
      const heard = () => mock.state.events.filter(e => e.data?.kind === "edit_heard");
      expect(heard()).toEqual([]);
      answer = { state: "seen", heard: true, answer: "The speaker starts the next sentence.", by: { agent: "gemini", model: "gemini-4-neon" } };
      await ok(c, "watch", { from: 1, to: 3, question: "What plays here?" });
      expect(heard().map(e => e.data)).toEqual([{ kind: "edit_heard", confirmed: true, version: "v_watch", from: 1, to: 3 }]);
      // Progress announces the Vision helper once for the run rather than repeating for every passage.
      const progress = mock.state.events.filter(e => e.type === "log" && e.data?.kind === "editor_progress");
      expect(progress.map(e => e.text)).toEqual(["Vision · gemini-4-neon"]);
    } finally { await c.close(); }
    // A text-only main editor (no images) still gets watch and is told to use it whenever it needs to see what's on screen.
    const textOnly = await connect({ taskId: edit.id, task: edit, capabilities: { ...agentCapabilities("claude"), images: false }, watcher: { agent: "gemini", model: "gemini-4-neon", label: "Gemini 4 Neon" } });
    try {
      const watchTool = (await textOnly.listTools()).tools.find(t => t.name === "watch");
      expect(watchTool?.description).toContain("Scarlet's vision model");
      expect(watchTool?.description).not.toContain("Gemini 4 Neon");
      expect(watchTool?.description).toContain("You can't see pictures or watch video");
    } finally { await textOnly.close(); }
    // No watcher signed in: no tool.
    const none = await connect({ taskId: edit.id, task: edit });
    try { expect((await none.listTools()).tools.map(t => t.name)).not.toContain("watch"); } finally { await none.close(); }
  });

  it("keeps tool descriptions byte-identical when listener, watcher, or taskModels change", async () => {
    const a = await connect({
      taskId: "edit-a", task: Task.parse({ ...edit, id: "edit-a" }),
      listener: { agent: "gemini", model: "gemini-4-neon", label: "Gemini 4 Neon" },
      watcher: { agent: "gemini", model: "gemini-4-neon", label: "Gemini 4 Neon" },
      taskModels: [{ id: "motion-graphics", name: "Motion graphics", description: "Titles.", by: { agent: "gemini", model: "gemini-4-neon" } }],
    });
    const b = await connect({
      taskId: "edit-b", task: Task.parse({ ...edit, id: "edit-b" }),
      listener: { agent: "gemini", model: "gemini-4-carbon", label: "Gemini 4 Carbon" },
      watcher: { agent: "gemini", model: "gemini-4-carbon", label: "Gemini 4 Carbon" },
      taskModels: [
        { id: "cutting", name: "Cutting", description: "First cuts.", by: { agent: "claude", model: "opus" } },
        { id: "color", name: "Color", description: "Grading.", by: { agent: "gemini", model: "gemini-4-carbon" } },
      ],
    });
    try {
      expect(await a.listTools()).toEqual(await b.listTools());
    } finally { await Promise.all([a.close(), b.close()]); }
  });

  it("batches multiple passages on listen and multiple stretches on watch in one call", async () => {
    mock.state.project.head = "v_batch";
    mock.state.extra = (req, res) => {
      if (req.path === "/projects/prj_test/listen") {
        const body = req.body as { from: number; to: number; question: string };
        return reply(res, { state: "heard", answer: `heard ${body.from}-${body.to}: ${body.question}`, by: { agent: "gemini", model: "gemini-4-neon" } });
      }
      if (req.path === "/projects/prj_test/watch") {
        const body = req.body as { from: number; to: number; question: string; version?: string };
        if (body.from === 30) return reply(res, { state: "watching", by: { agent: "gemini", model: "gemini-4-neon" } });
        return reply(res, { state: "seen", answer: `seen ${body.from}-${body.to}: ${body.question}`, by: { agent: "gemini", model: "gemini-4-neon" } });
      }
      return false;
    };
    const c = await connect({ taskId: edit.id, task: edit, listener: { agent: "gemini", model: "gemini-4-neon" }, watcher: { agent: "gemini", model: "gemini-4-neon" } });
    try {
      const listenRes = JSON.parse(textOf(await ok(c, "listen", {
        mediaId: "m2",
        passages: [
          { from: 10, to: 15, question: "How does the take end?" },
          { from: 20, to: 26, question: "Is there a breath?" },
        ],
      }))) as { mediaId: string; results: Array<{ from: number; to: number; heard: string }> };
      expect(listenRes.mediaId).toBe("m2");
      expect(listenRes.results).toHaveLength(2);
      expect(listenRes.results[0]).toMatchObject({ from: 10, to: 15, heard: "heard 10-15: How does the take end?" });
      expect(listenRes.results[1]).toMatchObject({ from: 20, to: 26, heard: "heard 20-26: Is there a breath?" });

      const watchRes = JSON.parse(textOf(await ok(c, "watch", {
        stretches: [
          { from: 5, to: 12, question: "Does the lower third clear the face?" },
          { from: 30, to: 40, question: "How does the demo play?" },
        ],
      }))) as { version: string; results: Array<{ from: number; to: number; seen?: string; watching?: string }> };
      expect(watchRes.version).toBe("v_batch");
      expect(watchRes.results).toHaveLength(2);
      expect(watchRes.results[0]).toMatchObject({ from: 5, to: 12, seen: "seen 5-12: Does the lower third clear the face?" });
      expect(watchRes.results[1]).toMatchObject({ from: 30, to: 40, watching: expect.stringContaining("still watching") });
    } finally { await c.close(); }
  });

  it("delivers timestamped pictures and matching sound to an inline Vision helper in bounded pages", async () => {
    mock.state.extra = (req, res) => {
      const { from, to, mediaId } = (req.body ?? {}) as { from: number; to: number; mediaId: string };
      if (req.path.endsWith("/contact-sheet")) return reply(res, { state: "ready", windows: [
        { id: mediaId, clock: "source", range: { start: from, end: to }, timestamps: [from, to - 0.1], jpeg: "/9j/" },
      ] });
      if (req.path.endsWith("/source-audio")) return reply(res, { wav: "UklGRg==" });
      return false;
    };
    const check = Task.parse({ ...base, id: "samples", agent: "codex", model: "sample-review", kind: "listen_check",
      inputModalities: ["text", "image", "audio"], instruction: "Review m2",
      context: { checksTaskId: "edit-task", watchCheck: { mediaId: "m2", from: 20, to: 32, question: "What happens?" } } });
    const c = await connect({ agent: "codex", taskId: check.id, task: check, fetch: async () => new Response("jpeg") });
    try {
      expect((await c.listTools()).tools.map(t => t.name)).toEqual(["watch_video"]);
      const page = await ok(c, "watch_video", { mediaId: "m2", from: 20, to: 32 });
      expect(page.content.map(b => b.type)).toContain("image");
      expect(page.content.map(b => b.type)).toContain("audio");
      expect(textOf(page)).toContain("nextFrom");
      expect(sent("/projects/prj_test/tasks/samples/events").at(-1)?.body).toMatchObject({
        data: { kind: "helper_delivery", mediaId: "m2", from: 20, to: 28, frames: true, video: false, audio: true },
      });
      const slow = await ok(c, "watch_video", { mediaId: "m2", from: 28, to: 29, slow: 4 });
      expect(slow.content.some(b => b.type === "audio")).toBe(true);
      expect(slow.content.filter(b => b.type === "image")).toHaveLength(4);
      const look = await ok(c, "watch_video", { mediaId: "m1", from: 1, to: 2, fps: "source" });
      expect(look.content.filter(b => b.type === "image")).toHaveLength(12);
      expect(sent("/projects/prj_test/source-audio").at(-1)?.body).toMatchObject({ mediaId: "m1", from: 1, to: 1.4 });
      expect(sent("/projects/prj_test/watch-clip")).toHaveLength(0);
    } finally { await c.close(); }
  });

  it("pins inline pictures and mixed sound to the same edit and handles silent references", async () => {
    mock.state.extra = (req, res) => {
      if (req.path.endsWith("/timeline-pictures")) {
        const { times } = req.body as { times: number[] };
        return reply(res, { pictures: times.map(time => ({ time, jpeg: "/9j/" })) });
      }
      if (req.path.endsWith("/edit-audio")) return reply(res, { state: "ready", version: "v5", from: 1, to: 1.4, wav: "UklGRg==" });
      if (req.path === "/learn/study") return reply(res, { learnSession: { videos: [{ id: "ref", hasAudio: false, fps: 24 }] } });
      return false;
    };
    for (const reference of [false, true]) {
      const target = reference ? { learnSessionId: "study", learnVideoId: "ref" } : { version: "v5" };
      const check = Task.parse({ ...base, id: "vision", agent: "codex", model: "sample-review", kind: "listen_check",
        inputModalities: ["image", "audio"], instruction: "Review",
        context: { checksTaskId: "edit-task", watchCheck: { ...target, from: 1, to: 3, question: "What appears?" } } });
      const c = await connect({ agent: "codex", taskId: check.id, task: check, fetch: async () => new Response("frame") });
      try {
        const page = reference ? await ok(c, "learn_video_clip", { videoId: "ref", from: 1, to: 3 })
          : await ok(c, "watch_video", { version: "v5", from: 1, to: 3 });
        expect(page.content.filter(b => b.type === "image")).toHaveLength(12);
        expect(textOf(page)).toContain(reference ? '"nextFrom":1.5' : '"nextFrom":1.4');
        expect(page.content.some(b => b.type === "audio")).toBe(!reference);
        expect(sent("/projects/prj_test/tasks/vision/events").at(-1)?.body).toMatchObject({
          data: { kind: "helper_delivery", ...target, frames: true, video: false, audio: !reference },
        });
      } finally { await c.close(); }
    }
    expect(sent("/projects/prj_test/edit-audio")[0]!.body).toEqual({ version: "v5", from: 1, to: 1.4 });
  });

  it("gives the run that watches the stretch as a file and nothing else", async () => {
    mock.state.extra = (req, res) => req.path === "/projects/prj_test/watch-clip"
      ? reply(res, { ...clip(req.body as Parameters<typeof clip>[0]), to: 30, sound: false }) : false;
    const check = Task.parse({ ...base, id: "watch-task", agent: "gemini", model: "gemini-4-neon", kind: "listen_check", instruction: "Watch m2",
      context: { checksTaskId: "edit-task", watchCheck: { mediaId: "m2", from: 20, to: 32, question: "When does the lower third land?" } } });
    const c = await connect({ agent: "gemini", taskId: check.id, task: check, capabilities: agentCapabilities("gemini", undefined, "gemini-4-neon"), author: { type: "agent", name: "gemini" } });
    try {
      expect((await c.listTools()).tools.map(t => t.name)).toEqual(["watch_video"]);
      await ok(c, "watch_video", { mediaId: "m2", from: 20, to: 32 });
      expect(sent("/projects/prj_test/tasks/watch-task/events").at(-1)?.body).toMatchObject({
        data: { kind: "helper_delivery", mediaId: "m2", from: 20, to: 30, slow: 1, video: true, audio: false },
      });
    } finally { await c.close(); }
  });

  it.each(["learn_video_audio", "learn_video_clip"])("records the reference and delivered channels for a %s helper", async name => {
    const target = { learnSessionId: "study", learnVideoId: "video", from: 10, to: 25, question: "What happens here?" };
    const video = name === "learn_video_clip";
    const check = Task.parse({ ...base, id: "learn-helper", agent: "gemini", kind: "listen_check", instruction: "Study this reference.",
      context: { checksTaskId: "study-task", ...(video ? { watchCheck: target } : { listenCheck: target }) } });
    const c = await connect({ agent: "gemini", taskId: check.id, task: check, fetch: async () => new Response("clip") });
    try {
      await ok(c, name, { videoId: "video", from: 10, to: 25 });
      expect(sent("/projects/prj_test/tasks/learn-helper/events").at(-1)?.body).toMatchObject({
        data: { kind: "helper_delivery", learnSessionId: "study", learnVideoId: "video", from: 10, to: 25, audio: true, video },
      });
    } finally { await c.close(); }
  });
});

describe("sound_picture", () => {
  it("shows a passage as waveform and spectrogram with its words, and a model that can hear gets the audio with it", async () => {
    const layout = { width: 1280, height: 768, pixelsPerSecond: 320, rows: [{ shows: "recorded", top: 0, bottom: 384, left: 0, right: 1280, seconds: 4 }] };
    mock.state.extra = (req, res) => req.path === "/projects/prj_test/sound-picture" ? reply(res, { jpeg: "/9j/", layout })
      : req.path === "/projects/prj_test/source-audio" ? reply(res, { wav: "UklGRg==" }) : false;
    mock.state.transcripts = { m1: transcript };
    const seeing = await connect();
    try {
      const r = await ok(seeing, "sound_picture", { mediaId: "m1", from: 0.4, to: 1.45, remove: [{ start: 0.55, end: 1.05 }] });
      expect(r.content).toEqual([{ type: "text", text: JSON.stringify({ mediaId: "m1", from: 0.4, to: 1.45, ...layout }) }, { type: "image", mimeType: "image/jpeg", data: "/9j/" }]);
      // The words in the passage go with the request, so the picture can name them.
      expect(sent("/projects/prj_test/sound-picture")[0]!.body).toEqual({ mediaId: "m1", from: 0.4, to: 1.45, remove: [{ start: 0.55, end: 1.05 }],
        words: [{ text: "Hello", start: 0.2, end: 0.5 }, { text: "everyone", start: 0.6, end: 1.0 }, { text: "welcome", start: 1.1, end: 1.4 }] });
      expect(sent("/projects/prj_test/source-audio")).toHaveLength(0);
    } finally { await seeing.close(); }
    const listening = await hearing();
    try {
      const r = await ok(listening, "sound_picture", { mediaId: "m1", from: 0.4, to: 1.45 });
      expect(r.content.map(c => c.type)).toEqual(["text", "image", "audio"]);
      expect(sent("/projects/prj_test/source-audio").at(-1)!.body).toEqual({ mediaId: "m1", from: 0.4, to: 1.45 });
    } finally { await listening.close(); }
  });

  it("draws the same passage on several recordings in one call, each after its own line", async () => {
    const layout = { width: 1280, height: 384, pixelsPerSecond: 320, rows: [{ shows: "recorded", top: 0, bottom: 384, left: 0, right: 1280, seconds: 4 }] };
    mock.state.extra = (req, res) => req.path !== "/projects/prj_test/sound-picture" ? false
      : (req.body as { mediaId: string }).mediaId === "gone" ? reply(res, { error: { code: "not_found", message: "media not found" } }, 404)
      : reply(res, { jpeg: `/9j/${(req.body as { mediaId: string }).mediaId}`, layout });
    mock.state.transcripts = { m1: transcript };
    const seeing = await connect();
    try {
      const r = await ok(seeing, "sound_picture", { mediaIds: ["m1", "m2", "gone"], from: 1, to: 5 });
      expect(r.content.map(c => c.type)).toEqual(["text", "image", "text", "image", "text"]);
      expect(r.content[1]).toMatchObject({ data: "/9j/m1" });
      expect(r.content[2]).toEqual({ type: "text", text: JSON.stringify({ mediaId: "m2", from: 1, to: 5, ...layout }) });
      expect(r.content[3]).toMatchObject({ data: "/9j/m2" });
      expect(JSON.parse((r.content[4] as { text: string }).text)).toEqual({ mediaId: "gone", error: expect.stringContaining("media not found") });
      expect(sent("/projects/prj_test/sound-picture").map(req => (req.body as { mediaId: string }).mediaId).sort()).toEqual(["gone", "m1", "m2"]);
      // Up to four pictures come in one call.
      expect((await call(seeing, "sound_picture", { mediaIds: ["m1", "m2", "m3", "m4", "m5"], from: 1, to: 5 })).isError).toBe(true);
    } finally { await seeing.close(); }
  });
});

describe("review notes", () => {
  const author = { type: "human" as const, name: "Dana" };
  const notes: Note[] = [
    { id: "n1", projectId: "prj_test", version: "v3", time: 12.5, end: 14, clipIds: ["clip_a", "clip_b"], text: "Trim the pause here.", author, assignedTo: "claude",
      changeId: "chg_7", state: "open", replies: [{ text: "Tightened to half a second.", author: { type: "agent", name: "claude" } }] },
    { id: "n2", projectId: "prj_test", version: "v3", time: 40, clipIds: [], text: "Good take.", author, state: "resolved" },
  ];
  beforeEach(() => { mock.state.notes = structuredClone(notes); });

  it("lists each note with where it is pinned, what it is about and its replies", async () => {
    const c = await connect();
    try {
      expect(textOf(await ok(c, "notes_list"))).toBe("2 note(s):\n"
        + "n1 [open] @12.50–14.00 s on v3 clips clip_a,clip_b about chg_7 for claude by Dana: Trim the pause here. | reply from claude: Tightened to half a second.\n"
        + "n2 [resolved] @40.00 s on v3 by Dana: Good take.");
      // A state narrows the list at the engine.
      expect(textOf(await ok(c, "notes_list", { state: "resolved" }))).toBe("1 note(s):\nn2 [resolved] @40.00 s on v3 by Dana: Good take.");
      expect(sent("/projects/prj_test/notes", "GET").map(r => r.query.get("state"))).toEqual([null, "resolved"]);
    } finally { await c.close(); }
  });

  it("replies as the agent running the session and reports the note's state", async () => {
    const c = await connect();
    try {
      expect(textOf(await ok(c, "note_reply", { noteId: "n1", text: "Cut it to 0.4 s." }))).toBe("Replied to note n1; it is open.");
      expect(sent("/projects/prj_test/notes/n1/reply")[0]!.body).toEqual({ text: "Cut it to 0.4 s.", author: { type: "agent", id: "claude", name: "claude", model: "opus" } });
      const missing = await call(c, "note_reply", { noteId: "n9", text: "Done." });
      expect(missing.isError).toBe(true);
      expect(textOf(missing)).toBe("Scarlet server error 404 (not_found): note");
    } finally { await c.close(); }
  });

  it("resolves a note and leaves the others as they were", async () => {
    const c = await connect();
    try {
      expect(textOf(await ok(c, "note_resolve", { noteId: "n1" }))).toBe("Note n1 is resolved.");
      expect(sent("/projects/prj_test/notes/n1", "PATCH")[0]!.body).toEqual({ state: "resolved" });
      expect(textOf(await ok(c, "notes_list", { state: "open" }))).toBe("0 note(s):\n");
      expect((await call(c, "note_resolve", { noteId: "n9" })).isError).toBe(true);
    } finally { await c.close(); }
  });
});

describe("tool annotations", () => {
  // Every tool that saves an edit, a recommendation, a file or a message to the editor. A harness may retry or
  // run the others in parallel without asking, so a new tool is placed here or among the reads on purpose.
  const writes = ["timeline_propose", "timeline_first_cut", "timeline_sync_multicam", "timeline_switch_cameras", "timeline_crossfade_audio", "timeline_transition", "timeline_framing", "timeline_picture_sync", "version_create", "captions_generate", "captions_import_srt", "dialogue_apply_cuts", "dialogue_check_repeats", "dialogue_review_save",
    "dialogue_revise_cut", "edit_flag", "note_reply", "note_resolve", "render_request", "screen_area", "task_log", "task_question", "hand_off", "learning_suggest", "skill_save_from_change", "skill_save_edit", "asset_add", "lut_create", "export_otio",
    "graphic_render", "image_generate", "image_prepare_references", "image_submit", "style_guide_save", "style_guide_update", "style_guide_preview_render", "style_guide_preview_backdrop", "style_guide_sound_import", "style_guide_media_import", "transcript_fix",
    "learn_save_draft", "learn_preview_render", "media_find", "media_import", "narration_generate",
    "edit_manage", "mix_manage", "version_restore", "task_manage", "project_update", "media_manage", "note_manage", "learning_manage", "skill_manage", "style_guide_manage", "settings_update", "export_manage"];
  const every = EDITING_TOOL_GROUPS.flatMap(g => [...g.tools] as string[]);

  it("gives every tool an input schema a harness can convert: no array that lists an item per position", async () => {
    const c = await connect({ agent: "codex", capabilities: { images: true, audio: true, files: true }, author: { type: "agent", name: "codex" } });
    try {
      const { tools } = await c.listTools();
      expect(tools.map(t => t.name)).toEqual(expect.arrayContaining(["timeline_framing", "media_frame"]));
      const positional: string[] = [];
      const walk = (node: unknown, path: string) => {
        if (!node || typeof node !== "object") return;
        for (const [key, value] of Object.entries(node)) {
          if ((key === "items" && Array.isArray(value)) || key === "prefixItems") positional.push(path);
          walk(value, `${path}.${key}`);
        }
      };
      for (const t of tools) walk(t.inputSchema, t.name);
      expect(positional).toEqual([]);
    } finally { await c.close(); }
  });

  it("shows every tool's numbers filled in: no description or parameter reads a placeholder", async () => {
    // dialogue_check_repeats was written as a plain string, so its model read "within ${RESTART_WITHIN_SECONDS} s" and
    // "(${SILENCE_LEFT_SECONDS} s when omitted)" until 2026-11-21.
    const task = Task.parse({ id: "number-task", state: "running", projectId: "prj_test", kind: "edit", agent: "codex", instruction: "/first-cut-dialogue",
      context: {}, createdBy: { type: "human", name: "Editor" } });
    const c = await connect({ agent: "codex", taskId: task.id, task, capabilities: { images: true, audio: true, files: true }, author: { type: "agent", name: "codex" } });
    try {
      const { tools } = await c.listTools();
      expect(tools.map(t => t.name)).toContain("dialogue_check_repeats");
      expect(tools.filter(t => JSON.stringify([t.description, t.inputSchema]).includes("${")).map(t => t.name)).toEqual([]);
      expect(tools.find(t => t.name === "dialogue_check_repeats")!.description).toContain("within 12 s");
    } finally { await c.close(); }
  });

  it.each(["claude", "codex", "gemini", "opencode"])("lists every parameter %s's model is shown with its own type: no $ref, no untyped branch", async agent => {
    // A run's session, which has the tools only a request has.
    const task = Task.parse({ id: "typed-task", state: "running", projectId: "prj_test", kind: "edit", agent, instruction: "/first-cut-dialogue",
      context: {}, createdBy: { type: "human", name: "Editor" } });
    const c = await connect({ agent, taskId: task.id, task, author: { type: "agent", id: agent, name: agent } });
    try {
      const tools = [...(await c.listTools()).tools, ...await reachableTools(c)];
      expect(tools.map(t => t.name)).toEqual(expect.arrayContaining(["dialogue_check_join", "dialogue_apply_cuts", "timeline_propose", "captions_generate"]));
      const untyped: string[] = [];
      const walk = (node: unknown, path: string) => {
        if (!node || typeof node !== "object") return;
        if ("$ref" in node) untyped.push(`${path} is a $ref`);
        for (const [key, value] of Object.entries(node)) {
          if (key === "anyOf" && Array.isArray(value)) value.forEach((branch, i) => { if (!branch?.type) untyped.push(`${path}.anyOf[${i}] has no type`); });
          walk(value, `${path}.${key}`);
        }
      };
      for (const t of tools) walk(t.inputSchema, t.name);
      // Gemini reads each parameter as a line of tool_help: one written as `any` or as raw JSON schema reads untyped.
      const lines = (node: { properties?: Record<string, { type?: string }> }, path: string): void => {
        for (const [name, field] of Object.entries(node.properties ?? {})) {
          if (!field.type) untyped.push(`${path}.${name} has no type in tool_help`);
          lines(field, `${path}.${name}`);
        }
      };
      if (agent === "gemini") for (const t of tools) lines(t.inputSchema as Parameters<typeof lines>[0], t.name);
      expect(untyped).toEqual([]);
    } finally { await c.close(); }
  });

  it("offers the breath after the last kept word as the model's call, cut by default, wherever a word reference's cut is placed", async () => {
    // Whether a breath before the quiet plays is taste: the stock skill cuts it, and an editor's skill can keep it (2026-11-21).
    const task = Task.parse({ id: "breath-task", state: "running", projectId: "prj_test", kind: "edit", agent: "codex", instruction: "/first-cut-dialogue",
      context: {}, createdBy: { type: "human", name: "Editor" } });
    const c = await connect({ agent: "codex", taskId: task.id, task, author: { type: "agent", id: "codex", name: "codex" }, capabilities: { ...agentCapabilities("codex"), briefTools: false } });
    try {
      const { tools } = await c.listTools();
      for (const name of ["dialogue_check_join", "dialogue_apply_cuts"]) {
        const schema = tools.find(t => t.name === name)!.inputSchema as { properties: Record<string, { type?: string; enum?: string[]; description?: string }>; required?: string[] };
        expect(schema.properties.breath, name).toMatchObject({ type: "string", enum: ["cut", "keep"] });
        expect(schema.properties.breath!.description, name).toMatch(/^A breath after the last kept word.*cut \(the default\).*keep .*Your skill says which\.$/);
        expect(schema.required ?? [], name).not.toContain("breath");
      }
    } finally { await c.close(); }
  });

  it("marks exactly the tools that change something as writes, and nothing as destructive", () => {
    expect(every.filter(name => !toolAnnotations(name).readOnlyHint).sort()).toEqual([...writes].sort());
    for (const name of every.filter(n => n !== "web_image" && n !== "web_capture" && n !== "web_video" && !n.startsWith("narration_"))) {
      const a = toolAnnotations(name);
      // A read may be repeated; a write may not, and every edit stays reversible.
      expect(a).toMatchObject({ idempotentHint: a.readOnlyHint, destructiveHint: false, openWorldHint: false });
    }
    // A page, image, or video from the web changes nothing in the project, and reads the open web, which may say something else next time.
    expect(toolAnnotations("web_image")).toEqual({ readOnlyHint: true, destructiveHint: false, idempotentHint: false, openWorldHint: true });
    expect(toolAnnotations("web_capture")).toEqual({ readOnlyHint: true, destructiveHint: false, idempotentHint: false, openWorldHint: true });
    expect(toolAnnotations("web_video")).toEqual({ readOnlyHint: true, destructiveHint: false, idempotentHint: false, openWorldHint: true });
    expect(toolAnnotations("narration_options")).toEqual(toolAnnotations("web_image"));
    expect(toolAnnotations("narration_generate")).toEqual({ readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true });
    // A name Scarlet doesn't know is never taken for a read.
    expect(toolAnnotations("timeline_delete_everything").readOnlyHint).toBe(false);
  });

  it("registers each tool with its annotation", async () => {
    const task = Task.parse({ id: "skill-task", state: "running", projectId: "prj_test", kind: "skill_edit", agent: "codex", instruction: "Shorter pauses",
      context: { skillId: "skl_1" }, hostId: "host_a", createdBy: { type: "human", name: "Editor" } });
    const styleGuideTask = Task.parse({ ...task, id: "style-guide-task", kind: "style_guide_edit", instruction: "Warm editorial look", context: { styleGuideId: "sg_1" } });
    const learnCodexTask = Task.parse({ ...task, id: "learn-codex-task", kind: "learn_from_video", instruction: "Study reference", context: { learnSessionId: "lrn_1" } });
    const learnGeminiTask = Task.parse({ ...task, id: "learn-gemini-task", kind: "learn_from_video", agent: "gemini", instruction: "Study reference", context: { learnSessionId: "lrn_1" } });
    const check = Task.parse({ ...task, id: "check-task", kind: "learning_check", context: { checksTaskId: "asked-task" } });
    const edit = Task.parse({ ...task, id: "edit-task", kind: "edit", instruction: "Add B-roll", startedAt: "2026-12-10T00:00:00Z", context: {} });
    const imageGenTask = Task.parse({ ...task, id: "image-gen-task", kind: "image_generate", agent: "gemini", instruction: "Generate image", context: { imageGenerate: { jobId: "img_1", prompt: "Simple geometric emblem" } } });
    const sessions = [await hearing(), await connect({ agent: "codex", taskId: task.id, task }), await connect({ agent: "codex", taskId: styleGuideTask.id, task: styleGuideTask }),
      await connect({ agent: "codex", taskId: learnCodexTask.id, task: learnCodexTask, listener: { agent: "gemini" }, watcher: { agent: "gemini" } }),
      await connect({ agent: "gemini", taskId: learnGeminiTask.id, task: learnGeminiTask, capabilities: { ...agentCapabilities("gemini", undefined, "gemini-4-neon"), files: true, briefTools: false } }),
      await connect({ agent: "codex", taskId: check.id, task: check }),
      await connect({ agent: "codex", taskId: edit.id, task: edit, capabilities: { ...agentCapabilities("codex"), briefTools: false } }), await connect({ taskId: edit.id, task: edit, listener: { agent: "gemini" }, watcher: { agent: "gemini" }, imageGenerator: { agent: "gemini" },
        taskModels: [{ id: "motion-graphics", name: "Motion graphics", by: { agent: "gemini" } }] }),
      await connect({ agent: "gemini", taskId: imageGenTask.id, task: imageGenTask, capabilities: { ...agentCapabilities("gemini"), files: true, briefTools: false } }),
      await connect({ agent: "gemini", taskId: edit.id, capabilities: { ...agentCapabilities("gemini", undefined, "gemini-4-neon"), files: true, briefTools: false } })];
    try {
      const tools = (await Promise.all(sessions.map(c => c.listTools()))).flatMap(l => l.tools);
      // The hearing session lists every editing tool; the skill request adds the tool that saves its revision, the
      // check that reads a request the one that offers a rule, the edit request the one that captures a page, and a
      // request whose model can't hear or watch, with a model signed in that can, the ones that have it listen and watch,
      // with work the editor gave another model, the one that hands it off, and a model that watches, the one it watches with.
      expect([...new Set(tools.map(t => t.name))].sort()).toEqual(every.filter(name => name !== "skill_save_from_change").sort());
      for (const t of tools) expect(t.annotations, t.name).toEqual(toolAnnotations(t.name));
    } finally { await Promise.all(sessions.map(c => c.close())); }
  });

  it("gives spoken instruction checks read tools only and records the returned frames", async () => {
    const check = Task.parse({ state: "running", projectId: "prj_test", agent: "claude", hostId: "host_a", createdBy: { type: "scarlet", name: "Scarlet" },
      id: "spoken", kind: "instruction_check", instruction: "Check this edit", context: { checksTaskId: "edit-task" } });
    mock.state.extra = (req, res) => req.path === "/projects/prj_test/timeline-pictures"
      ? reply(res, { pictures: [{ time: 3.5, jpeg: "/9j/" }] }) : false;
    const client = await connect({ taskId: check.id, task: check });
    try {
      const tools = (await client.listTools()).tools;
      const names = tools.map(t => t.name);
      expect(names.sort()).toEqual(["timeline_at", "timeline_frame", "timeline_get", "timeline_transcript", "transcript_get"]);
      expect(tools.find(t => t.name === "timeline_frame")!.inputSchema.properties).not.toHaveProperty("ops");
      await ok(client, "timeline_frame", { version: "v7", times: [3.5, 12] });
      expect(sent("/projects/prj_test/timeline-pictures")[0]!.body).toEqual({ version: "v7", times: [3.5, 12], width: 1280 });
      expect(mock.requests.findLast(r => r.path.endsWith("/tasks/spoken/events"))?.body).toMatchObject({ data: { kind: "instruction_evidence", version: "v7", times: [3.5] } });
    } finally { await client.close(); }
  });

  it("gives the final review read tools only, and ears and eyes to a model that has them", async () => {
    const reads = ["frame_contact_sheet", "frame_contact_sheet_batch", "media_frame", "screen_reading", "screen_text", "skills_list", "style_guide_get", "timeline_at", "timeline_frame",
      "timeline_get", "timeline_join_audit", "timeline_transcript", "transcript_search"];
    for (const [agent, more] of [["claude", []], ["gemini", ["source_audio", "watch_video", "playback_confirm"]]] as const) {
      const check = Task.parse({ state: "running", projectId: "prj_test", agent, hostId: "host_a", createdBy: { type: "scarlet", name: "Scarlet" },
        id: "watch-rev", kind: "watch_review_check", instruction: "Review the finished edit", context: { checksTaskId: "edit-task", finalReview: true } });
      const client = await connect({ taskId: check.id, task: check, agent, workDir: tmpdir(),
        ...(agent === "gemini" && { capabilities: { ...agentCapabilities("gemini", undefined, "gemini-4-neon"), briefTools: false } }) });
      try {
        const tools = (await client.listTools()).tools;
        const names = tools.map(t => t.name);
        expect(names.filter(n => n !== "tool_help").sort()).toEqual([...reads, ...more].sort());
        expect(tools.find(t => t.name === "timeline_frame")!.inputSchema.properties).not.toHaveProperty("ops");
      } finally { await client.close(); }
    }
  });

  it("lets the check that sorts a request read the editor's skills and nothing else", async () => {
    const check = Task.parse({ state: "running", projectId: "prj_test", agent: "claude", hostId: "host_a", createdBy: { type: "scarlet", name: "Scarlet" },
      id: "layer-task", kind: "layer_check", instruction: "Which parts?", context: { checksTaskId: "edit-task" } });
    const client = await connect({ taskId: check.id, task: check });
    try {
      expect((await client.listTools()).tools.map(t => t.name)).toEqual(["skills_list"]);
    } finally { await client.close(); }
  });

  it("sends a few small tools whole from the start of a request and every tool of a side check, each under Claude Code's cut", async () => {
    const base = { state: "running", projectId: "prj_test", agent: "claude", hostId: "host_a", createdBy: { type: "human", name: "Editor" } } as const;
    const edit = Task.parse({ ...base, id: "edit-task", kind: "edit", instruction: "Cut the dialogue", context: {} });
    const area = Task.parse({ ...base, id: "area-task", kind: "area_check", instruction: "What may viewers see", context: { checksTaskId: "edit-task" } });
    const [request, check] = [await connect({ taskId: edit.id, task: edit }), await connect({ taskId: area.id, task: area })];
    try {
      const loaded = (tools: Awaited<ReturnType<Client["listTools"]>>["tools"]) => tools.filter(t => t._meta?.["anthropic/alwaysLoad"] === true);
      const requestTools = (await request.listTools()).tools;
      expect(loaded(requestTools).map(t => t.name).sort()).toEqual([...ALWAYS_LOADED_TOOLS].sort());
      // The rest load when the model looks them up, so a tool search costs a turn only where it saves one.
      expect(requestTools.length).toBeGreaterThan(20);
      const checkTools = (await check.listTools()).tools;
      expect(loaded(checkTools).map(t => t.name)).toEqual(checkTools.map(t => t.name));
      for (const t of [...loaded(requestTools), ...checkTools]) expect(t.description!.length, t.name).toBeLessThanOrEqual(4096);
    } finally { await Promise.all([request.close(), check.close()]); }
  });
});

describe("timeline_join_audit", () => {
  it("audits forty joins a call and says where the next page starts", async () => {
    // Forty-six one-second pieces of the camera, each from a second later in the source: 45 joins.
    const tl = emptyTimeline("prj_test");
    tl.version = "pieces";
    tl.tracks[1]!.clips = Array.from({ length: 46 }, (_, i) => makeMediaClip("m1", i * 2, i * 2 + 1, i));
    mock.state.timeline = tl;
    mock.state.waveform = (mediaId, from, to, points) => ({ mediaId, from, to, peaks: Array(points).fill(.001), rms: Array(points).fill(.001), speechActivity: [] });
    const c = await connect();
    try {
      const first = JSON.parse(textOf(await ok(c, "timeline_join_audit")));
      expect(first).toMatchObject({ version: "pieces", joins: 45, clean: 40, next: "Call again with from=40.002" });
      expect(first.audits.map((a: { join: number }) => a.join)).toEqual(Array.from({ length: 40 }, (_, i) => i + 1));
      const rest = JSON.parse(textOf(await ok(c, "timeline_join_audit", { from: 40.002 })));
      // The next page starts after the last join audited, and its joins keep their numbers among all the edit's.
      expect(rest.audits.map((a: { join: number; at: number }) => [a.join, a.at])).toEqual([[41, 41], [42, 42], [43, 43], [44, 44], [45, 45]]);
      expect(rest).toMatchObject({ joins: 5, clean: 5 });
      expect(rest).not.toHaveProperty("next");
      // The playback transcript read from there gives each of those joins the same number, and counts the five it shows.
      const read = textOf(await ok(c, "timeline_transcript", { from: 40.002 }));
      expect(read).toContain("0 words, 5 joins.\n‖ join 41 at 41.00 ");
      expect(read.split("\n").at(-1)).toContain("‖ join 45 at 45.00 ");
      // Narrowed to times with no join, it says so instead of returning an empty audit.
      expect(textOf(await ok(c, "timeline_join_audit", { at: [10.5] }))).toBe("No joins on version pieces at those times.");
      const both = await call(c, "timeline_join_audit", { changeId: "chg_1", version: "pieces" });
      expect(textOf(both)).toContain("Give changeId or version, not both.");
    } finally { await c.close(); }
  });

  it("pages timeline_transcript to stay within caps.resultChars", async () => {
    const words = Array.from({ length: 400 }, (_, i) => ({
      text: `word_${String(i).padStart(3, "0")}`,
      start: i * 0.2,
      end: i * 0.2 + 0.15,
    }));
    mock.state.transcripts.m1 = {
      id: "t-long",
      mediaId: "m1",
      segments: [{ id: "s1", start: 0, end: 80, text: words.map(w => w.text).join(" "), words }],
    };
    const tl = emptyTimeline("prj_test");
    tl.version = "long";
    tl.tracks[1]!.clips = [makeMediaClip("m1", 0, 80, 0)];
    mock.state.timeline = tl;
    const c = await connect({
      agent: "gemini",
      capabilities: { images: true, audio: false, files: false, plan: false, resultChars: 2_000 },
    });
    try {
      const first = textOf(await ok(c, "timeline_transcript", { detail: "words" }));
      expect(first.length).toBeLessThanOrEqual(2_000);
      const next = /Showing (\d+) of 400 words; continue with from=([\d.]+)\./.exec(first);
      expect(next).not.toBeNull();
      expect(Number(next![1])).toBeGreaterThan(0);
      expect(Number(next![1])).toBeLessThan(400);
      const second = textOf(await ok(c, "timeline_transcript", { detail: "words", from: Number(next![2]) }));
      expect(second.length).toBeLessThanOrEqual(2_000);
      expect(second).toContain(`#${next![1]} `);
    } finally { await c.close(); }
  });

  it("pages timeline_transcript without skipping a word said over the last one a page shows", async () => {
    // Two speakers on two mics: each short “yeah” on m2 starts and ends inside a longer word on m1.
    const long = Array.from({ length: 200 }, (_, i) => ({ text: `long_${String(i).padStart(3, "0")}`, start: i * 0.2, end: i * 0.2 + 0.19 }));
    const short = Array.from({ length: 200 }, (_, i) => ({ text: `yeah_${String(i).padStart(3, "0")}`, start: i * 0.2 + 0.05, end: i * 0.2 + 0.1 }));
    mock.state.transcripts.m1 = { id: "t-long", mediaId: "m1", segments: [{ id: "s1", start: 0, end: 40, text: "long", words: long }] };
    mock.state.transcripts.m2 = { id: "t-short", mediaId: "m2", segments: [{ id: "s2", start: 0, end: 40, text: "yeah", words: short }] };
    const tl = emptyTimeline("prj_test");
    tl.version = "crosstalk";
    tl.tracks[1]!.clips = [makeMediaClip("m1", 0, 40, 0)];
    tl.tracks.push({ id: "a2", kind: "audio", name: "Mic", muted: false, hidden: false, clips: [makeMediaClip("m2", 0, 40, 0)] } as Timeline["tracks"][number]);
    mock.state.timeline = tl;
    const c = await connect({ agent: "gemini", capabilities: { images: true, audio: false, files: false, plan: false, resultChars: 2_000 } });
    try {
      const seen = new Set<string>();
      let from: number | undefined;
      for (let page = 0; page < 100; page++) {
        const read = textOf(await ok(c, "timeline_transcript", { detail: "words", ...(from !== undefined && { from }) }));
        for (const m of read.matchAll(/(long|yeah)_\d{3}/g)) seen.add(m[0]);
        const next = /continue with from=([\d.]+)\./.exec(read);
        if (!next) break;
        from = Number(next[1]);
      }
      expect([...short.map(w => w.text), ...long.map(w => w.text)].filter(t => !seen.has(t))).toEqual([]);
    } finally { await c.close(); }
  });

  it("pages timeline_join_audit and timeline_get to stay within caps.resultChars", async () => {
    const tl = emptyTimeline("prj_test");
    tl.version = "many_joins";
    for (let i = 0; i < 36; i++) {
      tl.tracks[1]!.clips.push(makeMediaClip("m1", i * 4, i * 4 + 2, i * 2, { id: `c_${i}` }));
    }
    mock.state.timeline = tl;
    mock.state.waveform = (mediaId, from, to, points) => ({
      mediaId, from, to, peaks: Array(points).fill(0.001), rms: Array(points).fill(0.001), speechActivity: [],
    });
    const c = await connect({
      agent: "gemini",
      capabilities: { images: true, audio: false, files: false, plan: false, resultChars: 1_500 },
    });
    try {
      const firstAuditText = textOf(await ok(c, "timeline_join_audit"));
      expect(firstAuditText.length).toBeLessThanOrEqual(1_500);
      const firstAudit = JSON.parse(firstAuditText) as { audits: Array<{ at: number }>; next?: string };
      expect(firstAudit.audits.length).toBeGreaterThan(0);
      expect(firstAudit.audits.length).toBeLessThan(35);
      const nextFrom = /from=([\d.]+)/.exec(firstAudit.next ?? "");
      expect(nextFrom).not.toBeNull();
      const secondAuditText = textOf(await ok(c, "timeline_join_audit", { from: Number(nextFrom![1]) }));
      expect(secondAuditText.length).toBeLessThanOrEqual(1_500);
      const secondAudit = JSON.parse(secondAuditText) as { audits: Array<{ at: number }> };
      expect(secondAudit.audits[0]!.at).toBeGreaterThan(firstAudit.audits.at(-1)!.at);

      const firstTl = textOf(await ok(c, "timeline_get", { format: "summary" }));
      expect(firstTl.length).toBeLessThanOrEqual(1_500);
      const tlNext = /call timeline_get with from=([\d.]+)/.exec(firstTl);
      expect(tlNext).not.toBeNull();
      const secondTl = textOf(await ok(c, "timeline_get", { format: "summary", from: Number(tlNext![1]) }));
      expect(secondTl.length).toBeLessThanOrEqual(1_500);
      expect(secondTl).toContain("c_35 ");
    } finally { await c.close(); }
  });
});

describe("what goes to stderr when a read fails and the tool answers without it", () => {
  const cut = (tl: Timeline) => {
    tl.tracks[1]!.clips = [makeMediaClip("m1", 0, 1.9, 0), makeMediaClip("m1", 3.5, 6, 1.9)];
    return tl;
  };
  const failing = (match: (req: RecordedRequest) => boolean, message: string) => {
    mock.state.extra = (req, res) => match(req) ? reply(res, { error: { code: "engine_error", message } }, 500) : false;
  };

  it("notes once why a join audit has no levels, however many joins miss them", async () => {
    const tl = emptyTimeline("prj_test");
    tl.version = "pieces";
    tl.tracks[1]!.clips = Array.from({ length: 4 }, (_, i) => makeMediaClip("m1", i * 2, i * 2 + 1, i));
    mock.state.timeline = tl;
    failing(req => req.path.endsWith("/media/m1/waveform"), "The waveform cache is locked.");
    const c = await connect();
    try {
      const audit = JSON.parse(textOf(await ok(c, "timeline_join_audit")));
      // The result is unchanged: each join says it has no reading.
      expect(audit.audits.map((a: { verdict: string }) => a.verdict)).toEqual(Array(3).fill("check: no level reading for this join (waveform unavailable)"));
      expect(logged()).toEqual(["[scarlet-mcp] failed to read the levels of m1 for a join audit: Scarlet server error 500 (engine_error): The waveform cache is locked."]);
    } finally { await c.close(); }
  });

  it("notes a transcript that could not be read, and not one that is only missing or still being aligned", async () => {
    mock.state.timeline = cut(emptyTimeline("prj_test"));
    mock.state.waveform = (mediaId, from, to, points) => ({ mediaId, from, to, peaks: Array(points).fill(.001), rms: Array(points).fill(.001), speechActivity: [] });
    const c = await connect();
    try {
      // m1's words are still being placed on the audio: the audit speaks from the levels and nothing is wrong.
      mock.state.transcripts = { m1: { ...transcript, aligning: { through: 1 } } };
      expect(JSON.parse(textOf(await ok(c, "timeline_join_audit"))).audits).toHaveLength(1);
      expect(logged()).toEqual([]);
    } finally { await c.close(); }
    const untranscribed = await connect();
    try {
      // A recording nobody has transcribed has no words to read, which is not a failure either.
      mock.state.transcripts = {};
      expect(JSON.parse(textOf(await ok(untranscribed, "timeline_join_audit"))).audits).toHaveLength(1);
      expect(logged()).toEqual([]);
    } finally { await untranscribed.close(); }
    const broken = await connect();
    try {
      failing(req => req.path.endsWith("/media/m1/transcript"), "The transcript file is unreadable.");
      expect(JSON.parse(textOf(await ok(broken, "timeline_join_audit"))).audits).toHaveLength(1);
      expect(logged()).toEqual(["[scarlet-mcp] failed to read the words of m1 for a join audit: Scarlet server error 500 (engine_error): The transcript file is unreadable."]);
    } finally { await broken.close(); }
  });

  it("lists the words the scan read in what a saved part still plays that the transcript has no word for", async () => {
    const tl = emptyTimeline("prj_test");
    tl.version = "tidied";
    tl.tracks[0]!.clips = [makeMediaClip("m1", 0, 12, 0)];
    mock.state.timeline = tl;
    // Said “And it just feel, uh. It just feels like this. [wait] Next.”; the transcript has “And it just feels like this. Next.”.
    const stored = [["And", .5, .75], ["it", 1.1, 1.5], ["just", 5.3, 5.6], ["feels", 5.6, 5.9], ["like", 5.9, 6.1], ["this.", 6.1, 6.4], ["Next.", 9.4, 9.8]]
      .map(([text, start, end]) => ({ text: text as string, start: start as number, end: end as number }));
    const read = [["And", .5, .7], ["it", .7, .8], ["just", .95, 1.3], ["feel,", 1.4, 1.75], ["uh.", 1.75, 2.3], ["It", 5.2, 5.3], ["just", 5.3, 5.6], ["feels", 5.6, 5.9],
      ["like", 5.9, 6.1], ["this.", 6.1, 6.4], ["Next.", 9.4, 9.8]].map(([text, start, end]) => ({ text: text as string, start: start as number, end: end as number }));
    mock.state.transcripts = { m1: { ...transcript, segments: [{ ...transcript.segments[0]!, words: stored, text: stored.map(w => w.text).join(" "), end: 9.8 }] } };
    const applied = { ...tl, version: "applied", tracks: tl.tracks.map((t, i) => i ? t : { ...t, clips: [makeMediaClip("m1", 0, 7, 0), makeMediaClip("m1", 9, 12, 7)] }) };
    mock.state.extra = (req, res) => req.path.endsWith("/dialogue-cuts") ? reply(res, { changes: [{ id: "chg_1", intent: "requested", state: "approved", fromVersion: "tidied", toVersion: "applied", description: "Tightened" }], head: "applied" })
      : req.path === "/projects/prj_test/timeline" && req.query.get("version") === "applied" ? reply(res, { timeline: applied })
      : req.path.endsWith("/dialogue-verbatim") ? reply(res, { words: read }) : false;
    const c = await connect();
    try {
      const result = await ok(c, "dialogue_apply_cuts", { version: "tidied", description: "Tightened", range: { start: 0, end: 12 },
        cuts: [{ start: 7, end: 9, kind: "pause", decision: "cut", reason: "A long wait.", summary: "Shortened the wait before “Next”" }] });
      const saved = JSON.parse((result.content[0] as { text: string }).text);
      // The false start has no index in the transcript: it is named with where it plays, so a cut of it can be given in seconds.
      expect(saved.heardNotInTranscript).toEqual([{ at: 0.95, seconds: 4.35, text: "just feel, uh. It", context: "And it just feel, uh. It just feels like this.",
        mediaId: "m1", sourceSeconds: [0.95, 5.3] }]);
    } finally { await c.close(); }
  });

  it("notes that a saved part's kept silences could not be placed, and saves the part all the same", async () => {
    const tl = emptyTimeline("prj_test");
    tl.version = "typing";
    tl.tracks[0]!.clips = [makeMediaClip("m1", 0, 10, 0)];
    mock.state.timeline = tl;
    // Four seconds without a word after “back.”.
    const words = [...transcript.segments[0]!.words, { text: "Next.", start: 5.8, end: 6.2 }, { text: "Then", start: 8, end: 8.3 }];
    mock.state.transcripts = { m1: { ...transcript, segments: [{ ...transcript.segments[0]!, words, end: 8.3 }] } };
    mock.state.extra = (req, res) => req.path.endsWith("/dialogue-cuts") ? reply(res, { changes: [], head: "applied" })
      : req.path === "/projects/prj_test/timeline" && req.query.get("version") === "applied" ? reply(res, { error: { code: "engine_error", message: "The database is busy." } }, 500) : false;
    const c = await connect();
    try {
      const result = await ok(c, "dialogue_apply_cuts", { version: "typing", description: "Tightened", range: { start: 0, end: 10 },
        cuts: [{ start: 6.6, end: 7.6, kind: "pause", decision: "cut", reason: "A long wait." }] });
      const saved = JSON.parse((result.content[0] as { text: string }).text);
      expect(saved).toMatchObject({ continueFrom: "applied" });
      expect(saved).not.toHaveProperty("keptSilences");
      // The extra readings the receipt goes on without say why on stderr too, but only the kept silences are measured.
      expect([...logged()].sort()).toEqual([
        "[scarlet-mcp] failed to find the short pieces left in the part on applied: Scarlet server error 500 (engine_error): The database is busy.",
        "[scarlet-mcp] failed to place the kept silences on applied: Scarlet server error 500 (engine_error): The database is busy.",
        "[scarlet-mcp] failed to read the words heard only in the part on applied: Scarlet server error 500 (engine_error): The database is busy.",
      ]);
      // The result says what it was answered without, so its silence about kept silences isn't read as none.
      expect(result.content.at(-1)).toEqual({ type: "text",
        text: "Not measured: failed to place the kept silences on applied (Scarlet server error 500 (engine_error): The database is busy.)." });
    } finally { await c.close(); }
  });

  it("says in the result of each call, and only that call, which edges it saved without measuring", async () => {
    const tl = emptyTimeline("prj_test");
    tl.version = "unmeasured";
    tl.tracks[0]!.clips = [makeMediaClip("m1", 0, 6, 0)];
    mock.state.timeline = tl;
    // The levels fail a moment after they are asked for, and the project is read slowly: a read made meanwhile by
    // another call must not carry this call's line.
    mock.state.extra = (req, res) => {
      if (req.path.endsWith("/media/m1/waveform")) {
        setTimeout(() => reply(res, { error: { code: "engine_error", message: "The waveform cache is locked." } }, 500), 50);
        return true;
      }
      return false;
    };
    const c = await connect();
    try {
      const [proposed, read] = await Promise.all([
        ok(c, "timeline_propose", { intent: "requested", fromVersion: "unmeasured", ops: [{ op: "rippleDelete", start: 2, end: 2.5 }],
          description: "Tighten the pause.", reason: "The half-second gap interrupts the delivery." }),
        (async () => { await new Promise(r => setTimeout(r, 20)); return await ok(c, "notes_list", {}); })(),
      ]);
      expect(proposed.content.at(-1)).toEqual({ type: "text",
        text: "Not measured: failed to measure the edges of ripple 0 (Scarlet server error 500 (engine_error): The waveform cache is locked.); "
          + "failed to measure the edit's new clip edges (Scarlet server error 500 (engine_error): The waveform cache is locked.)." });
      expect(textOf(read)).not.toContain("Not measured");
      // The stderr line stays.
      expect(logged()).toContain("[scarlet-mcp] failed to measure the edit's new clip edges: Scarlet server error 500 (engine_error): The waveform cache is locked.");
      // A call that measured everything ends with its own answer.
      mock.state.extra = undefined;
      const clean = await ok(c, "timeline_propose", { intent: "requested", fromVersion: "unmeasured", ops: [{ op: "rippleDelete", start: 2, end: 2.5 }],
        description: "Tighten the pause.", reason: "The half-second gap interrupts the delivery." });
      expect(textOf(clean)).not.toContain("Not measured");
    } finally { await c.close(); }
  });

  it("notes once that the background scan and the picture measurement are unavailable, across the pages of a pass", async () => {
    mock.state.project.media = [{ id: "m1", kind: "video", name: "talk.mp4", path: "talk.mp4", duration: 120, fps: 30, width: 1920, height: 1080, hasAudio: true, transcriptId: "t1" }];
    const tl = emptyTimeline("prj_test");
    tl.tracks[0]!.clips = [makeMediaClip("m1", 0, 120, 0)];
    mock.state.timeline = tl;
    mock.state.waveform = (mediaId, from, to, points) => ({ mediaId, from, to, peaks: Array(points).fill(.001), rms: Array(points).fill(.001) });
    // An engine from before background scans and picture measurements: it has neither route. Each page has one word, so the rest is silence.
    mock.state.extra = (req, res) => !req.path.endsWith("/dialogue-detections") ? false : reply(res, { acoustic: [], speechActivity: [],
      segments: [{ id: "s", text: "Hello", start: (req.body as { from: number }).from + 1, end: (req.body as { from: number }).from + 1.4,
        words: [{ text: "Hello", start: (req.body as { from: number }).from + 1, end: (req.body as { from: number }).from + 1.4 }] }] });
    const c = await connect({ taskId: "task_scan", taskStartedAt: "2026-04-01T12:00:00.000Z" });
    try {
      const first = JSON.parse(textOf(await ok(c, "dialogue_scan", { mediaId: "m1", from: 0 })));
      expect(first.silences.length).toBeGreaterThan(0);
      // Without the measurement a silence simply has no picture reading.
      for (const s of first.silences) expect(s).not.toHaveProperty("picture");
      await ok(c, "dialogue_scan", { mediaId: "m1", from: first.nextFrom });
      const missing = (route: string) => `Scarlet server error 404 (not_found): no mock route for POST /projects/prj_test/${route}`;
      expect(logged().filter(line => !line.includes("task event"))).toEqual([
        `[scarlet-mcp] failed to start the background dialogue scan of m1: ${missing("dialogue-scan")}`,
        `[scarlet-mcp] failed to read the saved dialogue pages of m1: ${missing("dialogue-checkpoints")}`,
        `[scarlet-mcp] failed to measure the pictures through silences: ${missing("picture-activity")}`,
      ]);
      // Nothing the editor typed, no request body and no token is in a line.
      expect(logged().join("\n")).not.toMatch(/tok\b|Bearer|"from"/);
    } finally { await c.close(); }
  });

  it("notes an edit that could not be read for the pictures, and not a project that has no edit yet", async () => {
    mock.state.waveform = (mediaId, from, to, points) => ({ mediaId, from, to, peaks: Array(points).fill(.001), rms: Array(points).fill(.001) });
    const scan = async (c: Client) => JSON.parse(textOf(await ok(c, "dialogue_scan", { mediaId: "m1", from: 0, until: 30 })));
    const about = (what: string) => logged().filter(line => line.includes(what));
    // Nothing is assembled yet, so no picture plays through any silence.
    const before = await connect();
    try {
      expect((await scan(before)).silences.length).toBeGreaterThan(0);
      expect(about("the edit")).toEqual([]);
    } finally { await before.close(); }
    failing(req => req.path === "/projects/prj_test/timeline", "The database is busy.");
    const busy = await connect();
    try {
      await scan(busy);
      expect(about("the edit")).toEqual(["[scarlet-mcp] failed to read the edit for the pictures through silences: Scarlet server error 500 (engine_error): The database is busy."]);
    } finally { await busy.close(); }
  });

  it("notes words a cut's inspection could not read, and not a recording that has no transcript", async () => {
    const before = emptyTimeline("prj_test");
    before.version = "pf";
    before.tracks[1]!.clips = [makeMediaClip("m1", 0, 6, 0)];
    const after = cut(emptyTimeline("prj_test"));
    after.version = "pt";
    mock.state.timeline = after;
    mock.state.waveform = (mediaId, from, to, points) => ({ mediaId, from, to, peaks: Array(points).fill(.001), rms: Array(points).fill(.001), speechActivity: [] });
    let transcriptStatus = 404;
    mock.state.extra = (req, res) => req.path === "/projects/prj_test/changes/pass" ? reply(res, { change: { id: "pass", projectId: "prj_test", intent: "suggestion",
        state: "ready", fromVersion: "pf", toVersion: "pt", description: "Review 1 optional dialogue cut", cutReasons: [], ops: [] } })
      : req.path.endsWith("/cut-review") ? reply(res, { review: { original: before, proposed: after, firstCut: false, cuts: [{ at: 1.9, removed: { start: 1.9, end: 3.5 }, beforeClip: 1 }] } })
      : req.path.endsWith("/media/m1/transcript") ? reply(res, { error: { code: transcriptStatus === 404 ? "not_found" : "engine_error", message: "The transcript could not be read." } }, transcriptStatus)
      : false;
    const words = "failed to read the words of m1 for a cut inspection";
    const inspect = async () => {
      const c = await connect();
      try {
        // Either way the inspection comes back, with no words for the passage.
        expect(textOf(await ok(c, "dialogue_review_inspect", { changeId: "pass", index: 0 }))).toContain('{"words":null}');
      } finally { await c.close(); }
      return logged().filter(line => line.includes(words));
    };
    const withoutImages = await connect({ capabilities: { images: false, audio: false, files: false, plan: false } });
    try {
      before.tracks[0]!.clips = [makeMediaClip("m1", 0, 6, 0)];
      const result = await ok(withoutImages, "dialogue_review_inspect", { changeId: "pass", index: 0 });
      expect(textOf(result)).toContain("the picture of this cut is unchecked");
      expect(textOf(result)).toContain('"complete":false');
      expect(result.content.every(part => part.type === "text")).toBe(true);
      expect(mock.requests.some(req => req.path.endsWith("/contact-sheet"))).toBe(false);
      before.tracks[0]!.clips = [];
    } finally { await withoutImages.close(); }
    expect(await inspect()).toEqual([]);
    transcriptStatus = 500;
    expect(await inspect()).toEqual([`[scarlet-mcp] ${words}: Scarlet server error 500 (engine_error): The transcript could not be read.`]);
  });

  it("notes a review that could not be prepared ahead, which the agent's own inspection then prepares", async () => {
    const tl = emptyTimeline("prj_test");
    tl.version = "pf";
    tl.tracks[1]!.clips = [makeMediaClip("m1", 0, 6, 0)];
    mock.state.timeline = tl;
    mock.state.extra = (req, res) => req.path.endsWith("/dialogue-cuts")
      ? reply(res, { changes: [{ id: "staged", state: "ready", intent: "suggestion", fromVersion: "pf", toVersion: "pt", description: "Review 1 optional dialogue cut" }] })
      : req.path === "/projects/prj_test/changes/staged" ? reply(res, { error: { code: "engine_error", message: "The database is busy." } }, 500) : false;
    const c = await connect();
    try {
      const saved = JSON.parse(textOf(await ok(c, "dialogue_apply_cuts", { version: "pf", description: "Review the takes",
        cuts: [{ start: 2, end: 2.4, kind: "retake", decision: "review", reason: "Two takes." }] })));
      // The part is saved and the agent is pointed at its review all the same.
      expect(saved).toMatchObject({ continueFrom: "pf", changes: [{ id: "staged" }] });
      const line = "[scarlet-mcp] failed to prepare the review of staged ahead: Scarlet server error 500 (engine_error): The database is busy.";
      await vi.waitFor(() => expect(logged()).toContain(line), { timeout: 5000 });
    } finally { await c.close(); }
  });
});

describe("dialogue_apply_cuts's receipt of what a saved part still plays", () => {
  it("reads it while the engine saves and its lists at once, and says the same as reading one after another", async () => {
    const tl = emptyTimeline("prj_test");
    tl.version = "tidied";
    tl.tracks[0]!.clips = [makeMediaClip("m1", 0, 12, 0)];
    // A mic nobody transcribed: its words are asked for on every read.
    tl.tracks[1]!.clips = [makeMediaClip("m2", 10, 12, 10)];
    mock.state.timeline = tl;
    const applied = { ...tl, version: "applied", tracks: [{ ...tl.tracks[0]!, clips: [makeMediaClip("m1", 0, 7, 0), makeMediaClip("m1", 9, 12, 7)] },
      { ...tl.tracks[1]!, clips: [makeMediaClip("m2", 10, 12, 8)] }] };
    const stored = [["And", .5, .75], ["it", 1.1, 1.5], ["just", 5.3, 5.6], ["feels", 5.6, 5.9], ["like", 5.9, 6.1], ["this.", 6.1, 6.4],
      ["so", 9.4, 9.6], ["so", 9.7, 9.9], ["quiet", 10.3, 10.6], ["words", 10.6, 10.9], ["done.", 11.4, 11.8]]
      .map(([text, start, end]) => ({ text: text as string, start: start as number, end: end as number }));
    mock.state.transcripts = { m1: { ...transcript, segments: [{ ...transcript.segments[0]!, words: stored, text: stored.map(w => w.text).join(" "), end: 11.8 }] } };
    // Speech at -20 dBFS, “quiet words” at -48, room tone between, and a false start the transcript left out at 1.75–2.3.
    const sound = [...stored, { start: 1.75, end: 2.3 }];
    mock.state.waveform = (mediaId, from, to, points) => {
      const rms = Array.from({ length: points }, (_, i) => {
        const t = from + (i + .5) * (to - from) / points;
        if (mediaId !== "m1" || !sound.some(w => w.start <= t && t < w.end)) return .001;
        return t >= 10.3 && t < 10.9 ? .004 : .1;
      });
      return { mediaId, from, to, peaks: rms, rms, speechActivity: mediaId === "m1" ? stored.map(w => ({ start: w.start, end: w.end })) : [] };
    };
    const read = [["And", .5, .7], ["it", .7, .8], ["just", .95, 1.3], ["feel,", 1.4, 1.75], ["uh.", 1.75, 2.3], ["It", 5.2, 5.3], ["just", 5.3, 5.6],
      ["feels", 5.6, 5.9], ["like", 5.9, 6.1], ["this.", 6.1, 6.4]].map(([text, start, end]) => ({ text: text as string, start: start as number, end: end as number }));
    // When each request reached the engine and when it was answered. Hold overlapping responses until their peer
    // arrives (2 s fallback so sequential regressions still fail cleanly).
    const seen: Array<{ path: string; version: string | null; kind?: unknown; start: number; end: number }> = [];
    let saved = false;
    const timers = new Set<ReturnType<typeof setTimeout>>();
    const pending = new Set<() => void>();
    const schedule = (fn: () => void, ms: number) => {
      const t = setTimeout(() => { timers.delete(t); fn(); }, ms);
      timers.add(t);
      return t;
    };
    const replyLater = (span: { end: number }, res: Parameters<NonNullable<MockServer["state"]["extra"]>>[1], body: unknown, ms: number) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        pending.delete(finish);
        clearTimeout(timer);
        timers.delete(timer);
        span.end = performance.now();
        if (!res.writableEnded) reply(res, body);
      };
      const timer = schedule(finish, ms);
      pending.add(finish);
      return finish;
    };
    const gate = () => {
      let arrived = false;
      const waiting: Array<() => void> = [];
      return {
        arrive: () => { arrived = true; for (const release of waiting.splice(0)) schedule(release, 10); },
        hold: (span: { end: number }, res: Parameters<NonNullable<MockServer["state"]["extra"]>>[1], body: unknown) => {
          const finish = replyLater(span, res, body, arrived ? 10 : 2_000);
          if (!arrived) waiting.push(finish);
          return true;
        },
      };
    };
    const micArrived = gate(), mediaArrived = gate(), auditArrived = gate();
    mock.state.extra = (req, res) => {
      const span = { path: req.path, version: req.query.get("version"), kind: (req.body as { data?: { kind?: unknown } } | undefined)?.data?.kind,
        start: performance.now(), end: performance.now() };
      seen.push(span);
      if (req.path.endsWith("/dialogue-cuts")) {
        saved = true;
        return micArrived.hold(span, res, { changes: [{ id: "chg_1", intent: "requested", state: "approved", fromVersion: "tidied", toVersion: "applied", description: "Tightened" }], head: "applied" });
      }
      if (req.path.endsWith("/media/m2/transcript")) { micArrived.arrive(); return false; }
      if (req.path === "/projects/prj_test/timeline" && req.query.get("version") === "applied") return reply(res, { timeline: applied });
      if (req.path.endsWith("/dialogue-verbatim")) { replyLater(span, res, { words: read, covered: [{ start: 0, end: 12 }] }, 20); return true; }
      if (req.path === "/projects/prj_test/media" && saved) {
        mediaArrived.arrive();
        return auditArrived.hold(span, res, { media: mock.state.project.media });
      }
      if (req.path.endsWith("/repeat-audit")) {
        auditArrived.arrive();
        return mediaArrived.hold(span, res, { version: "applied", heard: 9, remaining: 0, repeats: [], staged: 0 });
      }
      return false;
    };
    const task = Task.parse({ id: "tsk_receipt", projectId: "prj_test", kind: "edit", state: "running", agent: "claude", instruction: "Tighten the dialogue",
      context: {}, createdBy: { type: "human", name: "Editor" }, repeatAudit: { version: "tidied" } });
    const c = await connect({ taskId: task.id, task });
    try {
      const result = await ok(c, "dialogue_apply_cuts", { version: "tidied", description: "Tightened", range: { start: 0, end: 12 },
        cuts: [{ start: 7, end: 9, kind: "pause", decision: "cut", reason: "A long wait.", summary: "Shortened the wait before “so”" }] });
      // Byte for byte the receipt these reads gave one after another, every list in it, and nothing it went without.
      expect(result.content).toEqual([{ type: "text", text: JSON.stringify({
        changes: [{ id: "chg_1", intent: "requested", state: "approved", fromVersion: "tidied", toVersion: "applied", description: "Tightened" }], continueFrom: "applied",
        audioRecheck: { version: "applied", heard: 9, remaining: 0, repeats: [], staged: 0, sync: { pairs: [{ reference: "m1", secondary: "m2", offset: 0, togetherSeconds: 2,
          outOfLine: [], heard: [], unheard: 0 }], summary: "talk.mp4 and mic.wav: placed in line throughout; not compared by sound, as one has none." } },
        gate: { unchangedCuts: 1, decisions: [] },
        keptSilences: [{ at: 1.5, seconds: 3.8, after: "it", before: "just", afterWord: 1 }],
        keptPauses: [{ at: 0.75, mediaId: "m1", seconds: 0.35, after: "And", before: "it", afterWord: 0 }, { at: 6.4, mediaId: "m1", seconds: 1, after: "this.", before: "so" },
          { at: 7.9, mediaId: "m1", seconds: 0.4, after: "so", before: "quiet", afterWord: 7 }, { at: 8.9, mediaId: "m1", seconds: 0.5, after: "words", before: "done.", afterWord: 9 }],
        repeatedWords: [{ at: 7.4, mediaId: "m1", text: "so so", fromWord: 6, toWord: 6, pause: 0.1 }],
        unexplainedSound: [{ at: 1.75, mediaId: "m1", seconds: 0.55, after: "it", before: "just", sourceSeconds: [1.75, 2.3] }],
        heardNotInTranscript: [{ at: 0.95, seconds: 4.35, text: "just feel, uh. It", context: "And it just feel, uh. It just feels like this.", mediaId: "m1", sourceSeconds: [0.95, 5.3] }],
        keptQuietPhrases: [{ at: 8.3, mediaId: "m1", fromWord: 8, toWord: 9, start: 10.3, end: 10.9, text: "quiet words", levelDbfs: -48, beforeDbfs: -20, afterDbfs: -20 }],
      }) }]);
      expect(mock.state.events.map(e => e.data?.kind ?? e.type)).toEqual(["editor_progress", "pass_progress", "change"]);
      const at = (path: string) => seen.filter(s => s.path.endsWith(path));
      const save = at("/dialogue-cuts")[0]!, progress = at("/events").find(s => s.kind === "editor_progress")!;
      // The mic's words are asked for once for both lists, after the editor is told the save is under way and while it runs.
      expect(at("/media/m2/transcript").filter(s => s.start < save.end).map(s => s.start > progress.start)).toEqual([true]);
      // The quiet phrases' media list, the scan's words and the repeat check overlap.
      const media = at("/projects/prj_test/media").at(-1)!, scanWords = at("/dialogue-verbatim")[0]!, audit = at("/repeat-audit")[0]!;
      expect(scanWords.start).toBeLessThan(media.end);
      expect(audit.start).toBeLessThan(media.end);
      expect(media.start).toBeLessThan(audit.end);
      // The repeat check starts once the scan's words are read: in a language it reads from the scan, it can save pages they'd read.
      expect(audit.start).toBeGreaterThanOrEqual(scanWords.end);
      // The lists share one read of the version the pass continues on; the sync check reads it as it always has.
      expect(seen.filter(s => s.path === "/projects/prj_test/timeline" && s.version === "applied")).toHaveLength(2);
    } finally {
      for (const t of timers) clearTimeout(t);
      timers.clear();
      for (const finish of [...pending]) finish();
      await c.close();
    }
  });

  it("names what the lists went without in the order they are read, whichever fails first", async () => {
    const tl = emptyTimeline("prj_test");
    tl.version = "typing";
    tl.tracks[0]!.clips = [makeMediaClip("m1", 0, 10, 0)];
    mock.state.timeline = tl;
    const words = [...transcript.segments[0]!.words, { text: "Next.", start: 5.8, end: 6.2 }, { text: "Then", start: 8, end: 8.3 }];
    mock.state.transcripts = { m1: { ...transcript, segments: [{ ...transcript.segments[0]!, words, end: 8.3 }] } };
    let saved = false;
    const busy = { error: { code: "engine_error", message: "The database is busy." } };
    // The quiet phrases' media list fails last, the kept silences' read of the new version first.
    mock.state.extra = (req, res) => {
      if (req.path.endsWith("/dialogue-cuts")) { saved = true; return reply(res, { changes: [], head: "applied" }); }
      if (req.path === "/projects/prj_test/timeline" && req.query.get("version") === "applied") return reply(res, busy, 500);
      if (req.path === "/projects/prj_test/media" && saved) { setTimeout(() => reply(res, busy, 500), 50); return true; }
      return false;
    };
    const c = await connect();
    try {
      const result = await ok(c, "dialogue_apply_cuts", { version: "typing", description: "Tightened", range: { start: 0, end: 10 },
        cuts: [{ start: 6.6, end: 7.6, kind: "pause", decision: "cut", reason: "A long wait.", summary: "Shortened the wait before “Then”" }] });
      expect(result.content.at(-1)).toEqual({ type: "text", text: "Not measured: " +
        "failed to place the quiet phrases the part still plays (Scarlet server error 500 (engine_error): The database is busy.); " +
        "failed to place the kept silences on applied (Scarlet server error 500 (engine_error): The database is busy.)." });
    } finally { await c.close(); }
  });
});

describe("transcriptionNote", () => {
  it("says where a transcription stands, from what the engine counted", () => {
    expect(transcriptionNote(undefined)).toBe("still being made");
    expect(transcriptionNote({ stage: "queued", fraction: 0 })).toBe("waiting its turn behind other audio work");
    expect(transcriptionNote({ stage: "transcribing", fraction: .339, remainingSeconds: 37 * 60 })).toBe("transcribing, 33% done, about 37 min left");
    expect(transcriptionNote({ stage: "aligning", fraction: .5, remainingSeconds: 228 * 60 })).toBe("aligning words, 50% done, about 3 h 48 min left");
    // Under a minute still reads as a minute, and a finished stage has nothing left.
    expect(transcriptionNote({ stage: "aligning", fraction: .99, remainingSeconds: 4 })).toBe("aligning words, 99% done, about 1 min left");
    expect(transcriptionNote({ stage: "aligning", fraction: 1, remainingSeconds: 0 })).toBe("aligning words, 100% done");
    expect(transcriptionNote({ stage: "transcribing", fraction: .4 })).toBe("transcribing, 40% done");
  });

  it("reports the words alone while they are transcribed, since a pass can read once it has them", () => {
    const progress = { fraction: .2, remainingSeconds: 3600, words: { fraction: .8, remainingSeconds: 120 } };
    expect(transcriptionNote({ stage: "transcribing", ...progress })).toBe("transcribing, 80% done, about 2 min left");
    // Once the words are in and being aligned, the figure is the whole job's again.
    expect(transcriptionNote({ stage: "aligning", ...progress })).toBe("aligning words, 20% done, about 60 min left");
  });
});

describe("validateOps", () => {
  it("returns the parsed ops, with the schema's defaults filled in", () => {
    const checked = validateOps([{ op: "rippleDelete", start: 1, end: 2 }, { op: "addMarker", marker: { id: "mk1", time: 3, text: "b-roll" } }]);
    expect(checked).toMatchObject({ ok: true, ops: [{ op: "rippleDelete", start: 1, end: 2 }, { op: "addMarker", marker: { id: "mk1", time: 3, text: "b-roll" } }] });
    expect(validateOps([])).toEqual({ ok: true, ops: [] });
  });

  it("names the op and the field that is wrong, and shows the op types", () => {
    const checked = validateOps([{ op: "rippleDelete", start: 1, end: 2 }, { op: "splitClip", clipId: "c1" }, { op: "moveClip", clipId: "c1", timelineIn: "soon" }, { clipId: "c1" }]);
    if (checked.ok) throw new Error("expected invalid ops");
    const lines = checked.error.split("\n");
    expect(lines[0]).toBe("Invalid ops:");
    expect(lines).toContainEqual(expect.stringMatching(/^- ops\[1\] \(splitClip\)\.at: /));
    expect(lines).toContainEqual(expect.stringMatching(/^- ops\[2\] \(moveClip\)\.timelineIn: /));
    // An op with no type has nothing to name.
    expect(lines).toContainEqual(expect.stringMatching(/^- ops\[3\]/));
    expect(lines.some(line => line.startsWith("- ops[0]"))).toBe(false);
    expect(checked.error).toContain("- rippleDelete: {\"op\":\"rippleDelete\"");
  });

  it("rejects anything that is not a list, and reports at most twenty problems", () => {
    for (const notAList of [{ op: "removeClip", clipId: "c1" }, "rippleDelete", null, undefined]) {
      expect(validateOps(notAList)).toEqual({ ok: false, error: "ops must be an array of op objects" });
    }
    const many = validateOps(Array.from({ length: 30 }, () => ({ op: "splitClip", clipId: "c1" })));
    if (many.ok) throw new Error("expected invalid ops");
    expect(many.error.split("\n\n")[0]!.split("\n").filter(line => line.startsWith("- ops["))).toHaveLength(20);
  });
});

describe("describeError and formatZodError", () => {
  it("lists each issue by its path, the root by name, and stops at twenty", () => {
    const schema = z.object({ cuts: z.array(z.object({ start: z.number() })), description: z.string() });
    const failed = schema.safeParse({ cuts: [{ start: 1 }, { start: "two" }] });
    if (failed.success) throw new Error("expected a validation error");
    expect(formatZodError(failed.error).split("\n")).toEqual([expect.stringMatching(/^- cuts\.1\.start: /), expect.stringMatching(/^- description: /)]);
    expect(describeError(failed.error)).toBe(`Validation failed:\n${formatZodError(failed.error)}`);
    const root = z.string().safeParse(4);
    if (root.success) throw new Error("expected a validation error");
    expect(formatZodError(root.error)).toMatch(/^- \(root\): /);
    const long = z.array(z.number()).safeParse(Array(25).fill("x"));
    if (long.success) throw new Error("expected a validation error");
    expect(formatZodError(long.error).split("\n")).toHaveLength(20);
  });

  it("says which op was invalid and why a request never arrived", () => {
    const op = { op: "removeClip" as const, clipId: "gone" };
    expect(describeError(new OpError("clip gone not found", op))).toBe('Invalid op {"op":"removeClip","clipId":"gone"}: clip gone not found');
    // Node reports every network failure as "fetch failed"; the cause says which.
    const refused = Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:4000"), { code: "ECONNREFUSED" });
    expect(describeError(new TypeError("fetch failed", { cause: refused }))).toBe("TypeError: fetch failed (ECONNREFUSED: connect ECONNREFUSED 127.0.0.1:4000)");
    expect(describeError(new Error("outer", { cause: new Error("inner") }))).toBe("Error: outer (inner)");
    expect(describeError(new Error("alone", { cause: "a string" }))).toBe("Error: alone");
    expect(describeError("plain text")).toBe("plain text");
    // Details that are not a list of issues add nothing to an engine error.
    expect(describeError(new ScarletApiError(400, "validation_error", "request validation failed", { reason: "unknown" })))
      .toBe("Scarlet server error 400 (validation_error): request validation failed");
  });
});

describe("screen_text", () => {
  it("lists the text on screen in source seconds with its place in the frame, says how much is read, and pages", async () => {
    const c = await connect();
    const spans = Array.from({ length: 203 }, (_, i) => ({ start: i, end: i + 1, text: `Line ${i}`, box: [0.1, 0.05, 0.456, 0.08], confidence: 0.9 }));
    mock.state.extra = (req, res) => req.path.endsWith("/media/m1/screen-text")
      ? reply(res, { mediaId: "m1", from: 0, to: 120, spans, readSeconds: 60, done: false }) : false;
    const first = textOf(await ok(c, "screen_text", { mediaId: "m1", query: "Line" }));
    expect(first.split("\n").slice(0, 2)).toEqual([
      "m1 0.0-120.0 s, lines with “Line”: 203 lines; 60 of 120 s read so far, still reading: call again for the rest.",
      "0.0-1.0 [10-46% x, 5-8% y] Line 0"]);
    expect(first.split("\n").at(-1)).toBe("offset 200 for the next 3.");
    expect(sent("/projects/prj_test/media/m1/screen-text", "GET").at(-1)?.query.get("q")).toBe("Line");
    expect(textOf(await ok(c, "screen_text", { mediaId: "m1", offset: 200 })).split("\n").slice(1)).toEqual([
      "200.0-201.0 [10-46% x, 5-8% y] Line 200", "201.0-202.0 [10-46% x, 5-8% y] Line 201", "202.0-203.0 [10-46% x, 5-8% y] Line 202"]);
    // A recording without a picture is named, before the engine is asked.
    expect(textOf(await call(c, "screen_text", { mediaId: "m2" }))).toContain("only a video has a picture to read");
    expect(toolAnnotations("screen_text").readOnlyHint).toBe(true);
  });

  it("points a model that can see pictures to the frame a line is on, and doesn't mention pictures to one that can't", async () => {
    const description = async (c: Client) => (await c.listTools()).tools.find(t => t.name === "screen_text")!.description;
    expect(await description(await connect())).toContain("media_frame at a line's start second shows that frame");
    const blind = await connect({ capabilities: { images: false, audio: false, files: false } });
    expect(await description(blind)).not.toContain("media_frame");
  });
});

describe("screen_motion", () => {
  const screen = { id: "scr", kind: "video" as const, name: "screen.mp4", path: "screen.mp4", duration: 1801, fps: 30, width: 1920, height: 1080, hasAudio: false };
  beforeEach(() => {
    mock.state.project.media = [...mock.state.project.media, screen];
    mock.state.extra = (req, res) => req.path.endsWith("/media/scr/screen-motion")
      ? reply(res, { mediaId: "scr", from: Number(req.query.get("from")), to: Number(req.query.get("to")), seconds: [], detail: [], readSeconds: 1, done: true }) : false;
  });
  const asked = async (clips: MediaClip[], args: Record<string, unknown>) => {
    const tl = emptyTimeline("prj_test");
    tl.version = "screen";
    tl.tracks[0]!.clips = clips;
    mock.state.timeline = tl;
    mock.requests.length = 0;
    const c = await connect();
    try { await ok(c, "screen_motion", args); } finally { await c.close(); }
    const query = sent("/projects/prj_test/media/scr/screen-motion", "GET").at(-1)!.query;
    return [Number(query.get("from")), Number(query.get("to"))];
  };

  it("reads only the source seconds the asked range plays, a second either side", async () => {
    // Five seconds near the end of a 30-minute recording: its own minute, not the whole recording.
    expect(await asked([makeMediaClip("scr", 0, 1801, 0, { volume: 0 })], { from: 1505, to: 1510 })).toEqual([1504, 1511]);
    // A range given backwards asks for the same seconds.
    expect(await asked([makeMediaClip("scr", 0, 1801, 0, { volume: 0 })], { from: 1510, to: 1505 })).toEqual([1504, 1511]);
    // At double speed from source 200, timeline 150-160 plays source 300-320.
    expect(await asked([makeMediaClip("scr", 200, 400, 100, { volume: 0, speed: 2 })], { from: 150, to: 160 })).toEqual([299, 321]);
    // Two clips of the recording, each partly in the range: the end of one and the start of the next.
    expect(await asked([makeMediaClip("scr", 0, 60, 0, { volume: 0 }), makeMediaClip("scr", 1000, 1060, 60, { volume: 0 })], { from: 55, to: 65 })).toEqual([54, 1006]);
    // With no range, the whole of what plays.
    expect(await asked([makeMediaClip("scr", 30, 90, 0, { volume: 0 })], {})).toEqual([29, 91]);
    // A clip that runs past its recording's end: the range in that tail still asks from inside the recording.
    expect(await asked([makeMediaClip("scr", 0, 1810, 0, { volume: 0 })], { from: 1805, to: 1808 })).toEqual([1800, 1809]);
  });
});

describe("faces", () => {
  const span = (track: number, start: number) => ({ track, start, end: start + 1, box: [0.4, 0.3, 0.58, 0.72], eyes: [0.49, 0.44], yaw: 0, confidence: 0.94 });
  it("lists where the faces are as compact JSON in source seconds and fractions, says how much is read, and pages", async () => {
    const c = await connect();
    const spans = [...Array.from({ length: 203 }, (_, i) => span(1, i)), span(2, 10), span(2, 50)].sort((a, b) => a.start - b.start || a.track - b.track);
    const tracks = [{ track: 1, start: 0, end: 203, seconds: 203, box: [0.4, 0.3, 0.58, 0.72], confidence: 0.94 },
      { track: 2, start: 10, end: 51, seconds: 2, box: [0.78, 0.81, 0.8, 0.86], confidence: 0.62 }];
    mock.state.extra = (req, res) => req.path.endsWith("/media/m1/faces")
      ? reply(res, { mediaId: "m1", from: 0, to: 240, width: 3840, height: 2160, tracks, spans, readSeconds: 180, done: false }) : false;
    const first = JSON.parse(textOf(await ok(c, "faces", { mediaId: "m1", from: 0, to: 240 })));
    expect(first).toMatchObject({ mediaId: "m1", from: 0, to: 240, frame: [3840, 2160], tracks, spanCount: 205,
      reading: "180 of 240 s read so far, still reading: call again for the rest", next: "offset 200 for the next 5" });
    expect(first.spans).toHaveLength(200);
    expect(first.spans[0]).toEqual(span(1, 0));
    expect(sent("/projects/prj_test/media/m1/faces", "GET").at(-1)?.query.get("to")).toBe("240");
    const rest = JSON.parse(textOf(await ok(c, "faces", { mediaId: "m1", offset: 200 })));
    expect(rest.spans).toHaveLength(5);
    expect(rest.next).toBeUndefined();
    // One track's spans, with every track still listed.
    const second = JSON.parse(textOf(await ok(c, "faces", { mediaId: "m1", track: 2 })));
    expect(second).toMatchObject({ spanCount: 2, spans: [span(2, 10), span(2, 50)], tracks });
    expect(toolAnnotations("faces").readOnlyHint).toBe(true);
  });

  it("says what to do when there is nothing to look in or no such track", async () => {
    const c = await connect();
    mock.state.extra = (req, res) => req.path.endsWith("/media/m1/faces")
      ? reply(res, { mediaId: "m1", from: 0, to: 60, tracks: [{ track: 1, start: 0, end: 60, seconds: 60, box: [0.4, 0.3, 0.6, 0.7], confidence: 0.9 }],
        spans: [span(1, 0)], readSeconds: 60, done: true }) : false;
    expect(textOf(await call(c, "faces", { mediaId: "m1", track: 3 }))).toContain("No track 3 in 0.0-60.0 s; this range has tracks 1.");
    expect(textOf(await call(c, "faces", { mediaId: "m2" }))).toContain("only a video has faces to find");
    expect(textOf(await call(c, "faces", { mediaId: "nope" }))).toContain("Use project_get for media ids");
  });
});

describe("lip_sync and timeline_picture_sync", () => {
  it("passes the stretches asked for to the engine and returns its measurements as they are", async () => {
    const c = await connect();
    const measured = { mediaId: "m1", frameSeconds: 0.033, done: true, together: { soundLeads: 0.68, match: 0.26, matchInSync: 0.06, frames: 1800, stretches: 2 },
      stretches: [{ from: 10, to: 40, face: { mouth: [0.45, 0.4, 0.55, 0.5], yaw: 0, seconds: 30 }, reading: { soundLeads: 0.7, match: 0.3, matchInSync: 0.05, frames: 900 } }] };
    mock.state.extra = (req, res) => req.path.endsWith("/media/m1/lip-sync") ? reply(res, measured) : false;
    expect(JSON.parse(textOf(await ok(c, "lip_sync", { mediaId: "m1", from: 10, to: 70, count: 2 })))).toEqual(measured);
    const asked = sent("/projects/prj_test/media/m1/lip-sync", "GET").at(-1)!.query;
    expect([asked.get("from"), asked.get("to"), asked.get("count"), asked.get("seconds")]).toEqual(["10", "70", "2", null]);
    expect(textOf(await call(c, "lip_sync", { mediaId: "m2" }))).toContain("only a video has a picture");
    expect(toolAnnotations("lip_sync").readOnlyHint).toBe(true);
    await c.close();
  });

  it("moves the picture later in the recording as one proposal, leaving its sound where it was", async () => {
    const tl = emptyTimeline("prj_test");
    tl.version = "cut";
    const talk = makeMediaClip("m1", 10, 20, 0);
    tl.tracks[0]!.clips = [talk];
    mock.state.timeline = tl;
    const c = await connect();
    try {
      await ok(c, "timeline_get");
      const result = await ok(c, "timeline_picture_sync", { mediaId: "m1", soundLeads: 0.65, reason: "The camera's sound runs 0.65 s ahead of its picture in every stretch measured." });
      expect(textOf(result)).toContain("Moved the picture of 1 clip.");
      const body = sent("/projects/prj_test/changes").at(-1)!.body as { ops: Array<{ op: string; clipId?: string; clip?: MediaClip; patch?: Record<string, unknown> }>; fromVersion: string; description: string };
      expect(body).toMatchObject({ fromVersion: "cut", description: "Put the picture in time with its sound" });
      expect(body.ops.find(o => o.op === "addClip")!.clip).toMatchObject({ mediaId: "m1", sourceIn: 10, sourceOut: 20, timelineIn: 0, volume: 1 });
      expect(body.ops.find(o => o.op === "updateClip" && o.clipId === talk.id)!.patch).toMatchObject({ volume: 0, sourceIn: 10.65, sourceOut: 20.65, timelineIn: 0 });
      expect(textOf(await call(c, "timeline_picture_sync", { mediaId: "m2", soundLeads: 0.2 }))).toContain("only a video");
      expect(textOf(result)).not.toContain("pictureFromSound");
    } finally { await c.close(); }
  });

  it("says when a save moved pictures by hand to more than one distance from their sound", async () => {
    // A follow-up moved the opening seven frames, then every clip six more: thirteen in the opening, where six was meant.
    const tl = emptyTimeline("prj_test");
    tl.version = "cut";
    const opening = makeMediaClip("m1", 10.234, 20.234, 0, { volume: 0 }), rest = makeMediaClip("m1", 30, 40, 10, { volume: 0 });
    tl.tracks[0]!.clips = [opening, rest];
    tl.tracks.push({ id: "v1_dialogue", kind: "audio", name: "V1 dialogue", muted: false, hidden: false, clips: [makeMediaClip("m1", 10, 20, 0), makeMediaClip("m1", 30, 40, 10)] });
    mock.state.timeline = tl;
    const c = await connect();
    try {
      await ok(c, "timeline_get");
      const saved = JSON.parse(textOf(await ok(c, "timeline_propose", { intent: "requested", description: "Matched your camera to your voice", reason: "Your voice was ahead of your mouth.", ops: [
        { op: "updateClip", clipId: opening.id, patch: { sourceIn: 10.434, sourceOut: 20.434 } }, { op: "updateClip", clipId: rest.id, patch: { sourceIn: 30.2, sourceOut: 40.2 } }] })));
      expect(saved.pictureFromSound).toEqual([{ mediaId: "m1", moved: [{ soundLeads: 0.434, clips: 1, from: 0, to: 10 }, { soundLeads: 0.2, clips: 1, from: 10, to: 20 }] }]);
      expect(saved.pictureFromSoundNext).toContain("timeline_picture_sync sets that for every clip");
      expect(saved.oneEdit).toBeUndefined();
    } finally { await c.close(); }
  });

  it("says when the edits a picture-sync-only save named are listed for the editor as one", async () => {
    const tl = emptyTimeline("prj_test");
    tl.version = "cut";
    const opening = makeMediaClip("m1", 10, 20, 0, { volume: 0 }), rest = makeMediaClip("m1", 30, 40, 10, { volume: 0 });
    tl.tracks[0]!.clips = [opening, rest];
    tl.tracks.push({ id: "v1_dialogue", kind: "audio", name: "V1 dialogue", muted: false, hidden: false, clips: [makeMediaClip("m1", 10, 20, 0), makeMediaClip("m1", 30, 40, 10)] });
    mock.state.timeline = tl;
    const c = await connect();
    try {
      await ok(c, "timeline_get");
      const saved = JSON.parse(textOf(await ok(c, "timeline_propose", { intent: "requested", description: "Matched your camera to your voice", reason: "Your voice was ahead of your mouth.",
        ops: [{ op: "updateClip", clipId: opening.id, patch: { sourceIn: 10.2, sourceOut: 20.2 } }, { op: "updateClip", clipId: rest.id, patch: { sourceIn: 30.2, sourceOut: 40.2 } }],
        timelineEdits: [{ kind: "other", label: "Opening in sync", range: { start: 0, end: 10 }, reason: "Mouth late." }, { kind: "other", label: "Rest in sync", range: { start: 10, end: 20 }, reason: "Mouth late." }] })));
      expect(saved.oneEdit).toEqual({ listed: 2 });
      expect(saved.oneEditNext).toContain("the editor's list has it as one edit");
      // Any other save keeps the edits as named.
      const cut = JSON.parse(textOf(await ok(c, "timeline_propose", { intent: "requested", description: "Took out a pause", reason: "Dead air.",
        ops: [{ op: "rippleDelete", start: 5, end: 5.5 }], timelineEdits: [{ kind: "cut", label: "Pause", range: { start: 5, end: 5 }, reason: "Dead air." }] })));
      expect(cut.oneEdit).toBeUndefined();
    } finally { await c.close(); }
  });
});

describe("a graphic page's files", () => {
  it("reads each relative link once, decoded as a browser decodes it, and a stray % as part of the name", () => {
    const html = `<img src="a%b.png"><img src="logo%20dark.svg"><img src='logo%20dark.svg'><link href="https://fonts.example/x.css">
      <img src="/abs/pic.png"><style>@font-face { src: url("fonts/Brand.woff2") } .x { background: url(bg.jpg?v=2) }</style>`;
    expect(relativeLinks(html)).toEqual(["a%b.png", "logo dark.svg", "fonts/Brand.woff2", "bg.jpg"]);
  });
});
