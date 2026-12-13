/**
 * Motion graphics drawn by a web page. A graphic is an HTML/CSS page; headless Chrome draws it frame by frame on a
 * transparent background and ffmpeg writes the frames to a ProRes 4444 movie with alpha (or BT.709 H.264 / PNG via
 * `autoFormat`), which the render graph lays over the picture like any other video or image.
 *
 * Time contract for the page: CSS `@keyframes` animations and Web Animations are paused, and before each frame every
 * animation's `currentTime` is set to the frame's time in milliseconds. SVG animations are paused and set the same way.
 * A page that keeps its own clock (canvas, Lottie, procedural DOM/SVG) defines `window.scarletSeek(seconds)`, called
 * before each frame and allowed to return a promise; while `scarletSeek` drives the clock, CSS transitions and
 * autonomous `requestAnimationFrame`/`setInterval` loops are suppressed so parallel worker tabs never bleed stale
 * state across frames.
 *
 * Chrome is driven over the DevTools protocol on a pipe (`--remote-debugging-pipe`): no port, no extra dependency.
 */
import { rename, rm, writeFile } from "node:fs/promises";
import { availableParallelism } from "node:os";
import path from "node:path";
import {
  ChromeNotFound,
  chromeCandidates,
  closePage,
  evaluate,
  findChrome,
  hasChrome,
  inBrowser,
  openPage,
  withGraphicBrowsers,
  within,
  type Browser,
  type CdpPage,
  type GraphicPageOptions,
} from "./chromeCdp.js";
import { AbortError, FFMPEG_BASE_ARGS, even, fnum, logElapsed, logRender, resolveFfmpeg, runCapture } from "./exec.js";
import { encodeStill, FrameEncoder } from "./graphicEncoder.js";
import { pdfPageCount, pdfPages, renderPdfDocument } from "./pdf.js";
import { pngIsFullyOpaque } from "./png.js";
import { embedCaptureMeta, type CaptureTextBlock } from "./pngMeta.js";
import { stackPngs } from "./pngStack.js";
import { isImagePath } from "./probe.js";
import { isAllowedPublicRequestUrl, startPublicWebProxy } from "./publicWebProxy.js";

export { ChromeNotFound, chromeCandidates, findChrome, hasChrome, pdfPageCount, pdfPages, renderPdfDocument, pngIsFullyOpaque, type GraphicPageOptions };

/**
 * The codec a transparent animated graphic is written in: ProRes 4444 keeps the alpha, and every ffmpeg Scarlet runs
 * reads it. The page's RGB becomes video with the BT.709 matrix the footage uses, and says so, so it is laid over the
 * picture unshifted.
 */
export const GRAPHIC_CODEC_ARGS = [
  "-vf", "scale=out_color_matrix=bt709:out_range=tv,format=yuva444p10le,setparams=range=tv:colorspace=bt709:color_primaries=bt709:color_trc=bt709",
  "-c:v", "prores_ks", "-profile:v", "4444", "-pix_fmt", "yuva444p10le", "-alpha_bits", "16", "-vendor", "apl0",
  "-color_range", "tv", "-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709",
];

/**
 * The codec a full-screen opaque animated graphic is written in: visually lossless H.264 (`-crf 10`, matching
 * Scarlet's Original-quality delivery encoder) in BT.709. Cuts 4K storage 10–60× compared to ProRes 4444 with zero
 * visible quality loss, while staying natively readable in Scarlet and every major NLE. Without B-frames, every part
 * a tab draws starts its clock at its first frame, so the parts join frame-exact.
 */
export const GRAPHIC_OPAQUE_CODEC_ARGS = [
  "-vf", "scale=out_color_matrix=bt709:out_range=tv,format=yuv420p,setparams=range=tv:colorspace=bt709:color_primaries=bt709:color_trc=bt709",
  "-c:v", "libx264", "-preset", "fast", "-crf", "10", "-bf", "0", "-pix_fmt", "yuv420p", "-profile:v", "high",
  "-movflags", "+faststart",
  "-color_range", "tv", "-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709",
];

export type GraphicFormat = "png" | "mp4" | "mov";

/**
 * Installed before the graphic's own scripts run so any autonomous `requestAnimationFrame` or `setInterval` loop
 * (for example, a live-preview tick beside `window.scarletSeek`) can be cleanly frozen once the page loads, preventing
 * wall-clock ticks from firing during `Page.captureScreenshot` and flashing another moment over the sought frame.
 */
const GRAPHIC_CLOCK_GUARD = String.raw`(() => {
  const origRaf = window.requestAnimationFrame.bind(window);
  const origCaf = window.cancelAnimationFrame.bind(window);
  const origSetTimeout = window.setTimeout.bind(window);
  const origClearTimeout = window.clearTimeout.bind(window);
  const origSetInterval = window.setInterval.bind(window);
  const origClearInterval = window.clearInterval.bind(window);
  const rafCancels = new Map();
  const intervals = new Set();
  let nextSyntheticId = 1_000_000_000;
  let frozen = false;
  let inSeek = false;
  let seekMs = 0;
  window.requestAnimationFrame = (cb) => {
    if (frozen) {
      if (!inSeek) return 0;
      const id = nextSyntheticId++;
      const timer = origSetTimeout(() => {
        rafCancels.delete(id);
        if (!inSeek) return;
        cb(seekMs);
      }, 0);
      rafCancels.set(id, () => origClearTimeout(timer));
      return id;
    }
    let id = 0;
    id = origRaf((ts) => {
      rafCancels.delete(id);
      if (frozen && !inSeek) return;
      cb(ts);
    });
    rafCancels.set(id, () => origCaf(id));
    return id;
  };
  window.cancelAnimationFrame = (id) => {
    const cancel = rafCancels.get(id);
    if (cancel) {
      rafCancels.delete(id);
      cancel();
    } else {
      origCaf(id);
    }
  };
  window.setInterval = (...args) => {
    if (frozen) return 0;
    const id = origSetInterval(...args);
    intervals.add(id);
    return id;
  };
  window.clearInterval = (id) => {
    intervals.delete(id);
    origClearInterval(id);
  };
  const cancelRafs = () => {
    for (const cancel of rafCancels.values()) cancel();
    rafCancels.clear();
  };
  window.__scarletClock = {
    freeze() {
      frozen = true;
      cancelRafs();
      for (const id of intervals) origClearInterval(id);
      intervals.clear();
    },
    beginSeek(ms) {
      seekMs = ms;
      inSeek = true;
    },
    endSeek() {
      inSeek = false;
      cancelRafs();
    },
    waitPaint() {
      if (document.visibilityState !== "visible") return Promise.resolve();
      return new Promise((resolve) => {
        let done = false;
        let raf1 = 0, raf2 = 0;
        const finish = () => {
          if (done) return;
          done = true;
          origClearTimeout(timer);
          if (raf1) origCaf(raf1);
          if (raf2) origCaf(raf2);
          resolve();
        };
        // Safety cap in case a headless display environment ever stalls vsync (generous so busy CI never fires early).
        const timer = origSetTimeout(finish, 2_000);
        raf1 = origRaf(() => {
          raf1 = 0;
          raf2 = origRaf(() => { raf2 = 0; finish(); });
        });
      });
    },
  };
})();`;

/** Runs in the page once it has loaded: waits for its fonts and pictures, pauses its clock, and finds fonts it asked for and didn't get. */
const PREPARE = String.raw`(async () => {
  const disableTransitions = () => {
    if (document.getElementById("__scarlet_no_transitions")) return;
    const style = document.createElement("style");
    style.id = "__scarlet_no_transitions";
    style.textContent = "*, *::before, *::after { transition: none !important; transition-duration: 0s !important; transition-delay: 0s !important; }";
    (document.head || document.documentElement)?.appendChild(style);
  };
  const isCssTransition = (a) => typeof CSSTransition !== "undefined" && a instanceof CSSTransition;
  const settleAnimations = (hasSeek) => {
    for (const svg of document.querySelectorAll("svg")) if (typeof svg.pauseAnimations === "function") svg.pauseAnimations();
    for (const a of document.getAnimations()) {
      if (hasSeek && isCssTransition(a)) a.finish();
      else a.pause();
    }
  };
  const freezeIfSeek = () => {
    if (typeof window.scarletSeek !== "function") return false;
    disableTransitions();
    window.__scarletClock?.freeze();
    return true;
  };
  settleAnimations(freezeIfSeek());
  await document.fonts.ready;
  await Promise.all([...document.images].map(img => img.decode().catch(() => undefined)));
  settleAnimations(freezeIfSeek());
  const hasDynamicMedia = () => {
    if (document.getAnimations().length) return true;
    if (document.querySelector("canvas, video, audio, iframe, object, embed, marquee, animate, animateTransform, animateMotion, set, input, textarea, select")) return true;
    for (const img of document.images) {
      if (/\.(gif|apng)\b|image\/(gif|apng)/i.test(img.currentSrc || img.src || "")) return true;
    }
    return false;
  };
  const sheetState = () => {
    let out = "";
    try {
      for (const s of document.styleSheets) {
        for (const r of s.cssRules) {
          const t = r.cssText;
          if (/\.(gif|apng)\b|image\/(gif|apng)/i.test(t)) return null;
          out += t + "\n";
        }
      }
    } catch { return null; }
    return out;
  };
  const scrollState = () => {
    let out = "";
    for (const el of document.querySelectorAll("*")) {
      if (el.shadowRoot) return null;
      if (el.scrollTop || el.scrollLeft) out += el.tagName + ":" + el.scrollTop + "," + el.scrollLeft + ";";
    }
    return out;
  };
  let mutObs = null;
  let pendingRecords = [];
  const ensureObserver = () => {
    if (mutObs) return mutObs;
    mutObs = new MutationObserver(recs => { pendingRecords.push(...recs); });
    mutObs.observe(document.documentElement, {
      subtree: true, childList: true, characterData: true, characterDataOldValue: true, attributes: true, attributeOldValue: true,
    });
    return mutObs;
  };
  window.__scarletFrame = async (ms, waitPaint = true, detectChange = false) => {
    const hasSeek = freezeIfSeek();
    let track = Boolean(detectChange && hasSeek && !hasDynamicMedia());
    let prevSheets = null, prevScroll = null;
    if (track) {
      prevSheets = sheetState();
      prevScroll = scrollState();
      if (prevSheets === null || prevScroll === null) track = false;
      else { ensureObserver().takeRecords(); pendingRecords = []; }
    }
    if (hasSeek) {
      window.__scarletClock?.beginSeek(ms);
      try { await window.scarletSeek(ms / 1000); }
      finally { window.__scarletClock?.endSeek(); }
    }
    for (const a of document.getAnimations()) {
      if (hasSeek && isCssTransition(a)) a.finish();
      else { a.pause(); a.currentTime = ms; }
    }
    for (const svg of document.querySelectorAll("svg")) if (typeof svg.setCurrentTime === "function") svg.setCurrentTime(ms / 1000);
    if (track) {
      const records = pendingRecords.concat(mutObs.takeRecords());
      pendingRecords = [];
      let dirty = hasDynamicMedia();
      if (!dirty) {
        const attrOld = new Map();
        const textOld = new Map();
        for (const r of records) {
          if (r.type === "childList") { dirty = true; break; }
          if (r.type === "characterData") {
            if (!textOld.has(r.target)) textOld.set(r.target, r.oldValue);
          } else if (r.type === "attributes" && r.attributeName) {
            let m = attrOld.get(r.target);
            if (!m) { m = new Map(); attrOld.set(r.target, m); }
            if (!m.has(r.attributeName)) m.set(r.attributeName, r.oldValue);
          }
        }
        if (!dirty) {
          for (const [node, old] of textOld) if (node.nodeValue !== old) { dirty = true; break; }
        }
        if (!dirty) {
          for (const [el, attrs] of attrOld) {
            for (const [name, old] of attrs) {
              if (el.getAttribute(name) !== old) { dirty = true; break; }
            }
            if (dirty) break;
          }
        }
        if (!dirty) {
          const nextSheets = sheetState();
          const nextScroll = scrollState();
          if (nextSheets !== prevSheets || nextScroll !== prevScroll) dirty = true;
        }
      }
      if (!dirty) return false;
    }
    document.body && document.body.getBoundingClientRect();
    // Wait for Chrome to commit and rasterize the sought frame before Page.captureScreenshot reads the surface:
    // under multi-tab 4K rendering in chrome-headless-shell, capturing right after layout can grab frames before
    // newly transformed layers finish painting, making scrolling background text rows flicker out (2026-12-02).
    if (waitPaint && window.__scarletClock?.waitPaint) await window.__scarletClock.waitPaint();
    return true;
  };
  const generic = new Set(["serif","sans-serif","monospace","cursive","fantasy","system-ui","ui-serif","ui-sans-serif","ui-monospace","ui-rounded","emoji","math","fangsong","-apple-system","blinkmacsystemfont","inherit","initial","unset"]);
  const asked = new Map();
  const walker = document.createTreeWalker(document.body || document.documentElement, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const text = node.textContent.trim();
    if (!text || !node.parentElement) continue;
    const first = getComputedStyle(node.parentElement).fontFamily.split(",")[0].trim().replace(/^["']|["']$/g, "");
    if (first && !generic.has(first.toLowerCase()) && !asked.has(first)) asked.set(first, text.slice(0, 40));
  }
  const canvas = document.createElement("canvas").getContext("2d");
  const width = (font) => { canvas.font = font; return canvas.measureText("Hamburgefonstiv 0123 WMQ").width; };
  const missing = [];
  for (const [family, sample] of asked) {
    const faces = [...document.fonts].filter(f => f.family.replace(/^["']|["']$/g, "") === family);
    if (faces.length) {
      await Promise.all(faces.map(f => f.load().catch(() => undefined)));
      if (faces.some(f => f.status === "loaded")) continue;
    } else if (["monospace", "serif"].some(g => width('72px "' + family + '", ' + g) !== width("72px " + g))) continue;
    missing.push({ family, sample });
  }
  // With a font missing, which common families this machine does have, so one can be chosen without guessing.
  const common = ["Helvetica Neue","Helvetica","Arial","Avenir Next","Avenir","Futura","Gill Sans","Optima","Verdana","Tahoma","Trebuchet MS","Segoe UI","Calibri","Roboto","Open Sans","Lato","Montserrat","Inter","SF Pro Display","SF Pro Text","Georgia","Times New Roman","Palatino","Baskerville","Didot","Garamond","Menlo","Courier New","DejaVu Sans","Liberation Sans","Noto Sans","Ubuntu"];
  const installed = missing.length ? common.filter(family => ["monospace", "serif"].some(g => width('72px "' + family + '", ' + g) !== width("72px " + g))) : [];
  return { missing, installed };
})()`;

export interface MissingFont {
  /** The family the page asked for first, which the browser couldn't load or find installed. */
  family: string;
  /** Some of the text it was asked for. */
  sample: string;
}

/**
 * Whether nothing on the page can change with time: no clock of its own, no animation, transition or SVG animation,
 * and nothing that plays by itself. Runs after PREPARE, so every animation the page declares already exists.
 */
const STILL = String.raw`(() => {
  if (typeof window.scarletSeek === "function" || document.getAnimations().length) return false;
  if (document.querySelector("script, video, audio, canvas, iframe, object, embed, marquee, animate, animateTransform, animateMotion, set")) return false;
  const moving = /\.(gif|apng|webp|avif)\b|image\/(gif|apng|webp|avif)/i;
  if (moving.test(document.documentElement.outerHTML)) return false;
  for (const sheet of document.styleSheets) {
    try { for (const rule of sheet.cssRules) if (moving.test(rule.cssText)) return false; } catch { return false; }
  }
  return true;
})()`;

/**
 * Whether the page's root canvas is opaque at the current frame, with no root animations that could introduce
 * transparency or clip the viewport. Returns `"solid"` for a full-viewport solid CSS `backgroundColor`, `"backdrop"`
 * for a full-viewport visual backdrop (`backgroundImage`, `<canvas>`, `<img>`, `<svg>`) whose pixels must be checked
 * across samples, or `false` otherwise. Always paired with pixel-level alpha verification on rendered frames.
 */
const OPAQUE_ROOT = String.raw`(() => {
  const html = document.documentElement;
  const body = document.body;
  if (!html) return false;
  const animated = new Set();
  for (const a of document.getAnimations()) {
    const t = a.effect && a.effect.target;
    if (t) animated.add(t);
  }
  if (animated.has(html) || (body && animated.has(body))) return false;
  const solidBg = (bg) => {
    if (!bg || bg === "transparent") return false;
    const comma = /^rgba?\(\s*[\d.]+\s*,\s*[\d.]+\s*,\s*[\d.]+(?:\s*,\s*([\d.]+))?\s*\)$/.exec(bg);
    if (comma) return comma[1] === undefined ? true : parseFloat(comma[1]) >= 1;
    // Modern CSS Color 4 syntax (rgb(r g b / a), color(srgb ...), oklch(...), lab(...), etc.).
    const modern = /^(?:rgba?|hsla?|hwb|lab|lch|oklab|oklch|color)\(([^)]+)\)$/i.exec(bg);
    if (!modern) return false;
    const slash = modern[1].split("/");
    if (slash.length === 1) return true;
    const rawAlpha = slash[1].trim();
    const alpha = rawAlpha.endsWith("%") ? parseFloat(rawAlpha) / 100 : parseFloat(rawAlpha);
    return Number.isFinite(alpha) && alpha >= 1;
  };
  const cleanBox = (el) => {
    const s = getComputedStyle(el);
    if (parseFloat(s.opacity) < 1) return false;
    if (s.visibility !== "visible" || s.display === "none") return false;
    if (s.clipPath !== "none" || s.maskImage !== "none" || (s.webkitMaskImage && s.webkitMaskImage !== "none")) return false;
    if (s.transform !== "none" || s.filter !== "none" || s.mixBlendMode !== "normal") return false;
    if (s.borderRadius !== "0px") return false;
    return s;
  };
  const coversViewport = (el) => {
    const r = el.getBoundingClientRect();
    return r.left <= 0 && r.top <= 0 && r.right >= window.innerWidth && r.bottom >= window.innerHeight;
  };
  const hasBackdrop = (el, s) =>
    (s.backgroundImage && s.backgroundImage !== "none") ||
    el.tagName === "CANVAS" || el.tagName === "IMG" || el.tagName === "SVG" || el.tagName === "svg";
  const hs = cleanBox(html);
  if (!hs) return false;
  if (solidBg(hs.backgroundColor)) return "solid";
  let backdrop = hasBackdrop(html, hs);
  if (!body) return backdrop ? "backdrop" : false;
  const bs = cleanBox(body);
  if (!bs) return backdrop ? "backdrop" : false;
  if (coversViewport(body)) {
    if (solidBg(bs.backgroundColor)) return "solid";
    if (hasBackdrop(body, bs)) backdrop = true;
  }
  // Also recognize a full-viewport opaque backdrop element inside a transparent html/body (e.g. a stage/paper layer,
  // full-bleed gradient, canvas, image, or SVG) when neither it nor its ancestors are animated, transformed, masked,
  // clipped, or semi-transparent.
  for (const el of body.querySelectorAll("*")) {
    if (animated.has(el)) continue;
    const s = cleanBox(el);
    if (!s || !coversViewport(el)) continue;
    const solid = solidBg(s.backgroundColor);
    const visual = !solid && hasBackdrop(el, s);
    if (!solid && !visual) continue;
    let ok = true;
    for (let p = el.parentElement; p && p !== body; p = p.parentElement) {
      if (animated.has(p) || !cleanBox(p)) { ok = false; break; }
    }
    if (!ok) continue;
    if (solid) return "solid";
    backdrop = true;
  }
  return backdrop ? "backdrop" : false;
})()`;

function openGraphicPage(browser: Browser, url: string, size: { width: number; height: number; scale: number }, signal?: AbortSignal): Promise<CdpPage> {
  const allowedOrigin = new URL(url).origin;
  return openPage(browser, url, size, signal, {
    beforeNavigateScript: GRAPHIC_CLOCK_GUARD,
    // Hold Chrome's animation clock from navigation. Waiting until load can
    // paint past frame zero or lose a short animation before we can seek it.
    pauseAnimations: true,
    // Keep each worker tab in its own headless window so full Chrome (--headless=new) never marks sibling tabs
    // hidden and stalls requestAnimationFrame inside waitPaint().
    newWindow: true,
    allowRequest: reqUrl => {
      if (reqUrl === "about:blank" || reqUrl.startsWith("data:") || reqUrl.startsWith("blob:")) return true;
      try { return new URL(reqUrl).origin === allowedOrigin; } catch { return false; }
    },
  });
}

async function prepare(browser: Browser, page: CdpPage) {
  return evaluate<{ missing: MissingFont[]; installed: string[] }>(browser, page, PREPARE);
}

async function captureFrame(browser: Browser, page: CdpPage): Promise<Buffer> {
  const { data } = await browser.send("Page.captureScreenshot", { format: "png", optimizeForSpeed: true, captureBeyondViewport: false, fromSurface: true }, page.sessionId) as { data: string };
  return Buffer.from(data, "base64");
}

/** A visible piece of a raster image, in original pixels and page pixels, before output scaling. */
export interface GraphicImageSample {
  path: string;
  sourceWidth: number;
  sourceHeight: number;
  width: number;
  height: number;
  naturalWidth?: number;
  naturalHeight?: number;
  /** Visible crop region in 0..1 fractions of the source image. */
  sourceLeft?: number;
  sourceTop?: number;
  sourceRight?: number;
  sourceBottom?: number;
  opacity?: number;
}

// Read the image after the page has positioned it. In particular, an overflow-hidden tile can
// show a tiny part of a much larger screenshot. The image's scale survives that clipping.
const IMAGE_SAMPLES = String.raw`(() => {
  const samples = [];
  for (const img of document.images) {
    const url = img.currentSrc || img.src;
    if (!url || url.startsWith("data:") || /\.svg(?:[?#]|$)/i.test(url)) continue;
    const style = getComputedStyle(img);
    if (style.visibility !== "visible" || style.imageRendering === "pixelated" || !img.naturalWidth || !img.naturalHeight) continue;
    let opacity = parseFloat(style.opacity);
    if (!(opacity > 0)) continue;
    const box = img.getBoundingClientRect();
    let left = Math.max(0, box.left), top = Math.max(0, box.top);
    let right = Math.min(innerWidth, box.right), bottom = Math.min(innerHeight, box.bottom);
    for (let p = img.parentElement; p; p = p.parentElement) {
      const s = getComputedStyle(p);
      const pop = parseFloat(s.opacity);
      if (Number.isFinite(pop)) opacity *= pop;
      if (!(opacity > 0)) { right = left; break; }
      if (s.overflowX === "visible" && s.overflowY === "visible") continue;
      const clip = p.getBoundingClientRect();
      if (s.overflowX !== "visible") { left = Math.max(left, clip.left); right = Math.min(right, clip.right); }
      if (s.overflowY !== "visible") { top = Math.max(top, clip.top); bottom = Math.min(bottom, clip.bottom); }
    }
    if (right <= left || bottom <= top) continue;
    let x = box.width / img.naturalWidth, y = box.height / img.naturalHeight;
    if (style.objectFit === "contain") x = y = Math.min(x, y);
    if (style.objectFit === "cover") x = y = Math.max(x, y);
    if (style.objectFit === "none") x = y = 1;
    if (style.objectFit === "scale-down") x = y = Math.min(1, x, y);
    const drawW = img.naturalWidth * x, drawH = img.naturalHeight * y;
    if (!(drawW > 0) || !(drawH > 0)) continue;
    const offX = (box.width - drawW) / 2, offY = (box.height - drawH) / 2;
    const visL = Math.max(left, box.left + offX), visT = Math.max(top, box.top + offY);
    const visR = Math.min(right, box.left + offX + drawW), visB = Math.min(bottom, box.top + offY + drawH);
    if (visR <= visL || visB <= visT) continue;
    const width = visR - visL, height = visB - visT;
    const sourceLeft = Math.max(0, Math.min(1, (visL - (box.left + offX)) / drawW));
    const sourceTop = Math.max(0, Math.min(1, (visT - (box.top + offY)) / drawH));
    const sourceRight = Math.max(0, Math.min(1, (visR - (box.left + offX)) / drawW));
    const sourceBottom = Math.max(0, Math.min(1, (visB - (box.top + offY)) / drawH));
    samples.push({
      path: new URL(url).pathname,
      width,
      height,
      sourceWidth: width / x,
      sourceHeight: height / y,
      naturalWidth: img.naturalWidth,
      naturalHeight: img.naturalHeight,
      sourceLeft,
      sourceTop,
      sourceRight,
      sourceBottom,
      opacity,
    });
  }
  return samples;
})()`;

/** Legibility and visual-craft problems spotted on a rendered graphic frame: bare text, unbacked split crops, skinny headline strips, small screenshot text, invisible highlights, bare text-and-arrow cards, flat unseparated dark boxes, or plain text-only floating cards. */
export interface GraphicLegibilitySample {
  /** Visible text with no solid or frosted backing card, pill, or panel behind it. */
  unbackedText: Array<{ text: string }>;
  /** Multiple clipped strips from the same screenshot floating with transparent gaps and no backing panel or card. */
  unbackedImageStrips: Array<{ path: string; count: number }>;
  /** Screenshot cropped into a thin horizontal headline-only strip that reads too small and loses article context. */
  skinnyImageCrops: Array<{ path: string; width: number; height: number; aspect: number; sourceHeightFraction: number }>;
  /** Document/webpage screenshot whose rendered text lines measure too small to read comfortably at 1080p. */
  smallTextImages?: Array<{
    path: string;
    width: number;
    height: number;
    /** Transition-weighted median text line ink height normalized to 1080p pixels. */
    medianLinePx: number;
    /** Tallest text line ink height normalized to 1080p pixels. */
    maxLinePx: number;
    lineCount: number;
    /** A borderline paragraph, with closely spaced lines measured center to center at 1080p. */
    lineSpacingPx?: number;
    /** Visible crop in 0..1 source coordinates so callers can cross-check against exact metadata. */
    sourceLeft: number;
    sourceTop: number;
    sourceRight: number;
    sourceBottom: number;
  }>;
  /** Highlight bar or mark that blends into its underlying surface (multiply over dark, or near-invisible contrast). */
  invisibleHighlights: Array<{ reason: "multiply-on-dark" | "low-contrast"; surfaceLum: number; blendMode: string }>;
  /** Plain text card relying on raw Unicode trend arrows (↑/↓/▲/▼) with no real visual element (SVG, image, or canvas). */
  bareArrowTextCards: Array<{ text: string }>;
  /** Flat dark floating card over a transparent canvas with no rim/border, shadow, blur, gradient, edge-fade scrim, or visual element. */
  flatDarkCards: Array<{ text: string; width: number; height: number }>;
  /** Floating overlay box containing only plain text (such as a typed-out quote, arrow box, or word list) with no real screenshot, photo, or drawn visual. */
  plainTextCards: Array<{ width: number; height: number; lines: number; words: number; text: string; reason: "quote-box" | "arrow-box" | "text-only-card" }>;
}

const LEGIBILITY_SAMPLES = String.raw`(() => {
  const unbackedText = [];
  const unbackedImageStrips = [];
  const skinnyImageCrops = [];
  const smallTextImages = [];
  const invisibleHighlights = [];
  const bareArrowTextCards = [];
  const flatDarkCards = [];
  const plainTextCards = [];
  const parseColor = (str) => {
    if (!str || str === "transparent" || str === "none") return { r: 0, g: 0, b: 0, a: 0 };
    let m = /^rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)(?:\s*,\s*([\d.]+))?\s*\)$/i.exec(str);
    if (m) return { r: +m[1], g: +m[2], b: +m[3], a: m[4] === undefined ? 1 : +m[4] };
    m = /^rgba?\(\s*([\d.]+)\s+([\d.]+)\s+([\d.]+)(?:\s*\/\s*([\d.]+%?))?\s*\)$/i.exec(str);
    if (m) {
      let a = 1;
      if (m[4] !== undefined) a = m[4].endsWith("%") ? parseFloat(m[4]) / 100 : +m[4];
      return { r: +m[1], g: +m[2], b: +m[3], a };
    }
    m = /^color\(\s*srgb\s+([\d.]+)\s+([\d.]+)\s+([\d.]+)(?:\s*\/\s*([\d.]+%?))?\s*\)$/i.exec(str);
    if (m) {
      let a = 1;
      if (m[4] !== undefined) a = m[4].endsWith("%") ? parseFloat(m[4]) / 100 : +m[4];
      return { r: +m[1] * 255, g: +m[2] * 255, b: +m[3] * 255, a };
    }
    return { r: 0, g: 0, b: 0, a: 0 };
  };
  const lum = (r, g, b) => 0.2126 * r + 0.7152 * g + 0.0722 * b;
  const styles = new Map();
  const getStyle = (el) => {
    let s = styles.get(el);
    if (!s) { s = getComputedStyle(el); styles.set(el, s); }
    return s;
  };
  const effOps = new Map();
  const getEffOp = (el) => {
    if (effOps.has(el)) return effOps.get(el);
    let op = 1;
    for (let p = el; p; p = p.parentElement) {
      const s = getStyle(p);
      if (s.display === "none") { op = 0; break; }
      const v = parseFloat(s.opacity);
      if (Number.isFinite(v)) op *= v;
      if (!(op > 0)) { op = 0; break; }
    }
    effOps.set(el, op);
    return op;
  };
  const getZ = (el) => {
    for (let p = el; p && p !== document.documentElement; p = p.parentElement) {
      const s = getStyle(p);
      if (s.zIndex !== "auto") {
        const n = parseInt(s.zIndex, 10);
        if (Number.isFinite(n)) return n;
      }
    }
    return 0;
  };
  const ancestorClippedBox = (el, baseRect) => {
    const r = baseRect || el.getBoundingClientRect();
    let left = r.left, top = r.top, right = r.right, bottom = r.bottom;
    for (let p = el.parentElement; p && p !== document.body && p !== document.documentElement; p = p.parentElement) {
      const s = getStyle(p);
      if (s.overflowX === "visible" && s.overflowY === "visible") continue;
      const c = p.getBoundingClientRect();
      // Ignore viewport-sized stage wrappers so edge-sliding entrances still report their true off-screen fraction.
      if (c.left <= 0 && c.top <= 0 && c.right >= innerWidth && c.bottom >= innerHeight) continue;
      if (s.overflowX !== "visible") { left = Math.max(left, c.left); right = Math.min(right, c.right); }
      if (s.overflowY !== "visible") { top = Math.max(top, c.top); bottom = Math.min(bottom, c.bottom); }
    }
    if (right <= left || bottom <= top) return null;
    return { left, top, right, bottom, width: right - left, height: bottom - top };
  };
  const clippedBox = (el, baseRect) => {
    const a = ancestorClippedBox(el, baseRect);
    if (!a) return null;
    const left = Math.max(0, a.left), top = Math.max(0, a.top);
    const right = Math.min(innerWidth, a.right), bottom = Math.min(innerHeight, a.bottom);
    if (right <= left || bottom <= top) return null;
    const w = right - left, h = bottom - top;
    return { left, top, right, bottom, width: w, height: h, inView: (w * h) / (a.width * a.height) };
  };
  const overlapArea = (a, b) => {
    const w = Math.min(a.right, b.right) - Math.max(a.left, b.left);
    const h = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
    return w > 0 && h > 0 ? w * h : 0;
  };
  const overlapRatio = (inner, outer) => {
    const area = inner.width * inner.height;
    return area > 0 ? overlapArea(inner, outer) / area : 0;
  };
  const bgImageInfo = (s) => {
    const bi = s.backgroundImage;
    if (!bi || bi === "none") return { backed: false, fill: null };
    const sz = (s.backgroundSize || "").trim();
    if (/^0(?:%|px|em|rem)?(?:\s|$)/i.test(sz)) return { backed: false, fill: null };
    if (/url\(/i.test(bi)) return { backed: true, fill: null };
    const stops = bi.match(/rgba?\([^)]+\)|color\([^)]+\)/gi) || [];
    let best = null;
    for (const st of stops) {
      const c = parseColor(st);
      if (!best || c.a > best.a) best = c;
    }
    return { backed: Boolean(best && best.a >= 0.55), fill: best };
  };

  const all = [document.documentElement, ...(document.body ? [document.body, ...document.body.querySelectorAll("*")] : [])];
  const orderOf = new Map();
  const backers = [];
  const visibleImages = [];
  const scrims = [];
  const viewportBox = { left: 0, top: 0, right: innerWidth, bottom: innerHeight, width: innerWidth, height: innerHeight };
  let rootBacked = false;
  let hasVisualMedia = false;

  for (let idx = 0; idx < all.length; idx++) {
    const el = all[idx];
    if (!el) continue;
    orderOf.set(el, idx);
    const s = getStyle(el);
    if (s.display === "none" || s.visibility !== "visible") continue;
    const tag = el.tagName.toUpperCase();
    // Detect real visual media (images, canvas, video, or substantive vector SVGs) even while an element is fading in,
    // so staggered SVG reveals never trip the bare-text-card checks on early entrance frames.
    if (!hasVisualMedia) {
      if (tag === "IMG" && el.naturalWidth && el.naturalHeight) {
        const r = el.getBoundingClientRect();
        if (r.width >= 16 && r.height >= 16) hasVisualMedia = true;
      } else if (tag === "CANVAS" || tag === "VIDEO") {
        const r = el.getBoundingClientRect();
        if (r.width >= 16 && r.height >= 16) hasVisualMedia = true;
      } else if (tag === "SVG") {
        const r = el.getBoundingClientRect();
        if (r.width >= 14 && r.height >= 14 && el.querySelector("path, polyline, polygon, line, rect, circle, ellipse")) {
          hasVisualMedia = true;
        }
      } else if (el !== document.documentElement && el !== document.body && /url\(/i.test(s.backgroundImage || "")) {
        const r = el.getBoundingClientRect();
        if (r.width >= 16 && r.height >= 16) hasVisualMedia = true;
      }
    }
    const effOp = getEffOp(el);
    if (effOp < 0.15) continue;
    const isRoot = el === document.documentElement || el === document.body;
    const bgClipText = s.backgroundClip === "text" || s.webkitBackgroundClip === "text";
    const bgc = parseColor(s.backgroundColor);
    const bgi = bgImageInfo(s);

    if (!isRoot && !bgClipText && s.backgroundImage && s.backgroundImage !== "none" && !/url\(/i.test(s.backgroundImage) && bgi.fill && bgi.fill.a >= 0.25) {
      const box = clippedBox(el);
      if (box && box.width >= 32 && box.height >= 32) {
        scrims.push({ el, order: idx, z: getZ(el), box, effOp });
      }
    }

    if (isRoot) {
      if (!bgClipText && (bgc.a >= 0.55 || bgi.backed)) {
        if (effOp >= 0.55) rootBacked = true;
        backers.push({ el, order: idx, z: 0, box: viewportBox, effOp, isImage: false, rgb: bgc.a >= 0.55 ? bgc : bgi.fill });
      }
      continue;
    }

    if (tag === "IMG") {
      if (el.naturalWidth && el.naturalHeight) {
        const box = clippedBox(el);
        if (box && box.width >= 2 && box.height >= 2) {
          const full = el.getBoundingClientRect();
          let sx = full.width / el.naturalWidth, sy = full.height / el.naturalHeight;
          if (s.objectFit === "contain") sx = sy = Math.min(sx, sy);
          if (s.objectFit === "cover") sx = sy = Math.max(sx, sy);
          if (s.objectFit === "none") sx = sy = 1;
          if (s.objectFit === "scale-down") sx = sy = Math.min(1, sx, sy);
          const drawW = el.naturalWidth * sx, drawH = el.naturalHeight * sy;
          const offX = (full.width - drawW) / 2, offY = (full.height - drawH) / 2;
          const info = { el, order: idx, z: getZ(el), box, full, sx, sy, drawW, drawH, offX, offY, effOp, url: el.currentSrc || el.src || "" };
          visibleImages.push(info);
          backers.push({ el, order: idx, z: info.z, box, effOp, isImage: true, rgb: null });
        }
      }
      continue;
    }

    if (tag === "CANVAS" || tag === "VIDEO") {
      const box = clippedBox(el);
      if (box) backers.push({ el, order: idx, z: getZ(el), box, effOp, isImage: true, rgb: null });
      continue;
    }

    if (el instanceof SVGElement) {
      if (/^(RECT|POLYGON|PATH|CIRCLE|ELLIPSE)$/i.test(tag)) {
        const fill = parseColor(s.fill);
        const fop = parseFloat(s.fillOpacity);
        const a = fill.a * (Number.isFinite(fop) ? fop : 1);
        if (a >= 0.55) {
          const box = clippedBox(el);
          if (box && box.width >= 4 && box.height >= 4) {
            backers.push({ el, order: idx, z: getZ(el), box, effOp, isImage: false, rgb: fill });
          }
        }
      }
      continue;
    }

    if (!bgClipText && (bgc.a >= 0.55 || bgi.backed)) {
      const box = clippedBox(el);
      if (box && box.width >= 4 && box.height >= 4) {
        backers.push({ el, order: idx, z: getZ(el), box, effOp, isImage: false, rgb: bgc.a >= 0.55 ? bgc : bgi.fill });
      }
    }
  }

  const isBehind = (b, el) => {
    if (b.el === el || b.el.contains(el)) return true;
    if (el.contains(b.el)) return false;
    const tz = getZ(el), to = orderOf.get(el) ?? 0;
    return b.z < tz || (b.z === tz && b.order < to);
  };

  // 1. Bare / transparent text with no backing card, pill, or panel behind it.
  if (!rootBacked && document.body) {
    const seen = new Set();
    const range = document.createRange();
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      if (unbackedText.length >= 5) break;
      const text = (node.textContent || "").trim();
      if (!text) continue;
      const el = node.parentElement;
      if (!el) continue;
      const tag = el.tagName.toUpperCase();
      if (tag === "SCRIPT" || tag === "STYLE" || tag === "NOSCRIPT" || tag === "TEMPLATE" || tag === "TITLE") continue;
      const s = getStyle(el);
      if (s.visibility !== "visible") continue;
      const effOp = getEffOp(el);
      if (effOp < 0.15) continue;
      const ink = el instanceof SVGElement ? parseColor(s.fill) : parseColor(s.color);
      if (ink.a < 0.05) continue;
      let rect;
      if (el instanceof SVGElement) rect = el.getBoundingClientRect();
      else { range.selectNodeContents(node); rect = range.getBoundingClientRect(); }
      const box = clippedBox(el, rect);
      if (!box || box.width < 2 || box.height < 2 || box.inView < 0.5) continue;
      const backed = backers.some(b => b.effOp >= effOp * 0.5 && isBehind(b, el) && overlapRatio(box, b.box) >= 0.7);
      if (!backed) {
        const snippet = text.slice(0, 60);
        if (!seen.has(snippet)) { seen.add(snippet); unbackedText.push({ text: snippet }); }
      }
    }
  }

  // 2. Detached clipped strips of the same screenshot floating over transparent canvas with gaps and no backing panel.
  if (!rootBacked && visibleImages.length >= 2) {
    const groups = new Map();
    for (const im of visibleImages) {
      if (!im.url || /\.svg(?:[?#]|$)/i.test(im.url)) continue;
      if (im.effOp < 0.25 || im.box.width < 30 || im.box.height < 12 || im.box.inView < 0.5) continue;
      const cropped = im.box.width < im.drawW - 4 || im.box.height < im.drawH - 4;
      if (!cropped) continue;
      let g = groups.get(im.url);
      if (!g) { g = []; groups.set(im.url, g); }
      g.push(im);
    }
    for (const [url, tiles] of groups) {
      if (tiles.length < 2) continue;
      const gaps = [];
      const byY = [...tiles].sort((a, b) => a.box.top - b.box.top);
      for (let i = 0; i < byY.length - 1; i++) {
        const a = byY[i], b = byY[i + 1];
        const l = Math.max(a.box.left, b.box.left), r = Math.min(a.box.right, b.box.right);
        if (b.box.top > a.box.bottom + 1 && r - l > 8) {
          gaps.push({ box: { left: l, top: a.box.bottom, right: r, bottom: b.box.top, width: r - l, height: b.box.top - a.box.bottom }, a, b });
        }
      }
      const byX = [...tiles].sort((a, b) => a.box.left - b.box.left);
      for (let i = 0; i < byX.length - 1; i++) {
        const a = byX[i], b = byX[i + 1];
        const t = Math.max(a.box.top, b.box.top), d = Math.min(a.box.bottom, b.box.bottom);
        if (b.box.left > a.box.right + 1 && d - t > 8) {
          gaps.push({ box: { left: a.box.right, top: t, right: b.box.left, bottom: d, width: b.box.left - a.box.right, height: d - t }, a, b });
        }
      }
      if (!gaps.length) continue;
      const unbackedGap = gaps.some(({ box, a, b }) => {
        const minOp = Math.min(a.effOp, b.effOp);
        return !backers.some(bk => !bk.isImage && bk.effOp >= minOp * 0.5 && isBehind(bk, a.el) && isBehind(bk, b.el) && overlapRatio(box, bk.box) >= 0.35);
      });
      if (unbackedGap) {
        let p = url;
        try { p = new URL(url).pathname; } catch {}
        unbackedImageStrips.push({ path: p, count: tiles.length });
      }
    }
  }

  // 2b. Single-source screenshots sliced into an ultra-thin horizontal ribbon (e.g. a narrow headline-only strip cut from a full webpage).
  if (visibleImages.length) {
    const croppedByUrl = new Map();
    for (const im of visibleImages) {
      if (!im.url || im.url.startsWith("data:") || /\.svg(?:[?#]|$)/i.test(im.url)) continue;
      if (im.effOp < 0.25 || im.box.width < 30 || im.box.height < 12 || im.box.inView < 0.5) continue;
      if (!(im.drawH > 0) || im.box.height >= im.drawH - 4) continue;
      let g = croppedByUrl.get(im.url);
      if (!g) { g = []; croppedByUrl.set(im.url, g); }
      g.push(im);
    }
    for (const [url, tiles] of croppedByUrl) {
      let left = Infinity, top = Infinity, right = -Infinity, bottom = -Infinity;
      let sourceHeightFraction = 0;
      for (const t of tiles) {
        left = Math.min(left, t.box.left);
        top = Math.min(top, t.box.top);
        right = Math.max(right, t.box.right);
        bottom = Math.max(bottom, t.box.bottom);
        sourceHeightFraction += t.box.height / t.drawH;
      }
      const w = right - left, h = bottom - top;
      sourceHeightFraction = Math.min(1, sourceHeightFraction);
      if (w <= 0 || h <= 0) continue;
      const aspect = w / h;
      if (w / innerWidth >= 0.20 && h / innerHeight < 0.22 && aspect >= 3.2 && sourceHeightFraction < 0.28) {
        let p = url;
        try { p = new URL(url).pathname; } catch {}
        skinnyImageCrops.push({
          path: p,
          width: Math.round(w),
          height: Math.round(h),
          aspect: Math.round(aspect * 10) / 10,
          sourceHeightFraction: Math.round(sourceHeightFraction * 1000) / 1000,
        });
      }
    }
  }

  // 2c. Document/webpage screenshots whose rendered text lines measure too small to read comfortably at 1080p
  // (e.g. a wide 4K desktop press release or article cropped into a narrow side/floating card).
  if (visibleImages.length) {
    const scaleTo1080 = 1080 / Math.max(1, innerHeight);
    let scanCache = window.__scarletTextScanCache;
    if (!scanCache) { scanCache = new Map(); window.__scarletTextScanCache = scanCache; }
    for (const im of visibleImages) {
      if (smallTextImages.length >= 4) break;
      if (!im.url || im.url.startsWith("data:") || /\.svg(?:[?#]|$)/i.test(im.url)) continue;
      if (im.effOp < 0.85 || im.box.inView < 0.85 || !(im.sx > 0) || !(im.sy > 0)) continue;
      const imgL = im.full.left + im.offX, imgT = im.full.top + im.offY;
      const visL = Math.max(im.box.left, imgL), visT = Math.max(im.box.top, imgT);
      const visR = Math.min(im.box.right, imgL + im.drawW), visB = Math.min(im.box.bottom, imgT + im.drawH);
      const visW = visR - visL, visH = visB - visT;
      if (visW < innerWidth * 0.18 || visH < innerHeight * 0.10) continue;
      const sx = Math.max(0, Math.min(im.el.naturalWidth - 1, (visL - imgL) / im.sx));
      const sy = Math.max(0, Math.min(im.el.naturalHeight - 1, (visT - imgT) / im.sy));
      const sw = Math.max(1, Math.min(im.el.naturalWidth - sx, visW / im.sx));
      const sh = Math.max(1, Math.min(im.el.naturalHeight - sy, visH / im.sy));
      const cw = Math.max(40, Math.min(1920, Math.round(visW * scaleTo1080)));
      const ch = Math.max(24, Math.min(1080, Math.round(visH * scaleTo1080)));
      const cacheKey = im.url + "|" + Math.round(sx / 4) + "|" + Math.round(sy / 4) + "|" + Math.round(sw / 4) + "|" + Math.round(sh / 4) + "|" + Math.round(cw / 6) + "|" + Math.round(ch / 6);
      let scan = scanCache.get(cacheKey);
      if (scan === undefined) {
        scan = null;
        try {
          let canvas = window.__scarletTextCanvas;
          if (!canvas) { canvas = document.createElement("canvas"); window.__scarletTextCanvas = canvas; }
          if (canvas.width !== cw) canvas.width = cw;
          if (canvas.height !== ch) canvas.height = ch;
          const ctx = canvas.getContext("2d", { willReadFrequently: true });
          ctx.clearRect(0, 0, cw, ch);
          ctx.imageSmoothingEnabled = true;
          ctx.imageSmoothingQuality = "high";
          ctx.drawImage(im.el, sx, sy, sw, sh, 0, 0, cw, ch);
          const data = ctx.getImageData(0, 0, cw, ch).data;
          const totalPx = cw * ch;
          const bins = new Uint32Array(32);
          const gray = new Uint8Array(totalPx);
          const opaqueMask = new Uint8Array(totalPx);
          let opaquePx = 0;
          for (let i = 0, p = 0; p < totalPx; i += 4, p++) {
            const a = data[i + 3];
            if (a >= 200) {
              const g = (0.2126 * data[i] + 0.7152 * data[i + 1] + 0.0722 * data[i + 2]) | 0;
              gray[p] = g;
              opaqueMask[p] = 1;
              bins[g >> 3]++;
              opaquePx++;
            }
          }
          if (opaquePx / totalPx >= 0.80) {
            let peakBin = 0;
            for (let b = 1; b < 32; b++) if (bins[b] > bins[peakBin]) peakBin = b;
            let bgCount = 0;
            for (let b = Math.max(0, peakBin - 2); b <= Math.min(31, peakBin + 2); b++) bgCount += bins[b];
            const bgShare = bgCount / opaquePx;
            if (bgShare >= 0.65) {
              const bgLum = peakBin * 8 + 4;
              const mx = Math.max(4, Math.round(cw * 0.03));
              const my = Math.max(3, Math.round(ch * 0.02));
              const spanW = Math.max(1, cw - 2 * mx);
              const findLines = (contrast) => {
                const rowText = new Uint8Array(ch);
                const rowBg = new Uint8Array(ch);
                const rowTr = new Uint16Array(ch);
                for (let y = my; y < ch - my; y++) {
                  const off = y * cw;
                  let prev = 0, ink = 0, trans = 0;
                  for (let x = mx; x < cw - mx; x++) {
                    const p = off + x;
                    const cur = opaqueMask[p] && Math.abs(gray[p] - bgLum) > contrast ? 1 : 0;
                    if (cur) ink++;
                    if (cur !== prev) { trans++; prev = cur; }
                  }
                  rowTr[y] = trans;
                  if (ink <= spanW * 0.015) rowBg[y] = 1;
                  if (trans >= 10 && ink < spanW * 0.58) rowText[y] = 1;
                }
                const bands = [];
                let y = my;
                while (y < ch - my) {
                  if (!rowText[y]) { y++; continue; }
                  const y0 = y;
                  let maxTr = 0, sumTr = 0;
                  while (y < ch - my && rowText[y]) {
                    if (rowTr[y] > maxTr) maxTr = rowTr[y];
                    sumTr += rowTr[y];
                    y++;
                  }
                  let cleanAbove = false;
                  for (let k = Math.max(my, y0 - 3); k < y0; k++) if (rowBg[k]) { cleanAbove = true; break; }
                  let cleanBelow = false;
                  for (let k = y; k < Math.min(ch - my, y + 3); k++) if (rowBg[k]) { cleanBelow = true; break; }
                  const hBand = y - y0;
                  if (hBand >= 4 && hBand <= 72 && maxTr >= 14 && cleanAbove && cleanBelow) {
                    bands.push({ h: hBand, y0, y1: y, avgTr: sumTr / hBand, maxTr });
                  }
                }
                const merged = [];
                for (const b of bands) {
                  const prev = merged.length ? merged[merged.length - 1] : null;
                  if (prev && b.y0 - prev.y1 <= 2 && (b.h <= 5 || prev.h <= 5)) {
                    prev.y1 = b.y1;
                    prev.h = prev.y1 - prev.y0;
                    prev.avgTr = Math.max(prev.avgTr, b.avgTr);
                    prev.maxTr = Math.max(prev.maxTr, b.maxTr);
                  } else {
                    merged.push({ ...b });
                  }
                }
                return merged.filter(b => b.h >= 6);
              };
              // Downsampling can blur adjacent letters together until a line looks like a solid bar.
              // Keep faint text on the first pass. If it found too few lines, retry on the darker
              // (or lighter, on dark pages) cores of the strokes using the same cached pixels.
              let lines = findLines(26);
              if (lines.length < 3) lines = findLines(60);
              if (lines.length >= 3) {
                const weighted = [];
                let maxLinePx = 0;
                for (const l of lines) {
                  if (l.h > maxLinePx) maxLinePx = l.h;
                  const wCount = Math.max(1, Math.floor(l.avgTr / 10));
                  for (let k = 0; k < wCount; k++) weighted.push(l.h);
                }
                weighted.sort((a, b) => a - b);
                const medianLinePx = weighted[weighted.length >> 1];
                if ((medianLinePx <= 14 && maxLinePx <= 28) || (medianLinePx <= 12 && lines.length >= 4)) {
                  scan = { medianLinePx, maxLinePx, lineCount: lines.length };
                } else if (medianLinePx <= 21 && lines.length >= 4) {
                  // A passage can be cramped even when its letters are individually legible.
                  // Look for several close pairs, ignoring paragraph breaks and isolated labels.
                  const gaps = [];
                  for (let i = 1; i < lines.length; i++) {
                    const a = lines[i - 1], b = lines[i];
                    const gap = (b.y0 + b.y1 - a.y0 - a.y1) / 2;
                    if (gap <= 27) gaps.push(gap);
                  }
                  if (gaps.length >= 3) {
                    gaps.sort((a, b) => a - b);
                    scan = { medianLinePx, maxLinePx, lineCount: lines.length, lineSpacingPx: Math.round(gaps[gaps.length >> 1]) };
                  }
                }
              }
            }
          }
        } catch {}
        scanCache.set(cacheKey, scan);
      }
      if (scan) {
        let p = im.url;
        try { p = new URL(im.url).pathname; } catch {}
        smallTextImages.push({
          path: p,
          width: Math.round(visW),
          height: Math.round(visH),
          ...scan,
          sourceLeft: Math.round((sx / im.el.naturalWidth) * 10000) / 10000,
          sourceTop: Math.round((sy / im.el.naturalHeight) * 10000) / 10000,
          sourceRight: Math.round(((sx + sw) / im.el.naturalWidth) * 10000) / 10000,
          sourceBottom: Math.round(((sy + sh) / im.el.naturalHeight) * 10000) / 10000,
        });
      }
    }
  }

  // 3. Invisible highlights: multiply/darken over dark surfaces, or near-invisible contrast on explicit highlight elements.
  const sampleImageRgb = (im, box) => {
    try {
      const l = Math.max(box.left, im.box.left), t = Math.max(box.top, im.box.top);
      const r = Math.min(box.right, im.box.right), d = Math.min(box.bottom, im.box.bottom);
      if (r <= l || d <= t || !(im.sx > 0) || !(im.sy > 0)) return null;
      const sx = Math.max(0, Math.min(im.el.naturalWidth - 1, (l - (im.full.left + im.offX)) / im.sx));
      const sy = Math.max(0, Math.min(im.el.naturalHeight - 1, (t - (im.full.top + im.offY)) / im.sy));
      const sw = Math.max(1, Math.min(im.el.naturalWidth - sx, (r - l) / im.sx));
      const sh = Math.max(1, Math.min(im.el.naturalHeight - sy, (d - t) / im.sy));
      let canvas = window.__scarletSampleCanvas;
      if (!canvas) {
        canvas = document.createElement("canvas");
        canvas.width = 24;
        canvas.height = 8;
        window.__scarletSampleCanvas = canvas;
      }
      const ctx = canvas.getContext("2d", { willReadFrequently: true });
      ctx.clearRect(0, 0, 24, 8);
      ctx.drawImage(im.el, sx, sy, sw, sh, 0, 0, 24, 8);
      const data = ctx.getImageData(0, 0, 24, 8).data;
      const px = [];
      for (let i = 0; i < data.length; i += 4) {
        if (data[i + 3] >= 200) px.push([data[i], data[i + 1], data[i + 2], lum(data[i], data[i + 1], data[i + 2])]);
      }
      if (!px.length) return null;
      px.sort((a, b) => a[3] - b[3]);
      const mid = px[px.length >> 1];
      return { r: mid[0], g: mid[1], b: mid[2] };
    } catch { return null; }
  };

  const sampleSurfaceRgb = (el, box) => {
    for (let i = visibleImages.length - 1; i >= 0; i--) {
      const im = visibleImages[i];
      if (im.el === el || el.contains(im.el)) continue;
      if (!isBehind(im, el)) continue;
      if (overlapRatio(box, im.box) >= 0.5) {
        const sampled = sampleImageRgb(im, box);
        if (sampled) return sampled;
      }
    }
    for (let i = backers.length - 1; i >= 0; i--) {
      const bk = backers[i];
      if (bk.el === el || bk.isImage || !bk.rgb) continue;
      if (isBehind(bk, el) && overlapRatio(box, bk.box) >= 0.5) return bk.rgb;
    }
    return null;
  };

  const composite = (surf, fill, alpha, bm) => {
    const a = Math.max(0, Math.min(1, alpha));
    const ch = (s, f) => {
      if (bm === "multiply") return s * (1 - a) + (s * f / 255) * a;
      if (bm === "screen") return 255 - (255 - s) * (255 - f * a) / 255;
      if (bm === "darken") return Math.min(s, s * (1 - a) + f * a);
      if (bm === "lighten") return Math.max(s, s * (1 - a) + f * a);
      return s * (1 - a) + f * a;
    };
    return { r: ch(surf.r, fill.r), g: ch(surf.g, fill.g), b: ch(surf.b, fill.b) };
  };

  const hlClassRe = /(?:^|\s|[-_])(mark|hl|hl-line|highlight|highlighter)(?:$|\s|[-_])/i;
  for (let idx = 0; idx < all.length; idx++) {
    if (invisibleHighlights.length >= 4) break;
    const el = all[idx];
    if (!el || el === document.documentElement || el === document.body) continue;
    const tag = el.tagName.toUpperCase();
    if (tag === "IMG" || tag === "SVG" || tag === "CANVAS" || tag === "VIDEO" || tag === "SCRIPT" || tag === "STYLE") continue;
    const s = getStyle(el);
    if (s.visibility !== "visible" || s.display === "none") continue;
    const effOp = getEffOp(el);
    if (effOp < 0.25) continue;
    const box = clippedBox(el);
    if (!box || box.width < 12 || box.height < 4) continue;

    const bgc = parseColor(s.backgroundColor);
    const bgi = bgImageInfo(s);
    const fill = bgc.a >= 0.01 ? bgc : bgi.fill;
    if (!fill || fill.a < 0.01) continue;

    const bm = s.mixBlendMode || "normal";
    if ((bm === "multiply" || bm === "darken" || bm === "color-burn") && fill.a >= 0.25 && Math.max(fill.r, fill.g, fill.b) >= 140) {
      const surf = sampleSurfaceRgb(el, box);
      if (surf) {
        const sl = lum(surf.r, surf.g, surf.b);
        if (sl < 95) {
          invisibleHighlights.push({ reason: "multiply-on-dark", surfaceLum: Math.round(sl), blendMode: bm });
          continue;
        }
      }
    }

    const isExplicitMark = tag === "MARK" || (typeof el.className === "string" && hlClassRe.test(el.className));
    if (isExplicitMark && effOp >= 0.85) {
      const hasLine = parseFloat(s.borderBottomWidth) >= 2 || parseFloat(s.borderTopWidth) >= 2 || parseFloat(s.borderLeftWidth) >= 2;
      if (hasLine) continue;
      const surf = sampleSurfaceRgb(el, box);
      if (surf) {
        const out = composite(surf, fill, fill.a * effOp, bm);
        const lDelta = Math.abs(lum(out.r, out.g, out.b) - lum(surf.r, surf.g, surf.b));
        const rgbDelta = Math.max(Math.abs(out.r - surf.r), Math.abs(out.g - surf.g), Math.abs(out.b - surf.b));
        if (lDelta < 22 && rgbDelta < 28) {
          invisibleHighlights.push({ reason: "low-contrast", surfaceLum: Math.round(lum(surf.r, surf.g, surf.b)), blendMode: bm });
        }
      }
    }
  }

  // 4. Bare text-and-arrow cards: raw Unicode trend arrows (↑/↓/▲/▼) in plain text with no real visual element.
  if (!hasVisualMedia && document.body) {
    const trendArrowRe = /[↑↓↗↘↖↙⬆⬇▲▼△▽]/;
    const seen = new Set();
    const range = document.createRange();
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      if (bareArrowTextCards.length >= 3) break;
      const text = (node.textContent || "").trim();
      if (!text || !trendArrowRe.test(text)) continue;
      const el = node.parentElement;
      if (!el) continue;
      const tag = el.tagName.toUpperCase();
      if (tag === "SCRIPT" || tag === "STYLE" || tag === "NOSCRIPT" || tag === "TEMPLATE" || tag === "TITLE") continue;
      const s = getStyle(el);
      if (s.visibility !== "visible") continue;
      const effOp = getEffOp(el);
      if (effOp < 0.15) continue;
      const ink = el instanceof SVGElement ? parseColor(s.fill) : parseColor(s.color);
      if (ink.a < 0.05) continue;
      let rect;
      if (el instanceof SVGElement) rect = el.getBoundingClientRect();
      else { range.selectNodeContents(node); rect = range.getBoundingClientRect(); }
      const box = clippedBox(el, rect);
      if (!box || box.width < 2 || box.height < 2 || box.inView < 0.5) continue;
      const snippet = text.replace(/\s+/g, " ").slice(0, 80);
      if (!seen.has(snippet)) { seen.add(snippet); bareArrowTextCards.push({ text: snippet }); }
    }
  }

  // 5. Flat unseparated dark floating cards over a transparent canvas (no rim/border, shadow, blur, gradient, edge-fade scrim, or visual element).
  if (!rootBacked && !hasVisualMedia && document.body) {
    const hasBorderOrShadow = (el, fillLum) => {
      let cur = el;
      for (let depth = 0; depth < 3 && cur && cur !== document.body && cur !== document.documentElement; depth++, cur = cur.parentElement) {
        const s = getStyle(cur);
        if (depth === 0 && s.backgroundImage && s.backgroundImage !== "none") return true;
        if (s.boxShadow && s.boxShadow !== "none") return true;
        if (s.filter && /drop-shadow\(/i.test(s.filter)) return true;
        if ((s.backdropFilter && s.backdropFilter !== "none") || (s.webkitBackdropFilter && s.webkitBackdropFilter !== "none")) return true;
        for (const side of ["Top", "Right", "Bottom", "Left"]) {
          const bw = parseFloat(s["border" + side + "Width"]);
          if (bw >= 0.5 && s["border" + side + "Style"] !== "none") {
            const bc = parseColor(s["border" + side + "Color"]);
            if (bc.a >= 0.08 && Math.abs(lum(bc.r, bc.g, bc.b) - fillLum) >= 18) return true;
          }
        }
        const ow = parseFloat(s.outlineWidth);
        if (ow >= 0.5 && s.outlineStyle !== "none") {
          const oc = parseColor(s.outlineColor);
          if (oc.a >= 0.08 && Math.abs(lum(oc.r, oc.g, oc.b) - fillLum) >= 18) return true;
        }
      }
      return false;
    };
    const visibleTextInside = (rootEl) => {
      const parts = [];
      const walker = document.createTreeWalker(rootEl, NodeFilter.SHOW_TEXT);
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        const t = (node.textContent || "").trim();
        if (!t) continue;
        const p = node.parentElement;
        if (!p) continue;
        const tag = p.tagName.toUpperCase();
        if (tag === "SCRIPT" || tag === "STYLE" || tag === "NOSCRIPT" || tag === "TEMPLATE" || tag === "TITLE") continue;
        const ps = getStyle(p);
        if (ps.visibility !== "visible" || getEffOp(p) < 0.15) continue;
        parts.push(t.replace(/\s+/g, " "));
        if (parts.join(" ").length >= 80) break;
      }
      return parts.join(" ").slice(0, 80);
    };
    const seenCards = new Set();
    for (const bk of backers) {
      if (flatDarkCards.length >= 3) break;
      if (bk.isImage || bk.el === document.documentElement || bk.el === document.body || bk.el instanceof SVGElement || !bk.rgb) continue;
      if (bk.effOp < 0.5) continue;
      const fillLum = lum(bk.rgb.r, bk.rgb.g, bk.rgb.b);
      if (fillLum >= 60) continue;
      const wFrac = bk.box.width / innerWidth;
      const hFrac = bk.box.height / innerHeight;
      if (wFrac < 0.22 || hFrac < 0.12 || wFrac >= 0.90 || hFrac >= 0.90) continue;
      if (hasBorderOrShadow(bk.el, fillLum)) continue;
      const hasScrimBehind = scrims.some(sc =>
        sc.el !== bk.el && !bk.el.contains(sc.el) && isBehind(sc, bk.el)
        && overlapRatio(bk.box, sc.box) >= 0.6
        && (sc.box.width >= bk.box.width + 20 || sc.box.height >= bk.box.height + 20),
      );
      if (hasScrimBehind) continue;
      const text = visibleTextInside(bk.el);
      if (!text) continue;
      if (!seenCards.has(text)) {
        seenCards.add(text);
        flatDarkCards.push({ text, width: Math.round(bk.box.width), height: Math.round(bk.box.height) });
      }
    }
  }

  // 6. Plain text-only floating overlay cards (no real screenshot, photo, canvas, or drawn SVG illustration — even if styled with a rim/shadow).
  if (!rootBacked && document.body) {
    const hasSvgIllustration = (svg) => {
      const s = getStyle(svg);
      if (s.display === "none" || s.visibility === "hidden") return false;
      const r = svg.getBoundingClientRect();
      const minDim = Math.max(16, innerHeight * 0.02);
      if (r.width < 24 || r.height < 16 || Math.min(r.width, r.height) < minDim) return false;
      for (const sh of svg.querySelectorAll("path, circle, ellipse, polygon, polyline, line")) {
        const ss = getStyle(sh);
        if (ss.display === "none" || ss.visibility === "hidden") continue;
        const sr = sh.getBoundingClientRect();
        if (sr.width >= 4 || sr.height >= 4) return true;
      }
      let graphicRects = 0;
      for (const sh of svg.querySelectorAll("rect")) {
        const ss = getStyle(sh);
        if (ss.display === "none" || ss.visibility === "hidden") continue;
        const sr = sh.getBoundingClientRect();
        if (sr.width < 4 || sr.height < 4) continue;
        const coversSvg = sr.width >= r.width * 0.85 && sr.height >= r.height * 0.85;
        if (!coversSvg) graphicRects++;
      }
      return graphicRects >= 2;
    };

    let hasRealVisualMedia = false;
    for (const el of all) {
      if (!el || el === document.documentElement || el === document.body) continue;
      const s = getStyle(el);
      if (s.display === "none" || s.visibility === "hidden") continue;
      const tag = el.tagName.toUpperCase();
      if (tag === "IMG") {
        if (el.naturalWidth >= 16 && el.naturalHeight >= 16) {
          const r = el.getBoundingClientRect();
          if (r.width >= 16 && r.height >= 16) { hasRealVisualMedia = true; break; }
        }
      } else if (tag === "CANVAS" || tag === "VIDEO") {
        const r = el.getBoundingClientRect();
        if (r.width >= 24 && r.height >= 24) { hasRealVisualMedia = true; break; }
      } else if (tag === "SVG") {
        if (hasSvgIllustration(el)) { hasRealVisualMedia = true; break; }
      } else if (/url\(/i.test(s.backgroundImage || "") && !/data:image\/svg\+xml/i.test(s.backgroundImage || "")) {
        const r = el.getBoundingClientRect();
        if (r.width >= 24 && r.height >= 24) { hasRealVisualMedia = true; break; }
      }
    }

    if (!hasRealVisualMedia) {
      const textParts = [];
      const lineBands = [];
      let cardLeft = Infinity, cardTop = Infinity, cardRight = -Infinity, cardBottom = -Infinity;
      let hasCardBacker = false;
      let hasBigHeroNumberToken = false;
      const heroNumRe = /^[+\-$€£¥~≈<>]?\d[\d,.:]*(?:\s*[kKmMbBtT%xX+])?$/;
      const range = document.createRange();
      const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        const text = (node.textContent || "").trim();
        if (!text) continue;
        const el = node.parentElement;
        if (!el) continue;
        const tag = el.tagName.toUpperCase();
        if (tag === "SCRIPT" || tag === "STYLE" || tag === "NOSCRIPT" || tag === "TEMPLATE" || tag === "TITLE") continue;
        const s = getStyle(el);
        if (s.visibility !== "visible") continue;
        const effOp = getEffOp(el);
        if (effOp < 0.25) continue;
        const ink = el instanceof SVGElement ? parseColor(s.fill) : parseColor(s.color);
        if (ink.a < 0.05) continue;
        let rects;
        if (el instanceof SVGElement) {
          rects = [el.getBoundingClientRect()];
        } else {
          range.selectNodeContents(node);
          rects = [...range.getClientRects()];
          if (!rects.length) rects = [range.getBoundingClientRect()];
        }
        const visibleRects = [];
        for (const r of rects) {
          const box = clippedBox(el, r);
          if (!box || box.width < 2 || box.height < 2 || box.inView < 0.5) continue;
          visibleRects.push(box);
          const cy = (box.top + box.bottom) / 2;
          const existing = lineBands.find(b => Math.abs(cy - b.cy) <= Math.max(6, Math.min(box.height, b.h) * 0.55));
          if (existing) {
            existing.cy = (existing.cy + cy) / 2;
            existing.h = Math.max(existing.h, box.height);
          } else {
            lineBands.push({ cy, h: box.height });
          }
        }
        if (!visibleRects.length) continue;
        textParts.push(text);
        const fs = parseFloat(s.fontSize) || 0;
        if (fs >= innerHeight * 0.08 && heroNumRe.test(text)) hasBigHeroNumberToken = true;
        // Find the tightest non-root backer behind this text so full-frame edge scrims don't distort card bounds.
        let tightest = null;
        for (const bk of backers) {
          if (bk.el === document.documentElement || bk.el === document.body || bk.isImage) continue;
          if (bk.effOp < effOp * 0.5 || !isBehind(bk, el)) continue;
          if (!visibleRects.some(vr => overlapRatio(vr, bk.box) >= 0.35)) continue;
          const area = bk.box.width * bk.box.height;
          if (!tightest || area < tightest.area) tightest = { box: bk.box, area };
        }
        if (tightest) {
          hasCardBacker = true;
          cardLeft = Math.min(cardLeft, tightest.box.left);
          cardTop = Math.min(cardTop, tightest.box.top);
          cardRight = Math.max(cardRight, tightest.box.right);
          cardBottom = Math.max(cardBottom, tightest.box.bottom);
        }
      }

      if (textParts.length && hasCardBacker && cardRight > cardLeft && cardBottom > cardTop) {
        const joinedText = textParts.join(" ").replace(/\s+/g, " ").trim();
        const words = joinedText ? joinedText.split(/\s+/).length : 0;
        const lines = lineBands.length;
        const cardW = cardRight - cardLeft;
        const cardH = cardBottom - cardTop;
        const hasQuotedSpeech = /(?:“[^”]*\s+[^”]*”|"[^"]*\s+[^"]*")/.test(joinedText)
          || (joinedText.includes("“") && words >= 3);
        const hasTrendArrows = /[↑↓▲▼⬆⬇↗↘]/u.test(joinedText);
        const isLowerThird = cardTop >= innerHeight * 0.62 && cardH <= innerHeight * 0.30
          && lines <= 2 && words <= 10 && !hasQuotedSpeech && !hasTrendArrows;
        const isCompactSingleLineBadge = lines <= 1 && words <= 4 && cardH <= innerHeight * 0.28
          && !hasQuotedSpeech && !hasTrendArrows;
        const isBigHeroStat = hasBigHeroNumberToken && lines <= 2 && words <= 8
          && !hasQuotedSpeech && !hasTrendArrows;

        let reason = null;
        if (hasQuotedSpeech) reason = "quote-box";
        else if (hasTrendArrows) reason = "arrow-box";
        else if (!isLowerThird && !isCompactSingleLineBadge && !isBigHeroStat) reason = "text-only-card";

        if (reason) {
          plainTextCards.push({
            width: Math.round(cardW),
            height: Math.round(cardH),
            lines,
            words,
            text: joinedText.slice(0, 120),
            reason,
          });
        }
      }
    }
  }

  return { unbackedText, unbackedImageStrips, skinnyImageCrops, smallTextImages, invisibleHighlights, bareArrowTextCards, flatDarkCards, plainTextCards };
})()`;

type CheckImages = (samples: GraphicImageSample[]) => void;
type CheckLegibility = (sample: GraphicLegibilitySample) => void;
interface FrameChecks {
  images?: CheckImages;
  legibility?: CheckLegibility;
}

async function seekFrame(browser: Browser, page: CdpPage, ms: number, detectChange = false, checks?: FrameChecks): Promise<boolean> {
  const seek = `window.__scarletFrame(${fnum(ms, 3)}, true, ${detectChange})`;
  if (!checks?.images && !checks?.legibility) return evaluate<boolean>(browser, page, seek);
  // Inspect in the same trip as the seek when the frame changes, so even short swaps between preview times are covered.
  const fields = [
    "changed",
    ...(checks.images ? [`samples: ${IMAGE_SAMPLES}`] : []),
    ...(checks.legibility ? [`legibility: ${LEGIBILITY_SAMPLES}`] : []),
  ].join(", ");
  const res = await evaluate<{ changed: boolean; samples?: GraphicImageSample[]; legibility?: GraphicLegibilitySample }>(
    browser,
    page,
    `${seek}.then(changed => (changed || !${detectChange}) ? { ${fields} } : { changed })`,
  );
  if (res.samples) checks.images?.(res.samples);
  if (res.legibility) checks.legibility?.(res.legibility);
  return res.changed;
}

async function frameAt(browser: Browser, page: CdpPage, ms: number, checks?: FrameChecks): Promise<Buffer> {
  await seekFrame(browser, page, ms, false, checks);
  return captureFrame(browser, page);
}

function replaceExt(file: string, ext: string): string {
  const current = path.extname(file);
  return (current ? file.slice(0, -current.length) : file) + ext;
}

export interface GraphicRenderOptions extends GraphicPageOptions {
  /** Seconds. */
  duration: number;
  fps: number;
  /** Output path (`.mov` by default; with `autoFormat`, its extension may become `.png` or `.mp4`). */
  output: string;
  /**
   * Choose the smallest zero-quality-loss representation for the page: lossless `.png` for static graphics,
   * visually lossless BT.709 H.264 `.mp4` (`-crf 10`) for full-screen opaque animations, and ProRes 4444 `.mov`
   * for animations that use transparency. Default false (always writes ProRes 4444 to `output`).
   */
  autoFormat?: boolean;
  ffmpegPath?: string;
  /** Isolated single-tab browsers drawing runs in parallel; default from the CPU count, at most 2. */
  pages?: number;
  /**
   * Picture pixels per page pixel. The page is laid out at `width` × `height` and drawn at that size times `scale`,
   * as a browser draws a page on a sharper screen: text, lines and shapes are drawn afresh at the larger size.
   * Default 1.
   */
  scale?: number;
  /** Inspect placed pictures on the actual render, without seeking a worker out of order. */
  checkImages?: CheckImages;
  /** Inspect text backing surfaces, split-crop backgrounds, and highlight visibility on rendered frames. */
  checkLegibility?: CheckLegibility;
  onProgress?: (fraction: number) => void;
}

export interface GraphicRenderResult {
  output: string;
  format: GraphicFormat;
  frames: number;
  missingFonts: MissingFont[];
  /** With a font missing, the common families that are installed here. */
  installedFonts: string[];
  /** Script errors and files the page couldn't load, as Chrome reported them. */
  problems: string[];
  /** The drawn frames were byte-identical before encoding, even with a running page clock. */
  identicalFrames?: boolean;
  /** The page defined `window.scarletSeek` or active CSS/Web Animations. */
  hasAnimationHook?: boolean;
  /** Source-time intervals (seconds) where consecutive frames are byte-identical (≥ 4 frames). */
  holds?: Array<{ start: number; end: number }>;
  /** Frames Chrome drew. A page that doesn't change is drawn at its first and last frame, and the first is held. */
  drawn: number;
  /** Milliseconds spent. */
  elapsedMs: number;
}

/** How long a failed drawing waits for its other pages to stop and shut their encoders before it says why it failed. */
const WORKERS_STOP_MS = 5_000;

export interface FrameRun {
  /** First frame of the run. */
  start: number;
  /** Frame after its last. */
  end: number;
}

/** `total` frames as `count` unbroken runs, in order, of lengths that differ by at most one frame. */
export function frameRuns(total: number, count: number): FrameRun[] {
  const n = Math.max(1, Math.min(Math.floor(count), total));
  return Array.from({ length: n }, (_, k) => ({ start: Math.floor(k * total / n), end: Math.floor((k + 1) * total / n) }));
}

/**
 * Join movie parts written with the same settings into `output`, in order, without encoding them again. Each part's
 * length is stated: an MP4 part's own ends where its last frame starts, and its frames would land early. A ProRes
 * single-frame hold chunk repeats `repeat` times via packet copy (zero re-encoding).
 */
async function joinParts(parts: Array<{ file: string; seconds: number; repeat?: number }>, output: string, opts: { ffmpegPath?: string; signal?: AbortSignal }) {
  const list = replaceExt(output, ".parts.txt");
  const lines: string[] = [];
  for (const p of parts) {
    const entry = `file '${p.file.replace(/'/g, "'\\''")}'\nduration ${p.seconds.toFixed(9)}\n`;
    const n = Math.max(1, p.repeat ?? 1);
    for (let i = 0; i < n; i++) lines.push(entry);
  }
  await writeFile(list, lines.join(""), { signal: opts.signal });
  try {
    await runCapture(resolveFfmpeg(opts.ffmpegPath), [
      ...FFMPEG_BASE_ARGS, "-y", "-f", "concat", "-safe", "0", "-i", list, "-map", "0:v", "-c", "copy",
      ...(path.extname(output).toLowerCase() === ".mp4" ? ["-movflags", "+faststart"] : []), output,
    ], { signal: opts.signal });
  } catch (error) {
    await rm(output, { force: true });
    throw error;
  } finally {
    await rm(list, { force: true });
  }
}

/** Extra Chrome flags for deterministic multi-layer graphic capture: finish every compositor/raster stage before draw. */
const GRAPHIC_RENDER_CHROME_ARGS = [
  "--run-all-compositor-stages-before-draw",
  "--disable-new-content-rendering-timeout",
] as const;

class NeedsAlpha extends Error {}

/**
 * Draw the page at every frame of `duration`. Writes ProRes 4444 with alpha by default, or with `autoFormat` picks
 * lossless PNG for static pages, visually lossless BT.709 H.264 MP4 (`-crf 10`) for full-screen opaque animations,
 * and ProRes 4444 for animations with transparency.
 */
export async function renderGraphic(opts: GraphicRenderOptions): Promise<GraphicRenderResult> {
  const started = performance.now();
  let progress = 0;
  try {
    return await renderGraphicAttempt({
      ...opts, onProgress: fraction => { progress = fraction; opts.onProgress?.(fraction); },
    }, started, true);
  } catch (error) {
    if (!(error instanceof NeedsAlpha)) throw error;
    opts.signal?.throwIfAborted();
    // An opening between samples invalidates the whole MP4. The first attempt has closed its
    // workers and removed their parts. Redraw once with alpha, keeping progress moving forward.
    return renderGraphicAttempt({
      ...opts, onProgress: fraction => opts.onProgress?.(progress + (1 - progress) * fraction),
    }, started, false);
  }
}

async function renderGraphicAttempt(opts: GraphicRenderOptions, started: number, allowMp4: boolean): Promise<GraphicRenderResult> {
  const total = Math.max(1, Math.round(opts.duration * opts.fps));
  // Each worker runs in its own single-tab Chrome process rather than sharing tabs inside one browser: sharing one
  // chrome-headless-shell across 4 tabs caused bottom scrolling layers to drop out under load (2026-12-02). Two
  // isolated single-tab browsers are both faster and lighter on memory than four tabs in one browser.
  const workers = Math.max(1, Math.min(opts.pages ?? Math.min(2, Math.max(1, Math.floor(availableParallelism() / 2))), total));
  const scale = opts.scale && opts.scale > 0 ? opts.scale : 1;
  const pixels = { width: Math.round(opts.width * scale), height: Math.round(opts.height * scale) };
  return withGraphicBrowsers({ ...opts, extraArgs: GRAPHIC_RENDER_CHROME_ARGS }, async (firstBrowser, url, openBrowser) => {
    const size = { width: opts.width, height: opts.height, scale };
    const slots: Array<{ browser: Browser; page: CdpPage }> = [
      { browser: firstBrowser, page: await openGraphicPage(firstBrowser, url, size, opts.signal) },
    ];
    const { missing: missingFonts, installed: installedFonts } = await prepare(firstBrowser, slots[0]!.page);
    const hasAnimationHook = await evaluate<boolean>(
      firstBrowser,
      slots[0]!.page,
      'typeof window.scarletSeek === "function" || document.getAnimations().length > 0',
    ).catch(() => false);
    const checkLegibility = missingFonts.length ? undefined : opts.checkLegibility;
    const frameChecks: FrameChecks | undefined = opts.checkImages || checkLegibility
      ? { images: opts.checkImages, legibility: checkLegibility }
      : undefined;
    const probeProblems: string[] = [];
    let page0Dirty = false;
    // A page with nothing that moves is one picture held for its length: a photo or a title card. Drawing each of its
    // frames in Chrome took five minutes for 6.5 s at 3840x2160 on a busy machine, and the call timed out (2026-11-16).
    // Its first and last frames are drawn and compared, so a page that does change is drawn in full whatever it is made of.
    let held: Buffer | undefined;
    let drawn = 0;
    const prefetched = new Map<number, Buffer>();
    const maybeStill = (total > 2 || (opts.autoFormat && total >= 1)) &&
      await evaluate<boolean>(firstBrowser, slots[0]!.page, STILL).catch(() => false);
    if (maybeStill) {
      const first = await frameAt(firstBrowser, slots[0]!.page, 0, frameChecks);
      drawn = 1;
      page0Dirty = true;
      if (total === 1) {
        held = first;
      } else {
        const last = await frameAt(firstBrowser, slots[0]!.page, ((total - 1) / opts.fps) * 1000);
        drawn = 2;
        if (first.equals(last)) held = first;
        else {
          prefetched.set(0, first);
          prefetched.set(total - 1, last);
        }
      }
    }

    if (held && opts.autoFormat) {
      const pngOutput = replaceExt(opts.output, ".png");
      await writeFile(pngOutput, held, { signal: opts.signal });
      opts.onProgress?.(1);
      const problems = [...new Set(slots.flatMap(s => s.page.problems))].slice(0, 10);
      logRender(() => `[graphics] drew ${opts.width}x${opts.height} still PNG in ${logElapsed(performance.now() - started)} (${(held!.length / 1024).toFixed(0)} KB)` +
        `${missingFonts.length ? `, ${missingFonts.length} fonts missing` : ""}${problems.length ? `, ${problems.length} page problems` : ""}`);
      return {
        output: pngOutput, format: "png", frames: total, missingFonts, installedFonts,
        problems, drawn, elapsedMs: Math.round(performance.now() - started),
      };
    }

    let format: GraphicFormat = "mov";
    let targetOutput = opts.output;
    let codecArgs: readonly string[] = GRAPHIC_CODEC_ARGS;
    if (!held && opts.autoFormat && allowMp4 && pixels.width % 2 === 0 && pixels.height % 2 === 0) {
      // Probe strictly forward (frame 0 -> 25% -> 50% -> 75% -> last frame) so frame 0 is captured before seeking
      // ahead to the end of the timeline, and discard the probe tab before starting the worker render loop.
      const lastIdx = total - 1;
      const probeMode = (ms: number, isEnd: boolean) =>
        evaluate<"solid" | "backdrop" | false>(firstBrowser, slots[0]!.page, `(async () => { await window.__scarletFrame(${fnum(ms, 3)}${isEnd ? ", true" : ""}); return ${OPAQUE_ROOT}; })()`).catch(() => false as const);
      const firstMode = await probeMode(0, false);
      let rootOpaque = Boolean(firstMode);
      let needPixelSamples = firstMode === "backdrop";
      page0Dirty = true;
      if (rootOpaque && !prefetched.has(0)) {
        if (frameChecks) {
          const fields = [
            ...(frameChecks.images ? [`samples: ${IMAGE_SAMPLES}`] : []),
            ...(frameChecks.legibility ? [`legibility: ${LEGIBILITY_SAMPLES}`] : []),
          ].join(", ");
          const inspected = await evaluate<{ samples?: GraphicImageSample[]; legibility?: GraphicLegibilitySample }>(firstBrowser, slots[0]!.page, `({ ${fields} })`);
          if (inspected.samples) frameChecks.images?.(inspected.samples);
          if (inspected.legibility) frameChecks.legibility?.(inspected.legibility);
        }
        prefetched.set(0, await captureFrame(firstBrowser, slots[0]!.page));
        drawn++;
      }
      if (rootOpaque && !pngIsFullyOpaque(prefetched.get(0)!)) {
        rootOpaque = false;
      }
      if (rootOpaque && lastIdx > 0) {
        for (const frac of [0.25, 0.5, 0.75, 1]) {
          const ms = (lastIdx * frac / opts.fps) * 1000;
          const mode = await probeMode(ms, frac === 1);
          if (!mode) { rootOpaque = false; break; }
          if (mode === "backdrop") needPixelSamples = true;
          if (frac < 1 && needPixelSamples) {
            const sample = await captureFrame(firstBrowser, slots[0]!.page);
            drawn++;
            if (!pngIsFullyOpaque(sample)) { rootOpaque = false; break; }
          }
        }
        if (rootOpaque && !prefetched.has(lastIdx)) {
          prefetched.set(lastIdx, await captureFrame(firstBrowser, slots[0]!.page));
          drawn++;
        }
        if (rootOpaque && !pngIsFullyOpaque(prefetched.get(lastIdx)!)) {
          rootOpaque = false;
        }
      }
      if (rootOpaque) {
        format = "mp4";
        targetOutput = replaceExt(opts.output, ".mp4");
        codecArgs = GRAPHIC_OPAQUE_CODEC_ARGS;
      }
    }

    // Only frame 0 is kept from the probe: drawn first in a fresh tab, it is the frame a run from 0 draws. Any other
    // probe frame came after a jump across the graphic, and Chrome draws a frame from where its tab was left.
    for (const i of [...prefetched.keys()]) if (i !== 0) prefetched.delete(i);
    const remaining = held ? 0 : total - prefetched.size;
    if (!held && remaining > 0) {
      const needed = Math.min(workers, remaining);
      const openWorkerSlot = async (existingBrowser?: Browser) => {
        const b = existingBrowser ?? await openBrowser();
        const page = await openGraphicPage(b, url, size, opts.signal);
        await prepare(b, page);
        return { browser: b, page };
      };
      if (page0Dirty) {
        // The probe tab already sought across the timeline; close it and give every worker a fresh single-tab browser
        // (reusing the already-warm first browser for worker 0) so no end-of-graphic state leaks into early frames.
        probeProblems.push(...slots[0]!.page.problems);
        await closePage(firstBrowser, slots[0]!.page);
        slots.length = 0;
        const fresh = await Promise.all(Array.from({ length: needed }, (_, k) => openWorkerSlot(k === 0 ? firstBrowser : undefined)));
        slots.push(...fresh);
      } else if (needed > 1) {
        const more = await Promise.all(Array.from({ length: needed - 1 }, () => openWorkerSlot()));
        slots.push(...more);
      }
    }

    // Each isolated single-tab browser draws one unbroken run of frames into parts of its own, and the parts are
    // joined in order. Chrome draws a frame from the state its tab was left in, so tabs taking turns frame by frame
    // drew neighbouring frames from different histories (2026-12-01), and sharing one browser across multiple tabs
    // dropped scrolling compositor layers under load (2026-12-02).
    // Static holds skip Chrome capture (when `window.scarletSeek` leaves the DOM/styles unchanged) and, for intra-only
    // ProRes 4444 `.mov`, encode a single frame once and packet-copy it across the hold via concat, turning 4K
    // multi-second cards from minutes into seconds with identical frames and alpha.
    let reference: Buffer | undefined;
    let identicalFrames = total > 1;
    let holds: Array<{ start: number; end: number }> | undefined;
    const trackIdentical = (buf: Buffer) => {
      if (!identicalFrames) return;
      reference ??= buf;
      if (!reference.equals(buf)) { identicalFrames = false; reference = undefined; }
    };
    const encoding = { fps: opts.fps, ffmpegPath: opts.ffmpegPath, signal: opts.signal, codecArgs };
    if (held) {
      if (format === "mov" && total >= 4) {
        const holdFile = replaceExt(targetOutput, ".hold0.mov");
        try {
          await encodeStill(holdFile, held, encoding);
          await joinParts([{ file: holdFile, seconds: 1 / opts.fps, repeat: total }], targetOutput, { ffmpegPath: opts.ffmpegPath, signal: opts.signal });
          opts.onProgress?.(1);
        } finally {
          await rm(holdFile, { force: true });
        }
      } else {
        await encodeStill(targetOutput, held, encoding, total, opts.onProgress);
      }
      if (total >= 4) holds = [{ start: 0, end: total / opts.fps }];
    } else {
      const runs = frameRuns(total, slots.length);
      const ext = path.extname(targetOutput);
      const stop = new AbortController();
      const stopAll = () => stop.abort(opts.signal?.reason);
      opts.signal?.addEventListener("abort", stopAll, { once: true });
      const done = runs.map(() => 0);
      const workerParts: Array<Array<{ file: string; seconds: number; repeat?: number }>> = runs.map(() => []);
      // Keep only the first and last span's PNG per worker so holds that cross worker boundaries merge without buffering the run.
      const workerSpans: Array<Array<{ startFrame: number; endFrame: number; png?: Buffer }>> = runs.map(() => []);
      const tempFiles: string[] = [];
      const drawRun = async (slot: { browser: Browser; page: CdpPage }, run: FrameRun, k: number) => {
        const parts = workerParts[k]!;
        const spans = workerSpans[k]!;
        let seq = 0;
        let encoder: FrameEncoder | undefined;
        let encoderFile = "";
        let encoderFrames = 0;
        let heldPng: Buffer | undefined;
        let heldStart = run.start;
        let heldCount = 0;
        let pageSynced = false;
        const encOpts = { ...encoding, signal: stop.signal };
        const nextFile = () => {
          const f = replaceExt(targetOutput, `.w${k}.s${seq++}${ext}`);
          tempFiles.push(f);
          return f;
        };
        const closeEncoder = async () => {
          if (!encoder) return;
          const active = encoder;
          encoder = undefined;
          await active.close();
          if (encoderFrames > 0) parts.push({ file: encoderFile, seconds: encoderFrames / opts.fps });
          encoderFrames = 0;
        };
        const flushHeld = async () => {
          if (!heldPng || !heldCount) return;
          stop.signal.throwIfAborted();
          // The probes only predict the format. Verify every distinct picture before dropping alpha.
          if (format === "mp4" && !pngIsFullyOpaque(heldPng)) throw new NeedsAlpha();
          const png = heldPng;
          const startFrame = heldStart;
          const count = heldCount;
          heldPng = undefined;
          heldCount = 0;
          if (spans.length > 1) spans[spans.length - 1]!.png = undefined;
          spans.push({ startFrame, endFrame: startFrame + count, png });
          if (format === "mov" && count >= 4) {
            await closeEncoder();
            const holdFile = nextFile();
            await encodeStill(holdFile, png, encOpts);
            parts.push({ file: holdFile, seconds: 1 / opts.fps, repeat: count });
          } else {
            if (!encoder) {
              encoderFile = nextFile();
              encoder = new FrameEncoder(encoderFile, encOpts);
            }
            await encoder.write(png, count);
            encoderFrames += count;
          }
          done[k] = (done[k] ?? 0) + count;
          opts.onProgress?.(done.reduce((a, b) => a + b, 0) / total);
        };
        try {
          for (let i = run.start; i < run.end; i++) {
            stop.signal.throwIfAborted();
            const cached = prefetched.get(i);
            if (cached) {
              prefetched.delete(i);
              trackIdentical(cached);
              await flushHeld();
              heldPng = cached;
              heldStart = i;
              heldCount = 1;
              continue;
            }
            const changed = await seekFrame(slot.browser, slot.page, (i / opts.fps) * 1000, pageSynced && heldPng !== undefined, frameChecks);
            pageSynced = true;
            if (!changed && heldPng !== undefined) {
              heldCount++;
              continue;
            }
            const png = await captureFrame(slot.browser, slot.page);
            drawn++;
            trackIdentical(png);
            if (heldPng && png.equals(heldPng)) {
              heldCount++;
            } else {
              await flushHeld();
              heldPng = png;
              heldStart = i;
              heldCount = 1;
            }
          }
          await flushHeld();
          await closeEncoder();
        } catch (error) {
          if (encoder) await encoder.abort();
          throw error;
        }
      };
      try {
        // The first page to fail stops the others, whose encoders are shut before the parts are removed below: on Windows
        // a part ffmpeg still holds can't be removed. A page still busy in Chrome holds that failure back only briefly.
        let failure: { error: unknown } | undefined;
        let failed = () => {};
        const stopped = new Promise<void>(resolve => { failed = resolve; });
        const settled = Promise.allSettled(runs.map((run, k) => drawRun(slots[k]!, run, k).catch((error: unknown) => {
          failure ??= { error };
          stop.abort(error);
          failed();
          throw error;
        })));
        let grace: ReturnType<typeof setTimeout> | undefined;
        await Promise.race([settled, stopped.then(() => Promise.race([settled, new Promise<void>(resolve => { grace = setTimeout(resolve, WORKERS_STOP_MS); })]))]);
        clearTimeout(grace);
        if (failure) throw failure.error;
        if (opts.autoFormat && identicalFrames && reference) {
          format = "png";
          targetOutput = replaceExt(opts.output, ".png");
          await writeFile(targetOutput, reference, { signal: opts.signal });
        } else {
          const mergedSpans: Array<{ startFrame: number; endFrame: number; png?: Buffer }> = [];
          for (const span of workerSpans.flat()) {
            const prev = mergedSpans.at(-1);
            if (prev && prev.endFrame === span.startFrame && prev.png && span.png && prev.png.equals(span.png)) {
              prev.endFrame = span.endFrame;
              prev.png = span.png;
            } else {
              mergedSpans.push({ ...span });
            }
          }
          const longHolds = mergedSpans
            .filter(s => s.endFrame - s.startFrame >= 4)
            .map(s => ({ start: s.startFrame / opts.fps, end: s.endFrame / opts.fps }));
          if (longHolds.length) holds = longHolds;
          const allParts = workerParts.flat();
          if (allParts.length === 1 && !allParts[0]!.repeat) {
            await rename(allParts[0]!.file, targetOutput);
          } else {
            await joinParts(allParts, targetOutput, { ffmpegPath: opts.ffmpegPath, signal: opts.signal });
          }
        }
      } catch (error) {
        // A format retry occurs before assembly, so no final MP4 belongs to this attempt.
        if (!(error instanceof NeedsAlpha)) await rm(targetOutput, { force: true });
        throw error;
      } finally {
        opts.signal?.removeEventListener("abort", stopAll);
        // A part left behind is only a temporary file: it never takes the place of the drawing's own result or error.
        await Promise.all(tempFiles.map(file => rm(file, { force: true, maxRetries: 5, retryDelay: 100 })
          .catch((error: unknown) => logRender(() => `[graphics] couldn't remove ${path.basename(file)}: ${error instanceof Error ? error.message : String(error)}`))));
      }
    }
    const problems = [...new Set([...probeProblems, ...slots.flatMap(s => s.page.problems)])].slice(0, 10);
    logRender(() => `[graphics] drew ${opts.width}x${opts.height}${scale !== 1 ? ` at ${pixels.width}x${pixels.height}` : ""} at ${fnum(opts.fps, 3)} fps (${format}): ${total} frames in ${logElapsed(performance.now() - started)}, ` +
      `${held ? "one still picture held" : `${drawn} drawn on ${slots.length} page${slots.length === 1 ? "" : "s"}`}` +
      `${missingFonts.length ? `, ${missingFonts.length} fonts missing` : ""}${problems.length ? `, ${problems.length} page problems` : ""}`);
    return {
      output: targetOutput, format, frames: total, missingFonts, installedFonts, identicalFrames,
      ...(hasAnimationHook && { hasAnimationHook: true }),
      ...(holds && { holds }),
      problems,
      drawn, elapsedMs: Math.round(performance.now() - started),
    };
  });
}

/** Draw one moment of the page as a transparent PNG, scaled to `outputWidth`. */
export async function renderGraphicStill(opts: GraphicPageOptions & { time: number; outputWidth?: number }): Promise<{ png: Buffer; missingFonts: MissingFont[]; installedFonts: string[]; problems: string[] }> {
  return withGraphicBrowsers({ ...opts, extraArgs: GRAPHIC_RENDER_CHROME_ARGS }, async (browser, url) => {
    const scale = opts.outputWidth ? opts.outputWidth / opts.width : 1;
    const page = await openGraphicPage(browser, url, { width: opts.width, height: opts.height, scale }, opts.signal);
    const { missing: missingFonts, installed: installedFonts } = await prepare(browser, page);
    const png = await frameAt(browser, page, opts.time * 1000);
    return { png, missingFonts, installedFonts, problems: page.problems };
  });
}

export interface PageCaptureOptions {
  /** Phrases to measure on the captured page, without changing the picture. */
  locate?: string[];
  /** A page on the web (http or https). */
  url: string;
  /** The browser window, in CSS pixels. */
  width: number;
  height: number;
  /** The whole page down to its end, up to `maxHeight`, instead of the window alone. */
  fullPage?: boolean;
  maxHeight?: number;
  /**
   * Pixels drawn per CSS pixel (1 to 4, default 1): the page keeps the layout of a `width` × `height` window and draws
   * that much sharper, as on a high-density screen. 1920 × 1080 at 4 is an 8K picture (7680 × 4320) whose words stay
   * crisp when a 4K edit zooms or crops into them.
   */
  scale?: number;
  /**
   * With `fullPage`, draw a page too long for one picture at `scale` a little less sharp (never under 1) so all of it,
   * down to `maxHeight`, fits, instead of cutting it short at full sharpness.
   */
  fitScale?: boolean;
  /** Enforce public-internet-only routing via a DNS-pinning proxy and block all private/loopback/file requests. */
  publicOnly?: boolean;
  /** Emulate prefers-color-scheme ("light" or "dark") before loading the page. */
  colorScheme?: "light" | "dark";
  chromePath?: string;
  signal?: AbortSignal;
}

export interface PageCaptureTypography {
  /** Largest visible h1–h3 font size in CSS pixels. */
  headingFontPx?: number;
  /** Character-weighted median visible body text font size in CSS pixels. */
  bodyFontPx?: number;
  /** Character-weighted median visible article/text column width in CSS pixels. */
  contentWidth?: number;
  /** Document scrollWidth in CSS pixels when the page refused to reflow within the requested viewport width. */
  scrollWidth?: number;
}

export interface PageCapture {
  png: Buffer;
  /** The page's title and address once it loaded, after any redirect. */
  title: string;
  url: string;
  /** The page's words as a reader sees them, cut to the first 20,000 characters. */
  text: string;
  /** The picture's size, in pixels: the window's (or the page's) CSS size times `scale`. */
  width: number;
  height: number;
  /** The browser layout width in CSS pixels. */
  cssWidth?: number;
  /** Pixels drawn per CSS pixel. */
  scale: number;
  /** Measured CSS font sizes and text column width of the captured page. */
  typography?: PageCaptureTypography;
  /** The page's headings and the part of the picture each sits in, as fractions of it. */
  headings: Array<{ text: string; box: { left: number; top: number; right: number; bottom: number } }>;
  /** Each occurrence has one box per line, in fractions of the saved picture. */
  quotes?: Array<{ text: string; matches: Array<Array<{ left: number; top: number; right: number; bottom: number }>> }>;
}

/** Work in layout coordinates. A quote can wrap or cross links and emphasis, so a paragraph's
 * bounding box is too wide for a highlight. Reading ranges never scrolls or selects on the page. */
const QUOTE_BOXES = String.raw`(phrases, width, height) => {
  const range = document.createRange();
  const walker = document.createTreeWalker(document.body || document.documentElement, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT);
  const spans = [];
  let text = "", visited = 0;
  // Bound work even on a long, dynamically generated page.
  for (let node; (node = walker.nextNode()) && ++visited <= 20000 && text.length < 100000;) {
    if (node.nodeType === Node.ELEMENT_NODE) {
      const display = getComputedStyle(node).display;
      if (display !== "none" && (node.tagName === "BR" || !display.startsWith("inline"))) text += " ";
      continue;
    }
    const parent = node.parentElement;
    if (!parent || !parent.checkVisibility({ opacityProperty: true, visibilityProperty: true })) continue;
    range.selectNodeContents(node);
    if (!range.getClientRects().length) continue;
    const start = text.length;
    text += node.data.slice(0, 100000 - start);
    spans.push({ node, start, end: text.length });
  }
  // A collapsed post can still lay out all its text, including the part below “Show more”.
  const clips = new WeakMap();
  function clipped(node, r) {
    for (let el = node.parentElement; el && el !== document.body && el !== document.documentElement; el = el.parentElement) {
      if (!clips.has(el)) {
        const style = getComputedStyle(el);
        const x = style.overflowX !== "visible", y = style.overflowY !== "visible";
        clips.set(el, x || y ? { x, y, box: el.getBoundingClientRect() } : null);
      }
      const c = clips.get(el);
      if (c && ((c.x && (r.left < c.box.left - 1 || r.right > c.box.right + 1)) ||
                (c.y && (r.top < c.box.top - 1 || r.bottom > c.box.bottom + 1)))) return true;
    }
    return false;
  }
  const fraction = n => Math.round(n * 100000) / 100000;
  return phrases.map(phrase => {
    const matches = [];
    const literal = phrase.trim().split(/\s+/).map(word => word.replace(/[.*+?^$()|[\]{}\\]/g, "\\$&")).join("\\s+");
    if (!literal) return { text: phrase, matches };
    let cursor = 0;
    hits: for (const hit of text.matchAll(new RegExp(literal, "giu"))) {
      const start = hit.index, end = start + hit[0].length;
      while (cursor < spans.length && spans[cursor].end <= start) cursor++;
      const lines = [];
      for (let i = cursor; i < spans.length && spans[i].start < end; i++) {
        const span = spans[i];
        range.setStart(span.node, Math.max(0, start - span.start));
        range.setEnd(span.node, Math.min(end, span.end) - span.start);
        for (const r of range.getClientRects()) {
          if (!r.width || !r.height) continue;
          const left = r.left + scrollX, right = r.right + scrollX, top = r.top + scrollY, bottom = r.bottom + scrollY;
          if (left < 0 || top < 0 || right > width || bottom > height || clipped(span.node, r)) continue hits;
          const prev = lines.at(-1);
          if (prev && top < prev.bottom && bottom > prev.top && left <= prev.right + 1 && right >= prev.left - 1) {
            prev.left = Math.min(prev.left, left);
            prev.right = Math.max(prev.right, right);
            prev.top = Math.min(prev.top, top);
            prev.bottom = Math.max(prev.bottom, bottom);
          } else lines.push({ left, right, top, bottom });
        }
      }
      if (!lines.length || lines.length > 24) continue;
      matches.push(lines.map(r => ({ left: fraction(r.left / width), top: fraction(r.top / height),
        right: fraction(r.right / width), bottom: fraction(r.bottom / height) })));
      if (matches.length === 3) break;
    }
    return { text: phrase, matches };
  });
}`;

/** What a loaded page says of itself: its title, words, height, headings, and typography, measured in CSS pixels. */
const PAGE_FACTS = String.raw`(() => {
  const height = Math.max(document.documentElement.scrollHeight, document.body ? document.body.scrollHeight : 0);
  const scrollWidth = Math.max(document.documentElement.scrollWidth, document.body ? document.body.scrollWidth : 0);
  const headingEls = [...document.querySelectorAll("h1, h2, h3")].slice(0, 40).map(h => {
    const r = h.getBoundingClientRect();
    const s = getComputedStyle(h);
    const fs = parseFloat(s.fontSize);
    const text = (h.innerText || "").trim().slice(0, 300);
    return {
      text,
      left: r.left + scrollX, top: r.top + scrollY, right: r.right + scrollX, bottom: r.bottom + scrollY,
      fontSize: Number.isFinite(fs) && fs > 0 ? fs : 0,
      visible: s.display !== "none" && s.visibility === "visible",
    };
  }).filter(h => h.visible && h.text && h.right > h.left && h.bottom > h.top);
  const headings = headingEls.map(({ fontSize: _fs, visible: _v, ...rest }) => rest);
  const headingSizes = headingEls.map(h => h.fontSize).filter(n => n > 0);
  const headingFontPx = headingSizes.length ? Math.round(Math.max(...headingSizes) * 10) / 10 : undefined;
  const mainRoot = document.querySelector("article, main, [role='main']") || document.body;
  const samples = [];
  const collectBody = (selector, leafOnly) => {
    if (!mainRoot) return;
    for (const el of mainRoot.querySelectorAll(selector)) {
      if (el.closest("nav, header, footer, aside")) continue;
      const txt = (el.innerText || "").trim();
      if (txt.length < 30) continue;
      if (leafOnly && [...el.children].some(ch => ((ch.innerText || "").trim()).length >= 30)) continue;
      const r = el.getBoundingClientRect();
      if (r.width < 100 || r.height < 10) continue;
      const s = getComputedStyle(el);
      if (s.display === "none" || s.visibility !== "visible") continue;
      const fs = parseFloat(s.fontSize);
      if (Number.isFinite(fs) && fs >= 8) {
        samples.push({
          fs,
          w: r.width,
          weight: Math.min(txt.length, 400),
          left: r.left + scrollX,
          top: r.top + scrollY,
          right: r.right + scrollX,
          bottom: r.bottom + scrollY,
        });
      }
      if (samples.length >= 60) break;
    }
  };
  collectBody("p, li, blockquote", false);
  if (samples.length < 3) collectBody("div, span, td, dd", true);
  const wMedian = (arr, pick) => {
    if (!arr.length) return undefined;
    const sorted = [...arr].sort((a, b) => pick(a) - pick(b));
    const total = sorted.reduce((sum, x) => sum + x.weight, 0);
    let acc = 0;
    for (const x of sorted) { acc += x.weight; if (acc >= total / 2) return pick(x); }
    return pick(sorted[sorted.length - 1]);
  };
  const bodyRaw = wMedian(samples, x => x.fs);
  const colRaw = wMedian(samples, x => x.w);
  const bodyFontPx = bodyRaw ? Math.round(bodyRaw * 10) / 10 : undefined;
  const contentWidth = colRaw ? Math.round(Math.min(Math.max(innerWidth, scrollWidth), colRaw)) : undefined;
  const overflowWidth = scrollWidth > innerWidth + 8 ? Math.round(scrollWidth) : undefined;
  const typography = (headingFontPx || bodyFontPx || contentWidth || overflowWidth)
    ? {
      ...(headingFontPx && { headingFontPx }),
      ...(bodyFontPx && { bodyFontPx }),
      ...(contentWidth && { contentWidth }),
      ...(overflowWidth && { scrollWidth: overflowWidth }),
    }
    : undefined;
  const blocks = [
    ...headingEls.slice(0, 20).map(h => ({
      left: h.left, top: h.top, right: h.right, bottom: h.bottom,
      fs: Math.round(h.fontSize * 10) / 10, chars: Math.min(h.text.length, 200), heading: true,
    })),
    ...samples.slice(0, 40).map(s => ({
      left: s.left, top: s.top, right: s.right, bottom: s.bottom,
      fs: Math.round(s.fs * 10) / 10, chars: s.weight,
    })),
  ];
  return { title: document.title, url: location.href, text: (document.body ? document.body.innerText : "").slice(0, 20000), height, headings, ...(typography && { typography }), blocks };
})()`;

/** The most pixels one page capture holds: an 8K window is 33 million, so this leaves room for a long page at 8K. */
export const MAX_PAGE_CAPTURE_PIXELS = 160_000_000;
/** The tallest page capture, in pixels, so a long page drawn sharp stays one picture of a size other programs open. */
export const MAX_PAGE_CAPTURE_HEIGHT = 60_000;
/**
 * The tallest picture of a page taken in one go, in pixels. Past its GPU's largest texture (16,384 pixels on a Mac,
 * 8,192 on some machines) an installed Chrome draws the top of the page over again instead of what is further down,
 * so a taller picture is taken in pieces this tall and joined.
 */
export const PAGE_CAPTURE_PIECE_HEIGHT = 8192;

/**
 * Open a page on the web in headless Chrome and take its picture: the window, or the whole page down to its end. The
 * page gets a moment after it loads for what it draws late (fonts, embeds), and keeps its own background. With
 * `scale`, the page lays out at the window's size and draws `scale` pixels per CSS pixel (4 over 1920 × 1080 is 8K).
 */
export async function capturePage(opts: PageCaptureOptions): Promise<PageCapture> {
  const scale = opts.scale ?? 1;
  if (!(scale >= 1 && scale <= 4)) throw new Error("A page is drawn at a scale from 1 to 4.");
  if (opts.width * opts.height * scale * scale > MAX_PAGE_CAPTURE_PIXELS || opts.height * scale > MAX_PAGE_CAPTURE_HEIGHT) {
    throw new Error(`A ${opts.width} × ${opts.height} window at scale ${scale} is too large for one picture: use a smaller window or scale.`);
  }
  const proxy = opts.publicOnly ? await startPublicWebProxy() : undefined;
  const allowRequest = opts.publicOnly
    ? isAllowedPublicRequestUrl
    : (reqUrl: string) => reqUrl === "about:blank" || /^(https?|data|blob):/i.test(reqUrl);
  try {
    return await inBrowser({
      ...opts,
      ...(proxy && { extraArgs: [`--proxy-server=${proxy.url}`, "--proxy-bypass-list=<-loopback>"] }),
    }, async browser => {
      const page = await openPage(browser, opts.url, { width: opts.width, height: opts.height, scale }, opts.signal, { allowRequest, ...(opts.colorScheme && { colorScheme: opts.colorScheme }) })
        .catch((error: Error) => { throw error instanceof AbortError ? error : new Error(error.message.replace(/the graphic's page/gi, "the page")); });
      await browser.send("Emulation.setDefaultBackgroundColorOverride", {}, page.sessionId);
      await within(new Promise(resolve => setTimeout(resolve, 1500)), 5000, "", opts.signal);
      const facts = await evaluate<{ title: string; url: string; text: string; height: number;
        typography?: PageCaptureTypography;
        blocks?: Array<{ left: number; top: number; right: number; bottom: number; fs: number; chars: number; heading?: boolean }>;
        headings: Array<{ text: string; left: number; top: number; right: number; bottom: number }> }>(browser, page, PAGE_FACTS);
      const wanted = opts.fullPage ? Math.max(opts.height, Math.min(Math.ceil(facts.height), opts.maxHeight ?? 12_000)) : opts.height;
      // A whole page too long for one picture at this scale is drawn a little less sharp, in quarter steps, rather
      // than cut short, when the caller left the choice to fit it.
      let used = scale;
      if (opts.fullPage && opts.fitScale) {
        const fit = Math.max(1, Math.floor(4 * Math.min(scale, Math.sqrt(MAX_PAGE_CAPTURE_PIXELS / (opts.width * wanted)), MAX_PAGE_CAPTURE_HEIGHT / wanted)) / 4);
        if (fit < scale) {
          used = fit;
          await browser.send("Emulation.setDeviceMetricsOverride", { width: opts.width, height: opts.height, deviceScaleFactor: used, mobile: false }, page.sessionId);
          await within(new Promise(resolve => setTimeout(resolve, 500)), 5000, "", opts.signal);
        }
      }
      // The longest page that fits, in CSS pixels, at this width and scale.
      const longest = Math.floor(Math.min(MAX_PAGE_CAPTURE_PIXELS / (opts.width * used * used), MAX_PAGE_CAPTURE_HEIGHT / used));
      const height = opts.fullPage ? Math.max(opts.height, Math.min(wanted, longest)) : opts.height;
      const quotes = opts.locate?.length
        ? await evaluate<PageCapture["quotes"]>(browser, page, `(${QUOTE_BOXES})(${JSON.stringify(opts.locate)}, ${opts.width}, ${height})`)
        : undefined;
      const shoot = async (top: number, tall: number) => Buffer.from((await browser.send("Page.captureScreenshot", { format: "png",
        captureBeyondViewport: !!opts.fullPage, clip: { x: 0, y: top, width: opts.width, height: tall, scale: 1 } }, page.sessionId) as { data: string }).data, "base64");
      let png: Buffer;
      if (height * used <= PAGE_CAPTURE_PIECE_HEIGHT) png = await shoot(0, height);
      else {
        // Each piece a whole number of CSS pixels that is a whole number of the picture's, at any scale in quarter steps.
        const step = Math.max(4, Math.floor(PAGE_CAPTURE_PIECE_HEIGHT / used / 4) * 4);
        const pieces: Buffer[] = [];
        for (let top = 0; top < height; top += step) {
          opts.signal?.throwIfAborted();
          pieces.push(await shoot(top, Math.min(step, height - top)));
        }
        png = await stackPngs(pieces);
      }
      const headings = facts.headings.filter(h => h.top < height).map(h => ({ text: h.text, box: {
        left: Math.max(0, h.left / opts.width), top: Math.max(0, h.top / height), right: Math.min(1, h.right / opts.width), bottom: Math.min(1, h.bottom / height) } }));
      const round4 = (n: number) => Math.round(n * 10000) / 10000;
      const blocks: CaptureTextBlock[] = (facts.blocks ?? [])
        .filter(b => b.bottom > 0 && b.top < height && b.right > 0 && b.left < opts.width && b.fs > 0)
        .map(b => ({
          l: round4(Math.max(0, b.left / opts.width)),
          t: round4(Math.max(0, b.top / height)),
          r: round4(Math.min(1, b.right / opts.width)),
          b: round4(Math.min(1, b.bottom / height)),
          fs: b.fs,
          chars: b.chars,
          ...(b.heading && { heading: true }),
        }));
      // Embed capture layout/typography metadata in a standard PNG tEXt chunk so graphic_render knows exact font scale.
      png = embedCaptureMeta(png, {
        cssWidth: opts.width,
        scale: used,
        ...(facts.typography?.headingFontPx && { headingFontPx: facts.typography.headingFontPx }),
        ...(facts.typography?.bodyFontPx && { bodyFontPx: facts.typography.bodyFontPx }),
        ...(facts.typography?.contentWidth && { contentWidth: facts.typography.contentWidth }),
        ...(facts.typography?.scrollWidth && { scrollWidth: facts.typography.scrollWidth }),
        ...(blocks.length && { blocks }),
      });
      // The picture's own size, from its header: what Chrome drew, which a page can't talk it out of.
      const drawn = png.length >= 24 ? { width: png.readUInt32BE(16), height: png.readUInt32BE(20) } : undefined;
      return { png, title: facts.title, url: facts.url, text: facts.text, ...(quotes && { quotes }),
        width: drawn?.width ?? Math.round(opts.width * used), height: drawn?.height ?? Math.round(height * used),
        cssWidth: opts.width, scale: used, ...(facts.typography && { typography: facts.typography }), headings };
    });
  } finally {
    await proxy?.close();
  }
}

/** Where the drawn part of each frame is, as fractions of the frame: the box around its pixels that aren't transparent. */
export interface GraphicCoverage {
  time: number;
  box: { left: number; top: number; right: number; bottom: number } | null;
  /** Bounds of just the opaque pixels (alpha >= 220), as fractions of the frame. Absent when none are opaque. */
  opaqueBox?: NonNullable<GraphicCoverage["box"]>;
  /** Percent of each requested keepClear area covered by opaque pixels, in request order. */
  coveredPercent?: number[];
  /** Fraction (0..1) of the frame whose pixels are effectively opaque (alpha >= 220), present when drawn. */
  opaqueShare?: number;
  /** Mean alpha across the frame (0..1), present when drawn; catches fade-outs on semi-transparent overlays too. */
  alphaShare?: number;
}

/** Measure alpha on a quarter-size video canvas. Like an untransformed timeline clip, the
 * graphic fits inside the canvas and is centered. The margins have zero alpha. */
export async function graphicCoverage(file: string, times: number[], size: { width: number; height: number }, opts: {
  ffmpegPath?: string; signal?: AbortSignal;
  /** [left, top, right, bottom] in percent of the video. */
  keepClear?: readonly (readonly number[])[];
} = {}): Promise<GraphicCoverage[]> {
  const w = Math.max(2, Math.round(size.width / 4)), h = Math.max(2, Math.round(size.height / 4));
  const round = (n: number) => Math.round(n * 1000) / 1000;
  const bounds = (left: number, top: number, right: number, bottom: number) =>
    ({ left: round(left / w), top: round(top / h), right: round((right + 1) / w), bottom: round((bottom + 1) / h) });
  const px = (percent: number, size: number) => Math.min(100, Math.max(0, percent)) * size / 100;
  const still = isImagePath(file);
  const measure = async (time?: number) => {
    const { stdout } = await runCapture(resolveFfmpeg(opts.ffmpegPath), [
      ...FFMPEG_BASE_ARGS, ...(time !== undefined ? ["-ss", fnum(time)] : []), "-i", file, "-frames:v", "1",
      "-vf", `format=rgba,alphaextract,scale=${w}:${h}:flags=area:force_original_aspect_ratio=decrease,format=gray,pad=${w}:${h}:(ow-iw)/2:(oh-ih)/2:color=black`, "-f", "rawvideo", "pipe:1",
    ], { signal: opts.signal });
    const areas = opts.keepClear?.map(b => ({
      left: px(b[0]!, w), top: px(b[1]!, h), right: px(b[2]!, w), bottom: px(b[3]!, h), covered: 0,
    })) ?? [];
    // A running count along one scanline lets every area reuse the same alpha pass.
    // Weight partial pixels at the edges so a narrow strip still measures accurately.
    const row = areas.length ? new Uint32Array(w + 1) : undefined;
    const countTo = (x: number) => {
      const i = Math.floor(x);
      return row![i]! + (x > i ? (x - i) * (row![i + 1]! - row![i]!) : 0);
    };
    let left = w, right = -1, top = h, bottom = -1, opaque = 0, alphaSum = 0;
    let solidLeft = w, solidRight = -1, solidTop = h, solidBottom = -1;
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const a = stdout[y * w + x] ?? 0;
        if (row) row[x] = opaque;
        if (a <= 2) continue;
        alphaSum += a;
        if (a >= 220) {
          opaque++;
          if (x < solidLeft) solidLeft = x;
          if (x > solidRight) solidRight = x;
          if (y < solidTop) solidTop = y;
          solidBottom = y;
        }
        if (x < left) left = x;
        if (x > right) right = x;
        if (y < top) top = y;
        bottom = y;
      }
      if (row) {
        row[w] = opaque;
        for (const area of areas) {
          const height = Math.min(y + 1, area.bottom) - Math.max(y, area.top);
          if (height > 0) area.covered += height * (countTo(area.right) - countTo(area.left));
        }
      }
    }
    return {
      box: right < 0 ? null : bounds(left, top, right, bottom),
      ...(opaque > 0 && { opaqueBox: bounds(solidLeft, solidTop, solidRight, solidBottom) }),
      ...(areas.length && { coveredPercent: areas.map(a => {
        const area = (a.right - a.left) * (a.bottom - a.top);
        return area > 0 ? round(100 * a.covered / area) : 0;
      }) }),
      ...(right >= 0 && {
        opaqueShare: round(opaque / (w * h)),
        alphaShare: Math.round((alphaSum / (255 * w * h)) * 10000) / 10000,
      }),
    };
  };
  if (still) {
    const once = await measure();
    return times.map(time => ({ time, ...once }));
  }
  return Promise.all(times.map(async time => ({ time, ...(await measure(time)) })));
}

/**
 * One moment of a graphic laid over a picture (a JPEG of the edit at that moment), or over mid grey when there is
 * none, as a JPEG `width` wide: how the editor will see it.
 */
export async function graphicOver(movie: string, time: number, background: Buffer | null, size: { width: number; height: number },
  opts: { ffmpegPath?: string; signal?: AbortSignal } = {}): Promise<Buffer> {
  const w = even(size.width), h = even(size.height);
  const still = isImagePath(movie);
  const base = background ? ["-f", "image2pipe", "-c:v", "mjpeg", "-i", "pipe:0"] : ["-f", "lavfi", "-i", `color=c=0x5a5a5a:s=${w}x${h}:d=1`];
  const graphicInput = still ? ["-i", movie] : ["-ss", fnum(time), "-i", movie];
  // Video graphics are BT.709 limited-range; still PNG graphics are full-range RGB straight from Chrome.
  const color = still ? "" : ":in_color_matrix=bt709:in_range=tv";
  const graphicScale = `[1:v]scale=${w}:${h}:force_original_aspect_ratio=decrease:force_divisible_by=2${color},format=rgba[g]`;
  const { stdout } = await runCapture(resolveFfmpeg(opts.ffmpegPath), [
    ...FFMPEG_BASE_ARGS, ...base, ...graphicInput,
    "-filter_complex", `[0:v]scale=${w}:${h},format=rgba[b];${graphicScale};[b][g]overlay=x=(W-w)/2:y=(H-h)/2:format=auto,format=yuvj420p`,
    "-frames:v", "1", "-c:v", "mjpeg", "-q:v", "3", "-f", "image2pipe", "pipe:1",
  ], { stdin: background ?? undefined, signal: opts.signal, maxStdout: 8 * 1024 * 1024 });
  if (!stdout.length) throw new Error(`No frame of the graphic at ${time}s`);
  return stdout;
}
