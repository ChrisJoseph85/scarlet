/**
 * Facts and row builders shared by `PassSummary` and `ThreadResult` for the edits column.
 */
import { useMemo, useState } from "react";
import { continuousBrollSections, editVersion, isAddRequest, isRejectRequest, matchesEdit, REVISED_CHECK, type EditRef, type KeptCallRanges, type ThreadEdit } from "@scarlet/shared";
import { useProjectStore } from "../../stores/project";
import { useShownCut } from "../../stores/shownCut";
import { asksEditor, editGroups, revisionWord, useAdding, useRejecting, useReviewed, useRevising } from "../../components/review/threadEditState";
import { editKindWord, editRowTitle, editRowWord } from "../../lib/editKind";
import { listMoments, type Moment } from "../../lib/editMoments";
import { callRowTooltip, changeForEdit, decidedCallRowTooltip, editRowTooltip, momentRowTooltip, type RowTooltipContext, type RowTooltipInfo } from "../../lib/editRowTooltip";
import { editKey } from "../../lib/keptEdits";
import { decidedPassCalls, rejectedCallRef } from "../../lib/passCalls";
import { rowPlace, type RowPlace } from "../../lib/reviewTabs";
import { isRecheck, type Thread } from "../../lib/threads";
import { useHandedOffModel, useWorkingModel } from "../../lib/workingModel";
import { callRowKey, isWorking, letGo, listedBefore, noRejected, type ChatActions, type HoveredReviewRow, type Nest, type PassList } from "./types";
import type { RefObject } from "react";

type Edit = Omit<ThreadEdit, "at">;

/** Fallback link for a finished request with a single edit when no inline jump pill was attached to a reply. */
export function EditResultLink({ thread, actions, single, list: [, setOpen] }: {
  thread: Thread; actions: ChatActions; single: EditRef; list: PassList;
}) {
  const current = !!actions.showing && matchesEdit(actions.showing, single);
  const toggleEdit = () => {
    if (!current) return actions.openEdit(thread, single);
    setOpen(undefined);
    actions.stopShowing();
  };
  return <button type="button" className="simple-pass-toggle" aria-current={current || undefined}
    title={current ? "Close this edit (Esc)" : "Show on the timeline"} onClick={letGo(toggleEdit)}>{current ? "Close edit" : "See edit"}</button>;
}

/** One row of a pass's lists: an edit, a call, a rejected edit or a call decided before the pass applied. */
export interface PassRow {
  key: string;
  /** The row by its first version, which a revision or a rejection doesn't change. */
  id: string;
  /** The rows this one took the place of: an edit's earlier versions. */
  was?: string[];
  at: number;
  displayAt: number;
  /** Where its marker lights on the timeline while the pointer is over the row. */
  mark?: number;
  hover?: HoveredReviewRow;
  label: string;
  /** The order a call reached the editor in, never shown; 0 for any other row. */
  n: number;
  callIndex?: number;
  decision?: string;
  value?: string;
  word?: string;
  workingStatus?: string;
  workingTaskId?: string;
  workingRunId?: string;
  isCardAction?: boolean;
  revised: boolean;
  rejected: boolean;
  skipped: boolean;
  forYou: boolean;
  onlyForYou: boolean;
  busy: boolean;
  pending: boolean;
  needs: boolean;
  /** Scarlet stopped work on it to ask the editor something: the row waits on them again, and says Needs your answer. */
  asks: boolean;
  decided: boolean;
  version: number;
  on: boolean;
  open?: () => void;
  fresh: boolean;
  /** Summary and detail for the edit’s conversation. */
  tip: RowTooltipInfo;
}

/** A row as a list draws it: one edit or call, or a moment, with the tab it is under. */
export interface Entry {
  key: string;
  row: PassRow;
  members?: PassRow[];
  more?: string;
  moment?: string;
  unfolded?: boolean;
  place: RowPlace;
  at: number;
}

interface RequestEdits {
  projectId: string; thread: Thread; edits: Edit[]; rejected: Edit[]; actions: ChatActions;
}

/** What a dialogue pass's block knows before it draws a row. */
export function usePassFacts({ projectId, thread, edits, rejected, keptCalls, actions, listedNeed, working }: RequestEdits & {
  listedNeed: RefObject<Set<string>>; working?: boolean; keptCalls?: KeptCallRanges;
}) {
  const reviewed = useReviewed(projectId, thread);
  const revising = useRevising(thread);
  const rejecting = useRejecting(thread);
  const adding = useAdding(thread);
  const modelAt = useWorkingModel();
  const handedOffAt = useHandedOffModel();
  const pass = actions.pass?.threadId === thread.id ? actions.pass : undefined;
  const openCalls = pass?.calls.filter(c => c.state === "open").length ?? 0;
  // Calls the editor decided before the pass applied are rows of Done: approved cuts link to their applied edit row,
  // and skipped calls (or approved keep proposals) are decided rows of their own.
  const { decidedCallEditKeys, decidedCallRows } = useMemo(
    () => decidedPassCalls(pass ? undefined : thread, edits, rejected, keptCalls),
    [pass, thread, edits, rejected, keptCalls],
  );
  const isForYouEdit = (e: Edit) => !!e.check || decidedCallEditKeys.has(editKey(e));
  const isForYouRejected = (e: Edit) => !!e.wasCheck || decidedCallEditKeys.has(editKey(e)) || listedBefore(listedNeed.current, e);
  // While the pass makes its final check of the finished cut, the fixes it applies are marked New in the list: nothing
  // else tells them from the cuts that went in before (2026-11-14).
  const rerun = working ? thread.tasks.find(t => !!t.repeatAudit?.returns && !!t.startedAt && isWorking(t.state)) : undefined;
  const fresh = useMemo(() => new Set(rerun ? thread.changes.filter(c => c.taskId === rerun.id && (c.createdAt ?? "") >= rerun.startedAt!).map(c => c.id) : []),
    [rerun, thread.changes]);
  // Edits that overlap on the timeline exactly are one row, a moment. Its own edits open under it on a press of
  // "+ 4 edits", and fold again on the next.
  const moments = useMemo(() => listMoments(edits), [edits]);
  const totalRows = edits.length + (pass?.calls.length ?? 0);
  const [unfolded, setUnfolded] = useState<ReadonlySet<string>>(() => new Set());
  const fold = (key: string) => setUnfolded(was => { const next = new Set(was); if (!next.delete(key)) next.add(key); return next; });
  const single = !working && !pass?.running && totalRows === 1 ? edits[0] : undefined;
  // A pass that has only just begun has nothing to sum up yet. Its rows appear with its first calls, or once it is done.
  const empty = !edits.length && !pass && !decidedCallRows.length && !rejected.length;
  // While Scarlet is still on a pass that has asked about no cut, nothing needs the editor. The block is the pass's
  // stages then: no count of the cuts staged so far, which would sit still between its parts, and nothing to schedule.
  const quiet = !!pass?.running && !pass.calls.length;
  // Every call is made but the pass isn't applied: it applies now or, while Scarlet still checks, when it finishes.
  // Under revision it waits for the revised cut to come back as a call. Before Scarlet has checked any staged cut there
  // is nothing to schedule: its calls haven't arrived. Only its calls hold it: a cut it already applied that asks for a
  // look is kept on its own card, and waits there whether or not the rest of the pass has gone in.
  const waiting = pass && !quiet && !openCalls && !pass.scheduled && !pass.revising && !pass.unchecked;
  return { reviewed, revising, rejecting, adding, modelAt, handedOffAt, pass, decidedCallEditKeys, decidedCallRows, isForYouEdit, isForYouRejected,
    fresh, moments, unfolded, fold, single, empty, waiting };
}

export type PassFacts = ReturnType<typeof usePassFacts>;

/**
 * A pass's rows, each by its time: its edits, calls, rejected edits and calls decided before it applied, then the
 * entries a list draws, with edits that play as one change folded into one row, a moment, each placed under one section.
 */
export function passEntries(
  f: PassFacts,
  { thread, edits, rejected, actions, nests }: Omit<RequestEdits, "projectId"> & { nests: readonly Nest[] },
  rail: Pick<RowTooltipContext, "timeline" | "media" | "fps">,
): Entry[] {
  const { reviewed, revising, rejecting, adding, modelAt, handedOffAt, pass, decidedCallEditKeys, decidedCallRows, isForYouEdit, isForYouRejected, fresh, moments, unfolded } = f;
  const taskById = new Map(thread.tasks.map(t => [t.id, t]));
  const showing = actions.showing, listening = actions.listening;
  const rows: PassRow[] = [
    ...edits.flatMap((e): PassRow[] => {
      const key = editKey(e);
      const forYou = isForYouEdit(e);
      const seen = reviewed(e);
      // A revision on its way: the row says so until the new version lands, whether or not the editor had kept the
      // edit. A cut the pass applied through its calls counts as kept, so a guard on that left its row as it was.
      const sent = revising(e);
      // One that came back revised with no reason from Scarlet says so until it is kept, as any other list's row does.
      const revised = e.check === REVISED_CHECK && !seen && !sent;
      const needs = !!e.check && !seen && !sent;
      const asks = asksEditor(sent);
      // Ticked once the editor has kept it: any edit kept, an approved pass call, or a cut that went in with the pass
      // through its calls. That is what Keep's next row, the watch and the timeline's dots go by, so the tick agrees
      // with them (the editor's call, 2026-11-23).
      const decided = !needs && !sent && (seen || decidedCallEditKeys.has(key));
      const decision = decided ? (e.marker ? "Done" : "Kept") : undefined;
      // Where it stands while Scarlet is actively working on it (Revising…, Up next, Queued, Needs your answer).
      // Once revised, v2 sits beside the title and the row keeps its type tag on the right.
      const word = sent ? revisionWord(sent, { rejecting: rejecting(e), adding: adding(e), nextQueuedId: actions.nextQueuedId, queuedWord: actions.queuedWord }) : undefined;
      const at = (e as ThreadEdit).at ?? e.range.start;
      const displayAt = (!seen && !sent ? e.reviewRange?.start : undefined) ?? at;
      const label = editRowTitle(e);
      const version = editVersion(e);
      const sentTask = sent ? taskById.get(sent.id) : undefined;
      const busy = !!sent && isWorking(sent.state);
      const workingStatus = busy ? (handedOffAt(sent) ?? word) : word;
      const tip = editRowTooltip(e, { change: changeForEdit(thread, e.changeId), ...rail, status: word ?? decision, by: modelAt(sent) });
      const isCardAction = (!!sentTask && (isAddRequest(sentTask) || isRejectRequest(sentTask))) || adding(e);
      return [{ key, id: editKey(e.previous[0] ?? e), was: e.previous.map(editKey),
        at, displayAt, mark: displayAt, hover: { threadId: thread.id, editKey: key },
        label, n: 0,
        decision, value: editRowWord(e), word,
        ...(workingStatus && { workingStatus }),
        ...(sentTask && { workingTaskId: sentTask.id, workingRunId: sentTask.resumeRootId ?? sentTask.id }),
        ...(isCardAction && { isCardAction: true }),
        revised, rejected: false, skipped: false,
        forYou, onlyForYou: false,
        // Scarlet is on that revision now, so its word moves; one still waiting its turn sits still.
        busy, pending: !!sent, needs, asks, decided,
        version,
        on: !!showing && matchesEdit(showing, e), open: () => actions.openEdit(thread, e),
        fresh: fresh.has(e.changeId), tip }];
    }),
    // A call goes by its time, as on its card and in the box's tag.
    ...(pass?.calls ?? []).map((c): PassRow => {
      const callWord = c.state === "revising" ? (revisionWord(c.run, { recheck: !!c.run && isRecheck(c.run), nextQueuedId: actions.nextQueuedId, queuedWord: actions.queuedWord }) ?? "Revising…") : undefined;
      const callBusy = c.state === "revising" && isWorking(c.run?.state);
      const callWorkingStatus = callBusy ? (handedOffAt(c.run) ?? callWord) : callWord;
      const tip = callRowTooltip({ summary: c.summary, reason: c.reason, tag: c.tag, range: c.range, length: c.length, state: c.state, earlier: c.earlier, word: callWord, by: modelAt(c.run) });
      const callTask = c.run ? taskById.get(c.run.id) : undefined;
      const callIsCardAction = !!callTask && (isAddRequest(callTask) || isRejectRequest(callTask));
      return { key: callRowKey(c), id: callRowKey(c), at: c.start, displayAt: c.start, mark: c.at,
        hover: { threadId: thread.id, call: c.index },
        label: c.summary, n: c.n, callIndex: c.index, needs: c.state === "open", asks: c.state === "revising" && asksEditor(c.run),
        decided: c.state === "approved" || c.state === "skipped", skipped: c.state === "skipped",
        decision: c.state === "approved" ? "Kept" : c.state === "skipped" ? "Rejected" : undefined,
        value: c.state === "approved" ? "Kept" : c.state === "skipped" ? "Rejected" : callWord ?? c.tag,
        ...(callWorkingStatus && { workingStatus: callWorkingStatus }),
        ...(c.run && { workingTaskId: c.run.id, workingRunId: callTask?.resumeRootId ?? c.run.id }),
        ...(callIsCardAction && { isCardAction: true }),
        busy: callBusy, pending: c.state === "revising",
        version: c.version > 1 ? c.version : 0,
        on: listening?.changeId === pass!.change.id && listening.index === c.index, word: undefined, revised: false, rejected: false,
        forYou: true, onlyForYou: false, fresh: false, tip,
        open: () => pass!.openCall(c.index) };
    }),
    // An edit the editor rejected is out of the video. Its row stays in Done, with a × and "Rejected".
    ...rejected.flatMap((e): PassRow[] => {
      const forYou = isForYouRejected(e);
      const key = editKey(e);
      const tip = editRowTooltip(e, { change: changeForEdit(thread, e.changeId), ...rail });
      return [{ key, id: editKey(e.previous[0] ?? e), was: e.previous.map(editKey), at: e.range.start, displayAt: e.range.start, mark: undefined,
        hover: { threadId: thread.id, editKey: key },
        label: e.label, n: 0, decision: "Rejected",
        value: editRowWord(e), word: undefined, revised: false, rejected: true, skipped: false,
        forYou, onlyForYou: false, busy: false, pending: false, needs: false, asks: false, decided: false, version: 0,
        on: !!showing && (matchesEdit(showing, e) || matchesEdit(e as ThreadEdit, showing)),
        open: () => actions.openEdit(thread, e), fresh: false, tip }];
    }),
    // Calls decided before the pass applied that produced no applied edit (skipped cuts, or approved keep proposals).
    // A rejected one opens as a rejected edit's row does: lit, on the timeline where it was, with its note and Rejected.
    ...decidedCallRows.map((c): PassRow => {
      const ref = rejectedCallRef(c.changeId, c.index);
      return { key: c.key, id: c.key, at: c.at, displayAt: c.at, mark: undefined,
        hover: undefined,
        label: c.label, n: 0,
        decision: c.approved ? "Kept" : "Rejected",
        value: c.approved ? "Kept" : "Rejected", word: undefined,
        revised: false, rejected: !c.approved, skipped: false, forYou: true, onlyForYou: true, busy: false, pending: false, needs: false, asks: false,
        decided: c.approved, version: 0, on: !c.approved && !!showing && matchesEdit(showing, ref),
        open: c.approved ? undefined : () => actions.openEdit(thread, ref), fresh: false, tip: decidedCallRowTooltip(c) };
    }),
  ].sort((a, b) => a.at - b.at);
  // Rows go by moments, at the time of the first of its edits. The moment's row stands for all of them: ticked once
  // they're all kept, Revising… while Scarlet is on one (or Up next / Queued while one waits its turn), and lit while
  // the moment is open. Its own edits show only once it is unfolded, or while one of them is open on its own, each
  // without a time: they all play in the moment's stretch. An edit that asks for a look and a call stay one a row.
  const momentOf = new Map<string, Moment<Edit>>();
  for (const m of moments) if (m.edits.length > 1) for (const e of m.edits) momentOf.set(editKey(e), m);
  const byKey = new Map(rows.map(row => [row.key, row]));
  // A request that itself waits on the editor (a question, or one that stopped early) keeps its row in Needs review.
  const asks = new Set(nests.flatMap(nest => nest.needs ? [nest.key] : []));
  const placeOf = (r: PassRow): RowPlace => r.needs || r.asks ? "you" : r.pending ? "working" : r.decided || r.rejected || r.onlyForYou ? "done" : "optional";
  const entries: Entry[] = [];
  const momentsDrawn = new Set<string>();
  for (const row of rows) {
    const moment = momentOf.get(row.key);
    if (!moment) { entries.push({ key: row.key, row, place: asks.has(row.key) ? "you" : placeOf(row), at: row.at }); continue; }
    if (momentsDrawn.has(moment.key)) continue;
    momentsDrawn.add(moment.key);
    const members = moment.members.flatMap(e => {
      const member = byKey.get(editKey(e));
      // One of its edits opened on its own from here is that edit alone: Keep and Revise are about it.
      return member ? [{ ...member, on: member.on && !!actions.showingSingle, open: member.open && (() => actions.openEdit(thread, e, undefined, true)) }] : [];
    });
    const main = byKey.get(moment.key) ?? row;
    const others = moment.edits.filter(e => e !== moment.main);
    const sent = members.find(m => m.asks) ?? members.find(m => m.busy) ?? members.find(m => m.word === "Up next") ?? members.find(m => m.pending);
    const more = others.length === 1 ? `+ ${(others[0]!.beforeCut ? "cut" : editKindWord(others[0] as ThreadEdit)?.toLowerCase()) ?? "1 edit"}` : `+ ${others.length} edits`;
    const allDecided = members.every(m => m.decided);
    const momentTip = momentRowTooltip(main.label, members.map(m => ({ label: m.label, value: m.value, kind: m.tip.meta })),
      sent?.word ?? (allDecided ? main.decision ?? "Kept" : undefined));
    entries.push({ key: main.key, row: { ...main, displayAt: Math.min(...members.map(m => m.displayAt)), on: main.on && !actions.showingSingle,
      decided: allDecided, decision: allDecided ? main.decision ?? "Kept" : undefined, word: sent?.word ?? main.word, asks: !!sent?.asks, busy: !sent?.asks && members.some(m => m.busy),
      revised: !sent && members.some(m => m.revised), pending: members.some(m => m.pending),
      was: members.flatMap(m => m.was ?? []), tip: momentTip }, members, more, moment: moment.key,
      unfolded: unfolded.has(moment.key) || members.some(m => m.on),
      place: members.some(m => asks.has(m.key)) ? "you" : rowPlace(members, { waits: m => m.needs || m.asks, sent: m => m.pending, kept: m => m.decided }),
      at: Math.min(...members.map(m => m.at)) });
  }
  return entries;
}

/** Link requests to their row, including a folded moment’s individual edits. */
export const nestsUnder = (nests: readonly Nest[], { row, members, unfolded: momentOpen }: Entry) =>
  nests.filter(nest => nest.key === row.key || (!momentOpen && !!members?.some(m => m.key === nest.key)));

/** What any other request's block knows before it places a row. */
export function useThreadFacts({ projectId, thread, edits, rejected, actions }: Omit<RequestEdits, "rejected"> & { rejected?: Edit[] }) {
  const reviewed = useReviewed(projectId, thread);
  const revising = useRevising(thread);
  const rejecting = useRejecting(thread);
  const adding = useAdding(thread);
  const { timeline } = useShownCut();
  const media = useProjectStore(s => s.current?.media);
  const brollSections = useMemo(() => timeline ? continuousBrollSections(timeline, media) : undefined, [timeline, media]);
  const gone = rejected ?? noRejected;
  // An edit open on the timeline shows in a list: the one that's open, or one that opens with it when none is.
  const showing = actions.showing;
  const shownEdit = showing && edits.find(e => matchesEdit(showing, e));
  // Edits of one name that overlap exactly — and contiguous B-roll edits in one continuous section — are one row.
  const groups = useMemo(() => editGroups(edits, brollSections), [edits, brollSections]);
  // The edit open, rejected or not, by its row's first version.
  const openEdit = showing && (shownEdit ?? gone.find(e => matchesEdit(showing, e) || matchesEdit(e as ThreadEdit, showing)));
  const openId = openEdit ? editKey(openEdit.previous[0] ?? openEdit) : undefined;
  return { reviewed, revising, rejecting, adding, gone, showing, shownEdit, groups, openEdit, openId, brollSections };
}

/**
 * Where each of a request's rows is: every edit and every rejected one is under exactly one tab. A request that itself
 * waits on the editor (a question, or one that stopped early) keeps its row in Needs review. `rowOf` gives an edit's
 * row by its first edit's key and `placeOf` gives the section for that row.
 */
export function threadRowPlaces({ groups, gone, revising, reviewed }: Pick<ReturnType<typeof useThreadFacts>, "groups" | "gone" | "revising" | "reviewed">, nests: readonly Nest[]) {
  const asks = new Set(nests.flatMap(nest => nest.needs ? [nest.key] : []));
  const rowOf = new Map<string, string>(), placeOf = new Map<string, RowPlace>();
  for (const { members } of groups) {
    const row = members.map(m => m.edit), key = editKey(row[0]!);
    const place = row.some(e => asks.has(editKey(e))) ? "you"
      : rowPlace(row, { waits: e => asksEditor(revising(e)) || (!!e.check && !reviewed(e) && !revising(e)), sent: e => !!revising(e), kept: e => reviewed(e) });
    for (const e of row) rowOf.set(editKey(e), key);
    placeOf.set(key, place);
  }
  for (const e of gone) {
    const key = editKey(e);
    rowOf.set(key, key);
    placeOf.set(key, "done");
  }
  return { rowOf, placeOf };
}
