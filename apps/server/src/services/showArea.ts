/**
 * What of a recording's picture viewers may see: boxes an agent or the editor gave on single frames, kept with the
 * project, and where each still holds. When a box needs the recording's edges, they are read once, a small frame
 * every few seconds, and kept beside the waveform for later boxes.
 */
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { resolveMediaFileAsync } from "@scarlet/render";
import { AREA_HOLDS_AT, AREA_PICTURE_CHANGE, AREA_SIDES, SHOW_EDGE_HEIGHT, SHOW_EDGE_STEP, SHOW_EDGE_VERSION, SHOW_EDGE_WIDTH, assignAreas, edgeBits, edgeBytes, sideFits,
  type AreaBox, type AreaSide, type HeldArea, type ShowArea, type Task, type TaskAttempt } from "@scarlet/shared";
import type { Ctx } from "../context.js";
import { badRequest, notFound } from "../errors.js";
import { taskFailureReason } from "../telemetry/failureReason.js";
import { waitFor } from "../events.js";
import { taskCapabilities, areaAt, wholePicture } from "@scarlet/shared";
import { atomicWriteFile, errorMessage, rememberLast } from "../util.js";
import { clip, humanDuration } from "../logText.js";
import { FINISHED_TASK, areaCheckSaved, createTask } from "./tasks.js";
import { requireActiveAttempt } from "./taskAttempt.js";
import { pictureChanges } from "./pictureCuts.js";
import { effectiveRenderLimits } from "./machine.js";
import { FRAME_MEMORY_WAIT_MS } from "./pictureWork.js";
import { withFrames, type VideoMedia } from "./pictureReading.js";

export interface ShowAreaState {
  mediaId: string;
  /** Seconds between the frames edges were read on. */
  step: number;
  /** False while the recording's edges are still being read: `areas` then have no holds yet. */
  done: boolean;
  error?: string;
  areas: HeldArea[];
  /** Stretches of source seconds no area holds for. */
  unset: Array<[number, number]>;
}

interface Edges { frames: number; bits: Buffer }
const reading = new Map<string, Promise<Edges>>();
const kept = new Map<string, Edges>();
const failed = new Map<string, string>();

const edgePath = (ctx: Ctx, media: VideoMedia) => join(ctx.paths.waveforms(media.projectId), `${media.id}.show-edges.v${SHOW_EDGE_VERSION}.bin`);
const sourceFile = async (ctx: Ctx, media: VideoMedia) => {
  const file = await resolveMediaFileAsync(ctx.paths.media(media.projectId), media);
  if (!file) throw notFound("source file");
  return file;
};

/** The recording's edges, read now if they never were. One reading per recording runs at a time. */
function edges(ctx: Ctx, media: VideoMedia): Promise<Edges> {
  const have = kept.get(media.id);
  if (have) return Promise.resolve(have);
  let run = reading.get(media.id);
  if (!run) {
    run = (async () => {
      const path = edgePath(ctx, media), size = edgeBytes();
      const saved = await readFile(path).catch(() => undefined);
      if (saved && saved.length >= size && saved.length % size === 0) return { frames: saved.length / size, bits: saved };
      const file = await sourceFile(ctx, media), started = Date.now(), parts: Uint8Array[] = [];
      // A reading a running edit asked for: a pause of the project's media work doesn't stop it, the project closing does.
      await withFrames(ctx, media, file, "show-edges", { start: 0, end: media.duration ?? 0, fps: 1 / SHOW_EDGE_STEP, width: SHOW_EDGE_WIDTH, height: SHOW_EDGE_HEIGHT,
        signal: ctx.projectSignal(media.projectId), fromCopy: true }, (_at, rgb) => { parts.push(edgeBits(rgb)); return false; }, async () => undefined);
      if (!parts.length) throw new Error("no frames could be read");
      const bits = Buffer.concat(parts);
      await atomicWriteFile(path, bits, `${path}.${randomUUID()}`);
      ctx.log(`[show-area] ${media.id}: read ${parts.length} frames' edges in ${((Date.now() - started) / 1000).toFixed(1)} s`);
      return { frames: parts.length, bits };
    })();
    reading.set(media.id, run);
    run.then(found => { failed.delete(media.id); rememberLast(kept, media.id, found, 3); }, error => {
      failed.set(media.id, errorMessage(error));
      if (!ctx.projectSignal(media.projectId).aborted) ctx.log(`[show-area] ${media.id}: its edges couldn’t be read: ${clip(errorMessage(error))}`);
    })
      .finally(() => reading.delete(media.id));
  }
  return run;
}

function saved(ctx: Ctx, mediaId: string): ShowArea[] {
  return (ctx.db.prepare("SELECT json_remove(json, '$.checkedBy') AS json FROM show_areas WHERE media_id = ? ORDER BY at").all(mediaId) as Array<{ json: string }>).map(row => JSON.parse(row.json) as ShowArea);
}

/** A recording's areas and where each holds. The optional picture change scan may have a shorter wait than the edges. */
export async function showArea(ctx: Ctx, media: VideoMedia, opts: { waitMs: number; changesWaitMs?: number }): Promise<ShowAreaState> {
  const areas = saved(ctx, media.id), duration = media.duration ?? 0;
  const base = { mediaId: media.id, step: SHOW_EDGE_STEP };
  // There is nothing to match until a box is given. A single whole picture holds for the
  // recording. With several boxes the sampled frames still decide which one holds where.
  if (duration > 0 && !areas.length) return { ...base, done: true, areas: [], unset: [[0, duration]] };
  if (duration > 0 && areas.length === 1 && wholePicture(areas[0]!.area)) {
    return { ...base, done: true, areas: [{ ...areas[0]!, holds: [[0, duration]] }], unset: [] };
  }
  const run = edges(ctx, media);
  run.catch(() => {});
  // Where the picture changes at once, so a box with one edge to find holds until a switch to another app. Read beside
  // the edges; until it has been, such a box holds only on its own frame. The whole picture holds wherever no other box
  // does, whatever the picture does: with no other box there is nothing for the changes to decide, and on 2026-11-22
  // each of a pass's five checks of a camera waited 100 s for a reading of every frame of it.
  const changesWait = Math.min(opts.waitMs, opts.changesWaitMs ?? opts.waitMs);
  const changes = areas.some(a => !wholePicture(a.area)) ? pictureChanges(ctx, media, AREA_PICTURE_CHANGE, changesWait).catch(() => undefined) : Promise.resolve(undefined);
  const found = await Promise.race([run.catch(() => undefined), new Promise<undefined>(done => { setTimeout(() => done(undefined), opts.waitMs).unref(); })]);
  if (!found) {
    const error = failed.get(media.id);
    return { ...base, done: false, ...(error && !reading.has(media.id) && { error }), areas: areas.map(a => ({ ...a, holds: [] })), unset: [] };
  }
  const size = edgeBytes();
  const assigned = assignAreas(found.frames, duration, areas, (frame, area) => sideFits(found.bits.subarray(frame * size, (frame + 1) * size), area),
    SHOW_EDGE_STEP, await changes);
  return { ...base, done: true, ...assigned };
}

/** The edges of the exact frame a box was given on, so a box's missing lines are read where the agent looked. */
async function frameEdges(ctx: Ctx, media: VideoMedia, at: number): Promise<Uint8Array | undefined> {
  let bits: Uint8Array | undefined;
  const file = await sourceFile(ctx, media);
  await withFrames(ctx, media, file, "show-area", { start: at, end: Math.min(media.duration ?? at + 1, at + 0.5), fps: 4, width: SHOW_EDGE_WIDTH, height: SHOW_EDGE_HEIGHT,
    signal: ctx.projectSignal(media.projectId), fromCopy: true }, (_at, rgb) => { bits ??= edgeBits(rgb); return false; }, async () => undefined).catch((error: unknown) => {
    // The box is saved as given, with no line to hold it by.
    if (!ctx.projectSignal(media.projectId).aborted) ctx.log(`[show-area] ${media.id}: the frame at ${at.toFixed(2)} s couldn’t be read, its box is kept as given: ${clip(errorMessage(error))}`);
    return undefined;
  });
  return bits;
}

export interface ShowAreaEdit { set?: Array<{ at: number; area: number[] }>; remove?: number[] }

/** Add, replace (same second) or remove areas. Each new box records the edges it has no line under on its own frame. */
export async function editShowAreas(ctx: Ctx, media: VideoMedia, edit: ShowAreaEdit, attempt?: TaskAttempt): Promise<void> {
  const duration = media.duration ?? 0;
  const rows: ShowArea[] = [];
  for (const { at, area } of edit.set ?? []) {
    if (!(at >= 0 && at <= duration)) throw badRequest("bad_time", `An area's second is inside the recording's ${duration.toFixed(2)} s.`);
    if (area.length !== 4 || area.some(n => !(n >= 0 && n <= 1)) || !(area[2]! - area[0]! >= 0.05 && area[3]! - area[1]! >= 0.05)) {
      throw badRequest("bad_area", "An area is [left, top, right, bottom] as fractions of the picture, at least a twentieth of it each way.");
    }
    const box = area.map(n => Math.round(n * 10000) / 10000) as AreaBox;
    const bits = wholePicture(box) ? undefined : await frameEdges(ctx, media, at);
    // A side given within a percent of a line goes onto the line: a box read from a picture is good to about half a
    // percent, and the line is what the area is held by. A side with no line near stays where it was given.
    if (bits) AREA_SIDES.forEach((side, i) => {
      if (box[i]! <= 0.002 || box[i]! >= 0.998) return;
      let best = box[i]!, most = sideFits(bits, box)[side];
      for (let step = -5; step <= 5; step++) {
        const moved = [...box] as AreaBox;
        moved[i] = Math.round((box[i]! + step * 0.002) * 10000) / 10000;
        const fit = sideFits(bits, moved)[side];
        if (fit > most || (fit === most && Math.abs(moved[i]! - box[i]!) < Math.abs(best - box[i]!))) { most = fit; best = moved[i]!; }
      }
      if (most >= AREA_HOLDS_AT) box[i] = best;
    });
    const fits = bits && sideFits(bits, box);
    const noLine: AreaSide[] = fits ? AREA_SIDES.filter(side => fits[side] < AREA_HOLDS_AT) : [];
    rows.push({ at: Math.round(at * 1000) / 1000, area: box, noLine });
  }
  ctx.db.transaction(() => {
    // Reading the frame can outlive a cancelled check. Verify the attempt again at the write.
    const task = requireActiveAttempt(ctx, attempt, media.projectId);
    // Reject a mismatched answer here, while the check can still correct it. Never let a
    // one-frame check replace or remove a different frame and then fail at completion.
    if (task?.kind === "area_check") {
      const target = task.context.areaCheck;
      if (!target || target.mediaId !== media.id || rows.length !== 1 || rows[0]!.at !== target.at || edit.remove?.length) {
        throw badRequest("wrong_check_frame", target
          ? `Save just the area for ${target.mediaId} at ${target.at} s with no removals.`
          : "This check has no frame to save.");
      }
    }
    for (const at of edit.remove ?? []) ctx.db.prepare("DELETE FROM show_areas WHERE media_id = ? AND abs(at - ?) < 0.0005").run(media.id, at);
    for (const row of rows) {
      ctx.db.prepare("DELETE FROM show_areas WHERE media_id = ? AND abs(at - ?) < 0.0005").run(media.id, row.at);
      const stored = task?.kind === "area_check" ? { ...row, checkedBy: task.id } : row;
      ctx.db.prepare("INSERT INTO show_areas (media_id, at, json, created_at) VALUES (?, ?, ?, ?)").run(media.id, row.at, JSON.stringify(stored), new Date().toISOString());
    }
  })();
}

/** How many frames one ask looks at. A recording with more unset stretches than this is asked about again by the next save. */
const ASKS_AT_ONCE = 12;

/**
 * Ask what viewers may see at these source seconds of a recording: a short run of its own for each, with the asking
 * request's agent and model, beside that request and outside the project's queue, when that model can see images. Each
 * looks at one full-size frame and saves an area. Waits for them up to `waitMs`. A second an area already holds for
 * starts none unless asked `again`, and neither does one in a stretch another run is already looking at.
 *
 * A recording with no area yet gets one look before the rest: a camera's answer is the whole picture, which holds for
 * all of it, and ten looks at once all said so (29 of one pass's 48 looks were at its camera, 2026-11-17). Once two
 * looks have both said the whole picture and none has said otherwise, asking `again` starts no more.
 */
export async function askAreas(ctx: Ctx, media: VideoMedia, opts: { seconds: number[]; taskId: string; waitMs: number; again?: boolean }): Promise<{ asked: number; answered: number; waiting: number; cannotLook?: true }> {
  const asker = ctx.repos.tasks.get(opts.taskId);
  if (!asker || asker.projectId !== media.projectId || asker.agent === "api" || asker.kind === "area_check") {
    return { asked: 0, answered: 0, waiting: 0 };
  }
  // A model that can't see pictures can't look at a frame. Said so, the save goes ahead and reports what no area covers.
  if (!taskCapabilities(asker, (ctx.options.env ?? process.env).SCARLET_AGENT_CAPS).images) {
    return { asked: 0, answered: 0, waiting: 0, cannotLook: true };
  }
  const deadline = Date.now() + opts.waitMs;
  let state = await showArea(ctx, media, { waitMs: Math.min(opts.waitMs, 240_000) });
  if (!state.done) {
    ctx.log(`[show-area] ${media.id}: ${state.error ? "its edges couldn’t be read" : `its edges weren’t read within ${humanDuration(Math.min(opts.waitMs, 240_000))}`}, so no frames are asked about for ${asker.id}`);
    return { asked: 0, answered: 0, waiting: 0 };
  }
  const liveChecks = () => ctx.repos.tasks.select("project_id = ? AND kind = 'area_check' AND state NOT IN ('done', 'failed', 'cancelled')", [media.projectId])
    .filter(task => task.context.areaCheck?.mediaId === media.id);
  const live = liveChecks();
  const watched = [...live];
  let asked = 0;
  // One look serves the frames near it in a stretch: a second within a few minutes of one being looked at starts none.
  const NEAR = 150;
  const taken: number[] = live.map(task => task.context.areaCheck!.at);
  const result = () => {
    const current = watched.map(task => ctx.repos.tasks.get(task.id));
    const waiting = current.filter(task => task && !FINISHED_TASK.has(task.state)).length;
    const answered = current.filter(task => task?.state === "done" && areaCheckSaved(ctx, task)).length;
    return { asked, answered, waiting };
  };
  // Woken as a look this engine runs changes state; read again every half second for looks another engine runs.
  const settle = async () => {
    let heldAt: number | undefined;
    while (Date.now() < deadline) {
      const pending = watched.map(task => ctx.repos.tasks.get(task.id)).filter((task): task is Task => !!task && !FINISHED_TASK.has(task.state));
      if (!pending.length) return;
      // Wait out a brief dip as the frame reader does. If every remaining check
      // is held, return them as waiting while they keep their place in line.
      if (pending.every(task => task.state === "queued") && effectiveRenderLimits(ctx.settings()).lowMemory) {
        heldAt ??= Date.now();
        if (Date.now() - heldAt >= FRAME_MEMORY_WAIT_MS) return;
      } else heldAt = undefined;
      const ids = new Set(pending.map(task => task.id));
      await waitFor(ctx.bus, "ws", Math.min(500, deadline - Date.now()), e => e.type === "task.updated" && ids.has(e.task.id));
    }
  };
  const start = (seconds: number[], most: number) => {
    const allWhole = state.areas.length >= 2 && state.areas.every(a => wholePicture(a.area));
    let started = 0;
    for (const second of seconds) {
      if (started >= most || asked >= ASKS_AT_ONCE) break;
      if (!(second >= 0 && second <= (media.duration ?? 0)) || (opts.again ? allWhole : areaAt(state.areas, second))) continue;
      const stretch = state.unset.find(([from, to]) => second >= from - 1e-6 && second < to + 1e-6);
      if (taken.some(other => Math.abs(other - second) < NEAR && (!stretch || (other >= stretch[0] && other < stretch[1])))) continue;
      taken.push(second);
      // Rounding the last few milliseconds up can ask for a frame past the recording.
      const last = Math.max(0, Math.ceil((media.duration ?? 0) * 100) - 1);
      const at = Math.min(Math.round(second * 100), last) / 100;
      watched.push(createTask(ctx, { projectId: media.projectId, kind: "area_check", agent: asker.agent, model: asker.model, effort: asker.effort, fast: asker.fast,
        serviceTier: asker.serviceTier, instruction: `What viewers may see of ${media.name ?? media.id} at ${at} s`, context: { checksTaskId: asker.id, ...(asker.context.branch && { branch: asker.context.branch }), areaCheck: { mediaId: media.id, at } },
        createdBy: asker.createdBy }));
      asked++; started++;
    }
  };
  if (!state.areas.length) {
    if (!live.length) start(opts.seconds, 1);
    await settle();
    // The entire recording depends on this first answer. Give an empty result or a
    // crashed worker one more try within the original wait, never a second batch.
    const first = !live.length && watched[0] ? ctx.repos.tasks.get(watched[0].id) : undefined;
    if (first?.state === "failed" && !first.interrupted && Date.now() < deadline) {
      const reason = taskFailureReason(first);
      if (reason === "check_incomplete" || reason === "crashed") {
        ctx.db.transaction(() => {
          const parent = ctx.repos.tasks.get(asker.id);
          if (!parent || parent.startedAt !== asker.startedAt || parent.pendingHandOffs ||
              (parent.state !== "claimed" && parent.state !== "running") || liveChecks().length || saved(ctx, media.id).length) return;
          taken.length = 0;
          start([first.context.areaCheck!.at], 1);
        }, "immediate")();
        await settle();
      }
    }
    // The first crop can start the edge scan here. Give it the time left after the look,
    // keeping the shorter wait for picture changes that can still be read in the background.
    state = await showArea(ctx, media, { waitMs: Math.max(0, Math.min(deadline - Date.now(), 240_000)), changesWaitMs: 5000 });
    // An unanswered first look gives no basis for starting a batch of the same checks.
    if (!state.done || !state.areas.length) return result();
  }
  start(opts.seconds, ASKS_AT_ONCE);
  if (asked) ctx.log(`[show-area] ${media.id}: asked about ${asked} frame${asked === 1 ? "" : "s"} for ${asker.id}`);
  await settle();
  return result();
}
