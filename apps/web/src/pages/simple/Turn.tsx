import { Fragment, memo, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactElement, type ReactNode } from "react";
import { useShallow } from "zustand/react/shallow";
import type { Change, Note } from "@scarlet/timeline";
import { closingCheckFailed, continuousBrollSections, editRevisionCount, editVersion, exportOfferRange, isAddRequest, isProjectEditTask, isRejectRequest, matchesEdit, offersExport, requestTargetKey, requestText, threadEditList, type Learning, type RunChoice, type Task, type ThreadEdit } from "@scarlet/shared";
import { currentRunChoice, PROJECT_MODEL_UNAVAILABLE } from "../../components/agent/AgentChip";
import { ModelRecovery } from "../../components/agent/ModelRecovery";
import { MessageAttachments } from "../../components/agent/ComposerAttachments";
import { ImagePreviewModal } from "../../components/ui/ImagePreviewModal";
import { RequestMetrics, RunBundle, runEnded, Said, type RunRecovery } from "../../components/review/RunBundle";
import { editGroups, useReviewState, useRevising, useThreadEdits } from "../../components/review/threadEditState";
import { Icon } from "../../components/ui/primitives";
import { TipButton } from "../../components/ui/TipButton";
import { errorMessage } from "../../lib/client";
import { createdMixesForRun } from "../../lib/createdMixes";
import { editNote, editRowTitle } from "../../lib/editKind";
import { clock as clockLabel, parseTimestamp } from "../../lib/format";
import { editKey, reviewKey } from "../../lib/keptEdits";
import { attachmentUrl } from "../../lib/attachmentKinds";
import { decidedPassCalls, isDialoguePass, isOpenPass, openPass, waitsToPlay } from "../../lib/passCalls";
import { aboutOne, aimOf, closingReply, notesStillAsked, threadRuns, waitingToStart, type Run } from "../../lib/requestRuns";
import { runIsActive, spentLabel } from "../../lib/taskRun";
import { firstCutDeliveries, isRecheck, isRedo, requestTarget, revisionTarget, threadConversation, type Thread, type ThreadEntry } from "../../lib/threads";
import { useKeptAfterStop } from "../../lib/revisionNotices";
import { useSameItems } from "../../lib/uiHooks";
import { useNearView } from "../../lib/useNearView";
import { useProjectStore } from "../../stores/project";
import { useShownCut } from "../../stores/shownCut";
import { useSkillsStore } from "../../stores/skills";
import { CreatedMixLinks } from "./CreatedMixLinks";
import { OpenExportPill } from "./OpenExportPill";
import { RevisionRecovery } from "./RevisionRecovery";
import { ReplyJumpPill } from "./ReplyJumpPill";
import { fallbackRevisionTitle, revisionActionLabel, RevisionTargetHeader, type RevisionTargetInfo } from "./RevisionTargetHeader";
import { PassSummary, ThreadResult } from "./PassSummary";
import { useReviewRailReporter } from "./railStore";
import type { useConversations } from "./Conversations";
import { callRowKey, isWorking, letGo, noop, PAUSED_HINT, tagOf, type ChatActions, type Nest, type PassList, type ReportReviewMarkers } from "./types";
import { ReportLink } from "../../components/shell/ReportLink";

/** What the chat says of how a run ended that a request's block doesn't read out: its heading says it stopped or couldn't finish. */
const UNSAID = /^(?:Edit stopped\.|Edit resumed\.|Scarlet couldn’t finish this edit\.)$/;

/** "Learned for <skill>". What the rule came from ("from 3 cuts you rejected") is said in Learnings, not in the chat. */
function learnedLead(skill: string | undefined): string {
  return skill ? `Learned for ${skill}` : "Learned";
}

/**
 * A rule Scarlet picked up from this request, under what the request did, on two lines: the skill it is for, with
 * Review, which opens Learnings at it, and Decline, which turns the rule down from here, at the right; under it the rule
 * in quotes on one line, cut short with an ellipsis when long and whole on hover. They are read in that order (skill,
 * rule, Review, Decline); the stylesheet places them. It goes once the editor decides, here or in Learnings.
 */
function LearnedLine({ learning, onReview }: { learning: Learning; onReview?(id: string): void }) {
  const skill = useSkillsStore(s => s.skills.find(k => k.id === learning.skillId)?.name);
  // The line names the skill, so the library is read once if nothing has read it yet. A read that failed isn't asked
  // again from here: the line says "Learned:" without the name, and Learnings tries again as it opens.
  const loadSkills = useSkillsStore(s => s.load);
  useEffect(() => { if (useSkillsStore.getState().status === "idle") void loadSkills(); }, [loadSkills]);
  const [declining, setDeclining] = useState(false);
  const [failed, setFailed] = useState("");
  const decline = () => {
    setDeclining(true);
    setFailed("");
    useProjectStore.getState().declineLearning(learning.id)
      .catch(e => setFailed(errorMessage(e)))
      .finally(() => setDeclining(false));
  };
  return <p className="simple-learned">
    <Icon name="bulb" size={13} />
    <span className="simple-learned-lead" title={skill}>{learnedLead(skill)}</span>
    {" "}<span className="simple-learned-rule" title={learning.rule}>“{learning.rule}”</span>
    {onReview && <>{" "}<button type="button" className="simple-learned-review" onClick={() => onReview(learning.id)}
      title="Approve or revise it in Learnings">Review</button></>}
    {" "}<button type="button" className="simple-learned-decline" disabled={declining} onClick={decline}
      title="Don’t learn this">Decline</button>
    {failed && <span className="simple-learned-failed" role="alert">Couldn’t decline. {failed}</span>}
  </p>;
}

/** The frame the editor drew on for a request, with their marks, before their words in its band. */
function MarkedFrameOnRequest({ projectId, task }: { projectId: string; task: Task }) {
  const [open, setOpen] = useState(false);
  const drawn = task.context.pictureMarks;
  if (!drawn) return null;
  const count = drawn.marks.length;
  const name = `Marked frame ${clockLabel(drawn.time)}`;
  const detail = count === 1 ? "1 mark" : `${count} marks`;
  const src = attachmentUrl(projectId, drawn.attachmentId);
  return <>
    <button type="button" className="unit-marked-frame" title={`${name} · ${detail}`} aria-label={`Preview ${name}`} onClick={() => setOpen(true)}>
      <img src={src} alt="" />
    </button>
    {open && <ImagePreviewModal images={[{ src, name, detail }]} index={0} onClose={() => setOpen(false)} />}
  </>;
}

/**
 * Scarlet's words about a change. Applied edits are listed once for the whole thread, after the last reply,
 * so a reply carries only what needs the editor and, for a proposal, how to play it.
 */
function ChangeReply({ thread, entry, actions }: { thread: Thread; entry: Extract<ThreadEntry, { kind: "change" }>; actions: ChatActions }) {
  const { change } = entry;
  const pending = waitsToPlay(change, thread);
  // A dialogue pass's calls are counted on the thread's summary card and made in the card on the timeline.
  const pass = pending && isDialoguePass(change);
  const reviewing = actions.reviewingId === change.id;
  return <div className="simple-msg from-scarlet">
    <span className="simple-who">Scarlet</span>
    {/* A suggestion still waiting has no Play link under it: its one line is the control, led by the play mark. */}
    {pending && !pass ? <button type="button" className={reviewing ? "simple-suggest is-on" : "simple-suggest"} aria-pressed={reviewing}
      title={reviewing ? "Stop showing this suggestion" : "Play this suggestion"} onClick={letGo(() => reviewing ? actions.stopShowing() : actions.review(change))}>
      <Icon name="play" size={11} /><span title={entry.text}>{entry.text}</span></button> : <Said text={entry.text} />}
    {/* An edit whose version couldn't be prepared can be reported from here, with what went wrong. */}
    {change.state === "failed" && <ReportLink className="simple-link" about={change.error ? `${entry.text}\n${change.error}` : entry.text} />}
  </div>;
}

// All turns use the same project history, including requests on sibling versions. Prepare it once per
// change instead of filtering every task for every turn on each notification from the engine.
export function useTurnHistory(tasks: Task[], notes: Note[]) {
  const allTasks = useSameItems(useMemo(() => tasks.filter(t => t.kind !== "transcribe"), [tasks]));
  // Finished transcriptions still count when checking whether a failed request was tried again and done.
  const doneTranscriptions = useSameItems(useMemo(() => tasks.filter(t => t.kind === "transcribe" && t.state === "done"), [tasks]));
  const asked = useMemo(() => notesStillAsked(notes, allTasks), [notes, allTasks]);
  return useMemo(() => ({ notes: asked, allTasks, doneTranscriptions }), [asked, allTasks, doneTranscriptions]);
}

/**
 * One thread's requests. Each is the editor's message as a bubble, then what Scarlet is doing about it or what it made,
 * with its edit rows reported to the Edits and conversations list.
 */
export const Turn = memo(function Turn({ projectId, history, thread, threadOrder = 0, actions, list: passList, reportReviewMarkers, askingRowKey, showStages, conversationFocus }: { projectId: string; thread: Thread; threadOrder?: number; actions: ChatActions;
  history: ReturnType<typeof useTurnHistory>;
  reportReviewMarkers?: ReportReviewMarkers;
  /** Which of this request's lists is open. */
  list: PassList;
  /** The row key whose question is currently displayed over the message box, so it lights up. */
  askingRowKey?: string;
  /** Only the open conversation has room for stage history. */
  showStages?: boolean;
  conversationFocus?: ReturnType<typeof useConversations>["focus"] }) {
  const rail = useReviewRailReporter();
  const { notes, allTasks, doneTranscriptions } = history;
  const media = useProjectStore(s => s.current?.media ?? []);
  const projectChanges = useProjectStore(s => s.current?.changes);
  // Only this thread's runs: every streamed event replaces the project's map, and this thread rebuilds only for its own.
  const events = useProjectStore(useShallow(s => Object.fromEntries(thread.tasks.flatMap(t => {
    const own = s.current?.taskEvents[t.id];
    return own ? [[t.id, own] as const] : [];
  }))));
  const loadTaskEvents = useProjectStore(s => s.loadTaskEvents);
  const cancelTask = useProjectStore(s => s.cancelTask);
  const editingPaused = useProjectStore(s => s.current?.id === projectId && s.current.project.editingPaused);
  const branches = useProjectStore(s => s.current?.id === projectId ? s.current.branches : undefined);
  const activeBranch = useProjectStore(s => (s.current?.id === projectId ? s.current.project.branch : undefined) ?? "main");
  // Read the current choice on click unless the editor picked one for just this attempt.
  const retryTask = async (taskId: string, choice: RunChoice | null = currentRunChoice()) => {
    const store = useProjectStore.getState();
    if (!choice && store.current?.project.chatModel) throw new Error(PROJECT_MODEL_UNAVAILABLE);
    return store.retryTask(taskId, choice ?? undefined);
  };
  const continueWhenReady = useProjectStore(s => s.continueWhenReady);
  const handOffs = useProjectStore(s => s.current?.handOffs);
  // The tokens each run reported.
  const usage = useProjectStore(s => s.current?.taskUsage);
  // The changes a request about one cut or edit can name, to tell which edit it is across its revisions (`requestTargetKey`).
  const threadChanges = useMemo(() => [...thread.changes, ...thread.flagged ?? []], [thread.changes, thread.flagged]);
  const threadHandOffs = useMemo(() => {
    const taskIds = new Set(thread.tasks.map(t => t.id));
    return (handOffs ?? []).filter(h => h.kind === "hand_off" && !!h.context.checksTaskId && taskIds.has(h.context.checksTaskId));
  }, [handOffs, thread.tasks]);
  const historyKey = useMemo(() => JSON.stringify([
    thread.tasks.filter(t => !waitingToStart(t)).map(t => [t.id, runIsActive(t)]),
    threadHandOffs.filter(h => !waitingToStart(h)).map(h => [h.id, runIsActive(h)]),
  ]), [thread.tasks, threadHandOffs]);
  useEffect(() => {
    const scopes = useProjectStore.getState().current?.taskEventScopes;
    // The requests Scarlet has picked up again under a new attempt. What it opened one with is in the history of the
    // attempts before, among their tool events.
    const pickedUp = new Set(thread.tasks.flatMap(t => t.resumeRootId && runIsActive(t) && !waitingToStart(t) ? [t.resumeRootId] : []));
    const activeParentIds = new Set(thread.tasks.filter(t => runIsActive(t) && !waitingToStart(t)).map(t => t.id));
    for (const task of thread.tasks) {
      if (waitingToStart(task)) continue;
      // Live activity and an open question can use tool events. Finished requests keep their conversation and result.
      const scope = runIsActive(task) || pickedUp.has(task.resumeRootId ?? task.id) ? "all" : "conversation";
      if (scopes?.[task.id] !== "all" && scopes?.[task.id] !== scope) void loadTaskEvents(task.id, scope).catch(noop);
    }
    for (const helper of threadHandOffs) {
      if (waitingToStart(helper)) continue;
      const scope = runIsActive(helper) || activeParentIds.has(helper.context.checksTaskId ?? "") ? "all" : "conversation";
      if (scopes?.[helper.id] !== "all" && scopes?.[helper.id] !== scope) void loadTaskEvents(helper.id, scope).catch(noop);
    }
  }, [historyKey, loadTaskEvents]); // eslint-disable-line react-hooks/exhaustive-deps
  const firstCuts = useMemo(() => firstCutDeliveries(thread), [thread]);
  // The overview needs current positions even for requests that have scrolled out of view.
  const section = useRef<HTMLElement>(null);
  const inView = useNearView(section, ".simple-chat");
  const { listed, rejected, keptCalls, located, settled: listLoaded, opening, head } = useThreadEdits(projectId, thread, inView || !!passList[0]
    || !!rail || !!reportReviewMarkers);
  useLayoutEffect(() => opening ? rail?.beginOpeningList() : undefined, [opening, rail]);
  const { timeline: shownTimeline } = useShownCut();
  const brollSections = useMemo(() => shownTimeline && listed.some(e => e.kind === "broll")
    ? continuousBrollSections(shownTimeline, media) : undefined, [shownTimeline, media, listed]);
  const { reviewed, human } = useReviewState(projectId, thread);
  const revising = useRevising(thread);
  useEffect(() => {
    if (!reportReviewMarkers || !located?.length) return;
    const { humanCallEditKeys } = decidedPassCalls(thread, located, rejected, keptCalls);
    const markers = located.map(edit => {
      const approved = human.has(reviewKey(edit)) || (!edit.recheck && !edit.reviewRef && humanCallEditKeys.has(editKey(edit)));
      const waiting = !!edit.check && !reviewed(edit) && !revising(edit);
      return { edit, state: approved ? "kept" as const : waiting ? "check" as const : undefined };
    });
    reportReviewMarkers(thread.id, { head, markers });
    return () => reportReviewMarkers(thread.id);
  }, [thread, head, located, rejected, keptCalls, human, reviewed, revising, reportReviewMarkers]);
  // A thread with a dialogue pass sums it up on one line instead of listing every cut.
  const waitingPass = openPass(thread, allTasks);
  const pendingPass = !!waitingPass;
  const passTasks = useMemo(() => new Set([...firstCuts.keys()]), [firstCuts]);
  const hasDecidedCalls = thread.changes.some(c => c.state === "approved" && !!c.cutChoices?.length);
  const summed = passTasks.size > 0 || pendingPass || hasDecidedCalls;
  const { entries } = useMemo(() => threadConversation(thread, notes, events, firstCuts, handOffs), [thread, notes, events, firstCuts, handOffs]);
  // Why a press on one of this thread's requests failed (Stop, Resume, Retry), and which request. The line is that
  // request's own: it reads at the end of its block and goes where the block goes, above the message box too.
  const [failed, setFailed] = useState<{ run: string; text: string }>();
  // The calls listed in the pass's open list. Held here and not on the pass's line: a request that moves between the
  // conversation and the place above the message box is mounted anew, and a list the editor opened must not close by
  // itself then. Which list is open is held by the workspace, for the same reason.
  const passListed = useRef(new Set<string>());
  // The edit last opened, held by the turn.
  const lastOpen = useRef<string>(undefined);
  // Edits saved along the way belong to their run. Only the run's last edit is a result to Play, Revise or Undo.
  const { finals, folded } = useMemo(() => {
    const finals = new Map<string, Change | undefined>();
    const folded = new Set<string>();
    for (const t of thread.tasks) {
      const own = thread.changes.filter(c => c.taskId === t.id || t.changeIds.includes(c.id));
      const final = runIsActive(t) ? undefined : own.at(-1);
      finals.set(t.id, final);
      for (const c of own) if (c !== final && c.state !== "ready") folded.add(c.id);
    }
    // A proposal whose revision already arrived isn't still "being revised". The revision below replaces it.
    for (const c of thread.changes) {
      if (c.state === "revising" && thread.changes.some(r => r.taskId && thread.tasks.some(t => t.id === r.taskId && t.context.changeId === c.id)))
        folded.add(c.id);
    }
    return { finals, folded };
  }, [thread]);
  const runs = useMemo(() => threadRuns(thread), [thread]);
  const runOf = new Map(runs.flatMap(run => run.attempts.map(t => [t.id, run] as const)));
  // What a request made. An attempt that picks it up after a pause or a restart starts with no change of its own:
  // what the attempts before it saved is still what the request made.
  const finalOf = (run: Run) => {
    if (runIsActive(run.task)) return undefined;
    for (let i = run.attempts.length - 1; i >= 0; i--) {
      const attempt = run.attempts[i]!, final = finals.get(attempt.id);
      if (final || !attempt.resumeRootId) return final;
    }
    return undefined;
  };
  // The rules this thread's requests taught Scarlet that still wait on the editor's call.
  const learned = useProjectStore(useShallow(s => (s.current?.learnings ?? []).filter(l => l.state === "suggested" && runOf.has(l.taskId))));
  // The thread's edits list on the card of the run that made them: the dialogue pass, else the first request. A
  // request about one cut never holds the pass: when its revision is the latest proposal, the pass stays on the card
  // of the request that asked for it, and the revision's card says what it did to its cut.
  const owner = runs.find(run => run.attempts.some(t => passTasks.has(t.id)))
    ?? (pendingPass ? runs.find(run => !aboutOne(run) && run.attempts.some(t => t.id === waitingPass?.taskId)) ?? runs.find(run => !aboutOne(run)) : undefined)
    ?? runs.find(run => !aboutOne(run));
  // A follow-up has its own jump target. A revised edit can still belong to the reply that first made it.
  const replyEdits = useMemo(() => {
    const byChange = new Map<string, Run>();
    const byTask = new Map<string, Run>();
    for (const run of runs) for (const task of run.attempts) {
      byTask.set(task.id, run);
      for (const id of task.changeIds) byChange.set(id, run);
    }
    for (const change of thread.changes) {
      const run = change.taskId && byTask.get(change.taskId);
      if (run) byChange.set(change.id, run);
    }
    const groupByReply = (edits: typeof listed) => {
      const byReply = new Map<Run, typeof listed>();
      for (const edit of edits) {
        const assigned = new Set<Run>();
        for (const ref of [edit, ...edit.previous]) {
          const run = byChange.get(ref.changeId);
          if (run) assigned.add(run);
        }
        if (!assigned.size && owner) assigned.add(owner);
        for (const run of assigned) {
          const group = byReply.get(run);
          if (group) group.push(edit);
          else byReply.set(run, [edit]);
        }
      }
      return byReply;
    };
    const byReply = groupByReply(listed);
    return { groups: new Map([...byReply].map(([run, edits]) => [run, editGroups(edits, brollSections)])),
      rejected: groupByReply(rejected) };
  }, [runs, owner, thread.changes, listed, rejected, brollSections]);
  // A rejected edit keeps its row, also when it was the request's only edit: nothing else says it was rejected (2026-11-23).
  const hasRows = listed.length > 0 || rejected.length > 0 || (summed && (actions.pass?.threadId === thread.id || (listLoaded && hasDecidedCalls)));
  // With no line for the pass (it was thrown away), its list is closed: a pass staged again starts folded. A pass that
  // went in leaves the thread's edits, and the list of those still waiting on the editor stays open: their place in
  // the chat must not go with the calls (2026-11-16).
  const passLine = summed && hasRows;
  // Only when the line goes: a list kept open across a restart is drawn before its rows have loaded, and stays open.
  const hadPassLine = useRef(passLine);
  useEffect(() => {
    if (hadPassLine.current && !passLine) passList[1](open => hasRows ? open : undefined);
    hadPassLine.current = passLine;
  }, [passLine]); // eslint-disable-line react-hooks/exhaustive-deps
  // Each press starts clean: the last failure's line doesn't stay under a request once the same action works.
  const attempt = (run: string, job: Promise<unknown>) => { setFailed(undefined); void job.catch(e => setFailed({ run, text: errorMessage(e) })); };
  // Nor once the request has moved on by itself: a Stop refused because the run had just ended has nothing left to press.
  const runStates = thread.tasks.map(t => `${t.id}:${t.state}`).join();
  useEffect(() => setFailed(undefined), [runStates]);

  /** Something that belongs to no run: a note left on a change, a decision the engine recorded. Part of the request's own conversation. */
  const loose = (entry: ThreadEntry, i: number, trail?: ReactNode) => {
    switch (entry.kind) {
      // The editor's words keep to two lines, as a request's do, and a click opens the rest.
      case "request":
        return <div key={i} className="simple-msg from-you"><span className="simple-who">You</span>
          {entry.revisionLabel && <span className="simple-revising">{tagOf(tagFor(entry) ?? entry.revisionLabel)}</span>}<Said text={entry.text} /></div>;
      case "answer":
        return <div key={i} className="simple-msg from-you"><span className="simple-who">You</span><Said text={entry.text} /></div>;
      case "agent":
        return <div key={i} className="simple-msg from-scarlet"><span className="simple-who">Scarlet</span><Said text={entry.fullText ?? entry.text} trail={trail} full /></div>;
      case "change":
        // An applied change with no request behind it says what it did once: in the sentence over its edits.
        if (entry.change.state === "approved" && (hasRows || !listLoaded)) return null;
        return <ChangeReply key={i} thread={thread} entry={entry} actions={actions} />;
      case "system":
        return <div key={i} className={`simple-note${entry.tone === "bad" ? " is-bad" : entry.tone === "warn" ? " is-warn" : ""}`}>{entry.text}</div>;
      default:
        return null;
    }
  };

  // A request's tag names its edit as the list does: the engine's list knows where each edit sits in the cut now.
  const tagFor = (entry: ThreadEntry) => {
    const asked = entry.taskId ? thread.tasks.find(t => t.id === entry.taskId) : undefined;
    return asked && revisionTarget(asked, thread.changes, everyEdit);
  };
  // Every edit with a row, rejected ones too: Scarlet's put-back of an edit marks it rejected as soon as it saves, and
  // the request that asked for it, still checking its joins, stays under that row rather than in a block of its own.
  const everyEdit = useMemo(() => rejected.length ? [...listed, ...rejected] : listed, [listed, rejected]);
  // Fallback saved edit list so revision bubbles still name their target edit before threadEdits resolves or after removal.
  const savedEdits = useMemo(() => threadEditList(thread, media, projectChanges), [thread, media, projectChanges]);
  // The one cut or edit each request was about.
  const targets = new Map(runs.map(run => [run.root, run !== owner ? requestTarget(aimOf(run), finalOf(run), thread.changes, everyEdit, thread.tasks) : undefined] as const));
  // Card-triggered button clicks (Add on a to-do, Reject on an edit card) carry no typed words of the editor's.
  // Their progress lives in Working instead of posting chat bubbles.
  const isCardAction = (run: Run) => { const aim = aimOf(run); return isAddRequest(aim) || isRejectRequest(aim); };
  // Typed human single-edit revisions stay visible in the conversation with a clear target header
  // instead of vanishing once done. Interrupted requests still belong to their row for review and navigation.
  const isUserRevision = (run: Run) => run !== owner && aboutOne(run) && !isRecheck(run.task) && !runEnded(run.task)
    && !isCardAction(run);

  // The cut or edit a request is about, as its row's key, whether or not that row is listed now: an applied edit, or a
  // call of the pass that waits.
  const subject = (run: Run) => {
    const target = targets.get(run.root);
    if (target?.edit) return editKey(target.edit);
    return target?.call !== undefined && target.changeId === waitingPass?.id ? `call/${target.call}` : undefined;
  };
  // A request that stopped early is overtaken once Scarlet has begun a later request about the same cut or edit, or the
  // pass it was a call of has been applied or put away. Picking it up again would then work on something already asked
  // again or settled. A call on its cut alone doesn't take it away: nothing records when a call was made, so one made
  // before the cut was sent back reads the same as one made since, and a revision of an approved cut that couldn't
  // finish would leave without a word (2026-11-09).
  const overtaken = (run: Run) => {
    const { cutIndex } = aimOf(run).context, about = subject(run), aim = requestTargetKey(aimOf(run), threadChanges);
    const later = runs.some(other => other !== run && other !== owner && aboutOne(other) && parseTimestamp(other.attempts[0]!.createdAt) > parseTimestamp(run.task.createdAt)
      && ((!!about && subject(other) === about) || (!!aim && requestTargetKey(aimOf(other), threadChanges) === aim)));
    if (later || cutIndex === undefined) return later;
    const target = targets.get(run.root);
    if (target?.edit) return true;
    const version = target?.call !== undefined ? thread.changes.find(c => c.id === target.changeId) : undefined;
    return !!version && (version.state === "approved" || (version.state === "rejected" && !version.replacedBy));
  };

  // A request about one cut or edit leaves the conversation once it's done: what it did is on that cut or edit, in its
  // list and on its card. One that stopped early, or left a suggestion to play, stays with its one action. So does one
  // that changed nothing and said why, or whose new version couldn't be prepared: Scarlet's words are the only place
  // that says so. One that stopped early leaves once it is overtaken: left there it would have no action to offer.
  const settled = (run: Run) => {
    if (run === owner || !aboutOne(run) || isUserRevision(run)) return false;
    if (run.task.state === "cancelled" || run.task.state === "failed") return overtaken(run);
    // One paused for its transcripts ended as done, and stopped early all the same: it stays, with its way to finish.
    const cardActionInRail = isCardAction(run);
    if (run.task.state !== "done" || !!runEnded(run.task) || (!cardActionInRail && listLoaded && !targets.get(run.root))) return false;
    const final = finalOf(run);
    // Done with no change and not a word from Scarlet: there is nothing for it to say by staying. That an attempt
    // stopped and was picked up again is no word of Scarlet's: of those lines only the last attempt's own reason reads.
    if (!final) return !entries.some(e => e.kind === "system" ? e.taskId === run.task.id && !UNSAID.test(e.text)
      : (e.kind === "agent" || e.kind === "question") && !!e.taskId && run.attempts.some(t => t.id === e.taskId));
    // A version that couldn't be prepared changed nothing either, and only Scarlet's words here say so. Nor has a
    // suggestion Scarlet is to make again changed anything yet: the request stays to say so while that redo waits.
    if (final.state === "failed" || thread.tasks.some(t => isRedo(t) && runIsActive(t) && t.context.changeId === final.id)) return false;
    return !(final.state === "ready" && !isOpenPass(final, allTasks));
  };
  // The row where a request about one cut or edit reports its status.
  const rowOf = (run: Run) => {
    const target = targets.get(run.root);
    if (target?.edit) return editKey(target.edit);
    const open = actions.pass?.threadId === thread.id ? actions.pass : undefined;
    const call = open?.calls.find(c => !!c.run && run.attempts.some(t => t.id === c.run!.id))
      ?? (target?.call !== undefined && target.changeId === open?.change.id ? open?.calls.find(c => c.index === target.call) : undefined);
    return call && callRowKey(call);
  };
  // Keep card actions out of chat while the list loads and once they have a Working row.
  const handledInRail = (run: Run) => run !== owner && aboutOne(run) && isCardAction(run)
    && (isWorking(run.task.state) || run.task.state === "queued")
    && (hasRows ? !!rowOf(run) : !listLoaded);
  const keptAfterStop = useKeptAfterStop(projectId, thread.tasks);
  const nested = new Map(owner && hasRows ? runs.flatMap(run => {
    if (isUserRevision(run) || handledInRail(run)) return [];
    const key = run !== owner && aboutOne(run) && !settled(run) ? rowOf(run) : undefined;
    return key ? [[run.root, key] as const] : [];
  }) : []);
  // What the requests about each listed cut or edit took: their active time and, when those show, tokens. A request
  // about one cut or edit leaves the chat once it's done, and its figures went with it; the word its row ends on
  // (v2, Kept, Revising…) says them on hover.
  const spent = new Map<string, string>();
  if (owner && hasRows) {
    const about = new Map<string, Task[]>();
    for (const run of runs) {
      const key = run !== owner && aboutOne(run) ? rowOf(run) : undefined;
      if (key) about.set(key, [...about.get(key) ?? [], ...run.attempts]);
    }
    for (const [key, attempts] of about) { const took = spentLabel(attempts, events, usage); if (took) spent.set(key, took); }
  }
  // A rule reads at the end of the block of the request it came from. A request about one cut or edit that has left the
  // chat hands its rule to the block it belongs to.
  const learnedIn = (run: Run) => learned.filter(l => {
    const from = runOf.get(l.taskId)!;
    return from === run || (run === owner && settled(from));
  });

  // The lists of the request's edits: the pass's calls and edits, or the thread's edits. The block that holds them adds
  // `more`; with no request behind the edits they list in a card of their own.
  const editLists = (more?: { aside: ReactNode; working: boolean; nests: Nest[]; replyHasPill?: boolean; fallbackPill?: ReactNode }) => {
    const shared = { projectId, thread, threadOrder, edits: listed, rejected, keptCalls, actions, list: passList, listedNeed: passListed, lastOpen, listLoaded, askingRowKey,
      ...more && { aside: more.aside, working: more.working, nests: more.nests, spent, replyHasPill: more.replyHasPill, fallbackPill: more.fallbackPill } };
    return summed ? <PassSummary {...shared} /> : <ThreadResult {...shared} />;
  };
  const leadQuestionId = actions.firstQuestionId?.(thread) ?? thread.question?.id;
  // Whether Scarlet has this request and it can be stopped: such a request has Stop.
  const stoppable = (r: Run) => runIsActive(r.task) && !(waitingToStart(r.task) && r.root === r.task.id);

  const inConversation = (run: Run) => !conversationFocus || conversationFocus.taskIds.has(run.task.id)
    || (conversationFocus.showOriginal && conversationFocus.originalIds.has(run.task.id));
  const unit = (run: Run): ReactElement => {
    const { task } = run;
    const ids = new Set(run.attempts.map(t => t.id));
    const mine = entries.filter(e => !!e.taskId && ids.has(e.taskId) && !(e.kind === "change" && folded.has(e.change.id)));
    const request = mine.find((e): e is Extract<ThreadEntry, { kind: "request" }> => e.kind === "request");
    // Scarlet's words for the editor: its reply, a question and the answer it got, a suggestion to play, why it stopped.
    const said: ReactNode[] = [];
    // Whether those words say what the request came to: a reply, or a suggestion to play.
    let told = false;
    // A suggestion of this request's is waiting to be played: its heading says so.
    let proposing = false;
    let recovery: RunRecovery | undefined;
    // While Scarlet is on a request about one cut or edit, the request shows its work and not what Scarlet wrote about
    // it: that reads on the cut or edit once it lands, and the request then leaves. Scarlet's redo of the request's
    // suggestion is the exception: nothing lands to say why the request is at work again, so its one line stays.
    const quiet = run !== owner && aboutOne(run) && runIsActive(task) && !isRedo(task);
    // Scarlet answers the editor's note and then closes the request, mostly in the same words. The closing message is
    // the reply; what it wrote on the note shows only while there is no other.
    const closed = entries.some(e => e.kind === "agent" && !e.onNote && ids.has((e.taskId ?? e.replyTo)!));
    const final = finalOf(run);
    // A request about one cut or edit says what it did there, and its row opens that cut or edit on the timeline.
    const interrupted = run !== owner && aboutOne(run) && !!runEnded(task);
    const isRevision = isUserRevision(run) || (interrupted && !isRecheck(task) && !isCardAction(run));
    const aimTask = aimOf(run);
    const target = targets.get(run.root);
    const pass = actions.pass?.threadId === thread.id ? actions.pass : undefined;
    const call = target && !target.edit && pass?.change.id === target.changeId
      ? pass!.calls.find(c => c.index === target.call && c.state !== "revising") : undefined;
    const anyCall = isRevision && pass && !target?.edit
      ? (pass.calls.find(c => !!c.run && run.attempts.some(t => t.id === c.run!.id))
        ?? (target?.call !== undefined && target.changeId === pass.change.id ? pass.calls.find(c => c.index === target.call) : undefined))
      : undefined;
    const aimed = target?.edit;
    const savedEdit = isRevision && !aimed && aimTask.context.changeId && aimTask.context.editIndex !== undefined
      ? savedEdits.find(e => matchesEdit(e, { changeId: aimTask.context.changeId!, spot: aimTask.context.editIndex! }))
      : undefined;
    // The same edit can be open from the list on the request that made it. Then this card isn't the one that's open.
    const showingIt = aimed ? actions.showingFrom === run.root && !!actions.showing && matchesEdit(actions.showing, aimed)
      : !!call && actions.listening?.changeId === pass!.change.id && actions.listening.index === call.index;
    const showingTarget = isRevision && (aimed ? !!actions.showing && matchesEdit(actions.showing, aimed)
      : !!anyCall && actions.listening?.changeId === pass!.change.id && actions.listening.index === anyCall.index);
    const open = aimed ? () => actions.openEdit(thread, aimed, isRevision ? undefined : run.root) : anyCall ? () => pass!.openCall(anyCall.index)
      : call ? () => pass!.openCall(call.index)
      : final?.state === "approved" && run !== owner ? () => actions.play(thread, final) : undefined;
    // Inline jump pill (`▶ 3:23` or `▶ N edits`) attached to the end of Scarlet's finished reply.
    const displayTimeOf = (edit: Omit<ThreadEdit, "at">) =>
      (!reviewed(edit) && !revising(edit) ? edit.reviewRange?.start : undefined) ?? ((edit as ThreadEdit).at ?? edit.range.start);
    const editPill: ReactNode = runIsActive(task) ? null : (() => {
      if (run !== owner && final?.state !== "approved") return null;
      if (conversationFocus && (run === owner || !aboutOne(run))) {
        if (conversationFocus.originalIds.has(task.id)) return null;
        const { row } = conversationFocus;
        return row.open && <ReplyJumpPill count={1} time={row.displayAt} active={row.on} onClick={row.open} />;
      }
      const groups = replyEdits.groups.get(run) ?? [];
      const calls = run === owner && pass ? pass.calls.filter(c => c.state === "open" || c.state === "revising") : [];
      const refs = groups.length || calls.length ? groups.map(g => g.members[0]!.edit) : replyEdits.rejected.get(run) ?? [];
      const count = refs.length + calls.length;
      if (count > 1) {
        return <ReplyJumpPill count={count} active={actions.spotlightReplyId === run.root}
          onClick={() => actions.openReplyEdits ? actions.openReplyEdits(thread, run.root, refs, calls.map(c => c.index))
            : refs[0] ? actions.openEdit(thread, refs[0]) : pass?.openCall(calls[0]!.index)} />;
      }
      const edit = refs[0];
      if (edit) {
        const group = groups[0];
        const shown = actions.showing && group?.members.find(m => matchesEdit(actions.showing!, m.edit))?.edit;
        const active = !!shown || (!!actions.showing && matchesEdit(actions.showing, edit));
        const time = group?.continuousBroll
          ? Math.min(...group.members.map(m => (m.edit as ThreadEdit).at ?? m.edit.range.start))
          : displayTimeOf(shown ?? edit);
        return <ReplyJumpPill count={1} time={time} active={active} onClick={() => actions.openEdit(thread, shown ?? edit)} />;
      }
      const callToOpen = calls[0];
      if (callToOpen) {
        const active = actions.listening?.changeId === pass!.change.id && actions.listening.index === callToOpen.index;
        return <ReplyJumpPill count={1} time={callToOpen.start} active={active} onClick={() => pass!.openCall(callToOpen.index)} />;
      }
      if (isRevision && (aimed || anyCall)) {
        const at = aimed ? displayTimeOf(aimed) : anyCall?.start;
        return <ReplyJumpPill count={1} time={at} active={!!showingTarget}
          onClick={() => aimed ? actions.openEdit(thread, aimed) : anyCall && pass?.openCall(anyCall.index)} />;
      }
      return null;
    })();
    // Asked to render, Scarlet pointed the editor to Export: its reply ends with Open Export, beside any edits pill.
    const exportOffer = !runIsActive(task) && actions.openExport
      ? run.attempts.flatMap(t => events[t.id] ?? []).filter(offersExport).at(-1)
      : undefined;
    const exportRange = exportOffer ? exportOfferRange(exportOffer) : undefined;
    const exportPill: ReactNode = exportOffer
      ? <OpenExportPill range={exportRange} onClick={() => actions.openExport!(exportRange)} /> : null;
    const jumpPill: ReactNode = editPill && exportPill ? <>{editPill}{exportPill}</> : editPill || exportPill;
    const closingEntries = entries.flatMap((e, i) => closingReply(e) && ids.has(e.replyTo!) ? [{ e, i }] : []);
    let lastInlineAgentIdx = -1;
    if (!closingEntries.length) {
      mine.forEach((e, i) => {
        if (e.kind === "agent" && !quiet && !(e.onNote && closed)) lastInlineAgentIdx = i;
      });
    }
    const pillOnReply = !!jumpPill && (closingEntries.length > 0 || lastInlineAgentIdx >= 0);
    mine.forEach((e, i) => {
      // All of what Scarlet said: shown in full without collapsing.
      if (e.kind === "agent") {
        if (!quiet && !(e.onNote && closed)) {
          told = true;
          said.push(<Said key={i} className="req-say" text={e.fullText ?? e.text} trail={i === lastInlineAgentIdx ? jumpPill : undefined} full />);
        }
      }
      // A question still waiting isn't in the chat: it sits on top of the message box, which answers
      // it, and the band's dot says it waits (the editor's choice, 2026-11-24). Once answered it stays, quiet, so the
      // history still reads.
      else if (e.kind === "question") { if (e.answered) said.push(<p key={i} className="req-say is-quiet">{e.text}</p>); }
      // The editor's answer is their message: two lines at most, and a click opens the rest.
      else if (e.kind === "answer") said.push(<Said key={i} className="req-say is-yours" text={e.text} />);
      // An applied change is on the card's last row. A suggestion still says what it is and how to play it. A pass's
      // own proposals are its line, except a suggestion it left that isn't cuts to call: nothing else would show it.
      else if (e.kind === "change" && e.change.state !== "approved" && !isOpenPass(e.change, allTasks)
          && (!passTasks.has(e.taskId!) || (e.change.state === "ready" && !e.change.cutReasons?.length))) {
        told = true;
        if (waitsToPlay(e.change, thread) && !isDialoguePass(e.change)) proposing = true;
        // A pass's closing message is its reply, so its suggestion goes by what it changes.
        said.push(<ChangeReply key={i} thread={thread} entry={passTasks.has(e.taskId!) ? { ...e, text: e.change.description } : e} actions={actions} />);
      }
      // A finished pass whose closing check couldn't run: the pass stands, and the line says just that, with Retry after it.
      else if (e.kind === "system" && e.taskId === task.id && closingCheckFailed(task)) {
        const action = e.action;
        said.push(<p key={i} className="req-say is-note">{e.text}
          {action && <button type="button" className="simple-link req-recover" onClick={() => attempt(run.root, retryTask(action.taskId))}>Retry</button>}</p>);
      }
      else if (e.kind === "system" && e.taskId === task.id) {
        // The card's own row says it stopped or couldn't finish; only a specific reason adds to that.
        if (!UNSAID.test(e.text)) said.push(<p key={i} className={`req-say is-note${e.tone === "bad" ? " is-bad" : ""}`}>{e.text}</p>);
        const action = e.action;
        // Asked again since, and done: picking the old one up would do the same work a second time. The same words
        // about another cut or edit were other work, and leave this one to pick up.
        const redone = [...allTasks, ...doneTranscriptions].some(t => t.state === "done" && Date.parse(t.createdAt ?? "") > Date.parse(task.createdAt ?? "") && requestText(t) === requestText(task)
          && requestTargetKey(t, threadChanges) === requestTargetKey(task, threadChanges));
        if (action && !redone) {
          const label = action.label === "Resume agent" ? "Resume" : "Retry";
          recovery = {
            label, run: () => attempt(run.root, retryTask(action.taskId)),
            alternative: action.access && <ModelRecovery task={task} reason={action.access} label={label}
              onChoose={choice => attempt(run.root, retryTask(action.taskId, choice))} />,
          };
        }
      }
    });
    // The requests about one of this block's cuts or edits, each pointing back to its conversation.
    const below = run === owner ? [...nested].map(([root, key]) => ({ key, run: runs.find(r => r.root === root)! })) : [];
    const nests: Nest[] = below.map(({ key, run: about }) => ({
      key, needs: about.task.state === "waiting_for_user" || (!runIsActive(about.task) && !keptAfterStop.includes(about.task.id)),
      interruption: runEnded(about.task) ? { threadId: thread.id, root: about.root, taskId: about.task.id } : undefined,
    }));
    const rows = run === owner && hasRows ? (aside: ReactNode) => editLists({ aside, working: runIsActive(task), nests, replyHasPill: pillOnReply && !!editPill, fallbackPill: pillOnReply ? undefined : editPill }) : undefined;
    // The first request reports every edit in this thread, even when the selected one was made by a later request.
    if (run === owner && !inConversation(run)) {
      return <div key={run.root} hidden>{rows?.(undefined)}</div>;
    }
    // With no reply to end, Open Export still follows what Scarlet said.
    if (exportPill && !pillOnReply) said.push(<div key="open-export" className="said-trail">{exportPill}</div>);
    // The heading is the editor's words, with no name or number: "Edit 14" anywhere is an edit Scarlet made. A request
    // about one cut or edit says which before its words, in the tag the message box showed: "Cut 2" for a call, by its
    // time otherwise. A request about a whole edit says which the same way.
    const tag = request?.revisionLabel ? tagOf(tagFor(request) ?? request.revisionLabel) : undefined;
    const about = aboutOne(run) ? actions.cutName?.(aimTask.context) ?? tag : undefined;
    // Which version (v2, v3…) this specific revision made or is making, for the revision bubble's header.
    const revisionVersion = (() => {
      if (!isRevision || isAddRequest(aimTask) || isRejectRequest(aimTask)) return undefined;
      if (anyCall) return anyCall.state === "revising" ? anyCall.version + 1 : anyCall.version > 1 ? anyCall.version : 2;
      const edit = aimed ?? savedEdit;
      const chain = edit ? [...edit.previous, edit] : undefined;
      const priorMarkers = edit?.priorMarkers ?? 0;
      if (chain && final) {
        const idx = chain.findIndex(item => item.changeId === final.id);
        if (idx >= 0) {
          // A change that fulfills a to-do marker sits at `priorMarkers` and is v1 of the actual edit (no v2 badge).
          // Earlier revisions of the to-do itself (`idx < priorMarkers`) keep their own to-do version numbers (v2, v3…),
          // while later revisions of the actual edit (`idx > priorMarkers`) count from v1 at `priorMarkers`.
          const phaseIdx = idx < priorMarkers ? idx : idx - priorMarkers;
          return phaseIdx >= 1 ? phaseIdx + 1 : undefined;
        }
      }
      const sub = subject(run);
      const aimKey = requestTargetKey(aimTask, threadChanges);
      const fulfillChangeId = priorMarkers > 0 ? chain?.[priorMarkers]?.changeId : undefined;
      const isFulfill = (other: Run) => isAddRequest(aimOf(other)) || (!!fulfillChangeId && finalOf(other)?.id === fulfillChangeId);
      const allTargeting = runs.filter(other => isUserRevision(other)
        && ((!!sub && subject(other) === sub) || (!!aimKey && requestTargetKey(aimOf(other), threadChanges) === aimKey)));
      const myPos = allTargeting.indexOf(run);
      let lastFulfillBefore = -1;
      for (let i = myPos - 1; i >= 0; i--) {
        if (isFulfill(allTargeting[i]!)) { lastFulfillBefore = i; break; }
      }
      const nextFulfillAfter = myPos >= 0 ? allTargeting.findIndex((other, i) => i > myPos && isFulfill(other)) : -1;
      const siblings = allTargeting.slice(lastFulfillBefore + 1, nextFulfillAfter >= 0 ? nextFulfillAfter : allTargeting.length)
        .filter(other => !isAddRequest(aimOf(other)) && !isRejectRequest(aimOf(other)));
      const rank = siblings.indexOf(run);
      if (edit && runIsActive(task)) {
        const activeAhead = siblings.slice(0, Math.max(0, rank)).filter(other => runIsActive(other.task)).length;
        return Math.max(rank >= 0 ? rank + 2 : 2, editRevisionCount(edit) + 2 + activeAhead);
      }
      if (rank >= 0) return rank + 2;
      return edit && editRevisionCount(edit) ? editVersion(edit) : 2;
    })();
    const revTarget: RevisionTargetInfo | undefined = isRevision ? (() => {
      const edit = aimed ?? savedEdit;
      const fallback = fallbackRevisionTitle(aimTask, about ?? tag);
      const at = edit ? (edit as ThreadEdit).at ?? edit.range.start : anyCall?.start;
      const time = at !== undefined ? clockLabel(at) : fallback.time;
      const title = edit ? editRowTitle(edit)
        : anyCall ? (anyCall.summary || anyCall.reason || fallback.title)
        : fallback.title;
      const needsReview = aimed ? (!!aimed.check && !reviewed(aimed) && !revising(aimed)) : anyCall?.state === "open";
      return {
        action: revisionActionLabel(aimTask, edit, !!anyCall),
        time,
        title,
        version: revisionVersion,
        needsReview,
        active: showingTarget,
        onOpen: proposing ? undefined : open,
        onHover: aimed ? (on => actions.lightMark(on ? ((aimed as ThreadEdit).at ?? aimed.range.start) : undefined, on ? { threadId: thread.id, editKey: editKey(aimed) } : undefined))
          : anyCall ? (on => actions.lightMark(on ? anyCall.at : undefined, on ? { threadId: thread.id, call: anyCall.index } : undefined))
          : undefined,
      };
    })() : undefined;
    // Where the request stands, at the right of its heading: a dot while Scarlet asks, a word once it stopped early or
    // left a suggestion, and Paused while editing waits for Resume. The review count appears on Needs review.
    const ended = runEnded(task);
    const editsProject = isProjectEditTask(task);
    const paused = editingPaused && editsProject && task.state === "queued";
    const stands = runIsActive(task) ? task.state === "waiting_for_user" ? <span className="unit-dot" aria-hidden />
        : paused ? <span className="unit-word" title={PAUSED_HINT}>Paused</span>
        : task.state === "queued" && task.heldAfterFailures ? <span className="unit-word" title="Resume queued edits after repeated failures">On hold</span> : null
      : ended ? <span className="unit-word">{ended}</span> : proposing ? <span className="unit-word">Suggestion</span> : null;
    // Scarlet works on several cuts or edits at once, an agent on each. The block that holds one of them says how many
    // there are, in the heading's place for where a request stands: each has its own row, and some may be out of view.
    const atOnce = actions.atOnce ?? 0;
    const among = !isRevision && atOnce > 1 && [run, ...(run === owner ? runs.filter(r => nested.has(r.root)) : [])]
      .some(r => aboutOne(r) && isWorking(r.task.state));
    // A question waiting isn't in the chat: it sits on top of the message box while the box answers it.
    // With the box aimed elsewhere, Answer after the dot puts it back on the question (and opens the cut a question
    // is about).
    const answerHere = task.state === "waiting_for_user" && !!task.question && leadQuestionId === task.id && actions.answering !== task.id
      ? <button type="button" className="simple-link is-warn unit-answer" onClick={() => actions.reply(thread, task)}>Answer</button> : null;
    const standing = stands ?? (among ? <span className="unit-word is-at-once" title={`Scarlet is working on ${atOnce} cuts or edits at the same time.`}>Working on {atOnce} at once</span> : null);
    const stop = stoppable(run) ? () => attempt(run.root, cancelTask(task.id)) : undefined;
    // Scarlet has a request under one of this block's rows: the band reads as the one it works on, on two lines.
    const worksUnder = !!request && run === owner && runs.some(r => nested.has(r.root) && isProjectEditTask(r.task) && stoppable(r));
    const stops = editsProject && !!stop;
    const editActions = stops ?
      <div className="unit-actions">
        <TipButton className="unit-stop-edit" tip="Stop this edit" aria-label={request ? `Stop this edit: ${request.text}` : "Stop this edit"}
          data-log-label="Stop this edit"
          aria-description="What it already changed stays, and the next request can start." onClick={stop}><Icon name="stop" size={13} /></TipButton></div>
      : undefined;
    // Every request at work keeps its Stop on the "Working on your edit" line under it, beside what it stops, with each
    // request's own Stop when several run at once.
    const stopOnRow = !!editActions && isWorking(task.state);
    const requestControl = stopOnRow ? undefined : editActions ?? (!editsProject && stop && <button type="button" className="simple-link unit-stop" onClick={stop}>Stop</button>);
    // The request Scarlet is working on keeps its time and tokens in view, where they count up. Any other (finished,
    // stopped, waiting on the editor or its turn) or a revision bubble shows them when the pointer
    // rests on the bubble or heading.
    const quietMetrics = !!revTarget || !isWorking(task.state);
    const metrics = <RequestMetrics attempts={run.attempts} events={events} quiet={quietMetrics} />;
    const headed = !!request;
    const hasClosingReply = entries.some(e => closingReply(e) && ids.has(e.replyTo!));
    const stoppedEdits = interrupted && task.state === "cancelled" && final?.state === "approved"
      ? listed.filter(e => run.attempts.some(t => t.changeIds.includes(e.changeId))) : [];
    const expandHistory = () => {
      const scopes = useProjectStore.getState().current?.taskEventScopes;
      const attemptIds = new Set(run.attempts.map(t => t.id));
      for (const attemptTask of run.attempts) {
        if (!waitingToStart(attemptTask) && scopes?.[attemptTask.id] !== "all") void loadTaskEvents(attemptTask.id, "all").catch(noop);
      }
      for (const helper of threadHandOffs) {
        if (attemptIds.has(helper.context.checksTaskId ?? "") && !waitingToStart(helper) && scopes?.[helper.id] !== "all") {
          void loadTaskEvents(helper.id, "all").catch(noop);
        }
      }
    };
    const createdMixes = createdMixesForRun(run, { events, allTasks, branches, activeBranch, editingPaused: Boolean(editingPaused) });
    const createdMixNotice = createdMixes.length > 0
      ? <CreatedMixLinks mixes={createdMixes} onOpen={actions.openMix} /> : null;
    const bundle = stoppedEdits.length ? <RevisionRecovery projectId={projectId} thread={thread} task={task}
      root={run.root} actions={actions} edits={stoppedEdits} recovery={recovery} /> : <RunBundle task={task} events={events[task.id] ?? []} attempts={run.attempts} changes={thread.changes} finalChange={final} banded={headed} under={isRevision} callTime={actions.callTime}
        showStages={showStages && !!request} onExpandHistory={expandHistory}
        say={said.length ? <div className="req-said">{said}</div> : undefined} told={told || (!runEnded(task) && createdMixes.length > 0)} result={rows} recovery={recovery}
        // On a revision bubble whose header already names and opens the edit, skip
        // repeating the edit title when Scarlet already replied. If a revision finishes silently with no reply or note,
        // show "Updated to v2" (or "Updated") rather than echoing the user's prompt from the change summary.
        summary={target?.note ?? (isRevision && !ended && final?.state === "approved" && !told && !hasClosingReply ? (revisionVersion ? `Updated to v${revisionVersion}` : "Updated") : undefined)}
        listedAbove={isRevision && (told || hasClosingReply)} showing={showingIt} onOpen={proposing ? undefined : open}
        // Scarlet's other requests have no heading. Their menu stays with the active run's row.
        actions={headed ? undefined : editActions} onStop={stopOnRow ? stop : headed || editsProject ? undefined : stop} paused={paused}
        held={task.state === "queued" ? actions.waitsOn?.(task) : undefined}
        // Only the thread's last run can be finished, and not while another request in it is under way. One about a
        // single cut or edit isn't held to being the last, as with Resume: a pass's thread takes a request for every
        // call, and another call's request would take its way to finish from it for good.
        {...(!thread.active && !thread.question && (task === thread.tasks.at(-1) || (aboutOne(run) && !overtaken(run))) && {
          onResume: () => attempt(run.root, retryTask(task.id)),
          onWaitForTranscripts: (on: boolean) => attempt(run.root, continueWhenReady(task.id, on)),
        })} />;
    const wrong = failed?.run === run.root && <p className="simple-error unit-error" role="alert">{failed.text}</p>;
    const block = <div key={run.root} className="unit" data-run={run.root}>
      {request && <div className={`unit-msg${isWorking(task.state) || worksUnder ? " is-live" : ""}`}
        onClick={e => {
          // A press on the message shows the whole timeline. Its links, buttons and selected words keep their own presses.
          if ((e.target as Element).closest('button, a, input, textarea, [role="menu"]') || window.getSelection()?.toString()) return;
          actions.fitTimeline?.();
        }}>
        <span className="simple-who">You</span>
        {/* The editor's words are always the same bubble at the chat's right. Single-edit revisions sit directly
            under a quiet single-line reference naming the edit (and version) they revise. Quiet metrics sit on the
            bubble itself (never inside display:none .unit-meta) so hover stats anchor to the bubble. */}
        {revTarget && <RevisionTargetHeader target={revTarget} />}
        <div className={revTarget ? "unit-bubble is-revision" : "unit-bubble"}>
          <MessageAttachments projectId={projectId} attachments={task.context.attachments} mediaIds={task.context.mediaIds} excludeId={task.context.pictureMarks?.attachmentId} />
          <Said fixed lead={<>{!revTarget && (about ?? tag) && <span className="simple-revising">{about ?? tag}</span>}<MarkedFrameOnRequest projectId={projectId} task={task} /></>} text={request.text} />
          {quietMetrics && metrics}
        </div>
        <div className="unit-meta">
          <span className="unit-state">{stoppedEdits.length ? null : standing}</span>
          {answerHere}
          {!quietMetrics && metrics}
          {requestControl}</div></div>}
      {bundle}
      {!closingEntries.length && createdMixNotice}
      {learnedIn(run).map(l => <LearnedLine key={l.id} learning={l} onReview={actions.reviewLearning} />)}
      {wrong}
    </div>;
    // Scarlet's closing words on what it applied read under the block and go where it goes.
    const replies = closingEntries.map(({ e, i }, idx) => loose(e, i, idx === closingEntries.length - 1 ? jumpPill : undefined));
    // Always the same shape, so the block isn't mounted anew when its replies change.
    return <Fragment key={run.root}>{block}{replies}{closingEntries.length > 0 && createdMixNotice}</Fragment>;
  };
  const placed = new Set<string>();
  // Keep the full thread for reporting the rail and its markers. Only narrow the messages in the panel.
  const visible = (run: Run) => run === owner || inConversation(run);
  const shared = conversationFocus?.originalIds.size ? conversationFocus : undefined;
  const nodes = entries.flatMap((item, i) => {
    if (item.kind === "change" && folded.has(item.change.id)) return [];
    const run = item.taskId ? runOf.get(item.taskId) : undefined;
    if (run) {
      if (placed.has(run.root)) return [];
      placed.add(run.root);
      if (!visible(run) || settled(run) || handledInRail(run)) return [];
      return [unit(run)];
    }
    // A closing reply is drawn with the request it answers.
    if (closingReply(item) && runOf.has(item.replyTo!)) return [];
    // An applied edit no request made is said once, by its row in the edits column.
    if (!owner && (hasRows || !listLoaded) && item.kind === "change" && item.change.state === "approved") return [];
    // Notes and decisions without a request belong to the wider discussion.
    if (shared && !shared.showOriginal) return [];
    // What a queued request says is in QueueInChat.
    return item.taskId ? [] : [loose(item, i)];
  });
  // A run that has said nothing yet still shows.
  for (const run of runs) if (!placed.has(run.root) && visible(run) && !settled(run) && !handledInRail(run)) nodes.push(unit(run));
  // Edits with no request behind them, such as an older change, still list in a card of their own.
  if (!owner && hasRows) nodes.push(<div key="edits" className="req">{editLists()}</div>);
  const note = shared?.edit && editNote(shared.edit);
  return <section ref={section} className="simple-turn" data-log-label="Edit thread" aria-label={conversationFocus?.thread.title ?? thread.title} data-thread={thread.id}>
    {shared && <div className="simple-msg from-scarlet">
      <Said full text={note && note !== shared.row.label ? note : shared.row.tipDetail || shared.row.tipMeta || shared.row.label} trail={<>
        {shared.row.open && <ReplyJumpPill count={1} time={shared.row.displayAt} active={shared.row.on} onClick={shared.row.open} />}
        <button type="button" className="simple-link original-request" aria-expanded={shared.showOriginal} onClick={shared.toggleOriginal}>
          Original request<Icon name="chevron" size={12} />
        </button>
      </>} />
    </div>}
    {nodes}
  </section>;
});
