import { nativePreferenceWriter } from "../lib/pendingSaves";
import { create } from "zustand";
import { clipsAt, type Timeline } from "@scarlet/timeline";
import { AgentId, DEFAULT_ALPHA_FEATURES, type AlphaFeatures, type EditRef } from "@scarlet/shared";
import { desktop, isDesktop, type AgentPick } from "../lib/desktop";
import { appLog, errorName } from "../lib/appLog";
import { draftOwnerKey, draftStorageKey, readDraftValue, saveDraftValue } from "./draftParts";
import type { ExportDownload } from "../lib/exportDownload";

/** Playhead context the agent panel attaches to the next instruction. */
export interface AgentContext {
  /** Source-media time when a media ID is present, or cut time otherwise. */
  mediaId?: string;
  /** A point attached by a timestamp in the draft. It follows the words until they change or are removed. */
  fromMessage?: boolean;
  version?: string;
  time: number;
  end?: number;
  clipIds: string[];
  label?: string;
  changeId?: string;
  cutIndex?: number;
  editIndex?: number;
  /** Original edit represented by this review row. Local to the renderer, including saved drafts. */
  reviewRef?: EditRef;
  /** The other edits of the moment the message is about, when the editor was on a moment of the list and not one edit. */
  momentEdits?: { changeId: string; spot: number; label?: string }[];
  /**
   * A stretch the editor marked on the timeline's ruler for this message, on the version the timeline showed. It rides
   * along with whatever the message is aimed at: a cut or an edit keeps its own time, and Scarlet is told both.
   */
  markedRange?: MarkedRange;
}

export interface MarkedRange {
  /** Picked from the message box. Moving a handle should leave the editor's words alone. */
  fromComposer?: true;
  start: number; end: number; version?: string; mediaId?: string; clipIds?: string[];
  /** The working-clock text shown for a range drawn on an older cut. Kept with the local draft. */
  display?: { words: string; precise: string };
}

/** The stretch marked on the ruler that the message in the box carries. */
export function markedRangeOf(context: AgentContext | "whole" | null | undefined) {
  return context && context !== "whole" ? context.markedRange : undefined;
}

/** A message about a marked stretch and nothing else: a new edit there. */
function rangeTarget(marked: MarkedRange): AgentContext {
  return { time: marked.start, end: marked.end, version: marked.version, mediaId: marked.mediaId, clipIds: marked.clipIds ?? [], markedRange: marked };
}

/** The same aim with the marked stretch put on it, or taken off. Nothing is left of an aim that was only the stretch. */
export function withMarkedRange(context: AgentContext | "whole" | null | undefined, marked: MarkedRange | undefined): AgentContext | null {
  const target = context && context !== "whole" ? context : undefined;
  // Words chosen in the transcript or a moment picked on the timeline give way to the stretch: it says where, as they did.
  if (!target?.changeId) return marked ? rangeTarget(marked) : null;
  const { markedRange: _was, ...rest } = target;
  return marked ? { ...rest, markedRange: marked } : rest;
}

export function editTargetAt(time: number, version?: string, timeline?: Timeline | null, mediaId?: string): AgentContext {
  return { time, version, mediaId, clipIds: !mediaId && timeline ? clipsAt(timeline, time).map(c => c.clip.id) : [] };
}

/**
 * Words put into a message where the cursor is: a time picked on the timeline. `replaces`, when it is still in the
 * message, is what the new words take the place of (a marked stretch whose end moved); empty words take it out.
 */
export function spliceDraft(draft: string, at: number, text: string, replaces?: string): { text: string; caret: number } {
  const old = replaces ? draft.indexOf(replaces) : -1;
  if (old >= 0) {
    if (text) return { text: draft.slice(0, old) + text + draft.slice(old + replaces!.length), caret: old + text.length };
    // Taken out, with one of the spaces it stood between.
    const before = draft.slice(0, old), after = draft.slice(old + replaces!.length);
    const joined = before.endsWith(" ") && (after.startsWith(" ") || !after) ? before.slice(0, -1) + after : before + after;
    return { text: joined, caret: Math.min(old, joined.length) };
  }
  if (!text) return { text: draft, caret: Math.min(at, draft.length) };
  const pos = Math.max(0, Math.min(at, draft.length));
  const before = draft.slice(0, pos), after = draft.slice(pos);
  const lead = before && !/\s$/.test(before) ? " " : "", tail = /^\s/.test(after) ? "" : " ";
  return { text: before + lead + text + tail + after, caret: before.length + lead.length + text.length + 1 };
}
/**
 * The message box on the page, which knows where its cursor is. With none, the words go at the message's end; `stay`
 * leaves focus where it is (a range handle stepped by ← or → keeps the keys).
 */
export const draftInserter: { insert?: (text: string, replaces?: string, stay?: boolean) => void } = {};
/**
 * The player on the page, which can pick the moment on screen for the message as N does (its time goes in the words).
 * Says whether it picked one.
 */
export const momentPicker: { pick?: () => boolean } = {};
export function insertInDraft(text: string, replaces?: string, stay?: boolean) {
  if (draftInserter.insert) return draftInserter.insert(text, replaces, stay);
  const box = useUiStore.getState();
  box.setAgentDraft(spliceDraft(box.agentDraft, box.agentDraft.length, text, replaces).text);
}

/** The moment a new edit's message is about, when its target is one time on the timeline: not a cut, an edit or a stretch of words. */
export function pointOf(context: AgentContext | "whole" | null | undefined) {
  return context && context !== "whole" && !context.changeId && context.end === undefined && !context.label ? context : undefined;
}

// A slow startup or reconnect read must never undo a choice saved while it was in flight.
let suggestionRevision = 0;
export function readPromptSuggestions() {
  const revision = ++suggestionRevision;
  return (enabled: boolean) => {
    if (revision === suggestionRevision) setPromptSuggestions(enabled);
  };
}

export function setPromptSuggestions(enabled: boolean) {
  suggestionRevision++;
  useUiStore.setState({ promptSuggestions: enabled === true });
}

export const REVIEW_BAR_ASSET_COLORS = [
  { label: "Gray", value: "#99999f" },
  { label: "Lavender", value: "#bd9ee5" },
  { label: "Sage", value: "#89d2aa" },
  { label: "Sky", value: "#8ab8ed" },
] as const;
type ReviewBarAssetColor = typeof REVIEW_BAR_ASSET_COLORS[number]["value"];
const SHOW_REVIEW_BAR_KEY = "scarlet.showReviewBar";
const REVIEW_BAR_COLOR_KEY = "scarlet.reviewBarAssetColor";

function loadReviewBarAssetColor(): ReviewBarAssetColor {
  const fallback = REVIEW_BAR_ASSET_COLORS[0].value;
  try {
    const saved = localStorage.getItem(REVIEW_BAR_COLOR_KEY);
    return REVIEW_BAR_ASSET_COLORS.find(color => color.value === saved)?.value ?? fallback;
  } catch { return fallback; }
}

const AGENT_KEY = "scarlet.agent";
const FIRST_EDIT_HINT_KEY = "scarlet.firstEditHint";
const SIGN_IN_LATER_KEY = "scarlet.signInLater";
const SKILL_SUGGESTIONS_DISMISSED_KEY = "scarlet.skillSuggestionsDismissed";

function loadSkillSuggestionsDismissed() {
  try { return localStorage.getItem(SKILL_SUGGESTIONS_DISMISSED_KEY) === "1"; } catch { return false; }
}

function loadFirstEditHint() {
  try { return localStorage.getItem(FIRST_EDIT_HINT_KEY); } catch { return null; }
}

function saveFirstEditHint(firstEditHint: string) {
  try { localStorage.setItem(FIRST_EDIT_HINT_KEY, firstEditHint); } catch { /* Keep it for this session. */ }
  return { firstEditHint };
}

function readSavedAgent(): AgentPick | undefined {
  try {
    const raw = localStorage.getItem(AGENT_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<AgentPick> & { fast?: boolean };
      const agent = AgentId.safeParse(parsed?.agent);
      if (agent.success) return {
        agent: agent.data,
        model: typeof parsed.model === "string" ? parsed.model : undefined,
        effort: typeof parsed.effort === "string" ? parsed.effort : undefined,
        serviceTier: typeof parsed.serviceTier === "string" ? parsed.serviceTier : parsed.fast === true ? "fast" : undefined,
      };
    }
  } catch { /* The native preference can still be loaded. */ }
}

const saveNativeModel = nativePreferenceWriter<AgentPick>(agent => desktop.saveEditorModel(agent));
function saveAgent(agent: AgentPick) {
  try { localStorage.setItem(AGENT_KEY, JSON.stringify(agent)); } catch { /* The native write can still succeed. */ }
  if (isDesktop()) saveNativeModel(agent);
}

export function restoreAgentSelection(native: AgentPick | null | undefined) {
  if (native) useUiStore.setState({ agent: native, agentSelected: true });
  else {
    const previous = readSavedAgent();
    if (previous) useUiStore.getState().setAgent(previous);
  }
}

interface ComposerDraft {
  /** A raw-file draft explicitly switched to an edit, optionally from an already saved note. */
  noteAsEdit?: true | string;
  agentDraft: string;
  agentContext: AgentContext | "whole" | null;
}

/** A target the page re-aimed, and the target it took the place of. A message sent with the earlier one is still about it. */
const reaimed = new WeakMap<AgentContext, AgentContext>();
function sameTarget(now: ComposerDraft["agentContext"], sent: ComposerDraft["agentContext"]) {
  for (let target = now; ;) {
    if (target === sent) return true;
    const earlier = target && target !== "whole" ? reaimed.get(target) : undefined;
    if (!earlier) return false;
    target = earlier;
  }
}

export interface ExportNotice {
  projectId?: string;
  context?: string;
  device?: string;
  download?: ExportDownload;
  path: string;
  format: "mp4" | "otio" | "srt" | "vtt" | "folder";
}

type AgentSetup = boolean | "models" | "send" | "subscription";

interface UiState {
  exportNotice: ExportNotice | null;
  showExportNotice(notice: ExportNotice): void;
  dismissExportNotice(): void;

  exportStarNotice: "unseen" | "visible" | "seen";
  offerExportStar(): void;
  dismissExportStar(): void;

  /** Unset until the first project is created, then its ID until the editor uses the box. */
  firstEditHint: string | null;
  /** The editor chose to look around before signing in, so the first screen is the library, not sign-in. */
  signInLater: boolean;
  setSignInLater(later: boolean): void;
  offerFirstEditHint(projectId: string): void;
  dismissFirstEditHint(): void;

  /** Real human editing requests across the library (from GET /settings), null until read or on older engines. */
  editorRequests: number | null;
  editorUsageLoaded: boolean;
  /** Pre-seeded demo thread ID for the built-in sample project, excluded when deciding if the editor has used Scarlet. */
  sampleThreadId: string | null;
  setEditorUsage(editorRequests: number | undefined, sampleThreadId?: string): void;
  recordEditorRequest(): void;
  promptSuggestions: boolean;
  /** Remember dismissals across project switches for this window, without storing any suggested words. */
  dismissedPromptSuggestions: ReadonlySet<string>;
  skillSuggestionsDismissed: boolean;
  dismissSkillSuggestions(): void;

  showReviewBar: boolean;
  setShowReviewBar(show: boolean): void;
  reviewBarAssetColor: ReviewBarAssetColor;
  setReviewBarAssetColor(color: ReviewBarAssetColor): void;

  shortcutsOpen: boolean;
  setShortcutsOpen(v: boolean): void;
  settingsReturnTo: string | null;
  agentSetupOpen: AgentSetup;
  setAgentSetupOpen(v: AgentSetup): void;

  agent: AgentPick;
  agentSelected: boolean;
  setAgent(p: AgentPick): void;
  setDefaultAgent(agent: AgentId): void;

  /** Workspace switches synced from ServerSettings. */
  alphaFeatures: AlphaFeatures;
  alphaFeaturesLoaded: boolean;
  setAlphaFeatures(features: Partial<AlphaFeatures>): void;

  /** Context pinned to the next agent instruction (from transcript span, note popover, etc). */
  draftOwner: string | null;
  savedDrafts: Record<string, ComposerDraft>;
  noteAsEdit?: ComposerDraft["noteAsEdit"];
  openDraft(projectId: string | null, threadId?: string): void;
  /** Return a canceled request to its original box only if still empty. Focus only a visible draft. */
  restoreQueuedDraft(owner: string, words: string): void;
  clearSentDraft(owner: string | null, sent: ComposerDraft): void;
  /**
   * Puts words said into the mic at the end of the message being written in the box they were said into, aimed where
   * the box was when the mic opened, to be read and sent. Says whether that box is the one on the page.
   */
  dictate(owner: string | null, text: string, aim: ComposerDraft["agentContext"], replaceClock?: boolean): boolean;
  agentContext: ComposerDraft["agentContext"];
  /** `was` is the target this one takes the place of when the page re-aims it at the same thing, as when a staged cut moves. */
  setAgentContext(c: AgentContext | "whole" | null, was?: AgentContext): void;
  /** Prefill for the agent text box. */
  agentDraft: string;
  setAgentDraft(s: string): void;

  projectSettingsOpen: boolean;
  setProjectSettingsOpen(v: boolean): void;

  /** True while the user holds V (push-to-talk). The agent panel's mic follows it. */
  voiceHold: boolean;
  setVoiceHold(v: boolean): void;
  /** A spoken message is in the message box: being recorded, written down or sent. Like typed words, it keeps the box aimed where it was. */
  speaking: boolean;
  setSpeaking(v: boolean): void;
  /** The message box's edit-point icon is open or hovered: the timeline lights what the message is about. */
  aimLit: boolean;
  setAimLit(v: boolean): void;

  /** Bumped to focus the composer's text box (e.g. after "Ask about this span"). */
  composerFocus: number;
  focusComposer(): void;

  wsStatus: "connecting" | "open" | "closed";
  setWsStatus(s: UiState["wsStatus"]): void;
}

const DRAFTS_KEY = draftStorageKey("scarlet.drafts.v1");

/** Messages being written when Scarlet last closed, by project and thread. */
function loadDrafts(): Record<string, ComposerDraft> {
  try {
    const saved: unknown = JSON.parse(readDraftValue(DRAFTS_KEY) ?? "{}");
    if (!saved || typeof saved !== "object" || Array.isArray(saved)) return {};
    return Object.fromEntries(Object.entries(saved as Record<string, Partial<ComposerDraft>>).flatMap(([owner, draft]) => {
      if (!draft || typeof draft.agentDraft !== "string") return [];
      const agentContext = draft.agentContext ?? null;
      const noteAsEdit = draft.noteAsEdit === true || typeof draft.noteAsEdit === "string" ? draft.noteAsEdit : undefined;
      return [[owner, { agentDraft: draft.agentDraft, agentContext, noteAsEdit }]];
    }));
  } catch (error) {
    // Unreadable drafts are dropped: the messages being written when Scarlet last closed are gone, and the log says so.
    appLog("error", "drafts-unreadable", { name: errorName(error) }, { level: "warn" });
    return {};
  }
}

function currentDraft({ agentDraft, agentContext, noteAsEdit }: UiState): ComposerDraft {
  return { agentDraft, agentContext, ...(agentDraft.trim() && noteAsEdit && { noteAsEdit }) };
}

export const useUiStore = create<UiState>((set, get) => ({
  exportNotice: null,
  showExportNotice: (exportNotice) => set({ exportNotice }),
  dismissExportNotice: () => set({ exportNotice: null }),

  exportStarNotice: "unseen",
  offerExportStar: () => {
    if (get().exportStarNotice !== "unseen") return;
    const key = "scarlet.exportStarShown";
    try {
      if (localStorage.getItem(key)) {
        set({ exportStarNotice: "seen" });
        return;
      }
      localStorage.setItem(key, "1");
    } catch { /* Keep the one-time invitation scoped to this session if storage is unavailable. */ }
    set({ exportStarNotice: "visible" });
  },
  dismissExportStar: () => set({ exportStarNotice: "seen" }),

  signInLater: (() => { try { return localStorage.getItem(SIGN_IN_LATER_KEY) === "1"; } catch { return false; } })(),
  setSignInLater: later => {
    try { if (later) localStorage.setItem(SIGN_IN_LATER_KEY, "1"); else localStorage.removeItem(SIGN_IN_LATER_KEY); } catch { /* Keep it for this session. */ }
    set({ signInLater: later });
  },
  firstEditHint: loadFirstEditHint(),
  offerFirstEditHint: projectId => {
    if (get().firstEditHint === null) set(saveFirstEditHint(projectId));
  },
  dismissFirstEditHint: () => {
    if (get().firstEditHint !== "dismissed") set(saveFirstEditHint("dismissed"));
  },

  editorRequests: null,
  editorUsageLoaded: false,
  sampleThreadId: null,
  setEditorUsage: (editorRequests, sampleThreadId) => {
    set({
      editorRequests: typeof editorRequests === "number" ? editorRequests : null,
      editorUsageLoaded: true,
      sampleThreadId: sampleThreadId ?? null,
    });
  },
  recordEditorRequest: () => {
    set(s => ({ editorRequests: (s.editorRequests ?? 0) + 1, editorUsageLoaded: true }));
  },
  promptSuggestions: false,
  dismissedPromptSuggestions: new Set(),
  skillSuggestionsDismissed: loadSkillSuggestionsDismissed(),
  dismissSkillSuggestions: () => {
    try { localStorage.setItem(SKILL_SUGGESTIONS_DISMISSED_KEY, "1"); } catch { /* Keep it for this session. */ }
    set({ skillSuggestionsDismissed: true });
  },

  showReviewBar: (() => { try { return localStorage.getItem(SHOW_REVIEW_BAR_KEY) === "1"; } catch { return false; } })(),
  setShowReviewBar: showReviewBar => {
    try { localStorage.setItem(SHOW_REVIEW_BAR_KEY, showReviewBar ? "1" : "0"); } catch { /* Keep it for this session. */ }
    set({ showReviewBar });
  },
  reviewBarAssetColor: loadReviewBarAssetColor(),
  setReviewBarAssetColor: color => {
    try { localStorage.setItem(REVIEW_BAR_COLOR_KEY, color); } catch { /* Keep it for this session. */ }
    set({ reviewBarAssetColor: color });
  },

  shortcutsOpen: false,
  setShortcutsOpen: (shortcutsOpen) => set({ shortcutsOpen }),
  settingsReturnTo: null,
  agentSetupOpen: false,
  setAgentSetupOpen: (agentSetupOpen) => set({ agentSetupOpen }),

  agent: { agent: "claude" },
  agentSelected: false,
  setAgent: (agent) => {
    set({ agent, agentSelected: true });
    appLog("action", "selection-changed");
    saveAgent(agent);
  },
  setDefaultAgent: (agent) => {
    if (!get().agentSelected && get().agent.agent !== agent) set({ agent: { agent } });
  },

  alphaFeatures: { ...DEFAULT_ALPHA_FEATURES },
  alphaFeaturesLoaded: false,
  setAlphaFeatures: (features) => {
    // Each settings response describes one computer. Use defaults for any missing switches.
    const merged: AlphaFeatures = { ...DEFAULT_ALPHA_FEATURES, ...features };
    set({ alphaFeatures: merged, alphaFeaturesLoaded: true });
  },

  draftOwner: null,
  savedDrafts: loadDrafts(),
  openDraft: (projectId, threadId) => {
    const state = get();
    const owner = projectId ? draftOwnerKey(projectId, threadId) : null;
    if (state.draftOwner === owner) return;
    const savedDrafts = { ...state.savedDrafts };
    if (state.draftOwner && (state.agentDraft || state.agentContext)) {
      savedDrafts[state.draftOwner] = currentDraft(state);
    }
    const restored = owner ? savedDrafts[owner] : undefined;
    if (owner) delete savedDrafts[owner];
    set({ draftOwner: owner, savedDrafts, noteAsEdit: restored?.noteAsEdit,
      agentDraft: restored?.agentDraft ?? "", agentContext: restored?.agentContext ?? null });
  },
  restoreQueuedDraft: (owner, words) => {
    const state = get();
    if (state.draftOwner === owner) {
      if (state.agentDraft.trim() || state.speaking) return;
      set({ agentDraft: words });
      state.focusComposer();
      return;
    }
    const saved = state.savedDrafts[owner];
    if (saved?.agentDraft.trim()) return;
    set({ savedDrafts: { ...state.savedDrafts, [owner]: { agentDraft: words, agentContext: saved?.agentContext ?? null } } });
  },
  clearSentDraft: (owner, sent) => {
    const state = get();
    const current = state.draftOwner === owner;
    const draft = current ? state : owner && state.savedDrafts[owner];
    if (!draft) return;
    // Text typed since the message went out is the next message. It stays, aimed where it is. The box still showed the
    // message while it was on its way, so what was typed after it is only the part past it: left in, the message would
    // go out a second time with the next one.
    if (draft.agentDraft !== sent.agentDraft) {
      if (!sent.agentDraft || !draft.agentDraft.startsWith(sent.agentDraft)) return;
      const rest = draft.agentDraft.slice(sent.agentDraft.length).trimStart();
      if (rest) {
        if (current) set({ agentDraft: rest });
        else if (owner) set({ savedDrafts: { ...state.savedDrafts, [owner]: { ...draft, agentDraft: rest } } });
        return;
      }
    }
    // The message's target goes with it. A target the box was aimed at since stays for the next one.
    const agentContext = sameTarget(draft.agentContext, sent.agentContext) ? null : draft.agentContext;
    if (current) set({ agentDraft: "", agentContext, noteAsEdit: undefined });
    else if (owner) {
      const savedDrafts = { ...state.savedDrafts };
      if (agentContext) savedDrafts[owner] = { agentDraft: "", agentContext };
      else delete savedDrafts[owner];
      set({ savedDrafts });
    }
  },
  dictate: (owner, text, aim, replaceClock) => {
    const state = get();
    const current = state.draftOwner === owner;
    const existing = current ? state : owner ? state.savedDrafts[owner] : undefined;
    const words = replaceClock ? "" : existing?.agentDraft ?? "";
    // Words typed while the mic was open stay first, and what was said follows them.
    const agentDraft = words.trim() ? `${words.replace(/\s+$/, "")} ${text}` : text;
    // The box stays aimed where it is when words were typed meanwhile or it is the recording's target re-aimed (a newer
    // version of the same cut); otherwise it goes back to where the recording was aimed.
    const kept = replaceClock ? null : existing?.agentContext ?? null;
    const agentContext = aim === null || words.trim() || sameTarget(kept, aim) ? kept ?? aim : aim;
    if (current) set({ agentDraft, agentContext });
    else if (owner) set({ savedDrafts: { ...state.savedDrafts, [owner]: { ...existing, agentDraft, agentContext } } });
    return current;
  },
  agentContext: null,
  setAgentContext: (agentContext, was) => {
    if (was && agentContext && agentContext !== "whole") reaimed.set(agentContext, was);
    set({ agentContext });
  },
  agentDraft: "",
  setAgentDraft: (agentDraft) => set({ agentDraft }),

  projectSettingsOpen: false,
  setProjectSettingsOpen: (projectSettingsOpen) => set({ projectSettingsOpen }),

  voiceHold: false,
  setVoiceHold: (voiceHold) => set({ voiceHold }),
  speaking: false,
  setSpeaking: (speaking) => { if (get().speaking !== speaking) set({ speaking }); },
  aimLit: false,
  setAimLit: (aimLit) => { if (get().aimLit !== aimLit) set({ aimLit }); },

  composerFocus: 0,
  focusComposer: () => set({ composerFocus: get().composerFocus + 1 }),

  wsStatus: "closed",
  setWsStatus: (wsStatus) => set({ wsStatus }),
}));

// A message being written survives a quit: every unsent draft is kept on this computer until it is sent or cleared.
useUiStore.subscribe((state, previous) => {
  if (state.agentDraft === previous.agentDraft && state.agentContext === previous.agentContext &&
      state.savedDrafts === previous.savedDrafts && state.draftOwner === previous.draftOwner && state.noteAsEdit === previous.noteAsEdit) return;
  const drafts = { ...state.savedDrafts };
  if (state.draftOwner && (state.agentDraft || state.agentContext)) {
    drafts[state.draftOwner] = currentDraft(state);
  }
  saveDraftValue(DRAFTS_KEY, Object.keys(drafts).length ? JSON.stringify(drafts) : null);
});
