import { taskDialogueOperation, type Task, type TaskEvent } from "@scarlet/shared";
import { clock } from "./format";

const toolActivity: Record<string, string> = {
  project_get: "Reviewing your project",
  media_list: "Looking through your footage",
  media_frame: "Inspecting frame",
  frame_contact_sheet: "Comparing frames",
  frame_contact_sheet_batch: "Comparing passages",
  source_audio: "Checking the original sound",
  listen: "Hearing the sound",
  watch: "Watching the video",
  watch_video: "Watching the video",
  learn_session_get: "Checking reference videos",
  learn_video_frame: "Inspecting reference frame",
  learn_video_clip: "Watching reference clip",
  learn_video_audio: "Listening to reference audio",
  learn_watch: "Watching reference video",
  learn_listen: "Listening to reference video",
  learn_save_draft: "Updating Style and Skill",
  learn_preview_render: "Rendering Style preview",
  audio_sync: "Checking whether the sound lines up",
  transcript_get: "Reading transcript",
  transcript_search: "Searching transcript",
  transcript_fix: "Correcting the transcript",
  dialogue_scan: "Scanning dialogue",
  dialogue_check_join: "Checking how the cut sounds",
  dialogue_review_inspect: "Checking a flagged cut",
  dialogue_review_save: "Saving the flagged cuts",
  dialogue_revise_cut: "Moving the cut",
  change_review_cut: "Looking at an edit",
  dialogue_apply_cuts: "Applying edits and preparing review",
  waveform_get: "Checking the sound",
  mix_loudness: "Measuring the final mix",
  sound_picture: "Checking the sound",
  timeline_get: "Reading timeline",
  timeline_summary: "Reviewing timeline",
  timeline_at: "Inspecting timeline",
  timeline_diff: "Comparing before and after",
  timeline_transcript: "Reading the video’s words",
  timeline_join_audit: "Checking how the cuts sound",
  dialogue_check_repeats: "Checking the video for repeats",
  media_profile: "Measuring the sound",
  music_beats: "Finding the beat of the music",
  screen_text: "Reading the text on screen",
  screen_reading: "Finding what is read off the screen",
  screen_motion: "Watching where the screen changes",
  faces: "Finding where the faces are",
  multicam_analyze: "Matching speakers to cameras",
  timeline_propose: "Proposing edit",
  timeline_sync_multicam: "Syncing cameras and audio",
  timeline_picture_sync: "Syncing picture and sound",
  timeline_switch_cameras: "Switching camera angles",
  timeline_crossfade_audio: "Smoothing dialogue",
  timeline_framing: "Framing the picture",
  version_create: "Creating a new mix",
  screen_area: "Marking what viewers may see",
  timeline_first_cut: "Building the first version of the video",
  captions_import_srt: "Importing timed captions",
  captions_generate: "Generating captions",
  change_get: "Looking over the change",
  change_list: "Looking through your edits",
  edits_list: "Checking your edits",
  edit_manage: "Updating an edit",
  mix_list: "Checking your mixes",
  mix_manage: "Updating a mix",
  version_history: "Reading version history",
  version_restore: "Restoring a version",
  tasks_list: "Checking active requests",
  task_manage: "Updating the queue",
  scarlet_status: "Checking Scarlet’s status",
  project_update: "Updating project settings",
  media_find: "Looking for your files",
  narration_options: "Checking narration options",
  narration_generate: "Making a narration take",
  media_import: "Adding your files",
  media_wait: "Waiting for your files",
  media_manage: "Updating media",
  note_manage: "Updating a note",
  learning_manage: "Updating a learning rule",
  skill_manage: "Updating a skill",
  style_guide_manage: "Updating a style",
  settings_update: "Updating your preferences",
  export_manage: "Exporting",
  edit_flag: "Flagging an edit for you",
  notes_list: "Reading notes",
  note_reply: "Replying to your note",
  note_resolve: "Closing your note",
  render_request: "Preparing your video",
  render_status: "Checking your video",
  asset_add: "Adding media",
  hand_off: "Working on handed-off edit",
  graphic_render: "Drawing a graphic",
  graphic_get: "Reading a graphic",
  web_capture: "Capturing a page from the web",
  web_video: "Getting a video from the web",
  style_guide_save: "Saving the style",
  style_guide_get: "Reading the style",
  style_guide_sound_import: "Adding a sound effect",
  style_guide_media_import: "Adding style media",
  style_guide_update: "Saving the style",
  style_guide_preview_render: "Drawing a style preview",
  style_guide_preview_get: "Reading the style preview",
  style_guide_preview_backdrop: "Updating the preview footage",
  attachment_read: "Reading an attached file",
  export_otio: "Exporting the video for Resolve",
  task_question: "Asking you a question",
  skill_save_from_change: "Saving the skill",
  skill_save_edit: "Saving the skill",
  skills_list: "Reading skills",
  learning_suggest: "Noting a rule",
};

/** What the line says while the model makes room in what it remembers of the run. */
export const TIDYING = "Tidying up its notes";

// New progress messages start with a short action. Older hosts also send
// free-form commentary and diagnostics, which shouldn't displace a useful label.
function progressLabel(text: string): string | undefined {
  const heading = text.trim().split(/[:;.!?…\n—]/, 1)[0]?.trim().replace(/\s+/g, " ").replace(/^found \d+ /i, "Found ") ?? "";
  if (technical.test(heading) || command.test(heading)) return;
  if (heading.length <= 48 && /^(?:[a-z]+ing|found|read|check|inspect|find|trim|cut|review|apply|render|export)(?: [\p{L}\p{N}][\p{L}\p{N}’'-]*){1,2}$/iu.test(heading)) {
    return heading.charAt(0).toUpperCase() + heading.slice(1);
  }
  // Accept a leading action from older logs such as "Reading the transcript for clip 4".
  const action = /^(?:I['’]m |now )?([a-z]+ing)\s+(?:(?:the|a|an|your)\s+)?(transcript|waveform|timeline|captions|clips?|frames?|audio|footage|pauses|silence|notes|project|skills?|instruction)\b/i.exec(text.trim());
  if (!action) return undefined;
  const label = (action[1] + " " + action[2]).toLowerCase();
  return label.charAt(0).toUpperCase() + label.slice(1);
}

interface ActivityCall { name: string; input: Record<string, unknown> }
const calls = new WeakMap<TaskEvent, ActivityCall>();
const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);
const bareName = (name: string) => name.replace(/^(?:mcp__scarlet__|mcp_scarlet_|scarlet(?:__|[./:]))/i, "").replaceAll(".", "_").toLowerCase();

/** Read both current calls and saved histories from hosts that report the MCP dispatcher as the tool. */
function activityCall(event: TaskEvent): ActivityCall {
  const known = calls.get(event);
  if (known) return known;
  const tool = event.data?.tool;
  const raw = typeof tool === "string" ? tool : event.text.trim().split(/\s+/, 1)[0] ?? "";
  let name = bareName(raw);
  let input = record(event.data?.input) ? event.data.input : {};
  if (tool === "call_mcp_tool" && input.ServerName === "scarlet" && typeof input.ToolName === "string" && record(input.Arguments)) {
    name = bareName(input.ToolName);
    input = input.Arguments;
    if (name === "tool_call" && typeof input.name === "string" && (input.arguments == null || record(input.arguments))) {
      const target = bareName(input.name.trim());
      // Scarlet refuses questions sent through tool_call. They never reach the editor.
      if (target !== "task_question") {
        name = target;
        input = input.arguments ?? {};
      }
    }
  }
  const call = { name, input };
  calls.set(event, call);
  return call;
}

export const toolName = (event: TaskEvent) => activityCall(event).name;
export const toolInput = (event: TaskEvent) => activityCall(event).input;

export const waitLabels: Record<string, string> = { transcript: "the transcript", sound: "the sound analysis", dialogue: "dialogue analysis" };
/** The live line while a run waits for a transcript. */
export const TRANSCRIPT_WAIT = `Waiting for ${waitLabels.transcript}`;
/** Tools an agent calls again to collect media work that is still being prepared. */
export const waitTools: Record<string, string> = { transcript_get: "transcript", transcript_search: "transcript", waveform_get: "sound", dialogue_scan: "dialogue" };

function waitKey(wait: unknown, mediaId: unknown) {
  return typeof wait === "string" && typeof mediaId === "string" ? `${wait}/${mediaId}` : undefined;
}

/** Media work the run is still waiting on, as `wait/mediaId` keys. */
export function pendingMediaWaits(events: readonly TaskEvent[] = []): Set<string> {
  const waits = new Set<string>();
  for (const event of events) {
    if (event.type !== "log" || event.data?.kind !== "media_wait") continue;
    const key = waitKey(event.data.wait, event.data.mediaId);
    if (key) event.data.done ? waits.delete(key) : waits.add(key);
  }
  return waits;
}

/** The recordings a call reads: its mediaId, or the mediaIds of a read of the same range on several. */
export function inputMediaIds(input: unknown): string[] {
  if (!input || typeof input !== "object") return [];
  const { mediaId, mediaIds } = input as { mediaId?: unknown; mediaIds?: unknown };
  const ids = Array.isArray(mediaIds) ? mediaIds : [mediaId];
  return ids.filter((id): id is string => typeof id === "string");
}

/** The media work this tool call is collecting, when that work is still being prepared. */
export function waitingFor(event: TaskEvent, waits: ReadonlySet<string>): string | undefined {
  if (event.type !== "tool" || !waits.size) return;
  const { name, input } = activityCall(event);
  const wait = waitTools[name];
  return inputMediaIds(input).some(mediaId => {
    const key = waitKey(wait, mediaId);
    return key && waits.has(key);
  }) ? wait : undefined;
}

function toolLabel(name: string, event: TaskEvent): string | undefined {
  if (!Object.hasOwn(toolActivity, name)) return;
  const label = toolActivity[name]!;
  const input = toolInput(event);
  if (name === "media_wait" && input.until === "transcribed" && inputMediaIds(input).length) return TRANSCRIPT_WAIT;
  if ("index" in input && typeof input.index === "number" && Number.isSafeInteger(input.index) && input.index >= 0) {
    const count = "count" in input && typeof input.count === "number" && Number.isSafeInteger(input.count) && !("wholePicture" in input && input.wholePicture) ? input.count : 1;
    // The call's own count of where it is isn't a number the editor knows: "Edit 3" in the chat is the third edit of
    // a request's list and "Cut 3" is a call's number, so neither is said from it.
    return name === "dialogue_review_inspect" && count > 1 ? "Checking flagged cuts" : label;
  }
  const time = "from" in input ? input.from : "start" in input ? input.start : "t" in input ? input.t : undefined;
  if (typeof time !== "number" || !Number.isFinite(time) || time < 0) return label;
  // A range says how much is being read: "0:00–57:47" rather than a start that never moves.
  const end = "to" in input ? input.to : "end" in input ? input.end : undefined;
  return typeof end === "number" && Number.isFinite(end) && end - time >= 1 ? `${label} ${clock(time)}–${clock(end)}` : `${label} at ${clock(time)}`;
}

export function taskActivityLabel(event: TaskEvent, waits: ReadonlySet<string> = new Set()): string | undefined {
  switch (event.type) {
    case "tool": {
      const wait = waitingFor(event, waits);
      if (wait) return `Waiting for ${waitLabels[wait]}`;
      const tool = toolName(event);
      if (tool === "task_log") {
        const { text } = toolInput(event);
        return typeof text === "string" ? progressLabel(text) : undefined;
      }
      return toolLabel(tool, event);
    }
    case "log":
      if (event.data?.kind === "editor_progress") return event.data.scanPage ? "Scanning dialogue" : event.text.trim() || undefined;
      // Why a call saved nothing is kept for diagnosis; the agent says what it does next.
      if (event.data?.kind === "tool_refused") return undefined;
      if (event.data?.kind === "init") return "Getting started";
      if (event.data?.kind === "reasoning") return "Planning next step";
      if (event.data?.kind === "connection") return "Reconnecting to the model";
      if (event.data?.kind === "compaction") return event.data.active === true ? TIDYING : undefined;
      if (event.data?.kind === "media_wait") {
        const label = typeof event.data.wait === "string" ? waitLabels[event.data.wait] : undefined;
        return label && !event.data.done ? `Waiting for ${label}` : undefined;
      }
      return progressLabel(event.text);
    case "change": return "Proposed change";
    case "question": return "Awaiting your answer";
    case "answer": return "Reviewing your answer";
    // The task state handles failures. Recoverable tool errors stay in the event log.
  }
}

const technical = /[{}`\n\r\\]|<\/?[a-z!][^<>]*>|[-=]>|https?:\/\/|\b\w+_\w+|(?:^|\s)\/\S|\b(?:MCP|stdout|stderr|JSON|ffmpeg|ffprobe|stack trace|tool call|exit code|API endpoint)\b/i;
const command = /(?:^|\s)(?:[$%] |(?:bash|zsh|git|npm|pnpm|npx|node|python3?|curl|cargo|sudo|exec_command|ls|cd|chmod|mkdir)\s+\S)|^(?:ran|running|executed) (?:the )?(?:terminal |shell )?commands?\b|&&|\|\|/i;

const webAddress = /https?:\/\/[^\s<>"”’]+/g;

/** Whether words read as a sentence for the editor, rather than a command, a path or what a tool printed. */
export const readsPlain = (text: string) => !technical.test(text) && !command.test(text);

const savedPlaybackAllClear = /^(?:the )?playback (?:audio|repeat) check found no (?:outstanding accidental )?repeats[.!]?(?: no edits were needed[.!]?)?$/i;

/** Older passes saved the automatic recheck's all-clear as a chat message. Keep any other words for the editor. */
export function taskChatText(task: Task, text = task.summary) {
  const audit = task.repeatAudit;
  if (!text || task.state !== "done" || audit?.remaining !== 0 || audit.noFindings === false || audit.unavailable?.length) return text;
  if (taskDialogueOperation(task) === "first-cut") {
    const words = text.replace(/\*\*/g, "").trim().replace(/\s+/g, " ");
    if (savedPlaybackAllClear.test(words)) return undefined;
  }
  return text;
}

/** Keep the receipt brief, or retain the complete editorial reply without tool transcripts. */
export function editConfirmation(value?: string | null, instruction?: string, mode: "brief" | "full" = "brief"): string | undefined {
  if (!value) return;
  const normalize = (text: string) => text.toLowerCase().replace(/[.!?]+$/, "").replace(/\s+/g, " ").trim();
  const requested = normalize(instruction ?? "");
  const seen = new Set<string>();
  const lines: string[] = [];
  for (const line of value.replace(/```[\s\S]*?(?:```|$)/g, "\n").split(/\r?\n/)) {
    if (!line.trim() && mode === "full" && lines.at(-1)) lines.push("");
    const sentences: string[] = [];
    for (const part of line.trim().replace(/^[-*]\s+/, "").split(/(?<=[.!?])\s+/u)) {
      const text = part.trim().replace(/\*\*/g, "");
      // A web address Scarlet gives the editor is part of what it says, and the chat makes it a link: a sentence isn't
      // left out for holding one. Scarlet's answer to "find both of those clips" was its two links, and the chat showed
      // neither (2026-11-23).
      const words = text.replace(webAddress, "link");
      if (!text || (mode === "brief" && text.length > 320) || technical.test(words) || command.test(words) || normalize(text) === requested) continue;
      const sentence = /[.!?…”"]$/.test(text) ? text : text + ".";
      if (seen.has(sentence)) continue;
      seen.add(sentence);
      sentences.push(sentence);
      if (mode === "brief" && seen.size === 3) break;
    }
    if (sentences.length) lines.push((mode === "full" && /^\s*[-*]\s+/.test(line) ? "• " : "") + sentences.join(" "));
    if (mode === "brief" && seen.size === 3) break;
  }
  return lines.join(mode === "full" ? "\n" : " ").trim() || undefined;
}

/** A socket update can arrive while the saved history is in flight. */
export function mergeTaskEvents(history: TaskEvent[], live: TaskEvent[]): TaskEvent[] {
  const ids = new Set(history.map((event) => event.id));
  return [...history, ...live.filter((event) => !event.id || !ids.has(event.id))]
    .sort((a, b) => (Date.parse(a.at ?? "") || 0) - (Date.parse(b.at ?? "") || 0));
}
