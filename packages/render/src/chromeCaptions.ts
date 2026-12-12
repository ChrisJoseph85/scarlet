/**
 * Headless Chrome caption renderer.
 *
 * Renders native Scarlet caption tracks through Scarlet's bundled `chrome-headless-shell`
 * (or installed Chrome/Chromium/Edge) into tightly cropped transparent PNG overlays composited
 * via standard FFmpeg `overlay` — eliminating the FFmpeg `drawtext` / `libfreetype` dependency
 * and unlocking `.woff2` brand fonts, native emoji, balanced multi-line typography, rounded
 * frosted-glass pills (blurring live video underneath via FFmpeg `gblur` + `alphamerge`),
 * per-word highlighting (`color`, `pill`, `pop`), and smooth cubic-bezier entrance/exit fades.
 *
 * Keeps a warm headless Chrome instance pooled across consecutive segments and single frames
 * with an unref'd idle timer and synchronous exit cleanup so previews and exports stay fast
 * without leaving background browsers behind.
 */
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import { readFileSync, rmSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { parseColor } from "@scarlet/timeline";
import type { CaptionClip, CaptionStyle, CaptionWord, ProjectSettings, TimeRange } from "@scarlet/timeline";
import { Browser, ChromeNotFound, evaluate, findChrome, openPage, within, type CdpPage } from "./chromeCdp.js";
import { AbortError } from "./exec.js";
import { resolveWebFontFile, type FontOptions } from "./fonts.js";
import { captionCues, captionPixels, NEEDS_WIDE_FONT, type CaptionRange } from "./captionCues.js";
import { FRAME_SLACK, type Placement } from "./graphTransform.js";

/** Controls how Scarlet renders caption tracks: Chrome by default when available, falling back to drawtext. */
export type CaptionRendererMode = "auto" | "chrome" | "drawtext";

/** Direct cropped PNG overlays up to this count; larger unsegmented ranges batch into `ffconcat` to avoid `EMFILE`. */
const MAX_DIRECT_OVERLAYS = 24;
/** Idle milliseconds before a warm caption browser closes itself. */
const BROWSER_IDLE_MS = 20_000;
/** Max warm tabs retained per pooled browser. */
const MAX_POOLED_TABS = 4;
/** Hold previous highlighted word across micro-pauses up to this duration (seconds) to avoid flicker. */
const WORD_GAP_HOLD_S = 0.15;
/** How long Chrome has to answer one request while it draws captions. A Chrome that has stalled never answers. */
const CAPTION_CALL_MS = 120_000;
const didNotAnswer = (ms: number) => `Chrome didn't answer within ${Math.round(ms / 1000)} s while it drew the captions.`;

export interface ResolvedCaptionRenderer {
  renderer: "chrome" | "drawtext";
  chromePath?: string;
  /** Chrome was chosen, not asked for by name: when it can't draw the captions, drawtext draws them. */
  orDrawtext?: true;
}

function envCaptionMode(env: NodeJS.ProcessEnv = process.env): CaptionRendererMode | undefined {
  const raw = env.SCARLET_CAPTION_RENDERER?.trim().toLowerCase();
  return raw === "auto" || raw === "chrome" || raw === "drawtext" ? raw : undefined;
}

/** Decide whether to draw captions with headless Chrome or fall back to FFmpeg `drawtext`. */
export function resolveCaptionRenderer(opts?: {
  captionRenderer?: CaptionRendererMode;
  chromePath?: string;
  env?: NodeJS.ProcessEnv;
}): ResolvedCaptionRenderer {
  const mode = opts?.captionRenderer ?? envCaptionMode(opts?.env) ?? "auto";
  if (mode === "drawtext") return { renderer: "drawtext" };
  try {
    const chromePath = findChrome(opts?.chromePath, opts?.env);
    return { renderer: "chrome", chromePath, ...(mode === "auto" && { orDrawtext: true as const }) };
  } catch (error) {
    if (mode === "chrome" || !(error instanceof ChromeNotFound)) throw error;
    return { renderer: "drawtext" };
  }
}

/** Lightweight renderer kind lookup for segment cache keying. */
export function captionRendererKind(opts?: {
  captionRenderer?: CaptionRendererMode;
  chromePath?: string;
  env?: NodeJS.ProcessEnv;
}): "chrome" | "drawtext" {
  try {
    return resolveCaptionRenderer(opts).renderer;
  } catch {
    return opts?.captionRenderer === "chrome" ? "chrome" : "drawtext";
  }
}

// ---------------------------------------------------------------------------
// Color validation & CSS conversion
// ---------------------------------------------------------------------------

const LIGHT_NAMED_COLORS = new Set([
  "aliceblue", "antiquewhite", "aqua", "aquamarine", "azure", "beige", "bisque", "blanchedalmond",
  "burlywood", "chartreuse", "cornsilk", "cyan", "floralwhite", "gainsboro", "ghostwhite", "gold",
  "greenyellow", "honeydew", "ivory", "khaki", "lavender", "lavenderblush", "lawngreen",
  "lemonchiffon", "lime", "linen", "mintcream", "mistyrose", "moccasin", "navajowhite", "oldlace",
  "papayawhip", "peachpuff", "pink", "plum", "powderblue", "seashell", "silver", "skyblue", "snow",
  "springgreen", "thistle", "turquoise", "wheat", "white", "whitesmoke", "yellow", "yellowgreen",
]);

export interface CssColorInfo {
  css: string;
  glowCss: string;
  isLight: boolean;
}

/** Validate a Scarlet render color with `parseColor` and convert it to safe CSS. */
export function cssColor(input: string, alphaMultiplier = 1): CssColorInfo {
  const parsed = parseColor(input);
  if (!parsed || !Number.isFinite(alphaMultiplier) || alphaMultiplier < 0 || alphaMultiplier > 1) {
    throw new Error("Invalid render color or opacity");
  }
  const alpha = Math.max(0, Math.min(1, parsed.alpha * alphaMultiplier));
  if (parsed.color.startsWith("0x")) {
    const hex = parsed.color.slice(2);
    const r = parseInt(hex.slice(0, 2), 16);
    const g = parseInt(hex.slice(2, 4), 16);
    const b = parseInt(hex.slice(4, 6), 16);
    const lum = 0.299 * r + 0.587 * g + 0.114 * b;
    return {
      css: `rgba(${r}, ${g}, ${b}, ${Number(alpha.toFixed(4))})`,
      glowCss: `rgba(${r}, ${g}, ${b}, ${Number((alpha * 0.45).toFixed(4))})`,
      isLight: lum > 150,
    };
  }
  const name = parsed.color === "random" || parsed.color === "bikeshed" ? "white" : parsed.color;
  const isLight = LIGHT_NAMED_COLORS.has(name) || name.startsWith("light") || name.startsWith("pale");
  const pct = Number((alpha * 100).toFixed(2));
  const glowPct = Number((alpha * 45).toFixed(2));
  return {
    css: alpha >= 0.9999 ? name : `color-mix(in srgb, ${name} ${pct}%, transparent)`,
    glowCss: `color-mix(in srgb, ${name} ${glowPct}%, transparent)`,
    isLight,
  };
}

// ---------------------------------------------------------------------------
// Cubic-bezier easing & pure caption state planning
// ---------------------------------------------------------------------------

/** Exact cubic-bezier(x1, y1, x2, y2) easing at normalized time t in [0, 1]. */
export function cubicBezier(x1: number, y1: number, x2: number, y2: number, t: number): number {
  if (t <= 0) return 0;
  if (t >= 1) return 1;
  const sampleX = (u: number) => ((3 * x1 - 3 * x2 + 1) * u + (3 * x2 - 6 * x1)) * u * u + 3 * x1 * u;
  const sampleY = (u: number) => ((3 * y1 - 3 * y2 + 1) * u + (3 * y2 - 6 * y1)) * u * u + 3 * y1 * u;
  const derivX = (u: number) => (3 * (3 * x1 - 3 * x2 + 1) * u + 2 * (3 * x2 - 6 * x1)) * u + 3 * x1;

  let u = t;
  for (let i = 0; i < 6; i++) {
    const err = sampleX(u) - t;
    if (Math.abs(err) < 1e-6) return sampleY(u);
    const d = derivX(u);
    if (Math.abs(d) < 1e-6) break;
    u -= err / d;
  }
  let lo = 0;
  let hi = 1;
  u = t;
  for (let i = 0; i < 16; i++) {
    const x = sampleX(u);
    if (Math.abs(x - t) < 1e-6) break;
    if (x < t) lo = u;
    else hi = u;
    u = (lo + hi) * 0.5;
  }
  return sampleY(u);
}

export interface AlignedCaptionToken {
  text: string;
  isSpace: boolean;
  /** Index into `clip.words`, or -1 for whitespace / unmatched tokens. */
  wordIndex: number;
}

function normalizeToken(s: string): string {
  return s.toLowerCase().replace(/^[^\p{L}\p{N}\p{Extended_Pictographic}]+|[^\p{L}\p{N}\p{Extended_Pictographic}]+$/gu, "");
}

/** Split caption text preserving exact whitespace/newlines and align word tokens to `clip.words`. */
export function alignCaptionWords(text: string, words?: readonly CaptionWord[]): AlignedCaptionToken[] {
  const rawParts = text.split(/(\s+)/).filter(part => part.length > 0);
  if (!words?.length) {
    return rawParts.map(part => ({ text: part, isSpace: /^\s+$/.test(part), wordIndex: -1 }));
  }
  const tokens: AlignedCaptionToken[] = rawParts.map(part => ({
    text: part,
    isSpace: /^\s+$/.test(part),
    wordIndex: -1,
  }));
  const nonSpaces = tokens.filter(t => !t.isSpace);
  if (nonSpaces.length === words.length) {
    nonSpaces.forEach((tok, i) => { tok.wordIndex = i; });
    return tokens;
  }
  let cursor = 0;
  for (const tok of nonSpaces) {
    if (cursor >= words.length) break;
    const target = normalizeToken(tok.text);
    if (!target) continue;
    const limit = Math.min(words.length, cursor + 4);
    for (let j = cursor; j < limit; j++) {
      const candidate = normalizeToken(words[j]!.text);
      if (candidate === target || (candidate && target && (candidate.includes(target) || target.includes(candidate)))) {
        tok.wordIndex = j;
        cursor = j + 1;
        break;
      }
    }
  }
  return tokens;
}

/** Which word index is active at timeline second `t`, bridging short inter-word pauses. */
export function activeWordAt(words: readonly CaptionWord[], t: number): number {
  if (!words.length) return -1;
  for (let i = 0; i < words.length; i++) {
    const w = words[i]!;
    if (t >= w.start - 1e-4 && t < w.end - 1e-4) return i;
    const next = words[i + 1];
    if (next && t >= w.end - 1e-4 && t < next.start - 1e-4) {
      return next.start - w.end <= WORD_GAP_HOLD_S + 1e-6 ? i : -1;
    }
  }
  const last = words[words.length - 1]!;
  if (t >= last.start - 1e-4 && t <= last.end + WORD_GAP_HOLD_S + 1e-4) return words.length - 1;
  return -1;
}

export interface CaptionVisualState {
  /** Output-relative start (seconds from `range.start`). */
  start: number;
  /** Output-relative end (seconds from `range.start`). */
  end: number;
  activeWord: number;
  /** Scale factor for active word (`highlightStyle: "pop"`), 1 when neutral. */
  wordScale: number;
  /** Cue overall opacity in 0..1. */
  opacity: number;
  /** Vertical entrance offset in ems (`animation: "pop"`). */
  translateYEm: number;
  /** Cue overall scale (`animation: "pop"`). */
  scale: number;
}

const q2 = (n: number) => Math.round(n * 100) / 100;
const q3 = (n: number) => Math.round(n * 1000) / 1000;

/**
 * Partition one visible caption clip into minimal non-overlapping visual states so Chrome
 * only screenshots distinct appearances (1 PNG for static cues, ~1 PNG per spoken word for
 * karaoke highlight, plus a few frames during short entrance/exit animations).
 */
export function planCaptionCueStates(
  clip: CaptionClip,
  style: CaptionStyle,
  p: Placement,
  range: TimeRange,
  fps: number,
  singleFrame: boolean,
): CaptionVisualState[] {
  const anim = style.animation ?? "none";
  const fadeInDur = anim === "none" ? 0 : Math.min(0.16, p.clipDur * 0.25);
  const fadeOutDur = anim === "none" ? 0 : Math.min(0.14, p.clipDur * 0.25);
  const words = style.highlightColor && clip.words?.length ? clip.words : undefined;
  const highlightStyle = style.highlightStyle ?? "color";

  const evaluateAt = (outT: number): Omit<CaptionVisualState, "start" | "end"> => {
    const localT = p.local0 + (outT - p.pos);
    const timelineT = range.start + outT;
    const activeWord = words ? activeWordAt(words, timelineT) : -1;
    let wordScale = 1;
    if (words && highlightStyle === "pop" && activeWord >= 0) {
      const w = words[activeWord]!;
      const popDur = Math.min(0.10, Math.max(0.04, (w.end - w.start) * 0.45));
      const progress = Math.min(1, Math.max(0, (timelineT - w.start) / popDur));
      wordScale = q2(1 + 0.10 * cubicBezier(0.22, 1, 0.36, 1, progress));
    }
    let opacity = 1;
    let translateYEm = 0;
    let scale = 1;
    if (anim !== "none") {
      const inU = fadeInDur > 1e-6 ? Math.min(1, Math.max(0, localT / fadeInDur)) : 1;
      const outU = fadeOutDur > 1e-6 ? Math.min(1, Math.max(0, (p.clipDur - localT) / fadeOutDur)) : 1;
      const inEase = cubicBezier(0.22, 1, 0.36, 1, inU);
      const outEase = cubicBezier(0.4, 0, 1, 1, outU);
      opacity = q2(Math.min(inEase, outEase));
      if (anim === "pop") {
        translateYEm = q3((1 - inEase) * 0.28);
        scale = q3(0.94 + 0.06 * inEase);
      }
    }
    return { activeWord, wordScale, opacity, translateYEm, scale };
  };

  if (singleFrame) {
    // Sample at the first displayed frame's center so animation/word lookup reflects that frame cleanly.
    const sampleOut = p.pos + Math.min(0.5 / fps, p.vis * 0.5);
    return [{ start: p.pos, end: p.pos + p.vis, ...evaluateAt(sampleOut) }];
  }

  const cuts = new Set<number>([p.pos, p.pos + p.vis]);
  const addCut = (outT: number) => {
    if (outT > p.pos + 1e-5 && outT < p.pos + p.vis - 1e-5) cuts.add(outT);
  };
  const step = 1 / Math.max(1, fps);

  if (anim !== "none") {
    // Sample entrance ramp at project frame cadence.
    const inStartOut = p.pos - p.local0;
    const inEndOut = inStartOut + fadeInDur;
    for (let t = Math.max(p.pos, inStartOut); t < Math.min(p.pos + p.vis, inEndOut); t += step) {
      addCut(t);
    }
    addCut(inEndOut);
    // Sample exit ramp at project frame cadence.
    const outEndOut = inStartOut + p.clipDur;
    const outStartOut = outEndOut - fadeOutDur;
    addCut(outStartOut);
    for (let t = Math.max(p.pos, outStartOut); t < Math.min(p.pos + p.vis, outEndOut); t += step) {
      addCut(t);
    }
  }

  if (words) {
    for (let i = 0; i < words.length; i++) {
      const w = words[i]!;
      const startOut = w.start - range.start;
      const endOut = w.end - range.start;
      addCut(startOut);
      const next = words[i + 1];
      if (!next) {
        addCut(endOut + WORD_GAP_HOLD_S);
      } else if (next.start - w.end > WORD_GAP_HOLD_S + 1e-6) {
        addCut(endOut);
      }
      if (highlightStyle === "pop") {
        const popDur = Math.min(0.10, Math.max(0.04, (w.end - w.start) * 0.45));
        for (let dt = step; dt < popDur; dt += step) addCut(startOut + dt);
        addCut(startOut + popDur);
      }
    }
  }

  const sorted = [...cuts].sort((a, b) => a - b);
  const merged: CaptionVisualState[] = [];
  for (let i = 0; i < sorted.length - 1; i++) {
    const start = sorted[i]!;
    const end = sorted[i + 1]!;
    if (end - start < 1e-5) continue;
    const sampleOut = start + Math.min(0.5 * step, (end - start) * 0.5);
    const visual = evaluateAt(sampleOut);
    const prev = merged[merged.length - 1];
    if (
      prev &&
      prev.activeWord === visual.activeWord &&
      prev.wordScale === visual.wordScale &&
      prev.opacity === visual.opacity &&
      prev.translateYEm === visual.translateYEm &&
      prev.scale === visual.scale
    ) {
      prev.end = end;
    } else {
      merged.push({ start, end, ...visual });
    }
  }
  return merged;
}

// ---------------------------------------------------------------------------
// Caption HTML host page (loaded once per pooled tab)
// ---------------------------------------------------------------------------

const CAPTION_HOST_HTML = `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<style id="base-style">
  * { box-sizing: border-box; margin: 0; padding: 0; }
  html, body {
    width: 100%;
    height: 100%;
    overflow: hidden;
    background: transparent;
    -webkit-font-smoothing: antialiased;
    text-rendering: geometricPrecision;
  }
  #stage {
    position: relative;
    width: 100%;
    height: 100%;
    overflow: hidden;
    background: transparent;
  }
  #wrap {
    position: absolute;
    display: flex;
    pointer-events: none;
  }
  #pill {
    display: inline-block;
    position: relative;
    max-width: 100%;
    white-space: pre-wrap;
    overflow-wrap: normal;
    word-break: normal;
    text-wrap: balance;
    line-height: 1.28;
    paint-order: stroke fill;
  }
  .cw {
    display: inline;
  }
  .cw-pop {
    display: inline-block;
    transform-origin: center 65%;
  }
  .cw-pill {
    display: inline;
    -webkit-box-decoration-break: clone;
    box-decoration-break: clone;
  }
</style>
<style id="font-faces"></style>
</head>
<body>
  <div id="stage">
    <div id="wrap"><div id="pill"></div></div>
  </div>
<script>
(() => {
  const loadedFonts = new Map();
  let nextFontId = 1;
  const fontStyle = document.getElementById("font-faces");
  const wrap = document.getElementById("wrap");
  const pill = document.getElementById("pill");

  async function ensureFont(fontUrl, formatHint) {
    if (!fontUrl) return null;
    if (loadedFonts.has(fontUrl)) return loadedFonts.get(fontUrl);
    const family = "__ScarletCapFont" + (nextFontId++);
    const fmt = formatHint ? ' format("' + formatHint + '")' : "";
    fontStyle.appendChild(document.createTextNode(
      '@font-face { font-family: "' + family + '"; src: url("' + fontUrl + '")' + fmt + '; font-display: block; }\\n'
    ));
    loadedFonts.set(fontUrl, family);
    try {
      await document.fonts.load('400 24px "' + family + '"');
    } catch {}
    await document.fonts.ready;
    return family;
  }

  function clampBox(rect, pad, W, H, evenAlign) {
    let left = Math.max(0, Math.floor(rect.left - pad));
    let top = Math.max(0, Math.floor(rect.top - pad));
    let right = Math.min(W, Math.ceil(rect.right + pad));
    let bottom = Math.min(H, Math.ceil(rect.bottom + pad));
    if (evenAlign) {
      left = Math.floor(left / 2) * 2;
      top = Math.floor(top / 2) * 2;
      right = Math.min(W, Math.ceil(right / 2) * 2);
      bottom = Math.min(H, Math.ceil(bottom / 2) * 2);
    }
    const width = right - left;
    const height = bottom - top;
    if (width < 2 || height < 2) return null;
    return { x: left, y: top, width, height };
  }

  window.__scarletRenderCaption = async (spec) => {
    const customFamily = await ensureFont(spec.fontUrl, spec.fontFormat);
    const fallbacks = '-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", "Noto Sans CJK SC", "Apple Color Emoji", "Segoe UI Emoji", "Noto Color Emoji", sans-serif';
    const families = [];
    if (customFamily) families.push('"' + customFamily + '"');
    if (spec.fontFamily) families.push('"' + spec.fontFamily.replace(/["\\\\]/g, "") + '"');
    families.push(fallbacks);

    const W = spec.width;
    const H = spec.height;
    const margin = ((1 - spec.maxWidth) / 2) * W;
    const maxPx = Math.max(2, spec.maxWidth * W);

    wrap.style.width = maxPx + "px";
    wrap.style.left = margin + "px";
    wrap.style.top = (spec.y * H) + "px";
    wrap.style.justifyContent = spec.align === "left" ? "flex-start" : spec.align === "right" ? "flex-end" : "center";
    wrap.style.transform = "translateY(-50%)";
    wrap.style.opacity = String(spec.opacity);

    pill.style.fontFamily = families.join(", ");
    pill.style.fontWeight = String(spec.fontWeight);
    pill.style.fontSize = spec.fontSizePx + "px";
    pill.style.textAlign = spec.align;
    pill.style.textTransform = spec.uppercase ? "uppercase" : "none";
    pill.style.overflowWrap = spec.breakLongWords ? "break-word" : "normal";
    pill.style.wordBreak = spec.breakLongWords ? "break-word" : "normal";
    pill.style.transform = spec.translateYEm || spec.scale !== 1
      ? "translateY(" + (spec.translateYEm * spec.fontSizePx).toFixed(2) + "px) scale(" + spec.scale + ")"
      : "none";
    pill.style.transformOrigin = "center center";

    if (spec.maskOnly) {
      pill.style.color = "transparent";
      pill.style.webkitTextStroke = "0px transparent";
      pill.style.textShadow = "none";
      pill.style.background = "#FFFFFF";
      pill.style.border = "none";
      pill.style.boxShadow = "none";
      pill.style.padding = spec.hasBox ? spec.padY + "px " + spec.padX + "px" : "0px";
      pill.style.borderRadius = spec.hasBox ? spec.radiusPx + "px" : "0px";
    } else {
      pill.style.color = spec.colorCss;
      pill.style.webkitTextStroke = spec.outlinePx > 0 ? (spec.outlinePx * 2) + "px " + spec.outlineCss : "0px transparent";
      pill.style.textShadow = spec.textShadow || "none";
      if (spec.hasBox) {
        pill.style.background = spec.bgCss;
        pill.style.padding = spec.padY + "px " + spec.padX + "px";
        pill.style.borderRadius = spec.radiusPx + "px";
        pill.style.border = spec.glass ? "1px solid rgba(255, 255, 255, 0.22)" : "none";
        pill.style.boxShadow = spec.glass
          ? "inset 0 1px 0 rgba(255, 255, 255, 0.20), 0 " + Math.round(spec.fontSizePx * 0.14) + "px " + Math.round(spec.fontSizePx * 0.42) + "px rgba(0, 0, 0, 0.30)"
          : "0 " + Math.round(spec.fontSizePx * 0.10) + "px " + Math.round(spec.fontSizePx * 0.32) + "px rgba(0, 0, 0, 0.24)";
      } else {
        pill.style.background = "transparent";
        pill.style.padding = "0px";
        pill.style.borderRadius = "0px";
        pill.style.border = "none";
        pill.style.boxShadow = "none";
      }
    }

    pill.textContent = "";
    for (const tok of spec.tokens) {
      if (tok.isSpace) {
        pill.appendChild(document.createTextNode(tok.text));
        continue;
      }
      const span = document.createElement("span");
      span.textContent = tok.text;
      const isActive = !spec.maskOnly && spec.activeWord >= 0 && tok.wordIndex === spec.activeWord && !!spec.highlightCss;
      if (isActive) {
        if (spec.highlightStyle === "pill") {
          span.className = "cw-pill";
          span.style.background = spec.highlightCss;
          span.style.color = spec.highlightPillTextCss;
          span.style.webkitTextStroke = "0px transparent";
          span.style.textShadow = "none";
          span.style.borderRadius = Math.max(2, Math.round(spec.fontSizePx * 0.20)) + "px";
          span.style.padding = Math.max(1, Math.round(spec.fontSizePx * 0.04)) + "px " + Math.max(3, Math.round(spec.fontSizePx * 0.16)) + "px";
          span.style.margin = "0 " + (-Math.round(spec.fontSizePx * 0.05)) + "px";
        } else if (spec.highlightStyle === "pop") {
          span.className = "cw-pop";
          span.style.color = spec.highlightCss;
          span.style.transform = "scale(" + spec.wordScale + ")";
          if (!spec.outlinePx) span.style.textShadow = "0 0 " + Math.round(spec.fontSizePx * 0.26) + "px " + spec.highlightGlowCss + (spec.textShadow ? ", " + spec.textShadow : "");
        } else {
          span.className = "cw";
          span.style.color = spec.highlightCss;
          if (!spec.outlinePx) span.style.textShadow = "0 0 " + Math.round(spec.fontSizePx * 0.24) + "px " + spec.highlightGlowCss + (spec.textShadow ? ", " + spec.textShadow : "");
        }
      } else {
        span.className = "cw";
      }
      pill.appendChild(span);
    }

    await document.fonts.ready;
    const rect = pill.getBoundingClientRect();
    const drawPad = Math.ceil(Math.max(12, spec.fontSizePx * 0.55 + spec.outlinePx * 2.5));
    const drawBox = clampBox(rect, drawPad, W, H, false);
    const pillBox = clampBox(rect, 0, W, H, true);
    return { drawBox, pillBox };
  };
})();
</script>
</body>
</html>`;

// ---------------------------------------------------------------------------
// Warm pooled headless Chrome management
// ---------------------------------------------------------------------------

interface PooledTab {
  page: CdpPage;
  width: number;
  height: number;
}

interface PooledBrowser {
  chromePath: string;
  browser: Browser;
  hostDir: string;
  hostUrl: string;
  idleTabs: PooledTab[];
  activeJobs: number;
  idleTimer?: ReturnType<typeof setTimeout>;
}

const browserPool = new Map<string, PooledBrowser>();
const browserLaunching = new Map<string, Promise<PooledBrowser>>();
let exitHookInstalled = false;

function installExitHook() {
  if (exitHookInstalled) return;
  exitHookInstalled = true;
  process.once("exit", () => {
    for (const entry of browserPool.values()) {
      if (entry.idleTimer) clearTimeout(entry.idleTimer);
      entry.browser.disposeSync();
      try { rmSync(entry.hostDir, { recursive: true, force: true }); } catch { /* ignore */ }
    }
    browserPool.clear();
  });
}

async function destroyEntry(entry: PooledBrowser): Promise<void> {
  if (entry.idleTimer) {
    clearTimeout(entry.idleTimer);
    entry.idleTimer = undefined;
  }
  if (browserPool.get(entry.chromePath) === entry) browserPool.delete(entry.chromePath);
  for (const tab of entry.idleTabs.splice(0)) tab.page.dispose?.();
  await entry.browser.close().catch(() => undefined);
  await fs.rm(entry.hostDir, { recursive: true, force: true }).catch(() => undefined);
}

/** Close all warm caption Chrome instances immediately (useful in tests and graceful shutdown). */
export async function closeCaptionBrowsers(): Promise<void> {
  const entries = [...browserPool.values()];
  browserPool.clear();
  await Promise.all(entries.map(destroyEntry));
}

async function acquireBrowser(chromePath: string, signal?: AbortSignal): Promise<PooledBrowser> {
  signal?.throwIfAborted();
  const existing = browserPool.get(chromePath);
  if (existing && existing.browser.isAlive()) {
    if (existing.idleTimer) {
      clearTimeout(existing.idleTimer);
      existing.idleTimer = undefined;
    }
    existing.activeJobs++;
    return existing;
  }
  if (existing) await destroyEntry(existing);

  let launching = browserLaunching.get(chromePath);
  if (!launching) {
    launching = (async () => {
      const hostDir = await fs.mkdtemp(path.join(os.tmpdir(), "scarlet-cap-host-"));
      const hostFile = path.join(hostDir, "caption-host.html");
      try {
        await fs.writeFile(hostFile, CAPTION_HOST_HTML, "utf8");
        const browser = await Browser.launch(chromePath, undefined, undefined, ["--proxy-server=http://127.0.0.1:1", "--proxy-bypass-list=<-loopback>"]);
        installExitHook();
        const entry: PooledBrowser = {
          chromePath,
          browser,
          hostDir,
          hostUrl: pathToFileURL(hostFile).href,
          idleTabs: [],
          activeJobs: 0,
        };
        browserPool.set(chromePath, entry);
        // Closes itself if no render takes it: the one that started it may have been stopped meanwhile.
        idleUntilClosed(entry);
        return entry;
      } catch (error) {
        await fs.rm(hostDir, { recursive: true, force: true }).catch(() => undefined);
        throw error;
      } finally {
        browserLaunching.delete(chromePath);
      }
    })();
    browserLaunching.set(chromePath, launching);
  }
  // A stop ends this render's wait for Chrome at once. The start carries on for the renders that share it.
  launching.catch(() => undefined);
  const entry = await within(launching, CAPTION_CALL_MS, didNotAnswer(CAPTION_CALL_MS), signal);
  signal?.throwIfAborted();
  if (!entry.browser.isAlive()) {
    await destroyEntry(entry);
    return acquireBrowser(chromePath, signal);
  }
  if (entry.idleTimer) {
    clearTimeout(entry.idleTimer);
    entry.idleTimer = undefined;
  }
  entry.activeJobs++;
  return entry;
}

function releaseBrowser(entry: PooledBrowser): void {
  entry.activeJobs = Math.max(0, entry.activeJobs - 1);
  if (!entry.browser.isAlive()) {
    void destroyEntry(entry);
    return;
  }
  idleUntilClosed(entry);
}

/** Close a warm browser no render is using once it has been idle for a while. */
function idleUntilClosed(entry: PooledBrowser): void {
  if (entry.activeJobs !== 0 || browserPool.get(entry.chromePath) !== entry) return;
  if (entry.idleTimer) clearTimeout(entry.idleTimer);
  entry.idleTimer = setTimeout(() => {
    if (entry.activeJobs === 0) void destroyEntry(entry);
  }, BROWSER_IDLE_MS);
  entry.idleTimer.unref();
}

/** A request to Chrome, waited for until it answers, the render is stopped, or its time is up. */
type Answered = <R>(request: Promise<R>) => Promise<R>;

async function withCaptionTab<T>(
  chromePath: string,
  width: number,
  height: number,
  signal: AbortSignal | undefined,
  callMs: number,
  work: (browser: Browser, tab: PooledTab, answered: Answered) => Promise<T>,
): Promise<T> {
  const entry = await acquireBrowser(chromePath, signal);
  let tab: PooledTab | undefined;
  let broken = false;
  // Chrome answers nothing once it has stalled, and a wait on it alone would never end, whatever stopped the render.
  let stalled = false;
  const answered: Answered = request => within(request, callMs, didNotAnswer(callMs), signal).catch((error: unknown) => {
    if (error instanceof Error && error.message === didNotAnswer(callMs)) stalled = true;
    throw error;
  });
  try {
    tab = entry.idleTabs.pop();
    if (!tab) {
      const page = await answered(openPage(entry.browser, entry.hostUrl, { width, height, scale: 1 }, signal, {
        allowRequest: reqUrl => reqUrl === entry.hostUrl || reqUrl.startsWith("data:") || reqUrl === "about:blank",
      }));
      tab = { page, width, height };
    } else if (tab.width !== width || tab.height !== height) {
      await answered(entry.browser.send("Emulation.setDeviceMetricsOverride", {
        width, height, deviceScaleFactor: 1, mobile: false,
      }, tab.page.sessionId));
      tab.width = width;
      tab.height = height;
    }
    const result = await work(entry.browser, tab, answered);
    signal?.throwIfAborted();
    return result;
  } catch (error) {
    broken = true;
    if (signal?.aborted) throw new AbortError();
    // A Chrome that stopped answering is closed, so the next render starts another instead of waiting on this one.
    if (stalled) await destroyEntry(entry);
    throw error;
  } finally {
    if (tab) {
      if (!broken && entry.browser.isAlive() && entry.idleTabs.length < MAX_POOLED_TABS) {
        entry.idleTabs.push(tab);
      } else {
        tab.page.dispose?.();
        if (entry.browser.isAlive()) {
          void entry.browser.send("Target.closeTarget", { targetId: tab.page.targetId }).catch(() => undefined);
        }
      }
    }
    releaseBrowser(entry);
  }
}

// ---------------------------------------------------------------------------
// Rendering caption tracks to cropped PNG overlays + optional glass masks
// ---------------------------------------------------------------------------

export interface PixelBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface CaptionOverlayEntry {
  file: string;
  x: number;
  y: number;
  start: number;
  end: number;
  trackIndex: number;
  box: PixelBox;
}

export interface CaptionBlurEntry {
  maskFile: string;
  box: PixelBox;
  sigma: number;
  start: number;
  end: number;
}

export interface CaptionConcatTrack {
  concatFile: string;
  x: number;
  y: number;
}

export interface ChromeCaptionsResult {
  /** Number of visible caption clips processed. */
  clipCount: number;
  /** Live-video frosted-glass blur layers (rendered beneath the foreground caption overlays). */
  blurs: CaptionBlurEntry[];
  /** Direct cropped PNG overlays (used when total states <= MAX_DIRECT_OVERLAYS or singleFrame). */
  overlays: CaptionOverlayEntry[];
  /** Frame-exact `ffconcat` overlay tracks (used for long unsegmented ranges with many word states). */
  concatTracks: CaptionConcatTrack[];
}

export interface ChromeCaptionOptions extends CaptionRange {
  settings: ProjectSettings;
  width: number;
  height: number;
  tmp: string;
  fontOpts: FontOptions;
  chromePath: string;
  singleFrame?: boolean;
  signal?: AbortSignal;
  /** How long Chrome has to answer one request (default 120 s). Past it the render fails and that Chrome is closed. */
  callTimeoutMs?: number;
  warn: (message: string) => void;
}

interface VisibleCaption {
  trackIndex: number;
  clip: CaptionClip;
  placement: Placement;
  style: CaptionStyle;
  states: CaptionVisualState[];
  tokens: AlignedCaptionToken[];
  fontUrl?: string;
  fontFormat?: string;
  color: CssColorInfo;
  bg?: CssColorInfo;
  outline?: CssColorInfo;
  highlight?: CssColorInfo;
}

const WEIGHT_MAP: Record<NonNullable<CaptionStyle["fontWeight"]>, number> = {
  normal: 400,
  medium: 500,
  semibold: 600,
  bold: 700,
  black: 900,
};

function fontFormatHint(file: string): string | undefined {
  switch (path.extname(file).toLowerCase()) {
    case ".woff2": return "woff2";
    case ".woff": return "woff";
    case ".ttf": return "truetype";
    case ".otf": return "opentype";
    default: return undefined;
  }
}

function fontMimeType(file: string): string {
  switch (path.extname(file).toLowerCase()) {
    case ".woff2": return "font/woff2";
    case ".woff": return "font/woff";
    case ".ttf": return "font/ttf";
    case ".otf": return "font/otf";
    default: return "application/octet-stream";
  }
}

const fontDataCache = new Map<string, { stamp: string; url: string }>();

/** Embed a verified local caption font as a cached data URI so Chrome needs no `--allow-file-access-from-files`. */
function fontDataUrl(file: string): string | undefined {
  try {
    const info = statSync(file);
    if (!info.isFile() || info.size > 32 * 1024 * 1024) return undefined;
    const stamp = `${info.mtimeMs}:${info.size}`;
    const cached = fontDataCache.get(file);
    if (cached?.stamp === stamp) return cached.url;
    const url = `data:${fontMimeType(file)};base64,${readFileSync(file).toString("base64")}`;
    if (fontDataCache.size >= 32) fontDataCache.delete(fontDataCache.keys().next().value!);
    fontDataCache.set(file, { stamp, url });
    return url;
  } catch {
    return undefined;
  }
}

/** Collect visible caption clips in `range`, validating colors and planning their visual states. */
export function collectVisibleCaptions(opts: Pick<ChromeCaptionOptions, "timeline" | "range" | "width" | "height" | "fps" | "sampleRate" | "fontOpts" | "singleFrame">): VisibleCaption[] {
  const { range, fps, fontOpts, singleFrame } = opts;
  const out: VisibleCaption[] = [];
  for (const { trackIndex, clip, placement, style } of captionCues(opts)) {
    const color = cssColor(style.color);
    const bg = style.backgroundColor ? cssColor(style.backgroundColor) : undefined;
    const outline = style.outlineColor ? cssColor(style.outlineColor) : undefined;
    const highlight = style.highlightColor ? cssColor(style.highlightColor) : undefined;
    const states = planCaptionCueStates(clip, style, placement, range, fps, !!singleFrame);
    const tokens = alignCaptionWords(clip.text, style.highlightColor ? clip.words : undefined);
    const customFont = resolveWebFontFile(style.fontFamily, fontOpts, style.fontWeight);
    out.push({
      trackIndex,
      clip,
      placement,
      style,
      states,
      tokens,
      fontUrl: customFont ? fontDataUrl(customFont) : undefined,
      fontFormat: customFont ? fontFormatHint(customFont) : undefined,
      color,
      bg,
      outline,
      highlight,
    });
  }
  return out;
}

function buildRenderSpec(item: VisibleCaption, state: CaptionVisualState, W: number, H: number, settings: ProjectSettings, maskOnly: boolean) {
  const { style } = item;
  const { fontSizePx, outlinePx } = captionPixels(style, H, settings.height);
  const glass = (style.backdropBlur ?? 0) > 0;
  const hasBox = Boolean(item.bg || glass);
  const bgCss = item.bg?.css ?? "rgba(15, 23, 42, 0.48)";
  const outlineCss = item.outline?.css ?? "rgba(0, 0, 0, 1)";
  const autoShadow = style.shadow ?? (!hasBox && outlinePx === 0);
  const textShadow = autoShadow
    ? `0 ${Math.max(1, Math.round(fontSizePx * 0.04))}px ${Math.max(2, Math.round(fontSizePx * 0.16))}px rgba(0, 0, 0, 0.78), 0 1px ${Math.max(1, Math.round(fontSizePx * 0.04))}px rgba(0, 0, 0, 0.90)`
    : "";
  const radiusEm = style.borderRadius ?? 0.34;
  return {
    width: W,
    height: H,
    fontFamily: style.fontFamily,
    fontUrl: item.fontUrl ?? null,
    fontFormat: item.fontFormat ?? null,
    fontWeight: style.fontWeight ? WEIGHT_MAP[style.fontWeight] : 400,
    fontSizePx,
    colorCss: item.color.css,
    hasBox,
    glass,
    bgCss,
    padY: Math.max(2, Math.round(fontSizePx * 0.24)),
    padX: Math.max(4, Math.round(fontSizePx * 0.44)),
    radiusPx: Math.max(0, Math.round(fontSizePx * radiusEm)),
    outlinePx,
    outlineCss,
    textShadow,
    y: style.y,
    align: style.align,
    maxWidth: style.maxWidth,
    uppercase: style.uppercase,
    breakLongWords: NEEDS_WIDE_FONT.test(item.clip.text) || /\S{16,}/u.test(item.clip.text),
    highlightCss: item.highlight?.css ?? null,
    highlightGlowCss: item.highlight?.glowCss ?? null,
    highlightPillTextCss: item.highlight?.isLight ? "#0B0F19" : "#FFFFFF",
    highlightStyle: style.highlightStyle ?? "color",
    tokens: item.tokens,
    activeWord: state.activeWord,
    wordScale: state.wordScale,
    opacity: state.opacity,
    translateYEm: state.translateYEm,
    scale: state.scale,
    maskOnly,
  };
}

/** Generate a minimal transparent PNG of size `width x height` via Chrome for concat gaps. */
async function captureBlankPng(browser: Browser, tab: PooledTab, box: PixelBox, answered: Answered): Promise<Buffer> {
  await answered(evaluate(browser, tab.page, `(() => { const p = document.getElementById("pill"); if (p) { p.textContent = ""; p.style.background = "transparent"; p.style.border = "none"; p.style.boxShadow = "none"; p.style.padding = "0"; } })()`));
  const { data } = await answered(browser.send("Page.captureScreenshot", {
    format: "png",
    optimizeForSpeed: true,
    captureBeyondViewport: false,
    fromSurface: true,
    clip: { x: box.x, y: box.y, width: box.width, height: box.height, scale: 1 },
  }, tab.page.sessionId)) as { data: string };
  return Buffer.from(data, "base64");
}

function unionBox(boxes: readonly PixelBox[]): PixelBox {
  let left = Infinity;
  let top = Infinity;
  let right = -Infinity;
  let bottom = -Infinity;
  for (const b of boxes) {
    if (b.x < left) left = b.x;
    if (b.y < top) top = b.y;
    if (b.x + b.width > right) right = b.x + b.width;
    if (b.y + b.height > bottom) bottom = b.y + b.height;
  }
  return { x: left, y: top, width: Math.max(2, right - left), height: Math.max(2, bottom - top) };
}

function escapeConcatPath(file: string): string {
  return file.replace(/\\/g, "/").replace(/'/g, "'\\''");
}

/**
 * Render all visible caption clips in `range` using headless Chrome into transparent PNGs in `tmp`.
 * Automatically batches large unsegmented state counts into per-track `ffconcat` streams so FFmpeg
 * never exceeds OS open-file limits.
 */
export async function renderChromeCaptions(opts: ChromeCaptionOptions): Promise<ChromeCaptionsResult> {
  const { width: W, height: H, settings, fps, tmp, chromePath, singleFrame, signal } = opts;
  const visible = collectVisibleCaptions(opts);
  if (!visible.length) return { clipCount: 0, blurs: [], overlays: [], concatTracks: [] };

  const totalStates = visible.reduce((sum, v) => sum + v.states.length, 0);
  const useConcat = !singleFrame && totalStates > MAX_DIRECT_OVERLAYS;
  const blurs: CaptionBlurEntry[] = [];
  const overlays: CaptionOverlayEntry[] = [];
  const concatTracks: CaptionConcatTrack[] = [];

  await withCaptionTab(chromePath, W, H, signal, opts.callTimeoutMs ?? CAPTION_CALL_MS, async (browser, tab, answered) => {
    let fileIndex = 0;
    const pngByHash = new Map<string, { file: string; box: PixelBox }>();
    const maskByHash = new Map<string, { file: string; box: PixelBox }>();

    const captureGlassMask = async (item: VisibleCaption, refState: CaptionVisualState) => {
      const glassBlur = item.style.backdropBlur ?? 0;
      if (!(glassBlur > 0)) return;
      const maskSpec = buildRenderSpec(item, { ...refState, opacity: 1, translateYEm: 0, scale: 1 }, W, H, settings, true);
      const maskKey = createHash("sha256").update(JSON.stringify(maskSpec)).digest("hex");
      const sigma = Math.max(0.5, Number(((glassBlur * H) / 1080).toFixed(2)));
      const cachedMask = maskByHash.get(maskKey);
      if (cachedMask) {
        blurs.push({ maskFile: cachedMask.file, box: cachedMask.box, sigma, start: item.placement.pos, end: item.placement.pos + item.placement.vis });
        return;
      }
      const maskLayout = await answered(evaluate<{ drawBox: PixelBox | null; pillBox: PixelBox | null }>(
        browser, tab.page, `window.__scarletRenderCaption(${JSON.stringify(maskSpec)})`,
      ));
      if (!maskLayout?.pillBox) return;
      const { data: maskData } = await answered(browser.send("Page.captureScreenshot", {
        format: "png",
        optimizeForSpeed: true,
        captureBeyondViewport: false,
        fromSurface: true,
        clip: { ...maskLayout.pillBox, scale: 1 },
      }, tab.page.sessionId)) as { data: string };
      const maskFile = path.join(tmp, `caption-mask-${fileIndex++}.png`);
      await fs.writeFile(maskFile, Buffer.from(maskData, "base64"));
      maskByHash.set(maskKey, { file: maskFile, box: maskLayout.pillBox });
      blurs.push({ maskFile, box: maskLayout.pillBox, sigma, start: item.placement.pos, end: item.placement.pos + item.placement.vis });
    };

    if (!useConcat) {
      for (const item of visible) {
        let glassCaptured = false;
        for (const state of item.states) {
          signal?.throwIfAborted();
          if (state.opacity <= 0.01) continue;
          const spec = buildRenderSpec(item, state, W, H, settings, false);
          const key = createHash("sha256").update(JSON.stringify(spec)).digest("hex");
          const cached = pngByHash.get(key);
          if (cached) {
            overlays.push({ file: cached.file, x: cached.box.x, y: cached.box.y, start: state.start, end: state.end, trackIndex: item.trackIndex, box: cached.box });
          } else {
            const layout = await answered(evaluate<{ drawBox: PixelBox | null; pillBox: PixelBox | null }>(
              browser, tab.page, `window.__scarletRenderCaption(${JSON.stringify(spec)})`,
            ));
            if (!layout?.drawBox) continue;
            const { data } = await answered(browser.send("Page.captureScreenshot", {
              format: "png",
              optimizeForSpeed: true,
              captureBeyondViewport: false,
              fromSurface: true,
              clip: { ...layout.drawBox, scale: 1 },
            }, tab.page.sessionId)) as { data: string };
            const file = path.join(tmp, `caption-${fileIndex++}.png`);
            await fs.writeFile(file, Buffer.from(data, "base64"));
            pngByHash.set(key, { file, box: layout.drawBox });
            overlays.push({ file, x: layout.drawBox.x, y: layout.drawBox.y, start: state.start, end: state.end, trackIndex: item.trackIndex, box: layout.drawBox });
          }
          if (!glassCaptured) {
            glassCaptured = true;
            await captureGlassMask(item, state);
          }
        }
      }
      return;
    }

    // Large unsegmented range: group states per track into frame-aligned `ffconcat` playlists
    // sharing each track's union bounding box so FFmpeg opens only 1 file descriptor per track.
    const byTrack = new Map<number, VisibleCaption[]>();
    for (const item of visible) {
      const list = byTrack.get(item.trackIndex) ?? [];
      list.push(item);
      byTrack.set(item.trackIndex, list);
    }
    const rangeDur = opts.range.end - opts.range.start;
    const totalFrames = Math.max(1, Math.round(rangeDur * fps));

    for (const [trackIdx, items] of byTrack) {
      // First measure union bounding box across all cues on this track (1 layout call per cue).
      const cueBoxes: PixelBox[] = [];
      for (const item of items) {
        signal?.throwIfAborted();
        const probeState = item.states.find(s => s.opacity > 0.01) ?? item.states[0];
        if (!probeState) continue;
        const spec = buildRenderSpec(item, { ...probeState, opacity: 1, translateYEm: 0, scale: 1 }, W, H, settings, false);
        const layout = await answered(evaluate<{ drawBox: PixelBox | null; pillBox: PixelBox | null }>(
          browser, tab.page, `window.__scarletRenderCaption(${JSON.stringify(spec)})`,
        ));
        if (layout?.drawBox) cueBoxes.push(layout.drawBox);
        await captureGlassMask(item, probeState);
      }
      if (!cueBoxes.length) continue;
      const box = unionBox(cueBoxes);
      const blankFile = path.join(tmp, `caption-blank-${trackIdx}.png`);
      await fs.writeFile(blankFile, await captureBlankPng(browser, tab, box, answered));

      // Map each output frame 0..totalFrames-1 to a PNG file (last cue wins if overlapping on same track).
      const frameFiles = new Array<string>(totalFrames).fill(blankFile);
      for (const item of items) {
        for (const state of item.states) {
          signal?.throwIfAborted();
          if (state.opacity <= 0.01) continue;
          const fStart = Math.max(0, Math.ceil((state.start - FRAME_SLACK) * fps));
          const fEnd = Math.min(totalFrames, Math.ceil((state.end - FRAME_SLACK) * fps));
          if (fEnd <= fStart) continue;
          const spec = buildRenderSpec(item, state, W, H, settings, false);
          const key = createHash("sha256").update(JSON.stringify([box, spec])).digest("hex");
          let file = pngByHash.get(key)?.file;
          if (!file) {
            await answered(evaluate(browser, tab.page, `window.__scarletRenderCaption(${JSON.stringify(spec)})`));
            const { data } = await answered(browser.send("Page.captureScreenshot", {
              format: "png",
              optimizeForSpeed: true,
              captureBeyondViewport: false,
              fromSurface: true,
              clip: { ...box, scale: 1 },
            }, tab.page.sessionId)) as { data: string };
            file = path.join(tmp, `caption-${fileIndex++}.png`);
            await fs.writeFile(file, Buffer.from(data, "base64"));
            pngByHash.set(key, { file, box });
          }
          for (let f = fStart; f < fEnd; f++) frameFiles[f] = file;
        }
      }

      // Run-length encode frame files into an ffconcat playlist.
      const entries: Array<{ file: string; frames: number }> = [];
      for (const file of frameFiles) {
        const last = entries[entries.length - 1];
        if (last && last.file === file) last.frames++;
        else entries.push({ file, frames: 1 });
      }
      const lines = ["ffconcat version 1.0"];
      for (const entry of entries) {
        lines.push(`file '${escapeConcatPath(entry.file)}'`);
        lines.push(`duration ${(entry.frames / fps).toFixed(9)}`);
      }
      // FFmpeg's concat demuxer requires repeating the final entry so its duration is held.
      lines.push(`file '${escapeConcatPath(entries[entries.length - 1]!.file)}'`);
      const concatFile = path.join(tmp, `captions-track-${trackIdx}.ffconcat`);
      await fs.writeFile(concatFile, lines.join("\n") + "\n", "utf8");
      concatTracks.push({ concatFile, x: box.x, y: box.y });
    }
  });

  return { clipCount: visible.length, blurs, overlays, concatTracks };
}
