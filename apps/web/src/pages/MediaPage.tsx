import { requireVideoTools } from "../lib/videoTools";
import { useCallback, useEffect, useMemo, useState } from "react";
import { createPortal } from "react-dom";
import type { SourceCacheStatus } from "@scarlet/shared";
import type { AudioStreamInfo, AudioTrackSelection, MediaAsset } from "@scarlet/timeline";
import { activeDevice, api, errorMessage, IS_DESKTOP, IS_MOCK } from "../lib/client";
import { useFailedPicture } from "../lib/useFailedPicture";
import { failureReason } from "../lib/threads";
import { desktop } from "../lib/desktop";
import { connectors } from "../lib/connectors";
import { DrivePicker, useDriveImportAvailable } from "../components/connectors/DrivePicker";
import { GoogleDriveMark } from "../components/connectors/DriveConnection";
import { ConnectorProgress } from "../components/connectors/ConnectorProgress";
import { canPreviewMedia, isPreparingMedia, MEDIA_FORMAT_HINT, MEDIA_FORMATS } from "../lib/upload";
import { clock, plural } from "../lib/format";
import { notesByFile } from "./simple/NotesMode";
import { isLink } from "../lib/pendingImports";
import { useMediaDragStore } from "../stores/mediaDrag";
import { useProjectStore } from "../stores/project";
import { ResourceWarning } from "../components/media/ResourceWarning";
import { ImportTranscriptionNotice, RetranscribeCorner, TranscriptLine, useImportTranscription } from "../components/media/TranscriptionAction";
import { UploadList, type useUploader } from "../components/media/UploadDropzone";
import { ImportProgress, preparationStep } from "../components/media/ImportProgress";
import { RemoteLibraryModal } from "../components/media/RemoteLibraryVideos";
import { LinkedVideosModal } from "../components/media/LinkedVideos";
import { SendProgress } from "../components/media/SendProgress";
import { useProjectTransfers } from "../components/media/useProjectTransfers";
import { cachedComputer } from "../lib/linkedDevices";
import { peerStatus } from "../lib/deviceScope";
import { WatchedFolders } from "../components/media/WatchedFolders";
import { MediaStatusLine } from "../components/media/MediaStatusLine";
import { cacheLabel, cachePercent, useSourceCaches } from "../components/media/sourceCaches";
import { useMediaProcessing } from "../components/media/useMediaProcessing";
import { ComputerIcon } from "../components/ui/ComputerIcon";
import { PreferenceSelect } from "../components/ui/PreferenceSelect";
import { ConfirmDialog, EmptyState, Icon, InlineError } from "../components/ui/primitives";
import { ReportLink } from "../components/shell/ReportLink";

const AUDIO_WAVE_HEIGHTS = [10, 22, 14, 30, 24, 12, 28, 34, 18, 26, 15, 20, 11];

function Thumb({ m, variant = "card", firstRow = false }: { m: MediaAsset; variant?: "card" | "still"; firstRow?: boolean }) {
  const [failed, setFailed] = useFailedPicture();
  useEffect(() => { setFailed(undefined); }, [m.path, m.missing, setFailed]);
  if (m.missing) {
    return (
      <div className={`media-thumb media-glyph is-missing ${m.kind}`}>
        <Icon name={m.kind === "audio" ? "audio" : m.kind === "video" ? "film" : "image"} size={variant === "still" ? 16 : 22} />
      </div>
    );
  }
  if (m.status === "failed") {
    return (
      <div className={`media-thumb media-glyph is-failed ${m.kind}`}>
        <Icon name={m.kind === "audio" ? "audio" : m.kind === "video" ? "film" : "image"} size={variant === "still" ? 16 : 22} />
      </div>
    );
  }
  if (m.kind === "audio") {
    return (
      <div className="media-thumb media-glyph media-poster-audio audio" aria-hidden="true">
        <div className="media-audio-bars">
          {AUDIO_WAVE_HEIGHTS.map((h, i) => <span key={i} style={{ height: `${h}px` }} />)}
        </div>
      </div>
    );
  }
  if (failed === m.id) {
    return (
      <div className={`media-thumb media-glyph ${m.kind}${isPreparingMedia(m) ? " is-reading" : ""}`}>
        <Icon name={m.kind === "video" ? "film" : "image"} size={variant === "still" ? 16 : 20} />
        {variant === "card" && isPreparingMedia(m) && <span className="media-reading-caption">Reading clip…</span>}
      </div>
    );
  }
  const width = variant === "still" ? 320 : 640;
  return <img src={api.frameUrl(m.id, thumbTime(m), width)} alt="" draggable={false} className="media-thumb object-contain bg-black" loading={firstRow ? "eager" : "lazy"} onError={() => setFailed(m.id)} />;
}

/** The second a thumbnail shows: one second in, or the middle of a shorter clip. A still has only its first frame. */
function thumbTime(m: MediaAsset) {
  return m.duration ? Math.min(1, m.duration / 2) : 0;
}

/**
 * A file still being read, as the first of its row's jobs: the step it is on, then a bar and a percent, as its cache
 * and transcript are. The pause holds the read, and the job then says so in gray with no bar, as they do.
 */
function Reading({ m, paused }: { m: MediaAsset; paused: boolean }) {
  const { text, percent, held } = preparationStep(m, paused);
  if (held) return <MediaStatusLine name={m.name} status={{ text, tone: "idle" }} />;
  return <MediaStatusLine name={m.name} status={{ text: percent ? text : `${text}…`, tone: "busy" }}
    bar={{ label: `Preparation progress for ${m.name}`, fraction: m.preparation?.fraction, percent }} />;
}

/** A video's cache: under way or still to make, with a way to start or retry it. Once ready, it stays tucked away. */
function SourceCache({ cache, name, paused, onCache }: { cache?: SourceCacheStatus; name: string; paused: boolean; onCache(): void }) {
  const label = cacheLabel(cache, paused);
  if (!cache || !label) return null;
  if (cache.state === "ready") return <MediaStatusLine name={name} status={{ text: label.text, tone: "done" }} quiet />;
  const startable = !paused && (cache.state === "failed" || (cache.state === "uncached" && !cache.queued));
  const percent = cachePercent(cache);
  const caching = !paused && cache.state === "caching";
  return <MediaStatusLine name={name} status={caching ? { text: percent ? "Caching" : "Caching…", tone: "busy" } : label}
    bar={caching ? { label: `Caching ${name}`, fraction: cache.progress, percent } : undefined}>
    {startable && <button type="button" className="simple-link" onClick={onCache}>{cache.state === "failed" ? "Retry" : "Cache now"}</button>}
  </MediaStatusLine>;
}

function audioStreamDetail(stream: AudioStreamInfo): string | undefined {
  const parts: string[] = [];
  if (stream.title) parts.push(stream.title);
  else if (stream.language) parts.push(stream.language);
  if (stream.channels === 1) parts.push("mono");
  else if (stream.channels === 2) parts.push("stereo");
  else if (stream.channels) parts.push(`${stream.channels}ch`);
  return parts.length ? parts.join(" · ") : undefined;
}

/** Shown only on recordings with multiple audio tracks (e.g. OBS or multi-mic podcasts). */
function AudioTrackPicker({ media, onError }: { media: MediaAsset; onError(message: string): void }) {
  const streams = media.audioStreams;
  const [busy, setBusy] = useState(false);
  if (!streams || streams.length < 2) return null;
  const value: AudioTrackSelection = media.audioTrack ?? 0;
  const options: Array<{ value: AudioTrackSelection; label: string; detail?: string }> = [
    { value: "all", label: "All tracks (mixed)", detail: `${streams.length} tracks` },
    ...streams.map((s) => ({
      value: s.index,
      label: s.title ? `Track ${s.index + 1} — ${s.title}` : `Track ${s.index + 1}`,
      detail: audioStreamDetail(s),
    })),
  ];
  const change = async (next: AudioTrackSelection) => {
    setBusy(true);
    onError("");
    try {
      await useProjectStore.getState().setMediaAudioTrack(media.id, next);
    } catch (e) {
      onError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="mt-1 flex items-center gap-1.5 text-[11.5px] text-dim" onClick={e => e.stopPropagation()}>
      <span>Audio</span>
      <PreferenceSelect
        compact
        label={`Audio track for ${media.name}`}
        value={value}
        disabled={busy}
        options={options}
        onChange={(next) => void change(next)}
      />
    </div>
  );
}

const KIND_LABEL: Record<MediaAsset["kind"], string> = { video: "Video", audio: "Audio", image: "Image", graphic: "Graphic" };

function isInteractiveTarget(target: EventTarget | null) {
  return target instanceof Element && Boolean(target.closest("button, a, input, select, [role='listbox'], [role='option']"));
}

export function MediaPage({ uploads, openId, headerSlot, inDrawer = false, onPlay }: {
  uploads: ReturnType<typeof useUploader>;
  /** The file open in Notes mode now: its row highlights and says Watching. */
  openId?: string;
  /** Drawer header slot where Add files and Pause/Resume sit beside Close. */
  headerSlot?: HTMLElement | null;
  inDrawer?: boolean;
  onPlay(id: string): void;
}) {
  const current = useProjectStore((s) => s.current);
  // A drive may have been unavailable when the project opened. Check on entry and when the editor comes back.
  useEffect(() => {
    const check = () => { if (!document.hidden) void useProjectStore.getState().recheckMissingMedia(); };
    check();
    window.addEventListener("focus", check);
    document.addEventListener("visibilitychange", check);
    return () => {
      window.removeEventListener("focus", check);
      document.removeEventListener("visibilitychange", check);
    };
  }, [current?.id, current?.loadRevision]);
  // Media leaves out the note that transcription runs on this computer; cloud and unavailable notices stay.
  const importTranscription = useImportTranscription();
  const { available: transcriptionAvailable, notice: importNotice, local, cloud, elevenLabsRecovery } = importTranscription;
  const notice = local ? "" : importNotice;
  const [pickerError, setPickerError] = useState("");
  // The unreadable file the editor is asked about before it is taken out.
  const [removal, setRemoval] = useState<MediaAsset | null>(null);
  const { items, startPaths, localImport, dismiss } = uploads;
  const [picking, setPicking] = useState(false);
  const [remotePickerOpen, setRemotePickerOpen] = useState(false);
  const showDrive = useDriveImportAvailable(current ? activeDevice : null);
  const [drivePickerProject, setDrivePickerProject] = useState<string>();
  const [driveProject, setDriveProject] = useState<string>();
  const driveActive = !!current && driveProject === current.id;
  const reportDriveActivity = useCallback((active: boolean) => setDriveProject(active ? current?.id : undefined), [current?.id]);
  // A file being copied in holds the picker until it is in. A link can download for minutes, and more files can wait behind it.
  const adding = picking || (!!localImport && !isLink(localImport.path));
  const remoteComputer = activeDevice ? { id: activeDevice, ...cachedComputer(activeDevice) } : undefined;
  const { devices, sends } = useProjectTransfers();
  const onlinePeers = useMemo(() => devices?.state === "on"
    ? devices.peers.filter(peer => peer.id !== devices.device.id && peerStatus(peer) === "online")
    : [], [devices]);
  const caches = useSourceCaches();
  const [cacheError, setCacheError] = useState("");
  const [relinkingId, setRelinkingId] = useState<string | null>(null);
  const [relinkError, setRelinkError] = useState("");
  const processing = useMediaProcessing();
  const draggingId = useMediaDragStore(s => s.active?.asset.id);
  const startMediaDrag = useMediaDragStore(s => s.start);
  if (!current) return null;
  const paused = !!current.project.mediaPaused;
  const locateFile = async (m: MediaAsset) => {
    // One line shows the first of these errors, so an older one would stand in front of why this file couldn't be located.
    setPickerError("");
    setCacheError("");
    setRelinkError("");
    setRelinkingId(m.id);
    try {
      const picked = await desktop.pickFile(`Locate ${m.name}`);
      if (!picked) return;
      await useProjectStore.getState().relinkMedia(m.id, picked);
    } catch (e) {
      setRelinkError(errorMessage(e));
    } finally {
      setRelinkingId(null);
    }
  };
  const addFiles = async () => {
    setPickerError("");
    setPicking(true);
    try {
      const paths = await desktop.pickFiles();
      // Local files are queued once handed over, so the picker is free again; a remote send returns as soon as this
      // computer's engine accepts the handoff (HTTP 202), before files start moving.
      if (paths.length) {
        if (activeDevice) await startPaths(paths, { expand: false });
        else void startPaths(paths, { expand: false });
      }
    } catch (e) {
      setPickerError(errorMessage(e));
    } finally {
      setPicking(false);
    }
  };
  const { media } = current;
  const notes = notesByFile(current.notes);
  // Video and sound files are the ones to watch and leave notes on, once they can play.
  const notable = (m: MediaAsset) => (m.kind === "video" || m.kind === "audio") && canPreviewMedia(m) && !m.missing && m.status !== "failed";
  const clips = media.filter(m => m.kind === "video" || m.kind === "audio");
  const stills = media.filter(m => m.kind !== "video" && m.kind !== "audio");

  const processingControl = processing.available ? (
    <div className="media-proc-inline">
      <span className={`media-proc-dot${processing.paused ? " is-paused" : ""}`} aria-hidden="true" />
      <span>{processing.paused ? "Processing paused" : processing.activeCount > 0 ? `Preparing ${plural(processing.activeCount, "file")}` : "Preparing"}</span>
      <button type="button" className={`media-proc-toggle${processing.paused ? " is-resume" : ""} aria-disabled:opacity-60`}
        aria-disabled={processing.busy} title={processing.description} onClick={() => void processing.toggle()}>
        <Icon name={processing.icon} size={11} />{processing.label}
      </button>
    </div>
  ) : null;

  const canBrowse = !!remoteComputer || onlinePeers.length > 0;
  const browseLabel = remoteComputer ? `From ${remoteComputer.name}` : "From another computer…";
  const browseIcon = remoteComputer ? <ComputerIcon device={remoteComputer} size={12} /> : <Icon name="desktop-pc" size={12} />;
  const showHeaderAdd = media.length > 0 || !!localImport || sends.length > 0 || driveActive;
  const driveButton = showDrive && <button type="button" className={`btn-ghost${showHeaderAdd ? " media-header-add" : ""}`} disabled={adding}
    title="Add files from Google Drive" onClick={() => setDrivePickerProject(current.id)}>
    <GoogleDriveMark size={13} /> Google Drive
  </button>;
  const headerControls = (showHeaderAdd || (clips.length === 0 && processing.available)) ? (
    <>
      {clips.length === 0 && processing.available && (
        <button type="button" className="btn-quiet aria-disabled:opacity-60" aria-disabled={processing.busy}
          title={processing.description} onClick={() => void processing.toggle()}>
          <Icon name={processing.icon} size={12} />{processing.label}
        </button>
      )}
      {showHeaderAdd && canBrowse && (
        <button type="button" className="btn-ghost media-header-add media-header-remote" disabled={adding}
          title={remoteComputer ? `Add videos already on ${remoteComputer.name}` : "Add videos from another computer"} onClick={() => setRemotePickerOpen(true)}>
          {browseIcon}<span>{browseLabel}</span>
        </button>
      )}
      {showHeaderAdd && driveButton}
      {(media.length > 0 || driveActive) && <button type="button" className="btn-ghost media-header-add" aria-describedby="media-file-types" disabled={adding} onClick={addFiles}>
        <Icon name="upload" size={12} /> Add files
      </button>}
    </>
  ) : null;

  const renderClipCard = (m: MediaAsset, index: number) => {
    const isOpen = m.id === openId;
    const noteCount = notes?.get(m.id)?.length ?? 0;
    const canOpen = canPreviewMedia(m);
    const canTakeNotes = notable(m);
    const rowClickable = canOpen && !isOpen;
    const failedMessage = `${m.preparation?.stage === "waveform" ? "Couldn’t read the waveform" : "Couldn’t read this file"}${failureReason(m.error) ? `: ${failureReason(m.error)}` : ""}`;
    const failedAbout = `${m.preparation?.stage === "waveform" ? "Couldn’t read the waveform" : "Couldn’t read this file"}${m.error ? `: ${m.error}` : ""}`;
    const durationText = m.duration ? clock(m.duration) : KIND_LABEL[m.kind];
    const draggable = m.status !== "failed";
    const dragging = draggingId === m.id;
    return (
      <li key={m.id}
        data-media-drag-id={draggable ? m.id : undefined}
        className={`media-row media-card${rowClickable ? " is-clickable" : ""}${isOpen ? " is-watching" : ""}${m.missing ? " is-missing" : ""}${m.status === "failed" ? " is-failed" : ""}${dragging ? " is-dragging" : ""}`}
        onPointerDown={draggable ? e => startMediaDrag(current.id, m, e.nativeEvent) : undefined}
        onClick={e => { if (rowClickable && !isInteractiveTarget(e.target)) onPlay(m.id); }}>
        <div className={`media-card-media${m.kind === "video" && !m.missing && m.status !== "failed" ? " has-frame" : ""}`}>
          {canOpen ? (
            <button type="button" className="media-thumb-button" aria-label={`Preview source ${m.name}`}
              title={canTakeNotes ? "Watch and take notes" : "Preview source"} onClick={() => { if (!isOpen) onPlay(m.id); }}>
              <Thumb m={m} variant="card" firstRow={index < 2} />
              {!isOpen && <span className="media-thumb-play"><Icon name="play" size={16} /></span>}
            </button>
          ) : <Thumb m={m} variant="card" firstRow={index < 2} />}

          {m.status === "failed" ? (
            <button type="button" className="edit-card-icon media-remove media-card-remove" aria-label={`Remove ${m.name}`} title="Remove"
              onClick={e => { e.stopPropagation(); setRemoval(m); }}><Icon name="x" size={12} /></button>
          ) : canTakeNotes ? (
            isOpen ? (
              <span className="media-pill-watching media-card-pill" aria-current="true"><Icon name="note" size={11} />Watching</span>
            ) : (
              <button type="button" className="media-open media-card-pill" aria-label={`Take notes on ${m.name}`} title="Watch this file and take notes for Scarlet"
                onClick={e => { e.stopPropagation(); onPlay(m.id); }}><Icon name="note" size={11} />Take notes</button>
            )
          ) : canOpen ? (
            <span className="media-quiet-hint media-card-pill" aria-hidden="true">Preview</span>
          ) : null}

          {m.storage === "linked" && (
            <span className="media-card-linked" title={m.path}>Linked</span>
          )}
          {!m.missing && m.status !== "failed" && (
            <div className="media-card-corner">
              {/* ↻ Re-transcribe sits just before the Transcribed mark, fading in as the card is pointed at or focused. */}
              {/* Its confirmation is drawn inside the card, so a press there mustn't open the file as the card's own does. */}
              <span className="contents" onClick={e => e.stopPropagation()}>
                <RetranscribeCorner asset={m} available={transcriptionAvailable} cloud={cloud} />
              </span>
              <div className="media-meta media-card-dur">
                {/* A file with saved words wears a small captions mark beside its length, named Transcribed on hover. */}
                {m.transcriptId && (
                  <span className="media-card-transcribed" role="img" aria-label="Transcribed" title="Transcribed"><Icon name="captions" size={11} /></span>
                )}
                <span className="media-time">{durationText}</span>
              </div>
            </div>
          )}
        </div>

        <div className="media-file media-card-body">
          <div className="media-name font-medium truncate" title={m.name}>{m.name}</div>
          {m.missing ? (
            <div className="media-card-foot">
              <span className="media-meta text-warn" title={m.path}>File missing</span>
              <button type="button" className="media-locate-btn" disabled={relinkingId === m.id}
                onClick={e => { e.stopPropagation(); void locateFile(m); }}>
                {relinkingId === m.id ? "Locating…" : "Locate file…"}
              </button>
            </div>
          ) : m.status === "failed" ? (
            <div className="media-card-foot">
              <span className="media-meta media-failed-msg" title={failedMessage}>
                <span className="text-bad block truncate">{failedMessage}</span>
              </span>
              <ReportLink className="simple-link shrink-0" about={failedAbout} />
            </div>
          ) : (
            <>
              {noteCount > 0 && (
                <div className="media-card-notes">
                  <span className="media-note-count">{plural(noteCount, "note")}</span>
                </div>
              )}
              <div className="media-jobs" onClick={e => e.stopPropagation()}>
                {isPreparingMedia(m) && <Reading m={m} paused={paused} />}
                <SourceCache cache={caches.caches.get(m.id)} name={m.name} paused={paused}
                  onCache={() => { setCacheError(""); caches.start(m.id).catch(e => setCacheError(errorMessage(e))); }} />
                {/* A file with no audio track has nothing to transcribe. */}
                {m.hasAudio !== false && (
                  <TranscriptLine asset={m} available={transcriptionAvailable} cloud={cloud} elevenLabsRecovery={elevenLabsRecovery} quietDone />
                )}
              </div>
              <AudioTrackPicker media={m} onError={setCacheError} />
            </>
          )}
        </div>
      </li>
    );
  };

  const renderStillTile = (m: MediaAsset) => {
    const canOpen = canPreviewMedia(m);
    const failedMessage = `${m.preparation?.stage === "waveform" ? "Couldn’t read the waveform" : "Couldn’t read this file"}${failureReason(m.error) ? `: ${failureReason(m.error)}` : ""}`;
    const failedAbout = `${m.preparation?.stage === "waveform" ? "Couldn’t read the waveform" : "Couldn’t read this file"}${m.error ? `: ${m.error}` : ""}`;
    const draggable = m.status !== "failed";
    const dragging = draggingId === m.id;
    return (
      <li key={m.id}
        data-media-drag-id={draggable ? m.id : undefined}
        className={`media-row media-image-tile${canOpen ? " is-clickable" : ""}${m.missing ? " is-missing" : ""}${m.status === "failed" ? " is-failed" : ""}${dragging ? " is-dragging" : ""}`}
        onPointerDown={draggable ? e => startMediaDrag(current.id, m, e.nativeEvent) : undefined}
        onClick={e => { if (canOpen && !isInteractiveTarget(e.target)) onPlay(m.id); }}>
        {canOpen ? (
          <button type="button" className="media-thumb-button media-still-thumb" aria-label={`Preview source ${m.name}`}
            title="Preview source" onClick={() => onPlay(m.id)}>
            <Thumb m={m} variant="still" />
            <span className="media-thumb-play"><Icon name="play" size={12} /></span>
          </button>
        ) : <div className="media-still-thumb"><Thumb m={m} variant="still" /></div>}
        <div className="media-file media-still-info">
          <div className="media-name font-medium truncate" title={m.name}>{m.name}</div>
          <div className="media-meta">
            {m.missing ? (
              <span className="text-warn whitespace-nowrap" title={m.path}>File missing</span>
            ) : m.status === "failed" ? (
              <span className="text-bad block w-full truncate" title={failedMessage}>{failedMessage}</span>
            ) : (
              <span className="dot-list">
                <span className="dot-item media-time">{m.width && m.height ? `${m.width}×${m.height}` : KIND_LABEL[m.kind]}</span>
                {m.storage === "linked" && <span className="dot-item text-dim" title={m.path}><span className="dot-sep" aria-hidden="true">·</span>Linked</span>}
              </span>
            )}
          </div>
        </div>
        {m.status === "failed" && (
          <button type="button" className="edit-card-icon media-remove shrink-0" aria-label={`Remove ${m.name}`} title="Remove"
            onClick={e => { e.stopPropagation(); setRemoval(m); }}><Icon name="x" size={12} /></button>
        )}
        {m.missing && (
          <div className="media-still-foot">
            <button type="button" className="media-locate-btn shrink-0" disabled={relinkingId === m.id}
              onClick={e => { e.stopPropagation(); void locateFile(m); }}>
              {relinkingId === m.id ? "Locating…" : "Locate file…"}
            </button>
          </div>
        )}
        {m.status === "failed" && (
          <div className="media-still-foot">
            <ReportLink className="simple-link" about={failedAbout} />
          </div>
        )}
        {!m.missing && isPreparingMedia(m) && (
          <div className="media-jobs media-still-jobs" onClick={e => e.stopPropagation()}>
            <Reading m={m} paused={paused} />
          </div>
        )}
      </li>
    );
  };

  return (
    <div className="media-view">
      {headerSlot && IS_DESKTOP && !IS_MOCK && !activeDevice && (
        <WatchedFolders key={"watch-" + current.id} projectId={current.id} projectName={current.project.name} header={headerSlot}
          compact={showHeaderAdd && canBrowse} notice={notice} />
      )}
      {inDrawer ? (headerSlot && headerControls ? createPortal(headerControls, headerSlot) : null) : (
        headerControls && <div className="mb-2 flex flex-wrap items-center justify-end gap-2">{headerControls}</div>
      )}
      <p id="media-file-types" className="sr-only">{MEDIA_FORMAT_HINT}</p>
      <ResourceWarning />
      {notice && <ImportTranscriptionNotice policy={importTranscription} />}
      {localImport && (
        <div className="card mb-3 px-3 py-2.5">
          <ImportProgress localImport={localImport} />
        </div>
      )}
      {sends.map(send => <div key={`${send.source ?? ""}/${send.id}`} className="card mb-3 px-3 py-2.5"><SendProgress send={send} detailed /></div>)}
      <ConnectorProgress key={current.id} projectId={current.id} device={activeDevice} onActiveChange={reportDriveActivity} />
      <InlineError>{processing.error || pickerError || cacheError || relinkError}</InlineError>
      <UploadList items={items} onDismiss={dismiss} />
      {media.length === 0 ? (
        !showHeaderAdd && <div className="media-empty"><EmptyState icon="upload" title="No media yet" body={`Drop files here (${MEDIA_FORMATS}), or add footage later.`} action={
          <div className="flex flex-wrap items-center justify-center gap-2">
            <button type="button" className="btn-primary" aria-describedby="media-file-types" disabled={adding} onClick={addFiles}>
              <Icon name="upload" /> Choose files
            </button>
            {driveButton}
            {canBrowse && <button type="button" className="btn-ghost" disabled={adding} onClick={() => setRemotePickerOpen(true)}>
              {browseIcon} {browseLabel}
            </button>}
          </div>
        } /></div>
      ) : (
        <div className="media-sections">
          {clips.length > 0 && (
            <section className="media-section">
              <header className="media-section-head">
                <div className="media-section-title"><span>Raw files</span><span className="media-section-count">{clips.length}</span></div>
                {processingControl}
              </header>
              <ul className={`media-grid${clips.length === 1 ? " is-single" : ""}`}>{clips.map(renderClipCard)}</ul>
            </section>
          )}
          {stills.length > 0 && (
            <section className="media-section">
              <header className="media-section-head">
                <div className="media-section-title"><span>Images</span><span className="media-section-count">{stills.length}</span></div>
              </header>
              <ul className="media-images-grid">{stills.map(renderStillTile)}</ul>
            </section>
          )}
        </div>
      )}
      {drivePickerProject === current.id && <DrivePicker device={activeDevice} deviceName={remoteComputer?.name}
        onChoose={async files => {
          if (!activeDevice && !await requireVideoTools()) return false;
          await connectors(activeDevice).importFiles(current.id, files);
        }} onClose={() => setDrivePickerProject(undefined)} />}
      {remotePickerOpen && remoteComputer && (
        <RemoteLibraryModal
          device={remoteComputer}
          client={api}
          project={current.project}
          existingMedia={media}
          onClose={() => setRemotePickerOpen(false)}
        />
      )}
      {remotePickerOpen && !activeDevice && (
        <LinkedVideosModal devices={onlinePeers} projectId={current.id} existingMedia={media} onClose={() => setRemotePickerOpen(false)} />
      )}
      {/* The project's copy is deleted with it, so it asks first, as every press that deletes does. The dialog says why the engine wouldn't. */}
      {removal && <ConfirmDialog open danger onClose={() => setRemoval(null)} title={`Remove “${removal.name}”?`} confirmLabel="Remove"
        body={removal.storage === "linked"
          ? "Scarlet removes this file from the project. Your original file on disk will not be deleted."
          : "Scarlet deletes the project's copy of this file. This cannot be undone."}
        onConfirm={() => useProjectStore.getState().removeMedia(removal.id)} />}
    </div>
  );
}
