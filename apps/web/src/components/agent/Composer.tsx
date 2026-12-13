import { useContext, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Link } from "react-router-dom";
import { AGENT_LABEL, ELEVENLABS_RETRY_RECORDING, LIVE_DICTATION_PATH, LIVE_DICTATION_RECORD_AGAIN, agentTarget, expectedQuestionOf, inspectSelectedModels,
  type PictureMarks, type SelectedModelIssue, type Task, type TaskAttachment } from "@scarlet/shared";
import { canStartCutReview, cutSummary, type Note, type Project } from "@scarlet/timeline";
import { recordEditReview, requestPosition } from "../../lib/editReviews";
import { recordUndo } from "../../lib/undo";
import { IS_DESKTOP, IS_MOCK, activeDevice, api, errorMessage, localApi } from "../../lib/client";
import { canSignIn, KEY_PROVIDER, useLocalHost } from "../shell/AgentSignIn";
import { useActiveComputer } from "../../lib/activeComputer";
import { isConfiguredAgent, useHostsStore } from "../../stores/hosts";
import { PageCovered } from "../../lib/pageVisibility";
import { readSettings } from "../../lib/settingsSaves";
import { player } from "../../lib/player";
import { trackSave } from "../../lib/pendingSaves";
import { pastedWordsWithPicture } from "../../lib/dropTargets";
import { aimKind, failure, requestLog } from "../../lib/requestLog";
import { messageTimestamps, type MessageClock } from "../../lib/messageTimestamps";
import { useFileDropTarget } from "../../lib/uiHooks";
import { draftPartKey } from "../../stores/draftParts";
import { MAX_ATTACHMENTS, useAttachmentsStore } from "../../stores/attachments";
import { useMediaDragStore } from "../../stores/mediaDrag";
import { usePictureMarksStore, type MarkedFrame } from "../../stores/pictureMarks";
import { reopenMarkedFrame } from "../player/PictureMarks";
import { blurOnPointerClick, isComposing, matchesClearRangeKey } from "../../lib/hotkeys";
import { clock, clockRange, playbackClock, preciseRange } from "../../lib/format";
import type { RecorderResult } from "../../lib/recorder";
import { useSpeech } from "../../lib/speech";
import { openLiveDictation } from "../../lib/liveDictation";
import type { Thread } from "../../lib/threads";
import { usePlayerStore } from "../../stores/player";
import { useProjectStore } from "../../stores/project";
import { commandSkillIds, enabledSkills, useSkillsStore, type SkillCommand } from "../../stores/skills";
import { commandStyleGuideIds } from "../../stores/styleGuides";
import { draftInserter, editTargetAt, markedRangeOf, momentPicker, pointOf, spliceDraft, useUiStore, withMarkedRange, type AgentContext } from "../../stores/ui";
import { Icon, Spinner, InlineError } from "../ui/primitives";
import { AgentChip, CONNECTING_REASON, runChoiceDiffers, useAgentAvailability, useModelsConnecting } from "./AgentChip";
import { SkillCommandInput, type PromptHint } from "./SkillCommandInput";
import { MicButton, type MicActivityState } from "./MicButton";
import { AimTimecode, ComposerAim, type AimItem } from "./ComposerAim";
import { useRangePicker } from "../../stores/rangePicker";
import { ComposerEditTarget, type CurrentFrame } from "./ComposerEditTarget";
import { ComposerAttach } from "./ComposerAttach";
import { AttachedFiles, NO_FILES, NO_MEDIA_IDS, sendMarks } from "./ComposerAttachments";
import { ComposerHintGlow } from "./ComposerHintGlow";
import { QuestionText, type QuestionTimeline } from "./QuestionText";
import { SuggestedSkills } from "./SuggestedSkills";
import { suggestedSkills } from "./skillSuggestions";

const timestampLabel = (time: number) => playbackClock(time).replace(/\.000$/, "");
const lowerFirst = (text: string) => `${text.charAt(0).toLowerCase()}${text.slice(1)}`;
/** The agent, model, effort and speed a note or a revision is given to: the run choice the box is set to. */
const assignment = (run: NonNullable<ReturnType<typeof useAgentAvailability>["effective"]>) =>
  ({ assignTo: agentTarget(run.agent, run.model), effort: run.effort, serviceTier: run.serviceTier });

/** A focused request takes replies. The cut can take a timestamped note or a new project request. */
/** `modelPicker={false}` leaves the model choice to the page, which shows it elsewhere. */
/** `onSent` runs once a message has gone out and left the box empty and aimed at nothing: a new edit, a reply, a revision or an answer. Text typed or a target set while it was on its way is the next message's, and then it doesn't run. */
export function Composer(props: ComposerProps) {
  const project = useProjectStore(s => s.current?.project);
  // The box is its own component, so every hook of it runs on each of its renders: a project opening or closing under
  // a box already on the page mounts or unmounts it instead of changing how many hooks run.
  return project ? <ComposerBox {...props} project={project} /> : null;
}

function RequestLimitHint({ limit, hidden }: { limit: number; hidden: boolean }) {
  const [dismissed, setDismissed] = useState(false);
  if (hidden || dismissed) return null;
  return (
    <div className="request-limit-hint" role="status">
      <span>
        {limit === 1 ? "You’re limited to 1 request at a time." : `You’re at your limit of ${limit} requests at once.`}
      </span>
      <Link className="simple-link" to="/settings#parallel"
        title="Change Requests at once in Settings">Increase limit</Link>
      <button type="button" className="composer-ask-clear" aria-label="Dismiss limit suggestion"
        title="Dismiss" onClick={() => setDismissed(true)}><Icon name="x" size={11} /></button>
    </div>
  );
}

interface Rewording { id: string; text: string; onChange(text: string): void; onSave(text: string, skillIds?: string[]): Promise<void>; onCancel(): void }

export interface PausedAt { time: number; displayTime?: number; version?: string; mediaId?: string }

/**
 * Notes mode: a raw file is on the player, and what is written or said is saved as a note on that file, at the time on
 * screen, for Scarlet to read when the editor asks for an edit. The tag's × sends the message as an edit instead.
 */
export interface NotesTarget { mediaId: string; name: string; onEditInstead(): void; onSaved?(note: Note, text: string): void }

/** The specific cut or edit Scarlet's question is about, named right in the question panel header. */
export interface AskedSubject {
  time?: string;
  label: string;
  /** True while this cut or edit is currently open on the timeline. */
  active?: boolean;
  /** Opens this cut or edit on the timeline while keeping Scarlet's question open. */
  onOpen?(): void;
  /** Lights this cut or edit's marker on the timeline on hover. */
  onHover?(on: boolean): void;
}

interface ComposerProps {
  /** The thread panel sends a new message to this conversation, even if it contains a pending proposal. */
  conversation?: boolean;
  newRequestHint?: string;
  transfer?: "pending" | "queued";
  /** What the message revises, as a tag inside the box before the text: "Cut at 2:05". Its × takes the target off. */
  targetTag?: string;
  /**
   * Which of the questions that wait this answer is for, when Scarlet has asked several: "1 of 2", said in the
   * question panel on top of the box. They are answered one at a time, in the order asked.
   */
  targetTagNote?: string;
  /** The tag is a moment a new edit is about ("At 18:28"), not something being revised. Its × makes the message about the whole video. */
  targetIsPoint?: boolean;
  messageClock?: MessageClock;
  currentFrame?: CurrentFrame;
  onPickTarget?(target: AgentContext | "whole"): void;
  /** Restore the original side before opening a frame marked during a comparison. */
  onOpenMarked?(frame: MarkedFrame): boolean;
  /** What taking the tag off does. Without it, the message becomes a reply to the whole request. */
  onClearTarget?(): void;
  /** ⌘Z in an empty box puts back the tag Backspace or its × just took off. Says whether there was one to put back. */
  onRestoreTarget?(): boolean;
  /**
   * The box is changing the words of a request still in the queue instead of writing a message: it shows `text` alone,
   * across its whole width, and sending saves them. The request's lit bubble in the chat says which it is, so the box
   * has no tag then. Esc leaves them as they were. A message being written waits meanwhile in the store, and comes back
   * once the box is done with the queued one.
   */
  rewording?: Rewording;
  /**
   * Where the editor picked a moment while a cut or an edit is open, on the timeline the player showed. The tag keeps
   * the cut's or edit's own time; Scarlet is told the frame too.
   */
  pausedAt?: PausedAt;
  /** Exact time for a time-based target tag ("Cut at 2:05", "Edit at 0:11"), shown to the millisecond above the box. */
  targetTime?: number;
  /** While the box talks to the cut or edit that's open, its row draws itself here, in place of the tag's words. */
  aimSlot?(el: HTMLElement | null): void;
  /** The video's clock for the times in a message that already has a destination: they read as times and seek there. */
  chipClock?: { duration: number; seek(time: number): void };
  /** Opens the cut Scarlet's question is about, from the question over the box, when that cut isn't open. */
  onOpenAsked?(): void;
  /** The specific cut or edit Scarlet's question is about, named right in the question panel header. */
  askedSubject?: AskedSubject;
  /** Timeline jump support for timestamps/ranges mentioned in Scarlet's question or its task context. */
  askedTimeline?: QuestionTimeline;
  /** Specific waiting question task to display/answer when a thread has multiple open questions. */
  askedTask?: Task | null;
  /** A typed answer keeps its draft until the engine acknowledges the send. */
  onSendingAnswer?(taskId?: string): void;
  /** Move a submitted edit while the request is in flight. Clear it on success or failure. */
  onSendingRevision?(target?: AgentContext): void;
  /** A project with nothing asked yet: the box glows softly until the editor starts typing or speaking. */
  welcome?: boolean;
  /** First-time or not-yet-active editor: suggest enabled skills above the empty box. */
  suggestSkills?: boolean;
  /** A possible follow-up for the empty box. It isn't part of the draft until accepted. */
  promptSuggestion?: PromptHint;
  /** Whether the composer registers its own file-drop zone. Workspace sets false when the whole chat rail owns drops. */
  dropTarget?: boolean;
  /** Notes mode (`NotesTarget`): the message is saved as a note on the raw file that's on the player. */
  notes?: NotesTarget;
  /** A saved note whose words are waiting in the box until a model is available. */
  fromNote?: Note;
  selectedEdit?: AgentContext; onClearSelectedEdit?(): void; thread?: Thread; onCreated?(task: Task): void; onSent?(): void; modelPicker?: boolean }

function ComposerBox({ project, conversation, transfer, newRequestHint, thread, onCreated, onSent, selectedEdit, onClearSelectedEdit, modelPicker = true, targetTag, targetTagNote, targetIsPoint, onClearTarget, onRestoreTarget, rewording, messageClock, currentFrame, onPickTarget, onOpenMarked, pausedAt, targetTime, aimSlot, chipClock, onOpenAsked, askedSubject, askedTimeline, askedTask, onSendingAnswer, onSendingRevision, welcome, suggestSkills, promptSuggestion, dropTarget = true, notes, fromNote }: ComposerProps & { project: Project }) {
  const media = useProjectStore(s => s.current?.media);
  const createTask = useProjectStore((s) => s.createTask);
  const createNote = useProjectStore((s) => s.createNote);
  const revise = useProjectStore((s) => s.revise);
  const context = useUiStore((s) => s.agentContext);
  const setContext = useUiStore((s) => s.setAgentContext);
  const draft = useUiStore((s) => s.agentDraft);
  const setDraft = useUiStore((s) => s.setAgentDraft);
  const firstProjectHint = useUiStore(s => s.firstEditHint === project.id);
  const dismissFirstProjectHint = useUiStore(s => s.dismissFirstEditHint);
  // A project opened with nothing asked yet glows too, until the editor starts a message here.
  const [welcomed, setWelcomed] = useState(false);
  const firstEditHint = firstProjectHint || (!!welcome && !welcomed);
  const dismissFirstEditHint = () => { setWelcomed(true); dismissFirstProjectHint(); };
  const owner = useUiStore(s => s.draftOwner);
  const pickingRange = useRangePicker(s => !!currentFrame && s.active);
  const draftKey = draftPartKey(project.id, owner);
  const clearSentDraft = useUiStore(s => s.clearSentDraft);
  // What was said into the mic always waits in the message box to be read and sent.
  const dictate = useUiStore(s => s.dictate);
  const answerTask = useProjectStore((s) => s.answerTask);
  const focusTick = useUiStore((s) => s.composerFocus);
  const [error, setError] = useState("");
  // Enter was pressed with no agent or model to send to. The line under the box says why for as long as that is so.
  const [refused, setRefused] = useState(false);
  // Enter was pressed while an explicitly selected Vision or Hearing model was unavailable on the target computer.
  const [helperBlocked, setHelperBlocked] = useState(false);
  const [dismissedNoticeKey, setDismissedNoticeKey] = useState("");
  const availability = useAgentAvailability("project");
  const { effective, none } = availability;
  const hosts = useHostsStore((s) => s.hosts);
  const modelSettings = useHostsStore((s) => s.modelSettings);
  const activeComputer = useActiveComputer();
  const remoteComputerName = activeComputer.remote ? activeComputer.name : undefined;
  const modelReport = useMemo(
    () => inspectSelectedModels({
      hosts,
      main: effective ?? (availability.missing ? availability.pick : undefined),
      settings: modelSettings,
      computerName: remoteComputerName,
    }),
    [hosts, effective, availability.missing, availability.pick, modelSettings, remoteComputerName],
  );
  // While Scarlet is still finding its models the header says "Connecting…", and the box says the same, not "Sign in".
  const specificUnavailableReason = availability.missing && modelReport.mainIssue
    ? modelReport.mainIssue.reason === "model_unavailable"
      ? `This project’s model is unavailable${remoteComputerName ? ` on ${remoteComputerName}` : ""} (${modelReport.mainIssue.modelLabel}). Choose another model.`
      : `${modelReport.mainIssue.message} Choose another model.`
    : availability.unavailableReason;
  const localHost = useLocalHost();
  const connecting = useModelsConnecting(availability, localHost);
  const unavailableReason = connecting ? CONNECTING_REASON : specificUnavailableReason;
  const requestLimit = !activeComputer.remote && !IS_MOCK && localHost?.connected && effective
    ? localHost.requestLimitsReached?.[effective.agent] : undefined;
  const [busy, setBusy] = useState(false);
  const voiceAnchor = useRef<AgentContext | null | undefined>(undefined);
  // The time put in the box as a dictation began, for the moment on screen: what was said goes after it.
  const spokenAt = useRef<string | undefined>(undefined);
  // Dictated words that just landed in the box: the cursor goes after them once the box shows them.
  const caretToEnd = useRef(false);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const inputId = useId();
  const library = useSkillsStore(s => s.skills);
  const skillsStatus = useSkillsStore(s => s.status);
  const loadSkills = useSkillsStore(s => s.load);
  const skills = useMemo(() => enabledSkills(library), [library]);
  const skillSuggestionsDismissed = useUiStore(s => s.skillSuggestionsDismissed);
  const dismissSkillSuggestions = useUiStore(s => s.dismissSkillSuggestions);
  const starterSkills = useMemo(() => suggestSkills && !skillSuggestionsDismissed ? suggestedSkills(skills) : [], [suggestSkills, skillSuggestionsDismissed, skills]);
  useEffect(() => {
    if (suggestSkills && !skillSuggestionsDismissed && skillsStatus === "idle") void loadSkills();
  }, [suggestSkills, skillSuggestionsDismissed, skillsStatus, loadSkills]);
  // Files dropped or pasted on the box, and project media dragged from Media, ride on the next message.
  const attached = useAttachmentsStore(s => s.byProject[draftKey]) ?? NO_FILES;
  const attachedMediaIds = useAttachmentsStore(s => s.mediaByProject?.[draftKey]) ?? NO_MEDIA_IDS;
  const attachedMedia = useMemo(() => attachedMediaIds.flatMap(id => media?.find(m => m.id === id) ?? []), [attachedMediaIds, media]);
  const attach = useAttachmentsStore(s => s.add);
  const detach = useAttachmentsStore(s => s.remove);
  const detachMedia = useAttachmentsStore(s => s.removeMedia);
  const mediaDrag = useMediaDragStore(s => s.active?.projectId === project.id ? s.active : null);
  // Marks drawn on the picture ride on the next message too, as their frame on a row of that line.
  const markedFrame = usePictureMarksStore(s => s.byProject[draftKey]?.marks.length ? s.byProject[draftKey] : undefined);
  const fileSlots = Math.max(0, MAX_ATTACHMENTS - attached.length - (markedFrame ? 1 : 0));
  // The desktop app's drops arrive as paths, routed by where the pointer is: the box takes them over the workspace,
  // unless an enclosing chat drop zone already owns file drops for the whole chat column.
  const { over: dropping, dropProps } = useFileDropTarget(
    paths => attach(project.id, paths.map(path => ({ path }))),
    dropTarget,
  );

  // A key that gives the box the cursor (N, R) may still be held as it arrives. Its repeats are that same press, not
  // text: they would type "nnn" into the message. The next key pressed is the first one typed.
  const arrivedByKey = useRef(false);
  useEffect(() => {
    if (focusTick && inputRef.current) {
      const field = inputRef.current;
      if (document.activeElement !== field) {
        field.focus();
        field.setSelectionRange(field.value.length, field.value.length);
      }
      arrivedByKey.current = true;
      useUiStore.setState({ composerFocus: 0 });
    }
  }, [focusTick]);
  // A queued request's words come into the box ready to change, with the caret after them.
  // A transcript can arrive after Esc, even after the editor reopens the same request.
  const rewordSession = useMemo<{ request?: Rewording }>(() => ({}), [rewording?.id]);
  useLayoutEffect(() => {
    rewordSession.request = rewording;
    return () => { rewordSession.request = undefined; };
  }, [rewordSession, rewording]);
  useEffect(() => {
    const input = inputRef.current;
    if (!rewording || !input) return;
    input.focus();
    input.setSelectionRange(input.value.length, input.value.length);
  }, [rewording?.id]); // eslint-disable-line react-hooks/exhaustive-deps
  const value = rewording ? rewording.text : draft;
  // The queued request a recording was begun for. What is said belongs to the box as it was when the microphone opened.
  const voiceReword = useRef<typeof rewordSession>(undefined);
  const saveWords = async (session: typeof rewordSession, text: string) => {
    const request = session.request;
    if (!request) return;
    setError("");
    setBusy(true);
    try {
      const skillIds = await commandSkillIds(text);
      // The library may finish loading after this rewording has closed.
      if (session.request) await request.onSave(text, skillIds);
    } catch (e) {
      requestLog("send-failed", { how: "reword", task: request.id, ...failure(e) }, "warn");
      if (session.request) setError(errorMessage(e));
      throw e;
    } finally {
      setBusy(false);
    }
  };

  const head = project.head ?? undefined;
  const mix = { branch: project.branch ?? "main", branchId: project.branchId };
  const displayAnchor = context === "whole" ? null : context ?? selectedEdit ?? null;
  const replying = !!thread;
  const question = replying && (!displayAnchor?.changeId || selectedEdit) ? (askedTask === undefined ? thread.question : askedTask) : undefined;
  const expectedQuestion = question ? expectedQuestionOf(question) : undefined;
  // In Notes mode a new message is a note on the raw file at the moment picked on it, or else at the time on screen.
  const noteMode = !!notes && !replying && !rewording;
  const notePoint = noteMode && displayAnchor?.mediaId === notes.mediaId && !displayAnchor.changeId ? displayAnchor : undefined;
  const playheadSecond = usePlayerStore(s => noteMode && !notePoint ? Math.floor(s.time) : 0);
  const noteAt = () => notePoint ? { time: notePoint.time, end: notePoint.end } : { time: usePlayerStore.getState().time };
  // An answer goes to the agent that asked. Anything else needs an agent and a model to send to.
  // A note goes to no model, so it can be saved with none signed in.
  const unavailable = !noteMode && none && (!question || availability.missing);
  // Only a signed-out local project can be fixed here. Refreshing, offline and pinned models keep their own recovery.
  const signInToSend = unavailable && !rewording && !IS_MOCK && !activeComputer.remote && !connecting && availability.needsSignIn
    && localHost?.agents.some(a => canSignIn(a.id)) && !localHost.agents.some(isConfiguredAgent);
  const blockingHelperIssues: SelectedModelIssue[] = !noteMode && !rewording && !question && !unavailable
    ? modelReport.activeHelperIssues.filter((i) => i.explicit)
    : [];
  const taskHelperIssues: SelectedModelIssue[] = !noteMode && !rewording && !question && !unavailable
    ? modelReport.explicitHelperIssues.filter((i) => i.role === "task")
    : [];
  const advisoryHelperIssues: SelectedModelIssue[] = !noteMode && !rewording && !question && !unavailable && !blockingHelperIssues.length
    ? [...modelReport.activeHelperIssues, ...taskHelperIssues]
    : [];
  const allNoticeIssues = blockingHelperIssues.length ? [...blockingHelperIssues, ...taskHelperIssues] : advisoryHelperIssues;
  const noticeKey = allNoticeIssues.map((i) => `${i.role}:${i.taskTypeId ?? ""}:${i.agent ?? ""}:${i.model ?? ""}:${i.reason}:${remoteComputerName ?? ""}`).join("|");
  useEffect(() => {
    if (!blockingHelperIssues.length) setHelperBlocked(false);
  }, [blockingHelperIssues.length]);
  const modelNotice = useMemo(() => {
    if (!allNoticeIssues.length) return null;
    const blocking = blockingHelperIssues.length > 0;
    if (!blocking && dismissedNoticeKey === noticeKey) return null;
    const uniqueAgents = [...new Set(allNoticeIssues.map((i) => i.agent).filter(Boolean))];
    const uniqueRoles = [...new Set(allNoticeIssues.map((i) => i.roleLabel))];
    const where = remoteComputerName ? ` on ${remoteComputerName}` : "";
    let text: string;
    if (uniqueAgents.length === 1 && allNoticeIssues.every((i) => i.reason === "signed_out")) {
      const provider = AGENT_LABEL[uniqueAgents[0]!];
      const rolesText = uniqueRoles.length > 1
        ? `${uniqueRoles.slice(0, -1).join(", ")} and ${uniqueRoles.at(-1)}`
        : uniqueRoles[0]!;
      const verb = blocking || allNoticeIssues.some((i) => i.explicit) ? "can’t run" : uniqueRoles.length > 1 ? "aren’t available" : "isn’t available";
      text = `${provider} is signed out${where} — ${rolesText} ${verb}.`;
    } else {
      text = allNoticeIssues.map((i) => i.message).join(" ");
    }
    return { text, blocking, title: allNoticeIssues.map((i) => i.message).join(" ") };
  }, [allNoticeIssues, blockingHelperIssues.length, dismissedNoticeKey, noticeKey, remoteComputerName]);
  const missingHelperRolesLabel = useMemo(() => {
    const roles = [...new Set(blockingHelperIssues.map((i) => i.roleLabel))];
    return roles.length > 1 ? `${roles.slice(0, -1).join(", ")} & ${roles.at(-1)}` : roles[0] ?? "helpers";
  }, [blockingHelperIssues]);
  const pinnedChange = displayAnchor?.changeId && thread?.changes.find(c => c.id === displayAnchor.changeId);
  const olderCutProposal = thread?.latest?.state === "ready" && thread.latest.fromVersion !== head && canStartCutReview(thread.latest);
  const revising = !conversation && replying && (!olderCutProposal || pinnedChange === thread.latest) && !thread.active && (!displayAnchor?.changeId || pinnedChange === thread.latest) &&
    (thread.latest?.state === "ready" || thread.latest?.state === "failed") ? thread.latest : undefined;
  const spot = displayAnchor?.editIndex ?? displayAnchor?.cutIndex;
  // A cut or an edit goes by its time, never a number: "Edit at 0:11".
  const timedEdit = spot !== undefined && displayAnchor ? `${displayAnchor.editIndex !== undefined ? "Edit" : "Cut"} at ${clock(displayAnchor.time)}` : undefined;
  const editTitle = timedEdit ? displayAnchor?.label ?? timedEdit : thread && cutSummary(thread.title);
  const mode = !thread ? "New edit" : displayAnchor?.changeId && !timedEdit && !selectedEdit ? "Revising" : "Reply to";
  const sendLabel = noteMode ? "Save note" : !thread ? "Start new edit" : question ? "Send answer" : displayAnchor?.changeId ? "Send revision" : "Send reply";
  const timestamp = displayAnchor && `${timestampLabel(displayAnchor.time)}${displayAnchor.end === undefined ? "" : `–${timestampLabel(displayAnchor.end)}`}`;
  const targetName = timedEdit ? timedEdit : displayAnchor?.changeId ? displayAnchor.label || editTitle || timestamp : timestamp;
  const sourceName = displayAnchor?.mediaId && media?.find(m => m.id === displayAnchor.mediaId)?.name;
  const targetDetails = [...new Set([targetName, sourceName, displayAnchor?.label].filter(Boolean))].join(" · ");
  const removeTarget = displayAnchor?.changeId ? "Remove revision target" : "Remove timestamp";
  // A reply keeps its original edit if the selection changes while the editor types or dictates.
  const captureTarget = () => {
    // Read as the box is aimed now: a stretch marked on the ruler aims it and writes its times in the same moment,
    // before this render knows of it.
    if (replying && !useUiStore.getState().agentContext) setContext(selectedEdit ?? "whole");
    return displayAnchor;
  };

  /**
   * What a press of send is about to do, for the app log: how it was sent, where it goes and how long it is, never
   * its words. The store logs the request the engine made of it, or why it couldn't.
   */
  const sendFields = (how: string, chars: number, anchor: AgentContext | null = displayAnchor) => ({
    how, dest: question ? "answer" : replying ? "reply" : anchor ? "moment" : "new-edit", chars, aim: aimKind(anchor),
    project: project.id, thread: thread?.id, question: question?.id,
    files: useAttachmentsStore.getState().byProject[draftKey]?.length || undefined,
    media: useAttachmentsStore.getState().mediaByProject?.[draftKey]?.length || undefined,
    marks: usePictureMarksStore.getState().byProject[draftKey]?.marks.length || undefined,
  });
  /** Continue the focused thread, start a note at a moment, or start a new request. */
  /** Sends the message, and says whether the files and project media attached to it went with it. An answer to Scarlet's question carries them as any other message does. */
  const send = async (text: string, anchor = displayAnchor, skillIds?: string[], files?: TaskAttachment[], drawn?: PictureMarks, styleGuideIds?: string[], mediaIds?: string[], opts?: { allowUnavailableHelpers?: boolean }): Promise<boolean> => {
    const attachments = files?.length ? files : undefined;
    const refs = mediaIds?.length ? mediaIds : undefined;
    const allowUnavailableHelpers = opts?.allowUnavailableHelpers ? true : undefined;
    const carried = (attachments || refs)
      ? { ...(attachments && { attachments }), ...(refs && { mediaIds: refs }), ...(drawn && { pictureMarks: drawn }) }
      : undefined;
    const guides = styleGuideIds?.length ? { styleGuideIds } : undefined;
    if (question) {
      // An answer about an edit says which, by its time and name: "Edit at 0:08 · Sponsor transition — …".
      const answer = anchor?.editIndex !== undefined ? `${[`Edit at ${clock(anchor.time)}`, anchor.label].filter(Boolean).join(" · ")} — ${text}`
        : anchor ? `At ${anchor.markedRange || anchor.end !== undefined ? clockRange(anchor.time, anchor.end ?? anchor.time) : clock(anchor.time)}${sourceName ? ` in ${sourceName}` : ""} — ${text}` : text;
      const runWith = effective && runChoiceDiffers(question, effective) ? effective : undefined;
      await answerTask(question.id, answer, skillIds, runWith, { ...carried, expectedQuestion });
      return true;
    }
    if (!effective) throw new Error(unavailableReason);
    let context: Parameters<typeof createTask>[1]["context"];
    if (fromNote) {
      context = { skillIds, ...guides, version: head, mediaId: fromNote.mediaId, time: fromNote.time, end: fromNote.end, ...carried };
    } else if (replying) {
      if (anchor?.changeId && ![...thread.changes, ...thread.flagged ?? []].some(c => c.id === anchor.changeId)) throw new Error("That cut or edit isn’t there any more. Open it again and resend.");
      const position = anchor && { ...requestPosition(anchor), ...stoppedAt() };
      // A revision takes no files or referenced media, so one that carries some is a request in the thread, as a reply is.
      if (revising && !carried) {
        const task = await revise(revising.id, { ...mix, text, skillIds, ...assignment(effective), ...(position && { position }), ...(allowUnavailableHelpers && { allowUnavailableHelpers }) });
        recordEditReview(project.id, anchor, "revise");
        if (task) recordRevision(task);
        return true;
      }
      context = { skillIds, ...guides, version: head, ...position, threadId: thread.id, ...carried };
    } else if (anchor?.mediaId) {
      context = { skillIds, ...guides, version: anchor.version ?? head, mediaId: anchor.mediaId, time: anchor.time, end: anchor.end, ...carried };
    } else if (anchor && carried) {
      // A note at a moment takes no files or referenced media, so a message that carries some is a request about that moment.
      context = { skillIds, ...guides, version: anchor.version ?? head, time: anchor.time, end: anchor.end, clipIds: anchor.clipIds, markedRange: requestPosition(anchor).markedRange, ...carried };
    } else if (anchor) {
      const { task } = await createNote(project.id, { ...mix, skillIds, time: anchor.time, end: anchor.end, clipIds: anchor.clipIds, text, version: anchor.version ?? head, ...assignment(effective), ...(allowUnavailableHelpers && { allowUnavailableHelpers }) });
      if (task) onCreated?.(task);
      return true;
    } else {
      context = { skillIds, ...guides, version: head, ...carried };
    }
    const task = await createTask(project.id, { kind: "edit", ...effective, ...(fromNote && { fromNoteId: fromNote.id }), instruction: text, context: { ...context, ...mix, ...(allowUnavailableHelpers && { allowUnavailableHelpers }) } });
    // A reply stays in its thread; anything else is a new request the page goes to.
    if (!replying) onCreated?.(task);
    else if (!conversation) {
      recordEditReview(project.id, anchor, "revise");
      recordRevision(task);
    }
    return true;
  };
  /** A revision sent is one ⌘Z can take back, named as its tag read when it went. */
  function recordRevision(task: Task) {
    const name = targetTag && targetTag !== "Reply" && targetTag !== "Answer" ? targetTag : undefined;
    recordUndo({ kind: "revision", projectId: project.id, ...mix, taskId: task.id, ...(name && { name }) });
  }
  /** The frame the editor stopped on, for a message to a cut or an edit. */
  function stoppedAt() {
    if (!pausedAt) return {};
    const { time, version, mediaId } = pausedAt;
    return { messageTime: { time, ...version && { version }, ...mediaId && { mediaId } } };
  }
  /** The files and project media ready to go with a message, once any still being added have landed, and taking them off the line once it's out. */
  const filesFor = async () => {
    const frame = usePictureMarksStore.getState().byProject[draftKey];
    const drawing = frame?.marks.length ? frame : undefined;
    const currentMedia = useProjectStore.getState().current?.media ?? [];
    const stagedMediaIds = (useAttachmentsStore.getState().mediaByProject?.[draftKey] ?? []).filter(id => currentMedia.some(m => m.id === id));
    const staged = useAttachmentsStore.getState().byProject[draftKey] ?? [];
    if (!staged.length && !drawing && !stagedMediaIds.length) {
      return { files: undefined, drawn: undefined, mediaIds: undefined, done: () => {} };
    }
    const adding = staged.filter(a => a.state === "adding").map(a => a.key);
    const ready = await useAttachmentsStore.getState().settled(draftKey);
    // A file the message waited for that couldn't be added stops the send: the words stay in the box, and its row too.
    const failed = useAttachmentsStore.getState().byProject[draftKey]?.find(a => a.state === "failed" && adding.includes(a.key));
    if (failed) throw new Error(failed.error ?? "Couldn’t add it");
    const files = ready.flatMap(a => a.attachment ?? []);
    // The marked frame goes as one of the files: past the engine's limit, nothing is uploaded and the box says why.
    if (files.length + (drawing ? 1 : 0) > MAX_ATTACHMENTS) throw new Error(`A message can carry ${MAX_ATTACHMENTS} files, the marked frame included. Remove one.`);
    const drawn = drawing && await sendMarks(project.id, drawing);
    if (drawn) files.push(drawn.attachment);
    return { files: files.length ? files : undefined, drawn: drawn?.marks, mediaIds: stagedMediaIds.length ? stagedMediaIds : undefined, done: (carried: boolean) => {
      if (!carried) return;
      useAttachmentsStore.getState().sent(project.id, staged.map(a => a.key), stagedMediaIds, draftKey);
      // Marks changed while the message went out stay for the next one.
      if (drawing && usePictureMarksStore.getState().byProject[draftKey] === drawing) usePictureMarksStore.getState().clear(draftKey);
    } };
  };

  // Whether the box has nothing left for the next message: no text, and no target the editor aimed it at meanwhile.
  const boxIsFree = () => {
    const box = useUiStore.getState();
    return box.draftOwner !== owner || (!box.agentDraft && (!box.agentContext || box.agentContext === "whole"));
  };

  // The box shows send errors immediately. Let trackSave see them too if a quit is waiting for this send.
  const submitText = async (opts?: { allowUnavailableHelpers?: boolean }) => {
    if (pickingRange) return;
    if (rewording) {
      const words = rewording.text.trim();
      const held = !words ? "empty" : busy ? "still-sending" : (recording || micState !== "idle") ? "recording" : speech.busy ? "listening" : undefined;
      if (held) requestLog("send-ignored", { how: "reword", reason: held, task: rewording.id });
      else {
        speech.clearRetry();
        requestLog("send", { how: "reword", task: rewording.id, chars: words.length });
        await saveWords(rewordSession, words);
      }
      return;
    }
    const text = draft.trim();
    // Enter with nothing it can send does nothing on screen. The log says which, so a message that seemed to go
    // nowhere can be told from one that went.
    const ignored = !text ? "empty" : !noteMode && text === "/" ? "slash-only" : !noteMode && text === "@" ? "at-only" : onlyTime ? "time-only" : busy ? "still-sending" : (recording || micState !== "idle") ? "recording" : speech.busy ? "listening" : undefined;
    if (ignored) return requestLog("send-ignored", { reason: ignored, ...sendFields("typed", text.length) });
    // Leave the draft, its target and attachments in place. Sending it is a separate press after sign-in.
    if (signInToSend) return useUiStore.getState().setAgentSetupOpen("send");
    // Nothing can take the message. Enter says why under the box, where it used to do nothing.
    if (unavailable) {
      requestLog("send-refused", { reason: "unavailable", ...sendFields("typed", text.length) }, "warn");
      return setRefused(true);
    }
    // Never silently drop an explicitly selected Vision or Hearing model that is signed out/unavailable.
    if (!opts?.allowUnavailableHelpers && blockingHelperIssues.length > 0) {
      requestLog("send-refused", { reason: "helper-unavailable", ...sendFields("typed", text.length) }, "warn");
      setHelperBlocked(true);
      return;
    }
    speech.clearRetry();
    requestLog("send", sendFields("typed", text.length));
    setError("");
    setRefused(false);
    setHelperBlocked(false);
    setBusy(true);
    if (question) onSendingAnswer?.(question.id);
    const revision = !question && !noteMode && !fromNote && replying && !conversation && displayAnchor?.changeId;
    if (revision) onSendingRevision?.(displayAnchor);
    try {
      if (noteMode) {
        // Notes are plain text. Commands and anything staged on the box belong to the next edit.
        const { note } = await createNote(project.id, { mediaId: notes.mediaId, ...noteAt(), text, ...(head && { version: head }) });
        notes.onSaved?.(note, text);
      } else {
        // Capture the files at Send, even if looking up a command or finishing an upload takes a while.
        const [skillIds, styleGuideIds, { files, drawn, mediaIds, done }] = await Promise.all([
          commandSkillIds(draft), commandStyleGuideIds(draft), filesFor(),
        ]);
        done(await send(text, displayAnchor, skillIds, files, drawn, styleGuideIds, mediaIds, opts));
      }
      clearSentDraft(owner, { agentDraft: draft, agentContext: context });
      if (boxIsFree()) onSent?.();
    } catch (e) {
      // The words stay in the box, with the reason under it.
      requestLog("send-failed", { how: "typed", chars: text.length, ...failure(e) }, "warn");
      setError(errorMessage(e));
      throw e;
    } finally {
      if (question) onSendingAnswer?.();
      if (revision) onSendingRevision?.();
      setBusy(false);
    }
  };

  // One of the answers Scarlet offered, pressed over the box (`askPanel`): it goes as that answer typed and sent would,
  // with any files waiting for the message. Words being written in the box stay there.
  const submitChoice = async (choice: string) => {
    const ignored = !question ? "no-question" : busy ? "still-sending" : speech.busy ? "listening" : undefined;
    if (ignored) return requestLog("send-ignored", { how: "choice", reason: ignored });
    if (unavailable) return setRefused(true);
    requestLog("send", sendFields("choice", choice.length));
    setError("");
    setBusy(true);
    try {
      const { files, drawn, mediaIds, done } = await filesFor();
      done(await send(choice, displayAnchor, undefined, files, drawn, undefined, mediaIds));
      if (boxIsFree()) onSent?.();
    } catch (e) {
      requestLog("send-failed", { how: "choice", ...failure(e) }, "warn");
      setError(errorMessage(e));
      throw e;
    } finally {
      setBusy(false);
    }
  };

  // Voice always lands in the message box so the editor can read and fix it before sending.
  const speech = useSpeech(async (text) => {
    // Said while the box held a queued request's words: what was said takes their place in the box, and waits there
    // as typed words do. The tick saves it and Esc leaves the request as it was. Words the editor put back meanwhile
    // stay as they were, and what was said for them is not put into the draft.
    if (voiceReword.current) {
      voiceReword.current.request?.onChange(text);
      inputRef.current?.focus();
      return;
    }
    const anchor = voiceAnchor.current === undefined ? displayAnchor : voiceAnchor.current;
    // A dictation begun with nothing in the box starts at the moment on screen (`spokenAt`). Said with a time of its
    // own, that time is the one meant and the moment's comes out; said without one, it reads "At 2:05, cut this".
    const spoken = spokenAt.current;
    spokenAt.current = undefined;
    const box = useUiStore.getState();
    const original = box.draftOwner === owner ? box : owner ? box.savedDrafts[owner] : undefined;
    const replaceClock = !!spoken && original?.agentDraft.trim() === spoken;
    let said = text;
    let aim = anchor ?? (replying ? "whole" as const : null);
    if (replaceClock) {
      if (messageTimestamps(text, Infinity).length) aim = null;
      else {
        aim = original.agentContext ?? aim;
        said = `At ${spoken}, ${/^(?:I\b|[A-Z]{2})/.test(text) ? text : lowerFirst(text)}`;
      }
    }
    // What was said goes at the end of what is being written, aimed where the message would have gone,
    // with the cursor after it. Enter sends the words; nothing goes on its own.
    requestLog("dictated", { chars: said.length, aim: aimKind(anchor), project: project.id, thread: thread?.id, ...(spoken && { at: "moment" }) });
    caretToEnd.current = true;
    if (!dictate(owner, said, aim, replaceClock)) caretToEnd.current = false;
  }, setError);
  const covered = useContext(PageCovered);
  const [liveDictation, setLiveDictation] = useState<string>();
  const dictationSettingsChanged = error === LIVE_DICTATION_RECORD_AGAIN || error === ELEVENLABS_RETRY_RECORDING;
  useEffect(() => {
    // Don't start a new stream with the old consent while changed settings are still being saved.
    if (covered) { setLiveDictation(undefined); return; }
    if (!IS_DESKTOP || activeComputer.remote || speech.signingIn) return;
    let current = true;
    void readSettings(localApi()).then(({ settings, elevenLabsTranscription }) => {
      const { provider, elevenLabs } = settings.transcription;
      if (current) setLiveDictation(provider === "elevenlabs" && elevenLabs?.liveDictation && elevenLabsTranscription?.liveDictationAvailable
        ? elevenLabsTranscription.liveDictationRevision : undefined);
    }).catch(() => { if (current) setLiveDictation(undefined); });
    return () => { current = false; };
  }, [covered, activeComputer.remote, dictationSettingsChanged, speech.signingIn]);
  // A spoken message is in the box from the moment the microphone is asked for until it lands in the draft or is dropped. The page
  // keeps the box aimed where it was meanwhile, as it does for typed words: aiming it elsewhere builds the box again,
  // which would drop the recording, or put the rest of what is said into whatever the box is aimed at then.
  const [recording, setRecording] = useState(false);
  const [micState, setMicState] = useState<MicActivityState>("idle");
  const [heard, setHeard] = useState(false);
  const setSpeaking = useUiStore(s => s.setSpeaking);
  useEffect(() => setSpeaking(recording || heard), [recording, heard, setSpeaking]);
  useEffect(() => () => setSpeaking(false), [setSpeaking]);
  // Never write microphone audio to disk. A live recording or a clip still available for Retry
  // needs a decision from the editor. A transcription already in progress can finish into its draft.
  useLayoutEffect(() => {
    if (!recording && !speech.canRetry) return;
    const keepRecording = (event: Event) => event.preventDefault();
    window.addEventListener("beforeunload", keepRecording);
    return () => window.removeEventListener("beforeunload", keepRecording);
  }, [recording, speech.canRetry]);
  useLayoutEffect(() => {
    const field = inputRef.current;
    if (covered || !caretToEnd.current || !field) return;
    caretToEnd.current = false;
    field.focus();
    field.setSelectionRange(field.value.length, field.value.length);
  }, [covered, value]);
  const onVoice = async (r: RecorderResult) => {
    setError("");
    setHeard(true);
    try {
      return await trackSave(speech.handle(r));
    } finally {
      setHeard(false);
    }
  };
  const retryVoice = async () => {
    setError("");
    setHeard(true);
    try {
      return await trackSave(speech.retry());
    } finally {
      setHeard(false);
    }
  };

  // A new note uses the first timestamp in its text. Replies, selected transcript words and marked ranges already
  // have a destination. A saved point stays on its original source/version even if the editor browses elsewhere.
  const typedPoint = context && context !== "whole" && context.fromMessage ? context : undefined;
  // Only a message the editor hasn't aimed takes its place from its words. A moment they picked stays where it is
  // whatever times are typed, and once they took the aim off with × ("whole") a typed time doesn't put it back.
  const aimsByText = !context || !!typedPoint;
  const inputClock = !replying && !rewording && (!displayAnchor || pointOf(displayAnchor)) ? messageClock : undefined;
  const sameClock = !typedPoint || (typedPoint.version === inputClock?.version && typedPoint.mediaId === inputClock?.mediaId);
  const duration = inputClock?.duration ?? (rewording ? 0 : chipClock?.duration) ?? 0;
  const times = useMemo(() => messageTimestamps(value, duration), [value, duration]);
  const firstTime = times[0]?.time;
  // A time alone says where but not what: there is nothing to send until words follow it.
  const onlyTime = !rewording && times.length === 1 && value.trim() === times[0]!.text;
  useLayoutEffect(() => {
    if (rewording || replying || !aimsByText) return;
    if (typedPoint && !sameClock && messageTimestamps(value, Infinity).some(t => t.time === typedPoint.time)) return;
    if (inputClock && firstTime !== undefined) {
      // A clock in whole seconds covers the moment it names to the frame.
      if (sameClock && typedPoint && (firstTime === typedPoint.time || (!times[0]!.text.includes(".") && Math.floor(typedPoint.time) === firstTime))) return;
      setContext({ ...editTargetAt(firstTime, inputClock.version, inputClock.timeline, inputClock.mediaId), fromMessage: true });
    } else if (typedPoint) setContext(null);
  }, [value, firstTime, inputClock, typedPoint, sameClock, rewording, replying, aimsByText, setContext]);
  const tagWords = targetTag && lowerFirst(targetTag);
  // What the tag's message does, for its hover note: a cut or an edit is revised, a question answered, an edit replied to.
  const answerNote = question && targetTag === "Answer" ? targetTagNote : undefined;
  const tagAct = !targetTag ? undefined : question && targetTag === "Answer" ? answerNote ? `Answering question ${answerNote}. The next follows once this is sent.` : "Answering Scarlet’s question"
    : thread && targetTag === "Reply" ? "Replying to this edit" : `Revising ${tagWords === "whole edit" ? "the whole edit" : tagWords}`;
  // What taking the tag off says it does instead.
  const newEditInstead = tagAct && `Start a new edit instead of ${lowerFirst(tagAct)}`;
  const tag = rewording ? undefined : targetTag;
  // A stretch marked on the timeline's ruler rides with the message in the words themselves, so the line over the box
  // doesn't say it again. Words chosen in the transcript ("Ask about this") for a new edit show the Range tag so the
  // box names them and can take them off.
  const marked = rewording ? undefined : markedRangeOf(context);
  const chosenRange = !rewording && !marked && context && context !== "whole" && !context.changeId && context.end !== undefined
    ? { start: context.time, end: context.end } : undefined;
  const shownRange = chosenRange;
  const markedWords = marked ? marked.display?.words ?? preciseRange(marked.start, marked.end) : "";
  const rangeInWords = !!marked && !marked.fromComposer && value.includes(markedWords);
  const rangeWords = shownRange ? preciseRange(shownRange.start, shownRange.end) : "";
  const rangePrecise = shownRange ? `${playbackClock(shownRange.start)} – ${playbackClock(shownRange.end)}` : "";
  // The question the box answers sits on top of it, and says itself who the message goes to: no Answer tag in the box.
  const asked = question && tag === "Answer" ? question : undefined;
  const choices = asked?.questionChoices?.length ? asked.questionChoices : undefined;
  // "Answer" and "Reply" name who the message goes to. The target label shows the place it is about.
  const wordTag = asked ? undefined : tag === "Answer" || tag === "Reply" ? tag : undefined;
  const placeTag = wordTag || asked ? undefined : tag;
  const takeOffTarget = () => {
    if (onClearTarget) onClearTarget(); else setContext("whole");
    inputRef.current?.focus();
  };
  // The marked or transcript range Backspace or its × just took off the box, and what that left the box aimed at. ⌘Z in the empty box
  // puts the range back, until the box is aimed again, written in or spoken into.
  const rangeTakenOff = useRef<{ was: AgentContext; left: AgentContext | null }>(undefined);
  /** Takes the marked or transcript range off the message, and says what the box was aimed at and what that leaves. */
  const takeOffRange = () => {
    const was = context && context !== "whole" ? context : undefined;
    const left = withMarkedRange(context, undefined);
    setContext(left, was?.changeId ? was : undefined);
    return was && { was, left };
  };
  useEffect(() => {
    if (rangeTakenOff.current && rangeTakenOff.current.left !== context) rangeTakenOff.current = undefined;
  }, [context]);
  // Its times deleted from the words, the stretch is off the message too.
  const hadRangeInWords = useRef(false);
  useEffect(() => {
    if (marked && !marked.fromComposer && hadRangeInWords.current && !rangeInWords && !rewording) takeOffRange();
    hadRangeInWords.current = rangeInWords;
  }, [rangeInWords, marked]); // eslint-disable-line react-hooks/exhaustive-deps
  const restoreRange = () => {
    const taken = rangeTakenOff.current;
    rangeTakenOff.current = undefined;
    if (!taken) return false;
    setContext(taken.was);
    return true;
  };
  const exactTime = targetTime !== undefined ? targetTime
    : displayAnchor && placeTag && (placeTag.endsWith(` at ${clock(displayAnchor.time)}`) || placeTag === `At ${clock(displayAnchor.time)}`)
      ? displayAnchor.time : undefined;
  const exactClock = exactTime !== undefined ? playbackClock(exactTime) : displayAnchor ? playbackClock(displayAnchor.time) : undefined;
  const placeDisplay: ReactNode = (() => {
    if (!placeTag) return undefined;
    if (targetIsPoint) {
      const time = placeTag.replace(/^At /, "");
      return <><span className="composer-aim-verb">At</span> <AimTimecode key={`pt:${placeTag}:${exactClock ?? ""}`} value={time} precise={exactClock} /></>;
    }
    const timed = /^(Cut|Edit|\d+ edits) at (.+)$/.exec(placeTag);
    if (timed) {
      const noun = timed[1]!;
      const time = timed[2]!;
      return <><span className="composer-aim-verb">{noun}</span> <AimTimecode key={`edit:${placeTag}:${exactClock ?? time}`} value={time} precise={exactClock} /></>;
    }
    return <span className="composer-aim-verb">{placeTag}</span>;
  })();
  const placeName = placeTag
    ? targetIsPoint ? placeTag.replace(/^At /, "") : placeTag
    : undefined;
  const rowClockAt = exactTime ?? displayAnchor?.time;
  const aimRowTime = aimSlot && rowClockAt !== undefined
    ? <AimTimecode key={`rowtime:${placeTag ?? ""}:${rowClockAt}`} value={clock(rowClockAt)} precise={playbackClock(rowClockAt)} />
    : undefined;
  const noteTime = notePoint ? notePoint.time : playheadSecond;
  const noteWhere = notePoint?.end !== undefined ? preciseRange(notePoint.time, notePoint.end) : clock(noteTime);
  const noteAim: AimItem | undefined = noteMode ? {
    key: `note:${notes.mediaId}`,
    name: `Note at ${noteWhere} in ${notes.name}`,
    displayName: <span className="composer-aim-note"><Icon name="note" size={12} /><span className="composer-aim-verb">Note at</span> <AimTimecode key={`note:${noteWhere}`} value={noteWhere} precise={notePoint?.end === undefined ? playbackClock(noteTime) : undefined} /><span className="composer-aim-file">· {notes.name}</span></span>,
    title: `Saved as a note on ${notes.name}. Nothing gets edited now.`,
    clearLabel: "Send as an edit instead",
    onClear: () => { notes.onEditInstead(); inputRef.current?.focus(); },
  } : undefined;
  const aimItem: AimItem | undefined = noteAim ?? (shownRange ? {
    key: `range:${shownRange.start}/${shownRange.end}`,
    name: `Range ${rangeWords}`,
    displayName: <><span className="composer-aim-verb">Range</span> <AimTimecode key={`range:${shownRange.start}/${shownRange.end}`} value={rangeWords} precise={rangePrecise} /></>,
    clearLabel: marked ? `Take the marked range ${rangeWords} off the message` : `Take the range ${rangeWords} off the message`,
    onClear: () => {
      const taken = takeOffRange();
      // Taken off a box with words in it, the range isn't ⌘Z's to put back: the words keep their own ⌘Z.
      rangeTakenOff.current = draft.trim() ? undefined : taken;
      inputRef.current?.focus();
    },
  } : placeTag ? {
    key: `target:${placeTag}`,
    name: placeName!,
    // Keyed, so the row's place is never reused for the tag's own words when the row goes: its copy of the row is
    // drawn into it from outside, and a reused place would wipe that copy out from under it (a crash on the next
    // call opened from Needs review).
    displayName: aimSlot ? <span className="composer-aim-wrap">{!targetIsPoint && <span className="composer-aim-badge" role="img" aria-label="Revising"><Icon name="reply" size={11} /></span>}<span key="aim-row" className="composer-aim-row" ref={aimSlot} /><span key="aim-plain" className="composer-aim-plain">{placeDisplay}</span>{aimRowTime && <span key="aim-row-time" className="composer-aim-row-time">{aimRowTime}</span>}</span> : placeDisplay,
    title: `About ${placeName}`,
    clearLabel: targetIsPoint ? `Take “${placeTag}” off: the message is about the whole video` : newEditInstead!,
    onClear: takeOffTarget,
  } : undefined);
  const showCheck = rewording || noteMode;
  const saveLabel = rewording ? "Save the new words" : sendLabel;
  function changeText(text: string) {
    dismissFirstEditHint();
    setError("");
    speech.clearRetry();
    if (rewording) return rewording.onChange(text);
    if (text.trim()) {
      rangeTakenOff.current = undefined;
      captureTarget();
    }
    setRefused(false);
    setHelperBlocked(false);
    setDraft(text);
  }
  // A time picked on the timeline (Shift + click, Shift + drag, N) goes into the words where the cursor is.
  const caretAfter = useRef<number>(undefined);
  useEffect(() => {
    if (rewording) return;
    const insert = (text: string, replaces?: string, stay?: boolean) => {
      const field = inputRef.current, words = useUiStore.getState().agentDraft;
      const next = spliceDraft(words, field ? field.selectionStart ?? words.length : words.length, text, replaces);
      if (next.text === words) return;
      if (text && !stay) caretAfter.current = next.caret;
      changeText(next.text);
    };
    draftInserter.insert = insert;
    return () => { if (draftInserter.insert === insert) draftInserter.insert = undefined; };
  });
  useLayoutEffect(() => {
    const caret = caretAfter.current, field = inputRef.current;
    caretAfter.current = undefined;
    if (caret === undefined || !field) return;
    field.setSelectionRange(caret, caret);
    field.focus();
    field.setSelectionRange(caret, caret);
  }, [value]);
  const dictating = micState !== "idle" || recording;
  const isRecording = micState === "recording" || (recording && micState !== "requesting");
  const transcribing = speech.busy;
  const voiceBar = dictating || transcribing;
  const hasDraft = value.trim().length > 0;
  const firstRequest = useUiStore(s => s.editorRequests === 0);
  const payingByKey = firstRequest && effective && canSignIn(effective.agent) && !activeComputer.remote &&
    !noteMode && !rewording && !question && availability.agents.some(a => a.id === effective.agent && a.auth === "api_key")
    ? KEY_PROVIDER[effective.agent] : undefined;
  const offerSignIn = signInToSend && hasDraft && !onlyTime && draft.trim() !== "/" && draft.trim() !== "@";
  // A reply can arrive while the editor is already writing or speaking. Clearing the draft shouldn't bring it back.
  useEffect(() => {
    if (promptSuggestion && !rewording && (value || voiceBar)) promptSuggestion.dismiss();
  }, [promptSuggestion, rewording, value, voiceBar]);
  const suggestPrompt = !value && !voiceBar && !busy && !rewording && !noteMode && !fromNote && !question &&
    !displayAnchor && !tag && !attached.length && !attachedMediaIds.length && !markedFrame && !dropping && !mediaDrag;
  const showSuggestedSkills = Boolean(
    suggestSkills &&
    !skillSuggestionsDismissed &&
    !rewording &&
    !noteMode &&
    !conversation &&
    !replying &&
    !asked &&
    !aimItem &&
    !attached.length &&
    !attachedMedia.length &&
    !markedFrame &&
    !dictating &&
    !transcribing &&
    !hasDraft &&
    starterSkills.length > 0,
  );
  const [openSkillsTick, setOpenSkillsTick] = useState(0);
  const pickSuggestedSkill = (skill: SkillCommand) => {
    const text = `/${skill.name} `;
    caretAfter.current = text.length;
    changeText(text);
  };
  const browseAllSkills = () => {
    caretAfter.current = 1;
    changeText("/");
    setOpenSkillsTick(n => n + 1);
  };
  const boxClass = [
    "composer-box",
    firstEditHint && "first-edit-hint",
    isRecording && "is-recording",
    voiceBar && (!hasDraft && !wordTag ? "is-voice-only" : "is-voice-docked"),
  ].filter(Boolean).join(" ");
  const helperBlockedReason = helperBlocked && blockingHelperIssues.length > 0
    ? blockingHelperIssues.map((i) => i.message).join(" ")
    : "";
  const errorText = error || (refused && unavailable && unavailableReason) || helperBlockedReason || "";

  // In an open conversation the queued bubble already explains the wait.
  const transferNotice = transfer && !noteMode && !rewording && !question && !displayAnchor?.changeId && !revising && (
    hasDraft ? "Send now. Scarlet will start after the transfer finishes."
      : !conversation && transfer === "queued" ? "Request queued until the transfer finishes." : undefined
  );
  // Keep the richer revision and raw-file rows above the draft. A time already in the
  // editor's words stays there even when they choose a different target.
  const aimLine = aimItem && <div className="composer-aim-line">
    <ComposerAim item={aimItem} disabled={recording || heard} disabledReason="Waits until what you’re saying is sent" />
  </div>;
  const footerAim = !noteMode && !voiceBar && (targetIsPoint || !!shownRange);
  function timelineTarget() {
    if (rewording || noteMode || voiceBar) return;
    if (marked) return <>Range <AimTimecode key={markedWords} value={markedWords}
      precise={marked.display?.precise ?? `${playbackClock(marked.start)} – ${playbackClock(marked.end)}`} /></>;
    if (aimItem) return;
    const target = fromNote ?? displayAnchor;
    if (!target) return !replying && !tag && !conversation ? "Whole video" : undefined;
    if ("changeId" in target && target.changeId) return;
    if (target.end !== undefined) return <>Range {preciseRange(target.time, target.end)}</>;
    return <>At <AimTimecode key={target.time} value={clock(target.time)} precise={playbackClock(target.time)} /></>;
  }
  const timelineLabel = timelineTarget();
  const canPick = currentFrame && messageClock && !rewording && !replying && !conversation && !noteMode && !fromNote &&
    !voiceBar && !displayAnchor?.changeId && !displayAnchor?.mediaId && (!tag || targetIsPoint);
  const pickTarget = (next: AgentContext | "whole") => {
    rangeTakenOff.current = undefined;
    (onPickTarget ?? setContext)(next);
    inputRef.current?.focus();
  };
  const targetPicker = canPick && <ComposerEditTarget target={displayAnchor} messageClock={messageClock}
    currentFrame={currentFrame} disabled={busy || recording || heard} onTarget={pickTarget}
    onClear={() => {
      if (aimItem && !draft) return aimItem.onClear();
      if (marked && !draft) {
        rangeTakenOff.current = takeOffRange();
        inputRef.current?.focus();
      } else pickTarget("whole");
    }} />;
  const editor = (
    <div className="composer-input">
      <div className="composer-context-row">
        {targetName && !rewording && <div className="composer-scope" title={targetDetails}>
          <Icon name={displayAnchor?.changeId ? "film" : "clock"} size={12} />
          <span className="composer-target-name">{targetName}</span>
          <button type="button" className="composer-target-clear" aria-label={removeTarget} aria-description={targetDetails}
            title={`${removeTarget} · ${targetDetails}`}
            onClick={() => {
              if (selectedEdit) onClearSelectedEdit?.();
              setContext("whole");
              inputRef.current?.focus();
            }}><Icon name="x" size={11} /></button>
        </div>}
        {modelPicker && <div className="composer-model"><AgentChip modelScope="project" threadInput={thread ? question ? "answer" : "reply" : undefined} /></div>}
      </div>
      {/* Scarlet's question, while the box answers it: attached to the top of the box, with the answers it offers to pick
          with one press. Its × makes the message a new edit instead, as the Answer tag's did. */}
      {asked && <div className="composer-ask" role="group" aria-label="Scarlet’s question">
        <div className="composer-ask-head">
          <span className="composer-ask-dot" aria-hidden />
          <span className="composer-ask-label">
            {askedSubject ? <>Scarlet asks about {askedSubject.onOpen
              ? <button type="button"
                  className={`composer-ask-subject is-link${askedSubject.active ? " is-active" : ""}`}
                  title={`${askedSubject.time ? `${askedSubject.time} ` : ""}${askedSubject.label} · Click to show on the timeline`}
                  aria-label={`Show ${askedSubject.time ? `${askedSubject.time} ` : ""}${askedSubject.label} on the timeline`}
                  aria-current={askedSubject.active ? "true" : undefined}
                  onClick={e => { blurOnPointerClick(e); askedSubject.onOpen!(); }}
                  onPointerEnter={askedSubject.onHover ? () => askedSubject.onHover!(true) : undefined}
                  onPointerLeave={askedSubject.onHover ? () => askedSubject.onHover!(false) : undefined}>
                  {askedSubject.time && <span className="composer-ask-time">{askedSubject.time}</span>}
                  <span className="composer-ask-subject-words">{askedSubject.label}</span>
                </button>
              : <span className="composer-ask-subject">
                  {askedSubject.time && <span className="composer-ask-time">{askedSubject.time}</span>}
                  <span className="composer-ask-subject-words">{askedSubject.label}</span>
                </span>}</> : "Scarlet asks"}
            {answerNote && <span className="composer-ask-count"> · {answerNote}</span>}
          </span>
          {onOpenAsked && !askedSubject?.onOpen && !askedTimeline?.fallback && <button type="button" className="simple-link composer-ask-open" onClick={onOpenAsked}>Open cut</button>}
          {/* A spoken message stays where it was said until it is out: aiming the box elsewhere would drop it. */}
          <button type="button" className="composer-ask-clear" disabled={recording || heard} aria-label={newEditInstead}
            title={recording || heard ? "Waits until what you’re saying is sent" : "New edit instead"} onClick={takeOffTarget}><Icon name="x" size={11} /></button>
        </div>
        <p className="composer-ask-text"><QuestionText text={asked.question ?? ""} timeline={askedTimeline} /></p>
        {choices && <div className="composer-ask-choices">
          {choices.map(choice => <button key={choice} type="button" className="composer-ask-choice" disabled={busy || speech.busy || recording || heard}
            onClick={() => void trackSave(submitChoice(choice))}>{choice}</button>)}
        </div>}
      </div>}
      {/* Selected helper / provider unavailability notice above the box so signed-out Vision/Hearing/Task models are never a surprise. */}
      {modelNotice && !asked && (
        <div className="composer-model-notice" role="status" data-composer-model-notice title={modelNotice.title}>
          <span className="composer-ask-dot" aria-hidden />
          <span className="composer-model-notice-text">{modelNotice.text}</span>
          {!activeComputer.remote && <button
            type="button"
            className="simple-link composer-model-notice-action"
            onClick={() => useUiStore.getState().setAgentSetupOpen(true)}
          >
            Providers
          </button>}
          {!modelNotice.blocking && (
            <button
              type="button"
              className="composer-ask-clear"
              aria-label="Dismiss notice"
              title="Dismiss"
              onClick={() => setDismissedNoticeKey(noticeKey)}
            >
              <Icon name="x" size={11} />
            </button>
          )}
        </div>
      )}
      {!footerAim && aimLine}
      {(attached.length > 0 || attachedMedia.length > 0 || markedFrame) && <AttachedFiles projectId={project.id} files={attached} media={attachedMedia}
        onRemove={key => { detach(draftKey, key); inputRef.current?.focus(); }}
        onRemoveMedia={id => { detachMedia(draftKey, id); inputRef.current?.focus(); }}
        marked={markedFrame} onOpenMarked={frame => {
          if (!onOpenMarked?.(frame)) reopenMarkedFrame(project.id, frame);
        }} onRemoveMarked={() => { usePictureMarksStore.getState().clear(draftKey); inputRef.current?.focus(); }} />}
      {/* Esc leaves a queued request's words as they were, unless the skill list took it first. */}
      {/* While an input method composes, Esc is its own: it puts away its candidates, and the words stay in the box. */}
      {/* Backspace in an empty box takes the tag off, as its × does, and ⌘Z puts it back. A held Backspace that just emptied the box doesn't. */}
      <div className={boxClass} onKeyDown={e => {
        if (rewording && e.key === "Escape" && !e.defaultPrevented && !isComposing(e)) rewording.onCancel();
        const emptyBox = !pickingRange && !e.defaultPrevented && !isComposing(e) && !recording && !heard && e.target === inputRef.current && !inputRef.current.value;
        // Esc or Option/Alt+X in an empty box takes a range off at once, as they do elsewhere on the page. A popover
        // that is open takes its own Esc first. A marked stretch read in the words (`timesInWords`) comes off the same way.
        if (e.key === "Escape" && !e.shiftKey && !e.metaKey && !e.ctrlKey && !e.altKey && emptyBox && (shownRange || marked) && !document.querySelector("[data-escape-owner]")) {
          e.preventDefault();
          rangeTakenOff.current = takeOffRange();
        }
        if (matchesClearRangeKey(e) && emptyBox && (shownRange || marked) && !document.querySelector("[data-escape-owner]")) {
          e.preventDefault();
          rangeTakenOff.current = takeOffRange();
        }
        if (e.key === "Delete" && !e.repeat && !e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey && emptyBox && (shownRange || marked)) {
          e.preventDefault();
          if (shownRange && aimItem) aimItem.onClear(); else rangeTakenOff.current = takeOffRange();
        }
        if (e.key === "Backspace" && !e.repeat && !e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey && emptyBox && (aimItem || wordTag || asked || marked?.fromComposer)) {
          e.preventDefault();
          // "Answer" and "Reply", and the question over the box, come off as their own × takes them off.
          if (aimItem) aimItem.onClear(); else if (marked?.fromComposer) rangeTakenOff.current = takeOffRange(); else takeOffTarget();
        }
        if (e.key.toLowerCase() === "z" && (e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey && emptyBox && !rewording && (restoreRange() || onRestoreTarget?.())) {
          e.preventDefault();
        }
      }}
        onKeyDownCapture={e => {
          if (!e.repeat) arrivedByKey.current = false;
          else if (arrivedByKey.current) e.preventDefault();
        }}
        // A file pasted into the box is attached, as one dropped on it is. Pasted words are typed as usual, also when a
        // picture of them came along: cells copied in Excel and text from Keynote or Pages put one beside the text.
        onPaste={e => {
          const files = Array.from(e.clipboardData?.files ?? []);
          if (!files.length || rewording || pastedWordsWithPicture(e.clipboardData)) return;
          e.preventDefault();
          attach(project.id, files);
        }}>
        {/* The welcome glow: a soft light that drifts round the box's edge until the editor starts here. */}
        {firstEditHint && <ComposerHintGlow />}
        <label htmlFor={inputId} className="composer-destination sr-only">{rewording ? "Changing the words of a queued request" : <>{mode}{editTitle && ` ${editTitle}`}</>}</label>
        {transferNotice && <div className="composer-transfer" role="status">
          <Icon name="clock" size={13} />{transferNotice}
        </div>}
        <div className="composer-row">
          <SkillCommandInput key={owner} id={inputId} inputRef={inputRef} value={value} skills={skills} plain={noteMode} openListTick={openSkillsTick}
            suggestion={suggestPrompt ? promptSuggestion : undefined}
            placeholder={rewording ? "What should it ask instead?" : noteMode ? "Add a note…" : choices ? "Or type your own answer…" : question ? "Answer Scarlet…" : displayAnchor?.changeId && context ? (placeTag ? "What should change here?" : "What should change?") : conversation ? "Ask a follow-up…" : replying ? "Write a follow-up…" : newRequestHint ?? NEW_EDIT_HINT}
            timestamps={sameClock ? times : undefined} onTimestamp={inputClock?.seek ?? chipClock?.seek} onChange={changeText} onSubmit={() => void trackSave(submitText())} />
        </div>
        <div className="composer-actions">
          {!voiceBar && !rewording && !noteMode && <ComposerAttach disabled={busy} full={!fileSlots}
            onAttach={files => {
              inputRef.current?.focus();
              if (files.length > fileSlots) {
                setError(`No files added. Choose up to ${fileSlots} ${fileSlots === 1 ? "file" : "files"}.`);
                return;
              }
              setError("");
              attach(project.id, files);
            }} />}
          {targetPicker || (footerAim ? aimLine : timelineLabel && <span className="composer-timeline-label">{timelineLabel}</span>)}
          {wordTag && <span className="composer-tag" title={tagAct}>
            <span className="composer-tag-name">{wordTag}</span>
            {wordTag === "Answer" && answerNote && <span className="composer-tag-note">{answerNote}</span>}
            {/* A spoken message stays where it was said until it is out: aiming the box elsewhere would drop it. */}
            <button type="button" className="composer-tag-clear" disabled={recording || heard}
              aria-label={newEditInstead}
              title={recording || heard ? "Waits until what you’re saying is sent" : "New edit instead"} onClick={takeOffTarget}><Icon name="x" size={10} /></button>
          </span>}
          {/* The reason is only for a mic with no agent to talk to. While transcribing, the bar shows Transcribing… and Cancel. */}
          <MicButton
            startStream={liveDictation && !activeComputer.remote
              ? (sampleRate, onUpdate) => openLiveDictation(localApi().wsUrl(LIVE_DICTATION_PATH), sampleRate, onUpdate, liveDictation)
              : undefined}
            onResult={(r) => void onVoice(r)} onStart={() => {
            dismissFirstEditHint();
            setError("");
            speech.clearRetry();
            rangeTakenOff.current = undefined;
            voiceReword.current = rewording ? rewordSession : undefined;
            spokenAt.current = undefined;
            // Said with nothing in the box and nothing picked, a message is about the moment on screen: its time goes in
            // the words first, as N puts it, so the editor needn't say it (2026-12-08: the spoken time was the part
            // dictation most often missed). Not at the very start of the video, where nothing has been picked yet.
            const box = useUiStore.getState();
            if (!rewording && !noteMode && !replying && !box.agentContext && !displayAnchor && !box.agentDraft.trim() && inputClock
              && usePlayerStore.getState().time >= 0.5 && momentPicker.pick?.()) {
              const put = useUiStore.getState().agentDraft.trim();
              if (put) spokenAt.current = put;
            }
            if (!voiceReword.current) voiceAnchor.current = captureTarget();
            // Pause active playback so speaker audio doesn't bleed into the mic, and pre-warm local Whisper while speaking.
            if (usePlayerStore.getState().playing) player.pause();
            void api.warmSpeech?.()?.catch(() => {});
          }} onRecording={setRecording} onState={setMicState} onError={setError} transcribing={transcribing} onCancelTranscribe={speech.cancel} preferWav={!activeDevice} followHold disabled={unavailable || busy || speech.busy || speech.signingIn} disabledReason={unavailable ? unavailableReason : undefined} label={noteMode ? "Say a note" : "Talk to Scarlet"} />
          {busy && !transcribing && <Spinner className="size-3.5 shrink-0 self-center" />}
          {/* Keep the controls still while typing. Recording has its own actions. */}
          {!voiceBar && offerSignIn && <button type="button" className="btn-primary shrink-0 px-2 text-[12px]" data-log-control="sign-in-to-send"
            aria-haspopup="dialog" title="Sign in to send" disabled={pickingRange || busy || speech.busy}
            onClick={() => void trackSave(submitText())}>Sign in to send</button>}
          {!voiceBar && !offerSignIn && <button type="button" className={showCheck ? "btn-primary composer-send is-save shrink-0" : "btn-primary composer-send shrink-0"} data-log-control={rewording ? "save-queued-request" : "send-request"} aria-label={saveLabel} title={saveLabel}
            disabled={pickingRange || !hasDraft || onlyTime || busy || speech.busy || (!rewording && !noteMode && (draft.trim() === "/" || draft.trim() === "@" || unavailable))} onClick={() => void trackSave(submitText())}>
            <Icon name={showCheck ? "check" : "arrow"} size={19} />
          </button>}
        </div>
        {payingByKey && !voiceBar && <div className="request-limit-hint" role="status">
          <span>{payingByKey} API key (pay per use)</span>
          <button type="button" className="simple-link" aria-haspopup="dialog" title="Sign in with a subscription"
            onClick={() => useUiStore.getState().setAgentSetupOpen("subscription")}>Use a subscription</button>
        </div>}
        {requestLimit && <RequestLimitHint key={`${effective?.agent}:${requestLimit}`} limit={requestLimit}
          hidden={!!(modelNotice || question || noteMode || rewording || project.editingPaused || dictating || transcribing || errorText)} />}
      </div>
    </div>
  );

  // Files dropped on the box attach to the message. Dropped anywhere else in the workspace, they're added to the project.
  // Project media dragged from Media highlights the box and drops here as context for the next message.
  const mediaDropActive = !!mediaDrag && !rewording;
  const mediaDropOver = mediaDropActive && mediaDrag.overTarget;
  return <div {...dropProps} data-media-drop={rewording ? "disabled" : "composer"}
    className={`composer-dock${none ? " needs-agent" : ""}${mediaDropActive && !mediaDropOver ? " is-media-drag-hint" : ""}${mediaDropOver ? " is-media-drop-over" : ""}`}>
    {mediaDropActive && !mediaDropOver && <div className="composer-media-hint" aria-hidden="true">Drop here for context</div>}
    {showSuggestedSkills && <SuggestedSkills skills={starterSkills} totalSkills={skills.length}
      onPick={pickSuggestedSkill} onBrowseAll={browseAllSkills} onDismiss={dismissSkillSuggestions} />}
    {editor}
    {/* Why a message couldn't be sent reads right under the box it was written in, not over the question, tag and files. */}
    <InlineError>
      {errorText ? <>
        <span data-log-private>{errorText}</span>
        {helperBlockedReason && !busy && !dictating && !transcribing && (
          <span className="composer-blocked-actions">
            {!activeComputer.remote && <button
              type="button"
              className="simple-link text-fg"
              onClick={() => useUiStore.getState().setAgentSetupOpen(true)}
            >
              Check providers
            </button>}
            <button
              type="button"
              className="simple-link text-fg"
              data-send-without-helpers
              onClick={() => void trackSave(submitText({ allowUnavailableHelpers: true }))}
            >
              Edit without {missingHelperRolesLabel}
            </button>
          </span>
        )}
        {error && speech.canRetry && !busy && !dictating && !transcribing && (
          speech.signInRequired
            ? <button type="button" className="simple-link composer-retry" disabled={speech.signingIn}
                onClick={() => void speech.signInAgain()}>{speech.signingIn ? "Waiting for sign-in…" : "Sign in again"}</button>
            : <button type="button" className="simple-link composer-retry" onClick={() => void retryVoice()}>Retry</button>
        )}
      </> : null}
    </InlineError>
    {dropping && <div className="composer-drop" aria-hidden="true">Attach to your message</div>}
    {mediaDropOver && <div className="composer-drop is-media-drop" aria-hidden="true">
      <span>Add to your message</span>
    </div>}
  </div>;
}

/** What the empty box says when the message would start a new edit. */
export const NEW_EDIT_HINT = "Describe an edit, / skills";
