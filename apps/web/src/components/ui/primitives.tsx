import { PageCovered } from "../../lib/pageVisibility";
import { useContext, useEffect, useLayoutEffect, useId, useRef, useState, type ComponentPropsWithoutRef, type ReactNode } from "react";
import { errorMessage } from "../../lib/requestError";
import { ReportLink } from "../shell/ReportLink";

/** Render a formatted clock or range with any `.123` millisecond suffix dimmed and slightly smaller. */
export function DimMs({ text }: { text: string }) {
  if (!text.includes(".")) return <>{text}</>;
  const parts = text.split(/(\.\d+)/g);
  return <>{parts.map((part, i) => part.startsWith(".") ? <span key={i} className="time-ms">{part}</span> : part)}</>;
}

export function Spinner({ className = "" }: { className?: string }) {
  return (
    <span
      role="status"
      aria-label="Loading"
      className={`inline-block shrink-0 size-4 rounded-full border-2 border-line border-t-fg animate-spin ${className}`}
    />
  );
}

export function Loading({ label = "Loading…" }: { label?: string }) {
  return (
    <div className="flex items-center justify-center gap-2 py-16 text-muted">
      <Spinner /> <span>{label}</span>
    </div>
  );
}

export function EmptyState({ title, body, action, icon = "film" }: { title: string; body?: string; action?: ReactNode; icon?: IconName }) {
  return (
    <div className="empty-state">
      <span className="empty-glyph"><Icon name={icon} size={27} /></span>
      <div className="text-[17px] font-semibold tracking-tight">{title}</div>
      {body && <div className="text-muted max-w-sm [overflow-wrap:anywhere]">{body}</div>}
      {action && <div className="mt-2">{action}</div>}
    </div>
  );
}

export function ErrorState({ title = "Something went wrong", body, onRetry, retryLabel = "Retry" }: { title?: string; body?: string; onRetry?: () => void; retryLabel?: string }) {
  return (
    <div role="alert" className="m-4 rounded-lg border border-bad/40 bg-bad/5 p-4">
      <div className="text-bad font-medium">{title}</div>
      {body && <div className="text-muted mt-1 break-words">{body}</div>}
      <div className="flex flex-wrap gap-2 mt-3">
        {onRetry && (
          <button className="btn-ghost" onClick={onRetry}>
            {retryLabel}
          </button>
        )}
        <ReportLink about={body ? `${title}: ${body}` : title} />
      </div>
    </div>
  );
}

export function InlineError({ children }: { children: ReactNode }) {
  if (!children) return null;
  return (
    <div role="alert" className="text-bad text-[12px] mt-1 min-w-0 [overflow-wrap:anywhere]">
      {children}
    </div>
  );
}

/** `reused`: the part of `value` that was already done before this run began, drawn striped at the bar's start. */
export function ActivityProgress({ label, value, reused, children }: { label: string; value?: number; reused?: number; children: ReactNode }) {
  const bar = <progress aria-label={label} className="activity-progress" value={value} max={1} />;
  return <>
    {reused && value !== undefined ? <div className="activity-progress-track">
      {bar}
      <span className="activity-progress-reused" style={{ width: `${Math.min(reused, value) * 100}%` }} aria-hidden="true" />
    </div> : bar}
    <div role="status" className="mt-1.5 text-xs text-muted tnum min-w-0 [overflow-wrap:anywhere]">{children}</div>
  </>;
}

type Tone = "neutral" | "info";
const TONE: Record<Tone, string> = {
  neutral: "bg-raised text-muted",
  info: "bg-raised text-fg",
};

export function Chip({ tone = "neutral", children }: { tone?: Tone; children: ReactNode }) {
  return (
    <span className={`chip ${TONE[tone]} `}>
      {children}
    </span>
  );
}

/** Dot-separated metadata items that keep each segment together and hide any dot that wraps to a new line. */
export function DotList({ items, className = "" }: { items: readonly (ReactNode | false | null | undefined)[]; className?: string }) {
  const shown = items.filter((item): item is ReactNode => item !== false && item !== null && item !== undefined && item !== "");
  if (!shown.length) return null;
  return (
    <span className={`dot-list${className ? ` ${className}` : ""}`}>
      {shown.map((item, i) => (
        <span key={i} className="dot-item">
          {i > 0 && <span className="dot-sep" aria-hidden="true"> · </span>}
          {item}
        </span>
      ))}
    </span>
  );
}

/**
 * Native modality keeps focus inside the topmost overlay and restores its opener. The keyboard starts on the first
 * field or button, or with `focusSelf` on the dialog itself: for a list whose first button would act on a row at once.
 */
export function DialogSurface({ children, onDismiss, focusSelf, modal = true, dismissOutsideIgnore, className, ...props }: ComponentPropsWithoutRef<"dialog"> & { onDismiss(): void; focusSelf?: boolean; modal?: boolean; dismissOutsideIgnore?: string }) {
  const ref = useRef<HTMLDialogElement>(null);
  const covered = useContext(PageCovered);
  const dismissRef = useRef(onDismiss);
  dismissRef.current = onDismiss;
  // A press that began inside, such as a text selection dragged past the edge, is not a click on the backdrop.
  const pressedOutside = useRef(false);
  const outside = (e: { clientX: number; clientY: number; currentTarget: HTMLDialogElement }) => {
    const bounds = e.currentTarget.getBoundingClientRect();
    return e.clientX < bounds.left || e.clientX > bounds.right || e.clientY < bounds.top || e.clientY > bounds.bottom;
  };
  // Chromium closes a dialog on a second Esc in a row whatever its cancel handler answered, and says so with a toggle.
  // One its owner still shows comes back: left closed, a dialog that stays while its action runs could never be reopened.
  useLayoutEffect(() => {
    if (covered) return;
    const dialog = ref.current!;
    // Checked once the commit is over: a dialog its owner took away is off the page by then.
    const reopen = () => queueMicrotask(() => {
      if (dialog.isConnected && !dialog.hidden && !dialog.open) {
        if (modal) dialog.showModal(); else dialog.show();
      }
    });
    for (const type of ["toggle", "close"]) dialog.addEventListener(type, reopen);
    return () => { for (const type of ["toggle", "close"]) dialog.removeEventListener(type, reopen); };
  }, [modal, covered]);
  // A native modal owns focus above even an inert parent. Release the top
  // layer while covered, keeping the form and its unsaved fields in place.
  useLayoutEffect(() => {
    if (covered) return;
    const dialog = ref.current!;
    if (modal) dialog.showModal(); else dialog.show();
    const first = focusSelf ? dialog : dialog.querySelector<HTMLElement>("input:not([type=hidden]), textarea, select, button:not([data-close])");
    first?.focus();
    return () => dialog.close();
  }, [modal, covered]);
  useEffect(() => {
    if (modal || covered) return;
    const dialog = ref.current!;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented || e.isComposing || e.metaKey || e.ctrlKey || e.altKey || e.shiftKey) return;
      if ([...document.querySelectorAll("dialog[open]")].some(d => d !== dialog)) return;
      if (dialog.querySelector('[role="listbox"], [data-escape-owner]') || document.querySelector("[data-escape-owner]")) return;
      e.preventDefault();
      e.stopPropagation();
      dismissRef.current();
    };
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target;
      if (!(target instanceof Element)) return;
      if (dialog.contains(target)) return;
      if (document.documentElement.hasAttribute("data-media-dragging")) return;
      if ([...document.querySelectorAll("dialog[open]")].some(d => d !== dialog)) return;
      if (dialog.querySelector('[role="listbox"]')) return;
      if (target.closest('[role="listbox"], [role="menu"], [role="dialog"]')) return;
      if (dismissOutsideIgnore && target.closest(dismissOutsideIgnore)) return;
      dismissRef.current();
    };
    window.addEventListener("keydown", onKeyDown);
    document.addEventListener("pointerdown", onPointerDown, true);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      document.removeEventListener("pointerdown", onPointerDown, true);
    };
  }, [modal, covered, dismissOutsideIgnore]);
  return (
    <dialog {...props} hidden={covered || props.hidden} ref={ref} className={modal ? className : [className, "is-non-modal"].filter(Boolean).join(" ")} tabIndex={focusSelf ? -1 : undefined} onCancel={(e) => {
      if (e.target !== e.currentTarget) return;
      e.preventDefault();
      e.stopPropagation();
      onDismiss();
    }}
      onPointerDown={modal ? (e) => { pressedOutside.current = e.target === e.currentTarget && outside(e) && !e.currentTarget.querySelector("[data-shortcut-overlay]"); } : undefined}
      onClick={modal ? (e) => {
        if (e.target !== e.currentTarget) return;
        if (pressedOutside.current && outside(e)) onDismiss();
        pressedOutside.current = false;
      } : undefined}>
      {children}
    </dialog>
  );
}

export function Modal({ open, onClose, title, children, width = 440, footer, focusSelf, headerBottom, headerAction }: {
  open: boolean; onClose: () => void; title: string; children: ReactNode; width?: number; footer?: ReactNode; focusSelf?: boolean; headerBottom?: ReactNode; headerAction?: ReactNode;
}) {
  const id = useId();
  if (!open) return null;
  return (
    <DialogSurface onDismiss={onClose} focusSelf={focusSelf} aria-labelledby={id} className="studio-dialog fixed inset-0 m-auto card text-fg shadow-2xl w-[calc(100%-2rem)] max-h-[90dvh] flex flex-col backdrop:bg-black/60" style={{ maxWidth: width }}>
        <div className={headerBottom ? "border-b border-line" : "flex items-center justify-between gap-3 px-4 py-3 border-b border-line"}>
          {headerBottom ? (
            <>
              <div className="flex items-center justify-between gap-3 pt-3 pb-1.5">
                <h2 id={id} className="font-semibold text-[14px] min-w-0 [overflow-wrap:anywhere]">
                  {title}
                </h2>
                {headerAction && <div className="ml-auto shrink-0">{headerAction}</div>}
                <button data-close className="btn-icon shrink-0" aria-label="Close" title="Close (Esc)" onClick={onClose}>
                  <CloseIcon />
                </button>
              </div>
              {headerBottom}
            </>
          ) : (
            <>
              <h2 id={id} className="font-semibold text-[14px] min-w-0 [overflow-wrap:anywhere]">
                {title}
              </h2>
              {headerAction && <div className="ml-auto shrink-0">{headerAction}</div>}
              <button data-close className="btn-icon shrink-0" aria-label="Close" title="Close (Esc)" onClick={onClose}>
                <CloseIcon />
              </button>
            </>
          )}
        </div>
        <div className="p-4 overflow-y-auto">{children}</div>
        {footer && <div className="px-4 py-3 border-t border-line flex items-center justify-end gap-2">{footer}</div>}
    </DialogSurface>
  );
}

export function ConfirmDialog({ open, onClose, onConfirm, title, body, confirmLabel = "Confirm", danger, width }: { open: boolean; onClose: () => void; onConfirm: () => void | Promise<void>; title: string; body?: ReactNode; confirmLabel?: string; danger?: boolean; width?: number }) {
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  // A dialog that stays mounted while closed opens clean: the last attempt's error isn't this one's.
  useEffect(() => { if (!open) setErr(null); }, [open]);
  return (
    <Modal
      open={open}
      width={width}
      // The dialog stays until its action settles, as Cancel does: closed by Esc or the ×, a failure would have nowhere to show.
      onClose={() => { if (!busy) onClose(); }}
      title={title}
      footer={
        <>
          <button className="btn-ghost" onClick={onClose} disabled={busy}>
            Cancel
          </button>
          <button
            className={danger ? "btn-danger" : "btn-primary"}
            disabled={busy}
            onClick={async () => {
              setBusy(true);
              setErr(null);
              try {
                await onConfirm();
                onClose();
              } catch (e) {
                setErr(errorMessage(e));
              } finally {
                setBusy(false);
              }
            }}
          >
            {busy && <Spinner className="size-3" />}
            {confirmLabel}
          </button>
        </>
      }
    >
      <div className="text-muted [overflow-wrap:anywhere]">{body}</div>
      <InlineError>{err}</InlineError>
    </Modal>
  );
}

/** Right-side drawer. */
export function Drawer({ open, onClose, title, headerAction, children, width = 380, wrapContents, modal = true, dismissOutsideIgnore }: { open: boolean; onClose: () => void; title: string; headerAction?: ReactNode; children: ReactNode; width?: number; wrapContents?: (contents: ReactNode) => ReactNode; modal?: boolean; dismissOutsideIgnore?: string }) {
  if (!open) return null;
  const contents = <>
    {/* Headed as the workspace's columns are: 54px tall over the faint seam, its title in their 13px semibold (studio.css). */}
    <div className="drawer-head flex items-center justify-between gap-2 px-5 py-2.5 min-h-[54px]" data-tauri-drag-region="deep">
      <h2>{title}</h2>
      <div className="flex items-center gap-2">
        {headerAction}
        <button data-close className="btn-icon" aria-label="Close" title="Close (Esc)" onClick={onClose}>
          <CloseIcon />
        </button>
      </div>
    </div>
    <div className="px-5 py-4 overflow-y-auto flex-1">{children}</div>
  </>;
  return (
    <DialogSurface modal={modal} dismissOutsideIgnore={dismissOutsideIgnore} onDismiss={onClose} aria-label={title} className="studio-drawer fixed inset-y-0 left-auto right-0 m-0 h-full max-h-full max-w-full bg-panel text-fg border-l border-line shadow-2xl flex flex-col backdrop:bg-transparent" style={{ width }}>
      {wrapContents ? wrapContents(contents) : contents}
    </DialogSurface>
  );
}

export function Field({ label, children, hint, htmlFor }: { label: string; children: ReactNode; hint?: string; htmlFor?: string }) {
  return (
    <div className="mb-3">
      <label className="label" htmlFor={htmlFor}>
        {label}
      </label>
      {children}
      {hint && <div className="text-dim text-[11.5px] mt-1">{hint}</div>}
    </div>
  );
}

export function Toggle({ checked, onChange, label, disabled }: { checked: boolean; onChange: (v: boolean) => void; label: string; disabled?: boolean }) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      disabled={disabled}
      onClick={() => onChange(!checked)}
      className={`relative inline-flex h-4.5 w-8 shrink-0 items-center rounded-full transition-colors disabled:opacity-40 ${checked ? "bg-hi" : "bg-line"}`}
    >
      <span className={`inline-block size-3.5 rounded-full transition-transform ${checked ? "translate-x-4 bg-bg" : "translate-x-0.5 bg-muted"}`} />
    </button>
  );
}

/** A few choices side by side, one of them pressed, or none where `value` is none of them. */
export function Segmented<const T extends string>({ id, label, options, value, onChange, disabled }: {
  id?: string; label: string; options: Array<{ value: T; label: string; detail?: string }>; value: T | undefined; onChange(value: NoInfer<T>): void; disabled?: boolean;
}) {
  return (
    <div id={id} role="group" aria-label={label} className="export-segment">
      {options.map(option => (
        <button key={option.value} type="button" aria-pressed={option.value === value} disabled={disabled}
          aria-label={option.detail ? option.label : undefined} aria-description={option.detail}
          onClick={() => onChange(option.value)}>
          {option.label}
          {option.detail && <small className="block text-[11px] font-normal tnum opacity-85">{option.detail}</small>}
        </button>
      ))}
    </div>
  );
}

export function SectionTitle({ children, right }: { children: ReactNode; right?: ReactNode }) {
  return (
    <div className="flex items-center justify-between mb-3 mt-1">
      <h3 className="text-[15px] leading-tight font-semibold tracking-[-.02em] text-fg">{children}</h3>
      {right}
    </div>
  );
}

export function Kbd({ children }: { children: ReactNode }) {
  return <kbd className="kbd">{children}</kbd>;
}

function CloseIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden>
      <path d="M3 3l10 10M13 3L3 13" />
    </svg>
  );
}

export type IconName = "fullscreen" | "more" | "undo" | "reply" | "refresh" | "sync" | "update" | "play" | "pause" | "mic" | "stop" | "plus" | "chevron" | "check" | "checks" | "x" | "note" | "chat" | "diff" | "down" | "upload" | "export" | "link" | "trash" | "search" | "zoom" | "settings" | "help" | "warning" | "compare" | "film" | "folder" | "library" | "history" | "clock" | "stack" | "audio" | "sound" | "sound-off" | "image" | "arrow" | "monitor" | "review" | "star" | "star-filled" | "trim" | "captions" | "scissors" | "bulb" | "pencil" | "archive" | "box" | "point" | "file" | "paperclip" | "transitions"
  | "range" | "playhead" | "usage" | "laptop" | "desktop-pc" | "all-in-one" | "mac-mini" | "mac-studio" | "mac-pro" | "server" | "computer-chip";

const iconPaths: Record<IconName, ReactNode> = {
  usage: <path d="M3 13V9.5M8 13V3M13 13V6.5" strokeWidth="1.8" />,
  scissors: <><circle cx="4" cy="4" r="2" /><circle cx="4" cy="12" r="2" /><path d="M5.4 5.4 8 8m5.3-5.3-7.9 7.9m4.4-.7 3.5 3.5" /></>,
  trim: <path d="M8 2v2m0 3v2m0 3v2M1 8h4L3 6m2 2-2 2m12-2h-4l2-2m-2 2 2 2" />,
  captions: <><rect x="1" y="3" width="14" height="10" rx="2" /><path d="M3.5 7h3m2 0h3.5m-8.5 3h5m2 0H13" /></>,
  more: <g fill="currentColor" stroke="none"><circle cx="3" cy="8" r="1.5" /><circle cx="8" cy="8" r="1.5" /><circle cx="13" cy="8" r="1.5" /></g>,
  star: <path d="m8 1.5 2 4.1 4.5.7-3.25 3.2.75 4.5L8 11.85l-4 2.15.75-4.5L1.5 6.3l4.5-.7z" />,
  "star-filled": <path d="m8 1.5 2 4.1 4.5.7-3.25 3.2.75 4.5L8 11.85l-4 2.15.75-4.5L1.5 6.3l4.5-.7z" fill="currentColor" />,
  play: <path d="M4 2.5v11l9-5.5z" fill="currentColor" stroke="none" />,
  pause: <path d="M4 3v10M12 3v10" strokeWidth="2.4" />,
  fullscreen: <path d="M6 2H2v4m8-4h4v4M2 10v4h4m4 0h4v-4" />,
  mic: <><rect x="5.5" y="1" width="5" height="9" rx="2.5" fill="currentColor" stroke="none" />
    <path d="M3 7.5a5 5 0 0 0 10 0M8 12.5v2.25" /></>,
  stop: <rect x="3.5" y="3.5" width="9" height="9" rx="1.5" fill="currentColor" stroke="none" />,
  plus: <path d="M8 3v10M3 8h10" />,
  chevron: <path d="M6 3l5 5-5 5" />,
  check: <path d="M3 8.5l3 3 7-7" />,
  checks: <path d="M12 4l-7.33 7.33L1.33 8m13.34-1.33l-5 5-1-1" />,
  x: <path d="M3 3l10 10M13 3L3 13" />,
  pencil: <path d="M10.5 2.5l3 3L6 13H3v-3zM9 4l3 3" />,
  archive: <><rect x="2" y="2.5" width="12" height="3" rx=".75" /><path d="M3 5.5v7a1 1 0 0 0 1 1h8a1 1 0 0 0 1-1v-7M6.5 8.5h3" /></>,
  box: <rect x="2.5" y="3.5" width="11" height="9" rx="1.5" />,
  point: <><circle cx="8" cy="7" r="4.5" /><path d="M8 11.5V14" /></>,
  refresh: <path d="M13.5 6a5.8 5.8 0 1 0 .2 3.5M13.5 2.5V6H10" />,
  sync: <><path d="M12.7 5.5A5 5 0 0 0 3.8 4.6M3.3 10.5A5 5 0 0 0 12.2 11.4" /><path d="M13 3v2.7h-2.7M3 13v-2.7h2.7" /></>,
  // Circle with downward arrow: app update (distinct from reload/refresh and upward export/upload arrows).
  update: <><circle cx="8" cy="8" r="6" /><path d="M8 5v6M5.5 8.5 8 11l2.5-2.5" /></>,
  undo: <path d="M4 6.5h5.5a3.25 3.25 0 0 1 0 6.5H6.5M6.5 4 4 6.5 6.5 9" />,
  reply: <path d="M6.5 4.5 2.5 8l4 3.5M3 8h7a3.5 3.5 0 0 1 3.5 3.5v1" />,
  chat: <path d="M3 3.5h10a1 1 0 0 1 1 1v6a1 1 0 0 1-1 1H7l-3 2.5v-2.5H3a1 1 0 0 1-1-1v-6a1 1 0 0 1 1-1z" />,
  note: <path d="M12.8 8v4.5H7L3.5 15v-2.5H2V3h6m4-2v6m-3-3h6" />,
  diff: <path d="M3 4h10M3 8h6M3 12h10" />,
  down: <path d="M3 6l5 5 5-5" />,
  export: <path d="M2.5 8v5.5h11V8M8 10V2M4.8 5.2 8 2l3.2 3.2" />,
  upload: <path d="M8 11V3M4.5 6.5L8 3l3.5 3.5M3 13h10" />,
  link: <path d="M6.5 9.5l3-3M5 11a2.5 2.5 0 0 1 0-3.5l1.5-1.5M11 5a2.5 2.5 0 0 1 0 3.5L9.5 10" />,
  trash: <path d="M3 4.5h10M6 4.5V3h4v1.5M5 4.5l.5 8.5h5l.5-8.5" />,
  zoom: <><circle cx="6.7" cy="6.7" r="4.6" /><path d="m10.2 10.2 3.8 3.8M4.7 6.7h4m-2-2v4" /></>,
  search: <path d="M7 11.5a4.5 4.5 0 1 0 0-9 4.5 4.5 0 0 0 0 9zM10.5 10.5L14 14" />,
  settings: <path d="M2 4h4m3 0h5M2 8h7m3 0h2M2 12h2m3 0h7M6 2.5v3M10 6.5v3M5 10.5v3" />,
  range: <path d="M4.5 2.2H2v11.6h2.5m7-11.6H14v11.6h-2.5M5 8h6" />,
  playhead: <><path d="M6 1.6h4L8 4.4 6 1.6Z" fill="currentColor" /><path d="M8 4v10.3M5 5.6H3a1.4 1.4 0 0 0-1.4 1.4v4A1.4 1.4 0 0 0 3 12.4h2m6-6.8h2A1.4 1.4 0 0 1 14.4 7v4a1.4 1.4 0 0 1-1.4 1.4h-2" /></>,
  film: <><rect x="1.5" y="2.5" width="13" height="11" rx="1.7" /><path d="M4.5 3v10m7-10v10M2 6h2m-2 4h2m8-4h2m-2 4h2" /></>,
  folder: <path d="M1.5 4.2A1.2 1.2 0 0 1 2.7 3h3.2l1.4 1.5h6A1.2 1.2 0 0 1 14.5 5.7v6.1a1.2 1.2 0 0 1-1.2 1.2H2.7a1.2 1.2 0 0 1-1.2-1.2V4.2z" />,
  library: <><rect x="2" y="2" width="5" height="5" rx="1" /><rect x="9.5" y="2" width="4.5" height="5" rx="1" /><rect x="2" y="9.5" width="5" height="4.5" rx="1" /><rect x="9.5" y="9.5" width="4.5" height="4.5" rx="1" /></>,
  history: <path d="M2 7a6 6 0 1 1 1.5 5M2 3v4h4m2-3v4l2.5 1.5" />,
  clock: <><circle cx="8" cy="8" r="6" /><path d="M8 4.5V8l2.5 1.5" /></>,
  stack: <path d="m8 2 6 3.5L8 9 2 5.5 8 2Zm-6 7 6 3.5L14 9m-12 3 6 3.5 6-3.5" />,
  sound: <path d="M2 6v4h2.5L8 13V3L4.5 6zm8.5 0a3 3 0 0 1 0 4m2-6a6 6 0 0 1 0 8" />,
  "sound-off": <path d="M2 6v4h2.5L8 13V3L4.5 6zm8.75.25 3.5 3.5m0-3.5-3.5 3.5" />,
  audio: <path d="M2 6v4m3-7v10m3-8v6m3-10v14m3-9v4" />,
  image: <><rect x="2" y="2" width="12" height="12" rx="2" /><path d="m3 12 4-4 2 2 2-3 3 4" /><circle cx="5.5" cy="5.5" r=".6" /></>,
  arrow: <path d="M3 8h10m-5-5 5 5-5 5" />,
  monitor: <><rect x="1.5" y="2.5" width="13" height="9" rx="1.5" /><path d="M8 12v2m-3 0h6" /></>,
  laptop: <><rect x="2.5" y="2" width="11" height="8.5" rx="1" />
    <path d="M2.5 10.5h11l2 2.5c0 .6-.6 1-1.3 1H1.8C1.1 14 .5 13.6.5 13z" fill="currentColor" stroke="none" /></>,
  "desktop-pc": <><path d="M9 4H1v6.8h8M5 11v2m-2 0h4" />
    <rect x="10.6" y="1.7" width="4.5" height="12.6" rx=".9" /><path d="M12.6 4h.5m-.3 7.6h.05" /></>,
  "all-in-one": <><rect x="1" y="1.8" width="14" height="9.3" rx="1.2" /><path d="M1.5 8.8h13M7.3 11.3l-.6 2.4h2.6l-.6-2.4M5.6 14h4.8" /></>,
  "mac-mini": <><rect x="1" y="5.2" width="14" height="5.4" rx="2" fill="currentColor" fillOpacity=".14" />
    <path d="M3.7 8h1.1m6.8 0h.1m-7.5 4h7.6" /></>,
  "mac-studio": <><path d="m1.2 4.8 3-2.1h8.1l2.5 1.7v7.3l-2.9 1.8H2.7c-.9 0-1.5-.6-1.5-1.4z" fill="currentColor" fillOpacity=".16" />
    <path d="M1.8 5.1h9.9l2.7-1.5m-2.6 1.6v7.7M3.7 10.1h.5m1.9 0h.5m1.7 0h1.4" strokeWidth="1.1" /></>,
  "mac-pro": <><path d="M4.5 3V1.2m7 1.8V1.2M4.5 13v1.7m7-1.7v1.7" /><rect x="3" y="3" width="10" height="10" rx=".9" />
    <path d="M5.4 5.9h.1m2.4 0H8m2.4 0h.1m-4 2.2h.1m2.4 0h.1m-3.7 2.2h.1m2.4 0H8m2.4 0h.1" /></>,
  server: <><rect x="2" y="2" width="12" height="5" rx="1.25" /><rect x="2" y="9" width="12" height="5" rx="1.25" /><path d="M4.5 4.5h.1m-.1 7h.1" /></>,
  "computer-chip": <><rect x="3.7" y="3.7" width="8.6" height="8.6" rx="1.5" /><path d="M6 1.3v2m4-2v2M6 12.7v2m4-2v2M1.3 6h2m-2 4h2m9.4-4h2m-2 4h2" /></>,
  review: <><rect x="2" y="2" width="12" height="12" rx="2" /><path d="m5 8 2 2 4-4" /></>,
  help: <path d="M8 14.5a6.5 6.5 0 1 0 0-13 6.5 6.5 0 0 0 0 13zM6 6.5a2 2 0 1 1 3 1.7c-.7.4-1 .8-1 1.5M8 12h.01" />,
  warning: <><path d="M8 2.25 14.25 13.25H1.75Z" /><path d="M8 6.5v3.25M8 11.75h.01" /></>,
  // A frame split down the middle, its earlier half filled: the footage as it was before an edit.
  compare: <><path d="M2.75 5.25A1.75 1.75 0 0 1 4.5 3.5H8v9H4.5a1.75 1.75 0 0 1-1.75-1.75z" fill="currentColor" stroke="none" opacity=".45" /><rect x="2.75" y="3.5" width="10.5" height="9" rx="1.75" /><path d="M8 1.75v12.5" /></>,
  bulb: <path d="M5.6 10.4a4.2 4.2 0 1 1 4.8 0c-.4.3-.6.8-.6 1.3H6.2c0-.5-.2-1-.6-1.3zM6.6 14h2.8" />,
  file: <path d="M9.5 1.75H4.25a1 1 0 0 0-1 1v10.5a1 1 0 0 0 1 1h7.5a1 1 0 0 0 1-1V5zm0 0V5h3.25" />,
  paperclip: <path d="M12.2 6.8 6.9 12.1a2.7 2.7 0 0 1-3.8-3.8l5.8-5.8a1.8 1.8 0 0 1 2.55 2.55L5.7 10.8a.9.9 0 0 1-1.27-1.27L9.7 4.3" />,
  // Two frames meeting across a bowtie cut: visual transitions.
  transitions: <><rect x="1.75" y="3.25" width="12.5" height="9.5" rx="1.75" /><path d="M5.5 5.5 10.5 10.5M10.5 5.5 5.5 10.5M5.5 5.5v5M10.5 5.5v5" /></>,
};

export function Icon({ name, size = 14 }: { name: IconName; size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      {iconPaths[name]}
    </svg>
  );
}
