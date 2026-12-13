import { BROLL_CONTIGUOUS_GAP, matchesEdit, REVISED_CHECK, stretchesContiguous, type EditKind, type EditRef, type ThreadEdit } from "@scarlet/shared";
import { intervalCandidates, type TimeRange } from "@scarlet/timeline";
import { createContext, useContext } from "react";
import { editRowTitle } from "../../lib/editKind";
import { editKey } from "../../lib/editMoments";
import { lengthLabel } from "../../lib/format";
import { ReviewLinger, type RowPlace } from "../../lib/reviewTabs";
import type { HoveredReviewRow, Nest } from "./types";

/** How long a row that just finished lingering keeps its arrival animation. */
export const ARRIVE_MS = 320;

/** The lists of the column of edits: what waits on the editor, the edits Scarlet didn't flag (Low risk), what is with Scarlet, what is decided. */
export type RailSection = "you" | "low" | "working" | "done";

/** One applied edit backing a rail row (a combined cross-request row holds one or more members across threads). */
export interface RailEditMember {
  threadId: string;
  edit: Omit<ThreadEdit, "at">;
}

/** One individual edit under an unfolded pass moment row. */
export interface RailSubRow {
  key: string;
  label: string;
  value?: string;
  word?: string;
  decided: boolean;
  needs: boolean;
  asks: boolean;
  busy: boolean;
  revised: boolean;
  version: number;
  spent?: string;
  on: boolean;
  mark?: number;
  hover?: HoveredReviewRow;
  open?: () => void;
}

/** One row reported by a single request thread to the unified edits column. */
export interface RailRow {
  /** Unique within its thread (e.g. `editKey(e)` or `call/${n}`). */
  key: string;
  /** Earlier row keys within this thread that this row replaced (e.g. previous versions or rejected edits). */
  was?: readonly string[];
  threadId: string;
  /** Chronological index of the request thread (oldest = 0, newest = N - 1). */
  threadOrder: number;
  /** Sort timestamp on the working cut. */
  at: number;
  /** Displayed clock timestamp (e.g. reviewRange.start while flagged and waiting, else `at`). */
  displayAt: number;
  /** Said where the time goes, for a request with no one time in the video ("All"). */
  placeLabel?: string;
  /** Where its marker lights on the timeline while hovering. */
  mark?: number;
  hover?: HoveredReviewRow;
  /** Which list this thread places the row in before cross-request combining. */
  place: RowPlace;
  /** Displayed row words. */
  label: string;
  /** Raw edit label (`edit.label`) for cross-request matching when `reason && summary` overrides `label`. */
  rawLabel?: string;
  /** Specific edit kind (`edit.kind`) for cross-request compatibility. */
  editKind?: EditKind;
  /** Working-cut timeline stretch for cross-request matching. */
  stretch?: TimeRange;
  /** All clip IDs touched by this edit's ops, and subset on overlay/caption tracks above the base video track. */
  clipIds?: readonly string[];
  overlayClipIds?: readonly string[];
  /** Continuous B-roll section ID on the current timeline (`null` when checked and no active B-roll plays here). */
  brollSectionId?: string | null;
  /** Full timeline range of the active continuous B-roll section, when known from the timeline. */
  brollSectionRange?: TimeRange;
  /** True when multiple contiguous B-roll edits combined into one continuous section row. */
  continuousBroll?: boolean;
  /** Whether this row can combine across requests with another edit touching the same clip or exact stretch. */
  combinable?: boolean;
  /** Trailing value text ("−1.2 s", "Graphic", "Kept", "Rejected", "Check"); undefined when hidden generic "Edit". */
  value?: string;
  /** Trailing status word ("Revising…", "Up next", "Queued", "Needs your answer", "Revised"). */
  word?: string;
  /** Trailing status shown inside Working (e.g. handed-off model name "Opus 5.5", else `word`). */
  workingStatus?: string;
  /** Active or queued task IDs backing this row while it sits in Working. */
  workingTaskIds?: readonly string[];
  /** Root run ID that connects this Working row to its conversation. */
  workingRunId?: string;
  /** A revision in flight has no task yet. Its previous edit’s clock belongs to a different request. */
  sendingRevision?: boolean;
  /** True when the row's pending work came from a card button (Add / Reject) rather than a typed chat message. */
  isCardAction?: boolean;
  /** Decision label shown in Done ("Kept", "Done", "Rejected"). */
  decision?: string;
  needs: boolean;
  asks: boolean;
  isAskingCurrent: boolean;
  pending: boolean;
  busy: boolean;
  revised: boolean;
  decided: boolean;
  rejected: boolean;
  skipped: boolean;
  /** Whether this row counts toward the amber Needs review badge. */
  countsAsNeed: boolean;
  /** Whether a nested request under this row waits on the editor (stopped early or asking). */
  hasNeedNest: boolean;
  isCall?: boolean;
  isMarker?: boolean;
  on: boolean;
  version: number;
  fresh?: boolean;
  spent?: string;
  tipMeta?: string;
  tipDetail?: string;
  ariaLabel?: string;
  logControl: "open-pass-item" | "open-edit";
  logLabel: string;
  open?: () => void;
  /** Shows the row's request in the chat, for a row with no edit to open. ↑ and ↓ don't stop on it. */
  showInChat?: () => void;
  /** Every applied edit this row represents, used for Keep. */
  members: readonly RailEditMember[];
  /** True when every edit backing this row was auto-applied as safe (not flagged, a call, a marker, or approved from review). */
  safeEdit?: boolean;
  nests: readonly Nest[];
  /** Pass moment expansion within a single thread. */
  moment?: {
    key: string;
    more: string;
    unfolded: boolean;
    toggle: () => void;
    subRows: readonly RailSubRow[];
  };
  callIndex?: number;
  /** The cut that a conversation is about, including a decided call with no applied edit. */
  conversationCut?: { changeId: string; index: number };
  editRef?: Omit<ThreadEdit, "at">;
}

/** A unified row rendered in one of the four edit lists (either one row or several combined across requests). */
export interface UnifiedRailRow extends RailRow {
  /** Globally unique key across the rail. */
  key: string;
  section: RailSection;
  sourceOrder: number;
  /** All thread IDs contributing to this row (for Show → jumping and flashing). */
  threadIds: readonly string[];
  /** Underlying single-thread rows in chronological order (oldest first, newest last). */
  rows: readonly RailRow[];
  /** Thread-qualified earlier keys carried for `ReviewLinger` when a row changes key across rejection/re-synthesis. */
  was?: readonly string[];
  /** True while a decided row still appears in Needs review. */
  lingering?: boolean;
  /** True while the row is fading and collapsing out at the end of its linger window. */
  leaving?: boolean;
  /** True briefly after a row finishes lingering and arrives in Done. */
  arriving?: boolean;
}

export interface RailDisplayView {
  sections: Record<RailSection, readonly UnifiedRailRow[]>;
  working: number;
  done: number;
  /** True when at least one row currently shown in Working came from a card button (Add / Reject). */
  hasCardActionWorking: boolean;
  findByKey(key: string): UnifiedRailRow | undefined;
  sectionOf(key: string): RailSection | undefined;
}

export interface RailView {
  sections: Record<RailSection, readonly UnifiedRailRow[]>;
  display: RailDisplayView;
  need: number;
  optional: number;
  working: number;
  done: number;
  pastHour: boolean;
  findByKey(key: string): UnifiedRailRow | undefined;
  findOpen(): UnifiedRailRow | undefined;
  findForEdit(threadId: string, ref: EditRef): UnifiedRailRow | undefined;
  findForCall(threadId: string, callIndex: number): UnifiedRailRow | undefined;
}

/** What one request reports to the unified edits column. */
interface RailInfo {
  threadOrder?: number;
  rows: readonly RailRow[];
  /** True once this thread's live edit list has settled (so initial load does not trigger row lingering). */
  listLoaded?: boolean;
  /** Live located edits reported by this thread so question headers can name the exact edit. */
  edits?: readonly Omit<ThreadEdit, "at">[];
}

const SAME_STRETCH = 0.05;
const NEAR_START = 1.0;

const normLabel = (text?: string) => text?.trim().toLowerCase().replace(/\s+/g, " ") || "";

function kindFamily(kind?: EditKind): string | undefined {
  if (!kind || kind === "other") return undefined;
  if (kind === "audio" || kind === "dip" || kind === "voice") return "sound";
  if (kind === "zoom" || kind === "reframe") return "framing";
  return kind;
}

function compatibleFamily(a?: EditKind, b?: EditKind): boolean {
  const fa = kindFamily(a), fb = kindFamily(b);
  return !fa || !fb || fa === fb;
}

function sharesAny(a?: readonly string[], b?: readonly string[]): boolean {
  return !!a?.length && !!b?.length && a.some(id => b.includes(id));
}

function sameStretch(a?: TimeRange, b?: TimeRange): boolean {
  return !!a && !!b && Math.abs(a.start - b.start) <= SAME_STRETCH && Math.abs(a.end - b.end) <= SAME_STRETCH;
}

function stretchOverlap(a?: TimeRange, b?: TimeRange): number {
  return !a || !b ? 0 : Math.min(a.end, b.end) - Math.max(a.start, b.start);
}

const isActiveRow = (row: RailRow) => row.needs || row.asks || row.pending || row.hasNeedNest;

/** Whether two rows from different threads point at the exact same underlying applied edit. */
function rowsShareSameEdit(a: RailRow, b: RailRow): boolean {
  if (a.isCall || b.isCall || a.rejected || b.rejected || a.skipped || b.skipped || a.moment || b.moment) return false;
  if (!a.members.length || !b.members.length) return false;
  return a.members.some(am => b.members.some(bm =>
    matchesEdit(am.edit as ThreadEdit, bm.edit) || matchesEdit(bm.edit as ThreadEdit, am.edit),
  ));
}

function hasDistinctEdits(rows: readonly RailRow[]): boolean {
  return rows.length >= 2 && rows.some((r, i) => i > 0 && !rowsShareSameEdit(r, rows[0]!));
}

function isContinuousBrollRow(row: RailRow): boolean {
  return !!row.combinable && !row.rejected && !row.skipped && !row.isCall && !row.isMarker
    && row.editKind === "broll" && row.brollSectionId !== null;
}

function isPureBrollGroup(rows: readonly RailRow[]): boolean {
  return rows.length > 0 && rows.every(r => r.continuousBroll || isContinuousBrollRow(r));
}

function isContinuousBrollGroup(rows: readonly RailRow[]): boolean {
  return isPureBrollGroup(rows) && (rows.some(r => r.continuousBroll) || hasDistinctEdits(rows));
}

/** Whether two B-roll rows belong to the same continuous B-roll section (no gap back to the main picture). */
function sameContinuousBroll(a: RailRow, b: RailRow): boolean {
  if (!isContinuousBrollRow(a) || !isContinuousBrollRow(b)) return false;
  if (a.brollSectionId && b.brollSectionId) return a.brollSectionId === b.brollSectionId;
  if (a.brollSectionId || b.brollSectionId) return false;
  return stretchesContiguous(a.stretch, b.stretch, BROLL_CONTIGUOUS_GAP);
}

function brollSectionTipDetail(group: readonly RailRow[]): string | undefined {
  const ordered = [...group].sort((a, b) => a.at - b.at || b.threadOrder - a.threadOrder);
  const labels: string[] = [];
  const seen = new Set<string>();
  for (const row of ordered) {
    const names = row.members.length > 1
      ? row.members.map(m => editRowTitle(m.edit).trim())
      : [(row.rawLabel ?? row.label).trim()];
    for (const name of names) {
      if (!name) continue;
      const key = name.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      labels.push(name);
    }
  }
  if (labels.length <= 1) return undefined;
  if (labels.length <= 3) return labels.join("\n");
  return `${labels[0]}\n${labels[1]}\nand ${labels.length - 2} more`;
}

function pickContinuousBrollLead<T extends RailRow & { sourceOrder: number }>(
  group: readonly T[],
  effectiveNeeds: (r: T) => boolean,
  hasSpecificNeed: (r: T) => boolean,
): T {
  const asks = group.filter(r => r.asks);
  const specific = group.filter(hasSpecificNeed);
  const needs = group.filter(effectiveNeeds);
  const pending = group.filter(r => r.pending);
  const needNest = group.filter(r => r.hasNeedNest);
  const pool = asks.length ? asks : specific.length ? specific : needs.length ? needs : pending.length ? pending : needNest.length ? needNest : group;
  return [...pool].sort((a, b) => a.at - b.at || b.threadOrder - a.threadOrder || a.sourceOrder - b.sourceOrder)[0]!;
}

/** Whether an earlier request's edit (`prev`) and a later request's edit (`next`) modify the same underlying edit. */
function rowsMatch(prev: RailRow, next: RailRow): boolean {
  // 1. Both touch the same overlay or caption clip (handles repositioned, re-rendered, extended, or shifted graphics).
  if (sharesAny(prev.overlayClipIds, next.overlayClipIds) && compatibleFamily(prev.editKind, next.editKind)) return true;

  const prevLabel = normLabel(prev.rawLabel);
  const nextLabel = normLabel(next.rawLabel);
  const sameRawLabel = prevLabel !== "" && prevLabel === nextLabel;

  // 2. Exact same timeline stretch (within ~1 frame).
  if (sameStretch(prev.stretch, next.stretch)) {
    const bothHaveClips = !!prev.clipIds?.length && !!next.clipIds?.length;
    const sharedClip = sharesAny(prev.clipIds, next.clipIds);
    if (bothHaveClips && !sharedClip) return sameRawLabel;
    if (sameRawLabel) return true;
    if (sharedClip && compatibleFamily(prev.editKind, next.editKind)) return true;
    if (prev.editKind && prev.editKind !== "other" && prev.editKind === next.editKind) return true;
  }

  // 3. Same edit label + compatible kind + overlapping or nearby stretch (handles retimed edits without ops).
  if (sameRawLabel && compatibleFamily(prev.editKind, next.editKind) && prev.stretch && next.stretch) {
    const distinctOverlays = !!prev.overlayClipIds?.length && !!next.overlayClipIds?.length && !sharesAny(prev.overlayClipIds, next.overlayClipIds);
    if (!distinctOverlays && (stretchOverlap(prev.stretch, next.stretch) > SAME_STRETCH || Math.abs(prev.stretch.start - next.stretch.start) <= NEAR_START)) {
      return true;
    }
  }
  return false;
}

const placeToSection = (place: RowPlace): RailSection => place === "optional" ? "low" : place;

const isDecisionWord = (value?: string) => value === "Kept" || value === "Done" || value === "Rejected";

function synthesizeRow(group: readonly (RailRow & { sourceOrder: number })[]): UnifiedRailRow {
  if (group.length === 1) {
    const only = group[0]!;
    const key = `${only.threadId}:${only.key}`;
    const was = only.was?.length
      ? [...new Set(only.was.map(w => `${only.threadId}:${w}`).filter(k => k !== key))]
      : undefined;
    return {
      ...only,
      key,
      was: was?.length ? was : undefined,
      section: placeToSection(only.place),
      threadIds: [only.threadId],
      rows: [only],
    };
  }
  // Group is already in chronological order (oldest first, newest last).
  const stretches = group.map(r => r.stretch).filter((s): s is TimeRange => !!s);
  const unionStretch: TimeRange | undefined = stretches.length
    ? { start: Math.min(...stretches.map(s => s.start)), end: Math.max(...stretches.map(s => s.end)) }
    : undefined;
  const distinctBrollSpans = stretches.length > 1 && stretches.some(s => !sameStretch(s, stretches[0]!));
  const distinctOverlayClips = new Set(group.flatMap(r => r.overlayClipIds ?? [])).size > 1;
  // Only pure B-roll groups with multiple distinct edits form a continuous B-roll section; a non-B-roll edit (e.g. a
  // camera-inset reframe) must never inherit a "B-roll" badge, and a single B-roll edit flagged across threads stays a single edit.
  const continuousBroll = isPureBrollGroup(group)
    && (group.some(r => r.continuousBroll)
      || (hasDistinctEdits(group) && (distinctBrollSpans || distinctOverlayClips || group.some(r => !!r.brollSectionId))));
  // When one thread is actively revising an edit, another thread's unkept flag on that exact same edit moves with it to Working.
  const isSupersededNeed = (r: RailRow) => r.needs && !r.asks && !r.pending
    && group.some(other => other !== r && other.pending && !other.asks && rowsShareSameEdit(r, other));
  const effectiveNeeds = (r: RailRow) => r.needs && !isSupersededNeed(r);
  const hasSpecificNeed = (r: RailRow) => effectiveNeeds(r) && !r.revised;
  const isSettledOptional = (r: RailRow) => r.place === "optional"
    && group.some(other => other !== r && other.decided && rowsShareSameEdit(r, other));
  const lead = continuousBroll
    ? pickContinuousBrollLead(group, effectiveNeeds, hasSpecificNeed)
    : group.find(r => r.asks)
      ?? [...group].reverse().find(hasSpecificNeed)
      ?? [...group].reverse().find(effectiveNeeds)
      ?? group.find(r => r.pending)
      ?? group.find(r => r.hasNeedNest)
      ?? group.at(-1)!;
  const place: RowPlace = group.some(r => effectiveNeeds(r) || r.asks || r.hasNeedNest) ? "you"
    : group.some(r => r.pending) ? "working"
    : group.every(r => r.decided || r.rejected || isSettledOptional(r)) ? "done"
    : "optional";
  const section = placeToSection(place);
  const decided = place === "done" && group.some(r => r.decided) && group.every(r => r.decided || isSettledOptional(r));
  const decision = decided ? (group.every(r => r.isMarker) ? "Done" : "Kept") : undefined;
  const askingRow = group.find(r => r.asks);
  const pendingRow = group.find(r => r.pending);
  const busyRow = group.find(r => r.busy);
  const word = askingRow?.word ?? pendingRow?.word ?? lead.word;
  const workingStatus = busyRow?.workingStatus ?? pendingRow?.workingStatus ?? lead.workingStatus;
  const workingTaskIds = [...new Set(group.flatMap(r => r.workingTaskIds ?? []))];
  const workingRunId = busyRow?.workingRunId ?? pendingRow?.workingRunId ?? lead.workingRunId;
  const isCardAction = group.some(r => r.pending && !!r.isCardAction);
  const isSpecificValue = (v?: string) => !!v && !isDecisionWord(v) && v !== "Edit";
  const isSpecificKind = (k?: EditKind) => !!k && k !== "other";
  const editKind = continuousBroll
    ? "broll" as const
    : isSpecificKind(lead.editKind)
      ? lead.editKind
      : [...group].reverse().find(r => isSpecificKind(r.editKind))?.editKind ?? lead.editKind;
  const kindValue = continuousBroll
    ? "B-roll"
    : isSpecificValue(lead.value)
      ? lead.value
      : [...group].reverse().find(r => isSpecificValue(r.value))?.value
        ?? (lead.value && !isDecisionWord(lead.value) ? lead.value : [...group].reverse().find(r => r.value && !isDecisionWord(r.value))?.value);
  const members: RailEditMember[] = [];
  const seenMembers = new Set<string>();
  for (const row of group) {
    for (const member of row.members) {
      const mk = `${member.threadId}:${editKey(member.edit)}`;
      if (seenMembers.has(mk)) continue;
      seenMembers.add(mk);
      members.push(member);
    }
  }
  const key = `${lead.threadId}:${lead.key}`;
  const was = [...new Set(group.flatMap(r => [
    `${r.threadId}:${r.key}`,
    ...(r.was ?? []).map(w => `${r.threadId}:${w}`),
  ]).filter(k => k !== key))];
  const mergedClipIds = [...new Set(group.flatMap(r => r.clipIds ?? []))];
  const mergedOverlayIds = [...new Set(group.flatMap(r => r.overlayClipIds ?? []))];
  const sectionStart = continuousBroll ? (unionStretch?.start ?? Math.min(...group.map(r => r.at))) : undefined;
  const brollTipMeta = continuousBroll
    ? [
      "B-roll",
      unionStretch && unionStretch.end > unionStretch.start ? lengthLabel(unionStretch.end - unionStretch.start) : undefined,
      decided ? (decision ?? "Kept") : undefined,
    ].filter(Boolean).join(" · ")
    : undefined;
  const brollTipDetail = continuousBroll ? brollSectionTipDetail(group) : undefined;
  return {
    ...lead,
    key,
    was: was.length ? was : undefined,
    ...(sectionStart !== undefined && { at: sectionStart, displayAt: sectionStart, mark: sectionStart }),
    ...(continuousBroll && unionStretch && { stretch: unionStretch }),
    ...(continuousBroll && { continuousBroll: true }),
    ...(mergedClipIds.length > 0 && { clipIds: mergedClipIds }),
    ...(mergedOverlayIds.length > 0 && { overlayClipIds: mergedOverlayIds }),
    place,
    section,
    sourceOrder: lead.sourceOrder,
    threadIds: [...new Set(group.map(r => r.threadId))],
    rows: group,
    editKind,
    value: kindValue,
    word,
    ...(workingStatus && { workingStatus }),
    ...(workingTaskIds.length > 0 && { workingTaskIds }),
    ...(workingRunId && { workingRunId }),
    ...(isCardAction && { isCardAction: true }),
    decision,
    needs: group.some(effectiveNeeds),
    asks: group.some(r => r.asks),
    isAskingCurrent: group.some(r => r.isAskingCurrent),
    pending: group.some(r => r.pending),
    busy: group.some(r => r.busy),
    revised: !group.some(r => r.pending) && !group.some(hasSpecificNeed) && group.some(r => r.revised),
    decided,
    rejected: false,
    skipped: false,
    countsAsNeed: group.some(r => r.countsAsNeed && !isSupersededNeed(r)),
    hasNeedNest: group.some(r => r.hasNeedNest),
    on: group.some(r => r.on),
    version: Math.max(...group.map(r => r.version)),
    fresh: group.some(r => r.fresh),
    spent: lead.spent ?? [...group].reverse().find(r => r.spent)?.spent,
    tipMeta: brollTipMeta ?? lead.tipMeta ?? [...group].reverse().find(r => r.tipMeta)?.tipMeta,
    tipDetail: brollTipDetail ?? lead.tipDetail ?? [...group].reverse().find(r => r.tipDetail)?.tipDetail,
    safeEdit: group.every(r => !!r.safeEdit),
    members,
    nests: group.flatMap(r => r.nests),
  };
}

const byVideoTime = (a: UnifiedRailRow, b: UnifiedRailRow) =>
  a.at - b.at
  || a.displayAt - b.displayAt
  || (a.threadId === b.threadId ? a.sourceOrder - b.sourceOrder : b.threadOrder - a.threadOrder)
  || a.key.localeCompare(b.key);

/** Done lists applied safe edits and kept edits together in timeline order. */
export function doneInTimelineOrder(sections: RailView["sections"]) {
  return sections.low.length ? [...sections.done, ...sections.low].sort(byVideoTime) : sections.done;
}

/**
 * Combine unkept substantive review checks when multiple threads surface the same edit (for example, its owning thread
 * waiting on a revision and another request that flagged a problem on that exact edit).
 */
export function mergeReviewChecks(edit: ThreadEdit, railRow?: Pick<UnifiedRailRow, "rows">): ThreadEdit {
  if (!railRow || railRow.rows.length <= 1) return edit;
  type Cue = NonNullable<ThreadEdit["checks"]>[number];
  const extract = (item: Pick<ThreadEdit, "check" | "checks" | "reviewRange" | "reviewSays">): Cue[] => {
    if (item.checks?.length) return item.checks.filter(c => c.check && c.check !== REVISED_CHECK);
    if (item.check && item.check !== REVISED_CHECK) {
      return [{ check: item.check, ...(item.reviewRange && { reviewRange: item.reviewRange }), ...(item.reviewSays && { reviewSays: item.reviewSays }) }];
    }
    return [];
  };
  const merged = extract(edit);
  const seen = new Set(merged.map(c => c.check.trim()));
  let added = false;
  for (const row of railRow.rows) {
    if (!row.needs || row.revised) continue;
    for (const member of row.members) {
      if (!matchesEdit(edit, member.edit) && !matchesEdit(member.edit as ThreadEdit, edit)) continue;
      for (const cue of extract(member.edit)) {
        const key = cue.check.trim();
        if (!key || seen.has(key)) continue;
        seen.add(key);
        merged.push(cue);
        added = true;
      }
    }
  }
  if (!added) return edit;
  const latest = merged.at(-1)!;
  return {
    ...edit,
    check: latest.check,
    checks: merged,
    ...(latest.reviewRange && { reviewRange: latest.reviewRange }),
    ...(latest.reviewSays && { reviewSays: latest.reviewSays }),
  };
}

const sameRows = (a: readonly UnifiedRailRow[], b: readonly UnifiedRailRow[]) => a.length === b.length && a.every((row, i) => row === b[i]);

type OrderedRow = RailRow & { sourceOrder: number };
type RowGroup = { rows: OrderedRow[]; order: number };

/**
 * Skip unrelated groups when combining requests. The matching rules below still decide every merge.
 * An edit can move arbitrarily far after a revision, as can a graphic or a shot in the same B-roll
 * section, so index their identities separately from nearby or overlapping timeline stretches.
 */
function reviewCandidates(rows: OrderedRow[], owner: Map<OrderedRow, RowGroup>) {
  const keyed = new Map<string, OrderedRow[]>();
  const timed = rows.filter(row => row.stretch);
  const nearby = intervalCandidates(timed, row => row.stretch!.start, row => Math.max(row.stretch!.start, row.stretch!.end));
  // Subtracting the margin can round past an exact match (1.1 - 1 > 0.1).
  // Widen only the lookup. The matching rules below still decide the exact boundary.
  const margin = Math.max(NEAR_START, SAME_STRETCH, BROLL_CONTIGUOUS_GAP) + 1e-9;
  return (row: OrderedRow) => {
    const candidates = new Set<RowGroup>();
    const consider = (previous: OrderedRow) => {
      const group = owner.get(previous);
      if (group) candidates.add(group);
    };
    const index = (key: string) => {
      const previous = keyed.get(key);
      if (previous) {
        previous.forEach(consider);
        previous.push(row);
      } else keyed.set(key, [row]);
    };
    for (const { edit } of row.members) {
      index("edit:" + editKey(edit));
      for (const ref of edit.previous) index("edit:" + editKey(ref));
      for (const ref of edit.joined ?? []) index("edit:" + editKey(ref));
    }
    // Even an otherwise non-combinable row can join a group by identity, then match a later row.
    for (const id of row.overlayClipIds ?? []) index("overlay:" + id);
    if (row.brollSectionId) index("section:" + row.brollSectionId);
    if (row.combinable && row.stretch) {
      const { start, end } = row.stretch;
      nearby(start - margin, Math.max(start, end) + margin).forEach(consider);
    }
    // Keep the original choice of newest match, or oldest target for a B-roll bridge.
    return [...candidates].sort((a, b) => a.order - b.order);
  };
}

/** Combine structured thread reports into unified rows. */
function synthesizeUnifiedRows(infos: ReadonlyMap<string, RailInfo>): UnifiedRailRow[] {
  const allRows: OrderedRow[] = [];
  for (const info of infos.values()) {
    info.rows.forEach((row, sourceOrder) => allRows.push({ ...row, sourceOrder }));
  }

  // Group in chronological thread order so earlier edits seed groups and later requests combine into them.
  const byRequest = (a: OrderedRow, b: OrderedRow) => a.threadOrder - b.threadOrder || a.sourceOrder - b.sourceOrder;
  allRows.sort(byRequest);
  const groups = new Set<RowGroup>();
  const owner = new Map<OrderedRow, RowGroup>();
  const candidatesFor = reviewCandidates(allRows, owner);
  const append = (group: RowGroup, row: OrderedRow) => {
    group.rows.push(row);
    owner.set(row, group);
  };
  for (const row of allRows) {
    const candidates = candidatesFor(row);
    // A copy of the same applied edit takes precedence, even when both rows still need review.
    const sameEdit = candidates.findLast(group => !group.rows.some(r => r.threadId === row.threadId)
      && group.rows.some(prev => rowsShareSameEdit(prev, row)));
    if (sameEdit) {
      append(sameEdit, row);
      continue;
    }
    // A middle shot can bridge multiple groups, including shots in the same request. Redirect the
    // earlier rows to their new owner so later requests can still find any part of the section.
    if (isContinuousBrollRow(row)) {
      const matches = candidates.filter(group => group.rows[0]!.combinable && isPureBrollGroup(group.rows)
        && group.rows.some(prev => sameContinuousBroll(prev, row)));
      const target = matches[0];
      if (target) {
        for (const extra of matches.slice(1)) {
          for (const member of extra.rows) append(target, member);
          groups.delete(extra);
        }
        append(target, row);
        if (matches.length > 1) target.rows.sort(byRequest);
        continue;
      }
    }
    const match = row.combinable && candidates.findLast(group => group.rows[0]!.combinable
      && (isContinuousBrollRow(row) || !isContinuousBrollGroup(group.rows))
      && !group.rows.some(r => r.threadId === row.threadId)
      && !(isActiveRow(row) && group.rows.some(isActiveRow))
      && group.rows.some(prev => rowsMatch(prev, row)));
    if (match) append(match, row);
    else {
      const group = { rows: [row], order: owner.size };
      groups.add(group);
      owner.set(row, group);
    }
  }

  return Array.from(groups, group => synthesizeRow(group.rows));
}

export interface RailLingerLookup {
  of(key: string): { leaving: boolean } | undefined;
  arrived?: ReadonlySet<string>;
}

/**
 * Combine cross-request edits that modify the same clip/stretch and sort every section of the edits column into
 * one unified timeline-ordered list (never stacked by chat request). `sections` holds pure logical placement (used for
 * keyboard stepping and Keep-next); `display` holds the visual lists where decided rows briefly pause and fade out
 * in Needs review before moving into Done without appearing twice.
 */
function buildUnifiedRail(unifiedRows: readonly UnifiedRailRow[], lingerState: RailLingerLookup): RailView {
  const sections: Record<RailSection, UnifiedRailRow[]> = { you: [], low: [], working: [], done: [] };
  const byKey = new Map<string, UnifiedRailRow>();

  const dispRaw: Record<RailSection, UnifiedRailRow[]> = { you: [], low: [], working: [], done: [] };
  const sectionByKey = new Map<string, RailSection>();

  let pastHour = false;
  for (const unified of unifiedRows) {
    sections[unified.section].push(unified);
    if (Math.floor(Math.max(0, unified.displayAt)) >= 3600) pastHour = true;

    const held = unified.place === "done" ? lingerState.of(unified.key) : undefined;
    const dispSec = held ? "you" : unified.section;
    const arriving = (dispSec === "working" || dispSec === "done") && !!lingerState.arrived?.has(unified.key);
    const dispRow: UnifiedRailRow = held
      ? { ...unified, lingering: true, leaving: held.leaving }
      : arriving ? { ...unified, arriving: true } : unified;
    dispRaw[dispSec].push(dispRow);
    sectionByKey.set(unified.key, dispSec);
  }

  const lowIn = sections.low, doneIn = sections.done;
  sections.you.sort(byVideoTime);
  // Every edit is a row of its own (the editor took grouping out on 2026-11-30): a heading's count is its rows.
  sections.low = [...lowIn].sort(byVideoTime);
  sections.working.sort(byVideoTime);
  sections.done = [...doneIn].sort(byVideoTime);

  // With no row held or arriving in a list, its display list holds the very rows of its logical list in the same order:
  // reuse them (as a list of its own).
  dispRaw.you.sort(byVideoTime);
  dispRaw.low = sameRows(dispRaw.low, lowIn) ? [...sections.low] : [...dispRaw.low].sort(byVideoTime);
  dispRaw.working.sort(byVideoTime);
  dispRaw.done = sameRows(dispRaw.done, doneIn) ? [...sections.done] : [...dispRaw.done].sort(byVideoTime);

  const orderedSections: readonly UnifiedRailRow[][] = [sections.you, sections.low, sections.working, sections.done];
  for (const list of orderedSections) for (const row of list) byKey.set(row.key, row);

  const dispByKey = new Map<string, UnifiedRailRow>();
  for (const sec of ["you", "low", "working", "done"] as const) {
    for (const row of dispRaw[sec]) {
      dispByKey.set(row.key, row);
      sectionByKey.set(row.key, sec);
    }
  }

  const hasCardActionWorking = dispRaw.working.some(r => !!r.isCardAction);

  return {
    sections,
    display: {
      sections: dispRaw,
      working: dispRaw.working.length,
      done: dispRaw.done.length,
      hasCardActionWorking,
      findByKey: key => dispByKey.get(key),
      sectionOf: key => sectionByKey.get(key),
    },
    need: sections.you.filter(r => r.countsAsNeed).length,
    optional: sections.low.length,
    working: sections.working.length,
    done: sections.done.length,
    pastHour,
    findByKey: key => byKey.get(key),
    findOpen: () => {
      for (const list of orderedSections) {
        const found = list.find(r => r.on || r.moment?.subRows.some(s => s.on));
        if (found) return found;
      }
      return undefined;
    },
    findForEdit: (threadId, ref) => {
      for (const list of orderedSections) {
        const found = list.find(r => r.members.some(m => m.threadId === threadId && matchesEdit(m.edit, ref)));
        if (found) return found;
      }
      return undefined;
    },
    findForCall: (threadId, callIndex) => {
      for (const list of orderedSections) {
        const found = list.find(r => r.isCall && r.threadId === threadId && r.callIndex === callIndex);
        if (found) return found;
      }
      return undefined;
    },
  };
}

function rowSignature(row: RailRow): string {
  return JSON.stringify([
    row.key, row.threadOrder, row.at, row.displayAt, row.placeLabel ?? null, row.mark ?? null, row.place,
    row.label, row.rawLabel ?? null, row.editKind ?? null,
    row.stretch ? [row.stretch.start, row.stretch.end] : null,
    row.clipIds ?? null, row.overlayClipIds ?? null, row.brollSectionId ?? null,
    row.brollSectionRange ? [row.brollSectionRange.start, row.brollSectionRange.end] : null,
    !!row.continuousBroll, !!row.combinable,
    row.value ?? null, row.word ?? null, row.workingStatus ?? null, row.workingTaskIds ?? null, row.workingRunId ?? null, !!row.isCardAction, row.decision ?? null,
    row.needs, row.asks, row.isAskingCurrent, row.pending, row.busy, row.revised,
    row.decided, row.rejected, row.skipped, row.countsAsNeed, row.hasNeedNest,
    !!row.isCall, !!row.isMarker, row.on, row.version, !!row.fresh,
    row.spent ?? null, row.tipMeta ?? null, row.tipDetail ?? null, row.ariaLabel ?? null,
    row.logControl, row.logLabel, !!row.open, !!row.showInChat, !!row.safeEdit,
    row.callIndex ?? null, row.conversationCut ?? null,
    row.members.map(m => [m.threadId, editKey(m.edit), m.edit.check ?? null, m.edit.checks?.length ?? 0]),
    row.nests.map(n => [n.key, !!n.needs, n.interruption ?? null]),
    row.moment ? [
      row.moment.key, row.moment.more, row.moment.unfolded,
      row.moment.subRows.map(s => [
        s.key, s.label, s.value ?? null, s.word ?? null,
        s.decided, s.needs, s.asks, s.busy, s.revised, s.version, s.spent ?? null,
        s.on, s.mark ?? null, !!s.open,
      ]),
    ] : null,
  ]);
}

function infoSignature(info: RailInfo): string {
  const editsCount = info.edits?.length ?? 0;
  return `${info.threadOrder ?? 0}|${info.listLoaded !== false ? 1 : 0}|${editsCount}|${info.rows.map(rowSignature).join("\n")}`;
}

/** A small number standing for one object, the same number for as long as that object lives. */
const objectIds = new WeakMap<object, number>();
let lastObjectId = 0;
function idOf(value: object | undefined): number {
  if (!value) return 0;
  let id = objectIds.get(value);
  if (id === undefined) objectIds.set(value, id = ++lastObjectId);
  return id;
}

/**
 * What the column copies out of a request's rows that `infoSignature` doesn't cover: earlier keys, hover targets and
 * the edit objects themselves (by identity, so a cached view never keeps an edit the request has since replaced). A
 * change here rebuilds the column without telling its readers, as a report with new closures always did.
 */
function viewSignature(info: RailInfo): string {
  return JSON.stringify(info.rows.map(row => [
    row.threadId, row.was ?? null, row.hover ?? null, idOf(row.editRef),
    row.members.map(m => idOf(m.edit)),
    row.moment?.subRows.map(s => s.hover ?? null) ?? null,
  ]));
}

/**
 * The column of edits beside the chat is one unified list per section for the whole video: each request reports its
 * rows (`report`), and the store combines overlapping cross-request edits, sorts every section by video time, and holds
 * newly decided rows in Needs review briefly before moving them to Done.
 */
export class RailStore {
  /** The most recent callbacks for each request. */
  private latest = new Map<string, RailInfo>();
  /**
   * What the column is built from: each request's rows as of the last report that changed what the column shows,
   * with callbacks reading the latest report when invoked.
   */
  private infos = new Map<string, RailInfo>();
  private signatures = new Map<string, string>();
  private viewSignatures = new Map<string, string>();
  private linger = new ReviewLinger();
  private sendingRevision?: string;
  private prevHeldKeys = new Set<string>();
  /** The rows that have just arrived, each with the rows that arrived with it: those share one timer, so their flag clears in one change. */
  private arrived = new Map<string, { keys: Set<string>; timer?: ReturnType<typeof setTimeout> }>();
  private cachedView?: RailView;
  /** The combined rows of `infos`, before lingering: shared by `syncLinger` and `view` until `infos` changes. */
  private cachedUnified?: UnifiedRailRow[];
  private listeners = new Set<() => void>();
  private version = 0;
  private openingLists = 0;

  get opening() { return this.openingLists > 0; }

  beginOpeningList() {
    if (++this.openingLists === 1) this.changed();
    return () => { if (--this.openingLists === 0) this.changed(); };
  }

  constructor() {
    this.linger.subscribe(() => this.onLingerChange());
  }

  subscribe = (listener: () => void) => { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; };
  snapshot = () => this.version;
  private changed() { this.cachedView = undefined; this.version++; for (const listener of this.listeners) listener(); }

  /** A submitted revision moves to Working immediately, even while queued. */
  setRevisionDisplay(sending?: string) {
    if (this.sendingRevision === sending) return;
    this.sendingRevision = sending;
    this.cachedView = undefined;
  }

  private clearArrived(key: string) {
    const together = this.arrived.get(key);
    if (!together) return;
    this.arrived.delete(key);
    together.keys.delete(key);
    if (!together.keys.size) clearTimeout(together.timer);
  }

  private markArrived(keys: readonly string[]) {
    if (!keys.length) return;
    if (typeof window !== "undefined" && window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) return;
    for (const key of keys) this.clearArrived(key);
    const together: { keys: Set<string>; timer?: ReturnType<typeof setTimeout> } = { keys: new Set(keys) };
    together.timer = setTimeout(() => {
      for (const key of together.keys) this.arrived.delete(key);
      this.changed();
    }, ARRIVE_MS);
    for (const key of keys) this.arrived.set(key, together);
  }

  private syncLinger() {
    if (!this.infos.size) return;
    const unifiedRows = this.unifiedRows();
    const callKeys = new Set(unifiedRows.filter(u => u.isCall).map(u => u.key));
    const settledKeys = new Set(unifiedRows.filter(u => u.place === "working" || u.place === "done").map(u => u.key));
    const reloading = (key: string) => {
      if (callKeys.has(key)) return false;
      const sep = key.indexOf(":");
      return sep > 0 && this.infos.get(key.slice(0, sep))?.listLoaded === false;
    };
    const tracked = unifiedRows.filter(u => u.isCall || u.rows.some(r => this.infos.get(r.threadId)?.listLoaded !== false));
    this.linger.track(tracked, reloading);
    const nextHeld = new Set<string>();
    for (const row of tracked) if (this.linger.of(row.key)) nextHeld.add(row.key);
    for (const key of this.prevHeldKeys) if (this.linger.of(key)) nextHeld.add(key);
    this.prevHeldKeys = nextHeld;
    for (const key of [...this.arrived.keys()]) {
      if (this.linger.of(key) || (!reloading(key) && !settledKeys.has(key))) {
        this.clearArrived(key);
      }
    }
  }

  private onLingerChange() {
    const nextHeld = new Set<string>();
    const left: string[] = [];
    for (const key of this.prevHeldKeys) {
      if (this.linger.of(key)) nextHeld.add(key);
      else left.push(key);
    }
    this.markArrived(left);
    this.prevHeldKeys = nextHeld;
    this.changed();
  }

  resetLinger() {
    this.linger.dispose();
    for (const together of this.arrived.values()) clearTimeout(together.timer);
    this.arrived.clear();
    this.prevHeldKeys.clear();
    this.changed();
  }

  dispose() {
    this.linger.dispose();
    for (const together of this.arrived.values()) clearTimeout(together.timer);
    this.arrived.clear();
    this.prevHeldKeys.clear();
  }

  /** A request reports its rows and edits. With nothing, it has left. */
  report(threadId: string, info?: RailInfo) {
    if (!info) {
      this.latest.delete(threadId);
      this.signatures.delete(threadId);
      this.viewSignatures.delete(threadId);
      if (this.infos.delete(threadId)) {
        this.infosChanged();
        this.syncLinger();
        this.changed();
      }
      return;
    }
    // Keep callbacks fresh even when the displayed data is unchanged.
    this.latest.set(threadId, info);
    const nextSig = infoSignature(info);
    const nextViewSig = viewSignature(info);
    const dataChanged = this.signatures.get(threadId) !== nextSig;
    // Nothing the column shows has changed: the cached view stays, and its rows reach these closures when used.
    if (!dataChanged && this.viewSignatures.get(threadId) === nextViewSig && this.infos.has(threadId)) return;
    this.signatures.set(threadId, nextSig);
    this.viewSignatures.set(threadId, nextViewSig);
    this.infos.set(threadId, this.reaching(threadId, info));
    this.infosChanged();
    // Readers are told only when the data changed, as before.
    if (dataChanged) {
      this.syncLinger();
      this.changed();
    }
  }

  info(threadId: string) { return this.latest.get(threadId); }

  private infosChanged() {
    this.cachedView = undefined;
    this.cachedUnified = undefined;
  }

  private unifiedRows() {
    return (this.cachedUnified ??= synthesizeUnifiedRows(this.infos));
  }

  /** The row of a request's latest report with this key. */
  private latestRow(threadId: string, key: string) {
    return this.latest.get(threadId)?.rows.find(row => row.key === key);
  }

  /**
   * Look up callbacks in the latest report when used, falling back to the original callback.
   */
  private reaching(threadId: string, info: RailInfo): RailInfo {
    return { ...info, rows: info.rows.map(row => this.reachingRow(threadId, row)) };
  }

  private reachingRow(threadId: string, row: RailRow): RailRow {
    const fresh = () => this.latestRow(threadId, row.key);
    const freshSub = (key: string) => fresh()?.moment?.subRows.find(s => s.key === key);
    const { open, moment } = row;
    return {
      ...row,
      ...(open && { open: () => (fresh()?.open ?? open)() }),
      ...(moment && {
        moment: {
          ...moment,
          toggle: () => (fresh()?.moment?.toggle ?? moment.toggle)(),
          subRows: moment.subRows.map(sub => {
            const { open: subOpen } = sub;
            return {
              ...sub,
              ...(subOpen && { open: () => (freshSub(sub.key)?.open ?? subOpen)() }),
            };
          }),
        },
      }),
    };
  }

  view(): RailView {
    if (this.cachedView) return this.cachedView;
    const sending = this.sendingRevision;
    const rows = this.unifiedRows();
    // Project the send into the list only. The real task takes over as soon as it arrives.
    // If sending fails the original edit (including its review state) is still intact.
    const displayed = sending ? rows.map((row): UnifiedRailRow => row.key !== sending || row.place === "working" ? row : {
      ...row, place: "working", section: "working", pending: true, busy: true, workingStatus: "Sending…",
      sendingRevision: true,
      decided: false, decision: undefined, needs: false, asks: false, workingTaskIds: undefined,
    }) : rows;
    return (this.cachedView = buildUnifiedRail(displayed, {
      of: key => key === sending ? undefined : this.linger.of(key),
      arrived: this.arrived.size ? new Set(this.arrived.keys()) : undefined,
    }));
  }
}

export const ReviewRailContext = createContext<RailStore | undefined>(undefined);

/**
 * The column of edits, for a request that only reports its rows there: it reads nothing of the column, so it isn't
 * drawn again each time the column changes.
 */
export function useReviewRailReporter() {
  return useContext(ReviewRailContext);
}
