import { useCallback, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type PointerEvent } from "react";
import { clock } from "../../lib/format";
import { arrowSeekTime, isComposing, matchStepShortcut } from "../../lib/hotkeys";
import type { ScrubRelease } from "../../lib/player";
import { usePlayerStore } from "../../stores/player";
import { ScrubPreview, type HoverVideo } from "../player/ScrubPreview";
import { compactReviewLayout, compactReviewHit, editAtTime, type CompactReviewHit, type CompactReviewRow } from "./compactReviewLayout";
import type { ReviewBarMark } from "./reviewBarMarks";
import { timelinePosition } from "./useTimelineZoom";
import "./ReviewBar.css";

export interface ReviewBarProps {
  duration: number;
  /** Omit for a plain scrubber. An empty list still shows the review rows and scale. */
  marks?: readonly ReviewBarMark[];
  /** While a cut is open the player may include removed footage. The overview always uses the working edit. */
  timeAt?(playerTime: number): number;
  onSeek(time: number): void;
  onSelectTime?(time: number): void;
  onScrubStart?(gesture: AbortSignal): ((release?: ScrubRelease) => void) | undefined;
  frameAt(time: number, exact?: boolean): string | undefined;
  hoverVideo?: HoverVideo;
  assetColor?: string;
  fps?: number;
}

const NO_MARKS: readonly ReviewBarMark[] = [];

function stamp(time: number) {
  const ticks = Math.round(time * 100);
  return `${clock(Math.floor(ticks / 100))}.${String(ticks % 100).padStart(2, "0")}`;
}

interface Point { time: number; radius: number; row: CompactReviewRow }

// Leave room for both endpoints, even when the video's length isn't a whole interval.
function reviewScale(total: number, width: number) {
  if (!width || !total) return [];
  const labelWidth = total >= 3600 ? 64 : 40;
  const spacing = total / Math.max(1, Math.floor(width / (labelWidth + 30)));
  const step = [1, 2, 5, 10, 15, 30, 60, 120, 180, 240, 300, 600, 900, 1800, 3600]
    .find(t => t >= spacing) ?? Math.ceil(spacing / 3600) * 3600;
  const ticks = [{ x: labelWidth / 2, time: 0 }];
  for (let t = step; t < total; t += step) {
    const x = width * t / total;
    if (width - x >= labelWidth * 1.5 + 6) ticks.push({ x, time: t });
  }
  if (width >= labelWidth * 2 + 6 && total >= 1) ticks.push({ x: width - labelWidth / 2, time: total });
  return ticks;
}

interface Gesture {
  id: number;
  x: number;
  y: number;
  target?: ReviewBarMark;
  lifetime: AbortController;
  finish?: () => void;
  paint?: number;
  next: number;
  sent?: number;
}

function release(gesture: Gesture) {
  if (gesture.paint !== undefined) cancelAnimationFrame(gesture.paint);
  gesture.lifetime.abort();
  gesture.finish?.();
}

/** A full-length overview, independent of the zoom and expanded cut bands in the detailed timeline. */
export function ReviewBar({ duration, marks: reviewMarks, timeAt, onSeek, onSelectTime, onScrubStart,
  frameAt, hoverVideo, assetColor, fps = 30 }: ReviewBarProps) {
  const basic = reviewMarks === undefined;
  const marks = reviewMarks ?? NO_MARKS;
  const slider = useRef<HTMLDivElement>(null);
  const head = useRef<HTMLSpanElement>(null);
  const progress = useRef<HTMLSpanElement>(null);
  const elapsed = useRef<HTMLSpanElement>(null);
  const scale = useRef<HTMLDivElement>(null);
  const cursor = useRef<HTMLSpanElement>(null);
  const readout = useRef<HTMLSpanElement>(null);
  const current = useRef<Gesture | null>(null);
  const [pressed, setPressed] = useState(false);
  const [hover, setHover] = useState<CompactReviewHit>();
  const [width, setWidth] = useState(0);
  const hoverPoint = useRef<Point | undefined>(undefined);
  const total = Number.isFinite(duration) && duration > 0 ? duration : 0;

  useLayoutEffect(() => {
    const rail = slider.current;
    if (!rail || basic) return;
    const measure = () => setWidth(rail.getBoundingClientRect().width);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(rail);
    return () => observer.disconnect();
  }, [total, basic]);

  const layout = useMemo(() => compactReviewLayout(marks, width, total), [marks, width, total]);
  const ticks = useMemo(() => basic ? [] : reviewScale(total, width), [basic, total, width]);
  const clockWidth = total >= 3600 ? 64 : 46;

  // Keep playback out of React. Only the clock and progress move, even for thousands of edits.
  useLayoutEffect(() => {
    const rail = slider.current, needle = head.current, fill = progress.current, counter = elapsed.current;
    if (!rail || !needle || !fill || !total) return;
    const labels = Array.from(scale.current?.children ?? []) as HTMLElement[];
    let spoken = Number.NaN;
    const paint = (time: number, exact: boolean) => {
      const at = timelinePosition(time, 0, total, timeAt);
      const fraction = at / total;
      needle.style.setProperty("--position", `${fraction * 100}cqw`);
      fill.style.transform = `scaleX(${fraction})`;
      if (counter) {
        const left = Math.max(0, Math.min(width - clockWidth, width * fraction - clockWidth / 2));
        counter.style.transform = `translate3d(${left}px, 0, 0)`;
        ticks.forEach(({ x }, i) => {
          const obscured = Math.abs(x - left - clockWidth / 2) < clockWidth + 3;
          if (labels[i]!.hidden !== obscured) labels[i]!.hidden = obscured;
        });
      }
      if (exact || Math.floor(at) !== Math.floor(spoken)) {
        if (counter) counter.textContent = clock(at);
        rail.setAttribute("aria-valuenow", String(at));
        rail.setAttribute("aria-valuetext", stamp(at));
        spoken = at;
      }
    };
    paint(usePlayerStore.getState().time, true);
    return usePlayerStore.subscribe((now, before) => {
      if (now.time !== before.time || now.playing !== before.playing) paint(now.time, !now.playing || now.seeks !== before.seeks);
    });
  }, [timeAt, total, width, clockWidth, ticks]);

  useLayoutEffect(() => () => {
    if (current.current) release(current.current);
    current.current = null;
  }, []);

  const bars = useMemo(() => <>
    {layout.dots.map(({ x, marks }) => <i key={x} className="review-bar-dot" data-kind={marks[0]!.kind}
      style={{ left: x }} />)}
    {layout.blocks.map(({ x, width }) => <i key={x} className="review-bar-asset" style={{ left: x, width }} />)}
  </>, [layout]);

  // Refresh the note if an approval lands beneath a stationary pointer.
  const showHover = useCallback((point: Point) => {
    const hit = compactReviewHit(layout, point.time, point.row, point.radius);
    setHover(previous => previous && previous.pin === hit.pin && previous.asset === hit.asset
      && previous.count === hit.count && previous.isCutsOnly === hit.isCutsOnly && previous.target === hit.target ? previous : hit);
    if (cursor.current) {
      cursor.current.hidden = false;
      cursor.current.style.left = `${point.time / total * 100}%`;
    }
    if (readout.current) readout.current.textContent = clock(hit.pin ?? point.time);
  }, [layout, total]);
  useLayoutEffect(() => {
    if (hoverPoint.current && total) showHover(hoverPoint.current);
  }, [showHover, total]);

  if (!total) return null;
  const atPointer = (e: PointerEvent<HTMLDivElement>): Point => {
    const { left, top, width } = e.currentTarget.getBoundingClientRect();
    const time = width ? total * Math.max(0, Math.min(1, (e.clientX - left) / width)) : 0;
    const y = e.clientY - top;
    return { time, radius: e.pointerType === "touch" ? 9 : 6,
      row: y >= 8 && y < 25 ? "edit" : y >= 25 && y < 42 ? "asset" : "scrub" };
  };
  const clearHover = () => {
    hoverPoint.current = undefined;
    setHover(undefined);
    if (cursor.current) cursor.current.hidden = true;
  };
  const preview = (e: PointerEvent<HTMLDivElement>) => {
    if (e.pointerType === "touch" || e.buttons || current.current) return;
    hoverPoint.current = atPointer(e);
    showHover(hoverPoint.current);
  };
  const seek = (g: Gesture) => {
    g.paint = undefined;
    if (g.sent === g.next) return;
    g.sent = g.next;
    onSeek(g.next);
  };
  // A press on red is undecided until release. Crossing the threshold turns it into an ordinary
  // scrub for the rest of the gesture, even if the pointer comes back to exactly where it started.
  const move = (g: Gesture, e: PointerEvent<HTMLDivElement>) => {
    if (g.target) {
      if (Math.hypot(e.clientX - g.x, e.clientY - g.y) <= (e.pointerType === "touch" ? 7 : 3)) return;
      g.target = undefined;
      g.finish = onScrubStart?.(g.lifetime.signal);
    }
    g.next = atPointer(e).time;
    if (e.type === "pointermove") g.paint ??= requestAnimationFrame(() => seek(g));
  };
  const finish = (e: PointerEvent<HTMLDivElement>) => {
    const g = current.current;
    if (!g || g.id !== e.pointerId) return;
    current.current = null;
    setPressed(false);
    if (e.type === "pointerup") {
      move(g, e);
      if (g.target) {
        const target = g.target;
        release(g);
        // Approval or a new save can arrive while a button is down. Never reopen a retired mark.
        marks.find(m => m.kind === target.kind && m.start === target.start && m.label === target.label
          && m.edit?.changeId === target.edit?.changeId && m.edit?.spot === target.edit?.spot)?.open?.();
        return;
      }
      if (g.paint !== undefined) cancelAnimationFrame(g.paint);
      seek(g);
      onSelectTime?.(g.next);
    }
    release(g);
  };

  const kind = hover?.isCutsOnly ? "cut" : "edit";
  return <div className="review-bar" data-basic={basic || undefined} style={{ "--review-asset": assetColor } as CSSProperties}>
    <ScrubPreview hoverOnMoveOnly duration={total} frameAt={frameAt} hoverVideo={hoverVideo}
      suspended={pressed} pin={hover?.pin}
      note={<span className="review-bar-caption">
        <span ref={readout} className="review-bar-time" />
        {!!hover?.count && <span className="review-bar-note">{hover.count} {kind}{hover.count === 1 ? "" : "s"}</span>}
        {hover?.asset && <span className="review-bar-broll">B-roll</span>}
      </span>}>
      <div ref={slider} className="review-bar-slider" role="slider" aria-label={basic ? "Full video scrubber" : "Review bar"} tabIndex={0}
        aria-description={basic ? "Use the arrow keys to seek through the whole video."
          : "Red dots show edits to review. The lower row shows B-roll and graphics. Use the arrow keys to seek and Enter to open an edit at the playhead."}
        aria-valuemin={0} aria-valuemax={total} data-pressed={pressed || undefined} data-actionable={!!hover?.target?.open || undefined}
        onPointerLeave={clearHover}
        onPointerDown={e => {
          if (!e.isPrimary || e.button !== 0 || current.current) return;
          e.currentTarget.setPointerCapture(e.pointerId);
          const point = atPointer(e);
          const { target } = compactReviewHit(layout, point.time, point.row, point.radius);
          clearHover();
          setPressed(true);
          const g: Gesture = { id: e.pointerId, x: e.clientX, y: e.clientY, next: point.time, lifetime: new AbortController(),
            target: target?.open ? target : undefined };
          current.current = g;
          if (!g.target) {
            g.finish = onScrubStart?.(g.lifetime.signal);
            seek(g);
          }
        }}
        onPointerMove={e => {
          const g = current.current;
          if (!g) preview(e);
          else if (g.id === e.pointerId) move(g, e);
        }}
        onPointerUp={finish} onPointerCancel={finish} onLostPointerCapture={finish}
        onKeyDown={e => {
          if (e.defaultPrevented || isComposing(e) || current.current) return;
          const at = timelinePosition(usePlayerStore.getState().time, 0, total, timeAt);
          const step = matchStepShortcut(e);
          if (!step && (e.metaKey || e.ctrlKey || e.altKey)) return;
          if (!step && e.key === "Enter") {
            const mark = editAtTime(marks, at, 0.5 / fps);
            if (!mark?.open) return;
            e.preventDefault();
            e.stopPropagation();
            if (!e.repeat) mark.open();
            return;
          }
          const destination = step ? arrowSeekTime(at, step.dir, step.frame, fps)
            : { Home: 0, End: total, PageUp: at - total / 10, PageDown: at + total / 10 }[e.key];
          if (destination === undefined) return;
          e.preventDefault();
          e.stopPropagation();
          const time = Math.max(0, Math.min(total, destination));
          onSeek(time);
          onSelectTime?.(time);
        }}>
        <div className="review-bar-track" aria-hidden="true">
          <span className="review-bar-progress"><span ref={progress} /></span>
          {!basic && <>
            {bars}
            <div ref={scale} className="review-bar-scale">
              {ticks.map(({ time, x }) => <span key={time} style={{ left: x }}>{clock(time)}</span>)}
            </div>
          </>}
          <span ref={cursor} className="review-bar-cursor" hidden />
          <span ref={head} className="review-bar-head" />
          {!basic && <span ref={elapsed} className="review-bar-elapsed" style={{ width: clockWidth }} />}
        </div>
      </div>
    </ScrubPreview>
  </div>;
}
