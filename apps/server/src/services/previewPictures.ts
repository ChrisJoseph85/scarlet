import { stat } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { graphicFileStamp, heardAudio, heardAudioKey, mediaFilePath, probeMedia, proxyCheckpoint, toneMapRevision } from "@scarlet/render";
import {
  previewPixelHeight,
  sha256,
  SOURCE_PREVIEW_SECONDS,
  type MediaAsset,
  type TimeRange,
} from "@scarlet/timeline";

async function sourceStamp(file: string, asset: MediaAsset) {
  const stats = await stat(file).catch(() => undefined);
  const graphic = asset.kind === "graphic" ? graphicFileStamp(file, asset, stats) : undefined;
  const info = graphic ?? stats;
  const stamp = graphic?.localArchiveKey ?? (info ? JSON.stringify([info.size, info.mtimeMs, info.ctimeMs]) : "");
  return { stamp, missingMovie: !stats && asset.kind === "graphic" };
}

/** Early imports stay local to this exact file. Only a verified source may publish under its hash. */
export async function previewIdentity(mediaRoot: string, asset: MediaAsset) {
  const file = mediaFilePath(mediaRoot, asset), { stamp, missingMovie } = await sourceStamp(file, asset);
  const recorded = asset.fingerprintStamp;
  const verified = recorded && stamp === JSON.stringify([recorded.size, recorded.mtimeMs, recorded.ctimeMs]);
  const local = sha256(JSON.stringify([asset.id, asset.path, stamp]));
  const shared = verified && asset.hash ? sha256(asset.hash) : undefined;
  // Old range encodes can contain a duplicate even when their duration and reported rate match.
  // Long recordings without a verified steady clock may contain VFR checkpoints with millisecond-rounded frame offsets.
  // An HDR source's preview is tone-mapped to SDR. One made before that, or by another tone-mapping, isn't its preview.
  // A preview plays the track the editor chose, or every track mixed: one of another track isn't its preview. The first
  // track's previews keep the names they always had.
  const heard = heardAudioKey(heardAudio(asset));
  const clock = (asset.kind === "video" && (asset.duration ?? 0) > 30 && !asset.previewClock ? "proxy-clock-v3:" : "proxy-clock-v2:") +
    (asset.color?.hdr ? `sdr-v${toneMapRevision(asset.color.hdr)}${asset.color.sdrLook ? "-" + asset.color.sdrLook : ""}:` : "") + (heard === null ? "" : `audio-${heard}:`);
  return { file, missingMovie, local: sha256(clock + local), shared: shared && sha256(clock + shared),
    legacyKeys: asset.color?.hdr || heard !== null ? [] : shared ? [shared, local] : [local], present: !!stamp, async check() {
    if ((await sourceStamp(file, asset)).stamp !== stamp) throw new Error("Source changed while preparing its preview.");
  } };
}

/** Smallest usable proxy first. The original unsuffixed files were capped at 720p. */
export function fullProxyVariants(root: string, keys: string[], sourceHeight?: number, width?: number, ext: ".mp4" | ".mov" = ".mp4") {
  const legacyMax = Math.max(2, 2 * Math.floor(Math.min(720, sourceHeight ?? 720) / 2));
  const heights = new Set([360, 480, 540, 720].map(edge =>
    Math.max(2, 2 * Math.floor(previewPixelHeight({ width, height: sourceHeight }, edge) / 2))));
  return [...heights].flatMap(height => {
    const suffix = height === legacyMax ? "" : `-${height}`;
    return keys.map(key => ({ height, suffix, file: join(root, `cached-${key}${suffix}${ext}`) }));
  });
}

export const sourceCheckpointDir = (root: string, local: string, suffix: string) => join(root, "parts-v1-" + local + suffix);

/** FFmpeg seeks relative to the container. A fractional-rate chunk's first
 * picture can be one frame later than the start of its audio. */
async function clockedPicture(mediaRoot: string, asset: MediaAsset, file: string, chunk: { start: number; through?: number } | undefined, minimumHeight: number, signal?: AbortSignal, legacyFull = false) {
  if (!asset.fps) return;
  try {
    const [source, proxy] = await Promise.all([probeMedia(mediaFilePath(mediaRoot, asset), { signal, imported: asset }), probeMedia(file, { signal })]);
    if (Boolean(source.hasAlpha) !== Boolean(proxy.hasAlpha) || (source.hasAlpha && asset.kind !== "graphic") ||
        source.videoStreamCount !== 1 || source.videoStart === undefined || Math.abs(source.fps - asset.fps) > 1e-6) return;
    const expectedStart = chunk ? 0 : source.videoStart;
    if (proxy.videoStart === undefined || Math.abs(proxy.videoStart - expectedStart) > 1 / source.fps + 1e-6) return;
    if (proxy.height < minimumHeight || source.width !== asset.width || source.height !== asset.height ||
        Math.abs(source.width * proxy.height / source.height - proxy.width) > 2) return;
    const steady = !!source.previewClock && !!proxy.previewClock && Math.abs(source.fps - proxy.fps) <= 1e-6;
    if (chunk) {
      if (!steady || source.previewClock!.startPts !== 0 || source.videoStart !== 0) return;
      // A short but readable part can otherwise produce a clip whose sound outlasts its picture.
      if (chunk.through !== undefined && chunk.start + (proxy.videoDuration ?? proxy.duration) + 1e-6 < chunk.through) return;
    } else if (legacyFull) {
      if (!steady) return;
      // Padding can replace the last picture and leave the count unchanged. A one-to-one
      // encode keeps the source origin or rounds it to the nearest encoder frame tick.
      const roundedStart = Math.round(expectedStart * source.fps) / source.fps;
      const originError = Math.min(Math.abs(proxy.videoStart - expectedStart), Math.abs(proxy.videoStart - roundedStart));
      // The MP4 movie edit list can quantize that origin to milliseconds.
      if (!source.videoFrameCount || source.videoFrameCount !== proxy.videoFrameCount || originError > 0.001001) return;
    } else if (!steady) {
      // A complete current-format preview copy (`proxy-clock-v2` / `v3`) preserves each frame's own timestamp
      // (`-fps_mode:v passthrough`), even when a recording's frame rate drifts slightly (OBS, phones, screen
      // captures) so `previewClock` isn't set or `avg_frame_rate` differs by a few microseconds. Confirm it spans
      // the whole recording before reusing it for previews and frames.
      const length = (probe: typeof source) => probe.videoDuration ?? probe.duration;
      if (Math.abs(length(proxy) - length(source)) > 2 / source.fps + 1e-6) return;
      if (source.videoFrameCount && proxy.videoFrameCount && Math.abs(source.videoFrameCount - proxy.videoFrameCount) > 2) return;
    }
    return { file, start: (chunk?.start ?? source.videoStart) - proxy.videoStart };
  } catch { signal?.throwIfAborted(); return; }
}

function alignedClock(asset: MediaAsset) {
  const rate = asset.previewClock?.frameRate?.split("/").map(Number);
  return !!asset.fps && !!rate?.[0] && !!rate[1] && Math.abs(rate[0] / rate[1] - asset.fps) <= 1e-6 && asset.previewClock?.startPts === 0;
}

/** Only one complete checkpoint on the recording's picture clock may supply a requested range. */
async function checkpointPicture(mediaRoot: string, asset: MediaAsset, local: string, minimumHeight: number, range: TimeRange, signal?: AbortSignal) {
  if (!asset.fps || !asset.duration || asset.duration <= 30) return;
  const root = join(dirname(mediaRoot), "proxies");
  for (const { height, suffix } of fullProxyVariants(root, [local], asset.height, asset.width)) {
    if (height < minimumHeight) continue;
    const part = await proxyCheckpoint(sourceCheckpointDir(root, local, suffix), height, asset.fps, range.start, range.end);
    if (!part) continue;
    const picture = await clockedPicture(mediaRoot, asset, part.file, { start: part.start, through: range.end }, minimumHeight, signal);
    if (picture) return picture;
  }
}

/** Reuse an older complete encode only when its picture clock and frame count still match. */
export async function legacyFullPicture(mediaRoot: string, asset: MediaAsset, keys: string[], minimumHeight: number, signal?: AbortSignal, fileKey?: string, knownFiles?: ReadonlySet<string>) {
  const root = join(dirname(mediaRoot), "proxies");
  for (const { file, height } of fullProxyVariants(root, keys, asset.height, asset.width)) {
    if (height < minimumHeight || (fileKey !== undefined && basename(file) !== fileKey)) continue;
    if (knownFiles && !knownFiles.has(basename(file))) continue;
    if (!(await stat(file).catch(() => undefined))?.size) continue;
    const picture = await clockedPicture(mediaRoot, asset, file, undefined, minimumHeight, signal, true);
    if (picture) return picture;
  }
}

/**
 * A recording's whole preview copy, for a reading that takes pictures by their time: what is on screen a few times a
 * second, not which frame it is. The copy keeps each picture's own timestamp (`-fps_mode passthrough`), so the picture
 * at a second of it is the one at that second of the original, whether or not the recording's frame rate is steady.
 * A caller that supplies a bounded picture range can also use a finished checkpoint on a verified steady clock.
 * Callers that need the whole recording or its sound leave the range out.
 */
export async function previewCopyByTime(mediaRoot: string, asset: MediaAsset, minimumHeight: number, signal?: AbortSignal, range?: TimeRange) {
  if (asset.hasAlpha !== false || !asset.fps || !asset.height) return;
  const { local, shared, present } = await previewIdentity(mediaRoot, asset);
  if (!present || (asset.fingerprintStamp && !shared)) return;
  const root = join(dirname(mediaRoot), "proxies"), frame = 1 / asset.fps;
  for (const { file, height } of fullProxyVariants(root, shared ? [shared, local] : [local], asset.height, asset.width)) {
    if (height < minimumHeight || !(await stat(file).catch(() => null))?.size) continue;
    try {
      const [source, proxy] = await Promise.all([probeMedia(mediaFilePath(mediaRoot, asset), { signal, imported: asset }), probeMedia(file, { signal })]);
      if (source.hasAlpha || source.videoStreamCount !== 1 || source.videoStart === undefined || proxy.videoStart === undefined) continue;
      if (proxy.height < minimumHeight || Math.abs(source.width * proxy.height / source.height - proxy.width) > 2) continue;
      const length = (probe: typeof source) => probe.videoDuration ?? probe.duration;
      if (Math.abs(proxy.videoStart - source.videoStart) > frame + 1e-6 || Math.abs(length(proxy) - length(source)) > 2 * frame + 1e-6) continue;
      if (source.videoFrameCount && proxy.videoFrameCount && Math.abs(source.videoFrameCount - proxy.videoFrameCount) > 2) continue;
      return { file, start: source.videoStart - proxy.videoStart };
    } catch { signal?.throwIfAborted(); }
  }
  if (range && alignedClock(asset)) return checkpointPicture(mediaRoot, asset, local, minimumHeight, range, signal);
}

/** Some screen recordings have no seek index. Reading four seconds of sound halfway through
 * one can scan half the recording for every cut. Use the whole preview's seekable sound only
 * for a single matching stereo stream on the same clock. Never substitute a mixed track. */
export function previewSound(mediaRoot: string) {
  return async (asset: MediaAsset, signal?: AbortSignal): Promise<MediaAsset | undefined> => {
    if (asset.kind !== "video" || !/\.(mkv|webm)$/i.test(asset.path) || !asset.fps || !asset.hasAudio) return;
    const copy = await previewCopyByTime(mediaRoot, asset, 1, signal);
    if (!copy || copy.start !== 0) return;
    const [source, preview] = await Promise.all([
      probeMedia(mediaFilePath(mediaRoot, asset), { signal, imported: asset }), probeMedia(copy.file, { signal }),
    ]);
    if (source.audioStreams?.length !== 1 || preview.audioStreams?.length !== 1 ||
        source.channels !== 2 || preview.channels !== 2 || !source.sampleRate || source.sampleRate !== preview.sampleRate ||
        source.audioStart !== 0 || preview.audioStart !== 0 || !preview.audioDuration ||
        Math.abs(preview.audioDuration - (source.audioDuration ?? source.duration)) > 2 / asset.fps) return;
    return { ...asset, storage: "linked", path: copy.file, fingerprintStamp: undefined, hash: sha256("preview-sound:" + basename(copy.file)) };
  };
}

/**
 * Source preview chunks are independently decodable. Use picture only, and only at adequate resolution. `stretched`: a
 * moving preview found no copy as tall as the layer needs and asks for a smaller whole one, which it scales up; never
 * a short chunk, so sections that read the original or a whole copy keep reading what they did.
 */
export function previewPictures(mediaRoot: string, frame?: { signal?: AbortSignal }) {
  const root = join(dirname(mediaRoot), "proxies");
  return async (
    asset: MediaAsset,
    from: number,
    to: number,
    minimumHeight: number,
    stretched = false,
  ) => {
    const alphaGraphic = asset.kind === "graphic" && asset.hasAlpha === true;
    if (
      (!alphaGraphic && asset.hasAlpha !== false) ||
      !asset.fps ||
      !asset.height
    )
      return;
    const { local, shared, present, legacyKeys } = await previewIdentity(mediaRoot, asset);
    if (!present || (asset.fingerprintStamp && !shared)) return;
    // A source cached before hashing or uploaded without a saved fingerprint can
    // still use the writer's asset-local path bound to this exact file stamp.
    const keys = shared ? [shared, local] : [local];
    const ext = alphaGraphic ? ".mov" : ".mp4";
    for (const { file, height } of fullProxyVariants(root, keys, asset.height, asset.width, ext)) {
      if (height >= minimumHeight && (await stat(file).catch(() => null))?.size) {
        // Older imports only recorded stream PTS. Their container can start
        // before the video even when its first absolute PTS was zero.
        if (!frame && asset.previewClock?.videoStart === 0) return { file, start: 0 };
        const picture = await clockedPicture(mediaRoot, asset, file, undefined, minimumHeight, frame?.signal);
        if (picture) return picture;
      }
    }
    if (alphaGraphic) return;
    const legacy = await legacyFullPicture(mediaRoot, asset, legacyKeys, minimumHeight, frame?.signal);
    if (legacy || stretched) return legacy;
    if (!alignedClock(asset)) return;
    const part = await checkpointPicture(mediaRoot, asset, local, minimumHeight, { start: from, end: to }, frame?.signal);
    if (part) return part;
    const index = Math.floor(from / SOURCE_PREVIEW_SECONDS), start = index * SOURCE_PREVIEW_SECONDS;
    if (to > start + SOURCE_PREVIEW_SECONDS + 0.000001 || previewPixelHeight(asset, 480) < minimumHeight) return;
    // An eight-second boundary rarely lands on a 30000/1001 picture frame.
    for (const height of new Set([previewPixelHeight(asset, 360), previewPixelHeight(asset, 480)])) {
      if (2 * Math.floor(height / 2) < minimumHeight) continue;
      for (const key of keys) {
        const file = join(root, "source-" + key, `v1-${height}-${index}.mp4`);
        if ((await stat(file).catch(() => null))?.size)
          return clockedPicture(mediaRoot, asset, file, { start: Math.ceil(start * asset.fps - 1e-7) / asset.fps }, minimumHeight, frame?.signal);
      }
    }
  };
}
