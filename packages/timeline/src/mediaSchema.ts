/** Media in a project: the files it uses, where they came from, and their transcripts. */
import { z } from "zod/v3";
import { Id, Seconds } from "./schemaBase.js";

// ---------------------------------------------------------------------------
// Media
// ---------------------------------------------------------------------------

export const MediaKind = z.enum(["video", "audio", "image", "graphic"]);
export type MediaKind = z.infer<typeof MediaKind>;

/** Where a media file lives: managed inside the project's media folder, or left in place on disk. */
export const MediaStorage = z.enum(["library", "linked"]);
export type MediaStorage = z.infer<typeof MediaStorage>;

/** Source previews are independently playable MP4s on this fixed time grid. */
export const SOURCE_PREVIEW_SECONDS = 8;

/**
 * The camera Log curves Scarlet converts to ordinary colour itself (`logConversion.ts` in @scarlet/render), by the names
 * `MediaAsset.color.log` gives them.
 */
export const CONVERTED_LOG_CURVES: readonly string[] = ["S-Log", "S-Log2", "S-Log3", "Apple Log", "V-Log", "C-Log", "C-Log2", "C-Log3",
  "N-Log", "F-Log", "F-Log2", "LogC", "LogC4", "D-Log"];

/** Default short edge for preview renders and source proxies. */
export const DEFAULT_PREVIEW_HEIGHT = 540;

/** Translate the preview setting to a vertical pixel count once, before rendering or looking up a cached file.
 * A portrait recording gets the same pixel budget as its landscape rotation. Bound unusually tall screen recordings. */
export function previewPixelHeight(source: { width?: number; height?: number }, shortEdge = DEFAULT_PREVIEW_HEIGHT): number {
  const { width, height = 720 } = source;
  if (!width || width >= height) return Math.min(height, shortEdge);
  return Math.min(height, 2 * Math.round(shortEdge * Math.min(2, height / width) / 2));
}

/** Who or what produced an asset. */
export const Provenance = z.object({
  /** "human" | "agent" | "scarlet" */
  by: z.enum(["human", "agent", "scarlet"]),
  name: z.string().optional(),
  model: z.string().optional(),
  prompt: z.string().optional(),
  /** Change that introduced the asset, if any. */
  changeId: Id.optional(),
  /** The run that added it, set by the engine from the run's own attempt. */
  taskId: Id.optional(),
  createdAt: z.string().datetime().optional(),
});
export type Provenance = z.infer<typeof Provenance>;

/** The part of a picture in use, as fractions of its width and height. */
export const FrameBox = z.object({
  left: z.number().min(0).max(1), top: z.number().min(0).max(1), right: z.number().min(0).max(1), bottom: z.number().min(0).max(1),
}).refine(b => b.right > b.left && b.bottom > b.top, "right and bottom must be past left and top");
export type FrameBox = z.infer<typeof FrameBox>;

/**
 * Where a picture or clip from outside the project came from, such as an article or a post Scarlet framed as B-roll:
 * the page's address, when it was captured, the page as captured and the part of it in the video.
 */
export const WebSource = z.object({
  url: z.string().trim().max(2048).url().refine(u => /^https?:\/\//i.test(u), "a web address"),
  capturedAt: z.string().datetime().optional(),
  /** The page as captured, an image relative to the project's folder. */
  capture: z.string().optional(),
  /** The part of the capture in the video. */
  region: FrameBox.optional(),
  /** For a clip of a video on the web: the part of that video it is, in its own seconds. */
  clip: z.object({ start: z.number().min(0), end: z.number().min(0) }).optional(),
});
export type WebSource = z.infer<typeof WebSource>;

/** One-based audio stream ordinals confirmed for this particular recording. */
export const DialogueVoiceRoles = z.object({
  me: z.number().int().min(1).max(3), other: z.number().int().min(1).max(3),
}).refine(v => v.me !== v.other, "Choose two different isolated inputs");
export type DialogueVoiceRoles = z.infer<typeof DialogueVoiceRoles>;

/** Metadata for one audio stream inside a media container (`0:a:index`). */
export const AudioStreamInfo = z.object({
  /** Zero-based index among the file's audio streams (`0:a:index`). */
  index: z.number().int().nonnegative(),
  codec: z.string().optional(),
  channels: z.number().int().positive().optional(),
  sampleRate: z.number().int().positive().optional(),
  language: z.string().optional(),
  title: z.string().optional(),
});
export type AudioStreamInfo = z.infer<typeof AudioStreamInfo>;

/** Which audio stream(s) to read from a multi-track recording: a zero-based stream index or `"all"` to mix every track. */
export const AudioTrackSelection = z.union([z.literal("all"), z.number().int().nonnegative()]);
export type AudioTrackSelection = z.infer<typeof AudioTrackSelection>;

export const TranscriptionService = z.enum(["openai", "whispercpp", "elevenlabs"]);

export const MediaAsset = z.object({
  voiceRoles: DialogueVoiceRoles.optional(),
  /** All probed audio streams for recordings with multiple audio tracks (e.g. OBS, podcasts). */
  audioStreams: z.array(AudioStreamInfo).optional(),
  /** Selected audio stream index or `"all"` to mix all streams. Absent means the first audio stream (`0`). */
  audioTrack: AudioTrackSelection.optional(),
  id: Id,
  /** The desktop import that created this asset, retained so retrying that request returns the same file. */
  importId: z.string().uuid().optional(),
  kind: MediaKind,
  /** Human-facing name, usually the original filename. */
  name: z.string(),
  /** When the editor chose a file that then took its time to arrive from another of their computers. */
  chosenAt: z.string().datetime().optional(),
  /** When the file was added to the project: `chosenAt`, else its row's. Never stored with it. */
  addedAt: z.string().datetime().optional(),
  /** Storage key relative to the project's media root, or an absolute path when `storage` is `"linked"`. */
  path: z.string(),
  /** Where the original file lives. Absent or `"library"` means inside the project's media folder; `"linked"` means left in place. */
  storage: MediaStorage.optional(),
  /** Derived at read time (never stored): true when the linked source file cannot currently be found on disk. */
  missing: z.boolean().optional(),
  /** Content hash (sha256 hex) so renders can be cached by content. */
  hash: z.string().optional(),
  fingerprintStamp: z.object({ size: z.number().nonnegative(), mtimeMs: z.number(), ctimeMs: z.number() }).optional(),
  /** Source clock needed to place an independently decoded proxy chunk on an exact frame. */
  previewClock: z.object({ frameRate: z.string(), startPts: z.number(), videoStart: z.number().optional() }).optional(),
  /** MIME type and codecs of the probed original, for the native player's canPlayType check. */
  originalPlaybackType: z.string().optional(),
  previewMode: z.literal("on-demand").optional(),
  duration: Seconds.optional(),
  fps: z.number().positive().optional(),
  width: z.number().int().positive().optional(),
  height: z.number().int().positive().optional(),
  hasAudio: z.boolean().optional(),
  hasAlpha: z.boolean().optional(),
  /**
   * The colour a moving picture's file declares: an HDR transfer, which Scarlet previews tone-mapped
   * to SDR, a camera Log curve it names (converted to ordinary colour when Scarlet knows it), the camera's gamut when
   * its own metadata names it, and its colour tags when they aren't BT.709. `{}` for ordinary SDR. Absent on a file
   * imported before Scarlet read colour, until it is read. `read` is how it was read: 2 includes the camera's own
   * metadata (a Sony camera's XML); absent, an older read, which is read again once.
   */
  color: z.object({
    hdr: z.enum(["hlg", "pq"]).optional(),
    /** HLG from a Samsung phone, whose SDR pictures follow the phone's own screen rather than BT.2408's. */
    sdrLook: z.enum(["samsung"]).optional(),
    log: z.string().optional(),
    gamut: z.string().optional(),
    read: z.number().int().positive().optional(),
    primaries: z.string().optional(),
    transfer: z.string().optional(),
    bitDepth: z.number().int().positive().optional(),
  }).optional(),
  /** Automatic transcription permitted at import, retained across interrupted preparation. */
  transcriptionOnImport: TranscriptionService.optional(),
  /** Provider revision when imported. An older import without it needs a new transcription request. */
  transcriptionRevisionOnImport: z.number().int().nonnegative().optional(),
  transcriptionWorkspaceOnImport: z.string().optional(),
  /** Transcript id for media with speech. */
  transcriptId: Id.optional(),
  /** Last successful transcription, preserved when its words are relabelled or a new attempt fails. */
  lastTranscription: z.object({
    completedAt: z.string().datetime().optional(),
    /** Recorded model name, without local directory paths. */
    model: z.string().optional(),
  }).optional(),
  provenance: Provenance.optional(),
  /** Where it came from on the web, shown on the card of the edit that uses it. */
  source: WebSource.optional(),
  /** A graphic Scarlet drew from a web page: the page it keeps, so a later request can revise it. */
  graphic: z.object({
    /** The page, relative to the project's folder. Files it links to sit beside it. */
    source: z.string(),
    /** The size the page is laid out at, in its own pixels, when Scarlet drew it larger to match the video's resolution. */
    page: z.object({ width: z.number().int().positive(), height: z.number().int().positive() }).optional(),
    /** Requested length in seconds when stored as a lossless still PNG (probe reports no duration for stills). */
    duration: Seconds.optional(),
    /** True when the rendered graphic opaquely covers the full frame once settled (not a transparent overlay on A-cam). */
    fullFrame: z.boolean().optional(),
    /** Largest fraction of the fitted video frame covered by opaque pixels in samples of a partial graphic. */
    opaqueShare: z.number().min(0).max(1).optional(),
    /** True when a graphic starts clear or faint and comes into view over the underlying picture. */
    fadesIn: z.boolean().optional(),
    /** True when a graphic ends transparent or faded out (e.g. CSS/JS exit animation), revealing what sits beneath at its end. */
    fadesOut: z.boolean().optional(),
    /** Saved style guide and graphic entry id when instantiated from a style-guide HTML template. */
    styleGuideId: Id.optional(),
    graphicId: Id.optional(),
    /** Local capture paths to recheck when the page is revised, after placeholders have been filled. */
    sourcePictures: z.array(z.string()).optional(),
    /** A scripted graphic drew the same pixels on every frame. */
    identicalFrames: z.boolean().optional(),
    /** Non-blocking screenshot text-readability warnings measured when the graphic was rendered. */
    readabilityWarnings: z.array(z.string()).optional(),
    /** Source-time intervals (in seconds) where consecutive rendered frames are byte-identical. */
    holds: z.array(z.object({ start: Seconds, end: Seconds })).optional(),
    /** Content hash of resolved page + assets + dimensions + fps + duration, for instant deduplication. */
    renderHash: z.string().optional(),
    /** Earlier builds filled graphics from saved templates. Kept so those projects still open. */
    templateId: Id.optional(),
    fields: z.record(z.string()).optional(),
  }).optional(),
  /** Authenticated user who uploaded or imported the asset. */
  uploadedBy: Id.optional(),
  /** Server-side ingest state. Absent means ready. */
  status: z.enum(["ingesting", "ready", "failed"]).optional(),
  preparation: z.object({
    stage: z.enum(["preview", "waveform", "fingerprint"]),
    fraction: z.number().min(0).max(1),
    remainingSeconds: z.number().nonnegative().optional(),
  }).optional(),
  error: z.string().optional(),
});
export type MediaAsset = z.infer<typeof MediaAsset>;

/** Waveform extraction starts only after the source audio or finished video proxy is playable. */
export function isPlayableMedia(media: MediaAsset): boolean {
  if (media.kind !== "audio" && media.kind !== "video") return false;
  return (media.status === "ingesting" && media.preparation?.stage === "fingerprint") || media.preparation?.stage === "waveform" || media.status === "ready" || (media.status === undefined && !!media.duration);
}

// ---------------------------------------------------------------------------
// Transcripts
// ---------------------------------------------------------------------------

export const TranscriptWord = z.object({
  /** Recording-local voice number established from the audio. */
  detectedSpeaker: z.number().int().positive().optional(),
  /** Input behind a speaker-role annotation in a saved transcript revision. */
  voiceRoleInput: z.number().int().min(1).max(3).optional(),
  /** Attribution to an isolated input stream, separate from speaker identity. */
  audioSource: z.string().optional(),
  text: z.string(),
  start: Seconds,
  end: Seconds,
  confidence: z.number().min(0).max(1).optional(),
  speaker: z.string().optional(),
});
export type TranscriptWord = z.infer<typeof TranscriptWord>;

export const TranscriptSegment = z.object({
  id: Id,
  start: Seconds,
  end: Seconds,
  text: z.string(),
  speaker: z.string().optional(),
  words: z.array(TranscriptWord).default([]),
});
export type TranscriptSegment = z.infer<typeof TranscriptSegment>;

/**
 * A spelling the editor corrected across a transcript: the words that read `find` read `replace`, with their times.
 * Kept on the transcript so a transcription made again, or its words placed again, reads the same.
 * `from`/`to`: the source seconds the fix was limited to.
 */
export const TranscriptWordFix = z.object({
  find: z.string().min(1),
  replace: z.string().min(1),
  from: Seconds.optional(),
  to: Seconds.optional(),
});
export type TranscriptWordFix = z.infer<typeof TranscriptWordFix>;

export const LocalTranscriptionModel = z.enum(["crisperwhisper", "whispercpp", "custom"]);
export type LocalTranscriptionModel = z.infer<typeof LocalTranscriptionModel>;

export const TranscriptAudioEvent = z.object({
  text: z.string(),
  start: Seconds,
  end: Seconds,
});
export type TranscriptAudioEvent = z.infer<typeof TranscriptAudioEvent>;

export const Transcript = z.object({
  /** Whether the provider assigned speaker labels or the editor chose to skip labeling. */
  speakerSource: z.enum(["provider", "disabled"]).optional(),
  /** Timed non-speech sounds, separate from words that can anchor a cut. */
  audioEvents: z.array(TranscriptAudioEvent).optional(),
  speakerAnalysis: z.object({ version: z.number().int().positive(), count: z.number().int().nonnegative() }).optional(),
  /**
   * Present while word alignment is still under way. Words that end before `through` (source seconds) are placed on
   * the recorded audio and won't move; later words keep the provider's estimates, which can be a few hundred
   * milliseconds off. Word order and indices never change. Absent once every time is final.
   */
  aligning: z.object({ through: Seconds }).optional(),
  /** The version of the aligner that placed these word times. Absent on a transcript aligned before versions were kept. */
  alignment: z.number().int().positive().optional(),
  id: Id,
  mediaId: Id,
  language: z.string().optional(),
  provider: z.string().optional(),
  /** Actual local model that produced the words, including when the selected preset used its fallback. */
  localModel: LocalTranscriptionModel.optional(),
  /** Model or adapter recorded when these words were transcribed, retained on speaker revisions. */
  modelLabel: z.string().optional(),
  segments: z.array(TranscriptSegment).default([]),
  /** Spellings the editor corrected, in the order made. A new transcription of the recording applies them again. */
  wordFixes: z.array(TranscriptWordFix).optional(),
  createdAt: z.string().datetime().optional(),
});
export type Transcript = z.infer<typeof Transcript>;
