import { Hono } from "hono";
import { selectedLocalModel, type ServerSettings, UsageCheckpoint } from "@scarlet/shared";
import { z } from "zod/v3";
import type { AppEnv } from "../auth.js";
import type { Ctx } from "../context.js";
import { badRequest, forbidden } from "../errors.js";
import { refuseHeadlessPath } from "../headless.js";
import { mediaPreferenceChoices } from "../services/mediaPreferences.js";
import { settingsLine } from "../services/machine.js";
import { sampleProjectThreadId } from "../services/sampleProject.js";
import { PROJECT_EDIT_KINDS } from "../services/tasks.js";
import { normalizeRemoteVideoFolders, videoFoldersInfo } from "../services/videoFolders.js";
import { connectElevenLabs, disconnectElevenLabs, elevenLabsSetup } from "../transcribe/elevenlabsSetup.js";
import { availableTranscriptionProvider, elevenLabsTranscriptionIssue } from "../transcribe/index.js";
import { localRuntimeIssue, localRuntimeStatus, resolveLocalRuntime } from "../transcribe/localRuntime.js";
import { jsonBody } from "./util.js";
import { canUseLibraryPaths } from "./libraryAccess.js";

/** Earlier settings identified a custom model by its paths alone. Keep the selection without exposing either path. */
function settingsWithoutPaths(settings: ServerSettings): ServerSettings {
  const { whisperCppPath, whisperModelPath, ...transcription } = settings.transcription;
  if (whisperCppPath || whisperModelPath) transcription.localModel = selectedLocalModel(settings.transcription);
  return { ...settings, transcription, remoteVideoFolders: [] };
}

/** Count real human editing requests across the library (capped at 3), ignoring the pre-seeded sample task. */
function editorRequestCount(ctx: Ctx, sampleThreadId?: string): number {
  const row = ctx.db.prepare(
    `SELECT count(*) AS n FROM (
       SELECT 1 FROM tasks
       WHERE kind IN ${PROJECT_EDIT_KINDS}
         AND json_extract(json, '$.createdBy.type') = 'human'
         AND json_extract(json, '$.context.sample') IS NOT 1
         AND (? IS NULL OR id != ?)
       LIMIT 3
     )`,
  ).get(sampleThreadId ?? null, sampleThreadId ?? null) as { n?: number } | undefined;
  return row?.n ?? 0;
}

/** Why nothing can transcribe, in the editor's words, so Media can say it and offer the fix. */
async function transcriptionIssue(ctx: Ctx): Promise<string> {
  const s = ctx.settings().transcription;
  if (s.provider === "openai") return ctx.env.openaiKey ? "OpenAI transcription is unavailable." : "OpenAI transcription needs an API key.";
  if (s.provider === "elevenlabs") return elevenLabsTranscriptionIssue(ctx) ?? "ElevenLabs transcription is unavailable.";
  // A library is left off only where no local runtime was found: each launch that finds one turns it on.
  return await localRuntimeIssue(resolveLocalRuntime(ctx, { ...s, provider: "whispercpp" })) ?? "Local transcription is unavailable.";
}

export function settingsRoutes(ctx: Ctx) {
  const r = new Hono<AppEnv>();

  // Only the local desktop can associate a problem report with the current usage session.
  r.get("/usage-report-id", c => {
    if (!c.var.editor) throw forbidden("Only the local editor can request the usage ID.");
    c.header("Cache-Control", "no-store");
    return c.json({ installId: ctx.telemetry.installId ?? null });
  });

  r.post("/usage-checkpoints", async c => {
    const { event, ...properties } = await jsonBody(c, UsageCheckpoint, 512);
    ctx.telemetry.record(event, properties);
    return c.body(null, 204);
  });

  r.get("/settings", async (c) => {
    const raw = ctx.settings();
    const settings = canUseLibraryPaths(c) ? raw : settingsWithoutPaths(raw);
    const transcriptionAvailable = !!await availableTranscriptionProvider(ctx);
    const sampleThreadId = sampleProjectThreadId(ctx);
    const editorRequests = editorRequestCount(ctx, sampleThreadId);
    return c.json({ settings, transcriptionAvailable, elevenLabsTranscription: elevenLabsSetup(ctx, !!c.var.editor), telemetryUnavailable: ctx.telemetry.unavailable,
      editorRequests, ...(sampleThreadId && { sampleThreadId }),
      ...!transcriptionAvailable && { transcriptionIssue: await transcriptionIssue(ctx) } });
  });

  r.get("/settings/media-choices", async c => c.json(await mediaPreferenceChoices(ctx)));

  r.post("/settings/elevenlabs/connect", async c => {
    if (!c.var.editor) throw forbidden("Connect ElevenLabs from the Scarlet window on this computer.");
    try {
      await connectElevenLabs(ctx);
    } catch (error) {
      throw badRequest("elevenlabs_connection_failed", error instanceof Error ? error.message : "Couldn’t connect ElevenLabs.");
    }
    return c.json(elevenLabsSetup(ctx, true));
  });

  r.post("/settings/elevenlabs/disconnect", async c => {
    if (!c.var.editor) throw forbidden("Disconnect ElevenLabs from the Scarlet window on this computer.");
    try {
      await disconnectElevenLabs(ctx);
    } catch {
      throw badRequest("elevenlabs_disconnect_failed", "Couldn’t disconnect ElevenLabs. Try again.");
    }
    return c.json(elevenLabsSetup(ctx, true));
  });

  r.get("/settings/local-model", async (c) => c.json(await localRuntimeStatus(ctx)));

  r.get("/settings/video-folders", async (c) => {
    if (!canUseLibraryPaths(c)) throw forbidden("Video folders are configured on that computer.");
    return c.json(await videoFoldersInfo(ctx));
  });

  r.patch("/settings", async (c) => {
    const patch = await jsonBody(c, z.record(z.unknown()));
    if (!canUseLibraryPaths(c) && Object.keys(patch).some(k => !["talkingToYou", "checkIn", "learningChecks"].includes(k))) {
      throw forbidden("Use settings_update to request media preferences with the editor’s approval.");
    }
    if ("dialogue" in patch) throw badRequest("dialogue_settings_moved", "Dialogue preferences are in your skills now: edit the one that guides the dialogue pass.");
    if ("remoteVideoFolders" in patch) {
      refuseHeadlessPath(ctx);
      if (patch.remoteVideoFolders === null) {
        patch.remoteVideoFolders = [];
      } else {
        const list = z.array(z.string().min(1).max(4096)).max(64).safeParse(patch.remoteVideoFolders);
        if (!list.success) throw badRequest("invalid_video_folder", "Choose valid folders on this computer.");
        patch.remoteVideoFolders = normalizeRemoteVideoFolders(ctx, list.data);
      }
    }
    const previous = ctx.settings().render;
    const before = settingsLine(ctx.settings());
    // A custom transcription adapter is a program the engine runs, and its model a file it opens: the operator's to set.
    // What would be saved is compared, not the patch, so no spelling of the patch gets past.
    const settings = ctx.repos.settings.update(patch, ctx.options.headless ? (next, previous) => {
      if (next.transcription.whisperCppPath !== previous.transcription.whisperCppPath ||
          next.transcription.whisperModelPath !== previous.transcription.whisperModelPath) refuseHeadlessPath(ctx);
    } : undefined);
    ctx.telemetry.refreshPreference();
    const after = settingsLine(settings);
    if (after !== before) ctx.log(`[lifecycle] settings_changed ${after}`);
    if (previous.hwaccel !== settings.render.hwaccel || previous.previewHeight !== settings.render.previewHeight) {
      ctx.bus.publish({ type: "render.settings.updated" });
    }
    return c.json({ settings: canUseLibraryPaths(c) ? settings : settingsWithoutPaths(settings) });
  });

  return r;
}
