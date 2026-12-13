import { cachedComputer, useLocalComputer } from "../../lib/linkedDevices";
import { computerChoice } from "../ui/ComputerIcon";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { fullRenderContext, type RenderRequest } from "@scarlet/shared";
import { captionExportHasCues, captionTracks, handoffAudioTracks, handoffLosses, NO_CAPTION_TRACK, NO_CAPTIONS_IN_RANGE, snapToFrame, timelineDuration, usedMedia, type TimeRange } from "@scarlet/timeline";
import { activeDevice, IS_MOCK } from "../../lib/client";
import { readChoice, rememberChoice } from "../../lib/localChoice";
import { recordCheckpoint } from "../../lib/usageCheckpoints";
import { exportCounting, exportFailureSeen, exportJobKey, exportFile, exportRoute, PICTURE_DONE, useExports, videoExport, type ExportFile, type ExportJob } from "../../lib/exportJobs";
import { clock, fmtBytes, lengthLabel, pct, playbackClock, remainingTimeLabel } from "../../lib/format";
import { useProjectStore, type ProjectData } from "../../stores/project";
import { useUiStore } from "../../stores/ui";
import { useYouTubeStore } from "../../stores/youtube";
import { ActivityProgress, DotList, Icon, InlineError, Modal, Segmented } from "../ui/primitives";
import { PreferenceSelect } from "../ui/PreferenceSelect";
import { ReportLink } from "../shell/ReportLink";
import { SlowProgressReport } from "../shell/SlowProgressReport";
import { ExportInterruptionActions, ExportInterruptionMessage } from "../shell/ExportInterruptions";
import { AspectGlyph, versionDisplayName } from "../shell/VersionSwitcher";
import { ExportedFile } from "./ExportedFile";
import { isYouTubeUploadActive, useYouTubePublish, YouTubePublishFooter, YouTubePublishView } from "./YouTubePublishView";

type ExportTab = "video" | "captions" | "timeline" | "youtube";
function fileTab(format: ExportFile["format"]): ExportTab {
  if (format === "srt" || format === "vtt") return "captions";
  return format === "mp4" ? "video" : "timeline";
}

type CaptionFormat = "srt" | "vtt";
type ExportQuality = RenderRequest["quality"] | "best";

/** While the loaded timeline is behind the project's head, caption export waits for it. */
export const LOADING_LATEST_EDIT = "Loading the latest version of the video before exporting captions…";

const TABS: Array<{ id: ExportTab; label: string }> = [
  { id: "video", label: "Video" },
  { id: "captions", label: "Captions" },
  { id: "timeline", label: "Timeline" },
  { id: "youtube", label: "YouTube" },
];

/** The export's quality levels, smallest first. Original quality encodes in software; High uses the computer's video encoder. */
const QUALITY: Record<ExportQuality, { label: string; hint: string; video720Kbps: number; video4kKbps: number; audioKbps: number }> = {
  preview: {
    label: "Compressed", hint: "A smaller file for sharing a draft. Softer picture.",
    video720Kbps: 1_700, video4kKbps: 3_400, audioKbps: 128,
  },
  delivery: {
    label: "High", hint: "Looks the same as the original, in a smaller file.",
    video720Kbps: 4_200, video4kKbps: 10_000, audioKbps: 256,
  },
  best: {
    label: "Original quality", hint: "Matches the original footage, for re-editing or grading. About the size of the original.",
    video720Kbps: 5_400, video4kKbps: 25_000, audioKbps: 320,
  },
};

// The video rate varies with the footage and encoder. Interpolate between the bundled 720p interview
// and the 4K export measurements in fe7b3f7d3, treating both as 30 fps. Audio has its own fixed target.
function qualityOptions(width: number, height: number, fps: number, seconds: number | undefined) {
  const scale = Math.sqrt(width * height / (1280 * 720));
  const fpsScale = Math.sqrt(fps / 30);
  return (Object.keys(QUALITY) as ExportQuality[]).map(value => {
    const { label, video720Kbps, video4kKbps, audioKbps } = QUALITY[value];
    // At the same aspect ratio, 4K is three times as wide as 720p.
    const videoKbps = scale <= 1 ? video720Kbps * scale : video720Kbps + (video4kKbps - video720Kbps) * (scale - 1) / 2;
    const bytesPerSecond = (videoKbps * fpsScale + audioKbps) * 1000 / 8;
    const detail = seconds ? `≈ ${fmtBytes(Math.round(bytesPerSecond * seconds))}` : "—";
    return { value, label, detail };
  });
}

/** The quality the editor last picked, kept on this computer so every export (in any project) opens on it. */
const QUALITY_KEY = "scarlet.exportQuality";

function savedQuality(): ExportQuality {
  try {
    const saved = localStorage.getItem(QUALITY_KEY);
    if (saved && Object.hasOwn(QUALITY, saved)) return saved as ExportQuality;
  } catch { /* Fall back to the default. */ }
  return "delivery";
}

function saveQuality(quality: ExportQuality) {
  try {
    if (quality === "delivery") localStorage.removeItem(QUALITY_KEY);
    else localStorage.setItem(QUALITY_KEY, quality);
  } catch { /* Keep it for this session. */ }
}

const CAPTION_FORMATS: Array<{ value: CaptionFormat; label: string }> = [
  { value: "srt", label: "SubRip (.srt)" },
  { value: "vtt", label: "WebVTT (.vtt)" },
];

function parseClock(value: string): number {
  if (!/^(?:\d+:)?(?:\d+:)?\d+(?:\.\d+)?$/.test(value.trim())) return NaN;
  const parts = value.trim().split(":").map(Number);
  if (parts.slice(1).some(part => part >= 60)) return NaN;
  return parts.reduce((seconds, part) => seconds * 60 + part, 0);
}

/** Rounded as the render rounds it (to whole pixels, then to even), so the size shown matches the exported file. */
function widthForHeight(width: number, height: number, targetHeight: number): number {
  return Math.round(Math.round(width * targetHeight / height) / 2) * 2;
}

function exportJobSummaryParts(job: ExportJob, width: number, height: number, fps: number): string[] {
  const { file } = job;
  const rangeText = file.video.range ? `${playbackClock(file.video.range.start)} – ${playbackClock(file.video.range.end)}` : undefined;
  if (file.format === "folder") return file.includeProcessedAudio ? ["Timeline folder", "Processed audio (WAV)"] : ["Timeline folder"];
  if (file.format === "srt" || file.format === "vtt") {
    const label = file.format === "srt" ? "SubRip (.srt)" : "WebVTT (.vtt)";
    return rangeText ? [label, rangeText] : [label];
  }
  const h = file.video.exportOptions?.height;
  const dims = h && height > 0 ? `${widthForHeight(width, height, h)} × ${h}` : `${width} × ${height}`;
  const quality: ExportQuality = file.video.exportOptions?.bestQuality ? "best" : file.video.quality ?? "delivery";
  return [dims, `${Number(fps.toFixed(3))} fps`, QUALITY[quality].label, rangeText].filter((v): v is string => !!v);
}

/** The part of `range` inside a video `duration` long, or nothing when it holds none of it. */
function fitRange(range: TimeRange, duration: number): TimeRange | undefined {
  const start = Math.max(0, range.start), end = Math.min(range.end, duration);
  return end > start ? { start, end } : undefined;
}

export function ExportSheet({ hasCut, initialRange, onClose }: { hasCut: boolean; initialRange?: TimeRange; onClose(): void }) {
  const current = useProjectStore(s => s.current);
  // Follow edits within a mix, but require a fresh destination and publishing consent for another mix.
  if (!current) return null;
  const mix = current.project.branchId ?? current.project.branch ?? "main";
  return <ExportForm key={JSON.stringify([current.id, mix])} current={current} hasCut={hasCut} initialRange={initialRange} onClose={onClose} />;
}

function ExportForm({ current, hasCut, initialRange, onClose: closeSheet }: { current: ProjectData; hasCut: boolean; initialRange?: TimeRange; onClose(): void }) {
  const connected = useUiStore(s => s.wsStatus === "open");
  const localDevice = useLocalComputer();
  const { project } = current;
  const jobKey = exportJobKey(current.id);
  const job = useExports(s => s.jobs[jobKey]);
  const busy = job && "cancel" in job ? job : undefined;
  const interrupted = busy?.phase === "interrupted";
  const showingJob = interrupted || busy?.phase === "rendering" || busy?.phase === "saving";
  const { width, height, fps } = busy?.projectSettings ?? project.settings;
  // The video as it is now. An edit applied while the sheet is open is the one exported: the sheet follows it.
  const context = fullRenderContext(project);
  const duration = useMemo(() => current.timeline ? snapToFrame(timelineDuration(current.timeline), fps) : 0, [current.timeline, fps]);
  const previous = busy?.file ?? (job?.phase === "failed" && job.context === context ? job.file : undefined);
  const completed = job?.phase === "done" ? job : undefined;

  // Close the sheet as soon as an export finishes while it is open. Re-opening Export later, or cancelling a new save
  // dialog that restores the previous done result, keeps the sheet open so its last exported file remains reachable.
  const seenDone = useRef(completed);
  const closeRef = useRef(closeSheet);
  closeRef.current = closeSheet;
  useEffect(() => {
    if (completed && completed !== seenDone.current) {
      seenDone.current = completed;
      closeRef.current();
    }
  }, [completed]);

  const uploading = useYouTubeStore(s => !activeDevice && isYouTubeUploadActive(s.uploads[current.id]?.phase));
  const [selectedTab, setTab] = useState<ExportTab>(() => {
    if (!busy && initialRange) return "video";
    if (job && job.phase !== "done") return fileTab(job.file.format);
    return completed?.sidecar ?? "video";
  });
  // Uploads can be restored after the sheet opens. Keep a requested range ready on Video.
  const tab = !busy && uploading ? "youtube" : selectedTab;
  useEffect(() => { if (!busy && uploading) setTab("youtube"); }, [busy, uploading]);
  const isYouTube = tab === "youtube";
  const exported = tab === "video" ? videoExport(job)
    : !isYouTube && job && "otherFiles" in job ? job.otherFiles?.[tab] : undefined;
  const exportedCurrentEdit = exported?.context === context;
  // Reopening to check an active job is not another decision to export. Explicit dismissal is distinct
  // from closing after a successful save, continuing in the background, or cancelling the native chooser.
  const visit = useRef<"progress" | "new" | "open" | "submitted" | "dismissed">(
    busy || uploading ? "progress" : "new");
  useEffect(() => {
    if (visit.current !== "new") return;
    visit.current = "open";
    recordCheckpoint({ event: "export.opened" });
  }, []);
  const youtubeCtrl = useYouTubePublish(current, isYouTube, hasCut, duration, () => {
    visit.current = "submitted";
    recordCheckpoint({ event: "export.started", route: "youtube" });
  });

  // Resolution, audio stems and track IDs belong to a particular project's version family.
  // A retry must keep its original settings even if the editor has since made other choices.
  const scope = `scarlet.export.v1/${activeDevice || "local"}/${current.id}/${project.branchId ?? project.branch ?? "main"}`;
  const [includeProcessedAudio, setIncludeProcessedAudio] = useState(() => previous?.format === "folder"
    ? !!previous.includeProcessedAudio : readChoice(scope + "/audio") === "1");
  const [captionFormat, setCaptionFormat] = useState<CaptionFormat>(
    () => previous?.format === "srt" || previous?.format === "vtt" ? previous.format
      : readChoice("scarlet.captionFormat") === "vtt" ? "vtt" : "srt",
  );
  const format: ExportFile["format"] = tab === "timeline" ? "folder" : tab === "captions" ? captionFormat : "mp4";
  const captions = tab === "captions";
  const onClose = () => {
    if (visit.current === "open" && !busy && !youtubeCtrl.uploading) {
      visit.current = "dismissed";
      recordCheckpoint({ event: "export.dismissed", route: isYouTube ? "youtube" : exportRoute(format) });
    }
    closeSheet();
  };

  const captionTrackChoices = useMemo(() => (current.timeline?.tracks ?? []).filter(t => t.kind === "caption" && !t.hidden), [current.timeline]);
  const [trackId, setTrackId] = useState(() => previous?.trackId ?? readChoice(scope + "/track") ?? "");
  useEffect(() => {
    if (captionTrackChoices.length && !captionTrackChoices.some(t => t.id === trackId)) setTrackId(captionTrackChoices[0]!.id);
  }, [captionTrackChoices, trackId]);

  // A range Scarlet asked for, kept to the video: one that holds none of it leaves the whole video. Until the video's
  // length is known it is shown as asked, and kept to the video once it is.
  const seededRange = !busy && initialRange ? (duration > 0 ? fitRange(initialRange, duration) : initialRange) : previous?.video.range;
  const [customRange, setCustomRange] = useState(!!seededRange);
  const [start, setStart] = useState(() => playbackClock(seededRange?.start ?? 0));
  const [end, setEnd] = useState(() => playbackClock(seededRange?.end ?? duration));
  // Until a range is picked, it starts as the whole video at the length it has now.
  useEffect(() => {
    if (customRange) return;
    setStart(playbackClock(0));
    setEnd(playbackClock(duration));
  }, [duration]); // eslint-disable-line react-hooks/exhaustive-deps
  // Another Open Export pressed while the sheet is open brings its own range, once no export is under way. A sheet
  // opened during an export keeps that export's range, as before.
  const placedRange = useRef(initialRange && (busy || duration > 0) ? initialRange : undefined);
  useEffect(() => {
    if (busy || !initialRange || duration <= 0 || placedRange.current === initialRange) return;
    placedRange.current = initialRange;
    const range = fitRange(initialRange, duration);
    if (!youtubeCtrl.uploading) setTab("video");
    setCustomRange(!!range);
    setStart(playbackClock(range?.start ?? 0));
    setEnd(playbackClock(range?.end ?? duration));
  }, [initialRange, duration, busy, youtubeCtrl.uploading]);

  const [targetHeight, setTargetHeight] = useState(() => previous?.format === "mp4"
    ? previous.video.exportOptions?.height ?? 0 : Number(readChoice(scope + "/height")));
  const host = activeDevice ? cachedComputer(activeDevice) : undefined;
  // A new video stays with its project. A retry keeps the editor's explicit destination.
  const [saveOn, setSaveOn] = useState(() => {
    const attempt = job && job.phase !== "done" ? job.file : undefined;
    return host && (attempt?.format !== "mp4" || attempt.onHost) ? "host" : "here";
  });
  // An export under way (or one that just failed) reopens on its own quality; otherwise the editor's last pick.
  const [quality, setQualityState] = useState<ExportQuality>(() => previous?.video.exportOptions?.bestQuality ? "best" : previous?.video.quality ?? savedQuality());
  const setQuality = (next: ExportQuality) => { setQualityState(next); saveQuality(next); };
  const tabRefs = useRef<Partial<Record<ExportTab, HTMLButtonElement | null>>>({});

  const continueButton = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    if (showingJob) continueButton.current?.focus();
    else tabRefs.current[tab]?.focus();
  }, [showingJob, interrupted, tab]);

  // A percent shows only while it moves.
  const counting = !!busy && exportCounting(busy);
  // Sections an earlier render already encoded start the bar partway. That head start is shown as reused, not as speed.
  const reused = counting && busy.reused && Math.round(busy.reused.progress * 100) >= 1 ? busy.reused : undefined;
  // An export that stopped is explained here, so the menu's mark for it goes once this is open.
  const failed = job?.phase === "failed" && fileTab(job.file.format) === tab;
  useEffect(() => { if (failed) exportFailureSeen(jobKey); }, [failed, jobKey]);

  const shortSide = Math.min(width, height);
  const resolutionOptions = useMemo(() => [
    { value: 0, label: `Project · ${width} × ${height}` },
    ...[2160, 1080, 720, 480].filter(s => s < shortSide).map(s => {
      const value = Math.round(height * s / shortSide / 2) * 2;
      return { value, label: `${widthForHeight(width, height, value)} × ${value}` };
    }),
  ], [width, height, shortSide]);
  const chosenHeight = targetHeight > 0 && resolutionOptions.some(option => option.value === targetHeight) ? targetHeight : 0;
  const outWidth = chosenHeight && height > 0 ? widthForHeight(width, height, chosenHeight) : width;
  const outHeight = chosenHeight || height;

  const range = (tab === "video" || tab === "captions") && customRange
    ? { start: snapToFrame(parseClock(start), fps), end: snapToFrame(parseClock(end), fps) }
    : undefined;
  const invalidRange = range && !(range.start >= 0 && range.end > range.start && range.end <= duration);
  const custom = format === "mp4" && (!!range || !!chosenHeight || quality !== "delivery");
  const level = QUALITY[quality];
  const sampleOnly = IS_MOCK && custom;
  const noVideo = !hasCut || !duration;

  // The track picker reads the loaded timeline, and the export asks for the project's head. Until the two are the
  // same version, a track picked here may not be in the version that would be saved.
  const timelineBehind = captions && current.timeline?.version !== project.head;
  const noCaptionTrack = captions && captionTrackChoices.length === 0;
  // The picker can still hold a trackId after that track is gone; the effect above
  // clears it, but this render must not throw track_not_found first.
  const exportTrackId = captionTrackChoices.some(t => t.id === trackId) ? trackId : undefined;
  const noCaptionsInRange = captions && !noCaptionTrack && !invalidRange && current.timeline
    ? !captionExportHasCues(current.timeline, { trackId: exportTrackId, range })
    : false;

  const handoff = useMemo(() => {
    if (!current.timeline) return undefined;
    // A track choice updates the media list without changing the timeline version.
    const live = { ...project, media: current.media };
    const used = usedMedia(live, current.timeline);
    const sizes = used.map(m => m.fingerprintStamp?.size);
    return {
      bytes: sizes.every(size => size !== undefined) ? sizes.reduce((a, b) => a + b!, 0) : undefined,
      files: used.length,
      hasAudio: !IS_MOCK && handoffAudioTracks(live, current.timeline).length > 0,
      captions: captionTracks(current.timeline).length > 0,
      losses: handoffLosses(live, current.timeline),
    };
  }, [project, current.media, current.timeline]);

  const withAudio = format === "folder" && !!handoff?.hasAudio && includeProcessedAudio;

  // The project supplies the suggested name. A local save lets the editor change it in the system dialog.
  const baseStem = project.name.replace(/[\\/:*?"<>|]+/g, " ").trim() || "Scarlet";
  const versionSuffix = project.branch && project.branch !== "main"
    ? ` — ${versionDisplayName(project.branch).replace(/[\\/:*?"<>|]+/g, " ").trim()}`
    : "";
  const stem = `${baseStem}${versionSuffix}`;
  const onHost = !!host && saveOn === "host" && tab === "video";
  const [editedName, setEditedName] = useState(() => previous?.onHost ? previous.name.replace(/\.mp4$/i, "") : undefined);
  const hostName = editedName ?? stem.slice(0, 156);
  const fileStem = onHost ? hostName.trim().replace(/\.mp4$/i, "").trim() : stem;
  const invalidName = onHost && (!fileStem || /[\\/:*?"<>|\x00-\x1f]/.test(fileStem) || /^\.+$/.test(fileStem));
  const invalid = invalidName || noVideo || invalidRange || sampleOnly || timelineBehind || noCaptionTrack || noCaptionsInRange;

  const submit = () => {
    if (busy || invalid || isYouTube || youtubeCtrl.submitBusy) return;
    visit.current = "submitted";
    const video: ExportFile["video"] = { kind: custom ? "export" : "full", quality: quality === "best" ? "delivery" : quality };
    if (range) video.range = range;
    if (chosenHeight || quality === "best") {
      video.exportOptions = { ...(chosenHeight ? { height: chosenHeight } : {}), ...(quality === "best" ? { bestQuality: true } : {}) };
    }
    const name = format === "folder" ? stem : `${fileStem}.${format}`;
    void exportFile(current, { format, name, video,
      ...(withAudio && { includeProcessedAudio: true }),
      ...(onHost && { onHost: true }),
      ...(captions && exportTrackId ? { trackId: exportTrackId } : {}) });
  };

  const outDuration = range ? (invalidRange ? undefined : range.end - range.start) : duration;
  const footerMeta = (() => {
    if (noVideo || isYouTube) return undefined;
    if (tab === "video") {
      return [`${outWidth} × ${outHeight}`, `${Number(fps.toFixed(3))} fps`, outDuration ? lengthLabel(outDuration) : undefined]
        .filter(Boolean).join(" · ");
    }
    if (tab === "captions") {
      if (noCaptionTrack || timelineBehind) return undefined;
      return [captionFormat.toUpperCase(), outDuration ? lengthLabel(outDuration) : undefined].filter(Boolean).join(" · ");
    }
    if (!handoff) return undefined;
    return ["FCPXML", "OTIO", withAudio ? "WAV" : handoff.bytes !== undefined ? fmtBytes(handoff.bytes) : undefined].filter(Boolean).join(" · ");
  })();

  const retryLabel = failed && job.file.format === format ? "Retry" : "Export";
  const publishing = youtubeCtrl.uploading || youtubeCtrl.submitBusy;
  const tabDisabled = (id: ExportTab) => !!busy || (publishing && id !== "youtube");

  const onTabKeyDown = (event: React.KeyboardEvent, index: number) => {
    if (busy || publishing) return;
    let next: number | undefined;
    if (event.key === "ArrowRight") next = (index + 1) % TABS.length;
    else if (event.key === "ArrowLeft") next = (index - 1 + TABS.length) % TABS.length;
    else if (event.key === "Home") next = 0;
    else if (event.key === "End") next = TABS.length - 1;
    if (next === undefined) return;
    event.preventDefault();
    const target = TABS[next]!.id;
    setTab(target);
  };

  const tabs = !showingJob ? (
    <div className="export-tabs" role="tablist" aria-label="Export destination">
      {TABS.map((item, i) => (
        <button key={item.id} ref={el => { tabRefs.current[item.id] = el; }} type="button" role="tab"
          id={`export-tab-${item.id}`} aria-selected={tab === item.id} aria-controls="export-panel"
          tabIndex={tab === item.id ? 0 : -1} disabled={tabDisabled(item.id)}
          onClick={() => setTab(item.id)} onKeyDown={e => onTabKeyDown(e, i)}>
          {item.label}
        </button>
      ))}
    </div>
  ) : undefined;

  const remaining = counting && busy?.remainingSeconds !== undefined ? remainingTimeLabel(busy.remainingSeconds) : "";
  const progressContent = busy && (
    busy.phase === "saving" ? (busy.file.format === "folder" ? "Saving the folder…" : "Saving file…")
      : busy.file.includeProcessedAudio ? "Preparing audio…"
      : busy.waiting ? "Waiting to start"
      : Math.round(busy.progress * 100) >= PICTURE_DONE ? "Finishing…"
      : <DotList items={[
          `Exporting${busy.context !== context ? " an earlier version" : ""}`,
          counting ? pct(busy.progress) : undefined,
          remaining || undefined,
        ]} />
  );

  const inlineError = !showingJob && !isYouTube && !timelineBehind && (
    invalidName ? "Enter a file name without folder separators or special characters."
      : captions && noCaptionTrack ? ""
      : captions && noCaptionsInRange ? NO_CAPTIONS_IN_RANGE
      : noVideo ? ""
      : invalidRange ? `Enter a range between 0:00 and ${playbackClock(duration)}, at least one frame long.`
      : sampleOnly ? "The isolated demo saves its included MP4. Custom video settings are available in library projects."
      : ""
  );

  const showVersionBanner = (!busy || busy.context === context) && !publishing && ((current.branches?.length ?? 0) > 1 || (!!project.branch && project.branch !== "main"));

  const modalFooter = interrupted ? <ExportInterruptionActions job={busy} onClose={onClose} /> : showingJob ? (
    <>
      {busy.phase === "rendering" && <button type="button" className="btn-quiet" onClick={busy.cancel}>Cancel export</button>}
      <button ref={continueButton} type="button" className="btn-primary" onClick={onClose}>Continue editing</button>
    </>
  ) : isYouTube ? (
    <YouTubePublishFooter ctrl={youtubeCtrl} onClose={onClose} />
  ) : (
    <>
      {footerMeta && <span className="export-footer-meta tnum">{footerMeta}</span>}
      <button type="button" className="btn-ghost" onClick={onClose}>{busy || exportedCurrentEdit ? "Close" : "Cancel"}</button>
      <button type="submit" form="export-working-cut" className="btn-primary" data-log-control="export" disabled={!!busy || !!invalid}>
        {retryLabel}
      </button>
    </>
  );

  return (
    <Modal open title="Export" width={520} onClose={onClose} headerBottom={tabs} footer={modalFooter}>
      {showVersionBanner && (
        <div className="export-mix-bar">
          <span className="shrink-0 inline-flex"><AspectGlyph aspect={project.settings.aspect} size={13} /></span>
          <span className="min-w-0 truncate" title={versionDisplayName(project.branch)}>Mix: <strong className="font-medium text-fg">{versionDisplayName(project.branch)}</strong></span>
          <span className="ml-auto shrink-0 whitespace-nowrap tnum">{project.settings.aspect === "custom" ? "Custom" : project.settings.aspect} · {width}×{height}</span>
        </div>
      )}
      {showingJob ? (
        <div className="export-progress-card">
          <div className="min-w-0">
            <div className="export-progress-file truncate" title={busy.file.name} data-log-private>{busy.file.name}</div>
            <div className="export-progress-meta tnum"><DotList items={exportJobSummaryParts(busy, width, height, fps)} /></div>
            {host && <div className="export-progress-meta truncate" data-log-private>
              {busy.file.onHost ? `${host.name} · Scarlet Exports` : localDevice.name}
            </div>}
          </div>
          {interrupted ? (
            <div className="export-interruption-in-sheet">
              <ExportInterruptionMessage job={busy} inSheet />
              <p className="mt-2 text-xs text-muted">
                {busy.context !== context && "This export is for an earlier version of the video. "}
                Scarlet keeps your settings and reuses any finished sections it can.
              </p>
            </div>
          ) : <>
            <div>
              <ActivityProgress label={`Export progress for ${busy.file.name}`} value={counting ? busy.progress : undefined} reused={reused?.progress}>
                {progressContent}
              </ActivityProgress>
              {counting && <SlowProgressReport progress={`${busy.version}:${busy.progress}`} />}
              {reused && (
                <p className="mt-1.5 flex flex-wrap gap-x-3.5 text-detail text-muted tnum" data-testid="export-reused">
                  <span><span className="activity-progress-swatch" />Reused from an earlier export · {clock(reused.seconds)}</span>
                  <span><span className="activity-progress-swatch is-new" />Exporting now</span>
                </p>
              )}
            </div>
            <p className="text-xs text-muted">Your export continues in the background while you edit.</p>
          </>}
        </div>
      ) : isYouTube ? (
        <div role="tabpanel" id="export-panel" aria-labelledby="export-tab-youtube">
          <YouTubePublishView ctrl={youtubeCtrl} hasCut={hasCut} onClose={onClose} />
        </div>
      ) : (
        <div role="tabpanel" id="export-panel" aria-labelledby={`export-tab-${tab}`}>
          {exported && <section aria-label="Last export">
            <div className="mb-1.5 text-xs font-medium text-muted">Last export</div>
            <div className="export-result">
              <ExportedFile key={exported.path} {...exported} earlier={!exportedCurrentEdit} />
            </div>
          </section>}
          {host && tab === "video" && <div className="export-row mb-3.5">
            <label className="export-row-label" htmlFor="export-device">Save on</label>
            <PreferenceSelect id="export-device" value={saveOn} onChange={setSaveOn}
              title={saveOn === "host" ? `${host.name} · Scarlet Exports` : "Choose a folder on this device"}
              options={[
                { ...computerChoice("host", host, { connected }), detail: "Project computer · Scarlet Exports" },
                { ...computerChoice("here", localDevice, { label: "This device" }), detail: localDevice.name === "This device" ? "Choose a folder" : localDevice.name },
              ]} />
            <span className="col-start-2 min-w-0 text-xs text-muted [overflow-wrap:anywhere]" data-log-private>
              {saveOn === "host" ? "Folder · Scarlet Exports" : localDevice.name === "This device"
                ? "Choose a folder when you export" : `Choose a folder on ${localDevice.name}`}
            </span>
          </div>}
          {onHost && !noVideo && <div className="export-row mb-3.5">
            <label className="export-row-label" htmlFor="export-name">File name</label>
            <div className="flex min-w-0 items-center gap-1.5">
              <input id="export-name" form="export-working-cut" className="field min-w-0" maxLength={156}
                value={hostName} disabled={!!busy} aria-invalid={invalidName} data-log-private
                onChange={event => setEditedName(event.target.value)} />
              {!/\.mp4$/i.test(hostName.trim()) && <span className="text-xs text-muted">.mp4</span>}
            </div>
          </div>}
          {host && tab !== "video" && <p className="mb-3 text-xs text-muted [overflow-wrap:anywhere]" data-log-private>
            {captions ? "Save captions" : "Save the timeline and footage"} on {localDevice.name === "This device" ? "this device" : localDevice.name}. Choose a folder when you export.
          </p>}
          <form id="export-working-cut" onSubmit={event => { event.preventDefault(); submit(); }}>
            <fieldset disabled={!!busy} className="min-w-0">
              {tab === "video" && (
                noVideo ? (
                  <div className="export-empty" role="status">
                    <Icon name="film" size={16} />
                    <span>There’s no video to export yet.</span>
                  </div>
                ) : (
                  <div className="export-section">
                    <div>
                      <div className="export-row-label mb-2">Quality</div>
                      <Segmented id="export-quality" label="Quality" disabled={!!busy} value={quality} onChange={setQuality}
                        options={qualityOptions(outWidth, outHeight, fps, outDuration)} />
                      <p className="mt-1.5 text-description text-muted">{level.hint}</p>
                    </div>
                    <div className="export-divider export-section">
                      <div className="export-row">
                        <label className="export-row-label" htmlFor="export-resolution">Resolution</label>
                        <PreferenceSelect id="export-resolution" value={chosenHeight} onChange={next => {
                          setTargetHeight(next);
                          rememberChoice(scope + "/height", next ? String(next) : null);
                        }} options={resolutionOptions} />
                      </div>
                      <RangeRow customRange={customRange} onCustomChange={setCustomRange} start={start} end={end}
                        onStartChange={setStart} onEndChange={setEnd} disabled={!!busy} />
                    </div>
                  </div>
                )
              )}
              {tab === "captions" && (
                !timelineBehind && noCaptionTrack ? (
                  <div className="export-empty" role="status">
                    <Icon name="captions" size={16} />
                    <span>{NO_CAPTION_TRACK}</span>
                  </div>
                ) : (
                  <div className="export-section">
                    <div className="export-row">
                      <span className="export-row-label">Format</span>
                      <Segmented id="export-caption-format" label="Caption format" disabled={!!busy}
                        value={captionFormat} onChange={next => {
                          setCaptionFormat(next);
                          rememberChoice("scarlet.captionFormat", next === "srt" ? null : next);
                        }} options={CAPTION_FORMATS} />
                    </div>
                    {captionTrackChoices.length > 1 && (
                      <div className="export-row">
                        <label className="export-row-label" htmlFor="export-track">Track</label>
                        <PreferenceSelect id="export-track" value={trackId} onChange={next => {
                          setTrackId(next);
                          rememberChoice(scope + "/track", next);
                        }}
                          options={captionTrackChoices.map(track => ({ value: track.id, label: track.name }))} />
                      </div>
                    )}
                    <RangeRow customRange={customRange} onCustomChange={setCustomRange} start={start} end={end}
                      onStartChange={setStart} onEndChange={setEnd} disabled={!!busy} />
                  </div>
                )
              )}
              {tab === "timeline" && (
                noVideo ? (
                  <div className="export-empty" role="status">
                    <Icon name="film" size={16} />
                    <span>There’s no video to export yet.</span>
                  </div>
                ) : (
                  <HandoffSummary summary={handoff} audio={withAudio} onAudioChange={next => {
                    setIncludeProcessedAudio(next);
                    rememberChoice(scope + "/audio", next ? "1" : null);
                  }} />
                )
              )}
            </fieldset>
          </form>
          {timelineBehind && <p className="mt-3 text-xs text-muted" role="status">{LOADING_LATEST_EDIT}</p>}
          {busy?.phase === "choosing" && <p className="mt-3 text-xs text-muted" role="status">Choose a location…</p>}
          {inlineError && <div className="mt-2.5"><InlineError>{inlineError}</InlineError></div>}
          {failed && <div className="mt-2.5"><InlineError><span data-log-private>{job.error}</span></InlineError></div>}
          {failed && <ReportLink className="btn-quiet mt-1 -ml-3" label="Report this problem" about={`Export failed${job.reported ? `: ${job.reported}` : ""}`} />}
        </div>
      )}
    </Modal>
  );
}

function RangeRow({ customRange, onCustomChange, start, end, onStartChange, onEndChange, disabled }: {
  customRange: boolean; onCustomChange(custom: boolean): void;
  start: string; end: string; onStartChange(value: string): void; onEndChange(value: string): void;
  disabled?: boolean;
}) {
  return (
    <div className="export-row">
      <span className="export-row-label">Range</span>
      <Segmented id="export-range" label="Range" disabled={disabled} value={customRange ? "custom" : "whole"}
        onChange={value => onCustomChange(value === "custom")}
        options={[{ value: "whole", label: "Whole video" }, { value: "custom", label: "Custom" }]} />
      {customRange && (
        <div className="export-range-inputs">
          <div className="export-range-field">
            <label htmlFor="export-start">From</label>
            <input className="field tnum" id="export-start" value={start} onChange={e => onStartChange(e.target.value)} />
          </div>
          <div className="export-range-field">
            <label htmlFor="export-end">To</label>
            <input className="field tnum" id="export-end" value={end} onChange={e => onEndChange(e.target.value)} />
          </div>
        </div>
      )}
    </div>
  );
}

const SHOWN_LOSSES = 4;

/** What the folder holds and what another app won't show as Scarlet does. */
function HandoffSummary({ summary, audio, onAudioChange }: {
  summary?: { bytes?: number; files: number; hasAudio: boolean; captions: boolean; losses: Array<{ at?: number; what: string }> };
  audio: boolean;
  onAudioChange: (enabled: boolean) => void;
}) {
  if (!summary) return null;
  const { losses } = summary;
  return (
    <div className="export-section text-[12.5px] leading-relaxed">
      <p className="text-muted text-pretty">A folder for finishing the video in DaVinci Resolve, Final Cut Pro or Premiere Pro.</p>
      <ul className="list-disc space-y-1 pl-4 text-fg">
        <li>The timeline: cuts, tracks, zooms, volume, fades, markers and graphics</li>
        <li>A copy of the footage{summary.files ? <span className="text-muted whitespace-nowrap"> · {summary.files} {summary.files === 1 ? "file" : "files"}{summary.bytes !== undefined ? `, ${fmtBytes(summary.bytes)}` : ""}</span> : null}</li>
        {summary.captions && <li>The captions, as a SubRip file</li>}
        <li>A Read me with how to open it in each app</li>
      </ul>
      {summary.hasAudio && (
        <details className="export-divider">
          <summary className="cursor-pointer text-fg">Audio options{audio && <span className="text-muted"> · WAV included</span>}</summary>
          <label className="mt-2 flex cursor-pointer items-center gap-2 text-fg">
            <input id="export-processed-audio" type="checkbox" checked={audio}
              onChange={event => onAudioChange(event.currentTarget.checked)} aria-describedby="export-audio-description" />
            Include processed audio
          </label>
          <p id="export-audio-description" className="mt-1 pl-5 text-muted text-pretty">
            Save the final mix and each audible track as separate WAV files, all starting at the beginning of the timeline.
          </p>
        </details>
      )}
      {losses.length > 0 && (
        <div className="export-divider">
          <p className="mb-1.5 text-[12px] font-medium text-warn">{audio ? "Doesn’t carry over as editable settings" : "Doesn’t carry over"}</p>
          <ul className="list-disc space-y-1 pl-4 text-muted">
            {losses.slice(0, SHOWN_LOSSES).map((loss, i) => (
              <li key={i}>{loss.at !== undefined && <span className="tnum text-dim">{clock(loss.at)} </span>}{loss.what}</li>
            ))}
            {losses.length > SHOWN_LOSSES && <li className="text-dim">{losses.length - SHOWN_LOSSES} more, listed in the Read me</li>}
          </ul>
        </div>
      )}
    </div>
  );
}
