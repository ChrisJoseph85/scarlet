import { z } from "zod/v3";

/** This reference stays between the editor and its local engine. Only a keyed digest leaves the installation. */
export const EditReviewRequest = z.object({
  changeId: z.string().min(1).max(256),
  spot: z.number().int().nonnegative().safe(),
  decision: z.enum(["keep", "revise", "undo"]),
}).strict();
export type EditReviewRequest = z.infer<typeof EditReviewRequest>;

/** Which build an install runs: a public release package, or anything built from source (dev, local-main, review apps). */
export const TELEMETRY_CHANNELS = ["release", "dev"] as const;
export type TelemetryChannel = (typeof TELEMETRY_CHANNELS)[number];

/**
 * Why a request or an export failed, as a fixed category the engine reads off the failure locally. The failure's own
 * words never leave the installation.
 */
export const FAILURE_REASONS = [
  "agent_not_installed",
  "agent_not_signed_in",
  "agent_incompatible",
  "rate_limited",
  "model_unavailable",
  "provider_error",
  "request_rejected",
  "tools_unavailable",
  "timeout",
  "interrupted",
  "crashed",
  "check_incomplete",
  "transcription_model_missing",
  "media_unreadable",
  "file_access",
  "ffmpeg_error",
  "out_of_disk",
  "network",
  "other",
] as const;
export type FailureReason = (typeof FAILURE_REASONS)[number];

/** How long a recording added to a project runs. */
export const MEDIA_DURATION_BUCKETS = ["lt_1m", "1_10m", "10_30m", "30_60m", "gt_60m"] as const;
export type MediaDurationBucket = (typeof MEDIA_DURATION_BUCKETS)[number];

export function mediaDurationBucket(seconds: number): MediaDurationBucket {
  if (seconds < 60) return "lt_1m";
  if (seconds < 600) return "1_10m";
  if (seconds < 1800) return "10_30m";
  if (seconds < 3600) return "30_60m";
  return "gt_60m";
}

/** The ways an edit leaves Scarlet. */
export const EXPORT_ROUTES = ["render", "handoff", "otio", "srt", "vtt", "youtube"] as const;
export type ExportRoute = (typeof EXPORT_ROUTES)[number];

/** The renderer can report only these actions and fixed choices. No project, filename, account or free text. */
const fileRoute = z.enum(["render", "handoff", "otio", "srt", "vtt"]);
export const UsageCheckpoint = z.union([
  z.object({
    event: z.literal("onboarding.progress"),
    step: z.enum(["shown", "sample", "look_around", "sign_in_started", "install_started", "needs_node",
      "install_failed", "sign_in_waiting", "sign_in_failed", "signed_in", "cancelled",
      "video_tools_missing", "video_tools_install_started", "video_tools_installed", "video_tools_install_failed",
      "sample_import_clicked", "sample_import_cancelled", "sample_import_failed"]),
  }).strict(),
  z.object({ event: z.enum(["edit.previewed", "export.opened"]) }).strict(),
  z.object({ event: z.enum(["export.dismissed", "export.started"]), route: z.enum(EXPORT_ROUTES) }).strict(),
  z.object({ event: z.enum(["export.destination_cancelled", "export.saved", "export.save_failed"]), route: fileRoute }).strict(),
]);
export type UsageCheckpoint = z.infer<typeof UsageCheckpoint>;

/**
 * The requests counted as feature use: things an editor (or an agent on their behalf) chose to do. The names are
 * fixed, so no path, id or free text can reach analytics. Polling, host housekeeping and agent tooling are left out,
 * and so is anything with its own event (tasks and exports).
 */
const FEATURES = [
  ["POST", "/projects", "project.create"],
  ["POST", "/projects/sample", "project.create_sample"],
  ["PATCH", "/projects/:id", "project.update"],
  ["DELETE", "/projects/:id", "project.trash"],
  ["POST", "/projects/:id/restore", "project.restore"],
  ["POST", "/projects/:id/threads/:threadId/disposition", "thread.file"],

  ["GET", "/projects/:id/versions/:v/export.otio", "timeline.export_otio"],
  ["GET", "/projects/:id/versions/:v/export.srt", "timeline.export_srt"],
  ["GET", "/projects/:id/versions/:v/export.vtt", "timeline.export_vtt"],
  ["POST", "/projects/:id/versions/:v/handoff", "timeline.export_handoff"],
  ["POST", "/projects/:id/branches", "branch.create"],
  ["PATCH", "/projects/:id/branches/:name", "branch.rename"],
  ["DELETE", "/projects/:id/branches/:name", "branch.delete"],
  ["POST", "/projects/:id/versions/:v/restore", "version.restore"],
  ["POST", "/projects/:id/versions/:v/revert", "version.revert"],
  ["POST", "/projects/:id/rejected-edits", "edit.reject"],
  ["POST", "/projects/:id/adjusted-cut", "edit.adjust"],
  ["POST", "/projects/:id/adjusted-edit", "edit.adjust"],
  ["POST", "/projects/:id/versions/:v/checkout", "version.checkout"],

  ["POST", "/projects/:id/changes", "change.propose"],
  ["POST", "/projects/:id/dialogue-cuts", "dialogue_cuts.propose"],
  ["POST", "/changes/:changeId/approve", "change.approve"],
  ["POST", "/changes/:changeId/reject", "change.reject"],
  ["POST", "/changes/:changeId/reopen", "change.reopen"],
  ["POST", "/changes/:changeId/revise", "change.revise"],
  ["PUT", "/changes/:changeId/cut-choices", "change.cut_choices"],
  ["PUT", "/projects/:projectId/changes/:changeId/cut-choices", "change.cut_choices"],
  ["POST", "/changes/:changeId/staged-cuts/:index", "change.revise_cut"],
  ["POST", "/projects/:projectId/changes/:changeId/staged-cuts/:index", "change.revise_cut"],

  ["POST", "/projects/:id/notes", "note.create"],
  ["PATCH", "/notes/:noteId", "note.update"],
  ["PATCH", "/projects/:projectId/notes/:noteId", "note.update"],
  ["POST", "/speech", "speech.dictate"],

  ["PATCH", "/settings", "settings.update"],
  ["POST", "/projects/:id/media-preferences", "settings.update"],
  ["POST", "/storage/cleanup", "storage.cleanup"],

  ["PUT", "/media/:mediaId/voice-roles", "media.voice_roles"],
  ["PUT", "/media/:mediaId/audio-track", "media.audio_track"],
  ["POST", "/projects/:id/media", "media.upload"],
  ["POST", "/projects/:id/media/import", "media.import"],
  ["POST", "/projects/:id/watched-folders", "media.watch_folder"],
  ["DELETE", "/projects/:id/watched-folders/:watchId", "media.stop_watching"],
  ["POST", "/projects/:id/luts", "media.lut_add"],
  ["PUT", "/projects/:id/media/:mediaId/relink", "media.relink"],
  ["DELETE", "/projects/:id/media/:mediaId", "media.remove"],
  ["DELETE", "/projects/:id/library-videos/:mediaId", "media.remove"],
  ["POST", "/media/:mediaId/transcribe", "media.transcribe"],

  ["POST", "/skills", "skill.create"],
  ["PUT", "/skills/:skillId", "skill.update"],
  ["PATCH", "/skills/:skillId", "skill.update"],
  ["POST", "/skills/:skillId/edit", "skill.edit"],
  ["DELETE", "/skills/:skillId", "skill.delete"],
  ["POST", "/skills/from-change", "skill.from_change"],
  ["POST", "/skills/:skillId/conflict", "skill.settle_conflict"],
  ["POST", "/projects/:id/tasks/:taskId/skill", "skill.from_task"],
  ["POST", "/projects/:id/tasks/:taskId/skill-edit", "skill.edit_from_task"],

  ["POST", "/tasks/:taskId/cancel", "task.cancel"],
  ["POST", "/tasks/:taskId/retry", "task.retry"],
  ["POST", "/tasks/:taskId/continue-when-ready", "task.continue_when_ready"],
  ["POST", "/tasks/:taskId/answer", "task.answer"],
  ["POST", "/tasks/:taskId/hold", "task.hold"],
  ["POST", "/tasks/:taskId/start-now", "task.start_now"],
  ["POST", "/tasks/:taskId/reword", "task.reword"],
  ["POST", "/projects/:id/tasks/:taskId/cancel", "task.cancel"],
  ["POST", "/projects/:id/tasks/:taskId/retry", "task.retry"],
  ["POST", "/projects/:id/tasks/:taskId/continue-when-ready", "task.continue_when_ready"],
  ["POST", "/projects/:id/tasks/:taskId/start-now", "task.start_now"],
  ["POST", "/projects/:id/tasks/:taskId/reword", "task.reword"],
  ["POST", "/projects/:id/attachments", "message.attach"],
  ["POST", "/projects/:id/stop-editing", "editing.stop"],
  ["POST", "/projects/:id/resume-editing", "editing.resume"],
  ["POST", "/projects/:id/kept-edits", "edit.keep_confident"],
  ["POST", "/projects/:id/kept-edits/undo", "edit.keep_confident_undo"],

  ["POST", "/projects/:id/learnings/:learningId/approve", "learning.approve"],
  ["PATCH", "/projects/:id/learnings/:learningId", "learning.revise"],
  ["POST", "/projects/:id/learnings/:learningId/decline", "learning.decline"],

  ["POST", "/kits/import", "kit.import"],
  ["POST", "/kits/history/:id/undo", "kit.import_undo"],
  ["POST", "/style-guides", "style_guide.create"],
  ["POST", "/style-guides/import-file", "style_guide.import_file"],
  ["PUT", "/style-guides/:styleGuideId", "style_guide.update"],
  ["POST", "/style-guides/:styleGuideId/edit", "style_guide.edit"],
  ["DELETE", "/style-guides/:styleGuideId", "style_guide.delete"],
  ["POST", "/style-guides/:styleGuideId/assets", "style_guide.asset_add"],
  ["DELETE", "/style-guides/:styleGuideId/assets/:assetId", "style_guide.asset_delete"],
  ["POST", "/style-guides/:styleGuideId/preview-backdrop", "style_guide.preview_backdrop_set"],
  ["DELETE", "/style-guides/:styleGuideId/preview-backdrop", "style_guide.preview_backdrop_clear"],

  ["POST", "/learn", "learn.create"],
  ["PUT", "/learn/:learnId", "learn.update"],
  ["DELETE", "/learn/:learnId", "learn.delete"],
  ["POST", "/learn/:learnId/videos", "learn.video_add"],
  ["POST", "/learn/:learnId/videos/url", "learn.video_url"],
  ["DELETE", "/learn/:learnId/videos/:videoId", "learn.video_delete"],
  ["POST", "/learn/:learnId/run", "learn.run"],
  ["POST", "/learn/:learnId/save", "learn.save"],

  ["POST", "/transitions/import", "transition.import"],
  ["DELETE", "/transitions/:packId", "transition.delete"],
  ["POST", "/luts/import", "lut.import"],
  ["DELETE", "/luts/:lutId", "lut.delete"],

  ["POST", "/narration/connect", "narration.connect"],
  ["POST", "/narration/preferences", "narration.configure"],
  ["POST", "/narration/disconnect", "narration.disconnect"],
  ["POST", "/projects/:id/narration/generate", "narration.generate"],

  ["PUT", "/settings/youtube/config", "youtube.configure"],
  ["POST", "/settings/youtube/connect", "youtube.connect"],
  ["POST", "/settings/youtube/disconnect", "youtube.disconnect"],
  ["POST", "/projects/:id/youtube/publish", "youtube.publish"],
  ["POST", "/youtube/uploads/:uploadId/cancel", "youtube.cancel_upload"],
] as const;

export type Feature = (typeof FEATURES)[number][2];

export const FEATURE_NAMES: readonly Feature[] = [...new Set(FEATURES.map(([, , feature]) => feature))];

const MATCHERS = FEATURES.map(([method, route, feature]) => ({
  method,
  feature,
  path: new RegExp(`^${route.replace(/[.]/g, "\\.").replace(/:[A-Za-z]+/g, "[^/]+")}$`),
}));

/** `path` is the request path below /api. */
export function featureForRequest(method: string, path: string): Feature | undefined {
  return MATCHERS.find(matcher => matcher.method === method && matcher.path.test(path))?.feature;
}
