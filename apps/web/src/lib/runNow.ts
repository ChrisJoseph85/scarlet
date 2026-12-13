import { createdMixOf, offersExport, type TaskEvent } from "@scarlet/shared";
import { clock } from "./format";
import { pendingMediaWaits, readsPlain, taskActivityLabel, TIDYING, toolInput, toolName, waitingFor } from "./taskActivity";

export const activityKey = (text: string) => text.trim().replace(/\s+/g, " ").replace(/[.!?…]+$/, "").toLowerCase();

const DIALOGUE_APPLY_PROGRESS = /^(?:I[’']m applying the dialogue decisions to the timeline|Applying the dialogue cuts)\.?$/i;

/** The activity field is a short action. A progress message can also carry a decision or a final reply. */
function reportedActivity(value: unknown) {
  if (typeof value !== "string") return;
  const label = value.trim();
  if (label === "Handing off" || label.length > 48 || !/^[\p{L}][\p{L}’-]*(?: [\p{L}][\p{L}’-]*)?$/u.test(label)) return;
  return label;
}

/** The same work labels feed the live line and the list of earlier activities. */
export function workActivity(event: TaskEvent, callTime?: CallTime): string | undefined {
  if (event.type === "log" && event.data?.kind === "editor_progress") {
    if (event.data.scanPage || event.data.reviewCounter || offersExport(event) || createdMixOf(event)) return;
    return reportedActivity(event.data.activity);
  }
  if (event.type !== "tool") return;
  const name = toolName(event);
  if (name === "learning_suggest") return;
  const input = toolInput(event);
  if (name === "task_log") return reportedActivity(input.activity);
  return toolWords(name, input, callTime) ?? taskActivityLabel(event);
}

/** A heading can recur with a new result. Only crossing into a different stage ends the previous action. */
function startsStage(events: readonly TaskEvent[], index: number) {
  const stage = events[index]?.data?.stage;
  if (typeof stage !== "string") return false;
  for (let i = index - 1; i >= 0; i--) {
    const previous = events[i]!;
    if (previous.type === "log" && previous.data?.kind === "editor_progress" && typeof previous.data.stage === "string") {
      return activityKey(previous.data.stage) !== activityKey(stage);
    }
  }
  return true;
}

/** Keep the current action through commentary, save receipts and background counters. */
export function runNow(events: readonly TaskEvent[], callTime?: CallTime): string | undefined {
  const waits = pendingMediaWaits(events);
  // Waits that ended after the moment the walk back has reached: a wait that began before them is over.
  const ended = new Set<string>();
  let compactionEnded = false;
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i]!;
    switch (event.type) {
      case "answer": return "Reading your answer";
      case "tool": {
        if (waitingFor(event, waits)) return taskActivityLabel(event, waits);
        const words = workActivity(event, callTime);
        if (words) return words;
        continue;
      }
      case "log": {
        const kind = event.data?.kind;
        if (kind === "init") return STARTING;
        if (kind === "reasoning") return "Thinking";
        if (kind === "connection") return "Reconnecting to the model";
        if (kind === "compaction") {
          if (event.data?.active === true && !compactionEnded) return TIDYING;
          compactionEnded = true;
          continue;
        }
        if (kind === "media_wait") {
          const key = `${event.data?.wait}/${event.data?.mediaId}`;
          if (event.data?.done) ended.add(key);
          if (event.data?.done || ended.has(key)) continue;
          return taskActivityLabel(event);
        }
        if (kind !== "editor_progress") continue;
        if (event.data?.scanPage || typeof event.data?.reviewCounter === "string" || offersExport(event) || createdMixOf(event)) continue;
        if (DIALOGUE_APPLY_PROGRESS.test(event.text.trim())) {
          // dialogue_apply_cuts has a richer tool label ("Saving 8 cuts in 23:05–26:40");
          // only fall back to a concise phrase when tool events aren't in this history.
          if (events.slice(0, i).some(prev => prev.type === "tool" && toolName(prev) === "dialogue_apply_cuts")) continue;
          return "Applying the dialogue cuts";
        }
        const activity = workActivity(event);
        if (activity) return activity;
        if (startsStage(events, i)) return;
        continue;
      }
      default: continue;
    }
  }
  return undefined;
}

/** What a run says before its first call. */
export const STARTING = "Getting started";

/** True when the run's latest meaningful action is starting or polling a hand-off. */
export function waitingOnHandOff(events: readonly TaskEvent[]): boolean {
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i]!;
    if (event.type === "tool") return toolName(event) === "hand_off";
    if (event.type === "log") {
      const kind = event.data?.kind;
      if (kind === "reasoning" || kind === "usage" || kind === "compaction") continue;
      if (kind === "editor_progress") {
        if (event.data?.activity === "Handing off" || /^Handed .+ to /i.test(event.text.trim())) return true;
        if (event.data?.scanPage || typeof event.data?.reviewCounter === "string" || offersExport(event) || createdMixOf(event)) continue;
        return false;
      }
      continue;
    }
    if (event.type === "change" || event.type === "answer" || event.type === "question") return false;
  }
  return false;
}

/** Where a call of the waiting pass is in the video, as its row and its tag say it. A cut Scarlet hasn't asked about has none. */
export type CallTime = (changeId: unknown, index: number) => number | undefined;

const num = (value: unknown) => typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
const field = (input: object, key: string) => key in input ? (input as Record<string, unknown>)[key] : undefined;
const count = (value: unknown) => Array.isArray(value) ? value.length : undefined;

/** A span of the recording, "1:02–1:10", or the moment it starts at. */
function span(input: object, from = "start", to = "end") {
  const start = num(field(input, from)), end = num(field(input, to));
  if (start === undefined) return "";
  return end !== undefined && end - start >= 1 ? ` ${clock(start)}–${clock(end)}` : ` at ${clock(start)}`;
}

/** A call on the project, said as the work it is. Undefined for a call with no words of its own here. */
function toolWords(name: string, raw: unknown, callTime?: CallTime): string | undefined {
  const input = raw && typeof raw === "object" ? raw : {};
  switch (name) {
    case "project_get": return "Looking at the project";
    case "media_list": return "Looking through your footage";
    case "notes_list": return "Reading your notes";
    case "audio_sync": return "Lining up the recordings";
    case "media_profile": return "Measuring the sound";
    case "music_beats": return `Finding the beat of the music${span(input, "from", "to")}`;
    case "source_audio": return "Checking the original sound";
    case "dialogue_scan": {
      const from = num(field(input, "from"));
      return !from ? "Reading the dialogue from the start" : `Reading the dialogue at ${clock(from)}`;
    }
    case "transcript_get": return `Reading the transcript${span(input, "from", "to")}`;
    case "transcript_search": return "Searching the transcript";
    case "transcript_fix": return "Correcting the transcript";
    case "media_frame": return `Looking at the picture${span(input, "t")}`;
    case "timeline_frame": return "Looking at the edit";
    case "screen_text": return `Reading the text on screen${span(input, "from", "to")}`;
    case "screen_motion": return `Watching where the screen changes${span(input, "from", "to")}`;
    case "screen_reading": return `Finding where the screen is read aloud${span(input, "from", "to")}`;
    case "faces": return `Finding where the faces are${span(input, "from", "to")}`;
    case "lip_sync": return "Checking the lip sync";
    case "frame_contact_sheet": return `Looking at the picture${span(input)}`;
    case "frame_contact_sheet_batch": {
      const n = count(field(input, "windows"));
      return n && n > 1 ? `Looking at the picture in ${n} passages` : "Looking at the picture";
    }
    case "waveform_get": case "sound_picture": return `Looking at the waveform${span(input)}`;
    case "dialogue_check_join": {
      const n = count(field(input, "cuts"));
      return n && n > 1 ? `Checking how ${n} joins sound` : "Checking how the join sounds";
    }
    case "timeline_join_audit": return "Checking how the joins sound";
    case "dialogue_apply_cuts": {
      const n = count(field(input, "cuts"));
      const range = field(input, "range");
      const at = range && typeof range === "object" ? span(range) : "";
      const where = at.startsWith(" at ") ? at.replace(" at ", " from ") : at ? ` in${at}` : "";
      return `Saving ${n === 1 ? "1 cut" : n ? `${n} cuts` : "the cuts"}${where}`;
    }
    case "dialogue_review_inspect": {
      const index = num(field(input, "index"));
      const n = num(field(input, "count")) ?? 1;
      if (index === undefined) return "Listening to a flagged cut";
      if (n > 1 && !field(input, "wholePicture")) return `Listening to ${n} flagged cuts`;
      // A call goes by its time, the one on its row, its card and its tag. A cut Scarlet hasn't asked about has none.
      const at = callTime?.(field(input, "changeId"), index);
      return at !== undefined ? `Listening to the cut at ${clock(at)}` : "Listening to a flagged cut";
    }
    case "dialogue_review_save": return "Saving the calls on the flagged cuts";
    case "dialogue_revise_cut": return "Moving the cut";
    case "timeline_get": case "timeline_summary": case "timeline_at": return "Looking at the timeline";
    case "timeline_transcript": return "Reading the video’s words";
    case "timeline_propose": return "Saving the edit";
    case "graphic_render": return "Drawing a graphic";
    case "hand_off": {
      const kind = field(input, "type");
      return typeof kind === "string" && kind.trim() && readsPlain(kind)
        ? `Working on ${kind.trim().toLowerCase()}`
        : "Working on handed-off edit";
    }
    case "timeline_sync_multicam": return "Syncing cameras and audio";
    case "timeline_switch_cameras": return "Switching camera angles";
    case "multicam_analyze": return "Matching speakers to cameras";
    case "timeline_framing": return field(input, "preview") === true ? "Trying a framing" : "Framing the picture";
    case "version_create": return "Creating a new mix";
    case "edits_list": return "Checking your edits";
    case "edit_manage": return "Updating an edit";
    case "mix_list": return "Checking your mixes";
    case "mix_manage": return "Updating a mix";
    case "version_history": return "Reading version history";
    case "version_restore": return "Restoring a version";
    case "tasks_list": return "Checking active requests";
    case "task_manage": return "Updating the queue";
    case "scarlet_status": return "Checking Scarlet’s status";
    case "project_update": return "Updating project settings";
    case "media_manage": return "Updating media";
    case "note_manage": return "Updating a note";
    case "learning_manage": return "Updating a learning rule";
    case "skill_manage": return "Updating a skill";
    case "style_guide_manage": return "Updating a style";
    case "settings_update": return "Updating your preferences";
    case "export_manage": return "Exporting";
    case "captions_generate": return "Making captions";
    case "captions_import_srt": return "Importing captions";
    case "render_request": return "Rendering a preview";
    case "mix_loudness": return `Measuring the final mix${span(input, "from", "to")}`;
    case "render_status": return "Waiting for the preview";
    case "skills_list": return "Reading the skills";
    default: return undefined;
  }
}
