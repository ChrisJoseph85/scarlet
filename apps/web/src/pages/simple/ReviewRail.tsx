import { ConversationButton, editConversation, finishListEntrances, WorkingStep, useConversationListRef, type ConversationList } from "./Conversations";
import { useCallback, useContext, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";
import type { Task } from "@scarlet/shared";
import { showRequestInChat } from "../../lib/showRequestInChat";
import { recordRevisionReceipt, useRevisionReceipt } from "../../lib/revisionNotices";
import { AimRow, AimWords } from "../../components/review/AimRow";
import { useStillTurn } from "../../components/review/QueuedImg";
import { useCutFrame } from "../../components/review/previewFrame";
import { useNearView } from "../../lib/useNearView";
import { EditVersion } from "../../components/review/ThreadEdits";
import { Icon } from "../../components/ui/primitives";
import { ProjectDeskContext } from "../../components/shell/ProjectDeskContext";
import { ProgressReportPrompt } from "../../components/shell/SlowProgressReport";
import { WorkingText } from "../../components/ui/WorkingText";
import { clock as clockLabel } from "../../lib/format";
import { isWorkingTask } from "../../lib/taskRun";
import { useArrivingRows, useLeavingRows } from "./lowRiskFold";
import { useProjectStore } from "../../stores/project";
import { doneInTimelineOrder, type RailSection, type RailStore, type UnifiedRailRow } from "./railStore";
import { letGo, type HoveredReviewRow, type Nest } from "./types";
import { WorkingElapsed } from "./WorkingElapsed";
import { latestVisualMediaId } from "./workingThumbnail";
import { PosterShimmer, WorkSpin } from "./WorkSpin";

/**
 * The unified Edits and conversations list beside the video: every section (Needs review, Working, Done)
 * is sorted by video time — never stacked by chat request — and follow-up requests that modify the same edit
 * combine into one row.
 */
const COUNT_BUMP_MS = 750;

const SECTION_LABELS: Record<Exclude<RailSection, "low">, string> = {
  you: "Edits that need you",
  working: "With Scarlet",
  done: "Completed edits",
};

function InterruptedConversation({ projectId, notice, label, opened, asks, open }: {
  projectId: string; notice: NonNullable<Nest["interruption"]>; label: string; opened: boolean; asks: boolean;
  open(id: string, button: HTMLButtonElement): void;
}) {
  const receipt = useRevisionReceipt(projectId, notice.taskId);
  const requested = useRef(false);
  useEffect(() => {
    if (!opened || !requested.current) return;
    requested.current = false;
    showRequestInChat(notice.root);
    recordRevisionReceipt(projectId, notice.taskId, { read: true });
  }, [opened, projectId, notice.root, notice.taskId]);
  const reason = receipt?.read ? (asks ? "Needs your answer" : undefined)
    : receipt?.conflict ? "Couldn’t undo" : "Request interrupted";
  return <button type="button" data-undo-notice={!receipt?.read || undefined}
    title={reason ? `${reason} · Open conversation` : "Open conversation"}
    aria-label={`Open conversation for ${label}${reason ? ", " + reason : ""}`}
    aria-controls="conversation-panel" aria-expanded={opened}
    onClick={event => { requested.current = true; open(notice.threadId, event.currentTarget); }}>
    <Icon name="chat" size={15} />
  </button>;
}

type PosterOutcome = "kept" | "rejected";

// Offscreen rows must not hold a still slot while the decoder waits. Keep an already
// loaded picture on the same element until the replacement frame arrives.
function ReviewThumbnail({ src, onError }: { src: string; onError(src: string): void }) {
  const image = useRef<HTMLImageElement>(null);
  const near = useNearView(image, ".review-rail-scroll, .review-sec-body");
  const [loaded, setLoaded] = useState<{ src: string; url: string }>();
  // A direct URL already on the image won't fire another load event to release a new turn.
  const needsTurn = loaded?.url !== src && (near || loaded?.src === src);
  const [shown, release, attach] = useStillTurn(needsTurn ? src : undefined);
  const frame = useCutFrame(shown);
  return <img ref={element => { image.current = element; attach(element); }} src={frame ?? loaded?.url} alt=""
    data-loaded={loaded ? "" : undefined}
    onLoad={() => {
      if (!frame || shown !== src) return;
      release();
      setLoaded({ src, url: frame });
    }}
    onError={() => {
      if (!frame || shown !== src) return;
      release();
      onError(src);
    }} />;
}

function ReviewPoster({ src, chat, outcome, working }: {
  src?: string; chat?: boolean; outcome?: PosterOutcome; working?: boolean;
}) {
  const [failed, setFailed] = useState<string>();
  // Reconnecting to the same edit leaves the frame URL unchanged. Only retry failed pictures.
  useLayoutEffect(() => {
    if (!failed) return;
    const retry = () => setFailed(undefined);
    window.addEventListener("scarlet:reconnected", retry);
    return () => window.removeEventListener("scarlet:reconnected", retry);
  }, [failed]);
  const showWorking = !!working && !outcome;
  return <span className={showWorking ? "review-poster is-working" : "review-poster"} aria-hidden="true">
    <Icon name={chat ? "chat" : "film"} size={19} />
    {src && failed !== src && <ReviewThumbnail src={src} onError={setFailed} />}
    {showWorking && <PosterShimmer />}
    {outcome && <span className={outcome === "kept" ? "review-poster-kept" : "review-poster-rejected"}>
      <Icon name={outcome === "kept" ? "check" : "x"} size={22} />
    </span>}
  </span>;
}

function hasThumbnailContext(task?: Task): boolean {
  const c = task?.context;
  return !!(c && (c.mediaId || c.markedRange?.mediaId || c.mediaIds?.length || c.attachments?.length || c.clipIds?.length));
}

function WorkingRowPoster({ task, activeTaskId, chat, outcome, working, resolve }: {
  task?: Task; activeTaskId?: string; chat?: boolean; outcome?: PosterOutcome; working?: boolean;
  resolve(task?: Task, inspectedMediaId?: string): string | undefined;
}) {
  const inspectedMediaId = useProjectStore(s =>
    activeTaskId && s.current ? latestVisualMediaId(s.current.taskEvents[activeTaskId], s.current.media) : undefined,
  );
  return <ReviewPoster src={resolve(task, inspectedMediaId)} chat={chat} outcome={outcome} working={working} />;
}

export function ReviewRail({ conversations, projectId, store, headingHost, sample, open, onOpen, selected, spotlightRows, quietWorking = false, onStopWorking, onHover, hidden = false }: {
  projectId: string;
  conversations: ConversationList;
  store: RailStore;
  /** Show the live count between Projects and the tools while the list is in view. */
  headingHost?: HTMLElement | null;
  /** The original cut of the bundled sample, while it is still the video on screen. */
  sample?: { changeId: string; before: number; after: number };
  open: { working: boolean; done: boolean };
  onOpen(section: "working" | "done", open: boolean): void;
  /** What is open on the card, so its row is kept in view. */
  selected?: string;
  /** Rows highlighted after clicking a multi-edit chat reply pill. */
  spotlightRows?: ReadonlySet<string>;
  /** The open edit's row in Working has been lit a moment: it stops standing out, and the edit stays open. */
  quietWorking?: boolean;
  /** Stop active edits or remove queued edits for one row in Working. */
  onStopWorking?(taskIds: readonly string[], queuedOnly?: boolean): void;
  /** Light the timeline's marker while hovering a row. */
  onHover?(time?: number, target?: HoveredReviewRow): void;
  /** Out of sight while Notes mode or a conversation is open: it keeps its place and state for the way back. */
  hidden?: boolean;
}) {
  // A row pressed in Working stays lit: the editor chose it there.
  const [pressedInWorking, setPressedInWorking] = useState<string>();
  useEffect(() => { if (!quietWorking) setPressedInWorking(undefined); }, [quietWorking]);
  useSyncExternalStore(store.subscribe, store.snapshot, store.snapshot);
  const doneOpen = open.done;
  const paused = useProjectStore(s => s.current?.id === projectId ? !!s.current.project.editingPaused : false);
  // Rows are buttons. Keep a single report link outside them, even if several requests stall.
  const [delayed, setDelayed] = useState(0);
  const onDelay = useCallback(() => {
    setDelayed(n => n + 1);
    return () => setDelayed(n => n - 1);
  }, []);
  const { host, remember } = useConversationListRef(conversations.selected, conversations.rows);
  const openConversation = (id: string, button: HTMLButtonElement, row?: UnifiedRailRow) => {
    remember(button);
    conversations.open(id, row);
  };
  useLeavingRows(host);
  useArrivingRows(host);
  const view = store.view();
  const { optional, pastHour, display } = view;
  const sections = display.sections;
  const conversationRows = (section: "you" | "working" | "done") => conversations.rows
    .filter(r => r.section === section && (r.answer || !sections.you.some(edit => edit.threadId === r.thread.id && edit.asks)))
    .map(r => {
      // A request with no edit row of its own says what Scarlet is on, as every other row in Working does.
      const active = section === "working" ? r.thread.active : undefined;
      const busy = section === "working" && (!active || isWorkingTask(active.state));
      const work = section === "working" ? <>
        <WorkingElapsed taskIds={active ? [active.id] : undefined} tasks={r.thread.tasks}
          change={active ? undefined : r.thread.latest} since={active ? undefined : (r.thread.updatedAt || r.thread.createdAt)}
          active={open.working && !hidden} trailingDot />
        <WorkingText active={busy} className="review-work-step">{active && busy
          ? <WorkingStep onDelay={paused ? undefined : onDelay} task={active} thread={r.thread} callTime={conversations.callTime} />
          : busy ? "Working…" : paused ? "Paused" : "Queued"}</WorkingText>
      </> : undefined;
      return <ConversationButton key={r.thread.id} thread={r.thread} status={r.status} subtitle={r.subtitle} answer={section === "you" ? r.answer : undefined} answerTime={r.answerTime}
        work={work} working={busy} selected={conversations.selectedRow ? undefined : conversations.selected} open={openConversation} />;
    });
  const reviewQuestions = conversationRows("you"), doneQuestions = conversationRows("done");
  const workingConversations = conversationRows("working");
  const working = display.working + workingConversations.length;
  // WebKit does not anchor scroll position when a new answer arrives above
  // the edit being read. Compensate only when the first edit was scrolled past.
  const previousTop = useRef<{ offset: number; count: number }>(undefined);
  useLayoutEffect(() => {
    if (hidden) return;
    const scroll = host.current?.querySelector<HTMLElement>(".review-rail-scroll");
    const first = scroll?.querySelector<HTMLElement>(".review-rail-list > .simple-edits");
    const was = previousTop.current;
    if (!scroll || !first) {
      previousTop.current = undefined;
      return;
    }
    const offset = first.getBoundingClientRect().top - scroll.getBoundingClientRect().top + scroll.scrollTop;
    if (was && was.count !== reviewQuestions.length && scroll.scrollTop > 0 && scroll.scrollTop >= was.offset) {
      scroll.scrollTop += offset - was.offset;
    }
    previousTop.current = { offset, count: reviewQuestions.length };
  }, [reviewQuestions.length, sections.you.length, hidden]);
  const need = view.need + reviewQuestions.length;
  const { cache, reportStatus } = useContext(ProjectDeskContext) ?? {};
  useLayoutEffect(() => {
    if (!cache?.forProject(projectId).workspace) return;
    // Turns report their rows in layout effects. Finish only the restored entrances before the first paint.
    const frame = requestAnimationFrame(() => { if (host.current) finishListEntrances(host.current); });
    return () => cancelAnimationFrame(frame);
  }, [cache, projectId, host]);
  // A conversation that needs attention can add a row beyond the library's pending decisions.
  const reading = useProjectStore(s => s.current?.reviewStatus) ?? (store.opening ? "loading" : undefined);
  useLayoutEffect(() => {
    if (!reading) reportStatus?.({ id: projectId, need, working: working > 0 && !paused });
  }, [projectId, need, working, paused, reading, reportStatus]);
  // Applied and kept edits both count once. Keeping one only changes its status.
  const done = display.done + doneQuestions.length + sections.low.length;
  const hasYouRows = sections.you.length > 0 || reviewQuestions.length > 0;
  const nothing = need + sections.you.length + optional + sections.low.length + working + done === 0;

  // Subtle count tick when a revision moves into Working without expanding it.
  const [workingBump, setWorkingBump] = useState<{ seq: number; prev: number; active: boolean }>({ seq: 0, prev: 0, active: false });
  const workingRef = useRef<{ projectId: string; seen: boolean; count: number }>({ projectId, seen: false, count: working });
  const bumpSeq = useRef(0);
  const bumpTimer = useRef<number>(0);
  useEffect(() => () => clearTimeout(bumpTimer.current), []);
  useLayoutEffect(() => {
    const prev = workingRef.current;
    if (prev.projectId !== projectId) {
      prev.projectId = projectId;
      prev.seen = false;
      prev.count = working;
      clearTimeout(bumpTimer.current);
      setWorkingBump(cur => cur.active ? { ...cur, active: false } : cur);
      return;
    }
    if (nothing) {
      prev.seen = false;
      prev.count = working;
      return;
    }
    if (!prev.seen) {
      prev.seen = true;
      prev.count = working;
      return;
    }
    if (working > prev.count) {
      const from = prev.count;
      const seq = ++bumpSeq.current;
      setWorkingBump({ seq, prev: from, active: true });
      clearTimeout(bumpTimer.current);
      bumpTimer.current = window.setTimeout(() => {
        setWorkingBump(cur => cur.seq === seq ? { ...cur, active: false } : cur);
      }, COUNT_BUMP_MS);
    } else if (working < prev.count) {
      clearTimeout(bumpTimer.current);
      setWorkingBump(cur => cur.active ? { ...cur, active: false } : cur);
    }
    prev.count = working;
  }, [projectId, nothing, working]);

  const openRowKey = view.findOpen()?.key;
  // The row of the cut or edit that's open stays in view as Keep, ↑ ↓, or a chat reply jump reveals it.
  useEffect(() => {
    if (selected && openRowKey) host.current?.querySelector('[aria-current="true"]')?.scrollIntoView?.({ block: "nearest" });
  }, [selected, openRowKey, open.working, open.done]);

  const renderSectionList = (key: Exclude<RailSection, "low">) => {
    const rows = key === "done" ? doneInTimelineOrder(sections) : sections[key];
    if (!rows.length) return null;
    const listClass = pastHour ? "simple-pass-list simple-edits has-hours" : "simple-pass-list simple-edits";
    const freshRow = (rowKey: string) => {
      const latest = store.view();
      return latest.display.findByKey(rowKey) ?? latest.findByKey(rowKey);
    };
    const expanded = key === "you" || (key === "done" ? doneOpen : open.working);
    return <ol className={listClass} aria-label={SECTION_LABELS[key]}>
      {rows.map(row => {
        const leaving = !!row.leaving;
        const arriving = !!row.arriving;
        const lingering = row.lingering && (row.decided || row.rejected || row.skipped);
        const workingState = row.pending && !row.asks ? (row.busy ? "busy" : "pending") : undefined;
        const applied = key === "done" && !row.pending && !row.rejected && !row.skipped && !row.isMarker
          && (row.place === "optional" || !!row.safeEdit);
        const canStopRow = key === "working" && !leaving && !!onStopWorking && !!row.workingTaskIds?.length;
        const value = row.decision ?? row.value;
        const rowTime = row.placeLabel ?? clockLabel(row.displayAt);
        const needTime = row.needs || row.asks;
        const lead = <span className={needTime ? "edit-row-time simple-pass-time is-need" : "edit-row-time simple-pass-time"}>{rowTime}</span>;
        const moment = row.moment;
        const statusWord = key === "working" ? (row.workingStatus ?? row.word) : row.word;
        const ariaLabel = row.ariaLabel ?? (moment
          ? `${rowTime} ${row.label}, ${moment.more.replace("+ ", "and ")}`
          : row.rejected ? `${rowTime} ${row.label}, rejected`
          : row.skipped ? `${rowTime} ${row.label}, skipped`
          : `${rowTime}: ${row.label}${statusWord ? `, ${statusWord.replace(/…$/, "").toLowerCase()}` : !applied && row.decided ? (row.isMarker ? ", done" : ", kept") : needTime ? ", needs you" : ""}`);
        const inlineWork = key === "working";
        const thread = conversations.threadForRow(row);
        const notice = row.nests.find(n => n.interruption)?.interruption;
        const request = inlineWork && !row.open ? thread : undefined;
        const activeTask = row.busy && thread?.tasks.find(t => row.workingTaskIds?.includes(t.id) && isWorkingTask(t.state));
        const current = conversations.selected ? !conversations.selectedRow && request?.id === conversations.selected : row.on;
        const kept = !applied && row.decided && !row.skipped && !row.rejected && !row.needs;
        const rejected = row.rejected || row.skipped;
        const posterOutcome: PosterOutcome | undefined = lingering
          ? (kept ? "kept" : rejected ? "rejected" : undefined)
          : undefined;
        const kind = key === "done" && !row.isMarker && !row.isCall && !row.conversationCut
          && row.value !== row.decision && row.value !== "Edit" && row.value !== "To do" && row.value !== "Check" ? row.value : undefined;
        const detail = row.skipped ? "Skipped" : row.rejected ? "Rejected" : applied ? undefined
          : kept ? row.decision ?? (row.isMarker ? "Done" : "Kept") : statusWord ?? value;
        // Folded lists can contain hundreds of edits. The text-only reply target needs no frame.
        const matchedTask = inlineWork
          ? (activeTask || thread?.tasks.find(t => row.workingTaskIds?.includes(t.id)) || thread?.active || thread?.tasks.at(-1))
          : undefined;
        const rootTask = inlineWork && row.workingRunId && matchedTask?.id !== row.workingRunId
          ? thread?.tasks.find(t => t.id === row.workingRunId)
          : undefined;
        const posterTask = hasThumbnailContext(matchedTask) ? matchedTask : rootTask ?? matchedTask;
        const posterWorking = inlineWork ? row.busy : workingState === "busy";
        const poster = expanded && row.placeLabel && conversations.workingThumbnail
          ? <WorkingRowPoster task={posterTask} activeTaskId={activeTask ? activeTask.id : undefined}
              chat={request && request.tasks.length > 1} outcome={posterOutcome} working={posterWorking}
              resolve={conversations.workingThumbnail} />
          : <ReviewPoster src={expanded && !row.placeLabel ? conversations.thumbnail(row.displayAt) : undefined}
              chat={request && request.tasks.length > 1} outcome={posterOutcome} working={posterWorking} />;
        const itemClass = [leaving && "is-leaving", arriving && "is-arriving", canStopRow && "has-stop"].filter(Boolean).join(" ") || undefined;
        const spotlight = !spotlightRows ? undefined : spotlightRows.has(row.key) ? "match" : "dim";
        return <li key={row.key} className={itemClass}
            data-revision-key={row.key}
            data-run={key === "working" ? row.workingRunId : undefined}
            data-lingering={lingering ? "done" : undefined}
            data-working={workingState}
            data-paused={workingState === "pending" && paused ? "" : undefined}
            data-spotlight={spotlight}>
          <button type="button"
            className={["simple-edit", "with-poster", current && !(quietWorking && row.section === "working" && pressedInWorking !== row.key) && "is-on", rejected && "is-rejected", row.asks && "is-asking", row.isAskingCurrent && "is-asking-current", !row.on && !rejected && !applied && row.decided && "is-decided"].filter(Boolean).join(" ")}
            aria-current={current || undefined}
            data-log-control={row.logControl}
            data-log-label={row.logLabel}
            disabled={!request && !row.open && !row.showInChat}
            aria-label={inlineWork ? undefined : kind ? `${ariaLabel}, ${kind}` : ariaLabel}
            onClick={request ? event => openConversation(request.id, event.currentTarget) : letGo(() => {
              const fresh = freshRow(row.key);
              if (fresh?.open) conversations.close();
              if (!fresh?.open) return fresh?.showInChat?.();
              if (row.section === "working") setPressedInWorking(row.key);
              fresh.open();
            })}
            onPointerEnter={() => onHover?.(row.mark, row.hover)}
            onPointerLeave={() => onHover?.()}>
            {poster}
            <span className="simple-pass-label">
              <span className="simple-pass-words simple-edit-words">{request ? editConversation(request).title : row.label}
                {inlineWork ? <small className="review-work-line">
                  {!request && <>
                    <span className="review-poster-time">{rowTime}</span>
                    <span className="review-work-dot" aria-hidden="true">·</span>
                  </>}
                  {!row.sendingRevision && <WorkingElapsed taskIds={row.workingTaskIds} runId={row.workingRunId} tasks={thread?.tasks}
                    change={!row.workingTaskIds?.length ? thread?.latest : undefined} active={expanded && !hidden} trailingDot />}
                  <WorkingText active={row.busy && !row.asks} className="review-work-step">{activeTask && thread
                    ? <WorkingStep onDelay={paused ? undefined : onDelay} task={activeTask} thread={thread} callTime={conversations.callTime} />
                    : row.decision ?? statusWord ?? (row.busy ? "Working…" : paused ? "Paused" : "Queued")}</WorkingText>
                </small> : <small className="review-poster-meta">
                  <span className={needTime ? "review-poster-time is-need" : "review-poster-time"}>{rowTime}</span>
                  {kind && kind !== detail && <> · {kind}</>}
                  {detail && detail !== "Edit" && <> · {workingState === "busy" ? <WorkingText className="review-poster-status">{detail}</WorkingText> : detail}</>}
                </small>}
              </span>
              {row.version > 0 && <EditVersion n={row.version} hover={row.spent} />}
              {row.fresh && <small className="edit-version is-new">New</small>}
              {moment && <span className="simple-pass-more" aria-expanded={moment.unfolded} title={moment.unfolded ? "Hide its edits" : "Show its edits"}
                onClick={e => { e.stopPropagation(); freshRow(row.key)?.moment?.toggle(); }}>{moment.more}</span>}
            </span>
            {(request || !thread) && <Icon name="chevron" size={12} />}
          </button>
          {thread && !request && <span className="edit-conversation" data-attention={row.asks ? "" : undefined}>
            {notice ? <InterruptedConversation projectId={projectId} notice={notice} label={row.label}
              opened={conversations.selectedRow === row.key} asks={!!row.asks}
              open={(id, button) => openConversation(id, button, freshRow(row.key) ?? row)} />
              : <button type="button" title={row.asks ? "Open conversation · Needs your answer" : "Open conversation"}
              aria-label={`Open conversation for ${row.label}${row.asks ? ", needs your answer" : ""}`}
              aria-controls="conversation-panel" aria-expanded={conversations.selectedRow === row.key}
              onClick={event => openConversation(thread.id, event.currentTarget, freshRow(row.key) ?? row)}>
              <Icon name="chat" size={15} />
            </button>}
          </span>}
          {canStopRow && <span className="simple-row-stop"
            onPointerEnter={() => onHover?.(row.mark, row.hover)} onPointerLeave={() => onHover?.()}>
            <button type="button" className="simple-stop" data-log-control="stop-working-edit"
              aria-label={row.busy ? `Stop ${row.label}` : `Remove ${row.label} from queue`}
              title={row.busy ? "Stop this edit" : "Remove from queue"}
              onClick={letGo(() => {
                onHover?.();
                const fresh = freshRow(row.key);
                const ids = fresh?.workingTaskIds ?? row.workingTaskIds;
                if (ids?.length) onStopWorking!(ids, !row.busy);
              })}>{row.busy ? "Stop" : "Remove"}</button>
          </span>}
          <AimRow on={row.on}>{lead}<AimWords text={row.label} />{row.version > 0 && <EditVersion n={row.version} />}</AimRow>
          {moment?.unfolded && <ol className="simple-pass-list is-moment" aria-label="Edits in this moment">
            {moment.subRows.map(m => (
              <li key={m.key} data-working={m.busy && !m.asks ? "busy" : undefined}>
              <button type="button" className={m.on ? "is-on" : !applied && m.decided ? "is-decided" : undefined} aria-current={m.on || undefined}
                data-log-control="open-pass-item" data-log-label="Edit in a moment" disabled={!m.open}
                onClick={letGo(() => { const fresh = freshRow(row.key)?.moment?.subRows.find(s => s.key === m.key); fresh?.open?.(); })}
                onPointerEnter={() => onHover?.(m.mark, m.hover)} onPointerLeave={() => onHover?.()}>
                <span className="simple-pass-label">
                  {!applied && m.decided && !m.needs && <span className="simple-pass-tick" aria-label="Decided"><Icon name="check" size={10} /></span>}
                  {m.busy && !m.asks && <WorkSpin className="simple-pass-spin" />}
                  <span className="simple-pass-words simple-edit-words">{m.label}</span>
                  {m.version > 0 && <EditVersion n={m.version} hover={m.spent} />}
                </span>
                {m.value && !m.word && <WorkingText active={m.busy} className="simple-pass-value" title={m.spent}>{m.value}</WorkingText>}
                {m.word && <WorkingText active={m.busy} className={`simple-pass-check${m.revised || m.asks ? "" : " is-kept"}`} title={m.spent}>{m.word}</WorkingText>}
              </button>
            </li>
            ))}
          </ol>}
        </li>;
      })}
    </ol>;
  };

  const sectionLabel = (name: string, count: number, bump?: typeof workingBump) => <>
    <span>{name}</span>
    {!reading && <b key={bump?.seq ?? 0} className={bump?.active ? "review-sec-count is-bumped" : "review-sec-count"} data-prev={bump?.active ? String(bump.prev) : undefined}>
      <span className="review-sec-num">{count}</span>
    </b>}
  </>;

  const section = (name: "Working" | "Done", key: "working" | "done", count: number) => {
    const shown = (key === "done" ? doneOpen : open.working) && count > 0;
    return <>
      <button type="button" hidden={key === "working" && !count} className={count ? "review-sec" : "review-sec is-none"} aria-expanded={shown} disabled={!count}
        onClick={letGo(() => onOpen(key, !shown))}>
        {sectionLabel(name, count, key === "working" && !shown ? workingBump : undefined)}
        <Icon name="chevron" size={10} />
      </button>
      <div className="review-sec-body" role="group" aria-label={name} hidden={!shown}>
        {key === "done" ? doneQuestions : workingConversations}
        {renderSectionList(key)}
        {key === "working" && delayed > 0 && <ProgressReportPrompt />}
      </div>
    </>;
  };
  // Start inside the clip so Before and After both have speech on either side of the cut.
  const example = sample && doneInTimelineOrder(sections).find(row =>
    row.editRef?.changeId === sample.changeId && row.editRef.beforeCut && row.open && !row.rejected &&
    row.at > 0 && row.at < sample.after - 1);
  const heading = <h2 className={need ? "review-sec" : "review-sec is-none"} data-tauri-drag-region="deep" hidden={hidden}>
    {sectionLabel("Needs review", need)}
  </h2>;
  return <aside ref={host} id="simple-review-rail" className="review-rail" aria-label="Edit lists" aria-busy={reading === "loading"} hidden={hidden}>
    {headingHost ? createPortal(heading, headingHost) : heading}
    <div className="review-rail-scroll">
      <div className="review-rail-list" role="group" aria-label="Needs review">
        {reviewQuestions}
        {renderSectionList("you")}
        {reading === "loading" && !hasYouRows && <p role="status" className="px-1.5 py-2 text-[13px] text-muted">Loading edits…</p>}
        {!reading && !hasYouRows && (
          working > 0 || nothing
            ? <p className="simple-review-empty">{nothing ? "Edits Scarlet makes show up here." : "Nothing waits on you."}</p>
            : sample && example ? <div className="px-1 py-4 text-[14px] leading-relaxed">
              {/* Use the original clip’s rounded length and the finished time shown on the player clock. */}
              <p>I cut this from {Math.round(sample.before)} to {Math.floor(sample.after)} seconds.</p>
              {selected
                ? <p className="mt-1 text-[13px] text-muted">Compare Before and After under the video.</p>
                : <button type="button" className="btn-ghost mt-2" onClick={letGo(() => {
                  onOpen("done", true);
                  example.open?.();
                })}><Icon name="play" size={11} />See what changed</button>}
            </div>
            : <p className="review-rail-end">That’s everything for now</p>
        )}
      </div>
    </div>
    <div className="review-rail-foot">
      {section("Working", "working", working)}
      {section("Done", "done", done)}
    </div>
  </aside>;
}
