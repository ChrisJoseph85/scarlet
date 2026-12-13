/**
 * Minimal typed HTTP client for the Scarlet API. Works in Node 22+ and
 * browsers (uses global fetch). Used by the web UI, MCP server and agent host.
 */
import type { FilesOnTheWay } from "./devices.js";
import type { MediaPreferenceRequest, WatchedFolder } from "./api.js";
import type { EditReviewRequest, UsageCheckpoint } from "./telemetry.js";
import type { GenerateImageRequest, ImageGenerateResult, Listener, ListenResult, SubmittedImageMeta, WatchResult } from "./capabilities.js";
import type { HandOffModel, HandOffResult } from "./taskModels.js";
import type { z } from "zod/v3";
import { apiPathId, appendFields, ClientTransport, withQuery } from "./clientTransport.js";
import type { TranscriptSearchResult } from "./transcriptSearch.js";
import { ThreadEditReads, type ThreadEdits } from "./threadEditLists.js";
import type { EditRef } from "./threadEdits.js";
import type { StorageCleanup, StorageResponse } from "./storage.js";
import type { LibraryMediaResponse, VideoFoldersResponse } from "./libraryMedia.js";
import type { AcousticWordsRequest, EditAudioRequest, EditAudioResult, DialogueRangeRequest, DialogueScanRequest, DialogueWindowRequest, DialogueDetections, SourceAudioRequest, WatchClipRequest, WatchClipResult, SoundPictureRequest, SoundPictureLayout, SheetRequest, TimelinePicturesRequest, TimelineEdgesRequest, TimelineEdgesResult, InspectionReviewRequest, InspectionResult, PictureActivityRequest, PictureActivityWindow, RepeatAuditRequest, RepeatAuditResult } from "./inspection.js";
import type { AudioTrackSelection, Author, Change, CutAssessment, CutReview, DialogueVoiceRoles, MediaAsset, Note, Project, ProjectSettings, Timeline, TimelineDiff, TimeRange, Transcript, TranscriptWord, TransitionPackMode } from "@scarlet/timeline";
import type { EditActionRequest, EditActionResponse, WorkspaceEditSection, WorkspaceStateResponse } from "./workspaceState.js";
import type { TransitionPack } from "./transitions.js";
import type { SavedLut } from "./luts.js";
import type { ActivityEntry, ExpandMediaPathsResponse, MusicReading, TrashedProject, FullRenderKeys, PlaybackCacheStatus, SourceCacheStatus, ProjectDetail, ProjectSummary, CreateProjectRequest, UpdateProjectRequest, Render, RenderFileInfo, RenderRequest, ServerSettings, User, WaveformResponse, RetakeGroup, LocalModelStatus, ElevenLabsTranscriptionSetup, TelemetryUnavailable, HandoffResponse } from "./api.js";
import type { AgentHost, RunChoice } from "./agents.js";
import type { AnswerOptions, CompleteTaskRequest, CreateTaskRequest, RewordTaskRequest, TaskAttachment, Task, TaskEvent, TaskPrompt, TaskSkillDraft } from "./tasks.js";
import type { KeepEditsRequest, UnkeepEditsRequest, KeptEdit, ApproveResponse, CreateNoteRequest, ProposeChangeRequest, ReviseRequest, UpdateNoteRequest, VersionSummary, DialogueCutsRequest, JoinCrossfades, FlagEditRequest, CutChoicesRequest, StagedCutRevision } from "./changes.js";
import { KEPT_EDITS_PER_REQUEST } from "./reviewLimits.js";
import type { ApproveLearningRequest, ReviseLearningRequest, Learning, SuggestLearningRequest } from "./learnings.js";
import type { RecordTaskUsageRequest, UsageGroupBy, UsageResponse } from "./usage.js";
import type { GraphicRenderPending, GraphicRenderResponse, SaveStyleGuideRequest } from "./graphics.js";
import type { ImportKitRequest, ImportKitResult, KitChoices, KitImport, KitPlan, KitPreference, UndoKitImportRequest } from "./kits.js";
import type { Skill, SkillVersion, SkillTextEditRequest, EditSkillRequest, SettleSkillConflictRequest, UpsertSkillRequest } from "./skills.js";
import type {
  ActiveStyleGuide,
  CreateStyleGuideRequest,
  EditStyleGuideRequest,
  ImportStyleGuideMediaRequest,
  ImportStyleGuideSoundRequest,
  SetStyleGuidePreviewBackdropRequest,
  StyleGuideAsset,
  StyleGuideGraphicKind,
  StyleGuidePreviewRenderRequest,
  StyleGuidePreviewRenderResponse,
  StyleGuidePreviewSourceProject,
  StyleGuideRecord,
  TaskStyleGuideDraft,
  UpdateStyleGuideRequest,
} from "./styleGuides.js";
import type {
  AddLearnVideoUrlRequest,
  CreateLearnSessionRequest,
  LearnPreviewRenderRequest,
  LearnSession,
  LearnVideo,
  RunLearnRequest,
  SaveLearnToLibraryRequest,
  TaskLearnDraft,
  UpdateLearnSessionRequest,
} from "./learn.js";
import type {
  YouTubeChaptersResponse,
  YouTubeConfigRequest,
  YouTubeConnectionStatus,
  YouTubePublishRequest,
  YouTubeUploadJob,
} from "./youtube.js";

/** The chat import response omits local paths and storage details. */
export type ImportedMediaSummary = Pick<MediaAsset, "id" | "name" | "kind" | "duration" | "status" | "missing" | "transcriptId" | "error">;

/**
 * File extension for a recorded clip. Chromium (Windows) records webm/opus;
 * Safari's WebKit (macOS) records mp4/aac. Transcription providers go by the
 * extension, so it has to match what was actually recorded.
 */
function audioExt(audio: Blob): string {
  const type = audio.type.toLowerCase();
  if (type.includes("mp4") || type.includes("aac") || type.includes("m4a")) return ".m4a";
  if (type.includes("ogg")) return ".ogg";
  if (type.includes("wav")) return ".wav";
  if (type.includes("mpeg")) return ".mp3";
  return ".webm";
}

export class ScarletClient extends ClientTransport {
  private readonly editReads = new ThreadEditReads();

  /** Bind individual MCP resource lookups and mutations to their owning project. */
  forProject(projectId: string, attempt = this.attempt): ScarletClient {
    return new ScarletClient({ baseUrl: this.baseUrl, token: this.tokenSource, fetch: this.fetchImpl, readResponse: this.readResponse, previewFrames: this.previewFrames }, projectId, attempt);
  }

  // Auth
  me() {
    return this.get<{ user: User }>("/auth/me");
  }

  // Projects
  projects() {
    return this.get<{ projects: ProjectSummary[] }>("/projects");
  }
  createProject(body: CreateProjectRequest) {
    return this.post<{ project: Project }>("/projects", body);
  }
  createSampleProject(body: Pick<CreateProjectRequest, "chatModel"> = {}) {
    return this.post<{ project: Project }>("/projects/sample", body);
  }
  project(id: string) {
    return this.get<ProjectDetail>(`/projects/${id}`);
  }
  projectInfo(id: string) {
    return this.get<Pick<ProjectDetail, "project">>(`/projects/${apiPathId(id)}?view=project`);
  }
  projectHeader(id: string) {
    return this.get<{ project: Pick<Project, "id" | "head" | "settings"> }>(`/projects/${apiPathId(id)}?view=header`);
  }
  workspace(id: string) {
    return this.get<Pick<ProjectDetail, "project" | "timeline"> & { playbackWindows?: boolean }>(`/projects/${id}?view=workspace`);
  }
  /** Authoritative workspace state: Needs review, Safe edits, Working, Done, mixes, tasks, and project status. */
  workspaceState(
    projectId: string,
    opts: {
      branch?: string;
      section?: WorkspaceEditSection;
      summary?: boolean;
      include?: ("edits" | "tasks" | "handOffs")[];
      query?: string;
      from?: number;
      to?: number;
      limit?: number;
      offset?: number;
      taskState?: string;
    } = {},
  ) {
    return this.get<WorkspaceStateResponse>(withQuery(`/projects/${apiPathId(projectId)}/workspace-state`, {
      branch: opts.branch,
      section: opts.section,
      summary: opts.summary ? "1" : undefined,
      include: opts.include?.length ? opts.include.join(",") : undefined,
      query: opts.query,
      from: opts.from,
      to: opts.to,
      limit: opts.limit,
      offset: opts.offset,
      taskState: opts.taskState,
    }));
  }
  /** Perform an edit-review or change-lifecycle action (keep, unkeep, reject_edit, adjust_cut, adjust_edit, approve/reject/unapprove/reopen, decide_calls). */
  editAction(projectId: string, body: EditActionRequest) {
    return this.post<EditActionResponse>(`/projects/${apiPathId(projectId)}/edits/action`, body);
  }
  threadEdits(projectId: string, threadId: string, before?: "list" | EditRef): Promise<ThreadEdits> {
    return this.editReads.read(this, projectId, threadId, before);
  }
  recordCheckpoint(body: UsageCheckpoint) {
    return this.post<void>("/usage-checkpoints", body);
  }
  recordEditReview(projectId: string, body: EditReviewRequest) {
    return this.post<void>(`/projects/${projectId}/edit-reviews`, body);
  }
  updateProject(id: string, body: UpdateProjectRequest) {
    return this.patch<{ project: Project }>(`/projects/${id}`, body);
  }
  stopEditing(id: string, body?: { exceptTaskId?: string }) {
    return this.post<{ project: Project; tasks: Task[] }>(`/projects/${apiPathId(id)}/stop-editing`, body);
  }
  resumeEditing(id: string, body?: RunChoice) {
    return this.post<{ project: Project; tasks: Task[] }>(`/projects/${apiPathId(id)}/resume-editing`, body);
  }
  deleteProject(id: string) {
    return this.delete<Record<string, never>>(`/projects/${id}`);
  }

  contactSheet(projectId: string, request: z.input<typeof SheetRequest>, signal?: AbortSignal) {
    return this.request<InspectionResult>("POST", `/projects/${encodeURIComponent(projectId)}/contact-sheet`, request, { signal });
  }
  /** Frames of an edit at the given timeline seconds, with unsaved `ops` applied to the version first. */
  timelinePictures(projectId: string, request: z.input<typeof TimelinePicturesRequest>, signal?: AbortSignal) {
    return this.request<{ pictures: Array<{ time: number; jpeg: string }> }>("POST", `/projects/${encodeURIComponent(projectId)}/timeline-pictures`, request, { signal });
  }
  /** Flat strips along the edges of moments of a saved version, drawn at the video's size. Older engines have no such route. */
  timelineEdges(projectId: string, request: z.input<typeof TimelineEdgesRequest>, signal?: AbortSignal) {
    return this.request<TimelineEdgesResult>("POST", `/projects/${encodeURIComponent(projectId)}/timeline-edges`, request, { signal });
  }
  /** How much of each source window's picture changes, and when. Older engines have no such route. */
  pictureActivity(projectId: string, request: z.input<typeof PictureActivityRequest>, signal?: AbortSignal) {
    return this.request<{ windows: PictureActivityWindow[] }>("POST", `/projects/${encodeURIComponent(projectId)}/picture-activity`, request, { signal });
  }
  checkDialogueRepeats(projectId: string, taskId: string, body: z.input<typeof RepeatAuditRequest>) {
    return this.post<RepeatAuditResult>(`/projects/${apiPathId(projectId)}/tasks/${apiPathId(taskId)}/repeat-audit`, body);
  }
  dialogueDetections(projectId: string, request: z.input<typeof DialogueWindowRequest>) {
    return this.post<DialogueDetections>(`/projects/${encodeURIComponent(projectId)}/dialogue-detections`, request);
  }
  /** Complete words heard in each contiguous run of cached speech frames for this input, in source seconds. */
  dialogueAcousticWords(projectId: string, request: z.input<typeof AcousticWordsRequest>) {
    return this.post<TranscriptWord[][]>(`/projects/${encodeURIComponent(projectId)}/dialogue-acoustic-words`, request);
  }
  startDialogueScan(projectId: string, request: z.input<typeof DialogueScanRequest>) {
    return this.post<Array<{ start: number; end: number }>>(`/projects/${encodeURIComponent(projectId)}/dialogue-scan`, request);
  }
  dialogueCheckpoints(projectId: string, request: z.input<typeof DialogueRangeRequest>) {
    return this.post<Array<{ start: number; end: number }>>(`/projects/${encodeURIComponent(projectId)}/dialogue-checkpoints`, request);
  }
  /** The verbatim words the saved scan pages read between from and to, in source seconds, and the stretches they cover. */
  dialogueVerbatimWords(projectId: string, request: z.input<typeof DialogueRangeRequest>) {
    return this.post<{ words: TranscriptWord[]; covered: Array<{ start: number; end: number }> }>(`/projects/${encodeURIComponent(projectId)}/dialogue-verbatim`, request);
  }
  soundPicture(projectId: string, request: z.input<typeof SoundPictureRequest>) {
    return this.post<{ jpeg: string; layout: SoundPictureLayout }>(`/projects/${encodeURIComponent(projectId)}/sound-picture`, request);
  }
  sourceAudio(projectId: string, request: z.input<typeof SourceAudioRequest>) {
    return this.post<{ wav: string }>(`/projects/${encodeURIComponent(projectId)}/source-audio`, request);
  }
  /** The edit's own mixed audio over a stretch of timeline seconds, or the preview render it waits on. */
  editAudio(projectId: string, request: z.input<typeof EditAudioRequest>) {
    return this.post<EditAudioResult>(`/projects/${encodeURIComponent(projectId)}/edit-audio`, request);
  }
  /** A small MP4 of a stretch of a recording or of the edit, for a model that watches video. */
  watchClip(projectId: string, request: z.input<typeof WatchClipRequest>, wait = 20) {
    return this.post<WatchClipResult>(`/projects/${encodeURIComponent(projectId)}/watch-clip?wait=${Math.max(0, Math.round(wait))}`, request);
  }
  /** Have a model that watches video watch a stretch for this run, and wait up to `wait` seconds for what it saw. */
  watch(projectId: string, request: { taskId: string; mediaId?: string; version?: string; from: number; to: number; slow?: number; question: string; again?: boolean }, wait: number) {
    return this.post<WatchResult>(`/projects/${encodeURIComponent(projectId)}/watch?wait=${Math.max(0, Math.round(wait))}`, request);
  }
  /** Have a model that hears listen to a passage of a recording (`mediaId`) or of the edit (`version`) for this run. */
  listen(projectId: string, request: { taskId: string; mediaId?: string; version?: string; from: number; to: number; voice?: "me" | "other voices"; question: string; again?: boolean }, wait: number) {
    return this.post<ListenResult>(`/projects/${encodeURIComponent(projectId)}/listen?wait=${Math.max(0, Math.round(wait))}`, request);
  }
  /** Hand one kind of work to the model the editor chose for it in Task models, and wait up to `wait` seconds for it. */
  handOff(projectId: string, request: { taskId: string; type?: string; brief?: string; handoffId?: string }, wait: number) {
    return this.post<HandOffResult>(`/projects/${encodeURIComponent(projectId)}/hand-off?wait=${Math.max(0, Math.round(wait))}`, request);
  }
  /** Generate or edit an image through the configured image-generation helper, waiting up to `wait` seconds. */
  generateImage(projectId: string, request: GenerateImageRequest, wait: number) {
    return this.post<ImageGenerateResult>(`/projects/${encodeURIComponent(projectId)}/generate-image?wait=${Math.max(0, Math.round(wait))}`, request);
  }
  /** Download the finished generated image bytes for a completed image-generation job. */
  generatedImageBytes(projectId: string, jobId: string) {
    return this.request<Uint8Array>("GET", `/projects/${encodeURIComponent(projectId)}/generated-images/${encodeURIComponent(jobId)}`, undefined, {}, bytes => new Uint8Array(bytes));
  }
  /** Download a prepared reference image for an image-generation helper run. */
  generatedImageReferenceBytes(projectId: string, jobId: string, refId: string) {
    return this.request<Uint8Array>(
      "GET",
      `/projects/${encodeURIComponent(projectId)}/generated-images/${encodeURIComponent(jobId)}/references/${encodeURIComponent(refId)}`,
      undefined,
      {},
      bytes => new Uint8Array(bytes),
    );
  }
  /** Upload a finished generated image from the image-generation helper back to the engine. */
  submitGeneratedImage(projectId: string, jobId: string, body: { taskId: string; data: string; note?: string }) {
    return this.post<SubmittedImageMeta>(
      `/projects/${encodeURIComponent(projectId)}/generated-images/${encodeURIComponent(jobId)}/result`,
      body,
    );
  }
  reviewCut(projectId: string, request: z.input<typeof InspectionReviewRequest>) {
    return this.post<InspectionResult>(`/projects/${encodeURIComponent(projectId)}/review-cut`, request);
  }

  // Media
  media(projectId: string) {
    return this.get<{ media: MediaAsset[] }>(`/projects/${projectId}/media`);
  }
  mediaStatus(projectId: string, mediaIds: string[], transcriptions: boolean, signal: AbortSignal) {
    const query = new URLSearchParams();
    for (const id of mediaIds) query.append("mediaId", id);
    if (transcriptions) query.set("transcriptions", "1");
    return this.request<{
      media: MediaAsset[];
      transcriptions?: Record<string, Pick<Task, "id" | "state" | "error" | "progress">>;
    }>("GET", `/projects/${apiPathId(projectId)}/media?${query}`, undefined, { signal });
  }
  /** Chat receives opaque matches tied to this project and request. Only the engine resolves them to files. */
  findLocalMedia(projectId: string, query: { folder: string; terms: string[] } | undefined, signal: AbortSignal) {
    return this.request<{
      matches: { matchId: string; name: string; size: number; modifiedAt: string; terms: string[] }[];
      limited: boolean;
      unreadable: number;
    }>("POST", `/projects/${apiPathId(projectId)}/media/find-local`, query ?? {}, { signal });
  }
  importMediaMatch(projectId: string, matchId: string, signal: AbortSignal) {
    return this.request<{ media: ImportedMediaSummary; deduplicatedFrom?: string }>(
      "POST", `/projects/${apiPathId(projectId)}/media/import-match`, { matchId }, { signal },
    );
  }
  watchedFolders(projectId: string, signal?: AbortSignal) {
    return this.request<{ folders: WatchedFolder[] }>("GET", `/projects/${apiPathId(projectId)}/watched-folders`, undefined, { signal });
  }
  /** Standalone clients must go through the engine's local folder approval gate. */
  importLocalMedia(projectId: string, path: string, signal: AbortSignal) {
    return this.request<{ media: MediaAsset; deduplicatedFrom?: string }>(
      "POST", `/projects/${apiPathId(projectId)}/media/import-local`, { path }, { signal },
    );
  }
  uploadMedia(projectId: string, file: Blob, name: string, kind?: string, provenance?: Record<string, unknown>) {
    const fd = new FormData();
    fd.append("file", file, name);
    appendFields(fd, { kind, provenance: provenance ? JSON.stringify(provenance) : undefined });
    return this.post<{ media: MediaAsset }>(`/projects/${projectId}/media`, fd);
  }
  expandMediaPaths(paths: string[], signal?: AbortSignal) {
    return this.request<ExpandMediaPathsResponse>("POST", "/media/expand-paths", { paths }, { signal });
  }
  importMedia(projectId: string, body: { path?: string; url?: string; attachmentId?: string; mediaId?: string; folderVideoId?: string; kind?: string; name?: string; importId?: string; deferFormat?: boolean; provenance?: Record<string, unknown> }, signal?: AbortSignal) {
    return this.request<{ media: MediaAsset }>("POST", `/projects/${projectId}/media/import`, body, { signal });
  }
  /** Take a file Scarlet couldn't read out of the project. The engine refuses one the video or its history uses. */
  removeMedia(projectId: string, mediaId: string) {
    return this.delete<Record<string, never>>(`/projects/${encodeURIComponent(projectId)}/media/${encodeURIComponent(mediaId)}`);
  }
  /** Relink a missing or moved media file to a new local path. */
  relinkMedia(projectId: string, mediaId: string, path: string) {
    return this.put<{ media: MediaAsset }>(`/projects/${encodeURIComponent(projectId)}/media/${encodeURIComponent(mediaId)}/relink`, { path });
  }
  /** Choose which audio track (or all tracks mixed) Scarlet reads from a multi-track recording. */
  setMediaAudioTrack(mediaId: string, audioTrack: AudioTrackSelection) {
    return this.put<{ media: MediaAsset }>(`/media/${encodeURIComponent(mediaId)}/audio-track`, { audioTrack });
  }
  /** Assign isolated voice inputs (me / other) on a synchronized multi-input recording. */
  setMediaVoiceRoles(mediaId: string, body: { roles: DialogueVoiceRoles; from: number; to: number }) {
    return this.put<{ media: MediaAsset }>(`/media/${encodeURIComponent(mediaId)}/voice-roles`, body);
  }
  waveform(mediaId: string, from: number, to: number, points = 1000, cachedOnly = false, speechActivity = false, pauses?: { thresholdDb: number; minSilence: number }) {
    return this.withResource("media", mediaId, path => this.get<WaveformResponse>(withQuery(`${path}/waveform`, {
      from, to, points, cachedOnly: cachedOnly ? "1" : undefined, speechActivity: speechActivity ? "1" : undefined, ...pauses,
    })));
  }
  /** Prepared peaks for full-recording matching. An older engine returns its usual JSON waveform. */
  waveformPeaks(mediaId: string, from: number, to: number, points: number) {
    return this.withResource("media", mediaId, path => this.request<Pick<WaveformResponse, "peaks">>("GET",
      `${path}/waveform?from=${from}&to=${to}&points=${points}&cachedOnly=1&format=peaks-f64le`, undefined, {}, data => {
        const view = new DataView(data);
        if (view.byteLength % 8) throw new Error("Truncated waveform peaks");
        const peaks = new Array<number>(view.byteLength / 8);
        for (let i = 0; i < peaks.length; i++) peaks[i] = view.getFloat64(i * 8, true);
        return { peaks };
      }));
  }
  /** Words heard only on the input a recording's dialogue isn't on, and what sounded there alone in each gap. Source seconds. */
  otherInput(projectId: string, mediaId: string, body: { words: Array<[number, number]>; gaps: Array<[number, number]> }) {
    return this.post<{ available: boolean; words: boolean[]; gaps: Array<Array<{ start: number; end: number }>> }>(
      `/projects/${encodeURIComponent(projectId)}/media/${encodeURIComponent(mediaId)}/other-input`, body);
  }

  transcript(mediaId: string, opts: { from?: number; to?: number; granularity?: "word" | "segment"; audioSources?: boolean } = {}) {
    return this.withResource("media", mediaId, path => this.get<Transcript>(withQuery(`${path}/transcript`, {
      from: opts.from, to: opts.to, granularity: opts.granularity, audioSources: opts.audioSources ? "1" : undefined,
    })));
  }
  searchTranscript(mediaId: string, phrase: string, contextWords: number, knownWordSnapshot?: string) {
    const query = new URLSearchParams({ search: phrase, contextWords: String(contextWords) });
    if (knownWordSnapshot !== undefined) query.set("wordSnapshot", knownWordSnapshot);
    // Engines predating search ignore the query and return the original transcript.
    // A very long phrase can also be searched locally without exceeding a URL limit.
    if (query.toString().length > 4096) return this.transcript(mediaId);
    return this.withResource("media", mediaId, path => this.get<TranscriptSearchResult | Transcript>(`${path}/transcript?${query}`));
  }
  /** A music file's beats, bars, tempo and level sections, measured from its sound. Source seconds. */
  musicBeats(projectId: string, mediaId: string, range: { from?: number; to?: number } = {}) {
    return this.get<MusicReading>(withQuery(`/projects/${encodeURIComponent(projectId)}/media/${encodeURIComponent(mediaId)}/music-beats`, range));
  }
  /** Correct a word or phrase in the project's transcripts (all of them, or `mediaIds`), keeping word times. */
  fixTranscriptWords(projectId: string, body: { find: string; replace: string; mediaIds?: string[]; from?: number; to?: number }) {
    return this.post<{ recordings: Array<{ mediaId: string; name: string; count: number; wordsAdded: number;
      places: Array<{ index: number; start: number; end: number; before: string; after: string }> } | { mediaId: string; name: string; skipped: string }> }>(
      `/projects/${encodeURIComponent(projectId)}/transcripts/fix`, body);
  }
  /** Repeated lines in one recording with a take inside from–to (source seconds). */
  retakes(projectId: string, mediaId: string, from: number, to: number) {
    return this.get<{ mediaId: string; groups: RetakeGroup[] }>(
      `/projects/${encodeURIComponent(projectId)}/media/${encodeURIComponent(mediaId)}/retakes?from=${from}&to=${to}`);
  }
  transcribe(mediaId: string, provider?: string) {
    return this.post<{ task: Task }>(`/media/${mediaId}/transcribe`, { provider });
  }
  prepareMedia(projectId: string, mediaId: string, kind: "transcript" | "waveform") {
    return this.post<{ state: "ready" } | { state: "processing"; taskId: string }>(
      `/projects/${encodeURIComponent(projectId)}/media/${encodeURIComponent(mediaId)}/prepare`, { kind },
    );
  }
  /** A source frame; with `lut`, a LUT's file (a saved LUT's `path`) drawn on it. */
  frameUrl(mediaId: string, t: number, w = 640, lut?: string) {
    return this.fileUrl(`/media/${encodeURIComponent(mediaId)}/frame`, { t, w, preview: this.previewFrames ? "1" : undefined, lut });
  }

  // Timeline / versions
  timeline(projectId: string, version = "head", signal?: AbortSignal) {
    return this.request<{ timeline: Timeline }>("GET", `/projects/${projectId}/timeline?version=${encodeURIComponent(version)}`, undefined, { signal });
  }
  /** `urgent`: for the card the editor has open, which the engine prepares ahead of guesses at what they'll open next. */
  preparePlayback(projectId: string, version: string, times: number[], signal: AbortSignal, urgent?: boolean) {
    return this.request<void>("POST", `/projects/${encodeURIComponent(projectId)}/versions/${encodeURIComponent(version)}/prepare-playback`,
      { times, ...(urgent && { urgent: true }) }, { signal });
  }
  async cutPlaybackFile(projectId: string, version: string, range: TimeRange, signal: AbortSignal, urgent?: boolean) {
    const { renderId, ...file } = await this.request<{ renderId: string; start: number; end: number; full?: true; temporaryLevels?: true }>("POST",
      `/projects/${apiPathId(projectId)}/versions/${apiPathId(version)}/cut-playback-file`, { ...range, ...(urgent && { urgent: true }) }, { signal });
    return { url: this.renderFileUrl(renderId), ...file };
  }
  versions(projectId: string, branch?: string) {
    return this.get<{ versions: VersionSummary[] }>(withQuery(`/projects/${projectId}/versions`, { branch }));
  }
  diff(projectId: string, a: string, b: string, clipNames?: "id") {
    return this.get<{ diff: TimelineDiff; description: string[] }>(`/projects/${projectId}/versions/${apiPathId(a)}/diff/${apiPathId(b)}${clipNames === "id" ? "?clipNames=id" : ""}`);
  }
  branches(projectId: string, opts?: { duration?: boolean; status?: boolean }) {
    const include = [opts?.duration && "duration", opts?.status && "status"].filter(Boolean).join(",");
    return this.get<{
      branches: {
        branchId?: string;
        name: string;
        head: string | null;
        settings?: ProjectSettings;
        duration?: number;
        taskState?: "queued" | "claimed" | "running" | "waiting_for_user";
      }[];
    }>(`/projects/${projectId}/branches${include ? `?include=${include}` : ""}`);
  }
  /**
   * Switch to a version, or make one when `from` is given. `from: null` makes it from the version open now, and with
   * `expectedHead: null` that works before the project's first edit, from the footage that loaded.
   */
  switchBranch(projectId: string, name: string, expectedHead: string | null, expectedBranch: string, from?: string | null, settings?: Partial<ProjectSettings>) {
    return this.post<{ project: Project }>(`/projects/${projectId}/branches`, { name, from, expectedHead, expectedBranch, ...(settings && { settings }) });
  }
  createBranch(
    projectId: string,
    body: {
      name: string;
      from?: string;
      settings?: Partial<ProjectSettings>;
      task?: { instruction: string; message?: string; skills?: string[] };
    },
  ) {
    return this.post<{
      branch: { name: string; branchId?: string; head: string | null; settings: ProjectSettings };
      task?: Task;
    }>(`/projects/${projectId}/branches`, { ...body, switch: false });
  }
  renameBranch(projectId: string, currentName: string, name: string) {
    return this.patch<{ project: Project }>(`/projects/${projectId}/branches/${encodeURIComponent(currentName)}`, { name });
  }
  updateBranch(projectId: string, currentName: string, body: { name?: string; settings?: Partial<ProjectSettings> }) {
    return this.patch<{ project: Project }>(`/projects/${apiPathId(projectId)}/branches/${encodeURIComponent(currentName)}`, body);
  }
  deleteBranch(projectId: string, name: string, branchId?: string) {
    const expected = branchId ? `?branchId=${encodeURIComponent(branchId)}` : "";
    return this.delete<{ project: Project }>(`/projects/${projectId}/branches/${encodeURIComponent(name)}${expected}`);
  }
  historyEdit(projectId: string, version: string, action: "revert" | "restore", expectedHead: string, branch: string, opts?: { allowBackgroundBranch?: boolean; branchId?: string }) {
    return this.post<{ project: Project; change: Change; timeline?: Timeline }>(`/projects/${projectId}/versions/${version}/${action}`, {
      expectedHead,
      branch,
      ...(opts?.branchId && { branchId: opts.branchId }),
      ...(opts?.allowBackgroundBranch && { allowBackgroundBranch: true }),
    });
  }
  /** Put back what applied edits the editor rejected changed, with no model. Refused (409) where the engine can't. */
  rejectEdits(projectId: string, body: { expectedHead: string; branch: string; branchId?: string; threadId: string;
    edits: { changeId: string; spot: number; label: string; range: TimeRange; revised?: boolean; marker?: boolean; at?: number; before?: { version: string; removed: TimeRange } }[] }) {
    return this.post<{ project: Project; change: Change; timeline?: Timeline }>(`/projects/${projectId}/rejected-edits`, body);
  }
  /** Adjust an applied cut's edges directly with no model. Refused (409) where another edit spans the join. */
  adjustCut(projectId: string, body: { expectedHead: string; branch: string; branchId?: string; threadId: string;
    cut: { changeId: string; spot: number; label: string; range: TimeRange; at: number; before: { version: string; removed: TimeRange } };
    removed: TimeRange }) {
    return this.post<{ project: Project; change: Change }>(`/projects/${projectId}/adjusted-cut`, body);
  }
  /** Adjust a non-cut applied edit's start/end edges directly with no model (overlays, captions, zooms, dips, split edits). */
  adjustEdit(projectId: string, body: { expectedHead: string; branch: string; branchId?: string; threadId: string;
    edit: { changeId: string; spot: number; label: string; range: TimeRange; kind?: string };
    nextRange: TimeRange }) {
    return this.post<{ project: Project; change: Change }>(`/projects/${projectId}/adjusted-edit`, body);
  }
  checkout(projectId: string, version: string) {
    return this.post<{ project: Project }>(`/projects/${projectId}/versions/${version}/checkout`);
  }
  otioUrl(projectId: string, version: string) {
    return this.fileUrl(`/projects/${projectId}/versions/${version}/export.otio`);
  }
  srtUrl(projectId: string, version: string, opts?: { trackId?: string; start?: number; end?: number }) {
    return this.captionUrl(projectId, version, "srt", opts);
  }
  vttUrl(projectId: string, version: string, opts?: { trackId?: string; start?: number; end?: number }) {
    return this.captionUrl(projectId, version, "vtt", opts);
  }
  exportCaptions(projectId: string, version: string, format: "srt" | "vtt", opts?: { trackId?: string; start?: number; end?: number }) {
    return this.getText(withQuery(`/projects/${apiPathId(projectId)}/versions/${apiPathId(version)}/export.${format}`, {
      trackId: opts?.trackId,
      start: opts?.start,
      end: opts?.end,
    }));
  }
  private captionUrl(projectId: string, version: string, format: "srt" | "vtt", opts?: { trackId?: string; start?: number; end?: number }) {
    return this.fileUrl(`/projects/${projectId}/versions/${version}/export.${format}`, { trackId: opts?.trackId, start: opts?.start, end: opts?.end });
  }

  // Changes
  submitDialogueCuts(projectId: string, body: DialogueCutsRequest) {
    return this.post<{ changes: Array<Pick<Change, "id" | "state" | "fromVersion" | "toVersion" | "description" | "intent" | "timelineEdits">>;
      /** Staged cuts from the run's previous part that joined this part's review. */
      carriedForward?: number;
      /** Proposed ranges covered by an editor decision on an earlier part. */
      editorDecided?: TimeRange[];
      /** Proposed ranges held in their existing review for an editor call or a revision. */
      heldForReview?: TimeRange[];
      /** Earlier review slots whose footage is already out. Each join is on its named version. */
      alreadyRemoved?: { changeId: string; index: number; version: string; at: number }[];
      /** The requested crossfade on the joins these cuts made. Older engines omit it. */
      joinCrossfades?: JoinCrossfades;
      /** Confident cuts that wait for the editor instead of applying, and why. */
      stagedForEditor?: { cuts: number; why: string };
      /** Cuts whose edges moved onto whole frames: how many, the largest move in seconds, and why. */
      onFrames?: { cuts: number; largestShift: number; why: string };
      /** Staged cuts of an earlier part that left the review because their footage changed. */
      droppedFromReview?: Array<{ changeId: string; version: string; start: number; end: number; why: string }>;
      /** Cuts that took the place of a staged cut held for its join, with other edges, applied as placed by unsureJoins cut. */
      replacedHeldCuts?: Array<{ asked: TimeRange; staged: TimeRange; why: string }>;
      /** Cuts whose edges Scarlet moved a few frames to meet a cut or a join beside them, so no flash plays between. */
      slivers?: Array<{ asked: TimeRange; saved: TimeRange; why: string }>;
      /** Earlier staged cuts Scarlet checked and settled as cuts, never asked about, that went into the video with this save. */
      settledApplied?: { cuts: number; why: string };
      /** The project head after this submission. Older engines omit it. */
      head?: string }>(
      `/projects/${encodeURIComponent(projectId)}/dialogue-cuts`, body);
  }
  /** Flag an applied edit for the editor, as the run that found a doubt about it, or take back this run's doubts about it (`withdraw`). */
  flagEdit(projectId: string, body: FlagEditRequest) {
    type Flagged = { changeId: string; spot: number; label: string; request: string; range: TimeRange; at?: number };
    return this.post<{ flagged: Flagged; version: string; alsoThere?: Flagged[] } | { withdrawn: number; changeId: string; spot: number }>(`/projects/${encodeURIComponent(projectId)}/edit-flags`, body);
  }
  /** One press can cover a whole recording. Finish its writes in order before the next Keep or Undo. */
  private async postKeptEdits(path: string, body: KeepEditsRequest | UnkeepEditsRequest) {
    if (body.edits.length <= KEPT_EDITS_PER_REQUEST) return this.post<void>(path, body);
    for (let i = 0; i < body.edits.length; i += KEPT_EDITS_PER_REQUEST) {
      await this.post<void>(path, { ...body, edits: body.edits.slice(i, i + KEPT_EDITS_PER_REQUEST) });
    }
  }
  /** Record that the editor kept these edits, so the runs of their request hear of it. */
  keepEdits(projectId: string, body: KeepEditsRequest) {
    return this.postKeptEdits(`/projects/${encodeURIComponent(projectId)}/kept-edits`, body);
  }
  /** Take back the editor's Keep of these edits, so they wait on the editor again. */
  unkeepEdits(projectId: string, body: UnkeepEditsRequest) {
    return this.postKeptEdits(`/projects/${encodeURIComponent(projectId)}/kept-edits/undo`, body);
  }
  /** The edits the editor kept in a request (`threadId`), oldest first. */
  keptEdits(projectId: string, threadId: string) {
    return this.get<{ kept: KeptEdit[] }>(`/projects/${encodeURIComponent(projectId)}/kept-edits?thread=${encodeURIComponent(threadId)}`);
  }
  proposeChangeSummary(projectId: string, body: ProposeChangeRequest) {
    // Older engines return the full response when they receive the summary query.
    return this.post<{
      change: Pick<Change, "id" | "state" | "description" | "reason" | "fromVersion" | "toVersion" | "ranges" | "timelineEdits" | "reviewGroup">;
      duration?: number; diffDescription?: string[]; timeline?: Timeline;
      /** Removals inside a selected passage the engine put on whole frames. Older engines omit it. */
      onWholeFrames?: Array<{ asked: [number, number]; removed: [number, number] }>;
      /** The edit met footage another request changed since `fromVersion`, so it wasn't applied. Older engines omit it. */
      notApplied?: { reason: string; currentVersion: string; editorAsked?: string[] };
    }>(`/projects/${projectId}/changes?summary=true`, body);
  }
  changes(projectId: string, state?: string) {
    return this.get<{ changes: Change[] }>(withQuery(`/projects/${projectId}/changes`, { state: state || undefined }));
  }
  changeRecord(changeId: string) {
    return this.withResource("changes", changeId, path => this.get<{ change: Change }>(`${path}?view=record`));
  }
  change(changeId: string) {
    return this.withResource("changes", changeId, path => this.get<{ change: Change; diff: TimelineDiff }>(path));
  }
  cutReview(changeId: string, restoredCuts?: number[]) {
    return this.withResource("changes", changeId, path => this.post<{ review: CutReview | null; draft?: Timeline }>(`${path}/cut-review`, { restoredCuts }));
  }
  cutReviewDraft(changeId: string, restoredCuts: number[], ontoVersion?: string, signal?: AbortSignal) {
    return this.withResource("changes", changeId, path => this.request<{ draft?: Timeline; ontoVersion?: string; removed?: TimeRange[] }>(
      "POST", `${path}/cut-review?view=draft`, { restoredCuts, ontoVersion }, { signal }));
  }
  assessCuts(changeId: string, fromVersion: string, toVersion: string, assessments: Array<Omit<CutAssessment, "provisional" | "askOrder" | "revised"> & { amend?: boolean }>) {
    // A published or revised call keeps its note and decision with the editor, unless Scarlet amends the note of one still waiting.
    return this.withResource("changes", changeId, path => this.post<{ total: number; assessed: number; needsDecision: number;
      heldForEditor?: number[]; editorPreference?: string; heldRevised?: number[]; editorRequest?: string; heldCalls?: number[]; existingCalls?: string;
      amended?: number[]; amendedCalls?: string; sameNote?: number[][]; sameNoteCalls?: string }>(
      `${path}/cut-assessments`, { fromVersion, toVersion, assessments }));
  }
  saveCutChoices(changeId: string, body: CutChoicesRequest) {
    return this.withResource("changes", changeId, path => this.put<{ change: Change }>(`${path}/cut-choices`, body));
  }
  reviseStagedCut(changeId: string, index: number, body: StagedCutRevision) {
    return this.withResource("changes", changeId, path => this.post<{ change: Change; replaced?: string; index?: number; carried?: true }>(`${path}/staged-cuts/${index}`, body));
  }
  approveChange(changeId: string, spots?: number[], restoredCuts?: number[]) {
    return this.post<ApproveResponse>(`/changes/${changeId}/approve`, { spots, restoredCuts });
  }
  rejectChange(changeId: string, reason?: string) {
    return this.post<{ change: Change }>(`/changes/${changeId}/reject`, { reason });
  }
  reopenChange(changeId: string) {
    return this.post<{ change: Change }>(`/changes/${changeId}/reopen`);
  }
  reviseChange(changeId: string, body: ReviseRequest) {
    return this.post<{ change: Change; note: Note; task?: Task }>(`/changes/${changeId}/revise`, body);
  }

  // Notes
  createNote(projectId: string, body: CreateNoteRequest) {
    return this.post<{ note: Note; task?: Task }>(`/projects/${projectId}/notes`, body);
  }
  /** Transcribe a short voice clip (push-to-talk) to text. */
  speechToText(audio: Blob, opts?: { signal?: AbortSignal; elevenLabsConnection?: string }) {
    const fd = new FormData();
    fd.append("audio", audio, `speech${audioExt(audio)}`);
    return this.request<{ text: string }>("POST", withQuery("/speech", { elevenLabsConnection: opts?.elevenLabsConnection }),
      fd, opts?.signal ? { signal: opts.signal } : undefined);
  }
  /** Pre-warm the local dictation runtime while the editor speaks. */
  warmSpeech(opts?: { signal?: AbortSignal }) {
    return this.request<void>("POST", "/speech/warm", undefined, opts?.signal ? { signal: opts.signal } : undefined);
  }
  notes(projectId: string, state?: string) {
    return this.get<{ notes: Note[] }>(withQuery(`/projects/${projectId}/notes`, { state: state || undefined }));
  }
  updateNote(noteId: string, body: UpdateNoteRequest) {
    return this.withResource("notes", noteId, path => this.patch<{ note: Note }>(path, body));
  }
  /** `author` is the agent replying. Left out, the reply is the signed-in person's. */
  replyNote(noteId: string, text: string, author?: Author) {
    return this.withResource("notes", noteId, path => this.post<{ note: Note }>(`${path}/reply`, { text, author }));
  }

  // Renders
  requestRender(projectId: string, body: Partial<RenderRequest>) {
    return this.post<{ render: Render }>(`/projects/${projectId}/renders`, body);
  }
  /** Desktop exports in every project that haven't been saved or released yet. */
  exports() {
    return this.get<{ renders: Render[] }>("/exports");
  }
  releaseRender(renderId: string, owner: string) {
    return this.delete<void>(`/renders/${encodeURIComponent(renderId)}/owners/${encodeURIComponent(owner)}`);
  }
  render(renderId: string, inspectFile = false) {
    return this.withResource("renders", renderId, path => this.get<{ render: Render; fileInfo?: RenderFileInfo }>(`${path}${inspectFile ? "?inspectFile=true" : ""}`));
  }
  renders(projectId: string, q: { kind?: string; version?: string; currentDelivery?: boolean } = {}) {
    return this.get<{ renders: Render[]; currentDeliveryKey?: string | null; fullRenderKeys?: FullRenderKeys }>(withQuery(`/projects/${projectId}/renders`, q));
  }
  renderFileUrl(renderId: string, waitForPlayback = false) {
    return this.fileUrl(`/renders/${renderId}/file`, waitForPlayback ? { wait: "1" } : undefined);
  }
  mediaFileUrl(mediaId: string, proxy = false, audioTrack?: AudioTrackSelection) {
    return this.fileUrl(`/media/${mediaId}/${proxy ? "proxy" : "file"}`,
      proxy && audioTrack !== undefined ? { track: String(audioTrack) } : undefined);
  }
  sourceCache(mediaId: string, prepare = false) {
    const url = `/media/${encodeURIComponent(mediaId)}/playback-cache`;
    return prepare ? this.post<PlaybackCacheStatus>(url, {}) : this.get<PlaybackCacheStatus>(url);
  }
  /** Every video's playback cache in a project. Reading never starts caching. */
  sourceCaches(projectId: string) {
    return this.get<{ caches: SourceCacheStatus[] }>(`/projects/${encodeURIComponent(projectId)}/playback-caches`);
  }
  sourceCacheUrl(mediaId: string, fileKey?: string) {
    return this.fileUrl(`/media/${encodeURIComponent(mediaId)}/playback-cache/file`, fileKey ? { fileKey } : undefined);
  }
  sourcePreviewUrl(mediaId: string, index: number) {
    return this.fileUrl(`/media/${mediaId}/preview/${index}`);
  }

  // Tasks
  createTask(projectId: string, body: CreateTaskRequest) {
    return this.post<{ task: Task; note?: Note }>(`/projects/${projectId}/tasks`, body);
  }
  tasks(projectId: string, state?: string, events?: "conversation") {
    // Not URLSearchParams.size: a WebView older than Safari 17 has none, and the whole query was dropped there.
    return this.get<{ tasks: Task[]; conversation?: Record<string, TaskEvent[]>; handOffs?: Task[] }>(withQuery(`/projects/${projectId}/tasks`, { state: state || undefined, events }));
  }
  task(taskId: string, events: "all" | "conversation" | "none" = "all") {
    return this.withResource("tasks", taskId, path => this.get<{ task: Task; events: TaskEvent[]; checksTaskAttempts?: true; listener?: Listener; watcher?: Listener; imageGenerator?: Listener;
      taskModels?: Array<{ id: string; name: string; description?: string; by: HandOffModel }> }>(path + (events === "all" ? "" : "?events=" + events)));
  }
  waitForTranscription(taskId: string, signal?: AbortSignal) {
    return this.withResource("tasks", taskId, path => this.request<{ task: Task; waited?: boolean }>(
      "GET", path + "?wait=transcript", undefined, { signal },
    ));
  }
  /**
   * Stop a request, or take it out of the queue with `queuedOnly`. `withdrawn`: the editor took the words back (⌘Z), so
   * the check reading them for a rule stops too, even once the request is under way. Stop this edit keeps it.
   */
  cancelTask(taskId: string, queuedOnly = false, withdrawn = false) {
    return this.withResource("tasks", taskId, path => this.post<{ task: Task }>(withQuery(`${path}/cancel`, {
      queuedOnly: queuedOnly ? "1" : undefined, withdrawn: withdrawn ? "1" : undefined,
    })));
  }
  /** Retry or resume a run, on the model the editor has picked now when one is given. */
  retryTask(taskId: string, body: RunChoice = {}) {
    return this.withResource("tasks", taskId, path => this.post<{ task: Task }>(`${path}/retry`, body));
  }
  /** Resume a run that ended without its transcripts once they're ready, or stop waiting to. Returns the resumed run when it starts now. */
  continueWhenReady(taskId: string, on: boolean) {
    return this.withResource("tasks", taskId, path => this.post<{ task: Task; resumed?: Task }>(`${path}/continue-when-ready`, { on }));
  }
  /** Answer Scarlet's question. Files and project media attached to the answer are kept with the request, as its own are. */
  answerTask(taskId: string, text: string, skillIds?: string[], runWith?: RunChoice, options?: AnswerOptions) {
    return this.post<{ task: Task }>(`/tasks/${taskId}/answer`, { ...runWith, text, skillIds, ...options });
  }
  /** Keep a queued request from starting while the editor changes its words, or let it go. Renew it to keep holding. */
  holdForRewording(taskId: string, on: boolean) {
    return this.post<{ task: Task }>(`/tasks/${taskId}/hold`, { on });
  }
  /** Files on their way into the project from another of the editor's computers, which new requests wait for. */
  filesOnTheWay(projectId: string) {
    return this.get<{ files: FilesOnTheWay[] }>(`/projects/${projectId}/files-on-the-way`);
  }
  /** Start a queued request without waiting for the editor's calls on a dialogue pass, or for files on their way. */
  startBeforeCalls(taskId: string) {
    return this.withResource("tasks", taskId, path => this.post<{ task: Task }>(`${path}/start-now`, {}));
  }
  /** Change the words of a request that is still waiting its turn. It keeps its place in the queue. */
  rewordTask(taskId: string, text: string, skillIds?: string[], styleGuideIds?: string[]) {
    return this.withResource("tasks", taskId, path =>
      this.post<{ task: Task }>(`${path}/reword`, { text, skillIds, styleGuideIds } satisfies RewordTaskRequest));
  }

  // Agent hosts
  registerHost(body: { name: string; platform: string; agents: AgentHost["agents"] }) {
    return this.post<{ host: AgentHost }>("/hosts/register", body);
  }
  heartbeat(hostId: string, agents: AgentHost["agents"], running?: string[], signal?: AbortSignal) {
    return this.request<{ cancelled?: string[] }>("POST", `/hosts/${hostId}/heartbeat`, { agents, running }, { signal });
  }
  postTaskEvent(taskId: string, event: TaskEvent, startedAt?: string) {
    return this.withResource("tasks", taskId, path => this.post<Record<string, never>>(path + "/events", { ...event, startedAt }));
  }
  /** Hosts add the CLI session that asked (null: none), so the answer can continue it. `choices` are the short answers the question offers. */
  async postTaskQuestion(taskId: string, startedAt: string | undefined, text: string, signal?: AbortSignal, host?: { sessionId: string | null }, choices?: readonly string[]) {
    const ack = await this.withResource("tasks", taskId, path => this.request<{ waiting?: unknown } | null>("POST", path + "/question", { startedAt, text, ...host, ...(choices?.length && { choices }) }, { signal }));
    if (typeof ack?.waiting !== "boolean") throw new Error("The engine did not acknowledge the question.");
    return { waiting: ack.waiting };
  }
  /**
   * The prompt a host gives its CLI. `fresh` skips resuming the CLI session that asked a question.
   * `timeLimitMinutes` is the cap the host puts on this run, so the prompt can say so. The engine takes a whole number from 1 to 1440.
   */
  /** `shell: false`: the prompt for a run its host relaunched without its harness's shell. */
  taskPrompt(taskId: string, opts: { workDir?: string; fresh?: boolean; timeLimitMinutes?: number; shell?: false } = {}) {
    return this.withResource("tasks", taskId, path => this.get<TaskPrompt>(withQuery(`${path}/prompt`, {
      workDir: opts.workDir || undefined, fresh: opts.fresh ? "1" : undefined, timeLimit: opts.timeLimitMinutes || undefined,
      shell: opts.shell === false ? "0" : undefined,
    })));
  }
  completeTask(taskId: string, body: CompleteTaskRequest) {
    return this.post<{ task: Task }>(`/tasks/${taskId}/complete`, body);
  }
  recordTaskUsage(taskId: string, body: RecordTaskUsageRequest, signal?: AbortSignal) {
    return this.withResource("tasks", taskId, path => this.request<Record<string, never>>("POST", path + "/usage", body, { signal }));
  }
  projectUsage(projectId: string, by: Exclude<UsageGroupBy, "project"> = "thread") {
    return this.get<UsageResponse>(`/projects/${apiPathId(projectId)}/usage?by=${by}`);
  }
  usage(by: UsageGroupBy = "project", options?: { includeRuns?: boolean; report?: boolean }) {
    return this.get<UsageResponse>(withQuery("/usage", {
      by, includeRuns: options?.includeRuns ? "1" : undefined, report: options?.report ? "1" : undefined,
    }));
  }
  hosts() {
    return this.get<{ hosts: AgentHost[] }>("/hosts");
  }
  refreshHostQuota(force = false) {
    return this.post<{ ok: boolean }>("/hosts/quota/refresh", { force });
  }

  // Graphics
  /** Draw a graphic from a page: `options` (GraphicRenderRequest), the page as `html`, and the files it links to as `asset`s. */
  renderGraphic(projectId: string, form: FormData) {
    return this.post<GraphicRenderResponse & { media?: MediaAsset }>(`/projects/${apiPathId(projectId)}/graphics`, form);
  }
  /** Start a graphic render with a bounded wait; returns the finished graphic or a pending job handle if still queued/rendering. */
  startGraphicRender(projectId: string, form: FormData, waitSeconds: number) {
    return this.post<(GraphicRenderResponse & { media?: MediaAsset }) | GraphicRenderPending>(
      withQuery(`/projects/${apiPathId(projectId)}/graphics`, { wait: Math.max(0, Math.round(waitSeconds)) }),
      form,
    );
  }
  /** Wait for a previously queued or running graphic render job to finish. */
  waitGraphicRender(projectId: string, jobId: string, waitSeconds = 0) {
    return this.get<(GraphicRenderResponse & { media?: MediaAsset }) | GraphicRenderPending>(
      withQuery(`/projects/${apiPathId(projectId)}/graphics/jobs/${apiPathId(jobId)}`, { wait: Math.max(0, Math.round(waitSeconds)) }),
    );
  }
  /** A graphic Scarlet drew: its page, where it is, its files, size and timing. */
  graphic(projectId: string, mediaId: string) {
    return this.get<Record<string, unknown>>(`/projects/${apiPathId(projectId)}/graphics/${apiPathId(mediaId)}`);
  }
  saveStyleGuide(projectId: string, body: SaveStyleGuideRequest) {
    return this.put<{ styleGuide: unknown }>(`/projects/${apiPathId(projectId)}/style-guide`, body);
  }
  /** Read an attachment or the style guide: text as text, a picture as itself, a PDF as pictures of its `pages`, or probed audio/video details. */
  readDocument(projectId: string, body: { attachmentId?: string; styleGuide?: boolean; pages?: number[] }) {
    return this.post<{ name: string; path: string; size: number; mime?: string; text?: string; pageCount?: number;
      pages?: Array<{ page: number; jpeg: string }>; image?: { mime: string; data: string };
      media?: { kind: string; duration?: number; width?: number; height?: number; fps?: number; hasAudio?: boolean } }>(`/projects/${apiPathId(projectId)}/documents/read`, body);
  }

  // Attachments: files the editor drops on the message box, which ride on the next request
  /** A file's bytes, as pasted or dropped in a browser, or a path on this machine, as the desktop app's drops give. */
  uploadAttachment(projectId: string, file: Blob | { path: string }, name?: string) {
    const path = `/projects/${apiPathId(projectId)}/attachments`;
    if (!(file instanceof Blob)) return this.post<{ attachment: TaskAttachment }>(path, { path: file.path });
    const fd = new FormData();
    fd.append("file", file, name ?? (typeof File !== "undefined" && file instanceof File ? file.name : "attachment"));
    return this.post<{ attachment: TaskAttachment }>(path, fd);
  }

  // Skills
  skills(q: { projectId?: string; taskId?: string; view?: "prompt" | "assistant" } = {}) {
    return this.get<{ skills: Skill[] }>(withQuery("/skills", q));
  }

  // Transitions: global imported custom video packs shared across all projects
  transitions() {
    return this.get<{ packs: TransitionPack[] }>("/transitions");
  }
  importTransitionPack(file: Blob | { path: string }, opts?: { name?: string; mode?: TransitionPackMode }) {
    if (!(file instanceof Blob)) {
      return this.post<{ pack: TransitionPack }>("/transitions/import", { path: file.path, ...opts });
    }
    const fd = new FormData();
    fd.append("file", file, opts?.name ?? (typeof File !== "undefined" && file instanceof File ? file.name : "transition.mov"));
    if (opts?.name) fd.append("name", opts.name);
    if (opts?.mode) fd.append("mode", opts.mode);
    return this.post<{ pack: TransitionPack }>("/transitions/import", fd);
  }
  deleteTransitionPack(packId: string) {
    return this.delete<Record<string, never>>(`/transitions/${apiPathId(packId)}`);
  }
  // LUTs the editor saved for every project
  luts() {
    return this.get<{ luts: SavedLut[] }>("/luts");
  }
  importLut(file: Blob | { path: string }, name?: string) {
    if (!(file instanceof Blob)) return this.post<{ lut: SavedLut }>("/luts/import", { ...file, ...(name && { name }) });
    const fd = new FormData();
    fd.append("file", file, name ?? (typeof File !== "undefined" && file instanceof File ? file.name : "look.cube"));
    return this.post<{ lut: SavedLut }>("/luts/import", fd);
  }
  deleteLut(lutId: string) {
    return this.delete<Record<string, never>>(`/luts/${apiPathId(lutId)}`);
  }
  transitionPackMediaUrl(packId: string) {
    return this.fileUrl(`/transitions/${apiPathId(packId)}/media`);
  }
  createSkill(body: UpsertSkillRequest) {
    return this.post<{ skill: Skill }>("/skills", body);
  }
  skill(skillId: string) {
    return this.get<{ skill: Skill; versions: SkillVersion[]; edits?: Task[] }>(`/skills/${skillId}`);
  }
  updateSkill(skillId: string, body: Partial<UpsertSkillRequest>) {
    return this.put<{ skill: Skill }>(`/skills/${skillId}`, body);
  }
  editSkillText(skillId: string, body: SkillTextEditRequest) {
    return this.patch<{ skill: Skill }>(`/skills/${apiPathId(skillId)}`, body);
  }
  deleteSkill(skillId: string) {
    return this.delete<Record<string, never>>(`/skills/${skillId}`);
  }
  skillFromChange(changeId: string, name: string, agent?: string) {
    return this.post<{ task: Task }>("/skills/from-change", { changeId, name, agent });
  }

  saveTaskSkill(projectId: string, taskId: string, body: TaskSkillDraft & { changeId: string; hostId: string }) {
    return this.post<{ skill: Skill }>(`/projects/${projectId}/tasks/${taskId}/skill`, body);
  }
  /** Ask an agent to revise the skill as the editor describes. The skill changes when the task saves it. */
  settleSkillConflict(skillId: string, body: SettleSkillConflictRequest) {
    return this.post<{ skill: Skill }>(`/skills/${skillId}/conflict`, body);
  }
  editSkill(skillId: string, body: EditSkillRequest) {
    return this.post<{ task: Task }>(`/skills/${skillId}/edit`, body);
  }
  saveSkillEdit(projectId: string, taskId: string, body: TaskSkillDraft & { skillId: string; hostId: string }) {
    return this.post<{ skill: Skill }>(`/projects/${projectId}/tasks/${taskId}/skill-edit`, body);
  }

  // Editing kits
  kitHistory() {
    return this.get<{ imports: KitImport[] }>("/kits/history");
  }
  undoKitImport(id: string, body: UndoKitImportRequest) {
    return this.post<{ imports: KitImport[] }>(`/kits/history/${encodeURIComponent(id)}/undo`, body);
  }
  kitChoices() {
    return this.get<KitChoices>("/kits/library");
  }
  kitUrl(kit: { name: string; items: string[]; preferences: KitPreference[] }) {
    return this.fileUrl("/kits/export", { name: kit.name, items: kit.items.join(","), preferences: kit.preferences.join(",") });
  }
  inspectKit(path: string) {
    return this.post<KitPlan>("/kits/inspect", { path });
  }
  importKit(body: ImportKitRequest) {
    return this.post<ImportKitResult>("/kits/import", body);
  }

  // Style guides
  styleGuides() {
    return this.get<{ styleGuides: StyleGuideRecord[] }>("/style-guides");
  }
  activeStyleGuides(opts?: { projectId?: string; taskId?: string }) {
    return this.get<{ styleGuides: ActiveStyleGuide[] }>(withQuery("/style-guides/active", opts ?? {}));
  }
  styleGuide(styleGuideId: string) {
    return this.get<{ styleGuide: StyleGuideRecord; edits?: Task[] }>(`/style-guides/${apiPathId(styleGuideId)}`);
  }
  exportStyleGuide(styleGuideId: string) {
    return this.get<{ definition: Record<string, unknown> }>(`/style-guides/${apiPathId(styleGuideId)}/export`);
  }
  createStyleGuide(body: CreateStyleGuideRequest) {
    return this.post<{ styleGuide: StyleGuideRecord }>("/style-guides", body);
  }
  importStyleGuideFile(file: Blob | { path: string }, opts: { styleGuideId?: string; name?: string } = {}) {
    const query = opts.styleGuideId ? `?styleGuideId=${encodeURIComponent(opts.styleGuideId)}` : "";
    const path = `/style-guides/import-file${query}`;
    if (!(file instanceof Blob)) {
      return this.post<{ imported: true; styleGuide: StyleGuideRecord } | { imported: false }>(path, {
        path: file.path,
        ...(opts.styleGuideId && { styleGuideId: opts.styleGuideId }),
      });
    }
    const fd = new FormData();
    fd.append("file", file, opts.name ?? (typeof File !== "undefined" && file instanceof File ? file.name : "style-guide.json"));
    return this.post<{ imported: true; styleGuide: StyleGuideRecord } | { imported: false }>(path, fd);
  }
  updateStyleGuide(styleGuideId: string, body: UpdateStyleGuideRequest) {
    return this.put<{ styleGuide: StyleGuideRecord }>(`/style-guides/${apiPathId(styleGuideId)}`, body);
  }
  deleteStyleGuide(styleGuideId: string) {
    return this.delete<Record<string, never>>(`/style-guides/${apiPathId(styleGuideId)}`);
  }
  editStyleGuide(styleGuideId: string, body: EditStyleGuideRequest) {
    return this.post<{ task: Task }>(`/style-guides/${apiPathId(styleGuideId)}/edit`, body);
  }
  saveTaskStyleGuideEdit(projectId: string, taskId: string, body: TaskStyleGuideDraft & { styleGuideId: string; hostId: string }) {
    return this.post<{ styleGuide: StyleGuideRecord }>(`/projects/${apiPathId(projectId)}/tasks/${apiPathId(taskId)}/style-guide-edit`, body);
  }
  /** Supply bytes, a desktop path, project media or attachment by ID, or a project/library LUT. */
  uploadStyleGuideAsset(styleGuideId: string, file: Blob | { path: string } | { mediaId: string } |
    { projectId: string; attachmentId: string } | { projectId: string; lutFile: string }, name?: string) {
    const path = `/style-guides/${apiPathId(styleGuideId)}/assets`;
    if (!(file instanceof Blob)) {
      const payload = "mediaId" in file ? { mediaId: file.mediaId }
        : "attachmentId" in file ? { projectId: file.projectId, attachmentId: file.attachmentId }
        : "lutFile" in file ? { projectId: file.projectId, lutFile: file.lutFile }
        : { path: file.path };
      return this.post<{ asset: StyleGuideAsset; styleGuide: StyleGuideRecord; duration?: number }>(path, payload);
    }
    const fd = new FormData();
    fd.append("file", file, name ?? (typeof File !== "undefined" && file instanceof File ? file.name : "asset"));
    return this.post<{ asset: StyleGuideAsset; styleGuide: StyleGuideRecord; duration?: number }>(path, fd);
  }
  deleteStyleGuideAsset(styleGuideId: string, assetId: string) {
    return this.delete<{ styleGuide: StyleGuideRecord }>(`/style-guides/${apiPathId(styleGuideId)}/assets/${apiPathId(assetId)}`);
  }
  styleGuideAssetUrl(styleGuideId: string, assetId: string) {
    return this.fileUrl(`/style-guides/${apiPathId(styleGuideId)}/assets/${apiPathId(assetId)}`);
  }
  builtInStyleSoundUrl(soundId: string) {
    const slug = soundId.startsWith("builtin:") ? soundId.slice("builtin:".length) : soundId;
    return this.fileUrl(`/style-guides/sounds/builtin/${apiPathId(slug)}`);
  }
  importStyleGuideSound(projectId: string, body: ImportStyleGuideSoundRequest) {
    return this.post<{
      media: ProjectDetail["project"]["media"][number];
      name: string;
      volumeDb: number;
      volume: number;
      duration?: number;
      usageRule: string;
    }>(`/projects/${apiPathId(projectId)}/media/from-style-sound`, body);
  }
  importStyleGuideMedia(projectId: string, body: ImportStyleGuideMediaRequest) {
    return this.post<{
      media: ProjectDetail["project"]["media"][number];
      name: string;
      graphicKind?: StyleGuideGraphicKind;
      duration?: number;
      width?: number;
      height?: number;
      hasAlpha?: boolean;
      hasAudio?: boolean;
      volumeDb?: number;
      volume?: number;
      placement?: string;
      usageRule: string;
    }>(`/projects/${apiPathId(projectId)}/media/from-style-media`, body);
  }
  styleGuideGraphicThumbnailUrl(styleGuideId: string, graphicId: string, updatedAt?: string) {
    return this.fileUrl(
      `/style-guides/${apiPathId(styleGuideId)}/graphics/${apiPathId(graphicId)}/thumbnail`,
      updatedAt ? { v: updatedAt } : undefined,
    );
  }
  readStyleGuideAsset(styleGuideId: string, assetId: string, pages?: number[]) {
    return this.post<{ name: string; path: string; size: number; mime?: string; text?: string; pageCount?: number;
      pages?: Array<{ page: number; jpeg: string }>; image?: { mime: string; data: string } }>(
      `/style-guides/${apiPathId(styleGuideId)}/assets/${apiPathId(assetId)}/read`,
      pages ? { pages } : {},
    );
  }
  renderStyleGuidePreview(styleGuideId: string, body: StyleGuidePreviewRenderRequest) {
    return this.post<StyleGuidePreviewRenderResponse>(`/style-guides/${apiPathId(styleGuideId)}/preview`, body);
  }
  styleGuidePreviewSource(styleGuideId: string) {
    return this.get<{ html: string; width: number; height: number; updatedAt: string; jpeg?: string }>(`/style-guides/${apiPathId(styleGuideId)}/preview/source`);
  }
  styleGuidePreviewUrl(styleGuideId: string, updatedAt?: string) {
    return this.fileUrl(`/style-guides/${apiPathId(styleGuideId)}/preview`, updatedAt ? { v: updatedAt } : undefined);
  }
  styleGuidePreviewSources() {
    return this.get<{ projects: StyleGuidePreviewSourceProject[] }>("/style-guides/preview-sources");
  }
  setStyleGuidePreviewBackdrop(
    styleGuideId: string,
    input: Blob | SetStyleGuidePreviewBackdropRequest,
    name?: string,
  ) {
    const path = `/style-guides/${apiPathId(styleGuideId)}/preview-backdrop`;
    if (!(input instanceof Blob)) {
      return this.post<{ styleGuide: StyleGuideRecord }>(path, input);
    }
    const fd = new FormData();
    fd.append("file", input, name ?? (typeof File !== "undefined" && input instanceof File ? input.name : "preview"));
    return this.post<{ styleGuide: StyleGuideRecord }>(path, fd);
  }
  clearStyleGuidePreviewBackdrop(styleGuideId: string) {
    return this.delete<{ styleGuide: StyleGuideRecord }>(`/style-guides/${apiPathId(styleGuideId)}/preview-backdrop`);
  }
  styleGuidePreviewBackdropUrl(styleGuideId: string, variant: "video" | "poster" = "poster", updatedAt?: string) {
    return this.fileUrl(
      `/style-guides/${apiPathId(styleGuideId)}/preview-backdrop`,
      { variant, ...(updatedAt && { v: updatedAt }) },
    );
  }
  saveTaskStyleGuidePreviewBackdrop(
    projectId: string,
    taskId: string,
    body: {
      styleGuideId: string;
      hostId: string;
      action: "set" | "clear";
      projectId?: string;
      mediaId?: string;
      assetId?: string;
      time?: number;
      mode?: "video" | "image";
    },
  ) {
    return this.post<{ styleGuide: StyleGuideRecord }>(
      `/projects/${apiPathId(projectId)}/tasks/${apiPathId(taskId)}/style-guide-preview-backdrop`,
      body,
    );
  }

  // Learn mode (study reference videos into a linked @style and /skill)
  learnSessions() {
    return this.get<{ learnSessions: LearnSession[] }>("/learn");
  }
  learnSession(learnId: string) {
    return this.get<{ learnSession: LearnSession; edits?: Task[] }>(`/learn/${apiPathId(learnId)}`);
  }
  createLearnSession(body: CreateLearnSessionRequest = {}) {
    return this.post<{ learnSession: LearnSession }>("/learn", body);
  }
  updateLearnSession(learnId: string, body: UpdateLearnSessionRequest) {
    return this.put<{ learnSession: LearnSession }>(`/learn/${apiPathId(learnId)}`, body);
  }
  deleteLearnSession(learnId: string) {
    return this.delete<Record<string, never>>(`/learn/${apiPathId(learnId)}`);
  }
  uploadLearnVideo(learnId: string, file: Blob | { path: string }, name?: string) {
    const path = `/learn/${apiPathId(learnId)}/videos`;
    if (!(file instanceof Blob)) {
      return this.post<{ video: LearnVideo; learnSession: LearnSession }>(path, { path: file.path });
    }
    const fd = new FormData();
    fd.append("file", file, name ?? (typeof File !== "undefined" && file instanceof File ? file.name : "reference.mp4"));
    return this.post<{ video: LearnVideo; learnSession: LearnSession }>(path, fd);
  }
  addLearnVideoUrl(learnId: string, body: AddLearnVideoUrlRequest) {
    return this.post<{ video: LearnVideo; learnSession: LearnSession }>(`/learn/${apiPathId(learnId)}/videos/url`, body);
  }
  deleteLearnVideo(learnId: string, videoId: string) {
    return this.delete<{ learnSession: LearnSession }>(`/learn/${apiPathId(learnId)}/videos/${apiPathId(videoId)}`);
  }
  learnVideoPosterUrl(learnId: string, videoId: string, updatedAt?: string) {
    return this.fileUrl(
      `/learn/${apiPathId(learnId)}/videos/${apiPathId(videoId)}/poster`,
      updatedAt ? { v: updatedAt } : undefined,
    );
  }
  learnVideoKeyFrameUrl(learnId: string, videoId: string, frameId: string, updatedAt?: string) {
    return this.fileUrl(
      `/learn/${apiPathId(learnId)}/videos/${apiPathId(videoId)}/frames/${apiPathId(frameId)}`,
      updatedAt ? { v: updatedAt } : undefined,
    );
  }
  learnVideoFrameUrl(learnId: string, videoId: string, t: number, width?: number) {
    return this.fileUrl(
      `/learn/${apiPathId(learnId)}/videos/${apiPathId(videoId)}/frame`,
      { t: String(t), ...(width !== undefined && { w: String(width) }) },
    );
  }
  learnVideoClipUrl(learnId: string, videoId: string, from: number, to: number, opts?: { slow?: number; height?: number }) {
    return this.fileUrl(
      `/learn/${apiPathId(learnId)}/videos/${apiPathId(videoId)}/clip`,
      { from: String(from), to: String(to), ...(opts?.slow && { slow: String(opts.slow) }), ...(opts?.height && { h: String(opts.height) }) },
    );
  }
  learnVideoAudioUrl(learnId: string, videoId: string, from: number, to: number) {
    return this.fileUrl(
      `/learn/${apiPathId(learnId)}/videos/${apiPathId(videoId)}/audio`,
      { from: String(from), to: String(to) },
    );
  }
  learnPreviewUrl(learnId: string, updatedAt?: string) {
    return this.fileUrl(`/learn/${apiPathId(learnId)}/preview`, updatedAt ? { v: updatedAt } : undefined);
  }
  learnGraphicThumbnailUrl(learnId: string, graphicId: string, updatedAt?: string) {
    return this.fileUrl(
      `/learn/${apiPathId(learnId)}/graphics/${apiPathId(graphicId)}/thumbnail`,
      updatedAt ? { v: updatedAt } : undefined,
    );
  }
  runLearn(learnId: string, body: RunLearnRequest) {
    return this.post<{ task: Task }>(`/learn/${apiPathId(learnId)}/run`, body);
  }
  saveLearnToLibrary(learnId: string, body: SaveLearnToLibraryRequest = {}) {
    return this.post<{ learnSession: LearnSession; styleGuide: StyleGuideRecord; skill: Skill }>(
      `/learn/${apiPathId(learnId)}/save`,
      body,
    );
  }
  saveTaskLearnDraft(projectId: string, taskId: string, body: TaskLearnDraft & { learnSessionId: string; hostId: string }) {
    return this.post<{ learnSession: LearnSession }>(
      `/projects/${apiPathId(projectId)}/tasks/${apiPathId(taskId)}/learn-draft`,
      body,
    );
  }
  renderLearnPreview(learnId: string, body: LearnPreviewRenderRequest) {
    return this.post<{
      learnSession?: LearnSession;
      preview?: StyleGuideRecord["preview"];
      missingFonts: StyleGuidePreviewRenderResponse["missingFonts"];
      jpeg?: string;
    }>(`/learn/${apiPathId(learnId)}/preview`, body);
  }
  learnWatch(
    projectId: string,
    taskId: string,
    body: { learnSessionId: string; learnVideoId: string; from: number; to: number; slow?: number; question: string; waitMs?: number; again?: boolean },
  ) {
    return this.post<WatchResult>(`/projects/${apiPathId(projectId)}/tasks/${apiPathId(taskId)}/learn-watch`, body);
  }
  learnListen(
    projectId: string,
    taskId: string,
    body: { learnSessionId: string; learnVideoId: string; from: number; to: number; question: string; waitMs?: number; again?: boolean },
  ) {
    return this.post<ListenResult>(`/projects/${apiPathId(projectId)}/tasks/${apiPathId(taskId)}/learn-listen`, body);
  }

  // Learnings: rules picked up from requests, waiting for the editor
  learnings(projectId: string) {
    return this.get<{ learnings: Learning[] }>(`/projects/${projectId}/learnings`);
  }
  suggestLearning(projectId: string, taskId: string, body: SuggestLearningRequest) {
    // What the offer reports beside it: how many rules the request had already offered, and earlier rules for the skill
    // that come from some of the same decisions (`shared` of the `of` this rule cites).
    return this.post<{ learning: Learning; skill: Pick<Skill, "id" | "name">; alsoOffered?: number;
      overlaps?: Array<{ rule: string; state: Learning["state"]; shared: number; of: number }> }>(`/projects/${projectId}/tasks/${taskId}/learnings`, body);
  }
  approveLearning(projectId: string, learningId: string, body: ApproveLearningRequest = {}) {
    return this.post<{ learning: Learning }>(`/projects/${projectId}/learnings/${learningId}/approve`, body);
  }
  reviseLearning(projectId: string, learningId: string, body: ReviseLearningRequest) {
    return this.patch<{ learning: Learning }>(`/projects/${projectId}/learnings/${learningId}`, body);
  }
  declineLearning(projectId: string, learningId: string) {
    return this.post<{ learning: Learning }>(`/projects/${projectId}/learnings/${learningId}/decline`, {});
  }

  // Activity and trash
  activity(projectId: string, q: { before?: string; beforeId?: string; limit?: number; type?: string } = {}) {
    return this.get<{ activity: ActivityEntry[] }>(withQuery(`/projects/${projectId}/activity`, q));
  }
  trash(opts?: { sizes?: boolean }) {
    return this.get<{ projects: TrashedProject[] }>(opts?.sizes ? "/trash?sizes=1" : "/trash");
  }
  restoreProject(projectId: string) {
    return this.post<{ project: Project }>(`/projects/${projectId}/restore`);
  }
  /** What the folder for finishing the edit in another app holds, linked as it will sit at `folder`. */
  handoff(projectId: string, version: string, folder: string, includeProcessedAudio?: boolean, signal?: AbortSignal) {
    return this.request<HandoffResponse>("POST", `/projects/${projectId}/versions/${version}/handoff`,
      { folder, ...(includeProcessedAudio && { includeProcessedAudio }) }, { signal });
  }

  storage() {
    return this.get<StorageResponse>("/storage");
  }
  /** Every file the editor added to their projects on this computer, by project, plus videos from shared folders. */
  libraryMedia() {
    return this.get<LibraryMediaResponse>("/storage/media");
  }
  /** Thumbnail frame for a video in Scarlet's default video folder or an enabled shared folder. */
  folderVideoFrameUrl(videoId: string, w = 160) {
    return this.fileUrl(`/storage/folder-videos/${encodeURIComponent(videoId)}/frame`, { w });
  }
  cleanStorage(selection: StorageCleanup) {
    return this.post<{ projects: number }>("/storage/cleanup", selection);
  }

  // Settings
  localModelStatus() {
    return this.get<LocalModelStatus>("/settings/local-model");
  }
  videoFolders() {
    return this.get<VideoFoldersResponse>("/settings/video-folders");
  }
  // Several cards mount together. Share just that synchronous group of reads, never an
  // answer across turns (e.g. after an import, a reconnect or another window's change).
  private settingsBatch?: ReturnType<ScarletClient["readSettings"]>;
  settings() {
    if (typeof this.tokenSource === "function") return this.readSettings();
    if (this.settingsBatch) return this.settingsBatch;
    const read = this.settingsBatch = this.readSettings();
    queueMicrotask(() => {
      if (this.settingsBatch === read) this.settingsBatch = undefined;
    });
    return read;
  }
  private readSettings() {
    return this.get<{
      settings: ServerSettings;
      transcriptionAvailable?: boolean;
      transcriptionIssue?: string;
      elevenLabsTranscription?: ElevenLabsTranscriptionSetup;
      telemetryUnavailable?: TelemetryUnavailable;
      /** Count of real human editing requests across the library (capped at 3), excluding the pre-seeded sample task. */
      editorRequests?: number;
      /** Pre-seeded sample thread ID, when the built-in sample project exists in this library. */
      sampleThreadId?: string;
    }>("/settings");
  }
  updateSettings(body: Partial<ServerSettings>) {
    this.settingsBatch = undefined;
    return this.patch<{ settings: ServerSettings }>("/settings", body);
  }
  async requestMediaPreferences(projectId: string, body: MediaPreferenceRequest, signal?: AbortSignal) {
    const result = await this.request<{ saved: string[]; settings: MediaPreferenceRequest }>(
      "POST", `/projects/${apiPathId(projectId)}/media-preferences`, body, { signal },
    );
    this.settingsBatch = undefined;
    return result;
  }

  connectElevenLabs() {
    return this.post<ElevenLabsTranscriptionSetup>("/settings/elevenlabs/connect", {});
  }

  disconnectElevenLabs() {
    return this.post<ElevenLabsTranscriptionSetup>("/settings/elevenlabs/disconnect", {});
  }

  // YouTube connection, final-cut chapters & direct upload
  youtubeStatus() {
    return this.get<{ status: YouTubeConnectionStatus }>("/settings/youtube");
  }
  youtubeUpdateConfig(body: YouTubeConfigRequest) {
    return this.put<{ status: YouTubeConnectionStatus }>("/settings/youtube/config", body);
  }
  youtubeConnect() {
    return this.post<{ authUrl: string; status: YouTubeConnectionStatus }>("/settings/youtube/connect", {});
  }
  youtubeCancelConnect() {
    return this.post<{ status: YouTubeConnectionStatus }>("/settings/youtube/cancel", {});
  }
  youtubeDisconnect() {
    return this.post<{ status: YouTubeConnectionStatus; revocationUnconfirmed?: boolean }>("/settings/youtube/disconnect", {});
  }
  youtubeChapters(projectId: string, version?: string, signal?: AbortSignal) {
    return this.request<YouTubeChaptersResponse>(
      "GET",
      withQuery(`/projects/${apiPathId(projectId)}/youtube/chapters`, { version }),
      undefined,
      { signal },
    );
  }
  youtubePublish(projectId: string, body: YouTubePublishRequest) {
    return this.post<{ upload: YouTubeUploadJob }>(`/projects/${apiPathId(projectId)}/youtube/publish`, body);
  }
  youtubeUploads(projectId: string) {
    return this.get<{ uploads: YouTubeUploadJob[] }>(`/projects/${apiPathId(projectId)}/youtube/uploads`);
  }
  youtubeUpload(uploadId: string) {
    return this.get<{ upload: YouTubeUploadJob }>(`/youtube/uploads/${apiPathId(uploadId)}`);
  }
  youtubeCancelUpload(uploadId: string) {
    return this.post<{ upload: YouTubeUploadJob }>(`/youtube/uploads/${apiPathId(uploadId)}/cancel`, {});
  }
}
