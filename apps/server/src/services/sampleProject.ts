import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod/v3";
import { createProject, emptyTimeline, makeMediaClip, MediaAsset, newId, Transcript, videoFormat, type Project } from "@scarlet/timeline";
import type { User } from "@scarlet/shared";
import { localUser } from "../auth.js";
import type { Ctx } from "../context.js";
import { now } from "../db.js";
import { HttpError } from "../errors.js";
import { clip, logId } from "../logText.js";
import { errorMessage } from "../util.js";
import { proposeChange } from "./changes.js";
import { cloneOrSteadyCopy } from "./steadyCopy.js";
import { createTask, saveTask } from "./tasks.js";
import { ensureProjectHead, storeVersion } from "./timeline.js";
import { getWaveform } from "./waveforms.js";

/**
 * The sample a new editor can open before signing in: a short public-domain clip that comes with Scarlet, already
 * transcribed, with one finished request whose cuts can be played, compared and rejected. Nothing in it runs a
 * model. `sample.json` beside the video holds what the engine would have read from it, so no FFmpeg is needed either.
 */
const SampleFile = z.object({
  name: z.string().min(1),
  /** The video, beside sample.json. */
  video: z.string().min(1),
  media: MediaAsset.pick({ kind: true, hash: true, previewClock: true, originalPlaybackType: true, previewMode: true, duration: true,
    fps: true, width: true, height: true, hasAudio: true, hasAlpha: true, color: true, lastTranscription: true }),
  transcript: Transcript.omit({ id: true, mediaId: true }).passthrough(),
  request: z.object({ message: z.string().min(1), summary: z.string().min(1) }),
  /** In the video's own clock, in order. */
  cuts: z.array(z.object({ start: z.number().nonnegative(), end: z.number().positive(), label: z.string().min(1), reason: z.string().min(1) })).min(1),
});
export type SampleFile = z.infer<typeof SampleFile>;

export interface SampleProject { project: Project; threadId: string }

function readSample(dir: string | undefined): SampleFile & { dir: string } {
  const file = dir && join(dir, "sample.json");
  if (!file || !existsSync(file)) throw new HttpError(404, "sample_missing", "This copy of Scarlet doesn’t include the sample project.");
  return { ...SampleFile.parse(JSON.parse(readFileSync(file, "utf8"))), dir: dir! };
}

/** The pre-seeded demo thread ID for the built-in sample project, if one was created in this library. */
export function sampleProjectThreadId(ctx: Ctx): string | undefined {
  const marker = ctx.paths.sampleProject;
  if (!existsSync(marker)) return undefined;
  try {
    const parsed = JSON.parse(readFileSync(marker, "utf8")) as { threadId?: unknown };
    return typeof parsed.threadId === "string" && parsed.threadId ? parsed.threadId : undefined;
  } catch {
    return undefined;
  }
}

/** The sample made before, while it is still in the library (archived or not), with its request. */
function existingSample(ctx: Ctx): SampleProject | null {
  const marker = ctx.paths.sampleProject;
  if (!existsSync(marker)) return null;
  const { projectId, threadId } = JSON.parse(readFileSync(marker, "utf8")) as { projectId?: string; threadId?: string };
  if (!projectId || !threadId || !ctx.repos.projects.header(projectId)) return null;
  const header = ctx.repos.projects.header(projectId)!;
  if (header.archived) ctx.repos.projects.update(projectId, { archived: false });
  return { project: ctx.repos.projects.get(projectId)!, threadId };
}

const making = new WeakMap<Ctx, Promise<SampleProject>>();

/** Opens the sample, making it first when the library doesn't have it. A second press while it is made gets the same one. */
export function openSampleProject(ctx: Ctx, user?: User, chatModel?: Project["chatModel"]): Promise<SampleProject> {
  const found = existingSample(ctx);
  if (found) return Promise.resolve(found);
  const pending = making.get(ctx);
  if (pending) return pending;
  const made = makeSampleProject(ctx, user ?? localUser(ctx), chatModel).finally(() => making.delete(ctx));
  making.set(ctx, made);
  return made;
}

/** The sample project, as the library's Try a sample project button opens it. */
export async function createSampleProject(ctx: Ctx, user?: User, chatModel?: Project["chatModel"]): Promise<Project> {
  return (await openSampleProject(ctx, user, chatModel)).project;
}

async function makeSampleProject(ctx: Ctx, user: User, chatModel?: Project["chatModel"]): Promise<SampleProject> {
  const sample = readSample(ctx.options.sampleDir);
  const mediaId = newId("med");
  const asset: MediaAsset = {
    ...sample.media,
    id: mediaId,
    name: sample.video,
    path: `${mediaId}${sample.video.slice(sample.video.lastIndexOf("."))}`,
    transcriptId: newId("trs"),
    lastTranscription: { ...sample.media.lastTranscription, completedAt: now() },
  };
  const project = ctx.repos.projects.insert(createProject(sample.name, videoFormat(asset), chatModel), true);
  ctx.paths.ensureProject(project.id);
  const destination = join(ctx.paths.media(project.id), asset.path);
  try {
    await cloneOrSteadyCopy(join(sample.dir, sample.video), destination);
    const result = ctx.db.transaction(() => {
      ctx.repos.transcripts.put({ ...sample.transcript, id: asset.transcriptId!, mediaId, projectId: project.id, createdAt: now() });
      ctx.repos.projects.putMedia(project.id, asset, "ready");
      // The whole clip, as Scarlet puts a recording on the timeline, is what the request's edits are made on.
      const { head } = ensureProjectHead(ctx, project.id);
      const whole = storeVersion(ctx, project.id, {
        ...emptyTimeline(project.id),
        tracks: [
          { id: "v1", kind: "video", name: "V1", muted: false, hidden: false,
            clips: [makeMediaClip(mediaId, 0, asset.duration!, 0)] },
          { id: "a1", kind: "audio", name: "A1", muted: false, hidden: false, clips: [] },
        ],
      }, { parent: head, author: { type: "scarlet", name: "Scarlet" }, description: "Put the video on the timeline" });
      ctx.repos.projects.update(project.id, { head: whole.version });

      const { message } = sample.request;
      // Already done, and its words already read: no host claims it, no rule is looked for in it, and it is not an editor request.
      return createTask(ctx, { projectId: project.id, kind: "edit", agent: "claude", instruction: message, context: { message, sample: true },
        createdBy: { type: "human", id: user.id, name: user.name }, state: "running", wordsRead: true, skipTelemetry: true });
    }, "immediate")();
    // The engine lands removals on whole frames. Put them there first, so each name sits on the join its cut leaves.
    const fps = project.settings.fps;
    const onFrame = (t: number) => t >= asset.duration! ? asset.duration! : Math.round(t * fps) / fps;
    const cuts = [...sample.cuts].sort((a, b) => a.start - b.start).map(cut => ({ ...cut, start: onFrame(cut.start), end: onFrame(cut.end) }));
    let removed = 0;
    // Each cut is named at its join in the finished video.
    const timelineEdits = cuts.map(cut => {
      const at = cut.start - removed;
      removed += cut.end - cut.start;
      return { label: cut.label, reason: cut.reason, range: { start: at, end: at } };
    });
    proposeChange(ctx, user, project.id, { intent: "requested", taskId: result.id, description: sample.request.message,
      ops: [...cuts].reverse().map(cut => ({ op: "rippleDelete" as const, start: cut.start, end: cut.end })), timelineEdits });
    const task = ctx.repos.tasks.get(result.id)!;
    saveTask(ctx, { ...task, state: "done", summary: sample.request.summary, startedAt: task.createdAt, finishedAt: now() });
    const threadId = task.context.threadId ?? task.id;
    writeFileSync(ctx.paths.sampleProject, JSON.stringify({ projectId: project.id, threadId }));
    // The waveform is made ahead when FFmpeg is there, so the timeline draws it at once.
    const media = ctx.repos.projects.listMedia(project.id)[0]!;
    void getWaveform(ctx, { ...media, projectId: project.id }, true)
      .catch(error => ctx.log(`[project] the sample's waveform couldn't be made ahead: ${clip(errorMessage(error))}`));
    const saved = ctx.repos.projects.get(project.id)!;
    ctx.bus.publish({ type: "project.updated", projectId: project.id, project: saved });
    ctx.log(`[project] made the sample project ${logId(project.id)} from ${sample.dir}`);
    return { project: saved, threadId };
  } catch (error) {
    // A half-made sample would be a broken project in the library.
    ctx.repos.projects.remove(project.id);
    await rm(ctx.paths.project(project.id), { recursive: true, force: true });
    throw error;
  }
}
