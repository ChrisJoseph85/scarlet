import { randomUUID } from "node:crypto";
import { mkdir, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { Hono } from "hono";
import { audition, auditionEdit, auditionRange, soundPicture, contactSheet, edgeStrips, renderTimelineFrame, renderTimelineGray, fileInDirectoryAsync, hasLoudnessEffects, heardAudio, heardAudioKey, LOG_CONVERSION_REVISION, logConversionOf, mediaFilePath, pictureActivity, PREVIEW_COPY_ACTIVITY_THRESHOLD, resolveLoudness, resolveMediaFileAsync, reviewWindow, snapRange, watchClip, WatchClipTooLargeError, type WatchClipOptions, type HeardAudio, type PictureActivity } from "@scarlet/render";
import { AcousticWordsRequest, EditAudioRequest, InspectionReviewRequest, PictureActivityRequest, SheetRequest, TimelinePicturesRequest, TimelineEdgesRequest, SourceAudioRequest, WatchClipRequest, SoundPictureRequest, DialogueRangeRequest, DialogueScanRequest, DialogueWindowRequest, SCENE_SHEET_SECONDS, type CutEvent, type EditAudioResult, type WatchClipResult, type InspectionResult, type InspectionWindow, type PictureActivityWindow, type TimelineEdgesResult } from "@scarlet/shared";
import { applyOps, clipEnd, diffTimelines, timelineDuration, TimelineOp, type MediaAsset, type Project, type Timeline, type TimeRange } from "@scarlet/timeline";
import type { AppEnv } from "../auth.js";
import { ffmpeg } from "../render/ffmpeg.js";
import type { Ctx } from "../context.js";
import { badRequest, conflict, HttpError, notFound } from "../errors.js";
import { clip, logId, throttledLog } from "../logText.js";
import { prepareCutReview } from "../services/changes.js";
import { sharedDialogueDetector } from "../services/dialogueDetections.js";
import { transcribeForDialogue } from "../services/transcription.js";
import { inspectionPictures } from "../services/inspectionPictures.js";
import { pictureDecoder, pictureLane, WATCH_LOW_MEMORY } from "../services/pictureWork.js";
import { previewCopyByTime, previewPictures } from "../services/previewPictures.js";
import { AnalysisCache } from "../services/analysisCache.js";
import { resolveTimeline } from "../services/timeline.js";
import { DrawnPieces } from "../services/drawnPieces.js";
import { effectiveRenderLimits } from "../services/machine.js";
import { editorFirst } from "../services/editorFirst.js";
import { RecentWork } from "../services/recentWork.js";
import { emissionStorePaths } from "../services/recordingAudio.js";
import { transcriptLanguage } from "../services/transcriptReader.js";
import { readCachedAcousticWords } from "../transcribe/acousticWords.js";
import { readsEnglishSpeech } from "../transcribe/wordAlign.js";
import { prepareSourceProxies, wantSourceProxy } from "../services/sourcePreviews.js";
import { branchForAttempt, resolveBranchHeader, resolveBranchProject } from "../services/branches.js";
import { requestAttempt } from "../services/taskAttempt.js";
import { jsonBody, optionalNumberParam, requireMedia, requireProjectHeader } from "./util.js";

type WindowPlan = {
  label: string;
  id: string;
  range: TimeRange;
  focus?: number;
} & ({ clock: "source"; media: MediaAsset } | { clock: "timeline"; media?: never });
interface WindowOptions { count: number; mode: "uniform" | "scene" | "activity"; review?: boolean; includeAudio?: boolean }

// Align each baseline with the proposed join. For a removal, only the retained
// side of each original boundary explains events seen on the corresponding side.
export function newCutEvents(before: InspectionWindow[], after: InspectionWindow, fps: number) {
  const events: CutEvent[] = [];
  for (const event of after.events ?? []) {
    const audio = event.kind.startsWith("level-");
    const tolerance = audio ? 0.12 : 1 / fps;
    let pieces: TimeRange[] = [{ start: event.start, end: event.end }];
    for (const window of before) {
      const shift = after.focus! - window.focus!;
      for (const original of window.events ?? []) {
        if (original.kind !== event.kind) continue;
        if (audio && Math.abs(event.deltaDb!) > Math.abs(original.deltaDb!) + 6) continue;
        const a = Math.max(original.start, window.label === "Before incoming" ? window.focus! : -Infinity);
        const b = Math.min(original.end, window.label === "Before outgoing" ? window.focus! : Infinity);
        if (a > b) continue;
        const lo = a + shift - tolerance, hi = b + shift + tolerance;
        pieces = pieces.flatMap(p => {
          if (p.end < lo || p.start > hi) return [p];
          const rest: TimeRange[] = [];
          if (p.start < lo) rest.push({ start: p.start, end: lo });
          if (p.end > hi) rest.push({ start: hi, end: p.end });
          return rest;
        });
      }
    }
    events.push(...pieces.filter(p => audio || p.end - p.start >= tolerance - 0.000001).map(p => ({ ...event, ...p })));
  }
  return events;
}

/** The largest clip handed to a model to watch: agy's file viewer refuses a file past 100 MB. */
const WATCH_CLIP_MOST_BYTES = 95 * 1024 * 1024;

export function inspectionRoutes(ctx: Ctx) {
  /** Clips being made for a model to watch, and the ones just made, for the call that comes back for a long one. */
  // Keep a small negative result for an oversized clip too, so a late poll never encodes it again.
  type WatchedClip = Awaited<ReturnType<typeof watchClip>> | null;
  const watchClips = new RecentWork<WatchedClip>();
  const watchDeferred = new Error("Waiting for room to prepare the clip.");
  /** How high the edit is drawn for a model to watch: the clip it is made into is no higher. */
  const WATCH_EDIT_HEIGHT = 360;
  /**
   * The edit's watch copy is drawn a minute of its timeline at a time, on a fixed grid, so a pass's graph holds only the
   * clips round it, three are drawn at once, and the next stretch a model watches reuses the pieces it shares with the
   * last. The pieces after a stretch are drawn ahead, up to as long again (at most four), for the stretch that follows.
   */
  const WATCH_EDIT_PIECE = 60;
  const WATCH_EDIT_AHEAD = 4;
  const editPieces = new DrawnPieces(join(ctx.paths.tmp, "watch-edit"), 3);
  // Pieces a previous run left behind belong to no one now.
  void rm(join(ctx.paths.tmp, "watch-edit"), { recursive: true, force: true }).catch(() => {});
  const r = new Hono<AppEnv>();
  const dialogue = sharedDialogueDetector(ctx);
  // One transcript attempt per source per pass, so a failing provider is not retried on every page.
  const transcribing = new Set<string>();
  const pictures = inspectionPictures(ctx);
  type Analysis = Pick<InspectionWindow, "jpeg" | "columns" | "timestamps" | "events" | "wav" | "note">;
  const cache = new AnalysisCache<Analysis>(a =>
    a.jpeg.length + (a.wav?.length ?? 0) + (a.events?.length ?? 0) * 64 + a.timestamps.length * 8, 24 * 1024 * 1024);
  // A source without a usable preview copy misses it on every sheet of a pass, so once a minute per source.
  const noCopy = throttledLog(ctx.log);

  // Sheet tiles are at most 320x180 and activity compares 192x108 frames, so a source's verified
  // preview copy shows what its original would, decoding about six times faster than 4K.
  async function sourcePicture(project: Pick<Project, "id">, media: MediaAsset, range: TimeRange, mode: WindowOptions["mode"], signal: AbortSignal) {
    const height = Math.min(Math.max(mode === "activity" ? 540 : 180, ctx.settings().render.previewHeight), media.height ?? 0);
    if (!height) return;
    const root = ctx.paths.media(project.id);
    // A sheet's tiles and a window's activity are pictures at their times, so a recording without a steady frame rate
    // is read from its whole copy too.
    const picture = await previewPictures(root, { signal })(media, range.start, range.end, height).catch(error => {
      signal.throwIfAborted();
      noCopy(`pictures/${media.id}`, `[inspection] Preview pictures of ${logId(media.id)} unavailable, trying its whole copy: ${clip((error as Error)?.message ?? String(error))}`);
      return undefined;
    }) ?? await previewCopyByTime(root, media, height, signal).catch(error => {
      signal.throwIfAborted();
      noCopy(`copy/${media.id}`, `[inspection] Preview copy of ${logId(media.id)} unavailable, reading its original: ${clip((error as Error)?.message ?? String(error))}`);
      return undefined;
    });
    // Its original is read this time: its copy is made next, so the next look reads that.
    signal.throwIfAborted();
    if (!picture) wantSourceProxy(ctx, media.id, mode === "activity" ? "activity" : "contact-sheet");
    return picture;
  }

  /** The file to listen to, and what to hear from it: a confirmed voice's input, or the track the editor chose. */
  async function audioSource(projectId: string, { mediaId, to, voice }: { mediaId: string; to: number; voice?: string }) {
    const media = requireMedia(ctx, mediaId, projectId);
    if (media.kind !== "audio" && !media.hasAudio) throw badRequest("no_audio", "Choose a source with audio.");
    if (!media.duration || to > media.duration + 0.000001) throw badRequest("outside_media", "Window exceeds source duration.");
    const file = await resolveMediaFileAsync(ctx.paths.media(projectId), media);
    if (!file) throw notFound("source file");
    if (voice && !media.voiceRoles) throw badRequest("voice_roles_missing", "This recording has no confirmed voice inputs.");
    const audio: HeardAudio = voice ? { audioTrack: media.voiceRoles![voice === "me" ? "me" : "other"] - 1 } : heardAudio(media);
    return { file, audio };
  }

  async function collect(project: Pick<Project, "id" | "settings">, plans: WindowPlan[], options: WindowOptions, request: AbortSignal): Promise<InspectionResult> {
    const projectSignal = ctx.projectSignal(project.id);
    const signal = AbortSignal.any([projectSignal, request]);
    const lane = pictureLane(ctx);
    const renderIds: string[] = [];
    const inputs = await Promise.all(plans.map(async ({ media, ...plan }) => {
      if (media) {
        const file = await resolveMediaFileAsync(ctx.paths.media(project.id), media, signal, { retryMissing: true });
        if (!file) throw notFound("source file");
        return { plan, file, origin: 0, local: plan.range, sourceWidth: media.width, fps: media.fps || project.settings.fps, media };
      }
      const range = snapRange(plan.range, project.settings.fps);
      const render = await ctx.renders.withSources(project.id, plan.id, () =>
        ctx.renders.request({ projectId: project.id, version: plan.id, range, kind: "segment", quality: "preview", projectSettings: project.settings }));
      if (render.state !== "done" || !render.path) {
        renderIds.push(render.id);
        return;
      }
      const file = await fileInDirectoryAsync(ctx.paths.renders(project.id), render.path);
      if (!file) throw notFound("preview file");
      return { plan, file, origin: range.start, local: { start: 0, end: range.end - range.start }, fps: project.settings.fps, media: undefined };
    }));
    if (renderIds.length) return { state: "preparing", renderIds };
    const windows = await Promise.all(inputs.map(async input => {
      if (!input) throw new Error("Missing inspection input");
      const { plan, file, origin, local, fps } = input;
      const info = await stat(file);
      const media = input.media;
      // Even finding a usable copy can start two probes. Give them a turn before asking for a decode.
      const picture = media && !options.review ? await lane.run(active => sourcePicture(project, media, local, options.mode, active), { signal }) : undefined;
      const copy = picture && await stat(picture.file).catch(() => undefined);
      // A camera Log file's pictures are converted to ordinary colour, from its original or its preview copy alike.
      const log = logConversionOf(input.media?.color);
      const key = JSON.stringify([project.id, plan.id, file, info.size, info.ctimeMs, info.mtimeMs, picture?.file, picture?.start, copy?.mtimeMs,
        origin, local, plan.focus, fps, options, input.media?.color?.hdr, ...input.media?.color?.sdrLook ? [input.media.color.sdrLook] : [], input.media && heardAudioKey(heardAudio(input.media)),
        ...log ? [log, LOG_CONVERSION_REVISION] : []]);
      const analysis = await cache.get(key, demand => ctx.track((async () => {
        const shared = AbortSignal.any([projectSignal, demand]);
        const sheetOptions = { ...options, focus: plan.focus, fps, sourceWidth: input.sourceWidth };
        if (options.review) return lane.run(signal => reviewWindow(file, local, { ...sheetOptions, origin, tempDir: ctx.paths.tmp, audio: media && heardAudio(media), signal }), { signal: shared });
        // The copy's clock runs `start` seconds behind the source. Timestamps stay in source seconds.
        const fromCopy = picture && copy && await lane.run(signal => contactSheet(picture.file, { start: local.start - picture.start, end: local.end - picture.start },
          { ...sheetOptions, origin: origin + picture.start, activityThreshold: PREVIEW_COPY_ACTIVITY_THRESHOLD, log, signal }), { signal: shared }).catch((err: Error) => {
            shared.throwIfAborted();
            ctx.log(`[inspection] Reading ${plan.id} from its original: ${err.message}`);
            return undefined;
          });
        // An original recording is full size, so it decodes on the GPU when there is one. Preview copies and rendered
        // segments are small enough for the CPU.
        const decoder = fromCopy || !media ? undefined : await pictureDecoder(ctx.settings().render.hwaccel);
        // An HDR original's pictures are tone-mapped to SDR, as its preview copy's already are.
        return fromCopy || lane.run(signal => contactSheet(file, local, { ...sheetOptions, origin, decoder, hdr: media?.color?.hdr, sdrLook: media?.color?.sdrLook, log, signal }), { signal: shared });
      })(), project.id), { signal });
      return { ...plan, range: { start: origin + local.start, end: origin + local.end }, ...analysis };
    }));
    return { state: "ready", windows };
  }

  r.post("/projects/:id/contact-sheet", async c => {
    const body = await jsonBody(c, SheetRequest);
    const id = c.req.param("id");
    const project = resolveBranchHeader(ctx, id, branchForAttempt(ctx, id, requestAttempt(c.req.raw)));
    const range = { start: body.from, end: body.to };
    let plan: WindowPlan;
    if (body.mediaId) {
      const media = requireMedia(ctx, body.mediaId, project.id);
      if (media.kind === "audio" || !media.duration) throw badRequest("no_video", "Choose a moving video source.");
      if (body.to > media.duration + 0.000001) throw badRequest("outside_media", "Window exceeds source duration.");
      plan = { label: "Source", clock: "source", media, id: media.id, range, focus: body.focus };
    } else {
      const timeline = resolveTimeline(ctx, project, body.version);
      if (body.to > timelineDuration(timeline) + 0.000001) throw badRequest("outside_timeline", "Window exceeds timeline duration.");
      const projectSignal = ctx.projectSignal(project.id);
      try {
        const window = await pictures(ctx.repos.projects.withMedia(project), timeline, range, body.mode, body.count, body.focus, c.req.raw.signal);
        return c.json({ state: "ready", windows: [window] } satisfies InspectionResult);
      } catch (err) {
        projectSignal.throwIfAborted();
        c.req.raw.signal.throwIfAborted();
        // The rendered preview is a render of the whole window. Windows were two minutes at most before evenly spaced
        // frames could span any length, and drawing a few frames of a whole edit mustn't queue a render of all of it.
        if (body.to - body.from > SCENE_SHEET_SECONDS + 1e-6) {
          throw badRequest("sheet_window_unrendered", `Couldn't draw frames across these ${Math.round(body.to - body.from)} s of the edit `
            + `(${(err as Error).message}), and a window this long isn't rendered to read it: ask for windows of up to ${SCENE_SHEET_SECONDS} s.`);
        }
        ctx.log(`[inspection] Using the rendered preview: ${(err as Error).message}`);
      }
      plan = { label: "Composite", clock: "timeline", id: timeline.version, range, focus: body.focus };
    }
    return c.json(await collect(project, [plan], { count: body.count, mode: body.mode }, c.req.raw.signal));
  });

  // A dialogue scan asks about every silence on a page, so the answers are numbers and stay small.
  const activity = new AnalysisCache<PictureActivity>(() => 96, 1024 * 1024);
  // Moments of an edit as the viewer would see them. With `ops`, the edit is laid on the version and drawn without
  // being saved, so an agent can look at a framing before it is in the video.
  r.post("/projects/:id/timeline-pictures", async c => {
    const body = await jsonBody(c, TimelinePicturesRequest);
    const id = c.req.param("id");
    const project = resolveBranchProject(ctx, id, branchForAttempt(ctx, id, requestAttempt(c.req.raw)));
    let timeline = resolveTimeline(ctx, project, body.version);
    if (body.ops?.length) {
      const checked = TimelineOp.array().safeParse(body.ops);
      if (!checked.success) throw badRequest("bad_ops", checked.error.issues.slice(0, 5).map(i => `ops[${i.path.join(".")}]: ${i.message}`).join("; "));
      try { timeline = applyOps(timeline, checked.data); }
      catch (error) { throw badRequest("bad_ops", (error as Error).message); }
    }
    const { fps } = project.settings, duration = timelineDuration(timeline);
    const root = ctx.paths.media(project.id);
    const fontDirs = [ctx.paths.styleGuidesLibrary, ctx.paths.attachments(project.id)];
    const chromePath = ctx.options.env?.SCARLET_CHROME || undefined;
    const signal = AbortSignal.any([c.req.raw.signal, ctx.projectSignal(project.id)]);
    const lane = pictureLane(ctx);
    const pictures = await Promise.all(body.times.map(async asked => {
      const frame = Math.min(Math.max(0, Math.ceil(duration * fps - 1e-6) - 1), Math.floor(asked * fps + 1e-6));
      const range = { start: frame / fps, end: (frame + 1) / fps };
      const lutRoots = ctx.paths.lutRoots;
      const jpeg = await ctx.track(lane.run(signal =>
        renderTimelineFrame(project, timeline, range, root, signal, body.width, { pictureSource: previewPictures(root, { signal }), lutRoots, fontDirs, chromePath })
          .catch(error => { signal.throwIfAborted(); ctx.log(`[inspection] drawing ${range.start.toFixed(2)} s from the originals: ${(error as Error).message}`);
            return renderTimelineFrame(project, timeline, range, root, signal, body.width, { lutRoots, fontDirs, chromePath }); }), { signal }), project.id);
      return { time: asked, jpeg: jpeg.toString("base64") };
    }));
    return c.json({ pictures });
  });

  // Moments of a saved version drawn at the video's own size, read for flat strips along their edges: a line a pixel
  // or two thin that a picture leaves, which a smaller picture would blur away.
  r.post("/projects/:id/timeline-edges", async c => {
    const body = await jsonBody(c, TimelineEdgesRequest);
    const id = c.req.param("id");
    const project = resolveBranchProject(ctx, id, branchForAttempt(ctx, id, requestAttempt(c.req.raw)));
    const timeline = resolveTimeline(ctx, project, body.version);
    const { fps } = project.settings, duration = timelineDuration(timeline);
    const root = ctx.paths.media(project.id);
    const fontDirs = [ctx.paths.styleGuidesLibrary, ctx.paths.attachments(project.id)];
    const chromePath = ctx.options.env?.SCARLET_CHROME || undefined;
    const signal = AbortSignal.any([c.req.raw.signal, ctx.projectSignal(project.id)]);
    const lane = pictureLane(ctx);
    const frames = await Promise.all(body.times.map(async asked => {
      const frame = Math.min(Math.max(0, Math.ceil(duration * fps - 1e-6) - 1), Math.floor(asked * fps + 1e-6));
      const range = { start: frame / fps, end: (frame + 1) / fps };
      const lutRoots = ctx.paths.lutRoots;
      const drawn = await ctx.track(lane.run(signal =>
        renderTimelineGray(project, timeline, range, root, signal, { pictureSource: previewPictures(root, { signal }), lutRoots, fontDirs, chromePath })
          .catch(error => { signal.throwIfAborted(); ctx.log(`[inspection] reading the edges at ${range.start.toFixed(2)} s from the originals: ${(error as Error).message}`);
            return renderTimelineGray(project, timeline, range, root, signal, { lutRoots, fontDirs, chromePath }); }), { signal }), project.id);
      return { time: asked, sides: edgeStrips(drawn.gray, drawn.width, drawn.height) };
    }));
    return c.json({ frames } satisfies TimelineEdgesResult);
  });

  r.post("/projects/:id/picture-activity", async c => {
    const { windows } = await jsonBody(c, PictureActivityRequest);
    const project = requireProjectHeader(ctx, c.req.param("id"));
    const projectSignal = ctx.projectSignal(project.id);
    const signal = AbortSignal.any([projectSignal, c.req.raw.signal]);
    const lane = pictureLane(ctx);
    const assets = ctx.repos.projects.assets(project.id, new Set(windows.map(w => w.mediaId)));
    const byId = new Map(assets.map(asset => [asset.id, asset]));
    const measured = await Promise.all(windows.map(async ({ mediaId, from, to }): Promise<PictureActivityWindow> => {
      const media = byId.get(mediaId);
      if (!media) throw notFound("media in this project");
      if (media.kind === "audio" || !media.duration) throw badRequest("no_video", "Choose a moving video source.");
      if (to > media.duration + 0.000001) throw badRequest("outside_media", "Window exceeds source duration.");
      const file = await resolveMediaFileAsync(ctx.paths.media(project.id), media, signal, { retryMissing: true });
      if (!file) throw notFound("source file");
      const range = { start: from, end: to }, fps = media.fps || project.settings.fps;
      const [info, picture] = await Promise.all([stat(file), lane.run(active => sourcePicture(project, media, range, "activity", active), { signal })]);
      const copy = picture && await stat(picture.file).catch(() => undefined);
      const key = JSON.stringify([project.id, mediaId, file, info.size, info.mtimeMs, picture?.file, picture?.start, copy?.mtimeMs, range, fps]);
      const result = await activity.get(key, demand => ctx.track((async () => {
        const shared = AbortSignal.any([projectSignal, demand]);
        // The copy's clock runs `start` seconds behind the source. Times stay in source seconds.
        const fromCopy = picture && copy && await lane.run(signal => pictureActivity(picture.file, { start: from - picture.start, end: to - picture.start },
          { origin: picture.start, fps, threshold: PREVIEW_COPY_ACTIVITY_THRESHOLD, signal }), { signal: shared }).catch((err: Error) => {
            shared.throwIfAborted();
            ctx.log(`[inspection] Measuring ${mediaId} from its original: ${err.message}`);
            return undefined;
          });
        if (fromCopy) return fromCopy;
        const decoder = await pictureDecoder(ctx.settings().render.hwaccel);
        return lane.run(signal => pictureActivity(file, range, { origin: 0, fps, decoder, signal }), { signal: shared });
      })(), project.id), { signal });
      return { mediaId, from, to, ...result };
    }));
    return c.json({ windows: measured });
  });

  r.post("/projects/:id/dialogue-detections", async c => {
    const { mediaId, from, to, taskId, startedAt, keptSide } = await jsonBody(c, DialogueWindowRequest);
    const projectId = c.req.param("id");
    const media = requireMedia(ctx, mediaId, projectId);
    return c.json(await dialogue.detect(projectId, media, from, to, taskId, startedAt, keptSide));
  });

  r.post("/projects/:id/dialogue-acoustic-words", async c => {
    const { mediaId, from, to, audioStream } = await jsonBody(c, AcousticWordsRequest);
    const media = requireMedia(ctx, mediaId, c.req.param("id"));
    if (media.kind !== "audio" && !media.hasAudio) throw badRequest("no_audio", "Choose a source with dialogue.");
    if (!media.duration || to > media.duration + 0.000001) throw badRequest("outside_media", "Window exceeds source duration.");
    const language = transcriptLanguage(ctx, media.projectId, media) || ctx.settings().transcription.language;
    if (language !== "auto" && !readsEnglishSpeech(language)) return c.json([]);
    const file = await resolveMediaFileAsync(ctx.paths.media(media.projectId), media);
    if (!file) throw notFound("source file");
    const imported = mediaFilePath(ctx.paths.media(media.projectId), media);
    // A pass names a stream other than the first only for a voice's own input. Otherwise it hears the chosen track.
    for (const path of await emissionStorePaths(ctx, media.projectId, file, imported, audioStream ? { audioTrack: audioStream } : heardAudio(media))) {
      const runs = await readCachedAcousticWords(path, from, to);
      if (runs.length) return c.json(runs);
    }
    return c.json([]);
  });

  r.post("/projects/:id/dialogue-scan", async c => {
    const { mediaId, from, to, taskId, startedAt } = await jsonBody(c, DialogueScanRequest);
    const projectId = c.req.param("id");
    const media = requireMedia(ctx, mediaId, projectId);
    const scan = await dialogue.start(projectId, media, from, to, taskId, startedAt);
    const key = `${taskId}/${media.id}`;
    if (!transcribing.has(key)) {
      transcribing.add(key);
      transcribeForDialogue(ctx, projectId, media);
    }
    return c.json(scan);
  });

  r.post("/projects/:id/dialogue-checkpoints", async c => {
    const { mediaId, from, to } = await jsonBody(c, DialogueRangeRequest);
    const projectId = c.req.param("id");
    const media = requireMedia(ctx, mediaId, projectId);
    return c.json(await dialogue.checkpoints(projectId, media, from, to));
  });

  // The verbatim words a pass's scan pages saved, without reading any more: the transcript tidies a restart away.
  r.post("/projects/:id/dialogue-verbatim", async c => {
    const { mediaId, from, to } = await jsonBody(c, DialogueRangeRequest);
    const projectId = c.req.param("id");
    return c.json(await dialogue.savedWords(projectId, requireMedia(ctx, mediaId, projectId), from, to));
  });

  r.post("/projects/:id/source-audio", async c => {
    const { mediaId, from, to, voice } = await jsonBody(c, SourceAudioRequest);
    const projectId = c.req.param("id");
    const { file, audio } = await audioSource(projectId, { mediaId, to, voice });
    return c.json({ wav: await ctx.track(audition(file, { start: from, end: to }, ctx.projectSignal(projectId), audio), projectId) });
  });

  // The edit's own sound over a stretch of the timeline, as the viewer will hear it: every cut, crossfade, level, effect
  // and music bed mixed, with the same timing and encoding as its preview. A recording's own sound is `source-audio`; what a
  // model checks a join or an audio effect by is this.
  r.post("/projects/:id/edit-audio", async c => {
    const body = await jsonBody(c, EditAudioRequest);
    const project = requireProjectHeader(ctx, c.req.param("id"));
    const timeline = resolveTimeline(ctx, project, body.version === "head" ? undefined : body.version);
    const duration = timelineDuration(timeline);
    if (body.from >= duration - 0.01) throw badRequest("outside_timeline", `The edit is ${+duration.toFixed(2)} s long: choose a stretch that starts before it ends.`);
    const asked = { start: body.from, end: Math.min(body.to, duration) };
    const range = auditionRange(asked, project.settings.fps);
    const render = await ctx.renders.withSources(project.id, timeline.version, () =>
      ctx.renders.request({ projectId: project.id, version: timeline.version, range, kind: "segment", quality: "preview", audioOnly: true }));
    if (render.state !== "done" || !render.path) return c.json({ state: "preparing", renderIds: [render.id], version: timeline.version } satisfies EditAudioResult);
    const file = await fileInDirectoryAsync(ctx.paths.renders(project.id), render.path);
    if (!file) throw notFound("preview file");
    const origin = render.range?.start ?? range.start;
    const wav = await ctx.track(auditionEdit(file, { start: asked.start - origin, end: asked.end - origin }, ctx.projectSignal(project.id)), project.id);
    return c.json({ state: "ready", wav, version: timeline.version, from: asked.start, to: asked.end } satisfies EditAudioResult);
  });

  // A small MP4 of a stretch of a recording, or of the edit as the viewer will see and hear it, for a model that
  // watches video. Half an hour of footage takes minutes to make, and the edit's stretch is drawn from its preview: the
  // call waits up to `wait` seconds (default 20), then says the clip is being prepared, and asked again finds it.
  r.post("/projects/:id/watch-clip", async c => {
    const body = await jsonBody(c, WatchClipRequest);
    const id = c.req.param("id");
    const project = resolveBranchHeader(ctx, id, branchForAttempt(ctx, id, requestAttempt(c.req.raw)));
    const projectSignal = ctx.projectSignal(project.id);
    const pressure = ctx.renders.pressureSignal;
    const signal = AbortSignal.any([projectSignal, pressure]);
    const slow = body.slow ?? 1;
    // A stretch that runs past the end is watched to the end: a length read off a rounded figure overshoots by a hair.
    const upTo = (length: number, what: string) => {
      if (body.from >= length - 0.05) throw badRequest("outside", `${what} is ${+length.toFixed(2)} s long: choose a stretch that starts before it ends.`);
      return { start: body.from, end: Math.min(body.to, length) };
    };
    const waitMs = Math.max(0, Math.min(120, optionalNumberParam(c.req.query("wait"), "wait") ?? 20)) * 1000;
    const tempDir = ctx.paths.tmp;
    // The caller immediately polls again when no render IDs are pending. Honor wait=0, but avoid
    // a tight retry loop while the drive or memory is full. Never hold a decoder while waiting.
    const retryAt = performance.now() + Math.min(1_000, waitMs);
    const lowAtStart = waitMs > 0 && effectiveRenderLimits(ctx.settings()).lowMemory;
    const preparing = async () => {
      const remaining = retryAt - performance.now();
      if (remaining > 0) await delay(remaining, undefined, { signal: AbortSignal.any([projectSignal, c.req.raw.signal]) }).catch(() => {});
      // A first interruption gets a normal retry. If memory is still low for the
      // next poll, nothing is being prepared and polling cannot make progress.
      if (lowAtStart && effectiveRenderLimits(ctx.settings()).lowMemory) throw new HttpError(503, "low_memory", WATCH_LOW_MEMORY);
      return c.json({ state: "preparing", renderIds: [] } satisfies WatchClipResult);
    };
    // A later poll can join this run after the queue has already renewed its signal.
    const interrupted = (error: unknown): never => { throw pressure.aborted ? watchDeferred : error; };
    const hasRoom = () => !pressure.aborted && !effectiveRenderLimits(ctx.settings()).lowMemory && ctx.renders.canStartCache(project.id);
    const checkRoom = () => {
      projectSignal.throwIfAborted();
      if (!hasRoom()) throw watchDeferred;
    };
    const encode = async (file: string, range: TimeRange, options: WatchClipOptions): Promise<WatchedClip> => {
      checkRoom();
      await mkdir(tempDir, { recursive: true });
      try { return await watchClip(file, range, { ...options, maxBytes: WATCH_CLIP_MOST_BYTES }); }
      catch (error) { if (error instanceof WatchClipTooLargeError) return null; throw error; }
    };
    // `inLane`: a clip read from one recording takes its turn with the engine's other picture reads. The edit's is drawn
    // by the renderer, which keeps its own pace, so it doesn't hold them up for minutes.
    const answer = async (key: string, range: TimeRange, shown: Pick<Extract<WatchClipResult, { state: "ready" }>, "clock" | "id" | "sound">, make: (signal: AbortSignal) => Promise<WatchedClip>, inLane = true) => {
      const made = await watchClips.get(`${project.id}:${key}:${range.start}:${range.end}:${slow}`, () =>
        ctx.track(inLane ? pictureLane(ctx).run(make, { signal, defer: watchDeferred }) : make(signal), project.id).catch(interrupted), waitMs)
        .catch(error => { if (error !== watchDeferred) throw error; });
      if (made === null) throw badRequest("clip_too_large", "This stretch makes a clip too large to open. Choose a shorter one.");
      if (!made || pressure.aborted || effectiveRenderLimits(ctx.settings()).lowMemory) return preparing();
      return c.json({ state: "ready", mp4: made.mp4.toString("base64"), ...shown, from: range.start, to: range.end, labelled: made.labelled, slow } satisfies WatchClipResult);
    };
    if (body.mediaId) {
      const media = requireMedia(ctx, body.mediaId, project.id);
      if (media.kind !== "video" || !media.duration) throw badRequest("no_video", "Choose a video to watch.");
      const range = upTo(media.duration, "This recording");
      if (!hasRoom()) return preparing();
      const file = await resolveMediaFileAsync(ctx.paths.media(project.id), media);
      if (!file) throw notFound("source file");
      const sound = media.hasAudio !== false && slow === 1;
      // A relink and an audio selection both preserve the media ID. Include the file actually
      // opened and the selected streams, even while a previous request is still encoding.
      const info = await stat(file);
      const source = JSON.stringify([media.id, file, info.size, info.mtimeMs, info.ctimeMs,
        heardAudioKey(heardAudio(media)), media.audioStreams?.length, media.color, sound]);
      return answer(`source:${source}`, range, { clock: "source", id: media.id, sound }, async signal => {
        const clipOf = (picture?: { file: string; start: number }) => encode(file, range,
          { origin: body.from, clock: "source", audio: media.hasAudio !== false ? heardAudio(media) : false, slow, hdr: media.color?.hdr, sdrLook: media.color?.sdrLook, log: logConversionOf(media.color), picture, tempDir, signal });
        checkRoom();
        // A short watch can fit inside one published checkpoint while the whole copy is still being made.
        // Only the picture comes from the copy. HDR needs the original picture for tone mapping.
        const copy = media.color?.hdr ? undefined : await previewCopyByTime(ctx.paths.media(project.id), media,
          Math.min(360, media.height ?? 0), signal, range).catch(() => undefined);
        if (!copy) return clipOf();
        return clipOf(copy).catch((err: Error) => {
          signal.throwIfAborted();
          if (err === watchDeferred) throw err;
          ctx.log(`[watch] Making the clip of ${logId(media.id)} from its original: ${clip(err.message)}`);
          return clipOf();
        });
      });
    }
    const timeline = resolveTimeline(ctx, project, body.version);
    const range = upTo(timelineDuration(timeline), "The edit");
    if (!hasRoom()) return preparing();
    // The edit's whole preview when it has one. Otherwise, once every recording the stretch plays has its preview copy,
    // a watch copy of just this stretch, drawn 360 high from those copies a minute of the edit at a time: the playback
    // sections at the preview's size took up to 25 minutes for a 14-minute edit of two 4K recordings, reading the
    // originals, and one graph of a whole window's clips read from them ran the Mac out of memory (2026-11-29). Until the
    // copies are made, the playback sections round the stretch, as before.
    const snapped = snapRange(range, project.settings.fps);
    const full = await ctx.renders.withSources(project.id, timeline.version, () => ctx.renders.fullPreview(project, timeline.version),
      { ranges: [], settings: project.settings, checkFullPreview: true });
    const fullFile = full?.state === "done" && full.path ? await fileInDirectoryAsync(ctx.paths.renders(project.id), full.path) : undefined;
    const shown = { clock: "edit" as const, id: timeline.version, sound: slow === 1 };
    // A timeline version survives source changes. Its watch clip and the minute-long pieces
    // that feed it must follow the same source fingerprint as ordinary playback.
    const editCacheKey = (key: string) => `edit:${timeline.version}:${key}`;
    const fromFile = (file: string, starts: number) => (signal: AbortSignal) =>
      encode(file, { start: range.start - starts, end: range.end - starts }, { origin: body.from, clock: "edit", slow, tempDir, signal });
    if (fullFile && full) return answer(editCacheKey(full.previewContentKey ?? full.id), range, shown, fromFile(fullFile, full.range?.start ?? 0));
    const inputs = ctx.repos.projects.withMedia(project);
    // Only the clips round a piece, and a second either side for a transition's other clip.
    const windowOf = (piece: TimeRange): Timeline => ({ ...timeline, tracks: timeline.tracks.map(track =>
      ({ ...track, clips: track.clips.filter(c => c.timelineIn < piece.end + 1 && clipEnd(c) > piece.start - 1) })) });
    const plays = new Set(windowOf(snapped).tracks.flatMap(track => track.clips.flatMap(c => c.kind === "media" ? [c.mediaId] : [])));
    const videos = inputs.media.filter(m => m.kind === "video" && plays.has(m.id));
    // A recording's preview copy found by its times, as a source clip's is: a recording whose frame rate wanders, as a
    // phone's or a screen recorder's does, has a copy the playback render won't read frame for frame, and a model watching
    // a picture a second loses nothing by it. Looked up once a recording for each stretch.
    const mediaRoot = ctx.paths.media(project.id);
    const found = new Map<string, Promise<{ file: string; start: number } | undefined>>();
    const copyOf = (asset: MediaAsset) => {
      let copy = found.get(asset.id);
      // A copy check can launch two probes. Edited watches enter this lane only for those probes.
      if (!copy) {
        copy = asset.color?.hdr ? Promise.resolve(undefined) : pictureLane(ctx).run(async signal => {
          if (effectiveRenderLimits(ctx.settings()).lowMemory) return undefined;
          return previewCopyByTime(mediaRoot, asset, WATCH_EDIT_HEIGHT, signal);
        }, { signal, defer: watchDeferred }).catch(() => undefined);
        found.set(asset.id, copy);
      }
      return copy;
    };
    const ready = (await ctx.track(Promise.all(videos.map(copyOf)), project.id)).every(Boolean);
    if (!hasRoom()) return preparing();
    if (!ready) {
      prepareSourceProxies(ctx, videos.map(m => m.id), true);
      const window = ctx.renders.sectionWindow(project, timeline.version, snapped);
      const render = await ctx.renders.withSources(project.id, timeline.version, () => hasRoom() && ctx.renders.request({
        projectId: project.id, version: timeline.version, range: window, kind: "segment", quality: "preview", projectSettings: project.settings,
      }), { ranges: [window], settings: project.settings });
      if (!render) return preparing();
      if (render.state !== "done" || !render.path) return c.json({ state: "preparing", renderIds: [render.id] } satisfies WatchClipResult);
      const file = await fileInDirectoryAsync(ctx.paths.renders(project.id), render.path);
      if (!file) throw notFound("preview file");
      return answer(editCacheKey(render.previewContentKey ?? render.id), range, shown, fromFile(file, render.range?.start ?? 0));
    }
    const fps = project.settings.fps;
    const length = timelineDuration(timeline);
    const count = Math.ceil(length / WATCH_EDIT_PIECE - 1e-6);
    const pieceOf = (i: number) => snapRange({ start: i * WATCH_EDIT_PIECE, end: Math.min(length, (i + 1) * WATCH_EDIT_PIECE) }, fps);
    const identity = await ctx.renders.withSources(project.id, timeline.version, () => ctx.renders.inspectionKey(inputs, timeline.version));
    if (!hasRoom()) return preparing();
    if (!identity) throw badRequest("outside", "Choose at least one frame within the edit.");
    const group = `${project.id}-${timeline.version}-${identity}`;
    let resolvedTimeline: Promise<Timeline> | undefined;
    const timelineForPieces = () => resolvedTimeline ??= hasLoudnessEffects(timeline)
      ? resolveLoudness(inputs, timeline, ctx.paths.segments(project.id), { mediaRoot, lutRoots: ctx.paths.lutRoots, signal })
          .catch(error => { if (signal?.aborted) throw error; return timeline; })
      : Promise.resolve(timeline);
    // Several minute-long inspection renders can be running when the editor presses Play.
    // Let those encoders yield just like the other background previews.
    const drawPiece = (i: number) => (out: string) => editorFirst.run(() => true, async () => {
      checkRoom();
      const piece = pieceOf(i);
      const source = await timelineForPieces();
      const windowed: Timeline = { ...source, tracks: source.tracks.map(track =>
        ({ ...track, clips: track.clips.filter(c => c.timelineIn < piece.end + 1 && clipEnd(c) > piece.start - 1) })) };
      return ctx.track(ctx.render.renderRange(inputs, windowed, piece, out, {
        mediaRoot: ctx.paths.media(project.id), lutRoots: ctx.paths.lutRoots, fontDirs: [ctx.paths.styleGuidesLibrary, ctx.paths.attachments(project.id)],
        chromePath: ctx.options.env?.SCARLET_CHROME || undefined, quality: "preview", height: WATCH_EDIT_HEIGHT, hwaccel: ctx.settings().render.hwaccel, signal,
        pictureSource: asset => copyOf(asset),
      }), project.id);
    }).catch(interrupted);
    const first = Math.min(count - 1, Math.floor(snapped.start / WATCH_EDIT_PIECE + 1e-6));
    const last = Math.max(first, Math.min(count - 1, Math.ceil(snapped.end / WATCH_EDIT_PIECE - 1e-6) - 1));
    const needed = Array.from({ length: last - first + 1 }, (_, k) => first + k);
    // The pieces stay while they are read into the clip, whatever other versions are watched meanwhile.
    return answer(editCacheKey(group), range, shown, () => editPieces.use(group, async () => {
      const requested = needed.map(i => editPieces.get(group, i, drawPiece(i)));
      // Fill spare slots only after the requested pieces have taken theirs.
      for (let i = last + 1; i <= Math.min(count - 1, last + Math.min(WATCH_EDIT_AHEAD, needed.length)); i++) void editPieces.get(group, i, drawPiece(i), true).catch(() => {});
      const drawn = await Promise.all(requested);
      const starts = pieceOf(first).start;
      if (drawn.length === 1) return await fromFile(drawn[0]!, starts)(signal);
      const work = join(tempDir, `watch-edit-${randomUUID()}`);
      await mkdir(work, { recursive: true });
      try {
        const list = join(work, "pieces.txt");
        await writeFile(list, drawn.map(f => `file '${f.replace(/'/g, "'\\''")}'`).join("\n"));
        const whole = join(work, "whole.mp4");
        checkRoom();
        await ffmpeg(["-f", "concat", "-safe", "0", "-i", list, "-c", "copy", "-y", whole], { signal });
        return await fromFile(whole, starts)(signal);
      } finally {
        await rm(work, { recursive: true, force: true });
      }
    }), false);
  });

  r.post("/projects/:id/sound-picture", async c => {
    const { mediaId, from, to, remove, voice, words } = await jsonBody(c, SoundPictureRequest);
    const projectId = c.req.param("id");
    const { file, audio } = await audioSource(projectId, { mediaId, to, voice });
    const { jpeg, layout } = await ctx.track(soundPicture(file, { range: { start: from, end: to }, remove, words, audio, signal: ctx.projectSignal(projectId) }), projectId);
    return c.json({ jpeg: jpeg.toString("base64"), layout });
  });

  r.post("/projects/:id/review-cut", async c => {
    const body = await jsonBody(c, InspectionReviewRequest);
    const id = c.req.param("id");
    const project = resolveBranchHeader(ctx, id, branchForAttempt(ctx, id, requestAttempt(c.req.raw)));
    const change = ctx.repos.changes.get(body.changeId);
    if (!change || change.projectId !== project.id) throw notFound("change in this project");
    // Inspect the immutable proposal, including after approval or revision.
    const review = prepareCutReview(ctx, change).review;
    const before = review?.original ?? resolveTimeline(ctx, project, change.fromVersion);
    const after = review?.proposed ?? resolveTimeline(ctx, project, change.toVersion);
    const spots = review ? review.cuts.map(cut => ({ before: cut.removed, after: { start: cut.at, end: cut.at } }))
      : diffTimelines(before, after, project.settings.fps).spots;
    const spot = spots[body.index];
    if (!spot) throw badRequest("no_spot", `Proposal has ${spots.length} reviewable cuts or spots (zero-based index).`);
    const plans: WindowPlan[] = [];
    function add(label: string, tl: Timeline, focus: number) {
      const duration = timelineDuration(tl);
      const range = { start: Math.max(0, focus - body.handles), end: Math.min(duration, focus + body.handles) };
      if (range.end > range.start) plans.push({ label, id: tl.version, clock: "timeline", range, focus });
    }
    if (spot.before.end > spot.before.start && spot.after.end === spot.after.start) {
      add("Before outgoing", before, spot.before.start);
      add("Before incoming", before, spot.before.end);
    } else {
      add("Before", before, spot.before[body.edge]);
    }
    add("After", after, spot.after[body.edge]);
    if (!plans.length) throw conflict("empty_cut", "Neither version has playable footage at this boundary.");
    const result = await collect(project, plans, { count: 6, mode: "uniform", review: true, includeAudio: body.includeAudio }, c.req.raw.signal);
    if (result.state === "preparing") return c.json(result);
    const original = result.windows.filter(w => w.label !== "After");
    const edited = result.windows.find(w => w.label === "After");
    const newEvents = edited && original.length ? newCutEvents(original, edited, project.settings.fps) : undefined;
    return c.json({ ...result, index: body.index, total: spots.length, newEvents });
  });
  return r;
}
