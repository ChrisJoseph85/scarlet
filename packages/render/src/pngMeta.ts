/**
 * Lightweight PNG `tEXt` metadata helpers so Scarlet can carry exact capture typography (`web_capture`) and
 * recording frame provenance (`media_frame` / `{ mediaId, t, area }`) inside PNG assets without altering pixels.
 */

import { PNG_SIGNATURE, pngChunk, pngChunks } from "./png.js";

export const SCARLET_CAPTURE_META_KEY = "scarlet:capture";
export const SCARLET_MEDIA_META_KEY = "scarlet:media";

/** One visible text block measured in a `web_capture` page, normalized to 0..1 of the saved PNG. */
export interface CaptureTextBlock {
  l: number;
  t: number;
  r: number;
  b: number;
  /** Computed CSS font size in CSS pixels. */
  fs: number;
  chars: number;
  heading?: boolean;
}

/** Typography and layout metadata embedded into PNGs saved by `capturePage` / `web_capture`. */
export interface ScarletCaptureMeta {
  cssWidth: number;
  scale: number;
  headingFontPx?: number;
  bodyFontPx?: number;
  contentWidth?: number;
  scrollWidth?: number;
  blocks?: CaptureTextBlock[];
}

/** Source recording provenance embedded into lossless PNG frames from `/media/:mediaId/frame`. */
export interface ScarletMediaMeta {
  mediaId: string;
  t: number;
  /** Optional crop [left, top, right, bottom] in 0..1 fractions of the full source frame. */
  area?: [number, number, number, number];
}

/** Insert or replace a standard PNG `tEXt` chunk right before `IEND`. Returns `png` unchanged if not a valid PNG. */
export function embedPngText(png: Buffer, keyword: string, value: string): Buffer {
  if (!keyword || keyword.length > 79) return png;
  const keyPrefix = Buffer.from(`${keyword}\0`, "latin1");
  const parts: Buffer[] = [PNG_SIGNATURE];
  let inserted = false;
  try {
    for (const { type, data, bytes } of pngChunks(png)) {
      if (type === "tEXt" && data.subarray(0, keyPrefix.length).equals(keyPrefix)) continue;
      if (type === "IEND") {
        parts.push(pngChunk("tEXt", Buffer.concat([keyPrefix, Buffer.from(value, "utf8")])));
        inserted = true;
      }
      parts.push(bytes);
    }
  } catch {
    return png;
  }
  return inserted ? Buffer.concat(parts) : png;
}

/** Read the UTF-8 string stored in a PNG `tEXt` chunk with the given keyword, or undefined if absent. */
export function readPngText(png: Buffer, keyword: string): string | undefined {
  if (!keyword) return undefined;
  const keyPrefix = Buffer.from(`${keyword}\0`, "latin1");
  try {
    for (const { type, data } of pngChunks(png)) {
      if (type === "IEND") break;
      if (type === "tEXt" && data.subarray(0, keyPrefix.length).equals(keyPrefix)) {
        return data.subarray(keyPrefix.length).toString("utf8");
      }
    }
  } catch {
    return undefined;
  }
}

export function embedCaptureMeta(png: Buffer, meta: ScarletCaptureMeta): Buffer {
  return embedPngText(png, SCARLET_CAPTURE_META_KEY, JSON.stringify(meta));
}

export function readCaptureMeta(png: Buffer): ScarletCaptureMeta | undefined {
  const raw = readPngText(png, SCARLET_CAPTURE_META_KEY);
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(raw) as Partial<ScarletCaptureMeta>;
    if (!(typeof parsed.cssWidth === "number" && parsed.cssWidth > 0 && typeof parsed.scale === "number" && parsed.scale > 0)) {
      return undefined;
    }
    return parsed as ScarletCaptureMeta;
  } catch {
    return undefined;
  }
}

export function embedMediaMeta(png: Buffer, meta: ScarletMediaMeta): Buffer {
  return embedPngText(png, SCARLET_MEDIA_META_KEY, JSON.stringify(meta));
}

export function readMediaMeta(png: Buffer): ScarletMediaMeta | undefined {
  const raw = readPngText(png, SCARLET_MEDIA_META_KEY);
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(raw) as Partial<ScarletMediaMeta>;
    if (!(typeof parsed.mediaId === "string" && parsed.mediaId && typeof parsed.t === "number" && Number.isFinite(parsed.t))) {
      return undefined;
    }
    return parsed as ScarletMediaMeta;
  } catch {
    return undefined;
  }
}
