import { useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { createStore } from "zustand";
import { useShallow } from "zustand/react/shallow";
import { useSearchParams } from "react-router-dom";
import { ConversationPanel, indexThreadsByRun, useAnswerVisibility, useConversations } from "./Conversations";
import { cutFrameUrl, timelineFrameUrl } from "../../components/review/thumbs";
import { ProjectDeskContext } from "../../components/shell/ProjectDeskContext";
import { ChatRail } from "../../components/shell/ChatRail";
import { appliedReviewChange, makeTimeMap, planPlaybackSegments, timelineDuration, type Change, type CutAssessment, type Note, type TimeRange } from "@scarlet/timeline";
import { filterBranchReview, editRevisionCount, isAddRequest, isAsideTask, fullRenderContext, isProjectEditTask, isRejectRequest, mapSpotAcrossTimelines, matchesEdit, locatedSpot, requestText, taskSpotRange, threadEditList, type EditRef, type LearningDecision, type Task, type ThreadEdit } from "@scarlet/shared";
import { reviewBarMarks } from "../../components/review/reviewBarMarks";
import { useReviewed, useRevising, useThreadEdits } from "../../components/review/threadEditState";
import { QueueInChat, useRewordingHold, type QueuedRequest } from "../../components/chat/QueueInChat";
import { useEditPreviewCheckpoint } from "./useEditPreviewCheckpoint";
import { editReplyTarget, recordEditReview, recordEditReviews } from "../../lib/editReviews";
import { forgetCalls, recordUndo, undoLast, type CallStep } from "../../lib/undo";
import { editKey, keepEdits, notYetKept } from "../../lib/keptEdits";
import { currentRunChoice, PROJECT_MODEL_UNAVAILABLE, resumeRunChoice } from "../../components/agent/AgentChip";
import type { AskedSubject, PausedAt } from "../../components/agent/Composer";
import { STARTER_REQUEST_LIMIT } from "../../components/agent/skillSuggestions";
import { sameQuestionRange, type QuestionTimeline } from "../../components/agent/QuestionText";
import { useImportTranscription } from "../../components/media/TranscriptionAction";
import { Dropzone, useImportCount, useUploader } from "../../components/media/UploadDropzone";
import { ResourceWarning } from "../../components/media/ResourceWarning";
import { MediaDrawer } from "../../components/media/MediaDrawer";
import { useVideoCachingActive } from "../../components/media/MediaMenuItems";
import { LearningsPanel, learningsToReview } from "../../components/review/LearningsPanel";
import { TransitionsPanel } from "../../components/review/TransitionsPanel";
import { useMonitorCache } from "../../components/player/hdrPreview";
import { notifyMonitor } from "../../components/player/CaughtUp";
import { focusAround } from "../../components/player/SimpleProgress";
import { useCutReview, type SingleCutDrafts } from "../../components/review/useCutReview";
import { callToPrepare, editToPrepare, usePrepareReview, type PreparedCut } from "../../components/review/usePrepareNextCut";
import { reviewPassage, reviewPlaybackQueue } from "../../components/review/reviewPlayback";
import { editComparison, editDetail, editTransitionWord } from "../../lib/editDetail";
import { editSource } from "../../components/review/EditSource";
import { useReviewTimeline } from "../../components/review/useReviewTimeline";
import { ExportSheet } from "../../components/review/ExportVideo";
import { useThreadTimeline } from "../../components/review/useThreadTimeline";
import { Loading } from "../../components/ui/primitives";
import { activeDevice, api, errorMessage } from "../../lib/client";
import { useLocalText } from "../../lib/localChoice";
import { appLog } from "../../lib/appLog";
import { clock as clockLabel, compactClockRange, lengthLabel, parseTimestamp, plural, preciseRange, distinctClock } from "../../lib/format";
import { buildDisplayClock, formatDisplayRange } from "../../lib/timelineDisplayClock";
import { listMoments, momentRange } from "../../lib/editMoments";
import { reviewStops, rowAfter, rowBeside, rowPlace, rowsOfTab, tabShown, type ListOrder, type ReviewStop } from "../../lib/reviewTabs";
import { editFocus, editKindWord, editRowTitle } from "../../lib/editKind";
import { PageCovered } from "../../lib/pageVisibility";
import { player } from "../../lib/player";
import { expandCut } from "../../lib/expandedCut";
import { cutChange } from "../../lib/appliedCutPlayback";
import { cutViewBase } from "../../lib/cutViewBase";
import { usePlayerStore } from "../../stores/player";
import type { JoinClock } from "../../lib/joinClock";
import { buildThreads, firstCutDeliveries, isRedo, reuseThreads, revisionTarget, stagedCuts, type Thread } from "../../lib/threads";
import { runIsActive } from "../../lib/taskRun";
import { lastAttempt, laterAttempts, notesStillAsked, redoWords, requestRoots, stagingTask, takenFromQueue, waitingToStart } from "../../lib/requestRuns";
import { callRevisions, decidedPassCalls, isOpenPass, noRevisions, openPass, passForYouOrder, passRevision, reviewCalls, revisedFrom, revisionCut, savedChoices,
  type Call, type CutChoice } from "../../lib/passCalls";
import { callNow, carriedCall, carryingVersions, revisedCall } from "../../lib/carriedCuts";
import { canPreviewMedia } from "../../lib/upload";
import { useFileDragActive, useFileDropTarget, useSameItems } from "../../lib/uiHooks";
import { setPlaybackScope, takeUpLatest, useShownCut, type PlaybackScope } from "../../stores/shownCut";
import { consumeBranchRename, consumePendingBranchSeek, registerCutTimeReader, savedVersionTime } from "../../stores/versionPlaces";
import { useAttachmentsStore } from "../../stores/attachments";
import { useProjectStore } from "../../stores/project";
import { messageTimestamps, type MessageClock } from "../../lib/messageTimestamps";
import { editTargetAt, insertInDraft, markedRangeOf, pointOf, useUiStore, withMarkedRange, type AgentContext, type MarkedRange } from "../../stores/ui";
import { AimHostContext } from "../../components/review/AimRow";
import { CutPreview } from "../WatchPage";
import type { MarkedFrame } from "../../stores/pictureMarks";
import { reopenMarkedFrame } from "../../components/player/PictureMarks";
import { EditHoverContext, type TimelineDot, type TimelineGap } from "../../components/review/TimelineScrubber";
import { afterPlayerMount, aimedAtChange, approves, belongsTo, changeForEdit, firstKey, isWorking, letGo, noEdits, noop, shortTitle, stepsOver, tagOf,
  type ChatActions, type HoveredReviewRow, type Listening, type LocatedReview, type OpenList, type OpenPass, type Panel, type PassList, type ReportReviewMarkers } from "./types";
import { usePromptSuggestion, WorkspaceComposer } from "./WorkspaceComposer";
import { SimpleHeader } from "./SimpleHeader";
import { SampleProjectStart } from "./SampleProjectStart";
import { AspectGlyph, versionDisplayName } from "../../components/shell/VersionSwitcher";
import { TRANSCRIPT_RAIL_MIN, TranscriptRail } from "./TranscriptRail";
import { NoteSavedNotice, NotesList, NotesModeHeader, notesByFile, type NoteNoticeState } from "./NotesMode";
import { savedRewording, saveRewording } from "./rewordingStorage";
import { savedOpenLists, saveOpenLists } from "./openListsStorage";
import { AppliedEditCard, CallCard, RejectedEditCard, SuggestionCard, UndoError } from "./ReviewCards";
import { useRevisionMotion } from "./useRevisionMotion";
import { ReviewRail } from "./ReviewRail";
import { guessWorkingThumbnail } from "./workingThumbnail";
import { doneInTimelineOrder, mergeReviewChecks, RailStore, ReviewRailContext, type RailRow, type RailSection, type UnifiedRailRow } from "./railStore";
import { useHandedOffModel } from "../../lib/workingModel";
import { showRequestInChat } from "../../lib/showRequestInChat";
import { Turn, useTurnHistory } from "./Turn";
import { fallbackRevisionTitle, revisionActionLabel, type RevisionTargetInfo } from "./RevisionTargetHeader";
import { useCallListen } from "./useCallListen";
import { nextQuestionQueue, sameWaitingQuestion, type QuestionQueueState } from "./questionQueue";
import { pendingSpotLabel, useWorkspaceQueue } from "./useWorkspaceQueue";
import { useStableChatActions } from "./stableChatActions";
import { useAppliedCut, type AppliedCutSide, type StagedCall, type ThreadEditOf } from "./useAppliedCut";
import { useSteadyCut } from "./useSteadyCut";
import { useCutAdjust } from "./useCutAdjust";
import { useCallCardShortcuts, useCarryingFootage, useChatAutoFollow, useSuggestionPreview, useEditCardShortcuts, useLandingTracker, useOutsideClearMarkedRange, usePassCallNumbers, usePassChoices, useProjectBookmark, useRemoteWorkspaceSnapshot, useEscapeCloses, useUndoShortcut } from "./workspaceHooks";
import "../../simple.css";
import "./simpleWorkspace.css";
import "./pictureFirstSidebar.css";
import "./pictureFirstScrubber.css";
import "../../pictureFirstReview.css";
import "./pictureFirst.css";

/** A revision of a whole applied edit, aimed at the version it made, from its first place. */
function wholeEdit(change: Change): AgentContext {
  const range = change.ranges[0];
  return { changeId: change.id, version: change.appliedVersion ?? change.toVersion, time: range?.start ?? 0, end: range?.end,
    clipIds: [], label: "Revision" };
}
/** Said where a row's time goes, for a request with no one time in the video, and in full on hover. */
const requestPlace = ({ context }: Task) => context.mediaId || context.markedRange?.mediaId
  ? { label: "File", full: "Raw file" } : { label: "All", full: "Whole video" };
export { STARTING_MS } from "./useWorkspaceQueue";
/** The narrowest the chat stays usable at. */
const SIMPLE_RAIL_MIN = 320;
/** How long an edit just sent to Working stays highlighted there before clearing its selection. */
export const WORKING_HIGHLIGHT_MS = 3000;

/**
 * The workspace: speak or type an edit, review edits in the middle column, and watch each change with Before and After
 * in the player on the right. Every request is in one conversation, oldest first.
 */
export function Workspace() {
  const covered = useContext(PageCovered);
  const expandGrid = useContext(ProjectDeskContext)?.expandGrid;
  const current = useProjectStore(useShallow(s => {
    if (!s.current) return null;
    const { id, project, changes, tasks, notes, timeline, media, renderSettingsRevision, reviewStatus, reviewError, headError } = s.current;
    return { id, project, changes, tasks, notes, timeline, media, renderSettingsRevision, reviewStatus, reviewError, headError };
  }))!;
  const { media } = current;
  const turnHistory = useTurnHistory(current.tasks, current.notes);
  const activeBranch = current.project.branch ?? "main";
  const scoped = useMemo(() => filterBranchReview({ changes: current.changes, tasks: current.tasks, notes: current.notes }, activeBranch),
    [current.changes, current.tasks, current.notes, activeBranch]);
  const tasks = useSameItems(scoped.tasks);
  const changes = useSameItems(scoped.changes);
  const notes = useSameItems(scoped.notes);
  // Transcription progress leaves the conversation's request list unchanged.
  const requestTasks = useSameItems(useMemo(() => tasks.filter(t => t.kind !== "transcribe"), [tasks]));
  // While the videos cache, an empty chat says the editor needn't wait for it to finish.
  const caching = useVideoCachingActive();
  // The working cut on screen. While the video plays, the saves a pass makes under it wait until it stops.
  const { head, timeline } = useShownCut();
  const fps = current.project.settings.fps;
  const approve = useProjectStore(s => s.approve);
  const showReviewBar = useUiStore(s => s.showReviewBar);
  const setupOpen = useUiStore(s => s.agentSetupOpen);
  const openDraft = useUiStore(s => s.openDraft);
  const uploads = useUploader(current.id);
  const attachFiles = useAttachmentsStore(s => s.add);
  const dragActive = useFileDragActive();
  const { over: chatDropping, dropProps: chatDropProps } = useFileDropTarget(
    paths => attachFiles(current.id, paths.map(path => ({ path }))),
  );
  const addPathsToMedia = (paths: string[]) => { void uploads.startPaths(paths); setPanel("media"); };
  // Files let go anywhere else in the workspace (the edits column, the Transcript, the chat's heading) are footage for
  // Media, as on the player: only the chat itself attaches them to the next message.
  const { over: workspaceDropping, dropProps: workspaceDropProps } = useFileDropTarget(addPathsToMedia);
  const importing = useImportCount(current.id);
  const importFailed = uploads.items.length > 0;
  // What the menu is marked for from Learnings; Media and Export bubble their own marks onto ⋯ inside SimpleHeader.
  const toLearn = useProjectStore(s => learningsToReview(s.current?.learnings));
  const { notice, local } = useImportTranscription();
  // A new project opens on Media, arriving as ?panel=media. It is read once and taken off the address, so a reload
  // or the way back doesn't open the drawer again.
  const [search, setSearch] = useSearchParams();
  // The rule a line in the chat opened Learnings at.
  const [learnFocus, setLearnFocus] = useState<string>();
  // The custom range a chat reply's Open Export pill pre-fills in Export.
  const [exportRange, setExportRange] = useState<TimeRange>();
  const [panel, setPanel] = useState<Panel>(() => (search.get("panel") === "media" ? "media" : null));
  useEffect(() => {
    if (panel !== "export") setExportRange(undefined);
  }, [panel]);
  // The cut, edit or call that was open when Scarlet last closed arrives the same way, as ?open=, and is read once too.
  const [reopen, setReopen] = useState(() => search.get("open") ?? undefined);
  useEffect(() => {
    // The player consumes the whole bookmark in one navigation when it seeks.
    if (search.has("t") || !["panel", "open", "transcript", "resumeSource"].some(key => search.has(key))) return;
    const rest = new URLSearchParams(search);
    rest.delete("panel");
    rest.delete("open");
    rest.delete("transcript");
    rest.delete("resumeSource");
    rest.delete("sourceTime");
    setSearch(rest, { replace: true });
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  // What Scarlet opens again by itself at launch doesn't start playing: its card comes back with the video paused on
  // it, as if the editor had paused there. Anything the editor then does opens and plays as ever.
  const quietOpen = useRef(false);
  // Set synchronously while advancing after a revision submitted while paused: whichever edit or call opens
  // inside that move starts paused at its own start instead of auto-playing.
  const openingPaused = useRef(false);
  useEffect(() => {
    const byEditor = () => { quietOpen.current = false; };
    window.addEventListener("pointerdown", byEditor, true);
    window.addEventListener("keydown", byEditor, true);
    return () => { window.removeEventListener("pointerdown", byEditor, true); window.removeEventListener("keydown", byEditor, true); };
  }, []);

  const threadsBefore = useRef<Thread[]>(undefined);
  const threads = useMemo(() => {
    // A retry taken out of line before it began still belongs to its request, which then says it stopped. A
    // transcription is no request's: its progress ticks leave the requests (and their threads) as they were.
    const again = laterAttempts(requestTasks);
    // Threads that say what they said before stay the same objects, so their turns and memos keep what they have.
    return threadsBefore.current = reuseThreads(threadsBefore.current,
      buildThreads({ changes, tasks: requestTasks.filter(t => !takenFromQueue(t) || again.has(t.id)), notes: notesStillAsked(notes, requestTasks) }));
  }, [changes, requestTasks, notes]);
  const ordered = useMemo(() => [...threads].sort((a, b) => parseTimestamp(a.createdAt) - parseTimestamp(b.createdAt)), [threads]);
  const { justLanded, landedAt } = useLandingTracker(changes, current.reviewStatus);

  // Waiting questions stay in strict arrival (FIFO) order: newly arriving questions join the end
  // of the queue instead of displacing the question the editor is currently answering.
  const questionQueueRef = useRef<QuestionQueueState | undefined>(undefined);
  const { state: nextQuestionsState, questions: waitingQuestions } = nextQuestionQueue(
    questionQueueRef.current,
    `${current.id}\0${activeBranch}`,
    tasks,
    useProjectStore.getState().current?.taskEvents,
  );
  questionQueueRef.current = nextQuestionsState;
  const questions = useSameItems(waitingQuestions);
  // The request Scarlet is asking about: the question at the front of the line. With no cut or edit open, the next
  // message answers it.
  const asking = questions[0];
  const askThread = asking && threads.find(t => t.tasks.some(x => x.id === asking.id));
  const firstQuestionIn = useCallback((thread: Thread) =>
    questions.find(q => thread.tasks.some(t => t.id === q.id)) ?? thread.question, [questions]);
  // The heading and the input must agree even when an older request asks later.
  const conversationThreads = useMemo(() => questions.length ? ordered.map(thread => {
    if (!thread.question) return thread;
    const question = firstQuestionIn(thread);
    return question === thread.question ? thread : { ...thread, question };
  }) : ordered, [ordered, questions, firstQuestionIn]);
  // Opening an edit clears what the message box was aimed at, also when it is the edit already open. This asks for the
  // box to be aimed at what's open again.
  const [aimAgain, setAimAgain] = useState(0);
  // The request the editor went to, and an edit of it waiting to play once its markers load.
  const [barTarget, setBarTarget] = useState<{ threadId: string; edit: EditRef; part?: TimeRange }>();
  const [focus, setFocus] = useState<{ threadId: string; changeId?: string; spot?: number; single?: boolean; paused?: boolean }>();
  // The list each request has open in the chat: every edit, or just the ones that need the editor. ↑ and ↓ read it.
  // They are kept across a restart, so the chat comes back as the editor left it.
  const [lists, setLists] = useState<Record<string, OpenList>>(() => savedOpenLists(current.id));
  const listsOf = useRef(current.id);
  useEffect(() => {
    if (listsOf.current === current.id) return saveOpenLists(current.id, lists);
    listsOf.current = current.id;
    setLists(savedOpenLists(current.id));
  }, [current.id, lists]);
  // The unified list of edits per section for the whole video (`rail`).
  // Working, at the column's foot, auto-opens while work runs unless folded; Done opens on a press.
  const [rail] = useState(() => new RailStore());
  useEffect(() => () => rail.dispose(), [rail]);
  const railVersion = useSyncExternalStore(rail.subscribe, rail.snapshot, rail.snapshot);
  const [workingOpen, setWorkingOpen] = useState(false);
  // ReviewRail keeps an empty section folded. Loading edits or revising its last row
  // must not erase the editor's choice, and a renamed version keeps its identity.
  const doneVersion = current.project.branchId ? "id/" + current.project.branchId : "name/" + activeBranch;
  const [doneOpen, setDoneOpen] = useLocalText(`scarlet.doneOpen.v1/${activeDevice || "local"}/${current.id}/${doneVersion}`);
  const [sendingRevision, setSendingRevision] = useState<string>();
  const captureRevision = useRevisionMotion(sendingRevision);
  const [spotlight, setSpotlight] = useState<{ replyId: string; rows: ReadonlySet<string> }>();
  const spotlightRef = useRef(spotlight);
  spotlightRef.current = spotlight;
  const clearSpotlight = () => {
    if (!spotlightRef.current) return;
    spotlightRef.current = undefined;
    setSpotlight(undefined);
  };
  const clearSpotlightIfOutside = (row?: UnifiedRailRow) => {
    if (!row || !spotlightRef.current?.rows.has(row.key)) clearSpotlight();
  };
  // Timeline section the editor jumped to from Scarlet's question (zoomed & highlighted in amber while inspecting).
  const [questionSpot, setQuestionSpot] = useState<{ taskId: string; threadId: string; range: TimeRange; take: number }>();
  const pinnedQuestionTask = questionSpot
    ? questions.find(t => t.id === questionSpot.taskId)
    : undefined;
  const pinnedQuestionThread = pinnedQuestionTask
    ? threads.find(t => t.id === questionSpot!.threadId) ?? threads.find(t => t.tasks.some(x => x.id === pinnedQuestionTask.id))
    : undefined;
  useEffect(() => {
    if (questionSpot && !pinnedQuestionTask) setQuestionSpot(undefined);
  }, [questionSpot, pinnedQuestionTask]);
  // Stable key of an open edit or call just sent to Working so its highlight clears itself after a few seconds.
  const [autoClearWorking, setAutoClearWorking] = useState<{ key: string; seq: number }>();
  // Newly submitted localized spot/range request highlighted in Working and on the timeline without shifting the view.
  const [selectedPendingSpot, setSelectedPendingSpot] = useState<{ taskId: string; keepView: boolean; openCount: number }>();
  const closedForPendingSpot = useRef(false);
  const pendingRequests = useMemo(() => {
    const out: { task: Task; range: TimeRange & { version?: string } }[] = [];
    for (const t of requestTasks) {
      if (!isProjectEditTask(t) || t.createdBy.type !== "human") continue;
      if (t.state !== "queued" && t.state !== "claimed" && t.state !== "running") continue;
      if (t.changeIds.length > 0) continue;
      const range = locatedSpot(t);
      if (range) out.push({ task: t, range });
    }
    return out;
  }, [requestTasks]);
  useEffect(() => {
    if (!selectedPendingSpot) return;
    const inList = pendingRequests.some(item => item.task.id === selectedPendingSpot.taskId
      || (item.task.resumeRootId && item.task.resumeRootId === selectedPendingSpot.taskId));
    if (!inList) setSelectedPendingSpot(undefined);
  }, [selectedPendingSpot, pendingRequests]);
  rail.setRevisionDisplay(sendingRevision);
  const railView = rail.view();
  const rootOf = useMemo(() => requestRoots(tasks), [tasks]);
  const threadsByRun = useMemo(() => indexThreadsByRun(threads, rootOf), [threads, rootOf]);
  const conversations = useConversations([current.id, activeBranch, current.project.branchId],
    conversationThreads, railView.display.sections, threadsByRun, questions);
  const railWorkingCount = railView.display.working + conversations.workingCount;
  const railHasCardActionWorking = railView.display.hasCardActionWorking;
  // Remember if the editor manually folded Working during the current batch, so auto-opening doesn't fight them.
  const workingFoldedByUser = useRef(false);
  useEffect(() => {
    if (railWorkingCount === 0 && pendingRequests.length === 0) workingFoldedByUser.current = false;
  }, [railWorkingCount, pendingRequests.length, current.id]);
  useLayoutEffect(() => {
    if ((railHasCardActionWorking || railWorkingCount > 0) && !workingFoldedByUser.current && !workingOpen) {
      setWorkingOpen(true);
    }
  }, [railHasCardActionWorking, workingOpen, railWorkingCount]);
  useEffect(() => {
    // Keep the source section open if the send fails and its last row returns.
    if (sendingRevision) return;
    const workingEmpty = railWorkingCount === 0 && pendingRequests.length === 0;
    if (workingEmpty) setWorkingOpen(false);
  }, [railWorkingCount, pendingRequests.length, sendingRevision]);
  // Navigation respects a folded Done, including the safe edits inside it.
  function revealRailSections(sections: RailSection[]) {
    if (!sections.includes("working")) return;
    setWorkingOpen(true);
  }
  // One list of every edit is open at a time, so two "Hide" links never stand for one timeline: opening another
  // request's closes it. The list of what needs the editor is a review list, and leaves the others as they are.
  // Each request's pair stays the same object until its open list changes, and its setter is always the same one, so
  // a redraw of the workspace doesn't draw every request again.
  const listsNow = useRef(lists);
  listsNow.current = lists;
  const [listPairs] = useState(() => new Map<string, PassList>());
  const listOf = (threadId: string): PassList => {
    const open = lists[threadId];
    const held = listPairs.get(threadId);
    if (held && held[0] === open) return held;
    const setOpen: PassList[1] = held?.[1] ?? (next => {
      const to = typeof next === "function" ? next(listsNow.current[threadId]) : next;
      if (to === "working") revealRailSections([to]);
      setLists(all => {
        const open = typeof next === "function" ? next(all[threadId]) : next;
        return open === all[threadId] ? all : { ...all, [threadId]: open };
      });
    });
    const pair: PassList = [open, setOpen];
    listPairs.set(threadId, pair);
    return pair;
  };
  // The request whose own row opened an edit, and which edit. Moving to another edit leaves it behind.
  const [openedFrom, setOpenedFrom] = useState<{ run: string; ref: EditRef }>();
  // Counts the presses on a message's bubble, each of which shows the whole timeline.
  const [fitTimeline, setFitTimeline] = useState(0);
  const [hoveredEdit] = useState(() => createStore<number | undefined>(() => undefined));
  const [hoveredRow] = useState(() => createStore<HoveredReviewRow | undefined>(() => undefined));
  // The timeline is on the request the editor opened an edit from; otherwise it shows every Needs review dot.
  const focusThread = threads.find(t => t.id === focus?.threadId);
  const firstCuts = useMemo(() => focusThread && firstCutDeliveries(focusThread), [focusThread]);
  // The request's own edits and the ones it flagged that another request made.
  const focusChanges = useMemo(() => [...focusThread?.changes ?? [], ...focusThread?.flagged ?? []], [focusThread]);
  // A proposal Scarlet is waiting on. A dialogue pass waits where it is until its calls are made; a suggestion opens in
  // the card on the timeline when its line is pressed. Neither stands in for the other: a suggestion that plays
  // leaves the pass its calls, its block and its place above the message box (2026-11-08: they went until Esc).
  const [reviewId, setReviewId] = useState<string>();
  const pendingPass = useMemo(() => ordered.map(t => openPass(t, tasks)).findLast(c => !!c), [ordered, tasks]);
  const played = changes.find(c => c.id === reviewId && c.state === "ready");
  const livePass = played && isOpenPass(played, tasks) ? played : pendingPass;
  // The call open on the card, by the pass it was opened on. `listening` follows it onto each new part of the pass.
  const [listenedTo, setListening] = useState<Listening>();
  // While a call plays, the part of the pass it plays on holds, as the working cut on screen does (`useShownCut`). A pass
  // that's still running saves a part every few hundred milliseconds, each a new proposal on the newest working cut, and
  // following each put up a new player before the last had played a frame. Once the video stops, the call goes onto the
  // newest part, as it does whenever a part arrives while it's paused.
  const passPlaying = usePlayerStore(s => !!listenedTo && s.playing);
  const heldPass = useRef<Change>(undefined);
  const held = heldPass.current;
  const holdPass = passPlaying && !!livePass && !!held && held.id !== livePass.id && held.fromVersion === head &&
    !!threads.find(t => t.changes.some(c => c.id === livePass.id))?.changes.some(c => c.id === held.id);
  if (!holdPass) heldPass.current = livePass;
  const pass = holdPass ? held : livePass;
  const passThread = pass && threads.find(t => t.changes.some(c => c.id === pass.id));
  const passFocused = !!firstCuts?.size || (!!passThread && passThread.id === focusThread?.id);
  const threadTimeline = useThreadTimeline(current.id, head, focusThread, firstCuts, passFocused);
  const chooseEdit = useRef(threadTimeline.choose);
  chooseEdit.current = threadTimeline.choose;
  useEffect(() => {
    if (!focus?.changeId || threadTimeline.threadId !== focus.threadId || threadTimeline.loading) return;
    // A rejected edit's row opens it too: it is looked for after the edits that are in the video.
    const edit = focus.spot !== undefined
      ? [...threadTimeline.edits, ...threadTimeline.rejected].find(e => matchesEdit(e, { changeId: focus.changeId!, spot: focus.spot! }))
      : threadTimeline.edits.find(e => belongsTo(e, { id: focus.changeId } as Change));
    if (edit) { chooseEdit.current(edit, "chat", focus.single, focus.paused); setAimAgain(n => n + 1); }
    setFocus({ threadId: focus.threadId });
  }, [focus, threadTimeline.edits, threadTimeline.rejected, threadTimeline.loading, threadTimeline.threadId]);

  // One cut of the pass is being revised. Its other calls stay open; the revision carries them.
  const revision = pass && passRevision(pass, tasks);
  const cutReview = useCutReview(pass?.id);
  const suggestion = played !== pass ? played : undefined;
  const suggestionThread = suggestion && threads.find(t => t.changes.some(c => c.id === suggestion.id));
  const viewed = useMemo(() => suggestion && appliedReviewChange(suggestion), [suggestion]);
  const [side, setSide] = useState<"before" | "after">("after");
  // A suggestion can change several places. The player is on one of them at a time, starting with the first.
  const [place, setPlace] = useState(0);
  useEffect(() => { setSide("after"); setPlace(0); }, [reviewId]);
  const { places, shownPlace, savedBefore: suggestionAsReviewed, draftVersion, draft, draftFailed, retryDraft } =
    useSuggestionPreview(current.id, viewed, side, place, head, timeline, fps);
  // The editor's presses on a suggestion's line in the chat, counted: each plays it. A card that comes back by itself,
  // after an apply the engine refused, comes back paused.
  const [reviewPlays, setReviewPlays] = useState(0);
  const closeReview = () => { clearSpotlight(); setQuestionSpot(undefined); player.pause(); setReviewId(undefined); setListening(undefined); };
  // What the editor is on now: the change whose call or suggestion is open, or something that is no change waiting on
  // them (`other`): an applied edit's card, a clip from Media.
  const onScreen = useRef<{ other: boolean; change?: string }>({ other: false });
  // The passes already applied, or set to go in, without the editor pressing anything: each is tried once.
  const autoApplied = useRef(new Set<string>());

  // Why a call or the pass didn't go through reads with the pass; why the suggestion didn't, on its card.
  const [decideError, setDecideError] = useState("");
  const [stripError, setStripError] = useState("");
  // Keep or Cut for each staged cut. Undecided ones follow Scarlet: once it has assessed the pass,
  // footage stays unless it said cut. Without assessments every proposed cut applies.
  const { unsaved, choicesOf, applyWhenDone, saveChoices: persistChoices } = usePassChoices(setDecideError);
  // A pass interrupted when Scarlet quit carries on under a new task. One with a cut revised belongs to that revision's
  // task, which leads back to the run that staged it: that run says whether the pass is still being worked on or
  // stopped early, and it is the request that holds the place above the message box.
  const passTask = pass && lastAttempt(stagingTask(pass, changes, tasks), tasks);
  // The request that made this version of the pass. For a pass with a cut revised that is the revision, which checks
  // its new cut after staging it and says what it found. Until it ends the pass is still Scarlet's: the last call
  // schedules it, and the engine applies it when that request finishes or asks the editor about the cut instead
  // (2026-11-09: the last call applied the pass over a revision still at work, and its verdict was refused as stale).
  const passMaker = pass && lastAttempt(tasks.find(t => t.id === pass.taskId), tasks);
  const passRunning = (!!passTask && runIsActive(passTask)) || (!!passMaker && runIsActive(passMaker));
  // A pass whose run is over, finished or stopped early, left the staged cuts it never checked to the editor. One still
  // running, or carrying on, will check them.
  const passOver = passTask?.state === "done" || passTask?.state === "failed" || passTask?.state === "cancelled";
  const saveChoices = (change: Change, calls: Record<number, CutChoice>, apply?: boolean) => persistChoices(change, calls, passRunning, apply);
  // Revising one cut replaces the pass. Calls already made on its other cuts carry over.
  useEffect(() => {
    const task = pass && !pass.cutChoices?.length && !unsaved[pass.id] ? tasks.find(t => t.id === pass.taskId) : undefined;
    const { changeId: from, cutIndex } = task?.kind === "revise" ? task.context : {};
    const previous = from && changes.find(c => c.id === from);
    if (!pass || !previous || cutIndex === undefined) return;
    const { [cutIndex]: _revised, ...kept } = choicesOf(previous);
    if (Object.keys(kept).length) void saveChoices(pass, kept);
  }, [pass?.id, tasks]); // eslint-disable-line react-hooks/exhaustive-deps
  const carrying = useMemo(() => {
    const versions = new Set(carryingVersions(pass, passThread?.changes ?? [], changes));
    for (const { range } of pendingRequests) {
      if (range.version && range.version !== "head" && range.version !== timeline?.version) versions.add(range.version);
    }
    if (pendingRequests.length) {
      const activeRuns = new Set(tasks.filter(t => t.state === "claimed" || t.state === "running" || t.state === "waiting_for_user").map(t => t.resumeRootId ?? t.id));
      for (const task of tasks) {
        if (!activeRuns.has(task.resumeRootId ?? task.id)) continue;
        for (const id of task.changeIds ?? []) {
          const v = changes.find(c => c.id === id)?.toVersion;
          if (v && v !== "head" && v !== timeline?.version) versions.add(v);
        }
      }
      for (const change of changes) {
        if (!change.taskId || !change.toVersion || change.toVersion === timeline?.version) continue;
        const maker = tasks.find(t => t.id === change.taskId);
        if (maker && activeRuns.has(maker.resumeRootId ?? maker.id)) versions.add(change.toVersion);
      }
    }
    return [...versions];
  }, [pass, passThread, changes, pendingRequests, tasks, timeline?.version]);
  const footage = useCarryingFootage(current.id, timeline, carrying, fps);
  const queueMapSpot = useMemo(
    () => mapSpotAcrossTimelines(v => v === timeline?.version ? timeline : footage.at(v), fps),
    [timeline, footage, fps],
  );
  // Tasks retain the clock they were submitted on. A concurrent edit can move or remove that footage.
  const pendingSpotTasks = useMemo(() => {
    const maps = new Map<string, ReturnType<typeof makeTimeMap>>();
    return pendingRequests.map(({ task, range: original }) => {
      const { version } = original;
      if (!version || version === "head" || version === timeline?.version) return { task, original, range: original };
      const from = footage.at(version);
      if (!from || !timeline) return { task, original, range: undefined };
      const map = maps.get(version) ?? makeTimeMap(from, timeline, fps);
      maps.set(version, map);
      const start = map(original.start, "right") ?? map(original.start, "left");
      const end = original.start === original.end ? start : map(original.end, "left") ?? map(original.end, "right");
      const range = start !== null && end !== null && start <= end ? { start, end } : undefined;
      return { task, original, range };
    });
  }, [pendingRequests, timeline, footage, fps]);
  const activePendingSpot = useMemo(() => {
    if (!selectedPendingSpot) return undefined;
    const match = pendingSpotTasks.find(item => item.task.id === selectedPendingSpot.taskId
      || (item.task.resumeRootId && item.task.resumeRootId === selectedPendingSpot.taskId));
    return match?.range ? { task: match.task, range: match.range, keepView: selectedPendingSpot.keepView, openCount: selectedPendingSpot.openCount } : undefined;
  }, [selectedPendingSpot, pendingSpotTasks]);
  const passIndex = (task: Task) => pass && callNow(pass, revisionCut(task), passThread?.changes ?? [], changes, tasks, footage);
  const revisingIndex = revision && passIndex(revision);
  // A scoped revision can save the same cut several times before it finishes. Show the version the editor sent
  // back through those saves, including after reloading the project. Calls on its siblings use the live proposal.
  const revisionInput = useMemo(() => {
    if (!pass || !passThread || !passMaker || !runIsActive(passMaker) || passMaker.context.cutIndex === undefined) return;
    const named = changes.find(c => c.id === passMaker.context.changeId);
    if (!named || named.id === pass.id) return;
    const previous = revisedFrom(pass, passMaker, passThread.changes).previous ?? named;
    const namedOrder = named.cutAssessments?.find(a => a.index === passMaker.context.cutIndex)?.askOrder;
    const current = namedOrder && pass.cutAssessments?.find(a => a.askOrder === namedOrder);
    const index = callNow(previous, passMaker.context, passThread.changes, changes, tasks, footage);
    const activeIndex = current ? current.index : passIndex(passMaker) ?? index;
    if (index === undefined || activeIndex === undefined) return;
    const cuts = stagedCuts(previous).map(removed => ({ removed }));
    const call = reviewCalls(previous, cuts, passOver).find(c => c.index === index);
    if (call) return { call, index: activeIndex, previous };
  }, [passMaker, pass, passThread, changes, tasks, passOver, footage]); // eslint-disable-line react-hooks/exhaustive-deps
  // A revision sent while the pass still runs can't replace it yet, so it waits in the queue as a request about one cut.
  // That call waits on Scarlet now, not on the editor, just like the cut being revised.
  // For each such cut, the request on it: the one Scarlet has started, else the first one waiting.
  const cutRuns = new Map<number, Task>();
  if (pass) for (const t of tasks) {
    if (!runIsActive(t) || (!t.cutConflict && (t.id === pass.taskId || t.id === passTask?.id))) continue;
    const index = passIndex(t);
    if (index === undefined) continue;
    const had = cutRuns.get(index);
    if (!had || (had.state === "queued" && t.state !== "queued")) cutRuns.set(index, t);
  }
  if (revision && revisingIndex !== undefined && cutRuns.get(revisingIndex)?.state !== "running") cutRuns.set(revisingIndex, revision);
  if (revisionInput && passMaker) cutRuns.set(revisionInput.index, passMaker);
  // A pass that saves its next part, or gets one cut revised, comes back as a new proposal. The listen is on its cut
  // there from the first render, so its card stays on the page with its script, note and picker as they were. A listen
  // whose cut is gone from the pass is over.
  const listening = useMemo(() => {
    if (!listenedTo || !pass) return listenedTo;
    if (revisionInput && ((listenedTo.changeId === revisionInput.previous.id && listenedTo.index === revisionInput.call.index) ||
        (listenedTo.changeId === pass.id && listenedTo.index === revisionInput.index))) {
      return { ...listenedTo, changeId: pass.id, index: revisionInput.index, cut: revisionInput.call };
    }
    if (listenedTo.changeId === pass.id) return listenedTo;
    if (!passThread?.changes.some(c => c.id === listenedTo.changeId)) return undefined;
    // A call that was sent back and is open when its new version arrives stays open, on that version.
    const carried = carriedCall(pass, listenedTo, changes, tasks, footage) ?? revisedCall(pass, listenedTo, passThread.changes, changes, tasks, footage);
    return carried && { ...listenedTo, changeId: pass.id, ...carried };
  }, [listenedTo, pass, passThread, changes, tasks, footage, revisionInput]);
  const cutDuration = useMemo(() => timeline && timelineDuration(timeline), [timeline]);
  // The timeline zooms to the place the player is on, as it does to any edit that opens, with the suggestion's band on it.
  const placeOnScreen = places[shownPlace];
  const suggestionLine = placeOnScreen && focusAround(placeOnScreen, draft ? timelineDuration(draft) : cutDuration ?? 0, undefined, { undecided: true });
  // The version an applied cut's After plays: the one its change made, or the video as it runs now once anything
  // has changed it since. An undone cut, whose version before it is the video now, keeps its own.
  const afterOf = (made: { version: string; removed?: TimeRange[] } | undefined, before: string | undefined) =>
    made && head && made.version !== head && before !== head ? { version: head, removed: undefined } : made;
  const editPlaybackKey = (edit: ThreadEdit, after?: string, base?: string) => JSON.stringify([current.id, firstKey(edit), edit.beforeCut?.version, after,
    edit.beforeCut?.removed.start, edit.beforeCut?.removed.end, base]);
  // The earlier version an applied cut opens on, so the cuts earlier batches made round it show too (`cutViewBase`).
  const viewBaseOf = (edit: ThreadEdit, thread: Thread | undefined, edits: readonly ThreadEdit[]) => thread && cutViewBase(edit, edits, e => {
    const made = Date.parse(cutChange(e, thread.changes)?.createdAt ?? "");
    return Number.isFinite(made) ? made : NaN;
  }, head ?? undefined);
  // Cuts are prepared and drafted on the working cut on screen: one saved under a playing listen waits with it, so the
  // listen's own version isn't thrown away and asked for again with each save.
  const shownProject = useMemo(() => head && head !== current.project.head ? { ...current.project, head } : current.project, [current.project, head]);
  const reviewContext = useMemo(() => fullRenderContext(shownProject), [shownProject]);
  const draftCache = useMemo<SingleCutDrafts>(() => new Map(),
    [reviewContext, pass?.id, pass?.toVersion, current.renderSettingsRevision]);
  const preparedCandidates = useMemo(() => new Map<string, PreparedCut>(), [draftCache]);
  const {
    returningCall, review, liveReview, passRemovals, listenRemovals, callSiblings, stagedOn, toWorkingCut, placing, placeCut, placed,
    overrideForCall, cutOverride, rechecking, conflict, answeringCut, versionBefore, callPlaybackKey, beforeVersion, preparedCall, savedBefore,
    callTimeline, callDuration, pinnedCallVersion, versionAfter, savedAfter, needsSingleCut, single, heard, audition, listenJoined,
    listedPassEdits, rejectedPassEdits, locatedPassEdits, callView, visit, viewAudition, viewJoined, playedAudition, callViewNow,
    listenCache, openingJoin, listenSide, hearGapInCall, listenFrom,
  } = useCallListen({ current, pass, passThread, revisionInput, listening, setListening, cutReview, cutRuns, head, timeline, fps,
    focusThread, threadTimeline, draftCache, preparedCandidates, quietOpen });
  const beforeAt = side === "before" && (!draftVersion || draft) ? places[shownPlace]?.start : undefined;
  useLayoutEffect(() => { if (beforeAt !== undefined) player.seek(Math.max(0, beforeAt - 1), true); }, [beforeAt, draftVersion, head, suggestion?.id]);

  const hasCut = !!head && !!cutDuration;
  const workingCache = useMonitorCache(current.project, media, hasCut && timeline?.version === head ? timeline : undefined, {
    version: hasCut && timeline?.version === head ? timeline.version : undefined,
    automatic: true, settingsRevision: current.renderSettingsRevision,
  });
  // A clip chosen in Media plays here. Before there is a cut, show the footage that came in.
  const [sourceChoice, setSourceChoice] = useState(() => ({
    id: expandGrid || search.has("open") ? "" : search.get("resumeSource") ?? "",
    play: false,
  }));
  // Playing a clip from Media starts it once. It isn't a standing order: once the clip plays, a pause holds when its
  // saved file takes over from the stream, and when Media or Export opens and closes over it.
  useEffect(() => {
    if (!sourceChoice.play) return;
    return usePlayerStore.subscribe((now, was) => { if (now.playing && !was.playing) setSourceChoice(c => c.play ? { ...c, play: false } : c); });
  }, [sourceChoice.play]);
  const previewable = media.filter(canPreviewMedia);
  const chosenSource = previewable.find(m => m.id === sourceChoice.id);
  const uneditedSource = hasCut ? undefined : previewable.find(m => m.kind === "video" && m.status !== "failed") ?? previewable[0];
  const source = draftVersion ? undefined : chosenSource ?? uneditedSource;
  // A project's first version is the video that loaded in it, so Versions is there from then on, before any edit, and
  // over the footage shown before there is a cut. A clip chosen in Media isn't a version.
  const videoLoaded = media.some(m => m.kind === "video" && (m.status ?? "ready") === "ready");
  const versionsShown = (!source || source !== chosenSource) && (!!current.project.head || videoLoaded);
  const [transcript, setTranscript] = useState(() => !expandGrid && search.get("transcript") === "1");
  const [menuError, setMenuError] = useState("");
  const menuSays = toLearn > 0 ? `${plural(toLearn, "rule")} to review in Learnings` : "";
  // A clip from Media and the cut each keep their own place: the clip opens at its start, not at the cut's time on
  // it, and going back returns the cut to where it was left.
  const cutPlace = useRef<number>(chosenSource && Number.isFinite(Number(search.get("t"))) ? Math.max(0, Number(search.get("t"))) : undefined);
  function previewSource(id: string, play: boolean) {
    clearSpotlight();
    setQuestionSpot(undefined);
    player.pause();
    // With an applied cut open the player is on the version before it, and its time isn't one on the working cut.
    // The place to come back to is that cut's join, where closing it goes.
    if (!chosenSource) cutPlace.current = cutKey ? shownAt : usePlayerStore.getState().time;
    usePlayerStore.getState().setTime(0);
    setReviewId(undefined);
    setListening(undefined);
    setSelectedPendingSpot(undefined);
    threadTimeline.clear();
    setSourceChoice({ id, play });
    setPanel(null);
    if (source?.id === id) {
      player.seek(0);
      if (play) player.play();
    }
  }
  const backToVideo = () => {
    player.pause();
    if (chosenSource) {
      // The first raw clip can be playing on both sides. No new file will open to restore its saved position.
      const time = cutPlace.current ?? 0;
      if (chosenSource === uneditedSource) player.seek(time, true);
      else usePlayerStore.getState().setTime(time);
    }
    cutPlace.current = undefined;
    setSourceChoice({ id: "", play: false });
  };
  // Notes mode: a raw file the editor picked is on the player, and what they write or say is saved as a
  // note on it for Scarlet to read when they ask for an edit. A file is opened from Media, and its heading names it.
  const notesMode = !!chosenSource && source === chosenSource;
  const fileNotes = useMemo(() => notesByFile(current.notes), [current.notes]);
  // The tag's × sends the message being written as an edit instead, until it is sent or another file is picked.
  const noteDraft = notesMode ? "note/" + chosenSource.id : undefined;
  const editInstead = useUiStore(s => notesMode && s.noteAsEdit);
  const noteAsEdit = chosenSource && typeof editInstead === "string"
    ? fileNotes.get(chosenSource.id)?.find(note => note.id === editInstead) : editInstead === true;
  const [noteSaved, setNoteSaved] = useState<NoteNoticeState>();
  // Saving a note can finish after another file has opened, even after leaving and returning to this file.
  const noteSession = useMemo(() => ({ open: false }), [current.id, activeBranch, chosenSource?.id, notesMode]);
  useLayoutEffect(() => {
    noteSession.open = true;
    setNoteSaved(undefined);
    return () => { noteSession.open = false; };
  }, [noteSession]);

  // Reply and Answer aim the box at one request. Sending clears it. Scarlet's own work in that request doesn't:
  // a run that resumes or asks a question while the editor types leaves their message aimed where it was.
  const [replyTo, setReplyTo] = useState<string>();
  const [replyQuestion, setReplyQuestion] = useState<Task>();
  const replyThread = threads.find(t => t.id === replyTo);
  const conversation = notesMode ? undefined : conversations.active;
  const pendingQuestion = conversation?.question;
  const followUpDraft = conversation && (conversations.focus?.draft ?? "conversation/" + conversation.id);
  // Do not let a new question claim a follow-up already being typed or dictated.
  const writingFollowUp = useUiStore(s => !!followUpDraft && s.draftOwner === JSON.stringify([current.id, followUpDraft])
    && (!!s.agentDraft.trim() || s.speaking));
  const conversationQuestion = writingFollowUp ? undefined : pendingQuestion;
  useLayoutEffect(() => {
    if (notesMode) conversations.select(undefined);
  }, [notesMode, conversations.select]);
  // A thread follow-up and a revision of an edit in that thread are separate drafts.
  // Use the normal draft store so switching, closing, and reopening all restore the right words.
  // A request can ask several questions. Only restore an answer to that exact question.
  // The server can fill in the time after the question first appears. Keep the
  // same draft then, but distinguish a later repeat of the very same wording.
  const lastAnswer = useRef<{ task: Task; key: string } | undefined>(undefined);
  const previous = lastAnswer.current;
  const answerDraft = pendingQuestion && (previous && sameWaitingQuestion(previous.task, pendingQuestion)
    ? previous.key : JSON.stringify(["answer", pendingQuestion.id, pendingQuestion.questionAt, pendingQuestion.question]));
  useLayoutEffect(() => {
    if (pendingQuestion && answerDraft) lastAnswer.current = { task: pendingQuestion, key: answerDraft };
    else if (conversation) lastAnswer.current = undefined;
  }, [pendingQuestion, answerDraft, conversation]);
  // An unfinished note stays with its raw file. It must never reopen as a request or an answer.
  const draftThread = noteDraft ?? (conversationQuestion ? answerDraft : followUpDraft ?? replyTo);
  function closeConversation() {
    if (!conversation || useUiStore.getState().speaking) return;
    setRewording(undefined);
    useUiStore.setState({ composerFocus: 0 });
    openDraft(current.id, replyTo);
    conversations.select(undefined);
  }
  function openConversation(id: string, row?: UnifiedRailRow) {
    if (useUiStore.getState().speaking) return;
    if (conversation?.id === id) return closeConversation();
    setRewording(undefined);
    conversations.select(id, row);
  }
  const replyGone = !!replyTo && !replyThread;
  // Words chosen in the transcript that just took the box off a call to start a new edit: they are the message's, even
  // before anything is typed, so the move they made doesn't take them off again.
  const askedWords = useRef<AgentContext | undefined>(undefined);
  // Words chosen in the passage of the call that's open, which the box is aimed at as that call's revision.
  const wordsInCall = useRef<AgentContext | undefined>(undefined);
  // The box may already have moved on to another request by the time this runs: only an aim still on the missing one goes.
  useEffect(() => {
    if (!replyGone) return;
    setReplyTo(aimed => aimed === replyTo ? undefined : aimed);
    setReplyQuestion(undefined);
  }, [replyGone]); // eslint-disable-line react-hooks/exhaustive-deps
  useLayoutEffect(() => {
    openDraft(current.id, draftThread);
    if (conversation) return;
    // A point picked on the timeline, or words chosen in the transcript, are for the message written then. An empty
    // box doesn't come back still aimed at them.
    const box = useUiStore.getState();
    const aimed = box.agentContext;
    const asked = askedWords.current;
    askedWords.current = undefined;
    if (!replyTo && !box.agentDraft.trim() && aimed && aimed !== "whole" && !aimed.changeId && !aimed.markedRange && aimed !== asked) box.setAgentContext(null);
  }, [current.id, draftThread, openDraft]);
  // What the next message revises: one cut, one edit, or the whole request. Shown above the box.
  const [targetLabel, setTargetLabel] = useState<string>();
  const agentContext = useUiStore(s => replyTo ? s.agentContext : undefined);
  useEffect(() => { if (!replyTo) setTargetLabel(undefined); }, [replyTo]);
  // Each time the editor aims the box. A message that lands clears the aim it was sent under, never one made since.
  // Every aim renders the page, also one that changes nothing else, so the box always holds the count it is sent under.
  const aims = useRef(0);
  const [, renderForAim] = useState(0);
  const countAim = () => renderForAim(++aims.current);
  // Whether the box's aim was made for a cut, an edit or a suggestion that was open. Such an aim goes when that closes.
  // One the editor made on a whole request (the whole pass, an answer) stays until the chat moves on.
  const aimForItem = useRef(false);
  const itemIsOpen = useRef(false);
  /** The aim Backspace or the tag's × just took off the box, which ⌘Z puts back. */
  const tagTakenOff = useRef<{ aim: number; restore(): void }>(undefined);
  /**
   * The open cut, edit, or waiting question whose bar the editor explicitly dismissed (× or Backspace).
   * Sending a new edit or background updates on that same open item won't put the bar back until the
   * editor picks another revision, clicks this one again, or presses Revise / Answer / ⌘Z.
   */
  const dismissedAim = useRef<string | undefined>(undefined);
  /** Aim the message box at one cut, one edit or a whole proposal of a request, as the editor asked. */
  function aimAt(thread: Thread, target: AgentContext, label: string) {
    closeConversation();
    dismissedAim.current = undefined;
    aimForItem.current = itemIsOpen.current;
    countAim();
    openDraft(current.id, thread.id);
    setReplyTo(thread.id);
    setReplyQuestion(undefined);
    setTargetLabel(label);
    useUiStore.getState().setAgentContext(target);
  }
  function startRevision(thread: Thread, target: AgentContext, label: string) {
    // A message being spoken is in the box until it is out. Aiming the box builds it again, which would drop the
    // recording without a word: Revise waits, as the tag's × does.
    if (useUiStore.getState().speaking) return;
    player.pause(true);
    aimAt(thread, target, label);
    useUiStore.getState().focusComposer();
  }
  /**
   * What a revision of one staged cut is aimed at, and how the line above the box names it. The aim is on the pass's
   * version, where the cut is staged. The line names the cut by its time on the working cut, as the label on the video
   * and its dot do.
   */
  const cutTarget = (change: Change, index: number, cut: TimeRange) => {
    const override = change.cutEdits?.find(c => c.index === index);
    if (override) cut = override.range;
    const target: AgentContext = { changeId: change.id, version: override?.version ?? change.fromVersion, time: cut.start, end: cut.end, clipIds: [], cutIndex: index,
      label: `Cut at ${clockLabel(cut.start)}` };
    return { target, label: `the cut at ${clockLabel((override ? cut : placeCut(cut) ?? cut).start)}` };
  };
  const conversationTarget = useMemo(() => {
    const focus = conversations.focus;
    if (!focus || conversationQuestion) return;
    const { edit, edits, row } = focus;
    if (edit) return editReplyTarget(edit, head, edits.length > 1 ? edits : undefined);
    const cut = row.conversationCut;
    const change = cut && focus.thread.changes.find(c => c.id === cut.changeId);
    if (!cut || !change) return;
    const range = stagedCuts(change)[cut.index];
    if (range) return cutTarget(change, cut.index, range).target;
  }, [conversations.focus, conversationQuestion, head]);
  /** Revise is about what's in the player: the suggestion on its card, else the call that's open. */
  function reviseReview() {
    if (suggestion) {
      const range = viewed?.ranges[shownPlace];
      if (suggestionThread) startRevision(suggestionThread, { changeId: suggestion.id, version: viewed?.toVersion ?? suggestion.toVersion, time: range?.start ?? 0, end: range?.end,
        clipIds: [], label: "Suggestion" }, "this suggestion");
      return;
    }
    if (!pass || !passThread) return;
    if (listening?.changeId === pass.id) {
      const { target, label } = cutTarget(pass, listening.index, listening.cut);
      return startRevision(passThread, target, label);
    }
    startRevision(passThread, { changeId: pass.id, version: pass.fromVersion, time: 0, clipIds: [], label: "Whole pass" }, "the whole dialogue pass");
  }
  // When the pass comes back as a new proposal, a revision the message box is aimed at stays on its cut too, so Revise
  // still means that cut. The listen's own state catches up with where the card already is, or ends.
  useLayoutEffect(() => {
    const ui = useUiStore.getState();
    const aimed = ui.agentContext && ui.agentContext !== "whole" ? ui.agentContext : undefined;
    const index = pass && aimed && aimed.changeId !== pass.id ? callNow(pass, aimed, passThread?.changes ?? [], changes, tasks, footage) : undefined;
    const cut = pass && index !== undefined ? stagedCuts(pass)[index] : undefined;
    if (pass && aimed && index !== undefined && index !== revisionInput?.index && cut) {
      const { target: cutAim, label } = cutTarget(pass, index, cut);
      // Words chosen in the cut's passage still say where the editor was looking: only the cut they're about moves.
      const words = aimed === wordsInCall.current;
      const moved = words ? { ...cutAim, version: aimed.version, time: aimed.time, end: aimed.end, clipIds: aimed.clipIds, label: aimed.label } : cutAim;
      const target = aimed.markedRange ? { ...moved, markedRange: aimed.markedRange } : moved;
      if (words) wordsInCall.current = target;
      ui.setAgentContext(target, aimed);
      setTargetLabel(shown => shown && label);
    }
    if (!listenedTo || listenedTo.changeId === pass?.id || returningCall) return;
    if (pass && listening) return setListening(listening);
    player.pause();
    setListening(undefined);
  }, [pass?.id, revisionInput?.index]); // eslint-disable-line react-hooks/exhaustive-deps

  // The proposal being applied, by id: the pass or the suggestion on its card. One applies at a time, and only its
  // own card says Applying… and waits for it to land.
  const [deciding, setDeciding] = useState<string>();
  useEffect(() => { setDecideError(""); }, [pass?.id]);
  useEffect(() => { setStripError(""); }, [suggestion?.id]);
  /**
   * Approve or skip the call that's playing, then move on to the next row still waiting in Needs review, a call or a
   * flagged edit. The last call applies the pass, with Scarlet's picks for the rest, or schedules it for when Scarlet
   * finishes checking.
   */
  async function decideCut(choice: CutChoice) {
    if (!pass || !listening || listening.changeId !== pass.id || deciding) return;
    const was = choicesOf(pass)[listening.index];
    const decidedNow = { ...choicesOf(pass), [listening.index]: choice };
    // ⌘Z takes this call back: it waits on the editor again, or is decided as it was before this press changed it.
    const isKeep = choice === approves(allCalls.find(a => a.index === listening.index));
    if (was !== choice) recordUndo({ kind: "call", word: isKeep ? "Keep" : "Reject",
      projectId: current.id, branch: activeBranch, branchId: current.project.branchId, changeId: pass.id, index: listening.index, ...(was && { was }) });
    // A and S reach the log as a bare key: this says which call it decided and how many still wait.
    appLog("action", isKeep ? "approve-call" : "skip-call", { change: pass.id, cut: listening.index, at: listening.cut.start, left: remainingCalls.length });
    player.pause();
    if (!isKeep) {
      // Rejecting a staged cut closes the card and leaves the editor at that spot (matching applied-edit Reject).
      setListening(undefined);
      if (remainingCalls.length > 0) return void saveChoices(pass, decidedNow);
      if (revision || queuedCuts.size) return void saveChoices(pass, decidedNow);
      if (passRunning) return void saveChoices(pass, decidedNow, true);
      await approveReview(pass, decidedNow, false);
      return;
    }
    // Keeping goes on down Needs review's waiting rows, closing once none remain.
    const view = rail.view();
    const currentCallRow = passThread ? view.findForCall(passThread.id, listening.index) : undefined;
    const waits = view.sections.you.filter(r => isSteppableRailRow(r) && (r.needs || r.asks));
    const nextRow = nextRowAfter(waits, currentCallRow, listedAt.get(listening.index) ?? listening.cut.start);
    const nextSamePassCall = nextRow?.isCall && nextRow.threadId === passThread?.id && nextRow.callIndex !== undefined
      ? allCalls.find(a => a.index === nextRow.callIndex) : undefined;
    if (nextSamePassCall) {
      setListening({ changeId: pass.id, index: nextSamePassCall.index, cut: { start: nextSamePassCall.start, end: nextSamePassCall.end }, side: "after", take: 0, key: `${pass.id}/${nextSamePassCall.index}` });
      return void saveChoices(pass, decidedNow);
    }
    if (nextRow) nextRow.open?.();
    else setListening(undefined);
    if (remainingCalls.length > 0) return void saveChoices(pass, decidedNow);
    if (revision || queuedCuts.size) return void saveChoices(pass, decidedNow);
    if (passRunning) return void saveChoices(pass, decidedNow, true);
    await approveReview(pass, decidedNow, !!nextRow);
  }
  /**
   * Apply one proposal: the pass, with the editor's calls and Scarlet's picks for the rest, or the suggestion on its card.
   * `movedOn`: the editor is on an edit by the time the pass applies, which then stays open and goes on playing.
   */
  async function approveReview(change: Change | undefined, choices?: Record<number, CutChoice>, movedOn = false) {
    if (!change || deciding) return;
    const calls = change.id === pass?.id ? pass : undefined;
    const say = calls ? setDecideError : setStripError;
    // Without the pass's cut list nothing would be restored, so every cut would apply, skipped ones included.
    if (calls && cutReview.review === undefined) {
      // The editor's last call is saved all the same. Once the list is in, the pass goes in by itself (`autoApply`).
      if (choices) {
        void saveChoices(calls, choices);
        if (!cutReview.error) return;
      }
      setDecideError(cutReview.error ? `Couldn’t load this pass’s cuts: ${cutReview.error}` : "Still loading this pass’s cuts. Try again in a moment.");
      // One failed load would otherwise answer every Apply until the project was reopened.
      if (cutReview.error) cutReview.retry();
      return;
    }
    // Once applied by hand or by the last call, the pass isn't applied again by itself, nor is the part it became.
    autoApplied.current.add(`${change.id}:apply`);
    setDeciding(change.id);
    say("");
    try {
      const saved = calls && choices ? await saveChoices(calls, choices) : undefined;
      if (choices && saved?.state !== "ready") return;
      const target = saved ?? change;
      const applied = target.id;
      let restored: number[] | undefined;
      if (calls) {
        const review = target.id === calls.id ? cutReview.review : (await api.cutReview(target.id)).review;
        if (!review) return;
        const project = useProjectStore.getState().current;
        const live = project?.changes.find(c => c.id === target.id);
        if (!project || !live || (saved && live.state !== "ready")) return;
        const decided = saved ? savedChoices(live) : choicesOf(live);
        if (saved) {
          const original = lastAttempt(stagingTask(live, project.changes, project.tasks), project.tasks);
          const maker = lastAttempt(project.tasks.find(t => t.id === live.taskId), project.tasks);
          const over = live.id !== calls.id || original?.state === "done" || original?.state === "cancelled" || original?.state === "failed";
          if ((original && runIsActive(original)) || (maker && runIsActive(maker)) || reviewCalls(live, review.cuts, over).some(c => !decided[c.index])) return;
          const thread = buildThreads(project).find(t => t.changes.some(c => c.id === live.id));
          if (!thread || openPass(thread, project.tasks)?.id !== live.id || project.tasks.some(t => runIsActive(t) &&
              callNow(live, revisionCut(t), thread.changes, project.changes, project.tasks, footage) !== undefined)) return;
        }
        const verdicts = new Map<number, CutAssessment["verdict"]>();
        for (const assessment of live.cutAssessments ?? []) {
          if (!verdicts.has(assessment.index)) verdicts.set(assessment.index, assessment.verdict);
        }
        restored = [];
        for (let i = 0; i < review.cuts.length; i++) {
          const keep = decided[i] ? decided[i] === "keep" : verdicts.size > 0 && verdicts.get(i) !== "cut";
          if (keep) restored.push(i);
        }
      }
      autoApplied.current.add(`${applied}:apply`);
      const result = await approve(applied, undefined, restored);
      if (calls && result?.outcome === "sent_back") return;
      // A suggestion the video had moved on from is sent back: it is with Scarlet again, and its request says so in
      // the chat, so nothing is said here.
      if (result?.outcome === "conflict") throw new Error("The video changed while this was waiting. Scarlet is redoing it on the video as it is now.");
      // By the time it lands the editor may be on something else. A call, an edit, another suggestion or a clip from
      // Media they opened meanwhile isn't the change that was applied: the landing neither closes nor pauses it. A pass
      // applied with none of its calls open has nothing on screen that names it, and closes as the change applied.
      const { other, change: shown } = onScreen.current;
      if (!movedOn && !other && (shown ?? applied) === applied) closeReview();
      // Left as it is, what's on screen still isn't the applied suggestion's card: that one doesn't come back by itself.
      else setReviewId(id => id === applied ? undefined : id);
    } catch (e) {
      say(errorMessage(e));
    } finally {
      setDeciding(undefined);
    }
  }

  // The latest request's markers are asked for as the project opens. If that failed, opening one of its edits asks again.
  const reloadFailedMarkers = (thread: Thread) => { if (thread.id === threadTimeline.threadId && threadTimeline.error) threadTimeline.retry(); };
  const showing = !suggestion && !listening && threadTimeline.threadId === focus?.threadId ? threadTimeline.selected : undefined;
  onScreen.current = { other: !!showing || !!chosenSource, change: listening?.changeId ?? reviewId };
  // An applied cut's side, and whose words are open under the card. `at` starts the listen somewhere other than its
  // top. `visit` is footage another cut in this pass took out, which a click on the timeline went to Before to hear.
  const [cutSide, setCutSide] = useState<AppliedCutSide>();
  const [scriptFor, setScriptFor] = useState<string>();
  // Before, and a cut's open words, belong to one visit: the next cut opens unlit and folded, and so does this one
  // when the editor opens it again. A card that only reloads under them, as when a new working cut lands, keeps both.
  const startVisit = () => { setCutSide(undefined); setScriptFor(undefined); };
  function listenCall(change: Change, a: CutAssessment) {
    const paused = openingPaused.current;
    clearSpotlightIfOutside(passThread ? rail.view().findForCall(passThread.id, a.index) : undefined);
    setQuestionSpot(undefined);
    setAutoClearWorking(undefined);
    // The same call opened again while it's open keeps its words where they are.
    if (listening?.changeId !== change.id || listening.index !== a.index) startVisit();
    setSourceChoice({ id: "", play: false });
    setReviewId(undefined);
    setSelectedPendingSpot(undefined);
    threadTimeline.clear();
    player.pause();
    const prior = revisionInput?.index === a.index && pass?.id === change.id ? revisionInput : undefined;
    setListening(prev => {
      // Opened again while it's open, it plays from the top as the video runs: Before is unlit until chosen again.
      const same = prev?.changeId === change.id && prev.index === a.index;
      return { changeId: prior?.previous.id ?? change.id, index: prior?.call.index ?? a.index, cut: { start: a.start, end: a.end }, side: "after", take: (prev?.take ?? 0) + 1,
        key: same ? prev.key : `${change.id}/${a.index}`, ...paused && { paused: true } };
    });
    setAimAgain(n => n + 1);
  }
  /** Opening an edit takes whatever else had the player: a call, a suggestion, a clip from Media, the last visit's side and words. */
  function leaveForEdit() {
    setQuestionSpot(undefined);
    startVisit();
    player.pause();
    setSourceChoice({ id: "", play: false });
    setReviewId(undefined);
    setListening(undefined);
    setSelectedPendingSpot(undefined);
  }
  function playChange(thread: Thread, change: Change) {
    clearSpotlight();
    setAutoClearWorking(undefined);
    // The request's line pressed again while its edit is open plays that edit again as its row does: on the side it
    // was on, with its words left open. The message box is aimed at it again, as on any press of the line.
    const first = thread.id === focus?.threadId ? threadTimeline.edits.find(e => belongsTo(e, change)) : undefined;
    if (first && showing && matchesEdit(showing, first)) { openEdit(thread, first); setAimAgain(n => n + 1); return; }
    leaveForEdit();
    if (thread.id === focus?.threadId && !threadTimeline.loading) {
      const edit = threadTimeline.edits.find(e => belongsTo(e, change));
      if (edit) { threadTimeline.choose(edit, "chat"); setAimAgain(n => n + 1); return; }
    }
    reloadFailedMarkers(thread);
    if (thread.id !== focus?.threadId) wentSince.current = newest;
    setFocus({ threadId: thread.id, changeId: change.id });
  }
  function playEdit(edit: ThreadEdit, single?: boolean) {
    const paused = openingPaused.current;
    clearSpotlightIfOutside(focusThread ? rail.view().findForEdit(focusThread.id, edit) : undefined);
    setAutoClearWorking(undefined);
    leaveForEdit();
    threadTimeline.choose(edit, "chat", single, paused);
    setAimAgain(n => n + 1);
  }
  function openEdit(thread: Thread, ref: EditRef, from?: string, single?: boolean) {
    setBarTarget(undefined);
    const paused = openingPaused.current;
    const railRow = rail.view().findForEdit(thread.id, ref);
    clearSpotlightIfOutside(railRow);
    setAutoClearWorking(undefined);
    // The edit that's open, pressed again, plays again from the top: its card and the timeline's zoom stay. A cut
    // starts over as the video runs, unlit; any other edit keeps its side. Esc is what closes it. A cut plays under
    // this view's own listen; any other edit under the player's. A moment's main edit picked on its own from under
    // the moment's row, or the moment picked again from its row, is opened anew.
    const sameWay = threadTimeline.single === !!single;
    if (showing && !threadTimeline.leaving && matchesEdit(showing, ref) && thread.id === focus?.threadId && sameWay) {
      if (railRow) {
        const sec = rail.view().display.sectionOf(railRow.key) ?? railRow.section;
        revealRailSections([sec]);
      }
      setOpenedFrom(from ? { run: from, ref: { changeId: ref.changeId, spot: ref.spot } } : undefined);
      player.pause();
      // Choosing it again takes the aim off an empty message box, so the box is aimed at the cut or edit again.
      if (cutKey) setCutSide(prev => ({ key: cutKey, side: "after", take: (prev?.key === cutKey ? prev.take : 0) + 1, ...paused && { paused: true } }));
      else threadTimeline.choose(showing, "chat", undefined, paused);
      setAimAgain(n => n + 1);
      return;
    }
    setOpenedFrom(from ? { run: from, ref: { changeId: ref.changeId, spot: ref.spot } } : undefined);
    if (threadTimeline.leaving) threadTimeline.stay();
    leaveForEdit();
    if (thread.id === focus?.threadId && !threadTimeline.loading) {
      // Only match rejected rows against the current head; right after ⌘Z restores a rejected edit, the project head
      // has already moved ahead of the last rendered rejected list, so fall through to open the restored live edit.
      const edit = threadTimeline.edits.find(e => matchesEdit(e, ref))
        ?? (useProjectStore.getState().current?.project.head === head ? threadTimeline.rejected.find(e => matchesEdit(e, ref)) : undefined);
      if (edit) { threadTimeline.choose(edit, "chat", single, paused); setAimAgain(n => n + 1); return; }
    }
    reloadFailedMarkers(thread);
    if (thread.id !== focus?.threadId) wentSince.current = newest;
    setFocus({ threadId: thread.id, changeId: ref.changeId, spot: ref.spot, ...single && { single }, ...paused && { paused: true } });
  }
  /** A decision a rule in Learnings came from, pressed there: its cut or edit opens on the timeline, or the player goes to where it was. */
  function openDecision(decision: LearningDecision) {
    const thread = decision.threadId ? threads.find(t => t.id === decision.threadId) : undefined;
    if (thread && decision.ref) return openEdit(thread, decision.ref);
    if (decision.time === undefined) return;
    stopShowing();
    seekOnWorkingCut(decision.time);
  }
  /**
   * A time on the video as it runs now, pressed while an applied cut or a call on an earlier version is open. The
   * player is still on that version until it closes, and closing it goes back to its join: the seek waits for it to
   * close, as a message's time does, and lands at that time on the video as it runs now.
   */
  const pendingWorkingSeek = useRef<number | undefined>(undefined);
  function seekOnWorkingCut(time: number) {
    if (!source && (cutKey || callView || pinnedCallVersion)) {
      pendingWorkingSeek.current = time;
      leftCut.current = undefined;
      leftCallView.current = undefined;
      return;
    }
    player.seek(time, true);
  }
  const lightMark = (time?: number, row?: HoveredReviewRow) => {
    // A row's dot is where its footage is on the version the timeline shows.
    const view = callViewNow.current;
    hoveredEdit.setState(time !== undefined && view ? view.toBase(time) ?? time : time, true);
    hoveredRow.setState(row, true);
  };
  function stopShowing() {
    clearSpotlight();
    setQuestionSpot(undefined);
    setOpenedFrom(undefined);
    player.pause();
    threadTimeline.clear();
    setListening(undefined);
    setReviewId(undefined);
    setSelectedPendingSpot(undefined);
    // The timeline goes back to every request's Needs review dots.
    setFocus(undefined);
  }
  function reviewSuggestion(change: Change) {
    clearSpotlight();
    setQuestionSpot(undefined);
    player.pause();
    setSourceChoice({ id: "", play: false });
    threadTimeline.clear();
    setListening(undefined);
    setSelectedPendingSpot(undefined);
    setReviewId(change.id);
    setReviewPlays(n => n + 1);
  }
  /** Zoom, highlight in amber, and play a section mentioned in Scarlet's question on the working cut. */
  function showQuestionRange(thread: Thread, taskId: string, range: TimeRange) {
    if (!cutDuration) return;
    const start = Math.max(0, Math.min(cutDuration, range.start));
    const end = Math.max(start, Math.min(cutDuration, range.end));
    clearSpotlight();
    setOpenedFrom(undefined);
    setSourceChoice({ id: "", play: false });
    setReviewId(undefined);
    setListening(undefined);
    setSelectedPendingSpot(undefined);
    threadTimeline.clear();
    setFocus(undefined);
    setQuestionSpot(prev => ({ taskId, threadId: thread.id, range: { start, end }, take: (prev?.take ?? 0) + 1 }));
  }
  const openContinuousBrollRef = useRef<{
    key: string;
    range: TimeRange;
    label: string;
    members: readonly { threadId: string; edit: Omit<ThreadEdit, "at"> }[];
    beforeChange?: Change;
  }>(undefined);
  function reviseChange(thread: Thread, change: Change) {
    const edit = showing && belongsTo(showing, change) ? showing : undefined;
    const target = edit && threadTimeline.selectedTarget;
    if (edit && target) {
      const broll = openContinuousBrollRef.current;
      if (broll) {
        const others = broll.members
          .filter(m => !matchesEdit(m.edit, edit))
          .map(m => ({ changeId: m.edit.changeId, spot: m.edit.spot, label: m.edit.label }));
        const fullTarget: AgentContext = {
          ...target,
          time: broll.range.start,
          end: broll.range.end,
          label: broll.label,
          ...(others.length > 0 && { momentEdits: others }),
        };
        return startRevision(thread, fullTarget, `“${broll.label}” at ${clockLabel(broll.range.start)}`);
      }
      return startRevision(thread, target, `“${edit.label}” at ${clockLabel(edit.at ?? edit.range.start)}`);
    }
    startRevision(thread, wholeEdit(change), "this whole edit");
  }
  function replyToThread(thread: Thread, questionTask?: Task) {
    // As Revise does, Answer waits for a message being spoken to go out: aiming the box now would drop it.
    if (useUiStore.getState().speaking) return;
    closeConversation();
    if (dismissedAim.current?.startsWith("ask:")) dismissedAim.current = undefined;
    const question = (questionTask && questions.find(q => q.id === questionTask.id)) ?? firstQuestionIn(thread);
    if (pass && question?.cutConflict?.range) {
      const index = passIndex(question);
      const call = allCalls.find(a => a.index === index);
      if (call) listenCall(pass, call);
    }
    aimForItem.current = false;
    countAim();
    openDraft(current.id, thread.id);
    setTargetLabel(undefined);
    setReplyTo(thread.id);
    setReplyQuestion(question);
    const ui = useUiStore.getState();
    // The answer goes to the question. A cut or an edit the box was on would make it a revision of that instead.
    ui.setAgentContext(null);
    ui.focusComposer();
  }

  const settingsOpen = useUiStore(s => s.projectSettingsOpen);
  const workspaceActive = !setupOpen && !panel && !settingsOpen;
  // A pass can stage hundreds of cuts: work out its calls and their revisions only when the pass or its tasks change.
  // Until the pass's cut list arrives, its staged cuts stand in for it. They are the same cuts, so a call on screen
  // stays there through the moment a new part or a revised cut replaces the proposal.
  const passCuts = useMemo(() => pass && cutReview.review === undefined ? stagedCuts(pass).map(removed => ({ removed })) : cutReview.review?.cuts,
    [pass, cutReview.review]);
  const allCalls = useMemo(() => pass ? reviewCalls(pass, passCuts, passOver,
    revisionInput && { ...revisionInput.call, index: revisionInput.index }) : [], [pass, passCuts, passOver, revisionInput]);
  const passEdits = passThread ? listedPassEdits : noEdits;
  // While a pass waits on the editor, its calls and the edits of its request that ask for a look go by their times:
  // each is named the same in the list, on its card and in the box's tag, as what it is and where it is, "Cut at 8:52",
  // or "Edit at 8:52" for one that took no footage out. The order they reached the editor in is kept, but never shown.
  const passRoot = pass ? (stagingTask(pass, changes, tasks) ?? tasks.find(t => t.id === pass.taskId)) : undefined;
  const { callNo, passEditNo } = usePassCallNumbers(current.id, pass, passThread, passRoot, allCalls, passEdits, passThread ? rejectedPassEdits : noEdits);
  const passEditNum = (e: Omit<ThreadEdit, "at">) => passEditNo.get(editKey(e))?.n
    ?? e.previous.map(p => passEditNo.get(editKey(p))?.n).find(n => n !== undefined);
  const revisions = useMemo(() => pass ? callRevisions(pass, tasks, changes) : undefined, [pass, tasks, changes]);
  const queuedCuts = new Set(cutRuns.keys());
  const sentBack = (index: number) => index === revisingIndex || queuedCuts.has(index);
  const asks = allCalls.filter(a => !sentBack(a.index));
  const passChoices = pass ? choicesOf(pass) : {};
  // The calls still waiting on the editor: the ones Needs review counts.
  const waiting = (a: Call) => !sentBack(a.index) && passChoices[a.index] === undefined;
  const waitingCalls = allCalls.filter(waiting);
  const remainingCalls = listening ? waitingCalls.filter(a => a.index !== listening.index) : [];
  // A call goes by its time on the working cut, where its row is in the list. A request about that cut, its card, its
  // row and its tag in the box all say "Cut at 2:47".
  const callAtTime = (about: { changeId?: string; cutIndex?: number }) => {
    if (!pass) return undefined;
    const index = callNow(pass, about, passThread?.changes ?? [], changes, tasks, footage);
    const call = index === undefined ? undefined : allCalls.find(a => a.index === index);
    return call && (listedAt.get(call.index) ?? call.start);
  };
  const cutName = (about: { changeId?: string; cutIndex?: number; editIndex?: number }) => {
    if (about.editIndex !== undefined && about.changeId) return passEditNo.get(`${about.changeId}/${about.editIndex}`)?.name;
    const at = callAtTime(about);
    // Two calls in one second are told apart to the millisecond.
    return at !== undefined ? `Cut at ${distinctClock(at, [...listedAt.values()])}` : undefined;
  };
  // Where each call goes in the list: at its time on the working cut, among the edits made there. One that isn't there
  // as it was staged goes where what is left of its footage sits, or else with the call before it, so the calls keep
  // their order. Until the pass's version is in, the calls keep the pass's own times.
  const listedAt = new Map<number, number>();
  for (const a of allCalls) {
    const override = overrideForCall(a.index);
    listedAt.set(a.index, override ? override.range.start : placing ? a.start
      : placeCut(a)?.start ?? toWorkingCut?.map(a.start, "right") ?? toWorkingCut?.map(a.end, "left") ?? [...listedAt.values()].at(-1) ?? 0);
  }
  const openPassState: OpenPass | undefined = pass && passThread ? {
    change: pass, threadId: passThread.id,
    running: passRunning, unchecked: passRunning && !allCalls.length &&
      (!pass.cutAssessments?.length || pass.cutAssessments.some(a => a.provisional)), scheduled: passRunning && applyWhenDone(pass), deciding: deciding === pass.id,
    revising: !!revision, error: decideError || pass.error || "",
    calls: allCalls.map(a => {
      const history = revisions?.get(a.index) ?? noRevisions;
      const past = revisionInput?.index === a.index ? history.slice(0, -1) : history;
      const edit = overrideForCall(a.index);
      const placed = edit?.range ?? (placing ? undefined : placeCut(a)) ?? { start: a.start, end: a.end };
      const at = edit ? (edit.version === head ? edit.range.start : undefined) : placeCut(a)?.start;
      return { index: a.index, askOrder: a.askOrder, n: callNo.get(a.index)!, start: listedAt.get(a.index)!, at, summary: a.summary || a.reason,
        reason: a.reason, range: placed, length: Math.max(0, placed.end - placed.start),
        version: past.length + 1, earlier: past.at(-1),
        tag: approves(a) === "cut" ? "Cut" : "Check",
        run: cutRuns.get(a.index),
        state: sentBack(a.index) ? "revising" : passChoices[a.index] === undefined ? "open" : passChoices[a.index] === approves(a) ? "approved" : "skipped" };
    }),
    openCall: index => { const call = allCalls.find(a => a.index === index); if (call) listenCall(pass, call); },
    apply: () => void (passRunning ? saveChoices(pass, choicesOf(pass), true) : approveReview(pass)),
  } : undefined;
  const actions: ChatActions = {
    reviewLearning(id) { setLearnFocus(id); setPanel("learnings"); },
    openExport(range) { setExportRange(range); setPanel("export"); },
    async openMix(branch) {
      if (branch === activeBranch) return;
      player.pause();
      await useProjectStore.getState().switchBranch(branch);
      setFocus(undefined);
      setSourceChoice({ id: "", play: false });
      setPanel(null);
    },
    atOnce: tasks.filter(t => isWorking(t.state) && t.kind !== "transcribe" && !isAsideTask(t)
      && !!t.context.changeId && (t.context.cutIndex !== undefined || t.context.editIndex !== undefined)).length,
    pass: openPassState,
    showing,
    showingSingle: threadTimeline.single,
    showingFrom: openedFrom && showing && matchesEdit(showing, openedFrom.ref) ? openedFrom.run : undefined,
    fitTimeline() { setFitTimeline(n => n + 1); },
    reviewingId: suggestion?.id,
    listening,
    listen: listenCall,
    play: playChange,
    playEdit,
    openEdit,
    lightMark,
    stopShowing,
    review: reviewSuggestion,
    revise: reviseChange,
    reply: replyToThread,
    cutName,
    callTime: (changeId, cutIndex) => callAtTime({ changeId, cutIndex }),
  };
  // The pass goes in once nothing is left to decide: no call waits on the editor and no cut is with Scarlet. The editor's
  // last call does this itself; this covers a pass that gets there another way, such as a run that ends with every
  // call made, or one that asked nothing. While Scarlet still checks, it is set to go in when it finishes. Each state is
  // tried once: an apply that fails says why, with Retry, instead of trying again by itself.
  const autoApply = !current.project.editingPaused && pass && passThread && pass.state === "ready" && !revision && !queuedCuts.size && !waitingCalls.length
    // It waits for the pass's cut list, and once that fails to load, tries so the reason shows, with Retry.
    && (cutReview.review !== undefined || !!cutReview.error) && !deciding && !decideError && !pass.error
    && (passRunning ? !!pass.cutAssessments?.length && asks.length > 0 && !applyWhenDone(pass) : true)
    ? `${pass.id}:${passRunning ? "schedule" : "apply"}` : undefined;
  useEffect(() => {
    if (!autoApply || !pass || autoApplied.current.has(autoApply)) return;
    autoApplied.current.add(autoApply);
    if (passRunning) void saveChoices(pass, choicesOf(pass), true);
    else void approveReview(pass);
  }, [autoApply]); // eslint-disable-line react-hooks/exhaustive-deps
  const span = (r: { start: number; end: number }) => `${clockLabel(r.start)}–${clockLabel(r.end)} · ${lengthLabel(r.end - r.start)}`;
  // Only the calls still waiting on the editor are marked, each with an amber dot. A decided call's dot goes.
  // A call's dot never shares a pill with an edit's.
  // A dot sits where the cut's footage is on the working cut. A cut that can't be placed there has no dot.
  // While a suggestion plays the timeline is the suggestion's, as it is a call's or an edit's while that is open: After
  // is on the version it proposes, where the pass's cuts sit elsewhere. The calls' dots are back when it closes.
  // The pass's calls are on the timeline whatever request it is on.
  const callsShown = !!pass && !suggestion && !source;
  const marks: TimelineDot[] = pass && !suggestion
    ? !callsShown ? [] : allCalls.flatMap(a => {
      const override = pass.cutEdits?.find(c => c.index === a.index);
      const at = sentBack(a.index) || passChoices[a.index] !== undefined ? undefined
        : override ? override.version === (pinnedCallVersion ?? head) ? override.range : undefined
        : pinnedCallVersion ? undefined : placeCut(a);
      return at ? [{ time: at.start, group: "call", title: `Cut at ${clockLabel(at.start)}`, summary: a.reason,
        detail: `Cut · ${lengthLabel(a.end - a.start)}`, context: pass.description, state: "check" as const,
        need: (a.summary || a.reason)?.trim() || `Cut at ${clockLabel(at.start)}`,
        current: listening?.changeId === pass.id && listening.index === a.index, open: () => actions.listen(pass, a) }] : [];
    })
    // A suggestion's band is on the place the player is on. Each of its other places is a dot beside it, and a press
    // on one moves the player and the band there. The place on screen has a dot only when it has no band, as when it
    // runs over most of the video: a press on that one scrubs, as on any point of the timeline.
    : places.flatMap((r, i): TimelineDot[] => !r || (i === shownPlace && suggestionLine) ? [] : [{ time: r.start, title: `Suggestion · ${clockLabel(r.start)}`, summary: suggestion?.description,
      detail: span(r), ...i !== shownPlace && { open: () => { player.pause(); setPlace(i); } } }]);
  // The call that's open, also one sent back for revision: it keeps its note, Before and After while Scarlet works on it.
  const openCall = listening && listening.changeId === pass?.id ? allCalls.find(a => a.index === listening.index) : undefined;
  const openCallBack = !!openCall && sentBack(openCall.index);
  // What the video shows of the open call. Nothing, while its cut isn't on the working cut to be shown.
  const cutPosition = openCall && heard ? `cut at ${clockLabel(heard.start)}` : "";
  const shownEdit = actions.showing;
  const reviewed = useReviewed(current.id, focusThread);
  const revisingEdit = useRevising(focusThread);
  const shownAt = shownEdit && (shownEdit.at ?? shownEdit.range.start);
  // The applied edit on screen, so Revise is about it and not a proposal still waiting.
  // An edit another request made is open here when this request flagged it (`Thread.flagged`).
  const shownChange = changeForEdit(focusChanges, shownEdit);
  // Only an edit with a comparable value needs the previous timeline. Cuts already load their own version.
  const compareChange = shownEdit?.kind && shownEdit.kind !== "other" && !shownEdit.beforeCut && !shownEdit.marker
    && !shownEdit.onlyCheck && !shownEdit.rejected && !threadTimeline.selectedMoment ? shownChange : undefined;
  const shownChangeBefore = useReviewTimeline(current.id, compareChange?.appliedOnto ?? compareChange?.fromVersion, timeline).timeline;
  // A whole-timeline save has no steps to read. A newer project version may have changed the same passage again.
  const resultVersion = compareChange && !compareChange.ops?.length ? compareChange.appliedVersion ?? compareChange.toVersion : undefined;
  const savedResult = useReviewTimeline(current.id, resultVersion, timeline).timeline;
  // Keep (K) records that the edit was reviewed and moves on to the next flagged edit that hasn't been; Revise (R) changes this one.
  const reviewingEdit = shownEdit && shownChange && focusThread ? shownEdit : undefined;
  const barSelection = barTarget && barTarget.threadId === focusThread?.id && reviewingEdit
    && editKey(barTarget.edit) === editKey(reviewingEdit) ? barTarget : undefined;
  // A saved part must still belong to this edit. An explicit review timestamp takes over playback,
  // while the bar selection still identifies the decision for Keep.
  const selectedPart = threadTimeline.checkIndex === undefined && barSelection?.part
    ? reviewingEdit?.affected?.find(part => part.start === barSelection.part?.start && part.end === barSelection.part.end)
    : undefined;
  const threadEdits = threadTimeline.edits;
  // The column's row for what is open.
  const openRailRow = (reviewingEdit && focusThread ? railView.findForEdit(focusThread.id, reviewingEdit) : undefined)
    ?? (openCall && passThread ? railView.findForCall(passThread.id, openCall.index) : undefined)
    ?? (reviewingEdit || openCall ? railView.findOpen() : undefined);
  const cardEdit = useMemo(
    () => (reviewingEdit ? mergeReviewChecks(reviewingEdit, openRailRow) : undefined),
    [reviewingEdit, openRailRow],
  );
  const reviewCheckEdit = cardEdit ?? shownEdit;
  const reviewCheckWaiting = cardEdit && cardEdit !== reviewingEdit
    ? !!openRailRow?.needs && !openRailRow.pending
    : !!shownEdit && !reviewed(shownEdit) && !revisingEdit(shownEdit);
  const reviewRange = reviewCheckEdit?.check && reviewCheckWaiting
    ? reviewCheckEdit.checks?.[threadTimeline.checkIndex ?? -1]?.reviewRange ?? reviewCheckEdit.reviewRange ?? reviewCheckEdit.checks?.findLast(c => c.reviewRange)?.reviewRange
    : undefined;
  const openItemRootKey = reviewingEdit ? `edit:${editKey(reviewingEdit.previous[0] ?? reviewingEdit)}`
    : openCall && listening ? `call:${listening.key}`
    : undefined;
  // Remember which rail section the open edit/call belonged to before a revision moved it to Working,
  // since `createTask` can update the project store before `onSent` calls `moveOnFromRevised`.
  const openSectionBeforeWork = useRef<{ key?: string; section?: RailSection }>({});
  if (!openItemRootKey) {
    openSectionBeforeWork.current = {};
  } else if (openItemRootKey !== openSectionBeforeWork.current.key) {
    openSectionBeforeWork.current = { key: openItemRootKey, section: openRailRow?.section };
  } else if (openRailRow?.section && (openRailRow.section !== "working" || !openSectionBeforeWork.current.section)) {
    openSectionBeforeWork.current = { key: openItemRootKey, section: openRailRow.section };
  }
  // When the open edit belongs to a continuous B-roll section (multiple contiguous B-roll clips treated as one line item),
  // expose its full section range, members, and earliest originating change for timeline highlight, playback, Before, Revise, and Reject.
  const openContinuousBroll = useMemo(() => {
    if (!reviewingEdit || !focusThread || reviewingEdit.rejected || reviewingEdit.beforeCut || reviewingEdit.marker) return undefined;
    const earliestBeforeChange = (members: readonly { edit: Omit<ThreadEdit, "at"> }[]) => {
      const originIds = new Set(members.map(m => (m.edit.previous[0] ?? m.edit).changeId));
      return changes.find(c => originIds.has(c.id));
    };
    if (!openRailRow?.continuousBroll || !openRailRow.stretch) return undefined;
    return {
      key: openRailRow.key,
      range: openRailRow.stretch,
      label: openRailRow.label,
      members: openRailRow.members,
      beforeChange: earliestBeforeChange(openRailRow.members),
    };
  }, [openRailRow, reviewingEdit, focusThread, changes]);
  openContinuousBrollRef.current = openContinuousBroll;
  // While another edit is open, the calls still waiting on the editor play as Scarlet staged them, their footage
  // stepped over on After, and the timeline shows each as a gap at its time: the video round the edit is the one
  // it will be, and a retake a call takes out doesn't look missed (the editor asked for it, 2026-11-23). A call Scarlet
  // would leave in, one revised into an edit of its own, or one that can't be placed on the video now plays as it is.
  const stagedKey = reviewingEdit && pass && !suggestion && !listening && !pinnedCallVersion && !placing
    ? waitingCalls.flatMap(a => {
      if (approves(a) !== "cut" || pass.cutEdits?.some(c => c.index === a.index)) return [];
      const at = placeCut(a);
      return at && at.end > at.start ? [`${a.index}:${at.start}:${at.end}`] : [];
    }).join(",") : "";
  const stagedCalls = useMemo<StagedCall[]>(() => !stagedKey || !pass ? [] : stagedKey.split(",").map(part => {
    const [index, start, end] = part.split(":");
    const call = allCalls.find(a => a.index === Number(index));
    return { removed: { start: Number(start), end: Number(end) },
      open: () => { if (call) actions.listen(pass, call); } };
  }), [stagedKey]); // eslint-disable-line react-hooks/exhaustive-deps
  const [backgroundReview, setBackgroundReview] = useState<ReadonlyMap<string, LocatedReview>>(() => new Map());
  const reportReviewMarkers = useCallback<ReportReviewMarkers>((id, review) => setBackgroundReview(previous => {
    if (!review && !previous.has(id)) return previous;
    const next = new Map(previous);
    if (review) next.set(id, review);
    else next.delete(id);
    return next;
  }), []);
  // Every request's edits, for the gaps around an open edit or call: each gap opens the request that made it.
  const gapsShown = !!reviewingEdit || !!listening;
  const everyEdit = useMemo((): ThreadEditOf[] => {
    if (!gapsShown) return [];
    return ordered.flatMap(thread => {
      return (rail.info(thread.id)?.edits ?? []).map(edit => ({ thread, edit }));
    });
  }, [gapsShown, ordered, rail, railVersion, backgroundReview, head]); // eslint-disable-line react-hooks/exhaustive-deps
  const openBase = useMemo(() => reviewingEdit && viewBaseOf(reviewingEdit, focusThread, threadEdits), [reviewingEdit, focusThread, threadEdits, head]); // eslint-disable-line react-hooks/exhaustive-deps
  const { edit: cutEdit, edits: cutEdits } = useSteadyCut(current.id, reviewingEdit, threadEdits, openBase, timeline);
  const {
    cutBase, madeBy, afterSource, appliedAfterVersion, preparedEdit, rebasedCut, beforeCut, cutBefore, beforeTimeline, originalTimeline, beforeDuration, beforeCacheUrl,
    cutKey, appliedCut, shownSide, appliedSide, visiting, afterTimeline, workingAfter, afterFallback, showCutResult, fallbackAt,
    otherEdits, otherCuts, afterListen, appliedListen, appliedJoined,
    appliedCache, preparedAfter, joinPending, cutLoadError, heardPick, chooseCutSide, stagedAround, playedListen,
  } = useAppliedCut({ current, reviewingEdit: cutEdit, focusThread, threadTimeline, threadEdits: cutEdits, head, timeline, fps, cutSide, setCutSide,
    preparedCandidates, afterOf, editPlaybackKey, viewBaseOf, quietOpen, stagedCalls, everyEdit });
  // The player for After: the version with the join in its media, once it's known how it plays.
  const joinedListen = appliedCut ? appliedJoined : callView ? viewJoined : listenJoined;
  const joinedFile = appliedCut ? appliedCache : listenCache;
  const joinedPlayer = useMemo(() => joinedListen && joinedFile ? { ...joinedListen, file: joinedFile.url, cache: joinedFile.state } : undefined,
    [joinedListen, joinedFile?.url, joinedFile?.state]); // eslint-disable-line react-hooks/exhaustive-deps
  // An applied cut plays on the version before it. Until that version arrives nothing plays: the working edit
  // starting on the passage and stopping a moment later is a flash of the wrong picture and a clipped sound. If it
  // fails, the editor can retry from the monitor or the transcript.
  const cutWaits = !!beforeCut && !beforeTimeline;
  // On After the pass's other cuts are out of the media: they grey out. The grey and its name already say After skips it,
  // so the hover note only says how much it took and Scarlet's words for it. On Before they play, so they're only
  // outlined. Either way a click opens that cut's edit instead of scrubbing (the editor asked for it on 2026-11-30); one
  // with no edit known plays in Before from that point.
  const gaps: TimelineGap[] = afterFallback ? [] : otherEdits.map(({ at, label, removed, edit, thread }) => ({ start: removed.start, end: removed.end,
    title: `Cut at ${at} · ${lengthLabel(removed.end - removed.start)}`, summary: label, label: `Cut at ${at}`, shortLabel: at,
    skipped: appliedSide === "after",
    open: edit && thread ? () => actions.openEdit(thread, edit, undefined, true) : undefined }));
  // A waiting call's cut round the open edit, played as staged: grey as a cut, edged in amber, named by its time.
  // A press opens the call, on either side.
  const stagedGap = (c: StagedCall, skipped: boolean): TimelineGap => {
    const labelAt = clockLabel(c.at ?? c.removed.start);
    return { start: c.removed.start, end: c.removed.end,
      title: `Cut at ${labelAt} · ${lengthLabel(c.removed.end - c.removed.start)}`, summary: "Waits for your call",
      label: `Cut at ${labelAt}`, shortLabel: labelAt, skipped, call: true, open: c.open };
  };
  const stagedGaps = cutKey && !afterFallback ? stagedAround.map(c => stagedGap(c, appliedSide === "after"))
    : !callView ? stagedCalls.map(c => stagedGap(c, true)) : [];
  // A call shown where the cuts around it still have their footage marks them the same way, by their time on the
  // working cut and with Scarlet's words for the one that made each.
  const callGaps: TimelineGap[] | undefined = callView?.shown.map(({ at, removed }) => {
    const made = [...(locatedPassEdits ?? []).map(edit => ({ edit, thread: passThread })),
      ...threadEdits.map(edit => ({ edit, thread: focusThread })), ...everyEdit]
      .find(({ edit }) => edit.beforeCut && edit.at !== undefined && Math.abs(edit.at - at) < 1.5 / fps);
    return { start: removed.start, end: removed.end, title: `Cut at ${clockLabel(at)} · ${lengthLabel(removed.end - removed.start)}`, summary: made?.edit.label,
      label: `Cut at ${clockLabel(at)}`, shortLabel: clockLabel(at), skipped: listening?.side === "after",
      open: made?.thread ? () => actions.openEdit(made.thread!, made.edit, undefined, true) : undefined };
  });
  const hearInBefore = (gap: TimelineGap, time: number) => {
    if (gap.call) return gap.open?.();
    if (callGaps) {
      if (listening?.side === "after") notifyMonitor("Switched to Before", "playing removed footage");
      return hearGapInCall(gap, time);
    }
    const other = otherEdits.find(o => o.removed.start === gap.start && o.removed.end === gap.end);
    if (!cutKey || !other) return;
    player.pause();
    if (appliedSide === "after") notifyMonitor("Switched to Before", "playing removed footage");
    setCutSide(prev => ({ key: cutKey, side: "before", take: (prev?.key === cutKey ? prev.take : 0) + 1, at: time, picked: true,
      visit: { at: other.at, start: gap.start, end: gap.end } }));
  };
  // A click inside this cut's own passage on the timeline: After steps over it, so it plays in Before from there.
  const hearCutFrom = (time: number) => {
    if (!cutKey) return;
    player.pause();
    if (appliedSide === "after") notifyMonitor("Switched to Before", "playing removed footage");
    setCutSide(prev => ({ key: cutKey, side: "before", take: (prev?.key === cutKey ? prev.take : 0) + 1, at: time, picked: true }));
  };
  const expandedCut = useMemo(() => fallbackAt !== undefined && appliedCut && beforeTimeline && afterTimeline
    ? expandCut(afterTimeline, beforeTimeline, appliedCut, fallbackAt) : undefined,
  [fallbackAt, appliedCut, beforeTimeline, afterTimeline]);
  // The shaded passage takes a click only while the playing side steps over it. On Before it scrubs as any footage.
  const onBand = expandedCut ? (time: number) => hearCutFrom(expandedCut.toBefore(time))
    : cutKey ? (appliedSide === "after" ? hearCutFrom : undefined)
    : openCall && !conflict && listening?.side === "after" ? (time: number) => {
      notifyMonitor("Switched to Before", "playing removed footage");
      listenFrom(callView ? callView.toWorking.toMedia(time) : time);
    } : undefined;
  // Closing a call shown on an earlier version goes back to the working cut at the same footage, or at the join of the
  // cut whose footage was playing. Switching to another video version never carries the old version's seek across.
  const leftCallView = useRef<{ branch: string; clock: JoinClock }>(undefined);
  useEffect(() => {
    if (callView) { leftCallView.current = { branch: activeBranch, clock: callView.toWorking }; return; }
    const saved = leftCallView.current;
    leftCallView.current = undefined;
    if (saved && saved.branch === activeBranch && !listening && !reviewingEdit && !suggestion && !source) {
      player.seek(saved.clock.toMedia(usePlayerStore.getState().time), true);
    }
  }, [callView?.toWorking, !!listening, activeBranch]); // eslint-disable-line react-hooks/exhaustive-deps
  // Closing the cut goes back to the working cut at its join, not at the same time on the earlier version.
  const leftCut = useRef<{ branch: string; at: number }>(undefined);
  useEffect(() => {
    if (cutKey && shownAt !== undefined) { leftCut.current = { branch: activeBranch, at: shownAt }; return; }
    const saved = leftCut.current;
    leftCut.current = undefined;
    // A call, a suggestion or a clip opened straight from the cut has the player now: it starts where it means to.
    if (saved && saved.branch === activeBranch && !reviewingEdit && !listening && !suggestion && !source) {
      player.seek(saved.at, true);
    }
  }, [cutKey, !!reviewingEdit, activeBranch]); // eslint-disable-line react-hooks/exhaustive-deps
  // Settings and a restart to update come back to this page, and first ask it where the editor is. The answer is a
  // time on the working cut, which the player's own time isn't while something else plays: an open cut is on the
  // version before it, so its place is its join, as when it closes; behind a clip from Media it is where the cut was
  // left. A suggestion's After is a version that isn't the working cut yet, so it has no time to give. The speed
  // they were watching at goes with the place.
  const placeOnCut = () => draftVersion ? undefined : chosenSource ? cutPlace.current : cutKey ? shownAt : usePlayerStore.getState().time;
  // The review bar opens just one decision, even when its row represents several edits.
  const editView = barSelection ? selectedPart ? `:bar:${selectedPart.start}:${selectedPart.end}` : ":bar"
    : threadTimeline.single ? ":single" : "";
  const currentBookmark = openCall && pass ? `call:${pass.id}:${openCall.index}`
    : reviewingEdit && focusThread ? `edit:${focusThread.id}:${reviewingEdit.changeId}:${reviewingEdit.spot}${editView}` : undefined;
  // Until it has been opened again, what is to be opened is still what was open.
  const openBookmark = () => currentBookmark ?? reopen ?? (conversation &&
    `chat:${conversation.id}:${writingFollowUp ? "follow" : "open"}:${conversations.focus?.row.key ?? ""}`);
  // Open again what was open at the last quit, once its request and its calls are here. One that is gone since, a call
  // decided or a pass applied meanwhile, opens nothing.
  const reviewRead = cutReview.review !== undefined || !!cutReview.error;
  // An empty column can still be waiting for the engine. Share the row owner's read with the column
  // so a missing edit stops waiting as soon as the engine confirms it is gone.
  const rowOwner = reopen?.startsWith("chat:") ? reopen.split(":")[3] : undefined;
  const { settled: rowRead } = useThreadEdits(current.id, rowOwner ? ordered.find(t => t.id === rowOwner) : undefined);
  useEffect(() => {
    // At launch the project's requests and edits are read a moment after the page is up: until they are, nothing is gone.
    if (!reopen || current.reviewStatus === "loading") return;
    const [kind, first, second, ...rest] = reopen.split(":");
    if (kind === "chat" && first && (second === "follow" || second === "open") && !conversation && !currentBookmark && ordered.some(t => t.id === first)) {
      // A row's own conversation must never fall back to the whole thread if that edit disappeared.
      const key = rest.join(":");
      const row = key ? rail.view().display.findByKey(key) : undefined;
      if (key && !rowRead) return;
      if (!key || (row && conversations.threadForRow(row)?.id === first)) conversations.select(first, row, second === "follow");
    } else if (kind === "edit") {
      const thread = threads.find(t => t.id === first);
      const spot = Number(rest[0]);
      if (thread && second && Number.isInteger(spot)) {
        quietOpen.current = true;
        const edit = { changeId: second, spot };
        const fromBar = rest[1] === "bar";
        actions.openEdit(thread, edit, undefined, fromBar || rest[1] === "single");
        if (fromBar) {
          const start = Number(rest[2]), end = Number(rest[3]);
          const part = Number.isFinite(start) && Number.isFinite(end) && end >= start ? { start, end } : undefined;
          setBarTarget({ threadId: thread.id, edit, part });
        }
      }
    } else if (kind === "call" && pass && pass.id === first) {
      const call = allCalls.find(a => a.index === Number(second));
      // Its calls are still being read: wait for them.
      if (!call && !reviewRead) return;
      if (call) { quietOpen.current = true; actions.listen(pass, call); }
    }
    setReopen(undefined);
  }, [reopen, current.reviewStatus, pass?.id, allCalls.length, reviewRead, rowRead, railVersion]); // eslint-disable-line react-hooks/exhaustive-deps
  useProjectBookmark(placeOnCut, openBookmark, panel, transcript, notesMode ? chosenSource.id : undefined);
  // Leaving a version saves its place on the working cut so returning restores it, while an unvisited version starts at 0:00.
  const versionCutPlaceRef = useRef<() => number | undefined>(placeOnCut);
  versionCutPlaceRef.current = () => callView ? callView.toWorking.toMedia(usePlayerStore.getState().time) : placeOnCut();
  useLayoutEffect(() => registerCutTimeReader(() => versionCutPlaceRef.current(), {
    projectId: current.id, branch: activeBranch, branchId: current.project.branchId,
  }), [current.id, activeBranch, current.project.branchId]);
  // Active timeline highlight from Scarlet's question: holds while the player is on the working cut and this question is still open.
  const activeQuestionSpot = questionSpot && pinnedQuestionTask && !source && !notesMode && !listening && !reviewingEdit && !suggestion
    && (replyThread?.id === questionSpot.threadId || conversation?.id === questionSpot.threadId)
    ? questionSpot : undefined;
  const onVideo = openCall && conflict ? (heard && callTimeline ? `Current passage at ${clockLabel(heard.start)}` : undefined)
    : openCall && visit?.side === "before" ? `Showing cut at ${visit.label} · Before`
    : openCall ? (cutPosition ? `Showing ${cutPosition} · ${listening!.side === "after" ? "After" : "Before"}${pinnedCallVersion ? " · As reviewed" : ""}` : undefined)
    : suggestion ? `Showing the suggestion · ${side === "after" ? "After" : "Before"}${suggestionAsReviewed ? " · As reviewed" : ""}`
    : shownEdit && visiting ? `Showing cut at ${visiting.at} · Before`
    : shownEdit && appliedCut ? `Showing “${shownEdit.label}” · ${appliedSide === "after" ? "After" : "Before"}`
    : shownEdit ? `Showing “${openContinuousBroll?.label ?? shownEdit.label}” at ${clockLabel(reviewRange?.start ?? openContinuousBroll?.range.start ?? shownEdit.at ?? shownEdit.range.start)}`
    : activeQuestionSpot ? `Showing question section at ${compactClockRange(activeQuestionSpot.range.start, activeQuestionSpot.range.end)}`
    : chosenSource && source === chosenSource ? `Showing ${chosenSource.name}` : undefined;
  // A call's passage is shaded where its footage is on the working cut. One that can't be placed there shades nothing.
  // Anything still waiting on the editor's decision (an undecided call, suggestion, or flagged edit) gets a dashed edge;
  // once decided, or for any settled edit, its edge is solid.
  const callUndecided = !openCall || openCallBack || passChoices[openCall.index] === undefined;
  const editUndecided = !!shownEdit?.check && !reviewed(shownEdit);
  const callFocus = listening ? callView ? callView.focus : heard && callTimeline && focusAround(heard, callDuration ?? 0, conflict ? "Current passage" : `Cut · ${lengthLabel(heard.end - heard.start)}`, { showFullCut: !conflict }) : undefined;
  const shownTransitionWord = shownEdit?.kind === "transition"
    ? editTransitionWord(shownEdit, shownChange ?? threadTimeline.originalChange, timeline)
    : undefined;
  const editLine = shownEdit && !appliedCut && !shownEdit.beforeCut && !shownEdit.rejected && !reviewRange
    ? threadTimeline.selectedMoment
      ? editFocus({ ...shownEdit, range: momentRange(threadTimeline.selectedMoment) }, cutDuration ?? 0, `${threadTimeline.selectedMoment.edits.length} edits`, firstKey(shownEdit))
      : openContinuousBroll
        ? editFocus({ ...shownEdit, kind: "broll", range: openContinuousBroll.range }, cutDuration ?? 0, "B-roll", openContinuousBroll.key)
        : editFocus(shownEdit, cutDuration ?? 0, shownTransitionWord, firstKey(shownEdit))
    : undefined;
  const pendingSpotFocus = activePendingSpot
    ? (() => {
        const busy = isWorking(activePendingSpot.task.state);
        const { start, end } = activePendingSpot.range;
        const bandLabel = end > start
          ? `${busy ? "Working" : "Queued"} · ${lengthLabel(end - start)}`
          : busy ? "Working…" : "Up next";
        const key = `spot:${activePendingSpot.task.id}:${activePendingSpot.openCount}`;
        const base = focusAround(activePendingSpot.range, cutDuration ?? 0, bandLabel, { tone: "kept", undecided: true, key })
          ?? { key, view: { start: 0, end: cutDuration ?? 0 }, band: activePendingSpot.range, bandLabel, tone: "kept" as const, undecided: true };
        return { ...base, keepView: activePendingSpot.keepView };
      })()
    : undefined;
  const questionFocus = activeQuestionSpot && cutDuration
    ? focusAround(activeQuestionSpot.range, cutDuration, "Question", {
        tone: "check",
        undecided: true,
        key: `question:${activeQuestionSpot.taskId}:${activeQuestionSpot.range.start}-${activeQuestionSpot.range.end}:${activeQuestionSpot.take}`,
      })
    : undefined;
  const lineFocus = listening ? callFocus ? { ...callFocus, ...callUndecided && { undecided: true }, ...(openCall && { key: `call:${openCall.askOrder ?? openCall.index}` }) } : undefined
    : places.length ? suggestionLine
    : appliedCut ? focusAround(expandedCut?.band ?? appliedCut, expandedCut?.duration ?? beforeDuration,
      `Cut · ${lengthLabel(appliedCut.end - appliedCut.start)}`, { undecided: editUndecided, showFullCut: true,
        playbackEnd: expandedCut ? undefined : afterListen?.end, key: expandedCut ? `${cutKey}:after-current` : cutKey })
    // Until the earlier version arrives, a line marks the join in the working cut and says how much came out there.
    : shownEdit?.beforeCut ? focusAround({ start: shownAt!, end: shownAt! }, cutDuration ?? 0,
      `Cut · ${lengthLabel(shownEdit.beforeCut.removed.end - shownEdit.beforeCut.removed.start)}`, { undecided: editUndecided })
    // A rejected edit is out of the video: its band is where it was, outlined, over the video as it runs without it.
    : shownEdit?.rejected ? focusAround(shownEdit.at !== undefined ? { start: shownEdit.at, end: shownEdit.at } : shownEdit.range, cutDuration ?? 0, "Rejected", { tone: "kept" })
    // Any other edit is drawn for what it did: a sound fix or a zoom keeps its footage, so After plays it.
    // A doubt Scarlet left is the passage it asks the editor to look at or hear: amber, as what waits on them is.
    : selectedPart ? focusAround(selectedPart, cutDuration ?? 0, shownEdit?.label, { key: `part:${selectedPart.start}` })
    : reviewRange ? focusAround(reviewRange, cutDuration ?? 0, "Check", { tone: "check" })
    // A moment is drawn across all of its edits, as it plays.
    : editLine ? editUndecided ? { ...editLine, undecided: true } : editLine
    : questionFocus ?? pendingSpotFocus;
  const playerView = suggestion || appliedCut ? undefined : !listening && focusThread && !source ? threadTimeline : undefined;
  // Each applied edit's dot names it, says where it sits and how long it runs, and quotes the change it came from.
  const editDot = (thread: Thread, e: ThreadEdit, title: string, at: number): TimelineDot => {
    const landed = justLanded(e.changeId) ? e.beforeCut || e.at !== undefined ? "cut" as const : "edit" as const : undefined;
    const change = changeForEdit([...thread.changes, ...thread.flagged ?? []], e);
    const kindWord = (e.kind === "transition" ? editTransitionWord(e, change, timeline) : undefined) ?? editKindWord(e);
    return { time: at, landed, landedAt: landed ? landedAt(e.changeId) : undefined, title, summary: e.label, edit: `${e.changeId}/${e.spot}`,
      detail: e.beforeCut ? `Cut · ${lengthLabel(e.beforeCut.removed.end - e.beforeCut.removed.start)}`
        : e.at !== undefined ? kindWord ?? "Cut" : [kindWord, span(e.range)].filter(Boolean).join(" · "),
      context: change?.description,
      // A press on the edit's marker opens it, as its row in the chat does.
      open: () => actions.openEdit(thread, e) };
  };
  /** A pass's edit by its time, as its row in the pass's list and the message box's tag say it: "Cut at 2:05". */
  const passEditName = (e: ThreadEdit, at: number) => `${e.beforeCut ? "Cut" : "Edit"} at ${clockLabel(at)}`;
  /** An edit's row title, matching Needs review, falling back to its time when blank. */
  const editHoverTitle = (e: Pick<ThreadEdit, "label" | "summary" | "reason">, fallback: string) =>
    editRowTitle(e).trim() || fallback;
  const passEditDot = (thread: Thread, e: ThreadEdit, at: number) => editDot(thread, e, passEditName(e, at), at);

  const [compareHost, setCompareHost] = useState<HTMLElement | null>(null);

  const passReviewed = useReviewed(current.id, passThread);
  const passRevising = useRevising(passThread);
  // Continuous B-roll sections collapse multiple contiguous B-roll edits into one timeline dot at the section's start.
  const continuousBrollDots = useMemo(() => {
    const byMember = new Map<string, {
      key: string;
      range: TimeRange;
      label: string;
      on: boolean;
      state?: "check" | "kept";
      open?: () => void;
    }>();
    for (const sec of ["you", "low", "working", "done"] as const) {
      for (const row of railView.sections[sec]) {
        if (!row.continuousBroll || !row.stretch) continue;
        const info = {
          key: row.key,
          range: row.stretch,
          label: row.label,
          on: row.on,
          state: row.needs || row.asks ? "check" as const : row.decided ? "kept" as const : undefined,
          open: row.open,
        };
        for (const m of row.members) byMember.set(`${m.threadId}:${editKey(m.edit)}`, info);
      }
    }
    return byMember;
  }, [railView]);
  const drawnBrollDots = new Set<string>();
  const continuousBrollDot = (thread: Thread, e: ThreadEdit, baseDot: TimelineDot): TimelineDot | null | undefined => {
    const info = continuousBrollDots.get(`${thread.id}:${editKey(e)}`);
    if (!info) return undefined;
    if (drawnBrollDots.has(info.key)) return null;
    drawnBrollDots.add(info.key);
    const at = info.range.start;
    return {
      ...baseDot,
      time: at,
      title: `${shortTitle(thread.title)} · ${clockLabel(at)}`,
      summary: info.label,
      detail: `B-roll · ${span(info.range)}`,
      state: info.state ?? baseDot.state,
      current: info.on || baseDot.current,
      need: info.state === "check" ? (info.label.trim() || `Edit at ${clockLabel(at)}`) : undefined,
      open: info.open ?? baseDot.open,
    };
  };
  const numberedDots: TimelineDot[] = playerView && focusThread ? playerView.edits.flatMap((e): TimelineDot[] => {
    const state = reviewed(e) ? "kept" as const : e.check && !revisingEdit(e) ? "check" as const : undefined;
    const current = e === shownEdit;
    const brollInfo = continuousBrollDots.get(`${focusThread.id}:${editKey(e)}`);
    const effectiveState = brollInfo?.state ?? state;
    const effectiveCurrent = brollInfo?.on || current;
    // The timeline marks only what asks for a look and what is open.
    if (effectiveState !== "check" && !effectiveCurrent) return [];
    const at = (state === "check" ? e.reviewRange?.start : undefined) ?? e.at ?? e.range.start;
    const need = state === "check" ? editHoverTitle(e, passEditNo.get(editKey(e))?.name ?? passEditName(e, at)) : undefined;
    const rawDot = passFocused
      ? { ...passEditDot(focusThread, e, at), group: pass && passEditNum(e) !== undefined ? "pass" : undefined, state, current, need }
      : { ...editDot(focusThread, e, `${shortTitle(focusThread.title)} · ${clockLabel(at)}`, at), state, current, need };
    const collapsed = continuousBrollDot(focusThread, e, rawDot);
    if (collapsed === null) return [];
    return [collapsed ?? rawDot];
  }) : [];
  // The waiting pass's edits that ask for a look are with its calls when the timeline is on another request. While the
  // timeline is the pass's own, its dots above draw them. A call shown as reviewed is on an older version, where their
  // times on the working cut aren't where their footage is: they go there, as the other calls' dots do.
  const passDots: TimelineDot[] = !callsShown || !passThread || suggestion || (playerView && focusThread?.id === passThread.id)
    || (pinnedCallVersion && !callView) ? []
    : passEdits.flatMap(e => {
      if (!e.check || passReviewed(e) || passRevising(e)) return [];
      const at = e.reviewRange?.start ?? (e as ThreadEdit).at ?? e.range.start;
      const rawDot: TimelineDot = { ...passEditDot(passThread, e, at), group: "pass", state: "check" as const,
        need: editHoverTitle(e, passEditNo.get(editKey(e))?.name ?? passEditName(e, at)) };
      const collapsed = continuousBrollDot(passThread, e, rawDot);
      if (collapsed === null) return [];
      return [collapsed ?? rawDot];
    });
  // Every request's unresolved Needs review flags stay on the timeline. Their chat lists already load positions on the
  // current working cut. Use those positions only, so old versions cannot put a dot at the wrong time.
  const showOtherFlags = !suggestion && !listening && !source;
  const workingEditKeys = new Set(railView.sections.working.flatMap(r => r.members.map(m => editKey(m.edit))));
  const drawnChecks = new Set([...numberedDots, ...passDots].filter(dot => dot.state === "check").map(dot => dot.edit));
  const otherFlags = showOtherFlags ? [...ordered].reverse().flatMap(thread => {
    const review = backgroundReview.get(thread.id);
    if (!review || review.head !== head || thread.id === focusThread?.id || thread.id === passThread?.id) return [];
    return review.markers.flatMap(({ edit, state }) => {
      if (state !== "check") return [];
      const key = editKey(edit);
      if (drawnChecks.has(key) || workingEditKeys.has(key)) return [];
      drawnChecks.add(key);
      const at = edit.reviewRange?.start ?? edit.at ?? edit.range.start;
      const rawDot: TimelineDot = { ...editDot(thread, edit, `${shortTitle(thread.title)} · ${clockLabel(at)}`, at),
        state, need: editHoverTitle(edit, passEditName(edit, at)) };
      const collapsed = continuousBrollDot(thread, edit, rawDot);
      if (collapsed === null) return [];
      return [collapsed ?? rawDot];
    });
  }) : [];
  const olderFlaggedEdits = new Set(otherFlags.map(dot => dot.edit));
  const workingMarks = [...marks, ...numberedDots.filter(dot => !olderFlaggedEdits.has(dot.edit)), ...passDots, ...otherFlags];
  // A call shown on the version that still has the footage around it: each dot sits where its footage is there.
  const shownMarks = callView ? workingMarks.flatMap(dot => {
    const time = callView.toBase(dot.time);
    return time === null ? [] : [{ ...dot, time }];
  }) : workingMarks;
  const snapshotMarks = useMemo(() => shownMarks.map(dot => ({ time: dot.time, need: !!dot.need })), [shownMarks]);
  const snapshotRowThumbnail = useCallback((time: number) => cutDuration
    ? timelineFrameUrl(cutFrameUrl(current.project, timeline,
        Math.max(0, Math.min(time, cutDuration - 1 / (current.project.settings.fps || 30))), true))
    : undefined, [current.project, timeline, cutDuration]);
  useRemoteWorkspaceSnapshot({
    project: current.project,
    timeline,
    media,
    rail,
    conversationRows: conversations.rows,
    rowThumbnail: snapshotRowThumbnail,
    marks: snapshotMarks,
    reviewStatus: current.reviewStatus,
  });
  // Once the edit closes, the timeline stays with that request only while it still has an edit to check. The latest
  // request also takes it when it is new or has just applied an edit: the editor asked for something else.
  const latest = ordered.at(-1);
  const newest = latest && `${latest.id}/${latest.changes.filter(c => c.state === "approved").length}`;
  const followed = useRef(newest);
  // The latest arrival the editor has since gone elsewhere from: opening an edit of another request is where they want to be.
  const wentSince = useRef<string>(undefined);
  const flaggedEdits = useMemo(() => threadEdits.filter(e => !!e.check && !reviewed(e) && !revisingEdit(e)), [threadEdits, reviewed, revisingEdit]);
  const toCheck = flaggedEdits.length > 0;
  // What a request's markers last said. If they then fail to load, only a request known to have an edit to check stays.
  const known = useRef<{ threadId?: string; toCheck: boolean }>({ toCheck: false });
  if (focusThread && !threadTimeline.loading && !threadTimeline.error) known.current = { threadId: focusThread.id, toCheck };
  const settled = !threadTimeline.loading && (threadTimeline.error ? !(known.current.threadId === focusThread?.id && known.current.toCheck) : !toCheck);
  useEffect(() => {
    // The timeline has caught up with the latest request when it is on it. A request that arrives while it is
    // elsewhere stays to be followed until then.
    if (!focus || focus.threadId === latest?.id) followed.current = newest;
    if (!focus) return;
    const arrived = followed.current !== newest && wentSince.current !== newest;
    // An open edit keeps the timeline, also while its markers load again. If they failed, an arrival takes it.
    if (focus.changeId || (threadTimeline.chosen && !(arrived && threadTimeline.error))) return;
    // An edit that is no longer in its request's list is let go, so it can't come back half open later.
    threadTimeline.clear();
    if (arrived || settled) setFocus(undefined);
  }, [focus, threadTimeline.chosen, threadTimeline.error, newest, settled]); // eslint-disable-line react-hooks/exhaustive-deps
  const shownIndex = reviewingEdit ? threadEdits.indexOf(reviewingEdit) : -1;
  // An edit made in several places is one edit, as the request's list shows it: one row, counted once in "1 of 3" and
  // in Needs review, and ↑ ↓ and Keep go from edit to edit. A pass lists each of its edits on a line of its own.
  // A pass's list goes by moments: edits that play as one change are one row, kept together, and ↑ ↓ step from moment
  // to moment. An edit of a moment opened on its own from under the moment's row is a row of its own, beside the
  // moment's other edits, and Keep keeps just that one.
  const openMoment = threadTimeline.single && reviewingEdit ? threadTimeline.moments?.find(m => m.edits.includes(reviewingEdit)) : undefined;
  const editsByRow = useMemo(() => threadTimeline.moments
    ? threadTimeline.moments.flatMap(m => m === openMoment ? m.members.map(e => [e]) : [m.edits]) : threadTimeline.rows,
  [threadTimeline.moments, threadTimeline.rows, openMoment]);
  const shownRow = reviewingEdit ? editsByRow.findIndex(row => row.includes(reviewingEdit)) : -1;
  const waitingEdit = (e: ThreadEdit) => !!e.check && !reviewed(e) && !revisingEdit(e);
  // Which of each request's lists the chat shows: ↑ ↓ and Keep go by the rows of that tab.
  const focusList = focusThread ? lists[focusThread.id] : undefined;
  const passList = passThread ? lists[passThread.id] : undefined;
  const passIsFocus = !!pass && !!passThread && passThread.id === focusThread?.id;
  const passEditList = passThread?.id === focusThread?.id && threadTimeline.edits.length > 0 ? threadTimeline.edits : passEdits;
  // The waiting pass's calls and flagged edits together, in the order Needs review lists them: by time, as its rows lead
  // with their times (the editor's call, 2026-11-24).
  const passForYouItems = pass && passThread ? passForYouOrder(
    allCalls.map(call => ({ call, at: listedAt.get(call.index) ?? call.start, waiting: waiting(call) })),
    passEditList.filter(e => !!e.check).map(edit => ({
      edit, at: (edit as ThreadEdit).at ?? edit.range.start, waiting: !passReviewed(edit) && !passRevising(edit),
    })),
  ) : [];
  const { decidedCallEditKeys } = useMemo(
    () => decidedPassCalls(pass && passThread?.id === focusThread?.id ? undefined : focusThread, threadEdits, threadTimeline.rejected, threadTimeline.keptCalls),
    [pass, passThread?.id, focusThread, threadEdits, threadTimeline.rejected, threadTimeline.keptCalls],
  );
  const asksEditor = (run?: { state: Task["state"] }) => run?.state === "waiting_for_user";
  const closeEdit = () => { clearSpotlight(); player.pause(); threadTimeline.clear(); setFocus(undefined); };
  // Every row of a request's lists is under exactly one tab (`rowPlace`), and the stops below are those rows as ↑ ↓
  // and Keep go through them: the chat draws its tabs by the same rule, so both agree on a tab's rows. A request that
  // asks the editor a question about a cut or an edit waits on them, so its row is Needs review's.
  const passWaitingEdit = (e: ThreadEdit) => !!e.check && !passReviewed(e) && !passRevising(e);
  // A flagged edit whose revision has stopped to ask the editor something waits on them again, as a call that asks does.
  const waitsOrAsks = (e: ThreadEdit) => waitingEdit(e) || (!!e.check && asksEditor(revisingEdit(e)));
  const passWaitsOrAsks = (e: ThreadEdit) => passWaitingEdit(e) || (!!e.check && asksEditor(passRevising(e)));
  const callWaitsOrAsks = (call: Call) => waiting(call) || (sentBack(call.index) && asksEditor(cutRuns.get(call.index)));
  const passEditRows = useMemo(() => passThread?.id === focusThread?.id && threadTimeline.edits.length > 0 && threadTimeline.moments
    ? threadTimeline.moments.map(m => m.edits) : listMoments(passEdits).map(m => m.edits) as ThreadEdit[][],
  [passThread?.id, focusThread?.id, threadTimeline.edits.length, threadTimeline.moments, passEdits]);
  const callStops = () => allCalls.map(call => ({ call, at: listedAt.get(call.index) ?? call.start,
    place: waiting(call) ? "you" as const : !sentBack(call.index) ? "done" as const : asksEditor(cutRuns.get(call.index)) ? "you" as const : "working" as const }));
  type Stop = ReviewStop<ThreadEdit, Call>;
  /** The focused request's stops: its rows of edits and any calls from the waiting pass. */
  const focusStopsNow = (): Stop[] => reviewStops({
    rows: editsByRow,
    place: row => rowPlace(row, { waits: waitsOrAsks, sent: e => !!revisingEdit(e),
      kept: e => reviewed(e) || decidedCallEditKeys.has(editKey(e)) }),
    calls: passIsFocus ? callStops() : [],
  });
  /** The waiting pass's stops, also while the timeline is on another request. */
  const passStopsNow = (): Stop[] => passIsFocus ? focusStopsNow() : reviewStops({
    rows: passEditRows,
    place: row => rowPlace(row, { waits: passWaitsOrAsks, sent: e => !!passRevising(e), kept: e => passReviewed(e) }),
    calls: callStops(),
  });
  // A pass's lists go by time, the order their rows are drawn in, so ↑ ↓ and Keep step down the list; any other
  // request's keep the order its edits are listed in.
  const focusOrder: ListOrder = threadTimeline.moments ? "time" : "listed";
  // Every request's rows are in the column of edits, each under one of its parts.
  const focusStops = reviewingEdit ? focusStopsNow() : [];
  const hereStop = reviewingEdit ? focusStops.find(stop => stop.row?.includes(reviewingEdit)) : undefined;
  const here = reviewingEdit ? { at: reviewingEdit.at ?? reviewingEdit.range.start } : undefined;
  // The edit open is a low-risk row of the column: one Scarlet didn't flag that the editor hasn't decided. One just
  // rejected is no row any more: it is low risk if Scarlet hadn't flagged it, unless Working or Done is the list shown.
  const onLowRisk = openRailRow ? openRailRow.section === "low"
    : hereStop ? hereStop.place === "optional"
    : tabShown(focusList) === "you" && !!reviewingEdit && !reviewingEdit.check && !reviewingEdit.wasCheck;
  /** What ↑, ↓ or Keep opens for a stop: its call, or the edit its row is opened by. */
  const stopTarget = (stop: Stop | undefined, lead: (row: readonly ThreadEdit[]) => ThreadEdit): { call: Call } | { edit: ThreadEdit } | undefined =>
    !stop ? undefined : stop.call ? { call: stop.call } : stop.row ? { edit: lead(stop.row) } : undefined;
  const isSteppableRailRow = (row: UnifiedRailRow) => !!row.open && !row.rejected && !row.skipped;
  function nextRowAfter(list: readonly UnifiedRailRow[], current: UnifiedRailRow | undefined, whereAt: number): UnifiedRailRow | undefined {
    const idx = current ? list.findIndex(r => r.key === current.key) : -1;
    if (idx >= 0) return list[idx + 1] ?? (idx > 0 ? list[0] : undefined);
    const filtered = current ? list.filter(r => r.key !== current.key) : list;
    return filtered.find(r => r.at > whereAt) ?? filtered[0];
  }
  function editBeside(delta: number): { edit: ThreadEdit } | { call: Call } | undefined {
    if (!reviewingEdit) return undefined;
    // ↑ and ↓ step through the part of the column the open row is in.
    return stopTarget(rowBeside(rowsOfTab(focusStops, onLowRisk ? "optional" : tabShown(focusList), focusOrder), hereStop, here!, delta),
      row => row.find(waitsOrAsks) ?? row[0]!);
  }
  function stepInRail(delta: 1 | -1) {
    if (openMoment && reviewingEdit) {
      const subIdx = openMoment.members.indexOf(reviewingEdit);
      const subNext = subIdx >= 0 ? openMoment.members[subIdx + delta] : undefined;
      if (subNext) {
        actions.playEdit(subNext, true);
        return;
      }
    }
    const view = rail.view();
    const current = (reviewingEdit && focusThread ? view.findForEdit(focusThread.id, reviewingEdit) : undefined)
      ?? (openCall && passThread ? view.findForCall(passThread.id, openCall.index) : undefined)
      ?? (reviewingEdit || openCall ? view.findOpen() : undefined);
    const section: RailSection = current?.section
      ?? (reviewingEdit ? (onLowRisk ? "low" : tabShown(focusList)) : openCall ? tabShown(passList) : "you");
    const whereAt = reviewingEdit ? (reviewingEdit.at ?? reviewingEdit.range.start)
      : openCall ? (listedAt.get(openCall.index) ?? openCall.start)
      : 0;
    const rows = section === "low" || section === "done"
      ? doneInTimelineOrder(view.sections) : view.sections[section];
    const list = rows.filter(isSteppableRailRow);
    let next: UnifiedRailRow | undefined;
    if (!reviewingEdit && !openCall) {
      next = delta > 0 ? list[0] : list.at(-1);
    } else {
      const idx = current ? list.findIndex(r => r.key === current.key) : -1;
      if (idx >= 0) next = list[idx + delta];
      else next = delta > 0 ? list.find(r => r.at >= whereAt) : list.findLast(r => r.at < whereAt);
    }
    if (next) {
      if (next.isCall && next.callIndex !== undefined && pass && next.threadId === passThread?.id) {
        appLog("action", "step", { to: "call", call: callNo.get(next.callIndex), of: allCalls.length, change: pass.id, cut: next.callIndex });
      } else if (next.editRef) {
        appLog("action", "step", { to: "edit", change: next.editRef.changeId });
      }
      next.open?.();
    }
  }
  function stepEdit(delta: number) {
    return stepInRail(delta > 0 ? 1 : -1);
  }
  function callBeside(delta: number): { call: Call } | { edit: ThreadEdit } | undefined {
    if (!pass || !passThread) return undefined;
    // The rows of the tab the pass's block shows, a call or an edit. From nothing, ↓ starts on its first row and ↑ on its last.
    const stops = passStopsNow();
    const list = rowsOfTab(stops, tabShown(passList), "time");
    const next = openCall
      ? rowBeside(list, stops.find(stop => stop.call?.index === openCall.index), { at: listedAt.get(openCall.index) ?? openCall.start }, delta)
      : delta > 0 ? list[0] : list.at(-1);
    return stopTarget(next, row => row.find(passWaitsOrAsks) ?? row[0]!);
  }
  const unkeptEdit = (e: ThreadEdit) => !e.check && !reviewed(e) && !revisingEdit(e);
  const stillWaits = (waits: (e: ThreadEdit) => boolean) => (stop: Stop) => stop.call ? callWaitsOrAsks(stop.call) : !!stop.row?.some(waits);
  const waitingStops = rowsOfTab(focusStops, "you", focusOrder).filter(stillWaits(waitsOrAsks));
  // Keep on a low-risk row goes to the next low-risk row, wrapping to the earlier ones; on any other
  // row to the next one that waits, wrapping to the earlier ones.
  const lowStops = rowsOfTab(focusStops, "optional", focusOrder);
  const afterKeep = !reviewingEdit ? undefined
    : rowAfter(onLowRisk ? lowStops : waitingStops, hereStop, here!);
  // Keep reaches a moment as ↑ ↓ do: whole, at the edit it is named for, however much of it is kept already. The
  // first of its edits still to keep would open alone and unfold the moment.
  const momentLead = (edit: ThreadEdit) => threadTimeline.moments ? editsByRow.find(row => row.includes(edit))?.[0] ?? edit : edit;
  const nextAfterKeep = stopTarget(afterKeep, row => row.find(waitsOrAsks) ?? momentLead(row.find(unkeptEdit) ?? row[0]!));
  const nextEditAfterKeep = nextAfterKeep && "edit" in nextAfterKeep ? nextAfterKeep.edit : undefined;
  const nextCallAfterKeep = nextAfterKeep && "call" in nextAfterKeep ? nextAfterKeep.call : undefined;
  // Keep or Reject edit on a call goes on the same way: to the next row in Needs review's list.
  const openStops = listening && pass ? passStopsNow() : [];
  const callHereStop = listening ? openStops.find(stop => stop.call?.index === listening.index) : undefined;
  const callHere = listening ? { at: listedAt.get(listening.index) ?? listening.cut.start } : undefined;
  const passWaitingStops = rowsOfTab(openStops, "you", "time").filter(stillWaits(passWaitsOrAsks));
  const afterCallDecision = !listening || !pass ? undefined : rowAfter(passWaitingStops, callHereStop, callHere!);
  const nextAfterCallDecision = stopTarget(afterCallDecision, row => row.find(passWaitsOrAsks) ?? row[0]!);
  const onCall = !!openCall && !openCallBack && !reviewingEdit;
  const upcomingCall = onCall ? (nextAfterCallDecision && "call" in nextAfterCallDecision ? nextAfterCallDecision.call : undefined) : nextCallAfterKeep;
  const upcomingEdit = onCall ? (nextAfterCallDecision && "edit" in nextAfterCallDecision ? nextAfterCallDecision.edit : undefined) : nextEditAfterKeep;
  const editRevision = reviewingEdit ? revisingEdit(reviewingEdit) : undefined;
  const openWorkingTaskId = !editRevision && openRailRow?.pending ? openRailRow.workingTaskIds?.[0] : undefined;
  const editRevisionTask = editRevision ? tasks.find(t => t.id === editRevision.id)
    : openWorkingTaskId ? tasks.find(t => t.id === openWorkingTaskId) : undefined;
  const editSentBack = !!editRevision || !!openWorkingTaskId;
  // A revision that stopped to ask the editor something keeps its edit's card up, with the question on it. The edit is
  // still in the video as it was, so it plays and compares as before; only its decisions wait for the answer.
  const editAsks = editRevisionTask?.state === "waiting_for_user" && editRevisionTask.question ? editRevisionTask : undefined;
  // That question is answered in the message box while its edit is open.
  const answeringEdit = !!reviewingEdit && !!editAsks;
  const activeReview = workspaceActive && !source && (!editSentBack || !!editAsks);
  const [priorityRow, setPriorityRow] = useState<HoveredReviewRow>();
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout>;
    const unsubscribe = hoveredRow.subscribe(row => {
      clearTimeout(timer);
      // A pointer passing over the list on its way elsewhere doesn't displace a parked cut.
      timer = setTimeout(() => setPriorityRow(row), 120);
    });
    return () => { clearTimeout(timer); unsubscribe(); };
  }, [hoveredRow]);
  const forYouOrder = passForYouItems.map(item => `${item.kind}:${item.kind === "call" ? item.call.index : editKey(item.edit)}:${item.waiting ? 1 : 0}`).join(",");
  // Where ↑ goes from the open edit or call, so going back isn't cold either.
  const prevFromEdit = reviewingEdit ? editBeside(-1) : undefined;
  const prevFromCall = onCall ? callBeside(-1) : undefined;
  const previousEdit = reviewingEdit ? (prevFromEdit && "edit" in prevFromEdit ? prevFromEdit.edit : undefined)
    : prevFromCall && "edit" in prevFromCall ? prevFromCall.edit : undefined;
  const previousCall = onCall ? (prevFromCall && "call" in prevFromCall ? prevFromCall.call : undefined)
    : prevFromEdit && "call" in prevFromEdit ? prevFromEdit.call : undefined;
  const needSections = activeReview && !workingCache.cache?.url && !shownProject.mediaPaused &&
    (railView.sections.you.length > 0 || railView.sections.low.length > 0);
  const reviewSections = useMemo(() => {
    if (!needSections || !timeline || head !== timeline.version) return [];
    try { return planPlaybackSegments(shownProject, timeline); }
    catch { return []; } // An unplannable timeline is reported by the player when opened.
  }, [needSections, timeline, head, fps]); // eslint-disable-line react-hooks/exhaustive-deps
  const reviewQueue = useMemo(() => {
    if (!activeReview || !timeline || head !== timeline.version) return [];
    const queue = reviewPlaybackQueue(head, reviewSections);
    const addCall = (call?: CutAssessment) => {
      if (!pass || !call) return;
      const prior = returningCall?.index === call.index ? returningCall : undefined;
      const availableReview = prior ? review : liveReview;
      if (!availableReview) return;
      const target = callToPrepare(prior?.previous ?? pass, prior?.call ?? call, prior ? placed : placeCut(call), timeline,
        availableReview, cutDuration ?? undefined, prior ? listenRemovals : passRemovals);
      if (!target) return;
      if (openCall?.index === call.index && !preparedCall) {
        // The card already owns its cold draft and historical-version reads. Reuse them when they arrive.
        if (!callTimeline || (needsSingleCut && !single.preview) || (listening?.side === "after" && versionAfter && !savedAfter.timeline)) return;
        target.before = callTimeline;
        if (target.after && savedAfter.timeline) target.after = { ...target.after, version: savedAfter.timeline };
      }
      queue.addCut(callPlaybackKey(call.index, typeof target.before === "string" ? target.before : target.before.version), target);
    };
    const addEdit = (edit: ThreadEdit, thread: Thread | undefined, edits: readonly ThreadEdit[]) => {
      if (!edit.beforeCut || !thread) return;
      const base = edit === cutEdit ? cutBase : viewBaseOf(edit, thread, edits);
      const target = editToPrepare(edit, cutChange(edit, thread.changes), edits, afterOf, base);
      if (!target) return;
      if (edit === cutEdit) {
        if (!beforeTimeline || !appliedCut || (appliedSide === "after" && afterSource && !afterTimeline)) return;
        // The card has already placed it, on its earlier version or its own.
        target.before = beforeTimeline;
        target.cut = appliedCut;
        delete target.base;
        if (rebasedCut) target.nearby = [];
        if (target.after && afterTimeline) target.after = { ...target.after, version: afterTimeline, ...rebasedCut && { removed: undefined } };
      }
      queue.addCut(editPlaybackKey(edit, target.after && (typeof target.after.version === "string" ? target.after.version : target.after.version.version), base), target);
    };
    // An editor can open a cold card before its row is reached. Finish that audition file while its stream plays.
    if (openCall && (!openCallBack || returningCall) && !conflict) addCall(openCall);
    if (reviewingEdit) addEdit(reviewingEdit, focusThread, threadEdits);
    // Follow the same cross-request order as the review column, respecting whether Done is folded.
    // Only calls and removals need a separate Before/After plan. Other rows share the working stream.
    const byThread = new Map(threads.map(thread => [thread.id, thread]));
    const rows = [...railView.sections.you, ...railView.sections.low].filter(isSteppableRailRow);
    const calls = new Map(waitingCalls.map(call => [call.index, call]));
    const addRow = (row: UnifiedRailRow | undefined) => {
      if (!row) return;
      if (row.isCall) {
        if (row.threadId === passThread?.id && row.callIndex !== undefined) addCall(calls.get(row.callIndex));
        return;
      }
      const edit = row.editRef ?? row.members[0]?.edit;
      if (!edit || edit.rejected || rail.info(row.threadId)?.listLoaded === false) return;
      if (edit.beforeCut) {
        const thread = byThread.get(row.threadId);
        const edits = thread === focusThread ? threadEdits : thread === passThread ? passEditList : rail.info(row.threadId)?.edits;
        // The rail has the saved clock. The focused list may already have rebuilt the upcoming
        // comparison along with its neighbor, including any newer picture and sound.
        const ready = edit.comparisonPending ? edits?.find(e => !e.comparisonPending && matchesEdit(e, edit)) : edit;
        if (ready) addEdit(ready, thread, edits ?? [ready]);
        return;
      }
      if (!reviewSections.length) return;
      const check = edit.check ? edit.reviewRange ?? edit.checks?.findLast(c => c.reviewRange)?.reviewRange : undefined;
      const range = row.moment ? momentRange({ edits: row.members.map(m => m.edit) }) : row.continuousBroll ? row.stretch : edit.range;
      queue.addPassage(reviewPassage(edit, cutDuration ?? 0, range, check));
      // A single row can ask for several different moments.
      for (const cue of edit.checks ?? []) {
        if (cue.reviewRange && cue.reviewRange !== check) queue.addPassage(reviewPassage(edit, cutDuration ?? 0, range, cue.reviewRange));
      }
    };
    const hovered = priorityRow && rows.find(r => r.hover?.threadId === priorityRow.threadId &&
      r.hover.editKey === priorityRow.editKey && r.hover.call === priorityRow.call);
    const here = rows.findIndex(r => r.key === openRailRow?.key);
    const orderedRows = new Set([hovered, rows[here + 1], rows[here - 1], ...rows.slice(here + 2), ...rows.slice(0, here + 1)]);
    orderedRows.forEach(addRow);
    // The open request can have its located edits before the column reports its rows.
    addCall(upcomingCall);
    if (upcomingEdit) addEdit(upcomingEdit, onCall ? passThread : focusThread, onCall ? passEditList : threadEdits);
    // After the next one, the one before: the editor steps back less often than on.
    if (previousCall && !sentBack(previousCall.index)) addCall(previousCall);
    if (previousEdit && !(onCall ? passRevising : revisingEdit)(previousEdit)) addEdit(previousEdit, onCall ? passThread : focusThread, onCall ? passEditList : threadEdits);
    for (const item of passForYouItems) {
      if (!item.waiting) continue;
      if (item.kind === "call") addCall(item.call);
      else addEdit(item.edit, passThread, passEditList);
    }
    if (passThread?.id !== focusThread?.id) flaggedEdits.forEach(edit => addEdit(edit, focusThread, threadEdits));
    return queue.finish();
  }, [activeReview, timeline, head, railVersion, openRailRow?.key, threads, reviewSections, cutDuration, pass, review, liveReview, returningCall, placed, forYouOrder, openCall?.index, openCallBack, conflict, onCall, reviewingEdit, upcomingCall, upcomingEdit,
    flaggedEdits, threadEdits, passEditList, passEdits, passThread, focusThread, toWorkingCut, placing, priorityRow, previousEdit, previousCall,
    beforeTimeline, afterTimeline, appliedSide, madeBy, callTimeline, needsSingleCut, single.preview, listening?.side, versionAfter, savedAfter.timeline, !!preparedCall]); // eslint-disable-line react-hooks/exhaustive-deps
  const openVersion = versionBefore ?? head;
  const openCut = !activeReview ? undefined : beforeCut ?? (openCall && openVersion && heard ? { version: openVersion, removed: heard } : undefined);
  const openPlaybackKey = cutEdit ? editPlaybackKey(cutEdit, appliedAfterVersion, cutBase)
    : listening && beforeVersion ? callPlaybackKey(listening.index, beforeVersion) : undefined;
  const nextCutPlayback = usePrepareReview(shownProject, current.renderSettingsRevision, reviewQueue, draftCache, preparedCandidates,
    openCut && { ...openCut, key: openPlaybackKey });

  // ⌘Z takes a Keep back, and opens this edit again. It goes by the name its tag in the box has.
  const undoneEdit = (edit: ThreadEdit) => {
    const target = threadTimeline.selectedTarget;
    const named = target && (cutName(target) ?? targetName(target));
    return { edit: { changeId: edit.changeId, spot: edit.spot, ...(threadTimeline.single && { single: true }) },
      ...(named && { name: threadTimeline.selectedMoment ? `${threadTimeline.selectedMoment.edits.length} edits` : tagOf(named) }) };
  };
  const latestActions = useRef(actions);
  latestActions.current = actions;
  const overview = useMemo(() => {
    if (!timeline || timeline.version !== head) return undefined;
    if (!showReviewBar) return { marks: undefined };
    const marks = reviewBarMarks({ timeline, media, threads: ordered, reviews: backgroundReview, open: (thread, edit, part) => {
      latestActions.current.openEdit(thread, edit, undefined, true);
      setBarTarget({ threadId: thread.id, edit, part });
    } });
    return { marks };
  }, [showReviewBar, timeline, head, media, ordered, backgroundReview]);
  // The red mark picks one decision, even when its row groups several edits or is already in Done.
  const reviewingMark = !!barSelection && !!overview?.marks?.some(m => m.edit && editKey(m.edit) === editKey(barSelection.edit));
  /** Keep: a combined row of the column keeps every edit under it. */
  function keepShown() {
    if (!reviewingEdit || !focusThread) return;
    // A card opened from Done itself still has no Keep.
    const railRow = !openMoment ? rail.view().findForEdit(focusThread.id, reviewingEdit) : undefined;
    if (!reviewingMark && (railRow?.section === "done" || railRow?.section === "low" || !!openMoment)) { closeEdit(); return; }
    const kept = reviewingMark ? undefined : railRow;
    // K reaches the log as a bare key, and the button as "Keep": this says which edit was kept.
    appLog("action", "keep-edit", { edit: shownIndex + 1, of: threadEdits.length, change: reviewingEdit.changeId, flagged: !!reviewingEdit.check || undefined });
    // A combined row across requests keeps all of its underlying edits together.
    const byThread = new Map<string, Omit<ThreadEdit, "at">[]>();
    if (kept && kept.members.length > 0) {
      for (const member of kept.members) {
        const list = byThread.get(member.threadId);
        if (list) {
          if (!list.some(e => editKey(e) === editKey(member.edit))) list.push(member.edit);
        } else byThread.set(member.threadId, [member.edit]);
      }
    } else {
      byThread.set(focusThread.id, reviewingMark ? [reviewingEdit] : editsByRow[shownRow] ?? [reviewingEdit]);
    }
    const primaryEdits = byThread.get(focusThread.id) ?? [];
    const primaryFresh = notYetKept(current.id, focusThread.id, primaryEdits);
    const extraParts: { threadId: string; refs: Omit<ThreadEdit, "at">[] }[] = [];
    for (const [tid, edits] of byThread) {
      if (tid === focusThread.id) continue;
      const fresh = notYetKept(current.id, tid, edits);
      if (fresh.length) extraParts.push({ threadId: tid, refs: fresh });
    }
    let keptAny = false;
    if (primaryEdits.length && keepEdits(current.id, focusThread.id, primaryEdits, head ?? undefined)) {
      keptAny = true;
      if (primaryFresh.length > 1) recordEditReviews(current.id, primaryFresh, "keep");
      else recordEditReview(current.id, threadTimeline.selectedTarget, "keep");
    }
    for (const part of extraParts) {
      if (keepEdits(current.id, part.threadId, part.refs, head ?? undefined)) {
        keptAny = true;
        recordEditReviews(current.id, part.refs, "keep");
      }
    }
    if (keptAny) {
      const undone = undoneEdit(reviewingEdit);
      recordUndo({
        kind: "keep",
        word: reviewingEdit.marker ? "Done" : "Keep",
        projectId: current.id, branch: activeBranch, branchId: current.project.branchId,
        threadId: focusThread.id,
        refs: primaryFresh,
        ...(reviewingMark && { reviewBar: { part: selectedPart } }),
        ...(extraParts.length > 0 && { extraParts }),
        ...undone,
      });
    }
    if (reviewingMark) closeEdit();
    else moveOnFromShown();
  }
  /** Next row in the edits column after keeping the open edit. */
  function nextRailAfterKeep(): UnifiedRailRow | undefined {
    const view = rail.view();
    const current = (reviewingEdit && focusThread ? view.findForEdit(focusThread.id, reviewingEdit) : undefined)
      ?? (reviewingEdit ? view.findOpen() : undefined);
    const whereAt = reviewingEdit ? (reviewingEdit.at ?? reviewingEdit.range.start) : 0;
    const section = current?.section ?? (onLowRisk ? "low" : "you");
    if (section === "done" || section === "low") return undefined;
    const waits = view.sections.you.filter(r => isSteppableRailRow(r) && (r.needs || r.asks));
    return nextRowAfter(waits, current, whereAt);
  }
  /** Keep and Add go on to the next row that waits in Needs review, else the card closes. */
  function moveOnFromShown() {
    if (openMoment && reviewingEdit && nextEditAfterKeep && openMoment.edits.includes(nextEditAfterKeep)) {
      latestActions.current.playEdit(nextEditAfterKeep, true);
      return;
    }
    const next = nextRailAfterKeep();
    if (next) { next.open?.(); return; }
    closeEdit();
  }
  // Revising a waiting or auto-applied edit closes its card at the current timeline position.
  // A kept or working edit stays linked until the editor scrubs away.
  function moveOnFromRevised() {
    openingPaused.current = !player.isPlaying();
    try {
      if (reviewingEdit) {
        const section = openSectionBeforeWork.current.section ?? openRailRow?.section ?? tabShown(focusList);
        if (section === "you" || section === "low") {
          closeEdit();
          return;
        }
        const key = `edit:${editKey(reviewingEdit.previous[0] ?? reviewingEdit)}`;
        setAutoClearWorking(was => ({ key, seq: (was?.seq ?? 0) + 1 }));
        return;
      }
      if (!openCall || !pass || !passThread) return;
      const view = rail.view();
      const currentCallRow = view.findForCall(passThread.id, openCall.index);
      if ((openSectionBeforeWork.current.section ?? currentCallRow?.section ?? tabShown(passList)) !== "you") {
        if (listening) {
          const key = `call:${listening.key}`;
          setAutoClearWorking(was => ({ key, seq: (was?.seq ?? 0) + 1 }));
        }
        return;
      }
      player.pause();
      setListening(undefined);
    } finally {
      openingPaused.current = false;
    }
  }
  // ⌘Z takes back the editor's last Keep or revision, and the one before it on the next press. A Keep
  // taken back opens its edit again, where it waits on the editor.
  const threadsNow = useRef(threads);
  threadsNow.current = threads;
  // A call's Keep or Reject edit is taken back on the pass as it waits now: the call waits on the editor again, or is
  // decided as it was before, and opens on its card. A pass that has gone in holds every cut of it, so ⌘Z says why instead.
  const takeBackCall = async (step: CallStep) => {
    // With no pass waiting, none of its calls can be taken back: it says so once, and the next ⌘Z goes on past them.
    if (!pass) forgetCalls(current.id);
    if (!pass || deciding === pass.id) throw new Error("its pass has been applied since.");
    const index = callNow(pass, { changeId: step.changeId, cutIndex: step.index }, passThread?.changes ?? [], changes, tasks, footage);
    const call = allCalls.find(a => a.index === index);
    if (!call) throw new Error("that cut isn’t in the pass any more.");
    const { [call.index]: _decided, ...rest } = choicesOf(pass);
    // With a call waiting again, the pass is no longer set to go in when Scarlet finishes: its last call sets that.
    const saving = persistChoices(pass, step.was ? { ...rest, [call.index]: step.was } : rest, passRunning, step.was ? undefined : false, "undo");
    listenCall(pass, call);
    await saving;
  };
  const undoKeys = useRef({ undo: async () => {} });
  undoKeys.current.undo = async () => {
    const project = useProjectStore.getState().current;
    if (!project || project.id !== current.id) return;
    // Paused at the press: the player says Undoing… over a still picture, and nothing playing holds back the version
    // the undo puts back (which said "New edits ready · pause to see them" instead).
    player.pause();
    const headBefore = project.project.head;
    const sameMix = () => {
      const now = useProjectStore.getState().current;
      return now?.id === current.id && (now.project.branch ?? "main") === activeBranch && now.project.branchId === current.project.branchId;
    };
    const step = await undoLast(current.id, project, version => {
      if (!sameMix()) throw new Error("The open mix has changed.");
      return useProjectStore.getState().historyEdit(version, "revert");
    }, takeBackCall, {
      branch: activeBranch,
      getProject: () => sameMix() ? useProjectStore.getState().current ?? undefined : undefined,
      onTaskUpdated: task => useProjectStore.getState().applyEvent({ type: "task.updated", projectId: current.id, task }),
      // A Keep, Add or Reject edit taken back opens its edit again: the notice says it's done once that card is up.
      holdNotice: s => (s.kind === "keep" || (s.kind === "revision" && !!s.edit && !!s.threadId)) && threadsNow.current.some(t => t.id === s.threadId),
    });
    // A call taken back is open on its card already.
    if (!sameMix() || step?.kind === "call") return;
    if (step?.kind === "callAdjust") {
      const prior = useProjectStore.getState().current?.changes.find(c => c.id === step.replacedId);
      const cut = prior && stagedCuts(prior)[step.index];
      if (prior && cut) {
        player.pause();
        setListening(prev => ({ changeId: prior.id, index: step.index, cut, side: "after", take: (prev?.take ?? 0) + 1, key: `${prior.id}/${step.index}` }));
      }
      return;
    }
    // An undone version (such as taking back Reject edit or an edge adjust) takes effect right away even if the next
    // edit was already playing, so `useShownCut` doesn't hold the old head and reopen a stale rejected row.
    if (step && useProjectStore.getState().current?.project.head !== headBefore) {
      player.pause();
      takeUpLatest();
    }
    // A Keep, Add or Reject edit moved or closed the card: taken back, the card goes back to the edit it was about.
    const opened = step?.kind === "keep" ? step : step?.kind === "revision" && step.edit && step.threadId ? { threadId: step.threadId, edit: step.edit } : undefined;
    const thread = opened && threadsNow.current.find(t => t.id === opened.threadId);
    if (opened && thread) {
      const restored = step?.kind === "keep" ? step.reviewBar : undefined;
      latestActions.current.openEdit(thread, opened.edit, undefined, !!restored || opened.edit.single);
      if (restored) setBarTarget({ threadId: thread.id, edit: opened.edit, part: restored.part });
    }
  };
  const workspaceKeys = workspaceActive && !covered;
  useUndoShortcut(workspaceKeys, current.id, undoKeys);
  const undoFoot = <UndoError projectId={current.id} />;
  useEditCardShortcuts(workspaceKeys && !!reviewingEdit, stepEdit, closeEdit);

  // ↑ and ↓ step through the pass's Needs review items (calls and flagged edits), one at a time.
  const stopListening = () => { clearSpotlight(); player.pause(); setListening(undefined); };
  function stepCut(delta: number) {
    // ↑ and ↓ step through the column of edits, one row at a time.
    return stepInRail(delta > 0 ? 1 : -1);
  }
  // The suggestion on the card is the one being applied: it stays up until that lands.
  const applyingShown = !!suggestion && deciding === suggestion.id;
  // Capture phase, so ↑ and ↓ step between cuts while a pass waits for a call. ← and → pass through to the player.
  const reviewKeysOn = workspaceKeys && !!(passThread || suggestionThread) && !reviewingEdit;
  useCallCardShortcuts(reviewKeysOn, !!pass, { stepCut, stopListening, closeReview, listening: !!listening, suggestion: !!suggestion, applying: applyingShown,
    calls: passForYouItems.length > 0 });

  // Esc clears a highlighted pending spot edit before closing the Transcript.
  const escClosesPendingSpot = workspaceKeys && !!activePendingSpot && !reviewingEdit && !(reviewKeysOn && (!!listening || !!suggestion));
  useEscapeCloses(escClosesPendingSpot, () => setSelectedPendingSpot(undefined));
  // Esc closes the Transcript beside the player. A cut, an edit, a highlighted pending edit or a suggestion that's open takes Esc first.
  const escClosesTranscript = workspaceKeys && transcript && !reviewingEdit && !activePendingSpot && !(reviewKeysOn && (!!listening || !!suggestion));
  useEscapeCloses(escClosesTranscript, () => setTranscript(false));
  // Esc with no card or transcript open clears a question timeline highlight. The zoom stays where it is, as on closing an edit.
  const escClearsQuestionSpot = workspaceKeys && !!activeQuestionSpot && !activePendingSpot && !transcript && !reviewingEdit && !listening && !suggestion;
  useEscapeCloses(escClearsQuestionSpot, () => { player.pause(); setQuestionSpot(undefined); });
  // Esc with no card open clears a multi-edit chat reply spotlight.
  const escClearsSpotlight = workspaceKeys && !!spotlight && !activeQuestionSpot && !transcript && !reviewingEdit && !listening && !suggestion;
  useEscapeCloses(escClearsSpotlight, clearSpotlight);
  // In Notes mode, Esc goes back to the video, as the heading's button does. The Transcript beside it takes Esc first.
  useEscapeCloses(workspaceKeys && notesMode && !transcript, backToVideo);

  // Keep the newest message in view as replies arrive, unless the editor scrolled up to read.
  const chat = useRef<HTMLDivElement>(null);
  const follow = useRef(true);
  const lastActivity = ordered.length
    ? ordered.reduce((latest, t) => parseTimestamp(t.updatedAt) > parseTimestamp(latest) ? t.updatedAt : latest, ordered[0]!.updatedAt)
    : undefined;
  useChatAutoFollow(chat, follow, ordered.length, lastActivity, current.tasks.length);
  useLayoutEffect(() => {
    if (!conversation) return;
    follow.current = true;
    if (chat.current) chat.current.scrollTop = chat.current.scrollHeight;
    useUiStore.getState().focusComposer();
  }, [conversation?.id]);

  useAnswerVisibility(chat, conversation && conversations.unread, conversations.markRead);

  // The open edit's card sits right on top of the timeline, above the passage it cut, so watching the join and deciding
  // happen in one place: what the edit did and Scarlet's note on top, then the controls. Its
  // words open under that row, behind Show transcript. Keys show on hover, not in boxes.
  const removedLength = beforeCut ? beforeCut.removed.end - beforeCut.removed.start : 0;
  // Before was reached by a click on the timeline, in this cut's passage or another's.
  const cutSwitched = shownSide?.side === "before" && shownSide.at !== undefined;
  // A marker left for the editor changed nothing in the video: its card has nothing to compare or keep.
  const shownMarker = !!reviewingEdit?.marker;
  const hasTodo = shownMarker || !!reviewingEdit?.decision?.todo;
  const editDid = useMemo(() => {
    if (!compareChange || !reviewingEdit) return;
    const context = { timeline: resultVersion ? savedResult : timeline, before: shownChangeBefore, media, fps };
    const pair = editComparison(compareChange, reviewingEdit, context);
    if (pair) return pair;
    // A graphic's title describes it better than incidental camera changes saved with it.
    const detail = reviewingEdit.kind === "graphic" ? editRowTitle(reviewingEdit).trim()
      : editDetail(compareChange, reviewingEdit, context)
        ?? (compareChange.author.type === "human" && threadTimeline.originalChange !== compareChange
          ? editDetail(threadTimeline.originalChange, reviewingEdit, context) : undefined);
    return detail ? { after: detail } : undefined;
  }, [compareChange, reviewingEdit, timeline, resultVersion, savedResult, shownChangeBefore, media, fps, threadTimeline.originalChange]);
  const skippedInCard = useMemo(() => stagedAround.length ? [...otherCuts, ...stagedAround.map(c => c.removed)] : otherCuts,
    [otherCuts, stagedAround]);
  // The transcript stays folded away. Its icon on the card opens it for this edit only.
  const scriptKey = reviewingEdit && beforeCut ? editKey(reviewingEdit) : undefined;
  const scriptOpen = !!scriptKey && scriptFor === scriptKey;
  // B-roll from the web says where it came from, behind its own icon, and folds again on the next edit as a cut's words do.
  const shownSource = reviewingEdit && !beforeCut
    ? editSource(openContinuousBroll ? { ...reviewingEdit, kind: "broll", range: openContinuousBroll.range } : reviewingEdit, timeline ?? undefined, media)
    : undefined;
  const sourceKey = shownSource && `source ${editKey(reviewingEdit!)}`;
  const sourceOpen = !!sourceKey && scriptFor === sourceKey;
  // Reject edit is about the open edit, whatever the message box is aimed at just then: a message
  // still being written may be about another one.
  const openTarget = reviewingEdit && shownChange && focusThread ? threadTimeline.selectedTarget : undefined;
  // An edit another request made, open here because this request flagged it, is saved or rejected from here too.
  const appliedTarget = openTarget && focusChanges
    .some(c => c.id === openTarget.changeId && c.state === "approved") ? openTarget : undefined;
  // An edit sent back for revision has no card until its new version lands: its note and its decisions are about the
  // version on its way out, and its row in the chat says Scarlet is on it. It stays open meanwhile: the message box is
  // still aimed at it, ↑ ↓ step on and Esc closes it.
  // One × rejects one edit (2026-11-19: the editor rejected a moment of two pause cuts, meaning one). On a moment's
  // card that is the edit the card is named for, and the card then stays on what is left of the moment. On a combined
  // continuous B-roll section row, one × rejects the whole continuous B-roll section.
  const rejectTarget = useMemo(() => {
    const base = appliedTarget && threadTimeline.selectedAlone;
    if (!base || !reviewingEdit || !openContinuousBroll || openContinuousBroll.members.length <= 1) return base;
    const others = openContinuousBroll.members
      .filter(m => !matchesEdit(m.edit, reviewingEdit))
      .map(m => ({ changeId: m.edit.changeId, spot: m.edit.spot, label: m.edit.label }));
    return {
      ...base,
      time: openContinuousBroll.range.start,
      end: openContinuousBroll.range.end,
      label: openContinuousBroll.label,
      ...(others.length > 0 && { momentEdits: others }),
    };
  }, [appliedTarget, threadTimeline.selectedAlone, reviewingEdit, openContinuousBroll]);
  // The engine puts back what it can with no request to Scarlet: the open edit (or every edit of a continuous B-roll section),
  // placed on the video as it runs now. A cut says where its join is and what it took out.
  const rejectedEdits = useMemo(() => {
    if (!appliedTarget?.version || !reviewingEdit) return;
    const targets = openContinuousBroll && openContinuousBroll.members.length > 1
      ? openContinuousBroll.members.map(m => m.edit as ThreadEdit)
      : [reviewingEdit];
    return targets.map(e => ({ changeId: e.changeId, spot: e.spot, label: e.label, range: e.range,
      ...(e.previous.length > 0 && { revised: true }),
      ...(e.marker && { marker: true }),
      ...(e.beforeCut && e.at !== undefined && { at: e.at, before: { version: e.beforeCut.version, removed: e.beforeCut.removed } }) }));
  }, [appliedTarget?.version, reviewingEdit, openContinuousBroll]);
  const editOpen = !!reviewingEdit;
  const openEditKey = reviewingEdit && editKey(reviewingEdit);
  // Opening a Safe or Working edit unfolds its section.
  // Manually refolding that section while the same edit stays open keeps it folded,
  // and an already-open edit moving into Working does not expand a collapsed Working section.
  const lastUnfoldedSection = useRef<{ openKey?: string; key?: string }>({});
  const openDisplaySection = openRailRow ? (railView.display.sectionOf(openRailRow.key) ?? openRailRow.section) : undefined;
  useEffect(() => {
    const sec = openDisplaySection;
    const openKey = reviewingEdit && focusThread ? `${focusThread.id}:${openEditKey}` : openCall && pass ? `call:${pass.id}:${openCall.index}` : undefined;
    const prev = lastUnfoldedSection.current;
    if (!openKey) { lastUnfoldedSection.current = {}; return; }
    if (sec !== "working" && sec !== "low") {
      lastUnfoldedSection.current = { openKey };
      return;
    }
    const key = `${sec}:${openKey}`;
    if (prev.key === key) return;
    lastUnfoldedSection.current = { openKey, key };
    if (sec === "working" && prev.openKey === openKey) return;
    revealRailSections([sec]);
  }, [openDisplaySection, reviewingEdit, focusThread, openEditKey, openCall, pass]);
  // The edit that's open, for a rejection that lands after the editor stepped on: only the edit it was sent from closes.
  const openEditNow = useRef(openEditKey);
  openEditNow.current = openEditKey;
  const beginEngineReject = () => {
    threadTimeline.leave();
  };
  // The engine didn't put it back after all: Scarlet is asked next, and the hold comes off.
  const cancelEngineReject = () => {
    threadTimeline.stay();
  };
  // Rejecting an edit — whether the engine puts it back at once or asks Scarlet to — closes the card and shows the
  // timeline without that edit instead of moving to the next one (the editor asked on 2026-11-30).
  const finishAfterReject = (version?: string) => {
    // An edit the editor stepped to meanwhile stays open: the rejection wasn't about it.
    if (openEditNow.current !== openEditKey) return;
    if (version) {
      player.pause();
      takeUpLatest();
      if (!cutKey && reviewingEdit) {
        const at = usePlayerStore.getState().time;
        const range = openContinuousBroll?.range ?? reviewingEdit.range;
        const start = reviewingEdit.at ?? range.start;
        if (reviewingEdit.kind === "insert" || at < range.start || at > range.end) {
          player.seek(start, true);
        }
      }
    }
    closeEdit();
  };
  // A rejected edit opened again from its row shows where it was and says so: nothing of it is left to keep, revise or reject.
  const rejectedCard = reviewingEdit && reviewingEdit.rejected && focusThread
    ? <RejectedEditCard edit={reviewingEdit} /> : undefined;
  // Needs your answer on the card puts the message box on the question, bringing along anything written. Answering is
  // in the chat. The card identifies its own revision even when other questions are waiting in the same thread.
  const answerEdit = !editAsks || !focusThread ? undefined
    : () => settleAim.current("take");
  const openEditRow = reviewingEdit && focusThread ? railView.findForEdit(focusThread.id, reviewingEdit) : undefined;
  // Opening a pending red mark offers Keep on the existing card, including for automatically applied edits.
  const editAppliedInDone = !reviewingMark && !!reviewingEdit && !!focusThread && (
    openEditRow ? openEditRow.section === "low" || (openEditRow.section === "done" && !!openEditRow.safeEdit)
      : hereStop?.place === "optional" || (!reviewingEdit.check && !reviewingEdit.marker
        && !decidedCallEditKeys.has(editKey(reviewingEdit))
        && !(shownChange && (shownChange.appliedReview || shownChange.approvedSpots)))
  );
  // Keep on an edit that is already Done's has nothing left to keep, so the card doesn't offer it there.
  const editAlreadyKept = !reviewingMark && !editAppliedInDone && !!reviewingEdit && !!focusThread && (!openMoment || reviewed(reviewingEdit))
    && openEditRow?.section === "done";
  const editCard = reviewingEdit && !reviewingEdit.rejected && shownChange && focusThread && (!editSentBack || !!editAsks)
    ? <AppliedEditCard projectId={current.id} focusThread={focusThread} reviewingEdit={cardEdit ?? reviewingEdit}
        editDid={editDid} selectedMoment={threadTimeline.selectedMoment} skippedInCard={skippedInCard} showCutResult={showCutResult}
        shownMarker={shownMarker} reviewRange={reviewRange && (selectedPart ?? reviewRange)} checkIndex={threadTimeline.checkIndex} onChooseCheck={threadTimeline.chooseCheck} visiting={visiting}
        beforeCut={beforeCut} cutBeforeTimeline={cutBefore.timeline} cutBeforeError={cutBefore.error} onRetryCutBefore={cutBefore.retry}
        media={media} removedLength={removedLength} otherCuts={otherCuts} scriptKey={scriptKey} scriptOpen={scriptOpen}
        onToggleScript={() => setScriptFor(scriptOpen ? undefined : scriptKey)} shownSource={shownSource} sourceKey={sourceKey}
        sourceOpen={sourceOpen} onToggleSource={() => setScriptFor(sourceOpen ? undefined : sourceKey)} cutSwitched={cutSwitched} cutTake={shownSide?.take}
        appliedSide={appliedSide} workspaceActive={workspaceActive} cutKey={cutKey} onChooseCutSide={chooseCutSide}
        setCompareHost={setCompareHost} onRevise={() => actions.revise(focusThread, shownChange)}
        onKeep={editAppliedInDone ? undefined : keepShown} kept={editAlreadyKept} asking={editAsks && { run: editAsks, answer: answerEdit }}
        // Add asks Scarlet to make or find what the to-do says to add. Its row says Adding… meanwhile, ⌘Z takes the request
        // back as it does a revision, and the card goes on as Keep does, so a run of to-dos is one press each. It goes on
        // at the press, not once the request is in, so a quick run of A presses adds every to-do and skips none.
        onPressAdd={hasTodo && !reviewed(reviewingEdit) ? () => {
          follow.current = true;
          appLog("action", "add-todo", { edit: shownIndex + 1, of: threadEdits.length, change: reviewingEdit.changeId });
          if (openEditNow.current === openEditKey) moveOnFromShown();
        } : undefined}
        onSentAdd={hasTodo && !reviewed(reviewingEdit) ? task => {
          const named = rejectTarget && (cutName(rejectTarget) ?? targetName(rejectTarget));
          recordUndo({ kind: "revision", word: "Add", projectId: current.id, branch: activeBranch, branchId: current.project.branchId, taskId: task.id, threadId: focusThread.id,
            edit: { changeId: reviewingEdit.changeId, spot: reviewingEdit.spot, ...(threadTimeline.single && { single: true }) },
            ...(named && { name: tagOf(named) }) });
        } : undefined}
        // An Add that couldn't be sent brings its to-do's card back, with the reason, so it isn't lost behind the next one.
        onFailedAdd={() => latestActions.current.openEdit(focusThread, reviewingEdit)}
        appliedTarget={appliedTarget} rejectTarget={rejectTarget} openEditKey={openEditKey} rejectedEdits={rejectedEdits}
        // From the press, hold the card steady while the engine puts the edit back.
        onEngineReject={asked => asked ? beginEngineReject() : cancelEngineReject()}
        onSentReject={sent => {
          follow.current = true;
          appLog("action", "reject-edit", { edit: shownIndex + 1, of: threadEdits.length, change: reviewingEdit.changeId });
          // ⌘Z takes the rejection back as it does a revision, and the card goes back to this edit.
          const named = cutName(rejectTarget!) ?? targetName(rejectTarget!);
          recordUndo({ kind: "revision", word: "Reject", projectId: current.id, branch: activeBranch, branchId: current.project.branchId, taskId: sent.task?.id, version: sent.version, threadId: focusThread.id,
            edit: { changeId: reviewingEdit.changeId, spot: reviewingEdit.spot, ...(threadTimeline.single && { single: true }) },
            ...(named && { name: tagOf(named) }) });
          finishAfterReject(sent.version);
        }} /> : undefined;

  // A call the pass wasn't sure about opens the same card, as the same single row: Scarlet's reason, then Revise (R),
  // Keep (K) and Reject edit (X), the × after them. The last call applies the pass. A call sent back for revision keeps its
  // note and Before/After, and says Scarlet is on it where the decisions were.
  const savedHistory = (openCall && revisions?.get(openCall.index)) ?? noRevisions;
  const callHistory = returningCall ? savedHistory.slice(0, -1) : savedHistory;
  const callLength = heard ? lengthLabel(heard.end - heard.start) : openCall && lengthLabel(openCall.end - openCall.start);
  const callKey = pass && openCall && listening ? listening.key : undefined;
  // A call's range is on the pass's version. Its words are read on the working cut while that is the pass's version,
  // or once the cut is placed on a working cut that has moved on. A cut that isn't there as it was staged is read
  // on the pass's own version, which still has its footage.
  const callWords = !pass || !openCall || !listening || !timeline ? undefined
    : conflict || cutOverride ? heard && callTimeline && { timeline: callTimeline, range: heard }
    : heard && (timeline.version === pass.fromVersion || toWorkingCut) ? { timeline, range: heard }
    : stagedOn.timeline && !heard ? { timeline: stagedOn.timeline, range: listening.cut } : undefined;
  const callScriptOpen = !!callKey && scriptFor === callKey && (!conflict || !!heard);
  // Where the call's cut is in the video: the time its row in the list leads with, so its card names it the same way.
  const callAt = openCall ? listedAt.get(openCall.index) ?? (heard ?? placeCut(openCall))?.start : undefined;
  const callCard = !editOpen && pass && openCall && listening
    ? <CallCard projectId={current.id} pass={pass} openCall={openCall} listening={listening}
        callAt={callAt !== undefined ? distinctClock(callAt, [...listedAt.values()]) : undefined} callHistory={callHistory} callWords={callWords} callLength={callLength!} callKey={callKey}
        callScriptOpen={callScriptOpen} media={media} conflict={!!conflict} heard={heard} visit={visit} decideError={decideError}
        placing={placing} stagedOnError={stagedOn.error} onRetryStagedOn={stagedOn.retry} workspaceActive={workspaceActive}
        onToggleSide={() => listenSide(listening.side === "after" ? "before" : "after")}
        onToggleScript={() => setScriptFor(callScriptOpen ? undefined : callKey)} openCallBack={openCallBack}
        callRun={cutRuns.get(openCall.index)} onAnswerCut={answeringCut && passThread ? () => actions.reply(passThread, rechecking) : undefined}
        choice={passChoices[openCall.index]} deciding={!!deciding} onDecide={choice => void decideCut(choice)} onRevise={reviseReview} /> : undefined;

  // A suggestion that isn't a dialogue pass opens the same card on top of the timeline, as the same single row:
  // Scarlet's words for it, the Before icon, then Revise (R) and Apply (A). Esc closes it.
  const suggestionNote = suggestion && (suggestion.reason
    || [...new Set(suggestion.timelineEdits?.flatMap(edit => edit.reason ? [edit.reason] : []))].join(" ")
    || suggestion.description);
  const suggestCard = !editOpen && !callCard && suggestion && suggestionThread
    ? <SuggestionCard suggestionId={suggestion.id} note={suggestionNote!} stripError={stripError} side={side}
        workspaceActive={workspaceActive} onToggleSide={() => setSide(side === "after" ? "before" : "after")}
        onRevise={reviseReview} applyingShown={applyingShown} deciding={!!deciding} onApply={() => void approveReview(suggestion)} /> : undefined;

  // Esc closes what opened last. A cut or an edit opened from a conversation closes it, and one left open under it comes
  // back when the conversation closes; a suggestion played from the conversation's lines closes before the conversation.
  const [underConversation, setUnderConversation] = useState<{ conversation?: string; suggestion?: string }>({});
  if (underConversation.conversation !== conversation?.id) setUnderConversation({ conversation: conversation?.id, suggestion: suggestion?.id });
  const suggestionOverConversation = !!conversation && !!suggestCard && suggestion!.id !== underConversation.suggestion;

  // The chat is one conversation and stays where it is. A cut or an edit that's open has its words and its controls on
  // its card; the message box is aimed at it.
  const pinnedOtherQuestion = pinnedQuestionTask && pinnedQuestionTask.id !== asking?.id ? pinnedQuestionTask : undefined;
  const itemThread = callCard ? passThread : editOpen ? focusThread : undefined;
  const openCardKey = callCard ? `call:${listening!.key}`
    : editOpen ? `edit:${editKey(reviewingEdit!.previous[0] ?? reviewingEdit!)}`
    : undefined;
  const selected = answeringCut && callCard ? `ask:${rechecking!.id}` : answeringEdit ? `ask:${editRevisionTask!.id}` : callCard ? `call:${listening!.key}/${versionBefore ?? ""}` : editOpen ? `edit:${editKey(reviewingEdit!)}` : pinnedOtherQuestion ? `ask:${pinnedOtherQuestion.id}` : asking ? `ask:${asking.id}` : "new";
  // Stable identity of what the box would aim at on its own, without `versionBefore` or a revision's newer changeId,
  // so background edits completing don't look like picking another revision.
  const openAimKey = answeringCut && callCard ? `ask:${rechecking!.id}`
    : answeringEdit ? `ask:${editRevisionTask!.id}`
    : callCard ? `call:${listening!.key}`
    : editOpen ? `edit:${editKey(reviewingEdit!.previous[0] ?? reviewingEdit!)}`
    : notesMode ? undefined
    : pinnedOtherQuestion ? `ask:${pinnedOtherQuestion.id}`
    : asking ? `ask:${asking.id}`
    : undefined;
  const aimedNow = agentContext && agentContext !== "whole" ? agentContext : undefined;
  const liveAnsweredQuestion = !aimedNow?.changeId && replyThread && replyQuestion
    ? questions.find(q => sameWaitingQuestion(replyQuestion, q) && replyThread.tasks.some(x => x.id === q.id))
    : undefined;
  const liveAnsweredQuestionRef = useRef<Task | undefined>(undefined);
  liveAnsweredQuestionRef.current = liveAnsweredQuestion;
  const replyQuestionGone = !aimedNow?.changeId && !!replyQuestion && !liveAnsweredQuestion;

  // The message box talks to the cut or edit that's open; with none open it answers Scarlet's question, else starts a
  // new edit. A message being written stays aimed where it was, so moving to another cut never sends a half-written
  // note there; once it lands, the box follows again.
  // A suggestion's card isn't what the box talks to until Revise (R) on it aims the box there. That aim is for the card,
  // and goes when it closes.
  const openSuggestion = suggestCard ? suggestion!.id : undefined;
  itemIsOpen.current = !!itemThread || !!openSuggestion;
  const editAim = (edit: ThreadEdit, change: Change): { target: AgentContext; label: string } => {
    const target = threadTimeline.selectedTarget;
    const moment = threadTimeline.selectedMoment;
    if (target && openContinuousBroll) {
      const others = openContinuousBroll.members
        .filter(m => !matchesEdit(m.edit, edit))
        .map(m => ({ changeId: m.edit.changeId, spot: m.edit.spot, label: m.edit.label }));
      return {
        target: {
          ...target,
          time: openContinuousBroll.range.start,
          end: openContinuousBroll.range.end,
          label: openContinuousBroll.label,
          ...(others.length > 0 && { momentEdits: others }),
        },
        label: `“${openContinuousBroll.label}” at ${clockLabel(openContinuousBroll.range.start)}`,
      };
    }
    if (target) return { target, label: `${moment ? `${moment.edits.length} edits` : `“${edit.label}”`} at ${clockLabel(edit.at ?? edit.range.start)}` };
    return { label: "this whole edit", target: wholeEdit(change) };
  };
  /**
   * Aim the box at what's open. "moved": something else opened or closed. "sent": a message landed and the box is free.
   * "take": the editor asked for the message being written to come along. "new": the editor took the tag off the box,
   * so the message starts a new edit, whatever is open.
   */
  const settleAim = useRef<(why: "moved" | "sent" | "take" | "new") => void>(noop);
  // What opened, closed or was sent while a spoken message held the box. Once it is out, the box follows that.
  const heldForVoice = useRef<{ why: "moved" | "sent"; aim: number }>(undefined);
  // Whether a queued request's words are in the box to change. They hold it too.
  const heldForWords = useRef(false);
  settleAim.current = why => {
    if (conversation && (why === "moved" || why === "sent")) return;
    if (conversation) closeConversation();
    const ui = useUiStore.getState();
    // Clearing an edit in the combined list starts an independent conversation.
    // Leave any unfinished revision with its edit, including when returning from a thread.
    // An answer whose question disappeared must travel with the box, never into the next question.
    const parkRevision = why === "new" && !!replyTo && !replyQuestionGone;
    const carry = why === "take" || (why === "new" && !parkRevision);
    // A message being spoken can't be brought along: its recording is in this box, and aiming the box elsewhere builds
    // it again, which would drop it. The tag's × waits until it is out.
    if (carry && ui.speaking) return;
    // Only spaces or line breaks are no message to keep aimed: opening an edit takes the aim off such a box, as off an
    // empty one, so it follows what's open the same way.
    if (!carry && !parkRevision && ui.agentDraft.trim()) return;
    // A queued request's words being changed keep the box as well: aiming it elsewhere builds it again, which pulls the
    // caret back into it, and the next Esc would throw the new words away. The box follows what opened once they are done.
    if (!carry && heldForWords.current) return;
    // A message being spoken is held the same way, from the moment the microphone is asked for until it is sent:
    // aiming the box elsewhere builds it again, which would drop the recording, or send the rest of what is said as an
    // answer to a question that arrived meanwhile. Words typed and sent while it is recorded don't free the box either.
    // Once it has gone out, or was dropped, the box follows what opened.
    if (ui.speaking) {
      heldForVoice.current = { why: why === "sent" ? "sent" : heldForVoice.current?.why ?? "moved", aim: aims.current };
      return;
    }
    heldForVoice.current = undefined;
    // The box is built again when its request changes, which drops the caret. When the editor moved the message by
    // hand, or was typing in the box, what they type next still goes into it, not to A, S, R or K on the open card.
    const typing = carry || !!document.activeElement?.closest(".composer-input");
    if (why === "take") dismissedAim.current = undefined;
    const closedForSpot = why === "sent" && closedForPendingSpot.current;
    if (closedForSpot) closedForPendingSpot.current = false;
    const dismissed = !!openAimKey && dismissedAim.current === openAimKey;
    const aim: { thread?: Thread; question?: Task; target?: AgentContext; label?: string } = why === "new" || dismissed ? {}
      : closedForSpot ? (notesMode ? {} : { thread: askThread, question: asking })
      : answeringCut && callCard ? { thread: passThread, question: rechecking }
      : answeringEdit && focusThread ? { thread: focusThread, question: editRevisionTask }
      : callCard && passThread
      ? { thread: passThread, ...cutTarget(pass!, listening!.index, listening!.cut) }
      : editOpen && focusThread && shownChange ? { thread: focusThread, ...editAim(reviewingEdit!, shownChange) }
      // In Notes mode the box takes notes: a waiting question is answered from its Answer in the chat.
      : notesMode ? {} : pinnedOtherQuestion ? { thread: pinnedQuestionThread, question: pinnedOtherQuestion } : { thread: askThread, question: asking };
    // The box is already on this request/question (or on New edit). An aim the editor made there by hand stays as it is; one
    // left from a cut or an edit that has since closed doesn't.
    if (why === "moved" && !aim.target && replyTo === aim.thread?.id && sameWaitingQuestion(replyQuestion, aim.question) && !aimForItem.current) return;
    const text = carry ? ui.agentDraft : "";
    // A stretch marked on the ruler stays with the box as it is aimed elsewhere, until it is sent or taken off.
    const marked = why === "sent" ? undefined : markedRangeOf(ui.agentContext);
    // The message moves with the aim: nothing of it is left behind for the request it was on.
    if (carry) { ui.setAgentContext(null); ui.setAgentDraft(""); }
    countAim();
    openDraft(current.id, noteDraft ?? aim.thread?.id);
    const box = useUiStore.getState();
    aimForItem.current = !!aim.target;
    setReplyTo(aim.thread?.id);
    setReplyQuestion(aim.question);
    if (typing) ui.focusComposer();
    // A message saved for this request comes back as it was aimed.
    if (!carry && box.agentDraft.trim()) return setTargetLabel(undefined);
    setTargetLabel(aim.target ? aim.label : undefined);
    // A message the editor made a new edit, by the tag's × or the line above the box, is about the whole video: typing
    // on doesn't pin it to the playhead.
    box.setAgentContext(marked ? withMarkedRange(aim.target, marked) : aim.target ?? (carry && !aim.thread ? "whole" : null));
    if (text) box.setAgentDraft(box.agentDraft ? `${box.agentDraft} ${text}` : text);
  };
  const prevAimAgain = useRef(aimAgain);
  const prevAimNav = useRef({ card: openCardKey, notesMode, aimAgain });
  // Before the page is drawn, so the box never shows a moment of what it was aimed at before.
  useLayoutEffect(() => {
    const prev = prevAimNav.current;
    const navigated = prev.card !== openCardKey || prev.notesMode !== notesMode || prev.aimAgain !== aimAgain;
    prevAimNav.current = { card: openCardKey, notesMode, aimAgain };
    if (aimAgain !== prevAimAgain.current) {
      prevAimAgain.current = aimAgain;
      dismissedAim.current = undefined;
    } else if (dismissedAim.current && dismissedAim.current !== openAimKey) {
      dismissedAim.current = undefined;
    }
    // While the editor is already answering a live waiting question and didn't navigate to another
    // cut/edit or mode, newly arriving questions join the back of the queue instead of switching away.
    if (conversation && navigated && !heldForWords.current) closeConversation();
    if (!navigated && liveAnsweredQuestionRef.current) return;
    settleAim.current("moved");
  }, [selected, openAimKey, openCardKey, aimAgain, notesMode, replyQuestionGone, conversation?.id]);
  // Revise (R) on a suggestion's card aimed the box there. That aim goes when the card closes, as one made for a cut
  // or an edit does.
  useLayoutEffect(() => { if (aimForItem.current) settleAim.current("moved"); }, [openSuggestion]);
  // An answer being written when its question goes away, as when the request is stopped, has no question to go to. With
  // nothing open it starts a new edit, as the box does then, and keeps its words: no tag names a reply to that request.
  const asked = liveAnsweredQuestion ? { threadId: replyThread!.id, taskId: liveAnsweredQuestion.id } : undefined;
  const [sendingAnswer, setSendingAnswer] = useState<string>();
  const wasAsked = useRef(asked);
  useLayoutEffect(() => {
    if (asked) { wasAsked.current = asked; return; }
    const was = wasAsked.current;
    if (!was || sendingAnswer === was.taskId) return;
    wasAsked.current = undefined;
    // Another window can answer the question while this one still holds its draft. A local Send first clears
    // the words it actually submitted; any words still here have lost their recipient.
    if (!conversation && replyTo === was.threadId && !aimForItem.current && useUiStore.getState().agentDraft.trim()) settleAim.current("new");
  }, [asked?.taskId, sendingAnswer]); // eslint-disable-line react-hooks/exhaustive-deps
  const speaking = useUiStore(s => s.speaking);
  useLayoutEffect(() => {
    const held = heldForVoice.current;
    if (speaking || !held) return;
    heldForVoice.current = undefined;
    // The editor aimed the box themselves since (Revise, a row's message): that aim stands.
    if (aims.current !== held.aim) return;
    settleAim.current(held.why);
  }, [speaking]);
  /**
   * Words chosen in the transcript ("Ask about this"), with a call or an edit open. Words in the open cut or edit's
   * passage (including the words flanking a cut in its audition, outside other cuts) are about it: the message revises
   * that one cut or edit, and says where the editor was looking. Words anywhere else start a new edit about them, as
   * they do with nothing open. Either way the message being written comes along. Left on the open request, the words
   * would name no cut or edit, and the message would go to the whole request.
   */
  const askAbout = (words: AgentContext) => {
    const overlaps = (r: TimeRange) => words.end !== undefined && words.time < r.end && words.end > r.start;
    if (callCard && pass && listening) {
      const cut = callView?.cut ?? heard;
      const listen = playedAudition ?? audition;
      const otherCallCuts = [
        ...(callView ? callView.shown.map(r => r.removed) : []),
        ...allCalls.flatMap(c => {
          if (c.index === listening.index) return [];
          const placed = placeCut(c);
          if (!placed) return [];
          if (!callView) return [placed];
          const start = callView.toBase(placed.start), end = callView.toBase(placed.end);
          return start !== null && end !== null && end > start ? [{ start, end }] : [];
        }),
      ];
      const inCall = !!cut && !words.mediaId && words.version === (callView?.version ?? pinnedCallVersion ?? head)
        && (overlaps(cut) || (!!listen && overlaps(listen) && !otherCallCuts.some(overlaps)));
      settleAim.current(inCall ? "take" : "new");
      // Only a box that leaves a request gets taken off words by that move; one already on a new edit keeps no note.
      if (!inCall && replyTo) askedWords.current = words;
      const aim = inCall ? { ...cutTarget(pass, listening.index, listening.cut).target,
        version: words.version, time: words.time, end: words.end, clipIds: words.clipIds, label: words.label } : words;
      if (inCall) wordsInCall.current = aim;
      useUiStore.getState().setAgentContext(aim);
      return;
    }
    if (editOpen && reviewingEdit && shownChange && focusThread) {
      const version = appliedCut && !afterFallback ? beforeCut!.version : afterFallback ? (afterSource?.version ?? head) : draftVersion ?? head;
      const inEdit = !words.mediaId && words.version === version && (appliedCut && !afterFallback
        ? overlaps(appliedCut) || (!!appliedListen && overlaps(appliedListen) && !otherCuts.some(overlaps))
        : overlaps(openContinuousBroll?.range ?? reviewingEdit.range));
      settleAim.current(inEdit ? "take" : "new");
      if (!inEdit && replyTo) askedWords.current = words;
      const aim = inEdit ? { ...editAim(reviewingEdit, shownChange).target,
        version: words.version, time: words.time, end: words.end, clipIds: words.clipIds, label: words.label } : words;
      useUiStore.getState().setAgentContext(aim);
    }
  };
  // A request about an edit is named as that edit's row is: "the cut at 2:05". The row is in hand while its request
  // has the timeline, so the name is kept from then. With the timeline on another request, or on none, the name must
  // not turn into "the edit at" where the request's passage starts: the box, the queue and the chat say the same words.
  const targetNames = useRef(new Map<string, string>());
  const targetTimes = useRef(new Map<string, number>());
  const targetName = (about: AgentContext & object | Task["context"]) => {
    const { changeId, editIndex } = about;
    const key = changeId !== undefined && editIndex !== undefined ? `${changeId}/${editIndex}` : undefined;
    // A rejected edit open from its row is placed on the video as it runs now too: its tag has its row's time.
    const placedEdits = threadTimeline.rejected.length ? [...threadEdits, ...threadTimeline.rejected] : threadEdits;
    if (key && !placedEdits.some(e => matchesEdit(e, { changeId: changeId!, spot: editIndex! }))) {
      const kept = targetNames.current.get(key);
      if (kept) return kept;
      // Not listed since Scarlet opened: the request's own saved list still says whether it took footage out.
      const own = threads.find(t => t.changes.some(c => c.id === changeId));
      return revisionTarget({ context: about } as Task, changes, own && threadEditList(own, media, changes));
    }
    const name = revisionTarget({ context: about } as Task, changes, placedEdits);
    if (key && name) targetNames.current.set(key, name);
    if (key) {
      const edit = placedEdits.find(e => matchesEdit(e, { changeId: changeId!, spot: editIndex! }));
      if (edit) targetTimes.current.set(key, edit.at ?? edit.range.start);
    }
    return name;
  };
  // Exact time for a time-bearing tag ("Cut at 2:05", "Edit at 0:11"), so the pill above the box shows milliseconds.
  const targetTimeOf = (about: AgentContext & object) => {
    const { changeId, editIndex, cutIndex } = about;
    if (editIndex !== undefined && changeId !== undefined) {
      const key = `${changeId}/${editIndex}`;
      const placedEdits = threadTimeline.rejected.length ? [...threadEdits, ...threadTimeline.rejected] : threadEdits;
      const edit = placedEdits.find(e => matchesEdit(e, { changeId, spot: editIndex }));
      if (edit) return edit.at ?? edit.range.start;
      const kept = targetTimes.current.get(key);
      if (kept !== undefined) return kept;
      const own = threads.find(t => t.changes.some(c => c.id === changeId));
      const ownEdit = own && threadEditList(own, media, changes).find(e => matchesEdit(e, { changeId, spot: editIndex }));
      return ownEdit ? ownEdit.range.start : about.time;
    }
    if (cutIndex !== undefined) return about.time;
    return undefined;
  };
  // The tag in the box says which cut or edit it is aimed at, so the line that names the aim is for screen readers only.
  const aimed = agentContext && agentContext !== "whole" ? agentContext : undefined;
  const aimedAtItem = !!aimed && (aimed.cutIndex !== undefined || aimed.editIndex !== undefined);
  // The tag reads as the same request does in the queue and on its message once sent: "Cut at 2:05".
  const aimedAt = aimed && replyThread ? targetName(aimed) : undefined;
  const written = useUiStore(s => !!s.agentDraft.trim());
  // A message being written keeps the box aimed where it was while the editor moves on to another cut or edit. Once
  // they delete it, nothing is being written: the box talks to what is open again, as an empty box does. Left on the
  // cut they came from, the next note typed would revise that one with another cut's card on screen.
  const wasWritten = useRef(written);
  const emptied = useRef<() => void>(noop);
  const sentMovesOn = useRef<() => void>(noop);
  useLayoutEffect(() => {
    const cleared = wasWritten.current && !written;
    wasWritten.current = written;
    if (written) tagTakenOff.current = undefined;
    if (cleared) emptied.current();
  }, [written]);
  // Scarlet can have several questions waiting, one from each cut or edit it works on. The box answers them one at a
  // time, in the order asked, and its tag says which this one is: "Answer 1 of 2". The question for
  // the open cut or edit is the one answered, and the header over the box names which edit it is about.
  const activeAskedTask = !aimed?.changeId && replyThread
    ? (replyQuestion
      ? liveAnsweredQuestion
      : answeringCut && passThread?.id === replyThread.id && rechecking?.state === "waiting_for_user" && rechecking.question ? rechecking
      : answeringEdit && focusThread?.id === replyThread.id && editRevisionTask ? editRevisionTask
      : pinnedQuestionTask && replyThread.id === questionSpot?.threadId ? pinnedQuestionTask
      : firstQuestionIn(replyThread))
    : undefined;
  // An answer says so too, so a message meant as a new edit isn't sent to Scarlet's question by mistake.
  const boxTag = aimedAt ? (aimed && cutName(aimed)) ?? tagOf(aimedAt) : replyThread ? activeAskedTask ? "Answer" : "Reply" : undefined;
  const answerIndex = activeAskedTask ? questions.findIndex(t => t.id === activeAskedTask.id) : -1;
  const answerNote = answerIndex >= 0 && questions.length > 1 ? `${answerIndex + 1} of ${questions.length}` : undefined;
  /** What a waiting question is about: the call or the edit it names, with its time. */
  const askedInfoOf = (asked: Task | undefined, thread: Thread | undefined) => {
    if (!asked || !thread) return undefined;
    const { changeId, cutIndex, editIndex } = asked.context;
    if (pass && (cutIndex !== undefined || asked.cutConflict?.range)) {
      const idx = passIndex(asked);
      const call = idx !== undefined ? allCalls.find(a => a.index === idx) : undefined;
      // Its row goes by the order the call reached the editor in (`callRowKey`), not by its place in the pass.
      if (call) {
        const at = listedAt.get(call.index) ?? call.start;
        return {
          rowKey: `call/${callNo.get(call.index)}`,
          subject: { time: clockLabel(at), label: call.summary || call.reason },
          hoverTime: at,
          kind: "call" as const,
          call,
        };
      }
    }
    if (changeId && editIndex !== undefined) {
      const ownPool = focusThread?.id === thread.id && threadEdits.length ? threadEdits
        : rail.info(thread.id)?.edits?.length ? rail.info(thread.id)!.edits!
        : threadEditList(thread, media, changes);
      let edit = ownPool.find(e => matchesEdit(e, { changeId, spot: editIndex }));
      let owner: Thread = thread;
      if (!edit) {
        for (const t of threads) {
          const found = rail.info(t.id)?.edits?.find(e => matchesEdit(e, { changeId, spot: editIndex }));
          if (found) { edit = found; owner = t; break; }
        }
      }
      if (edit) {
        const key = editKey(edit);
        const at = (edit as ThreadEdit).at ?? edit.range.start;
        return {
          rowKey: key,
          subject: { time: clockLabel(at), label: editRowTitle(edit) },
          hoverTime: at,
          kind: "edit" as const,
          edit,
          owner,
        };
      }
    }
    return undefined;
  };
  const askedDeps = [pass, passThread, changes, tasks, footage, allCalls, callNo, focusThread?.id, threadEdits, media, passEditNo, rail, railVersion, threads];
  const askedInfo = useMemo(() => askedInfoOf(activeAskedTask, replyThread), [activeAskedTask, replyThread, ...askedDeps]); // eslint-disable-line react-hooks/exhaustive-deps
  const conversationAskedInfo = useMemo(() => askedInfoOf(conversationQuestion, conversation),
    [conversationQuestion, conversation, ...askedDeps]); // eslint-disable-line react-hooks/exhaustive-deps
  const aimOnOpen = callCard ? answeringCut ? !aimed && activeAskedTask?.id === rechecking?.id : aimed?.changeId === pass!.id && aimed.cutIndex === listening!.index
    : editOpen ? answeringEdit ? !aimed && activeAskedTask?.id === editRevisionTask?.id : !!aimed && aimed.cutIndex === undefined && (aimed.changeId === reviewingEdit!.changeId || aimed.changeId === shownChange!.id)
      && (aimed.editIndex === undefined || aimed.editIndex === reviewingEdit!.spot)
    : false;
  const waitingAskTask = pinnedOtherQuestion ?? asking;
  const waitingAskThread = (pinnedOtherQuestion ? pinnedQuestionThread : undefined) ?? askThread;
  const aimMatches = itemThread ? replyThread?.id === itemThread.id && aimOnOpen
    // A suggestion that's open is what the box is on once Revise (R) aims it there.
    : openSuggestion && aimed?.changeId === openSuggestion ? replyThread?.id === suggestionThread!.id
    : waitingAskThread ? replyThread?.id === waitingAskThread.id && !aimedAtItem && activeAskedTask?.id === waitingAskTask?.id : !replyThread;
  // Only an aim made for a cut or an edit follows what's open. One the editor made on a whole request stays theirs.
  emptied.current = () => { if (aimForItem.current && !aimMatches) settleAim.current("moved"); };
  // A message sent while the box is aimed at the cut or edit that's open is a revision of it.
  sentMovesOn.current = aimForItem.current && aimMatches && itemThread ? moveOnFromRevised : noop;
  // A call of the waiting pass is named by where it is on the working cut now, as the label on the video and its dot
  // say it: the working cut can move after the box was aimed. The call's own range is used: an aim made from words
  // chosen in its passage has the words' times, not the cut's.
  const aimedCall = pass && aimed && aimed.changeId === pass.id && aimed.cutIndex !== undefined
    ? allCalls.find(a => a.index === aimed.cutIndex) ?? (aimed.end !== undefined ? { start: aimed.time, end: aimed.end } : undefined) : undefined;
  // A call's tag is its time ("Cut at 2:47"), to the millisecond on a click, where its row is in the list.
  const targetTime = aimed && replyThread && boxTag
    ? (aimedCall && cutName(aimed) === boxTag ? callAtTime(aimed) : undefined) ?? targetTimeOf(aimed) : undefined;
  const aimLabel = !replyThread ? "Starting a new edit"
    : aimedCall && (targetLabel || aimedAtItem) ? `Revising the cut at ${clockLabel((placeCut(aimedCall) ?? aimedCall).start)}`
    : targetLabel ? `Revising ${targetLabel}`
    // A message that came back with its aim names it from the aim itself: a cut by where it is, an edit by its name.
    : aimedAtItem ? `Revising ${aimed!.cutIndex !== undefined ? `the cut at ${clockLabel(aimed!.time)}` : aimed!.label ? `“${aimed!.label}”` : "this edit"}`
    : `${activeAskedTask ? "Answering" : "Replying to"} “${replyThread.title}”`;

  // When an open edit or call is sent to Working and stays selected, keep its highlight visible
  // briefly once it lands in Working and then clear the selection automatically unless the editor clicks it or starts
  // typing/speaking.
  const openItemInWorking = ((!!reviewingEdit && editSentBack && !answeringEdit)
    || (!!openCall && openCallBack && !answeringCut));
  const prevOpenWorking = useRef<{ key?: string; working: boolean }>({ working: false });
  useEffect(() => {
    const prev = prevOpenWorking.current;
    prevOpenWorking.current = { key: openItemRootKey, working: openItemInWorking };
    if (!openItemRootKey || !openItemInWorking) {
      setAutoClearWorking(undefined);
      return;
    }
    if (prev.key === openItemRootKey && !prev.working) {
      setAutoClearWorking(was => ({ key: openItemRootKey, seq: (was?.seq ?? 0) + 1 }));
    }
  }, [openItemRootKey, openItemInWorking]);
  const openWorkingRendered = !!openItemRootKey && openItemInWorking && openDisplaySection === "working";
  // Only the row's light goes after a moment: the edit stays open, with the message box on it, and its card comes back
  // on the new version (AGENTS.md; the edit had stayed closed when its revision landed, so a safe edit's came back unseen).
  const [quietWorkingKey, setQuietWorkingKey] = useState<string>();
  const quietWorking = !!openItemRootKey && openItemInWorking && quietWorkingKey === openItemRootKey;
  useEffect(() => {
    if (!autoClearWorking || autoClearWorking.key !== openItemRootKey || !openWorkingRendered || written || speaking) return;
    const key = openItemRootKey;
    const timer = window.setTimeout(() => setQuietWorkingKey(key), WORKING_HIGHLIGHT_MS);
    return () => window.clearTimeout(timer);
  }, [autoClearWorking, openItemRootKey, openWorkingRendered, written, speaking]);
  // If an edit or call sent from Done is hidden in Working and the editor explicitly scrubs away to watch another part
  // of the video, let go of that hidden selection so v2 landing later doesn't interrupt playback or hijack the timeline.
  const openWorkingRange = openItemInWorking
    ? (reviewingEdit ? (openContinuousBroll?.range ?? (reviewingEdit.at !== undefined ? { start: reviewingEdit.at, end: reviewingEdit.at } : reviewingEdit.range))
      : openCall ? { start: listedAt.get(openCall.index) ?? openCall.start, end: (listedAt.get(openCall.index) ?? openCall.start) + Math.max(0, openCall.end - openCall.start) } : undefined)
    : undefined;
  useEffect(() => {
    if (!openItemInWorking || !openWorkingRange) return;
    const margin = 5;
    return usePlayerStore.subscribe((now, was) => {
      if (now.seeks === was.seeks) return;
      if (now.time < openWorkingRange.start - margin || now.time > openWorkingRange.end + margin) {
        leftCut.current = undefined;
        leftCallView.current = undefined;
        threadTimeline.clear();
        setFocus(undefined);
        setListening(undefined);
      }
    });
  }, [openItemInWorking, openWorkingRange?.start, openWorkingRange?.end]); // eslint-disable-line react-hooks/exhaustive-deps
  const editingPaused = current.project.editingPaused;
  const heldAfterFailures = current.tasks.some(t => t.state === "queued" && t.heldAfterFailures);
  // A request in line again after its question was answered is still the one Scarlet is on: it holds its place for the
  // moment before Scarlet picks it back up, instead of dropping into the conversation and coming back.
  const front = tasks.find(t => t.kind !== "transcribe" && (t.state === "claimed" || t.state === "running" || t.state === "waiting_for_user"))
    ?? tasks.find(t => t.kind !== "transcribe" && t.state === "queued" && !!t.startedAt && !(editingPaused && isProjectEditTask(t)));
  // A request in the chat that Scarlet has, which has Stop. A new one waiting its turn is among the queued
  // bubbles instead.
  const editing = tasks.some(task => isProjectEditTask(task) && runIsActive(task) && !(waitingToStart(task) && rootOf(task) === task.id));
  const cancelTask = useProjectStore(s => s.cancelTask);
  const resumeEditing = useProjectStore(s => s.resumeEditing);
  const holdForRewording = useProjectStore(s => s.holdForRewording);
  const rewordTask = useProjectStore(s => s.rewordTask);
  const startBeforeCalls = useProjectStore(s => s.startBeforeCalls);
  // What a queued bubble's button couldn't do is said in the banner, as Stop's is: most often, Scarlet began the request first.
  const queueAction = (action: Promise<void>) => { setMenuError(""); return action.catch(e => { setMenuError(errorMessage(e)); throw e; }); };
  // The line is about a request as it stood. Once any request moves on it has nothing left to say, and the queue may
  // have no row left whose press would take it away.
  const taskStates = tasks.map(t => `${t.id}:${t.state}`).join();
  useEffect(() => setMenuError(""), [taskStates]);
  const { queued, byId: queue, transfer, nextQueuedId, queuedWord, queueStatusKey } = useWorkspaceQueue({
    projectId: current.id, tasks, changes, rootOf, mapSpot: queueMapSpot, paused: editingPaused,
    drafting: written && (!notesMode || !!noteAsEdit) && !aimed?.changeId && !(conversation ? conversationQuestion || conversationTarget : activeAskedTask),
    pass: actions.pass, spots: pendingSpotTasks, cutName,
  });
  const queuedItems = useMemo((): QueuedRequest[] => queued.map(t => {
    const target = targetName(t.context);
    const shortTag = cutName(t.context) ?? (target && tagOf(target));
    const isSingle = t.createdBy.type === "human" && (t.context.cutIndex !== undefined || t.context.editIndex !== undefined || !!t.context.changeId);
    const revTarget: RevisionTargetInfo | undefined = isSingle ? (() => {
      const { changeId, cutIndex, editIndex } = t.context;
      const tThread = threads.find(th => th.id === t.context.threadId || th.tasks.some(x => x.id === t.id));
      if (pass && cutIndex !== undefined) {
        const idx = callNow(pass, { changeId, cutIndex }, passThread?.changes ?? [], changes, tasks, footage);
        const call = idx !== undefined ? allCalls.find(a => a.index === idx) : undefined;
        const passCall = idx !== undefined ? actions.pass?.calls.find(c => c.index === idx) : undefined;
        if (call) {
          const at = listedAt.get(call.index) ?? call.start;
          return {
            action: revisionActionLabel(t, undefined, true),
            time: clockLabel(at),
            title: call.summary || call.reason || "Cut",
            version: !isAddRequest(t) && !isRejectRequest(t) ? (passCall?.version ?? 1) + 1 : undefined,
            needsReview: passCall ? passCall.state === "open" : true,
            active: !!listening && listening.changeId === pass.id && listening.index === call.index,
            onOpen: () => actions.pass?.openCall(call.index),
            onHover: on => lightMark(on ? at : undefined, on && passThread ? { threadId: passThread.id, call: call.index } : undefined),
          };
        }
      }
      if (changeId && editIndex !== undefined) {
        const ownPool = tThread && focusThread?.id === tThread.id && threadEdits.length ? threadEdits
          : tThread && rail.info(tThread.id)?.edits?.length ? rail.info(tThread.id)!.edits!
          : tThread ? threadEditList(tThread, media, changes) : [];
        let edit = ownPool.find(e => matchesEdit(e, { changeId, spot: editIndex }));
        let ownerThread = tThread;
        if (!edit) {
          for (const th of threads) {
            const found = rail.info(th.id)?.edits?.find(e => matchesEdit(e, { changeId, spot: editIndex }));
            if (found) { edit = found; ownerThread = th; break; }
          }
        }
        if (edit && ownerThread) {
          const at = (edit as ThreadEdit).at ?? edit.range.start;
          const active = !!reviewingEdit && matchesEdit(reviewingEdit, edit);
          return {
            action: revisionActionLabel(t, edit, false),
            time: clockLabel(at),
            title: editRowTitle(edit),
            version: !isAddRequest(t) && !isRejectRequest(t) ? editRevisionCount(edit) + 2 : undefined,
            needsReview: !!edit.check,
            active,
            onOpen: () => openEdit(ownerThread!, edit!),
            onHover: on => lightMark(on ? at : undefined, on ? { threadId: ownerThread!.id, editKey: editKey(edit!) } : undefined),
          };
        }
      }
      const fallback = fallbackRevisionTitle(t, shortTag);
      return {
        action: revisionActionLabel(t, undefined, cutIndex !== undefined),
        time: fallback.time,
        title: fallback.title,
      };
    })() : undefined;
    return { id: t.id, text: isRedo(t) ? redoWords(t, tasks, changes) : requestText(t), target: shortTag,
      ...(revTarget && { revisionTarget: revTarget }),
      ...(t.context.attachments?.length && { attachments: t.context.attachments, excludeAttachmentId: t.context.pictureMarks?.attachmentId }),
      ...(t.context.mediaIds?.length && { mediaIds: t.context.mediaIds }),
      // An Add or a Reject edit came from a press on the card: "Add it" and "Reject edit" are no words of the editor's
      // to change or to hand back to the message box.
      fixed: t.createdBy.type !== "human" || isAddRequest(t) || isRejectRequest(t) };
  }), [queued, tasks, changes, threadEdits, threadTimeline.rejected, threads, pass, passThread, allCalls, passEditNo, callNo, footage, focusThread?.id, rail, railVersion, media, listening, reviewingEdit]); // eslint-disable-line react-hooks/exhaustive-deps
  // Newly submitted localized spot/range requests appear in Working in the Edits column while queued or running,
  // so the editor sees and can highlight or stop them without leaving an older edit selected.
  // WorkingStep follows its own events. Keeping live progress off the row data lets the list stay put.
  const handedOffAt = useHandedOffModel();
  const openPendingSpotRef = useRef<(taskId: string, range: TimeRange) => void>(noop);
  openPendingSpotRef.current = (taskId, range) => {
    leaveForEdit();
    threadTimeline.clear();
    setFocus(undefined);
    setSelectedPendingSpot(cur => ({ taskId, keepView: false, openCount: (cur?.openCount ?? 0) + 1 }));
    seekOnWorkingCut(range.start);
  };
  // Every other request of the editor's that is queued or running is listed there too, for as long as it runs: one about
  // the whole video, or one that has saved and carries on (the editor asked on 2026-12-03, when Working said 0 while
  // Scarlet worked through every graphic and two requests waited on it). A request about one cut or edit has that row.
  const otherWork = useMemo(() => {
    const listed = new Set(pendingSpotTasks.map(({ task }) => task.id));
    const turn = new Map(queued.map((task, i) => [task.id, i]));
    const place = (task: Task) => task.state === "queued" ? turn.get(task.id) ?? queued.length : -1;
    return requestTasks.filter(task => isProjectEditTask(task) && task.createdBy.type === "human" && !listed.has(task.id)
      && (task.state === "queued" || task.state === "claimed" || task.state === "running")
      && task.context.editIndex === undefined && task.context.cutIndex === undefined)
      .sort((a, b) => place(a) - place(b));
  }, [requestTasks, pendingSpotTasks, queued]);
  useLayoutEffect(() => {
    if (!pendingSpotTasks.length && !otherWork.length) {
      rail.report("__pending_spots__");
      return;
    }
    const work: { task: Task; original?: TimeRange; range?: TimeRange }[] = [...pendingSpotTasks, ...otherWork.map(task => ({ task, original: taskSpotRange(task) }))];
    const rows: RailRow[] = work.map(({ task, original, range }) => {
      const display = range ?? original ?? { start: 0, end: 0 };
      const noTime = original ? undefined : requestPlace(task);
      const busy = isWorking(task.state);
      const held = busy ? undefined : queue.get(task.id)?.status;
      const status = busy
        ? (handedOffAt(task) ?? "Working…")
        : editingPaused ? undefined : held?.word ?? (nextQueuedId === task.id ? "Up next" : "Queued");
      const fullText = requestText(task).trim();
      // A time the editor wrote stays in the words of a row that doesn't lead with one.
      const label = noTime && fullText ? `${fullText.charAt(0).toUpperCase()}${fullText.slice(1)}` : pendingSpotLabel(task);
      return {
        key: `spot/${task.id}`,
        threadId: "__pending_spots__",
        threadOrder: ordered.length + 1,
        at: display.start,
        displayAt: display.start,
        ...(noTime && { placeLabel: noTime.label }),
        mark: range?.start,
        place: "working",
        label,
        rawLabel: label,
        stretch: range,
        combinable: false,
        word: status,
        workingStatus: status,
        workingTaskIds: [task.id],
        workingRunId: rootOf(task),
        needs: false,
        asks: false,
        isAskingCurrent: false,
        pending: true,
        busy,
        revised: false,
        decided: false,
        rejected: false,
        skipped: false,
        countsAsNeed: false,
        hasNeedNest: false,
        isMarker: false,
        on: activePendingSpot?.task.id === task.id,
        version: 0,
        tipMeta: noTime?.full ?? (display.end > display.start ? `${preciseRange(display.start, display.end)} · ${lengthLabel(display.end - display.start)}` : clockLabel(display.start)),
        logControl: "open-edit",
        logLabel: "Working edit",
        open: range ? () => openPendingSpotRef.current(task.id, range) : undefined,
        showInChat: () => showRequestInChat(rootOf(task)),
        members: [],
        nests: [],
      };
    });
    rail.report("__pending_spots__", {
      threadOrder: ordered.length + 1,
      rows,
      listLoaded: true,
    });
  }, [rail, pendingSpotTasks, otherWork, editingPaused, nextQueuedId, queueStatusKey, handedOffAt, ordered.length, rootOf, activePendingSpot?.task.id]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => () => rail.report("__pending_spots__"), [rail]);
  // Exporting is the next step once the video has edits and nothing waits: no question, no pass, no flagged edit the
  // editor hasn't decided, and no request Scarlet is on or has waiting its turn. The header's Export is white until
  // this version of the video is exported (the editor approved it on 2026-11-23).
  const flagsWait = threadTimeline.edits.some(waitingEdit)
    || passEdits.some(e => !!e.check && !passReviewed(e) && !passRevising(e))
    || [...backgroundReview.values()].some(review => review.head === head && review.markers.some(marker => marker.state === "check"));
  const exportReady = hasCut && changes.some(c => c.state === "approved") && !asking && !pass && !front && !editing
    && !queued.length && !flagsWait;
  // A request picked up again waits in its own block, not in the queue: the block says what it waits for as the queue
  // would, and starts it before the calls the same way.
  const waitsOn = (task: Task) => {
    const wait = queue.get(task.id)?.wait;
    return wait?.words ? { words: wait.words, startNow: wait.review ? () => void queueAction(startBeforeCalls(task.id)).catch(() => {}) : undefined } : undefined;
  };
  function openReplyEdits(thread: Thread, replyId: string, edits: readonly EditRef[], calls: readonly number[]) {
    const editKeys = new Set(edits.map(editKey));
    const callIndices = new Set(calls);
    const view = rail.view();
    const sections: RailSection[] = ["you", "low", "working", "done"];
    const matches: { section: RailSection; row: UnifiedRailRow }[] = [];
    for (const sec of sections) {
      for (const row of view.display.sections[sec]) {
        if (!row.open || !row.threadIds.includes(thread.id)) continue;
        const hasEdit = row.members.some(m => m.threadId === thread.id && editKeys.has(editKey(m.edit)));
        const hasCall = row.rows.some(r => r.threadId === thread.id && r.callIndex !== undefined && callIndices.has(r.callIndex));
        if (hasEdit || hasCall) matches.push({ section: sec, row });
      }
    }
    if (!matches.length) {
      clearSpotlight();
      if (edits[0]) openEdit(thread, edits[0]);
      else if (calls[0] !== undefined) actions.pass?.openCall(calls[0]);
      return;
    }
    revealRailSections(matches.map(m => m.section));
    const already = spotlightRef.current?.replyId === replyId;
    const currentRow = (reviewingEdit && focusThread ? view.findForEdit(focusThread.id, reviewingEdit) : undefined)
      ?? (openCall && passThread ? view.findForCall(passThread.id, openCall.index) : undefined)
      ?? (reviewingEdit || openCall ? view.findOpen() : undefined);
    const curIdx = currentRow ? matches.findIndex(m => m.row.key === currentRow.key) : -1;
    const target = already && curIdx >= 0 && matches.length > 1
      ? matches[(curIdx + 1) % matches.length]!.row
      : matches[0]!.row;
    const nextSpotlight = matches.length > 1 ? { replyId, rows: new Set(matches.map(m => m.row.key)) } : undefined;
    spotlightRef.current = nextSpotlight;
    setSpotlight(nextSpotlight);
    target.open?.();
  }
  // The question the message box is on now. It sits on top of the box, so its band needs no Answer; aimed elsewhere, it
  // has one.
  const answering = conversation ? pendingQuestion?.id
    : activeAskedTask && (!agentContext || agentContext === "whole") ? activeAskedTask.id : undefined;
  const firstQuestionId = (thread: Thread) => firstQuestionIn(thread)?.id;
  const chatActionsNow: ChatActions = { ...actions, answering, firstQuestionId, waitsOn, queuedWord, ...(nextQueuedId && { nextQueuedId }),
    spotlightReplyId: spotlight?.replyId, openReplyEdits };
  // The turns are drawn again only when what they draw from the actions changes: a value, the pass, or what `waitsOn`
  // (for a request in line) and `cutName` (for a request about one cut or edit) answer for the requests there are.
  const chatActions = useStableChatActions(chatActionsNow, [
    questions.map(q => q.id).join("|"),
    requestTasks.filter(t => t.state === "queued").map(t => {
      const held = waitsOn(t);
      return held ? `${t.id}:${held.words}:${held.startNow ? 1 : 0}` : "";
    }).join("|"),
    requestTasks.filter(t => !!t.context.changeId && (t.context.cutIndex !== undefined || t.context.editIndex !== undefined))
      .map(t => cutName(t.context) ?? "").join("|"),
    queueStatusKey,
  ]);
  // The queued request whose words are in the message box to change, and the words as they stand there. Scarlet
  // doesn't start it meanwhile. A message being written waits, and is in the box again once these words are done.
  // They are kept as they are typed, as an unsent message is: after a quit the request is in the box again with the
  // words as they stood, and held again, instead of starting a minute later with the words it was first given.
  const [rewording, setRewording] = useState<{ id: string; text: string } | undefined>(() => savedRewording(current.id));
  const restoringReword = useRef(rewording?.id);
  useEffect(() => saveRewording(current.id, rewording), [current.id, rewording]);
  const rewordingHere = conversation?.tasks.some(t => t.id === rewording?.id);
  const rewordingItem = rewording && rewordingHere ? queuedItems.find(item => item.id === rewording.id) : undefined;
  // While those words are in the box it stays aimed as it was. Once they are done with, it follows what opened meanwhile.
  const rewordingOn = !!rewordingItem;
  heldForWords.current = rewordingOn;
  const wasRewording = useRef(rewordingOn);
  useLayoutEffect(() => {
    const was = wasRewording.current;
    wasRewording.current = rewordingOn;
    if (was && !rewordingOn) settleAim.current("moved");
  }, [rewordingOn]);
  const previewVersion = appliedCut
    ? (afterFallback ? (afterSource?.version === head ? undefined : afterSource?.version) : beforeCut!.version)
    : callView ? callView.version : pinnedCallVersion ?? draftVersion;
  // The player is on the working cut's own clock: nothing open that plays another version or a clip.
  const onWorkingClock = !source && !draftVersion && (!appliedCut || (afterFallback && afterSource?.version === head)) && !listening;
  const playbackScope: PlaybackScope = source ? "source"
    : draftVersion ? "draft"
    : !onWorkingClock ? "review"
    : reviewingEdit || activeQuestionSpot ? "working-review"
    : "working";
  useLayoutEffect(() => {
    setPlaybackScope(playbackScope);
    return () => setPlaybackScope("review");
  }, [playbackScope]);
  // An applied cut or callView draws an earlier timeline so removed cut footage stays visible as bands and gaps.
  // Map displayed times back to the current working video's clock so the ruler, clock, and list rows always agree.
  const displayViewTimeline = !source ? (appliedCut && !afterFallback ? beforeTimeline : callView?.timeline) : undefined;
  const displayWorkingTimeline = !source ? (appliedCut && !afterFallback ? (workingAfter ?? timeline) : callView ? timeline : undefined) : undefined;
  const displayClock = useMemo(
    () => buildDisplayClock(displayViewTimeline, displayWorkingTimeline, fps),
    [displayViewTimeline, displayWorkingTimeline, fps],
  );
  const playerVersion = previewVersion ?? timeline?.version ?? head ?? undefined;
  const markSide = appliedCut ? appliedSide : openCall ? listening?.side : undefined;
  const markReview = currentBookmark && markSide ? { bookmark: currentBookmark, side: markSide } : undefined;
  const monitorVersion = source ? undefined : joinedPlayer?.version ?? playerVersion;
  const [returnMark, setReturnMark] = useState<MarkedFrame>();
  const returnToMarked = (frame: MarkedFrame) => {
    const review = frame.review;
    if (!review || frame.version === monitorVersion && frame.mediaId === source?.id) return false;
    player.pause();
    setReturnMark(frame);
    if (review.bookmark !== currentBookmark) setReopen(review.bookmark);
    return true;
  };
  useEffect(() => {
    if (!returnMark?.review || reopen || currentBookmark !== returnMark.review.bookmark) return;
    if (markSide !== returnMark.review.side) {
      if (appliedCut) chooseCutSide(returnMark.review.side);
      else if (openCall) listenSide(returnMark.review.side);
      return;
    }
    if (appliedCut ? joinPending && !cutLoadError : openingJoin) return;
    // The side's audition starts after its decoder mounts. Reopen the mark after that first seek.
    return afterPlayerMount(() => {
      if (monitorVersion === returnMark.version) reopenMarkedFrame(current.id, returnMark);
      setReturnMark(undefined);
      return noop;
    });
  }, [returnMark, reopen, currentBookmark, markSide, monitorVersion, joinPending, openingJoin, cutLoadError]); // eslint-disable-line react-hooks/exhaustive-deps
  const seekFromMessage = useRef<((time: number) => void) | null>(null);
  // Clicking a timestamp in a new message while an applied cut or earlier-version call is open closes that pre-cut
  // clock first so the jump lands at the exact timestamp on the real working cut.
  const pendingMessageSeek = useRef<number | undefined>(undefined);
  useLayoutEffect(() => {
    if (source || cutKey || callView || pinnedCallVersion) return;
    const target = pendingMessageSeek.current;
    const working = pendingWorkingSeek.current;
    pendingMessageSeek.current = undefined;
    pendingWorkingSeek.current = undefined;
    if (target !== undefined) seekFromMessage.current?.(target);
    if (working !== undefined) player.seek(working, true);
  }, [previewVersion, source, cutKey, callView, pinnedCallVersion]);
  const seekMessageTime = useCallback((time: number) => {
    if (!replyTo && !source && (cutKey || callView || pinnedCallVersion)) {
      pendingMessageSeek.current = time;
      leftCut.current = undefined;
      leftCallView.current = undefined;
      threadTimeline.clear();
      setFocus(undefined);
      setListening(undefined);
      return;
    }
    // Replying to the open cut keeps it open: the time is on the working video, drawn on the earlier version.
    seekFromMessage.current?.(displayClock ? (displayClock.toView(time, usePlayerStore.getState().time) ?? time) : time);
  }, [replyTo, source, cutKey, callView, pinnedCallVersion, threadTimeline, displayClock]);
  const previewTimeline = appliedCut
    ? (afterFallback ? (afterSource?.version === head ? undefined : afterTimeline) : beforeTimeline)
    : callView ? callView.timeline : pinnedCallVersion ? callTimeline : draft;
  const workingTimeline = timeline?.version === head ? timeline : undefined;
  const useWorkingMessageClock = !replyTo && !source && (!!cutKey || !!callView || !!pinnedCallVersion);
  const messageTimeline = displayClock ? displayWorkingTimeline : useWorkingMessageClock ? workingTimeline : previewVersion ? previewTimeline : workingTimeline;
  const messageVersion = displayClock ? (displayWorkingTimeline?.version ?? head ?? playerVersion)
    : useWorkingMessageClock ? (workingTimeline?.version ?? head ?? undefined) : playerVersion;
  const messageDuration = useMemo(() => source ? source.duration ?? 0 : messageTimeline ? timelineDuration(messageTimeline) : 0, [source, messageTimeline]);
  const messageClock: MessageClock | undefined = messageDuration > 0 && !replyTo && !rewordingItem
    ? { duration: messageDuration, timeline: messageTimeline, version: messageVersion, mediaId: source?.id, seek: seekMessageTime }
    : undefined;
  const typedTimes = useUiStore(useShallow(s => {
    const point = messageClock && pointOf(s.agentContext);
    // The times in a message to the cut or edit that's open are marked too, on the video as it shows.
    if (!((replyTo && !rewordingItem && messageDuration > 0) || (point?.fromMessage && point.version === messageVersion && point.mediaId === source?.id))) return [];
    const parsed = [...new Set(messageTimestamps(s.agentDraft, messageDuration).map(stamp => stamp.time))];
    return displayClock ? parsed.flatMap(t => { const v = displayClock.toView(t); return v !== undefined ? [v] : []; }) : parsed;
  }));
  const chipClock = useMemo(() => messageDuration > 0 ? { duration: messageDuration, seek: seekMessageTime } : undefined, [messageDuration, seekMessageTime]);
  const [reviewHeadingHost, setReviewHeadingHost] = useState<HTMLDivElement | null>(null);
  const [aimHost, setAimHost] = useState<HTMLElement | null>(null);


  // Only the untouched times Scarlet put into an empty box belong to the range. After any typing
  // they belong to the editor, even if the text later matches those same times again.
  const rangeOnlyDraft = useRef<MarkedRange>(undefined);
  useEffect(() => useUiStore.subscribe((next, previous) => {
    if (next.agentDraft !== previous.agentDraft || next.draftOwner !== previous.draftOwner) rangeOnlyDraft.current = undefined;
  }), []);

  /**
   * A stretch marked on the timeline's ruler, or taken off there. It goes on the message as it is aimed: a cut or an
   * edit the box talks to stays its target, and Scarlet is told both. With nothing aimed it is a new edit about that
   * stretch. A queued request's words and a message being spoken are left as they are.
   */
  const markRange = (marked: MarkedRange | undefined, byKey?: boolean) => {
    const box = useUiStore.getState();
    if (rewordingItem || box.speaking) return;
    if (marked) setSelectedPendingSpot(undefined);
    const was = box.agentContext && box.agentContext !== "whole" ? box.agentContext : undefined;
    if (!marked && !was?.markedRange) return;
    if (marked && displayClock && !marked.mediaId && marked.version === displayViewTimeline?.version) {
      marked = { ...marked, display: {
        words: formatDisplayRange(marked.start, marked.end, displayClock),
        precise: formatDisplayRange(marked.start, marked.end, displayClock, true),
      } };
    }
    const next = !marked && was?.markedRange?.fromComposer && !was.changeId && box.agentDraft.trim()
      ? "whole" : withMarkedRange(box.agentContext, marked);
    if (was && was === wordsInCall.current && next && next !== "whole") wordsInCall.current = next;
    box.setAgentContext(next, next && was?.changeId ? was : undefined);
    const old = was?.markedRange;
    const untouched = old && old === rangeOnlyDraft.current;
    if (marked && !marked.fromComposer) {
      const words = marked.display?.words ?? preciseRange(marked.start, marked.end);
      const wasWords = old && !old.fromComposer ? (old.display?.words ?? preciseRange(old.start, old.end)) : undefined;
      if (words !== wasWords) insertInDraft(words, wasWords, byKey);
      if ((!box.agentDraft || untouched) && useUiStore.getState().agentDraft.trim() === words) rangeOnlyDraft.current = marked;
    } else if (untouched) {
      // Otherwise the two times in the box would draw new markers as soon as the range disappears.
      box.setAgentDraft("");
    }
    // A handle stepped a frame by ← or → keeps the keys, so the next press steps it again.
    if (marked && !byKey) box.focusComposer();
  };
  // A click anywhere but the message box and the timeline takes a marked range off: the timeline says for itself
  // which of its presses do. A drag, a scroll or a press held and moved isn't a click.
  const hasMarkedRange = useUiStore(s => !!markedRangeOf(s.agentContext));
  useOutsideClearMarkedRange(hasMarkedRange && !covered, () => markRange(undefined));
  // With a cut or an edit open, a pause puts its time in the box's tag instead, and the message stays the cut's or the
  // edit's. It goes when the video plays on with nothing written, and when another cut or edit opens.
  const [pausedAt, setPausedAt] = useState<PausedAt>();
  const pausedAtRef = useRef(pausedAt);
  pausedAtRef.current = pausedAt;
  useEffect(() => usePlayerStore.subscribe((now, was) => {
    if (!now.playing || was.playing) return;
    const box = useUiStore.getState();
    if (pausedAtRef.current && !box.agentDraft.trim()) setPausedAt(undefined);
  }), []);
  // Words erased while the video plays leave nothing written either, and the video has moved on: the time goes then too.
  useLayoutEffect(() => { if (!written && usePlayerStore.getState().playing) setPausedAt(undefined); }, [written]);
  useLayoutEffect(() => () => setPausedAt(undefined), [replyTo]);
  // Switching between video versions (e.g. Main ↔ Short) starts clean on the new version's timeline: drop open cuts,
  // calls, suggestions, composer targets, and lingering rail rows from the old version. Playhead transitions run
  // synchronously before render (`versionPlaces`): 0:00 on a version's first visit, or its saved place when returning.
  // Renaming the active version keeps its playhead and open workspace state.
  const branchScope = useRef({ projectId: current.id, branch: activeBranch, branchId: current.project.branchId, head: current.project.head });
  const clampRestored = useRef<{ branch: string; time: number } | undefined>(undefined);
  // Returning from the library has no bookmark in the address. A link, a restored tab or a grid has its own time.
  useLayoutEffect(() => {
    if (expandGrid || chosenSource || ["t", "note", "open", "resumeSource"].some(key => search.has(key))) return;
    const time = savedVersionTime({ projectId: current.id, branch: activeBranch, branchId: current.project.branchId });
    if (!time) return;
    player.seek(time, true);
    clampRestored.current = { branch: activeBranch, time };
  }, [current.id]); // eslint-disable-line react-hooks/exhaustive-deps
  useLayoutEffect(() => {
    const prev = branchScope.current;
    if (prev.projectId === current.id && prev.branch === activeBranch && prev.branchId === current.project.branchId) {
      branchScope.current.head = current.project.head;
      return;
    }
    const sameProject = prev.projectId === current.id;
    branchScope.current = { projectId: current.id, branch: activeBranch, branchId: current.project.branchId, head: current.project.head };
    if (sameProject && consumeBranchRename(current.id, prev.branch, activeBranch)) {
      if (clampRestored.current?.branch === prev.branch) clampRestored.current.branch = activeBranch;
      return;
    }
    clampRestored.current = undefined;
    setPanel(open => open === "export" ? null : open);
    rail.resetLinger();
    setWorkingOpen(false);
    clearSpotlight();
    setQuestionSpot(undefined);
    leftCut.current = undefined;
    leftCallView.current = undefined;
    cutPlace.current = undefined;
    setFocus(undefined);
    threadTimeline.clear();
    setListening(undefined);
    setReviewId(undefined);
    setCutSide(undefined);
    setScriptFor(undefined);
    setOpenedFrom(undefined);
    setAutoClearWorking(undefined);
    dismissedAim.current = undefined;
    setSelectedPendingSpot(undefined);
    setReplyTo(undefined);
    setReplyQuestion(undefined);
    setTargetLabel(undefined);
    setPausedAt(undefined);
    setBackgroundReview(new Map());
    const ui = useUiStore.getState();
    if (ui.agentContext && ui.agentContext !== "whole" && !ui.agentContext.mediaId) ui.setAgentContext(null);
  }, [rail, current.id, activeBranch, current.project.branchId, current.project.head]); // eslint-disable-line react-hooks/exhaustive-deps
  // After old cuts, calls and suggestions close, finish syncing the playhead for a version switch:
  // when the player reuses the same `<video>` element (same head and format, or unedited footage), seek it
  // directly so `video.currentTime` moves to 0:00 (or the version's saved place).
  useLayoutEffect(() => {
    if (listening || reviewingEdit || suggestion) return;
    const pending = consumePendingBranchSeek(current.id, activeBranch);
    if (!pending) return;
    const el = player.element();
    if (el && el === pending.prevVideo) {
      player.seek(pending.time, true);
    } else if (Math.abs(usePlayerStore.getState().time - pending.time) > 1e-6) {
      usePlayerStore.getState().setTime(pending.time, true);
    }
    clampRestored.current = pending.time > 0 ? { branch: activeBranch, time: pending.time } : undefined;
  }, [current.id, activeBranch, current.project.branchId, listening, reviewingEdit, suggestion]);
  // If a previously visited version grew shorter while the editor was on another version, clamp its restored playhead
  // once its timeline finishes loading.
  useLayoutEffect(() => {
    const restored = clampRestored.current;
    if (!restored || restored.branch !== activeBranch) return;
    if (source || !head || timeline?.version !== head || !cutDuration) return;
    clampRestored.current = undefined;
    const currentAt = usePlayerStore.getState().time;
    if (Math.abs(currentAt - restored.time) < 1e-6 && currentAt > cutDuration) {
      const lastFrame = Math.max(0, (Math.ceil(cutDuration * fps - 1e-6) - 1) / fps);
      usePlayerStore.getState().setTime(lastFrame, true);
    }
  }, [activeBranch, current.project.branchId, source, head, timeline?.version, cutDuration, fps]);
  // A time goes in the message's own words (the editor's decision, 2026-11-24). A press, a scrub, a skip or a pause only
  // moves the video. Shift + click on the timeline, or N, puts that moment's time into the words where the cursor is, and
  // Shift + drag a stretch (`markRange`). The first time of a new edit is also where it is aimed, to the frame; a message
  // to a cut or an edit stays theirs, and Scarlet is told the first frame picked besides.
  const messageFrame = (picked: AgentContext) => {
    const sample = displayClock && !picked.mediaId ? displayClock.sample(picked.time) : undefined;
    const target = sample && sample.cutOffset === undefined && displayWorkingTimeline
      ? editTargetAt(sample.time, displayWorkingTimeline.version, displayWorkingTimeline) : picked;
    return { target, displayTime: sample?.time ?? picked.time };
  };
  const currentFrame = () => {
    const shown = previewVersion ? previewTimeline : workingTimeline;
    const length = shown ? timelineDuration(shown) : messageDuration;
    const lastFrame = Math.max(0, (Math.ceil(length * fps - 1e-6) - 1) / fps);
    const time = Math.min(usePlayerStore.getState().time, lastFrame);
    return messageFrame(editTargetAt(time, playerVersion, shown));
  };
  const pickPoint = (picked: AgentContext, how: "seek" | "n" | "pause" | "add") => {
    if (how !== "n" && how !== "add") return;
    const { target: workingPoint, displayTime } = messageFrame(picked);
    const box = useUiStore.getState();
    if (rewordingItem || box.speaking) return;
    const target = box.agentContext;
    if (replyTo) {
      if (aimedAtChange(target) && !pausedAtRef.current) setPausedAt({
        time: picked.time, ...(displayClock && !picked.mediaId && { displayTime }),
        version: picked.version, ...picked.mediaId && { mediaId: picked.mediaId },
      });
    } else if (!target && !messageTimestamps(box.agentDraft, messageDuration).length) box.setAgentContext({ ...workingPoint, fromMessage: true });
    insertInDraft(clockLabel(displayTime));
  };
  // It left the queue meanwhile, taken out or begun: the box goes back to the message being written. Not while the
  // project's requests are still loading: the queue then reads empty, and the words restored from before would be lost.
  useEffect(() => {
    if (current.reviewStatus || !rewording) return;
    const restoring = restoringReword.current === rewording.id;
    restoringReword.current = undefined;
    if (!queued.some(t => t.id === rewording.id)) return setRewording(undefined);
    if (rewordingHere) return;
    // Reopen a saved pencil draft only in the conversation that owns its request.
    const owner = restoring && !conversation && !notesMode && threads.find(t => t.tasks.some(task => task.id === rewording.id));
    if (owner) conversations.select(owner.id);
    else setRewording(undefined);
  }, [queued, rewording, current.reviewStatus, rewordingHere, conversation, notesMode, threads, conversations.select]);
  useRewordingHold(rewording?.id, (id, on) => on ? queueAction(holdForRewording(id, true))
    // Letting go of a hold says nothing when it fails: the hold lapses by itself.
    : holdForRewording(id, false), () => setRewording(undefined));
  // What a message does when it lands, sent while the box was aimed as it is in this render. The Transcript stays open
  // beside the player: the chat, where the message went, is in view with it.
  const sentUnder = (aim: number) => () => {
    if (aims.current === aim) {
      const moveOn = sentMovesOn.current;
      settleAim.current("sent");
      moveOn();
    }
  };
  // Taking the tag off (Backspace in an empty box, or its ×) makes the message a new edit about the whole video. ⌘Z in
  // the empty box puts the aim back as it was, until the box is aimed again or written in. Taken off a box with words in
  // it, the tag isn't ⌘Z's to put back: the words keep their own ⌘Z, also once the editor has deleted them.
  const clearTarget = () => {
    const ui = useUiStore.getState();
    const was = { replyTo, replyQuestion, label: targetLabel, forItem: aimForItem.current, context: ui.agentContext, dismissed: dismissedAim.current, questionSpot };
    const before = aims.current;
    settleAim.current("new");
    if (aims.current === before) { tagTakenOff.current = undefined; return; }
    setQuestionSpot(undefined);
    dismissedAim.current = pinnedOtherQuestion ? (asking ? `ask:${asking.id}` : undefined) : openAimKey;
    tagTakenOff.current = ui.agentDraft.trim() ? undefined : { aim: aims.current, restore: () => {
      const box = useUiStore.getState();
      // The new edit's own box keeps no "whole video" aim left from the tag taken off.
      if (!box.agentDraft) box.setAgentContext(null);
      dismissedAim.current = was.dismissed;
      aimForItem.current = was.forItem;
      countAim();
      openDraft(current.id, was.replyTo);
      setReplyTo(was.replyTo);
      setReplyQuestion(was.replyQuestion);
      setTargetLabel(was.label);
      setQuestionSpot(was.questionSpot);
      // A conversation keeps its own saved draft. Its answer's target doesn't belong to the edit underneath.
      if (conversation) conversations.select(conversation.id, conversations.focus?.row);
      else useUiStore.getState().setAgentContext(was.context);
      useUiStore.getState().focusComposer();
    } };
  };
  const restoreTarget = () => {
    const taken = tagTakenOff.current;
    tagTakenOff.current = undefined;
    const ui = useUiStore.getState();
    if (!taken || taken.aim !== aims.current || ui.agentDraft.trim() || ui.speaking) return false;
    taken.restore();
    return true;
  };
  // The × on a queued request takes it out of the queue. Its words aren't lost: they land in the message box when that
  // is empty, to send again, change or clear, aimed as the box is. A request Scarlet made itself has no words of the
  // editor's to keep, and a message being written or spoken keeps the box.
  const removeQueued = async (id: string) => {
    const item = queuedItems.find(i => i.id === id);
    // The words as they stand in the box, when it is this request's being reworded.
    const words = item?.fixed ? undefined : rewording?.id === id ? rewording.text : rewordingItem ? undefined : item?.text;
    const { draftOwner, agentDraft, speaking, restoreQueuedDraft } = useUiStore.getState();
    const keep = words?.trim() && !agentDraft.trim() && !speaking ? words : undefined;
    try { await queueAction(cancelTask(id, true)); } catch { return; }
    if (keep && draftOwner) restoreQueuedDraft(draftOwner, keep);
  };
  const continueEditing = async () => {
    const model = currentRunChoice();
    // Resume releases every mix, including ones outside the active timeline.
    if (!model && current.project.chatModel && (heldAfterFailures || current.tasks.some(t => t.state === "queued" && t.resumesAfterProjectStop && !t.startedAt))) {
      return setMenuError(PROJECT_MODEL_UNAVAILABLE);
    }
    const choice = resumeRunChoice(current.tasks, model);
    return queueAction(choice ? resumeEditing(current.id, choice) : resumeEditing(current.id)).catch(() => {});
  };
  // "Edit now instead" on a note just saved: the note comes off, and its words go to Scarlet as an edit about that moment
  // of the file. With no model to send to, they wait in the box as an edit instead.
  const editInsteadOfNote = async ({ note, text }: { note: Note; text: string }) => {
    const effective = currentRunChoice();
    if (!effective) {
      const box = useUiStore.getState();
      if (box.agentDraft.trim() || box.speaking || rewordingItem) return;
      setNoteSaved(undefined);
      useUiStore.setState({ noteAsEdit: note.id });
      box.setAgentContext({ clipIds: note.clipIds, time: note.time, end: note.end, mediaId: note.mediaId, version: head ?? undefined });
      box.setAgentDraft(text);
      box.focusComposer();
      return;
    }
    setNoteSaved({ note, text, sending: true });
    try {
      await useProjectStore.getState().createTask(current.id, { kind: "edit", ...effective, fromNoteId: note.id, instruction: text,
        context: { branch: activeBranch, branchId: current.project.branchId, ...(head && { version: head }), mediaId: note.mediaId, time: note.time, end: note.end } });
      setNoteSaved(was => was?.kind !== "sent" && was?.note.id === note.id ? { kind: "sent", time: note.time } : was);
    } catch (error) {
      setNoteSaved(was => was?.kind !== "sent" && was?.note.id === note.id ? { note, text, error: errorMessage(error) } : was);
    }
  };
  const queueItems = queuedItems.map(item => {
    const status = queue.get(item.id)?.status;
    return { ...item, ...(status && { status: status.short, why: status.line }) };
  });
  const stopWorking = (taskIds: readonly string[], queuedOnly = false) => {
    for (const id of taskIds) void queueAction(cancelTask(id, queuedOnly)).catch(() => {});
  };
  // Card-triggered Add / Reject actions live in Working instead of appearing as queued "Add it" / "Reject edit" bubbles in chat.
  const chatQueued = useMemo(() => queued.filter(t => !isAddRequest(t) && !isRejectRequest(t) && conversation?.tasks.some(q => q.id === t.id)), [queued, conversation]);
  const chatQueuedIds = useMemo(() => new Set(chatQueued.map(t => t.id)), [chatQueued]);
  const chatQueueItems = useMemo(() => queueItems.filter(item => chatQueuedIds.has(item.id)), [queueItems, chatQueuedIds]);
  const firstQueued = chatQueued[0] && queue.get(chatQueued[0].id);
  const chatQueueAskedTask = firstQueued?.wait?.question;
  const chatQueueAsked = useMemo(() => {
    if (!chatQueueAskedTask) return undefined;
    return threads.find(t => t.tasks.some(x => x.id === chatQueueAskedTask.id));
  }, [chatQueueAskedTask, threads]);
  // Requests waiting their turn are the editor's messages too: bubbles in the chat, right at the end of the conversation.
  const queueRows = (chatQueueItems.length > 0 || editingPaused || heldAfterFailures) ? <QueueInChat projectId={current.id} items={chatQueueItems} hint={firstQueued?.wait?.hint} waits={firstQueued?.wait?.words} rewording={rewordingItem?.id}
      onWaits={chatQueueAsked ? () => replyToThread(chatQueueAsked, chatQueueAskedTask) : undefined}
      onRemove={id => void removeQueued(id)}
      paused={editingPaused}
      heldAfterFailures={heldAfterFailures && !editingPaused}
      onContinue={editingPaused || heldAfterFailures ? continueEditing : undefined}
      // The editor's calls are theirs to put off: the request they hold back can start without them, or without files on their way.
      startHint={firstQueued?.waitingForFiles ? "Start now, without waiting for the files" : undefined}
      onStart={firstQueued?.wait?.review || firstQueued?.waitingForFiles ? id => void queueAction(startBeforeCalls(id)).catch(() => {}) : undefined}
      // The pencil of the request whose words are in the box puts them back as they were.
      onReword={id => {
        // A message being spoken is the box's until it is out: it would be saved over this request's words.
        if (useUiStore.getState().speaking) return;
        const item = queuedItems.find(i => i.id === id);
        setRewording(item && rewording?.id !== id ? { id, text: item.text } : undefined);
      }} /> : undefined;
  const editorRequests = useUiStore(s => s.editorRequests);
  const editorUsageLoaded = useUiStore(s => s.editorUsageLoaded);
  const sampleThreadId = useUiStore(s => s.sampleThreadId);
  useEditPreviewCheckpoint(requestTasks,
    workspaceActive && onWorkingClock && head === current.project.head && timeline?.version === head ? head ?? undefined : undefined,
    cutDuration ?? 0, sampleThreadId);
  const skillSuggestionsDismissed = useUiStore(s => s.skillSuggestionsDismissed);
  const projectListCount = useProjectStore(s => s.list.length);
  const projectListReady = useProjectStore(s => s.listStatus === "ready");
  const isSampleTask = useCallback((task: Task) => task.context.sample || task.id === sampleThreadId, [sampleThreadId]);
  const sampleTask = useMemo(() => current.tasks.find(isSampleTask), [current.tasks, isSampleTask]);
  const hasRealProjectRequest = ordered.some(t => !(t.tasks.length > 0 && t.tasks.every(isSampleTask)));
  // The comparison describes the bundled edit only. Once the editor changes the video, keep just the import shortcut.
  const sampleChange = sampleTask && !hasRealProjectRequest && head && timeline?.version === head
    ? changes.find(c => c.taskId === sampleTask.id && (c.appliedVersion ?? c.toVersion) === head) : undefined;
  const sampleDuration = sampleChange && media.length === 1 ? media[0]?.duration : undefined;
  const newToScarlet = editorRequests !== null
    ? editorRequests < STARTER_REQUEST_LIMIT
    : editorUsageLoaded && projectListReady && projectListCount <= 1;
  // Show the example cuts straight away, until the editor picks a state for this version.
  const showDone = doneOpen === null ? !!sampleTask && !hasRealProjectRequest : doneOpen === "1";
  const suggestSkills = !skillSuggestionsDismissed && !current.reviewStatus && !notesMode && !conversation && !hasRealProjectRequest && newToScarlet;
  const promptSuggestion = usePromptSuggestion(conversation?.tasks ?? requestTasks,
    !current.reviewStatus && !notesMode && !editingPaused && !rewordingItem && !suggestSkills &&
    (conversation ? !conversationQuestion && !conversationTarget : !replyThread && !asking));
  const sentOnAim = sentUnder(aims.current);
  const takingNotes = notesMode && !noteAsEdit && !!chosenSource;
  const composerProps = {
    transfer,
    currentFrame: messageClock && !expandGrid && !notesMode && !source && workspaceActive ? currentFrame : undefined,
    pointComparison: displayClock && displayWorkingTimeline ? { clock: displayClock, version: displayWorkingTimeline.version } : undefined,
    onPickTarget: (next: AgentContext | "whole") => {
      const box = useUiStore.getState();
      const marked = markedRangeOf(box.agentContext);
      if (marked && marked === rangeOnlyDraft.current) box.setAgentDraft("");
      box.setAgentContext(next);
    },
    onOpenMarked: returnToMarked,
    onSendingAnswer: setSendingAnswer,
    onSendingRevision: (target?: AgentContext) => {
      const row = target?.changeId && replyThread
        ? target.editIndex !== undefined
          ? rail.view().findForEdit(replyThread.id, { changeId: target.changeId, spot: target.editIndex })
          : target.cutIndex !== undefined ? rail.view().findForCall(replyThread.id, target.cutIndex) : undefined
        : undefined;
      if (row) captureRevision(row.key);
      setSendingRevision(row?.key);
      if (row) {
        workingFoldedByUser.current = false;
        setWorkingOpen(true);
      }
    },
    welcome: !ordered.length && media.length > 0,
    suggestSkills,
    promptSuggestion,
    // In Notes mode the box takes notes, even with a request's reply open in the chat: that waits for the way back.
    newEdit: !replyTo || notesMode, playerVersion, mediaId: source?.id, thread: notesMode ? undefined : replyThread, dropTarget: false,
    // A new request is the latest thing said, so the chat goes to it. Submitting any new edit (whether a highlighted
    // spot/range or a whole-video request) closes any previously open edit without shifting the timeline, leaves the
    // message box clean, and highlights localized spot edits in Working and on the timeline.
    onCreated: (task?: Task) => {
      const now = useProjectStore.getState().current;
      if (now?.id !== current.id || (now.project.branch ?? "main") !== activeBranch || now.project.branchId !== current.project.branchId) return;
      // An unscoped message can be a question. Leave the editor looking at the same card.
      if (!notesMode && (editOpen || callCard) && !(task && taskSpotRange(task))) return;
      setQuestionSpot(undefined);
      follow.current = true;
      closedForPendingSpot.current = true;
      leftCut.current = undefined;
      leftCallView.current = undefined;
      threadTimeline.clear();
      setFocus(undefined);
      setListening(undefined);
      setReviewId(undefined);
      const spot = task?.context ? taskSpotRange(task) : undefined;
      if (!spot || !task) {
        setSelectedPendingSpot(undefined);
        return;
      }
      workingFoldedByUser.current = false;
      setSelectedPendingSpot(cur => ({ taskId: task.id, keepView: true, openCount: (cur?.openCount ?? 0) + 1 }));
      setWorkingOpen(true);
    }, onSent: () => {
      if (notesMode && !noteSession.open) return;
      setQuestionSpot(undefined);
      if (notesMode) useUiStore.setState({ noteAsEdit: undefined });
      sentOnAim();
    },
    fromNote: notesMode && typeof noteAsEdit === "object" ? noteAsEdit : undefined,
    notes: takingNotes && chosenSource ? { mediaId: chosenSource.id, name: chosenSource.name,
      onEditInstead: () => useUiStore.setState({ noteAsEdit: true }),
      onSaved: (note: Note, text: string) => { if (noteSession.open) setNoteSaved({ note, text }); } } : undefined,
    // The box carries a tag naming the cut or edit it revises, or the point a new edit is about. Taking the tag off
    // makes the message a new edit about the whole video.
    messageClock, pausedAt: replyTo && !notesMode ? pausedAt : undefined, targetTime,
    targetTag: notesMode ? undefined : boxTag, targetTagNote: notesMode ? undefined : answerNote, askedTask: notesMode ? null : activeAskedTask ?? null, onClearTarget: clearTarget, onRestoreTarget: restoreTarget,
    // A queued request's words have the box to themselves: its row in the queue, lit, says which request they are.
    rewording: rewordingItem && { id: rewordingItem.id, text: rewording!.text,
      onChange: (text: string) => setRewording(r => r && { ...r, text }),
      onSave: async (text: string, skillIds?: string[]) => {
        if (text !== rewordingItem.text.trim()) await rewordTask(rewordingItem.id, text, skillIds);
        setRewording(active => active === rewording ? undefined : active);
      },
      onCancel: () => setRewording(undefined) },
  };
  // A raw file's notes are dots on its timeline, at their times in the file: a press goes there.
  const noteDots: TimelineDot[] = notesMode ? (fileNotes.get(chosenSource!.id) ?? []).map(n => ({ time: n.time, group: "note",
    title: `Note at ${clockLabel(n.time)}`, summary: n.text, open: () => player.seek(n.time, true) })) : [];
  /** The question's subject and times over the box: each opens what it names. The box in a conversation has them too. */
  const questionAids = (asked: Task | undefined, thread: Thread | undefined, info: typeof askedInfo) => {
    const openSubject = info
      ? () => {
          if (info.kind === "call") {
            if (pass) listenCall(pass, info.call);
          } else if (thread && info.owner.id === thread.id) {
            openEdit(info.owner, info.edit);
          } else if (thread && asked) {
            showQuestionRange(thread, asked.id, info.edit.range);
          }
        }
      : undefined;
    const subjectActive = info
      ? info.kind === "call"
        ? !!listening && listening.index === info.call.index && !activeQuestionSpot
        : thread && info.owner.id === thread.id
          ? !!reviewingEdit && matchesEdit(reviewingEdit, info.edit) && !activeQuestionSpot
          : !!activeQuestionSpot && sameQuestionRange(activeQuestionSpot.range, info.edit.range)
      : false;
    const subject: AskedSubject | undefined = !notesMode && info ? {
      ...info.subject,
      active: subjectActive,
      onOpen: openSubject,
      onHover: info.hoverTime !== undefined ? on => lightMark(on ? info.hoverTime : undefined) : undefined,
    } : undefined;
    const fallback = ((): QuestionTimeline["fallback"] => {
      if (notesMode || !asked || !thread) return undefined;
      const duration = cutDuration ?? 0;
      const rangeFallback = (range: TimeRange) => {
        if (!(duration > 0) || range.start > duration) return undefined;
        const start = Math.max(0, Math.min(duration, range.start));
        const end = Math.max(start, Math.min(duration, range.end));
        const clamped = { start, end };
        return {
          label: compactClockRange(start, end),
          active: sameQuestionRange(activeQuestionSpot?.range, clamped),
          onOpen: () => showQuestionRange(thread, asked.id, clamped),
        };
      };
      const conflictRange = asked.cutConflict?.range;
      if (conflictRange) {
        if (pass && openSubject) {
          return {
            label: compactClockRange(conflictRange.start, conflictRange.end),
            active: subjectActive,
            onOpen: openSubject,
            onHover: subject?.onHover,
          };
        }
        const fb = rangeFallback(conflictRange);
        if (fb) return fb;
      }
      const marked = asked.context.markedRange;
      if (marked && !marked.mediaId) {
        const fb = rangeFallback({ start: marked.start, end: marked.end });
        if (fb) return fb;
      }
      const dialogueRange = asked.context.dialogueRange;
      if (dialogueRange) {
        const fb = rangeFallback({ start: dialogueRange.start, end: dialogueRange.end });
        if (fb) return fb;
      }
      const { time, end, mediaId, messageTime } = asked.context;
      if (time !== undefined && !mediaId) {
        const fb = rangeFallback({ start: time, end: end ?? time });
        if (fb) return fb;
      }
      if (messageTime && !messageTime.mediaId) {
        const fb = rangeFallback({ start: messageTime.time, end: messageTime.time });
        if (fb) return fb;
      }
      return undefined;
    })();
    const timeline: QuestionTimeline | undefined = !notesMode && asked && thread && (cutDuration || fallback) ? {
      duration: cutDuration ?? 0,
      activeRange: activeQuestionSpot?.taskId === asked.id ? activeQuestionSpot.range : undefined,
      fallback,
      onJump: range => showQuestionRange(thread, asked.id, range),
    } : undefined;
    return { askedSubject: subject, askedTimeline: timeline };
  };
  const { askedSubject, askedTimeline } = questionAids(activeAskedTask, replyThread, askedInfo);
  const conversationAids = questionAids(conversationQuestion, conversation, conversationAskedInfo);
  const composer = <WorkspaceComposer newRequestHint="Describe an edit or ask a question…" key={JSON.stringify([current.id, replyTo])} {...composerProps}
    chipClock={chipClock}
    // The box names the cut or edit it talks to as its row does: the row that's open draws itself on the box's line.
    aimSlot={aimMatches && itemThread && aimedAt ? setAimHost : undefined}
    askedSubject={askedSubject} askedTimeline={askedTimeline}
    // A question about a cut opens that cut from the question over the box, as long as it isn't open already.
    onOpenAsked={activeAskedTask?.cutConflict?.range && pass && !(answeringCut && callCard) ? () => replyToThread(replyThread!, activeAskedTask) : undefined} />;

  const adjustName = rejectTarget ? cutName(rejectTarget) ?? targetName(rejectTarget) : openCall && pass ? cutName({ changeId: pass.id, cutIndex: openCall.index }) : undefined;
  // After may put the passage at a different time. Keep the trim limits and word readout on the
  // visible ruler. The save uses the displacement from that band against the original cut.
  const trimView = useMemo(() => {
    if (!expandedCut || !appliedCut) return { appliedCut, beforeTimeline, otherCuts, stagedAround };
    const offset = expandedCut.band.start - appliedCut.start;
    return {
      appliedCut: expandedCut.band, beforeTimeline, expandedTimeline: expandedCut.waveform,
      otherCuts: otherCuts.map(r => ({ start: r.start + offset, end: r.end + offset })),
      stagedAround: stagedCalls.flatMap(c => expandedCut.expandGap(c.removed).map(removed => ({ removed }))),
    };
  }, [expandedCut, appliedCut, beforeTimeline, otherCuts, stagedAround, stagedCalls]);
  const trimEdit = useMemo(() => cutEdit?.savedCut && originalTimeline
    ? { ...cutEdit, beforeCut: cutEdit.savedCut } : cutEdit, [cutEdit, originalTimeline]);
  const cutAdjust = useCutAdjust({
    projectId: current.id, branch: activeBranch, branchId: current.project.branchId, head, timeline, media, fps,
    focusThread, shownChange: threadTimeline.originalChange ?? shownChange, reviewingEdit: editSentBack ? undefined : trimEdit,
    selectedMoment: !!threadTimeline.selectedMoment || (!!openContinuousBroll && openContinuousBroll.members.length > 1), hasReviewRange: !!reviewRange, singleEdit: threadTimeline.single, leaving: threadTimeline.leaving,
    cutKey, ...trimView, originalTimeline, setCutSide,
    onEngineLeave: asked => asked ? beginEngineReject() : cancelEngineReject(),
    onAppliedRejected: version => finishAfterReject(version),
    ...(adjustName && { cutName: tagOf(adjustName) }),
    pass, openCall, listening, setListening, conflict: !!conflict, openCallBack, deciding: !!deciding,
    heard, callTimeline, callView, passRemovals: callSiblings,
    onDecideCall: choice => { if (openCall) void decideCut(choice); },
  });

  const chatDropHint = dragActive && !chatDropping && !panel && !document.querySelector("dialog[open]");
  const reviewError = (message: string | undefined) => <p className="simple-error" role="alert">{message}{" "}
    <button type="button" className="simple-link" onClick={() => void useProjectStore.getState().load(current.id)}>Retry</button></p>;
  const reviewNotice = current.reviewStatus === "loading" ? <Loading label="Loading edits…" />
    : current.reviewStatus === "error" ? reviewError(current.reviewError) : null;
  // Resume belongs to the whole project. Keep it by the visible box when the conversation panel is closed.
  const queueByComposer = !conversation;
  const chatContent = <div ref={chat} className="simple-chat" hidden={notesMode} onScroll={e => {
    const pane = e.currentTarget;
    follow.current = pane.scrollHeight - pane.clientHeight - pane.scrollTop < 48;
  }}>
    {reviewNotice ?? (ordered.length ? ordered.map((thread, index) => (
        <div key={thread.id} className="conversation-turn" hidden={thread.id !== conversation?.id}>
          <Turn projectId={current.id} history={turnHistory} thread={thread} threadOrder={index} actions={chatActions}
            list={listOf(thread.id)}
            askingRowKey={askedInfo?.rowKey} showStages={conversation?.id === thread.id}
            conversationFocus={conversation?.id === thread.id ? conversations.focus : undefined}
            reportReviewMarkers={showReviewBar || (showOtherFlags && thread.id !== focusThread?.id && thread.id !== passThread?.id)
              ? reportReviewMarkers : undefined} />
        </div>
      ))
      : !media.length ? <p className="simple-empty">Say what you want to make, or drop files here to attach them.</p>
      : caching ? <p className="simple-empty" role="status">You can start editing while the video caches.</p>
      : activeBranch !== "main" ? (
        <div className="simple-version-empty">
          <div className="simple-version-empty-head">
            <span className="shrink-0 inline-flex"><AspectGlyph aspect={current.project.settings.aspect} size={14} /></span>
            <span className="simple-version-empty-name" title={versionDisplayName(activeBranch)}>{versionDisplayName(activeBranch)}</span>
            <span className="simple-version-empty-meta tnum">
              {current.project.settings.aspect} · {current.project.settings.width}×{current.project.settings.height}
            </span>
          </div>
          <p>
            Ready to edit on its own timeline. Tell Scarlet how to adapt this mix — like reframing for vertical or cutting down to highlights.
          </p>
        </div>
      )
      // Footage and no request yet: the chat stays clear, and the message box glows softly to say where to begin.
      : null)}
    {!queueByComposer && !notesMode && queueRows}
  </div>;
  const reviewList = <ReviewRail projectId={current.id} store={rail} headingHost={reviewHeadingHost} hidden={notesMode || !!conversation}
    sample={sampleChange && sampleDuration && cutDuration
      ? { changeId: sampleChange.id, before: sampleDuration, after: cutDuration } : undefined}
    conversations={{
      rows: conversations.rows, selected: conversation?.id, selectedRow: conversations.focus?.row.key, open: openConversation, close: closeConversation,
      // Sample the full composited video frame (layers, framing, graphics, captions), clamping end-of-video edits to the last frame.
      thumbnail: time => cutDuration
        ? timelineFrameUrl(cutFrameUrl(current.project, timeline,
          Math.max(0, Math.min(time, cutDuration - 1 / (current.project.settings.fps || 30))), true))
        : undefined,
      workingThumbnail: (task, inspectedMediaId) => guessWorkingThumbnail({
        project: current.project, timeline, cutDuration, media,
      }, task, inspectedMediaId),
      threadForRow: conversations.threadForRow,
      callTime: actions.callTime,
    }}
    open={{ working: workingOpen, done: showDone }} onOpen={(section, open) => {
      if (section === "done") return setDoneOpen(open ? "1" : sampleTask ? "0" : null);
      workingFoldedByUser.current = !open;
      setWorkingOpen(open);
    }}
    selected={reviewingEdit ? editKey(reviewingEdit) : listening ? `call/${listening.index}` : activePendingSpot ? `spot/${activePendingSpot.task.id}` : undefined}
    spotlightRows={spotlight?.rows} quietWorking={quietWorking}
    onStopWorking={stopWorking} onHover={lightMark} />;
  // The monitors show working cuts. A new review, source or transcript needs this project's full player.
  const inGrid = !!expandGrid;
  const wasInGrid = useRef(false);
  useLayoutEffect(() => {
    const entering = inGrid && !wasInGrid.current;
    wasInGrid.current = inGrid;
    if (!expandGrid) return;
    if (entering) {
      if (chosenSource) backToVideo();
      if (reviewingEdit || listening || suggestion || activePendingSpot || activeQuestionSpot) stopShowing();
      if (transcript) setTranscript(false);
      setReopen(undefined);
    } else if (transcript || chosenSource || reviewingEdit || listening || suggestion || activePendingSpot || activeQuestionSpot) {
      expandGrid();
    }
  }, [inGrid, transcript, chosenSource, reviewingEdit, listening, suggestion, activePendingSpot, activeQuestionSpot]); // eslint-disable-line react-hooks/exhaustive-deps
  const page = <>
    <main className="min-h-0 flex flex-1 flex-col" data-workspace="">
      <div {...workspaceDropProps} className="edit-workspace simple-workspace">
        <ChatRail compact={false} id="simple-chat" className="simple-rail" label="Edits and conversations"
          storageKey="scarlet.conversationsWidth"
          initialWidth={width => width * .3125} minWidth={SIMPLE_RAIL_MIN}
          reserve={transcript ? TRANSCRIPT_RAIL_MIN : 0}>
          <SimpleHeader reviewHeadingRef={setReviewHeadingHost} projectName={current.project.name} importing={importing} importFailed={importFailed}
            threadInput={conversation ? conversationQuestion ? "answer" : "reply" : replyThread ? activeAskedTask ? "answer" : "reply" : undefined} menuSays={menuSays} toLearn={toLearn}
            transcript={transcript} escClosesTranscript={escClosesTranscript && !hasMarkedRange} setTranscript={setTranscript}
            setPanel={setPanel} openLearnings={() => { setLearnFocus(undefined); setPanel("learnings"); }}
            exportReady={exportReady} />
          {sampleTask && !notesMode && <SampleProjectStart key={current.id} notice={notice} local={local}
            firstProject={projectListReady && projectListCount === 1} />}
          {panel === "learnings" && <LearningsPanel focus={learnFocus} onOpenDecision={openDecision} onClose={() => { setPanel(null); setLearnFocus(undefined); }} />}
          {panel === "transitions" && <TransitionsPanel onClose={() => setPanel(null)} />}
          {/* A pause of caching isn't said here: the editor chose it, and the menu's Resume caching row says it. */}
          {panel !== "media" && <ResourceWarning />}
          {(importFailed || menuError) && <div className="simple-banner" role="status">
            <span>{menuError || "Some files need attention."}</span>
            {importFailed && !menuError && <button type="button" className="simple-link" onClick={() => setPanel("media")}>View media</button>}
          </div>}
          <div {...chatDropProps} data-media-drop={rewordingItem ? "disabled" : "chat"} className="simple-thread" data-notes-mode={notesMode ? "" : undefined}>
            {/* Notes mode is a mode of its own: the column holds the open file's notes, not the conversation, which is
                kept as it was for the way back. */}
            {notesMode && <NotesList name={chosenSource!.name} notes={fileNotes.get(chosenSource!.id) ?? []}
              onSeek={time => player.seek(time, true)}
              onRemove={note => void useProjectStore.getState().dismissNote(current.id, note.id).catch(() => {})} />}
            {!notesMode && current.reviewStatus !== "loading" && (reviewNotice ?? (current.headError && reviewError(current.headError)))}
            {reviewList}
            <ConversationPanel thread={conversation}
              close={closeConversation} finish={conversations.finish}
              cancelReword={composerProps.rewording?.onCancel}
              yieldEscape={covered || suggestionOverConversation || hasMarkedRange || (!!activeQuestionSpot && activeQuestionSpot.threadId === conversation?.id)}>
              {chatContent}
              {conversation && pendingQuestion && writingFollowUp && !rewordingItem &&
                <button type="button" className="conversation-pending simple-link" disabled={speaking} title={pendingQuestion.question ?? undefined}
                  onClick={() => { openDraft(current.id, answerDraft); useUiStore.getState().focusComposer(); }}>
                  Answer “{pendingQuestion.question}”
                </button>}
              {conversation && <WorkspaceComposer key={draftThread} newEdit={false} conversation thread={conversation} selectedEdit={conversationTarget}
                promptSuggestion={promptSuggestion} transfer={transfer}
                onOpenMarked={returnToMarked} onSendingAnswer={setSendingAnswer}
                targetTag={conversationQuestion ? "Answer" : undefined} onClearTarget={clearTarget}
                askedTask={conversationQuestion ?? null} rewording={composerProps.rewording}
                askedSubject={conversationAids.askedSubject} askedTimeline={conversationAids.askedTimeline}
                onOpenAsked={conversationQuestion?.cutConflict?.range && pass ? () => replyToThread(conversation, conversationQuestion) : undefined} />}
            </ConversationPanel>
            {queueByComposer && !notesMode && queueRows}
            {/* The tag in the box shows where a message goes. This line says it for screen readers only. */}
            {!conversation && !rewordingItem && (replyThread || !aimMatches) && <div className="simple-target" role="status">
              <span>{aimLabel}</span>
            </div>}
            {!conversation && composer}
            {chatDropping && <div className="chat-drop-overlay" aria-hidden="true">
              <span>Attach to your message</span>
              <small>Images, sounds, video, or documents</small>
            </div>}
            {chatDropHint && <div className="drop-zone-hint" aria-hidden="true">
              <span className="drop-zone-hint-pill">Drop in chat to attach</span>
            </div>}
          </div>
        </ChatRail>
        {!inGrid && <Dropzone className="workspace-stage simple-stage" label="Add to project media" notice={notice} hint="Drop here to add to media"
          lit={workspaceDropping} onPaths={addPathsToMedia}>
          {notesMode && <NotesModeHeader name={chosenSource!.name} notes={fileNotes.get(chosenSource!.id)?.length ?? 0} onBack={backToVideo} />}
          {/* An applied cut plays on the version before it, where the working cut's times don't hold, and a suggestion's
              dots are all its own: neither has dots beside its band. */}
          <CutPreview simple={{ markReview, seekFromMessage, typedTimes, displayClock, expandedCut, hasTopHeader: notesMode,
            overview: onWorkingClock || displayClock || expandedCut || previewVersion === head ? overview : undefined,
            notice: notesMode ? <NoteSavedNotice saved={noteSaved} boxBusy={written || speaking || !!rewordingItem} onEditInstead={saved => void editInsteadOfNote(saved)} onBackToEdit={backToVideo} onDone={() => setNoteSaved(undefined)} />
              : afterFallback && !source ? <div className="cut-fallback-notice" role="status">
                <span>{afterSource?.version === head
                  ? "Footage around this cut changed later — playing your current video"
                  : "Footage around this cut changed later — playing this cut’s saved video"}</span>
                <span aria-hidden="true">·</span>
                <button type="button" title="Play Before (\)" onClick={letGo(() => chooseCutSide("before"))}>Show Before</button>
              </div> : undefined,
            marks: source ? noteDots : beforeCut ? [] : suggestion && lineFocus ? marks : shownMarks, fit: fitTimeline, focus: lineFocus, label: onVideo, compareHost: reviewingEdit ? compareHost : undefined, above: rejectedCard ?? editCard ?? callCard ?? suggestCard, foot: undoFoot,
            gaps: cutKey && !afterFallback ? [...gaps, ...stagedGaps] : callGaps ?? (stagedGaps.length ? stagedGaps : undefined),
            skippedRanges: afterFallback ? (stagedCalls.length ? stagedCalls.map(c => c.removed) : undefined)
              : cutKey || callView || !stagedCalls.length
              ? joinedPlayer?.clock.removed && playedListen !== appliedListen ? [...joinedPlayer.clock.removed, ...stagedAround.map(c => c.removed)]
                : joinedPlayer?.clock.removed ?? stepsOver(playedListen ?? playedAudition)
              : stagedCalls.map(c => c.removed),
            passageSkips: (!cutKey || afterFallback) && !callView && stagedCalls.length ? stagedCalls.map(c => c.removed) : undefined,
            nextCutPlayback, cutPlayback: appliedListen && beforeTimeline && cutKey && appliedCut && !afterFallback
              ? { key: editPlaybackKey(reviewingEdit!, appliedAfterVersion, cutBase), start: appliedListen.start, side: appliedSide,
                beforeWindow: preparedEdit?.before.window, afterWindow: preparedAfter?.window,
                beforeFile: preparedEdit?.before.file, afterFile: preparedAfter?.file }
              // On the version that still has the footage around the call, Before plays that version, and After the
              // same file as on the working cut, prepared ahead or not, through its own clock.
              : callView && viewAudition && listening
                ? { key: `${callPlaybackKey(listening.index, head ?? "")}@${callView.version}`, start: viewAudition.start, side: listening.side,
                  ...preparedCall && preparedCall.after.version === viewJoined?.version && { afterWindow: preparedCall.after.window, afterFile: preparedCall.after.file } }
              : audition && listening && callTimeline && heard && !conflict
                ? { key: callPlaybackKey(listening.index, callTimeline.version), start: audition.start, side: listening.side,
                  beforeWindow: preparedCall?.before.window, afterWindow: preparedCall?.after.window,
                  beforeFile: preparedCall?.before.file, afterFile: preparedCall?.after.file } : undefined,
            onGap: hearInBefore, onBand, cutAdjust, onPick: pickPoint, onRange: markRange, holdPassage: cutWaits, reviewRange: selectedPart ?? reviewRange,
            questionPassage: activeQuestionSpot ? { key: `${activeQuestionSpot.taskId}:${activeQuestionSpot.range.start}-${activeQuestionSpot.range.end}:${activeQuestionSpot.take}`, range: activeQuestionSpot.range } : undefined,
            ...(openContinuousBroll && { editSection: { range: openContinuousBroll.range, beforeChange: openContinuousBroll.beforeChange } }), heard: heardPick, quiet: quietOpen, versions: versionsShown, onVersionSwitched: () => { setFocus(undefined); } }} threadView={playerView}
            workingCache={workingCache} draftVersion={previewVersion} draft={previewTimeline}
            draftFile={appliedCut ? (afterFallback ? (afterSource?.version === head ? undefined : appliedCache?.url) : beforeCacheUrl) : undefined}
            openingJoin={!source && (appliedCut ? joinPending : openingJoin)} cutLoadError={cutLoadError}
            draftFailed={openingJoin ? !!single.error || (!!single.preview && !listenJoined) : pinnedCallVersion ? !!savedBefore.error : !appliedCut && draftFailed}
            onRetryDraft={openingJoin ? single.retry : pinnedCallVersion ? savedBefore.retry : retryDraft} source={source} autoPlaySource={sourceChoice.play && source === chosenSource} hasCut={hasCut}
            change={side === "after" && draftVersion && !appliedCut ? viewed : undefined} spot={shownPlace} approval={side === "after" && !!draftVersion && !appliedCut} playChange={reviewPlays}
            active={workspaceActive} onMedia={() => setPanel("media")} joined={joinedPlayer} />
        </Dropzone>}
        {!inGrid && transcript && <TranscriptRail compact={false} paneKey={source?.id ?? previewVersion ?? head}
          draft={previewTimeline} displayClock={displayClock} source={source} onAsk={askAbout} onClose={() => setTranscript(false)} />}
      </div>
    </main>
    {panel === "media" && <MediaDrawer uploads={uploads} notice={local ? undefined : notice} openId={notesMode ? chosenSource!.id : undefined}
      onPlay={id => previewSource(id, true)} onClose={() => setPanel(null)} />}
    {panel === "export" && <ExportSheet hasCut={hasCut} initialRange={exportRange} onClose={() => { setPanel(null); setExportRange(undefined); }} />}
  </>;
  return <ReviewRailContext.Provider value={rail}><AimHostContext.Provider value={aimHost}><EditHoverContext.Provider value={hoveredEdit}>
      {page}
    </EditHoverContext.Provider></AimHostContext.Provider></ReviewRailContext.Provider>;
}
