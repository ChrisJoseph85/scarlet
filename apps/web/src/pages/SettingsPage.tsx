import { SyncStatus } from "../components/ui/SyncStatus";
import { SettingsSearch } from "./SettingsSearch";
import { NarrationConnection } from "../components/connectors/NarrationConnection";
import { DriveConnection } from "../components/connectors/DriveConnection";
import elevenLabsWordmark from "../assets/providers/elevenlabs-wordmark.svg";
import { ImportExportSettings } from "./ImportExportSettings";
import { SettingsRevision } from "../components/shell/useServerSetting";
import { Changelog } from "../components/shell/Changelog";
import { UpdateSettings } from "../components/shell/UpdateSettings";
import { AboutSettings } from "../components/shell/AboutSettings";
import { AlphaSettings } from "../components/shell/AlphaSettings";
import { CheckInSettings } from "../components/shell/CheckInSettings";
import { LearningSettings } from "../components/shell/LearningSettings";
import { MediaImportFolders } from "../components/shell/MediaImportAccess";
import { PromptSuggestionsSettings } from "../components/shell/PromptSuggestionsSettings";
import { MediaStorageSettings } from "../components/shell/MediaStorageSettings";
import { VideoFoldersSettings } from "../components/shell/VideoFoldersSettings";
import { TalkingToYouSettings } from "../components/shell/TalkingToYouSettings";
import { LinkedDevicesSettings } from "../components/shell/LinkedDevicesSettings";
import { LocalModelNotice, TranscriptionGuide, useLocalModelStatus, useNeedsCrisperSetup } from "../components/shell/LocalModelNotice";
import { PreferenceSelect } from "../components/ui/PreferenceSelect";
import { InterfaceZoomSettings } from "../components/shell/InterfaceZoomSettings";
import { ReviewBarSettings } from "../components/shell/ReviewBarSettings";
import { TranscriptionLanguageHints } from "../components/shell/TranscriptionLanguageHints";
import { RequestsAtOnceSettings } from "../components/shell/RequestsAtOnce";
import { StorageSettings } from "../components/shell/StorageSettings";
import { AllMediaSettings } from "../components/shell/AllMediaSettings";
import { UsageSettings } from "../components/shell/UsageSettings";
import { WindowActions } from "../components/shell/WorkspaceNavigation";
import { UpdateShortcut, useUpdateMenu } from "../components/shell/UpdateButton";
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { canonicalTranscriptionLanguage, selectedLocalModel, type ElevenLabsTranscriptionSetup, type LocalTranscriptionModel, type ServerSettings } from "@scarlet/shared";
import { errorMessage } from "../lib/client";
import { devicesAvailable, useDeviceList } from "../lib/linkedDevices";
import { computerApi, sameComputer } from "../lib/computerApi";
import { lastSettings, readSettings, saveSettings } from "../lib/settingsSaves";
import { desktop } from "../lib/desktop";
import { useBeforeUnloadGuard, useEscapeToLeave } from "../lib/uiHooks";
import { Link, Navigate, Outlet, useBlocker, useLocation, useMatch, useNavigate, useOutletContext } from "react-router-dom";
import { ModelSettings } from "../components/shell/ModelSettings";
import { ProviderSettings } from "../components/shell/ProviderSettings";
import { ShortcutsSettings } from "../components/shell/ShortcutsSettings";
import { TaskModelsSettings } from "../components/shell/TaskModelsSettings";
import { DesktopDiagnostics, ExportLogs } from "../components/shell/DesktopSettings";
import { FfmpegSetupCard, useFfmpegMissing } from "../components/shell/FfmpegSetup";
import { YouTubeSettings } from "../components/shell/YouTubeSettings";
import { EditingToolsSettings } from "../components/shell/EditingToolsSettings";
import { useSkillConflict, useSkillsStore } from "../stores/skills";
import { useUiStore } from "../stores/ui";
import { ErrorState, Field, Icon, InlineError, Loading, Modal, SectionTitle, Spinner, Toggle } from "../components/ui/primitives";

/**
 * Clear an emptied optional field on the wire: JSON omits undefined, which tells the engine to keep the previous value,
 * whereas null tells it to clear the field. The settings type has no null, so the cast is for the request only.
 */
const clearable = (value: string | undefined) => value || (null as unknown as undefined);

const transcriptionModels: { value: LocalTranscriptionModel | "openai" | "elevenlabs"; label: string }[] = [
  { value: "whispercpp", label: "Whisper large-v3-turbo (default)" },
  { value: "crisperwhisper", label: "CrisperWhisper 2.0" },
  { value: "custom", label: "Custom local model" },
  { value: "openai", label: "OpenAI Whisper (cloud)" },
  { value: "elevenlabs", label: "ElevenLabs (cloud)" },
];

type ElevenLabsOptions = NonNullable<ServerSettings["transcription"]["elevenLabs"]>;

function ElevenLabsTranscriptionOptions({ options, setup, primaryLanguage, busy, onChange, onConnect }: {
  options?: ElevenLabsOptions;
  setup?: ElevenLabsTranscriptionSetup;
  primaryLanguage?: string;
  busy: boolean;
  onChange(options: ElevenLabsOptions): void;
  onConnect(setup: ElevenLabsTranscriptionSetup): void;
}) {
  const [accountAction, setAccountAction] = useState<"connect" | "disconnect">();
  const connecting = accountAction === "connect";
  const [connectionError, setConnectionError] = useState("");
  const selected = options?.modelId ?? setup?.defaultModel ?? "";
  const models = setup?.models ?? [];
  const active = models.find(model => model.id === selected);
  const labelSpeakers = options?.labelSpeakers !== false;
  const connection = setup?.connection;
  const split = (text: string) => text.split(",").map(value => value.trim()).filter(Boolean);
  const keyterms = options?.keyterms?.join(", ") ?? "";
  const field = "w-full rounded-lg border border-line bg-bg px-3 py-2 text-[13px] text-fg";
  const updateConnection = async (action: "connect" | "disconnect") => {
    setConnectionError("");
    setAccountAction(action);
    try {
      const client = computerApi();
      onConnect(await (action === "connect" ? client.connectElevenLabs() : client.disconnectElevenLabs()));
    } catch (error) {
      setConnectionError(errorMessage(error));
    } finally {
      setAccountAction(undefined);
    }
  };
  const switchWorkspace = connection === "browser";
  const signInLabel = connecting ? "Waiting for sign-in…" : switchWorkspace ? "Switch workspace" : "Sign in with ElevenLabs";
  const showWordmark = !connecting && !switchWorkspace;
  const signIn = (
    <button type="button" className={switchWorkspace ? "btn-quiet shrink-0 py-0.5" : "btn-primary shrink-0 px-2.5"}
      aria-label={signInLabel} title={switchWorkspace && !connecting ? "Open your browser to choose a different ElevenLabs workspace" : undefined}
      disabled={busy || !!accountAction || setup?.canSignIn === false} onClick={() => void updateConnection("connect")}>
      {showWordmark ? (
        <span className="inline-flex items-baseline gap-1">
          Sign in with<img src={elevenLabsWordmark} alt="" className="h-[10px] w-auto" />
        </span>
      ) : signInLabel}
    </button>
  );
  if (!connection || connection === "disconnected") {
    return (
      <div className="mx-5 mb-[18px] space-y-2">
        {signIn}
        {connecting && <p role="status" className="text-xs text-muted">Finish sign-in and choose your workspace in your browser.</p>}
        {setup?.canSignIn === false && <p className="text-xs text-muted">Open Settings on this computer to sign in.</p>}
        {connectionError && <p role="alert" className="text-xs text-bad">{connectionError}</p>}
      </div>
    );
  }
  return (
    <div className="mx-5 mb-[18px] space-y-4 rounded-xl border border-line/70 bg-bg/40 p-4 text-[13px]">
      <div className="flex items-center justify-between gap-4">
        <div>
          <div className="font-medium text-fg">ElevenLabs account</div>
          <p className="mt-0.5 text-xs text-muted">
            {connecting ? "Finish sign-in and choose your workspace in your browser."
              : connection === "browser" ? `Transcription is billed to ${setup?.workspaceName ?? "the workspace you authorized"}.`
              : "Connected using local credentials."}
          </p>
        </div>
        {setup?.canSignIn && <div className="flex shrink-0 flex-wrap items-center justify-end gap-2">
          {signIn}
          {connection === "browser" && <button type="button" className="btn-quiet py-0.5 text-muted"
            disabled={busy || !!accountAction} onClick={() => void updateConnection("disconnect")}>
            {accountAction === "disconnect" ? "Disconnecting…" : "Disconnect"}
          </button>}
        </div>}
      </div>
      {connectionError && <p role="alert" className="text-xs text-bad">{connectionError}</p>}
      <div className="flex items-center justify-between gap-4 border-t border-line/70 pt-3">
        <div className="min-w-0">
          <label className="block font-medium text-fg" htmlFor="tr-elevenlabs-model">Model</label>
          {active?.description && <p className="mt-0.5 text-xs text-muted">{active.description}</p>}
        </div>
        <div className="w-56 shrink-0">
          <PreferenceSelect id="tr-elevenlabs-model" value={selected} disabled={busy || !models.length}
            valueLabel={active ? undefined : "Choose a model"}
            options={models.map(model => ({ value: model.id, label: model.label }))}
            onChange={modelId => onChange({ ...options, modelId })} />
        </div>
      </div>
      <div className="space-y-3 border-t border-line/70 pt-3">
        <div className="flex items-center justify-between gap-4">
          <div>
            <div className="font-medium text-fg">Label speakers</div>
            <p className="text-xs text-muted">Identify different voices in recordings.</p>
          </div>
          <Toggle label="Label speakers" checked={labelSpeakers} disabled={busy}
            onChange={labelSpeakers => onChange({ ...options, labelSpeakers })} />
        </div>
        {labelSpeakers && <div className="flex items-center justify-between gap-4 pl-4">
          <div>
            <div className="font-medium text-fg">Infer speaker names</div>
            <p className="text-xs text-muted">Use names spoken in the recording. Inferred names can be wrong.</p>
          </div>
          <Toggle label="Infer speaker names" checked={!!options?.inferSpeakerNames} disabled={busy}
            onChange={inferSpeakerNames => onChange({ ...options, inferSpeakerNames })} />
        </div>}
      </div>
      {(active?.languageHints || active?.numberFormat) && <div className="grid grid-cols-2 gap-3">
        {active.languageHints && <TranscriptionLanguageHints languages={options?.secondaryLanguages} primaryLanguage={primaryLanguage} busy={busy}
          onChange={secondaryLanguages => onChange({ ...options, secondaryLanguages })} />}
        {active.numberFormat && <div className="min-w-0">
          <label className="mb-1 block font-medium text-fg" htmlFor="tr-elevenlabs-numbers">Number format</label>
          <PreferenceSelect id="tr-elevenlabs-numbers" value={options?.numbersFormat ?? "auto"} disabled={busy}
            options={[{ value: "auto", label: "Automatic" }, { value: "digits", label: "Digits" }, { value: "words", label: "Words" }]}
            onChange={numbersFormat => onChange({ ...options, numbersFormat })} />
        </div>}
      </div>}
      <label className="flex flex-col gap-1">
        <span className="font-medium text-fg">Spelling hints</span>
        <input className={field} key={keyterms} defaultValue={keyterms} maxLength={5200}
          placeholder="Names and terms, separated by commas"
          onBlur={e => {
            const input = e.currentTarget;
            const terms = split(input.value);
            if (terms.length > 100 || terms.some(term => term.length > 50 || term.split(/\s+/).length > 5 || /[<>{}\[\]\\]/.test(term))) {
              input.setCustomValidity("Enter up to 100 terms, each up to 50 characters and five words. Leave out brackets and backslashes.");
              input.reportValidity();
              return;
            }
            input.setCustomValidity("");
            if (terms.join(", ") !== keyterms) onChange({ ...options, keyterms: terms });
          }} />
        <span className="text-xs text-muted">Hints may increase the transcription cost.</span>
      </label>
      {setup?.liveDictationAvailable && <div className="flex items-center justify-between gap-4 border-t border-line/70 pt-3">
        <div>
          <div className="font-medium text-fg">Live dictation</div>
          <p className="text-xs text-muted">See your words in chat as you speak to Scarlet. Microphone audio goes to ElevenLabs during dictation.</p>
        </div>
        <Toggle label="Live dictation" checked={!!options?.liveDictation} disabled={busy}
          onChange={liveDictation => onChange({ ...options, liveDictation })} />
      </div>}
    </div>
  );
}

const transcriptionLanguages: { value: string; label: string }[] = [
  { value: "", label: "Auto-detect" },
  { value: "en", label: "English" },
  { value: "es", label: "Spanish" },
  { value: "fr", label: "French" },
  { value: "de", label: "German" },
  { value: "it", label: "Italian" },
  { value: "pt", label: "Portuguese" },
  { value: "nl", label: "Dutch" },
  { value: "ja", label: "Japanese" },
  { value: "ko", label: "Korean" },
  { value: "zh", label: "Chinese" },
  { value: "hi", label: "Hindi" },
  { value: "ar", label: "Arabic" },
  { value: "ru", label: "Russian" },
  { value: "pl", label: "Polish" },
  { value: "tr", label: "Turkish" },
  { value: "sv", label: "Swedish" },
];

const transcriptionOptions = {
  speech: transcriptionModels.map(option => option.label).join(" "),
  language: transcriptionLanguages.map(option => option.label).join(" "),
};

function ServerSettingsForm({ section }: { section: "general" | "advanced" }) {
  const [saveError, setSaveError] = useState("");
  const [settings, setSettings] = useState<ServerSettings | null>(() => lastSettings()?.settings ?? null);
  const [elevenLabsSetup, setElevenLabsSetup] = useState<ElevenLabsTranscriptionSetup | undefined>(() => lastSettings()?.elevenLabsTranscription);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [savingImmediate, setSavingImmediate] = useState(false);
  // Custom local model paths wait for Save so the editor can pick both files before transcription restarts.
  const [customDraft, setCustomDraft] = useState<{ whisperModelPath?: string; whisperCppPath?: string }>({});
  const localStatus = useLocalModelStatus(busy ? undefined : settings?.transcription);
  const showCrisperSetup = useNeedsCrisperSetup(localStatus);

  const current = sameComputer();
  const load = () => {
    // A retry starts clean, so the failure leaves the page once the settings arrive.
    setError(null);
    return readSettings()
      .then(({ settings, elevenLabsTranscription }) => {
        if (!current()) return;
        setSettings(settings);
        setElevenLabsSetup(elevenLabsTranscription);
        if (settings.alphaFeatures) useUiStore.getState().setAlphaFeatures(settings.alphaFeatures);
      })
      .catch((e) => setError(errorMessage(e)));
  };
  useEffect(() => {
    const refresh = () => void load();
    refresh();
    window.addEventListener("scarlet:media-preferences", refresh);
    return () => window.removeEventListener("scarlet:media-preferences", refresh);
  }, []);

  const tr = settings?.transcription;
  const localModel = tr ? (tr.localModel ?? localStatus?.selected ?? selectedLocalModel(tr)) : "whispercpp";
  const showCustomModel = section === "advanced" && tr?.provider === "whispercpp" && localModel === "custom";
  const customValue = (field: "whisperModelPath" | "whisperCppPath") => customDraft[field] ?? tr?.[field] ?? "";
  const dirty = showCustomModel && (
    customValue("whisperModelPath") !== (tr?.whisperModelPath ?? "") ||
    customValue("whisperCppPath") !== (tr?.whisperCppPath ?? "")
  );
  // Immediate choices wait for their save before changing tabs. Unsaved custom model paths ask first.
  const blockedByImmediate = useRef(false);
  const leaving = useBlocker(({ currentLocation: from, nextLocation: to }) => {
    if (from.pathname === to.pathname && from.hash === to.hash) return false;
    if (dirty) {
      blockedByImmediate.current = false;
      return true;
    }
    if (savingImmediate) {
      blockedByImmediate.current = true;
      return true;
    }
    return false;
  });
  useEffect(() => {
    if (!blockedByImmediate.current || savingImmediate || leaving.state !== "blocked") return;
    blockedByImmediate.current = false;
    if (saveError) leaving.reset();
    else leaving.proceed();
  }, [savingImmediate, leaving, saveError]);
  // Restart to update asks the page before it restarts, so an unsaved change or pending save holds it.
  useBeforeUnloadGuard(dirty || savingImmediate);

  if (error) return <ErrorState title="Couldn’t load settings" body={error} onRetry={() => void load()} />;
  if (!settings || !tr) return <Loading label="Loading settings…" />;

  const modelChoice = tr.provider === "whispercpp" ? localModel : tr.provider;
  const familyLabel = elevenLabsSetup?.familyLabel;
  const providerOptions = familyLabel
    ? transcriptionModels.map(option => option.value === "elevenlabs" ? { ...option, label: `ElevenLabs ${familyLabel} (cloud)` } : option)
    : transcriptionModels;
  const rd = settings.render;
  const languageValue = !tr.language || tr.language === "auto" ? "" : canonicalTranscriptionLanguage(tr.language);
  const languageOptions = languageValue && !transcriptionLanguages.some(o => o.value === languageValue)
    ? [...transcriptionLanguages, { value: languageValue, label: languageValue }]
    : transcriptionLanguages;

  const saveCustomPaths = async () => {
    setSaveError("");
    setBusy(true);
    try {
      const r = await saveSettings({
        transcription: {
          ...tr,
          localModel: "custom",
          whisperModelPath: clearable(customValue("whisperModelPath").trim() || undefined),
          whisperCppPath: clearable(customValue("whisperCppPath").trim() || undefined),
        },
      });
      setSettings(r.settings);
      setCustomDraft({});
      return true;
    } catch (e2) {
      setSaveError(errorMessage(e2));
      return false;
    } finally {
      setBusy(false);
    }
  };
  const choose = async (optimistic: Partial<ServerSettings>, wire: Partial<ServerSettings> = optimistic) => {
    const previous = settings;
    setSettings({ ...settings, ...optimistic });
    setSaveError("");
    setBusy(true);
    setSavingImmediate(true);
    try {
      const r = await saveSettings(wire);
      setSettings(r.settings);
    } catch (e2) {
      setSettings(previous);
      setSaveError(errorMessage(e2));
    } finally {
      setBusy(false);
      setSavingImmediate(false);
    }
  };
  const chooseLanguage = (value: string) => {
    const language = value || undefined;
    const transcription = { ...tr, language };
    const hints = tr.elevenLabs?.secondaryLanguages;
    if (language && hints) {
      const secondaryLanguages = hints.filter(code => canonicalTranscriptionLanguage(code) !== language);
      if (secondaryLanguages.length !== hints.length) transcription.elevenLabs = { ...tr.elevenLabs, secondaryLanguages };
    }
    void choose({ transcription }, { transcription: { ...transcription, language: clearable(language) } });
  };

  return (
    <>
    <form
      className={section === "general" ? "card transcription-preferences" : "card p-5"}
      data-unsaved={dirty || undefined}
      onSubmit={(e) => {
        e.preventDefault();
        if (dirty && !busy) void saveCustomPaths();
      }}
    >
      {section === "general" ? (
        <fieldset disabled={busy} className="min-w-0" aria-labelledby="transcription-heading">
          <div className="transcription-header">
            <div className="transcription-heading">
              <span className="transcription-glyph"><Icon name="audio" size={22} /></span>
              <div>
                <h2 id="transcription-heading">Speech transcription</h2>
                <p>For dialogue edits, captions and voice notes.</p>
              </div>
            </div>
            <div className="min-w-0">
              <label className="label" htmlFor="tr-provider">Preferred model</label>
              <PreferenceSelect id="tr-provider" value={modelChoice} valueLabel={tr.provider === "none" ? "Transcription unavailable" : undefined} disabled={busy} options={providerOptions}
                onChange={value => void choose({ transcription: value === "openai" || value === "elevenlabs" || value === "none"
                  ? { ...tr, provider: value } : { ...tr, provider: "whispercpp", localModel: value } })} />
            </div>
          </div>
          {tr.provider === "whispercpp" ? <>
            <LocalModelNotice model={localModel} status={localStatus} />
            {localModel === "crisperwhisper" && showCrisperSetup && <TranscriptionGuide crisper />}
            {localModel === "custom" && (
              <Link className="transcription-setup-row" to="/settings#advanced">
                Configure model file and adapter <Icon name="chevron" size={14} />
              </Link>
            )}
          </> : <>
            <p className="transcription-status text-muted">
              {tr.provider === "none" ? "Choose a model to turn transcription on."
                : <><Icon name="link" />{`Audio is sent to ${tr.provider === "openai" ? "OpenAI" : "ElevenLabs"} for transcription.`}</>}
            </p>
            {tr.provider === "elevenlabs" && (
              <ElevenLabsTranscriptionOptions options={tr.elevenLabs} setup={elevenLabsSetup} primaryLanguage={languageValue} busy={busy}
                onConnect={setElevenLabsSetup} onChange={elevenLabs => void choose({ transcription: { ...tr, elevenLabs } })} />
            )}
          </>}
        </fieldset>
      ) : (
      <fieldset disabled={busy} className="min-w-0">
        <div className="divide-y divide-line/60">
          <div id="transcription-language" className="flex flex-col gap-3 pb-3.5 sm:flex-row sm:items-center sm:justify-between sm:gap-6">
            <div className="min-w-0">
              <label className="block text-[13px] font-medium text-fg" htmlFor="tr-lang">Transcription language</label>
              <p className="mt-0.5 text-[12px] text-muted">Auto-detect works for most videos. Pick a language if transcription guesses wrong.</p>
            </div>
            <div className="sm:w-48 shrink-0">
              <PreferenceSelect
                id="tr-lang"
                value={languageValue}
                disabled={busy}
                options={languageOptions}
                onChange={chooseLanguage}
              />
            </div>
          </div>

          <div id="hardware-acceleration" className="flex items-center justify-between gap-4 pt-3.5">
            <div className="min-w-0">
              <div className="text-[13px] font-medium text-fg">Hardware acceleration</div>
              <p className="mt-0.5 text-[12px] text-muted">Use graphics hardware for faster previews and exports. Turn off if video looks glitchy.</p>
            </div>
            <Toggle
              checked={rd.hwaccel !== "none"}
              disabled={busy}
              onChange={enabled => void choose({ render: { ...rd, hwaccel: enabled ? "auto" : "none" } })}
              label="Hardware acceleration"
            />
          </div>
        </div>

        {showCustomModel && (
          <div className="mt-4 border-t border-line/60 pt-4">
            <SectionTitle>Custom local model</SectionTitle>
            {([
              ["whisperModelPath", "Model file", "tr-modelpath", "Absolute path to the model file"],
              ["whisperCppPath", "Adapter executable", "tr-bin", "Bundled whisper-cli"],
            ] as const).map(([field, label, id, placeholder]) => (
              <Field key={field} label={label} htmlFor={id} hint={field === "whisperCppPath" ? "Optional for whisper.cpp models." : "Optional when the adapter loads its own model."}>
                <div className="flex gap-2">
                  <input
                    id={id}
                    className="field min-w-0 flex-1 font-mono"
                    value={customValue(field)}
                    placeholder={placeholder}
                    onChange={e => setCustomDraft(current => ({ ...current, [field]: e.target.value }))}
                  />
                  <button type="button" className="btn-quiet" aria-label={`Choose ${label.toLowerCase()}`} onClick={async () => {
                    try {
                      const file = await desktop.pickFile(`Choose ${label.toLowerCase()}`);
                      if (file) setCustomDraft(current => ({ ...current, [field]: file }));
                    } catch (e) { setSaveError(errorMessage(e)); }
                  }}>Browse…</button>
                </div>
              </Field>
            ))}
            <TranscriptionGuide />
            <div className="mt-2 flex justify-end gap-2">
              <button type="submit" className="btn-primary" disabled={!dirty || busy}>
                {busy && <Spinner className="size-3" />} Save
              </button>
            </div>
          </div>
        )}
      </fieldset>
      )}
      {savingImmediate && <p role="status" className="mt-2 text-xs text-muted">Saving…</p>}
      <InlineError>{saveError}</InlineError>
    </form>
    <Modal open={dirty && leaving.state === "blocked"} onClose={() => { if (!busy) leaving.reset?.(); }} title="Save your settings?" footer={<>
      <button className="btn-ghost" disabled={busy} onClick={() => leaving.reset?.()}>Stay</button>
      <button className="btn-ghost" disabled={busy} onClick={() => leaving.proceed?.()}>Discard changes</button>
      <button className="btn-primary" disabled={busy} onClick={() => void saveCustomPaths().then(saved => { if (saved) leaving.proceed?.(); })}>
        {busy && <Spinner className="size-3" />} Save and leave</button>
    </>}>
      <p>These settings have unsaved changes.</p>
      <InlineError>{saveError}</InlineError>
    </Modal>
    </>
  );
}

/**
 * The sections down the left of Settings, in groups: what Scarlet is and connects to, how editing works, then the
 * workings. A new setting goes in the section it's about, and a new section in the group it belongs with.
 */
const tabGroups = [
  [
    { id: "general", label: "General", to: "/settings" },
    { id: "models", label: "Models & accounts", to: "/settings#models" },
    { id: "connections", label: "Linked computers", to: "/settings#connections" },
    { id: "connectors", label: "Connectors", to: "/settings#connectors" },
    { id: "media", label: "Media", to: "/settings#media" },
  ],
  [
    { id: "tools", label: "Skills", to: "/settings/skills" },
    { id: "style-guides", label: "Styles", to: "/settings/styles" },
    { id: "learn", label: "Learn", to: "/settings/learn" },
    { id: "shortcuts", label: "Shortcuts", to: "/settings#shortcuts" },
  ],
  [
    { id: "usage", label: "Usage", to: "/settings#usage" },
    { id: "advanced", label: "Advanced", to: "/settings#advanced" },
    { id: "updates", label: "Updates", to: "/settings#updates" },
    { id: "about", label: "About", to: "/settings#about" },
  ],
] as const;
const tabs = tabGroups.flat();
export type SettingsTab = (typeof tabs)[number];
// Old links to tabs that were folded into another one.
const movedTabs: Record<string, string> = { "#tools": "/settings/skills", "#storage": "/settings#usage", "#actions": "/settings/skills", "#accounts": "/settings#models" };
// Links to one card keep their hash, so the card can scroll itself into view, and open the section it's in.
const cardTabs: Record<string, string> = { "#parallel": "advanced", "#hosts": "models", "#youtube": "models", "#linked-settings": "connections" };

// Normally the shell already read preferences. Reserve room for the server-backed
// cards on a cold entry. Local controls stay usable even if that read fails.
function SettingsCards({ children, height }: { children: ReactNode; height: number }) {
  const [ready, setReady] = useState(() => !!lastSettings());
  const [error, setError] = useState("");
  useEffect(() => {
    if (ready || error) return;
    let current = true;
    void readSettings().then(() => { if (current) setReady(true); }, e => { if (current) setError(errorMessage(e)); });
    return () => { current = false; };
  }, [ready, error]);
  if (error) return <ErrorState title="Couldn’t load settings" body={error} onRetry={() => setError("")} />;
  return ready ? children : <div style={{ minHeight: height }}><Loading label="Loading settings…" /></div>;
}

export function SettingsPage() {
  const liveProject = useOutletContext<string | undefined>();
  const returnTo = useUiStore(s => liveProject ?? s.settingsReturnTo);
  const { hash, key, state } = useLocation();
  const page = useRef<HTMLDivElement>(null);
  const [sectionActions, setSectionActions] = useState<HTMLDivElement | null>(null);
  const target: string | undefined = state?.settingsTarget;
  const navigate = useNavigate();
  const skills = useMatch("/settings/skills");
  const stylesMatch = useMatch("/settings/styles");
  const legacyStylesMatch = useMatch("/settings/style-guides");
  const styleGuides = stylesMatch || legacyStylesMatch;
  const learn = useMatch("/settings/learn");
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    const refresh = () => setRevision(n => n + 1);
    window.addEventListener("scarlet:media-preferences", refresh);
    return () => window.removeEventListener("scarlet:media-preferences", refresh);
  }, []);
  useLayoutEffect(() => {
    const selector = target ?? (hash === "#import-export" || hash === "#hosts" || hash === "#parallel" ? hash : null);
    const container = page.current;
    if (!container) return;
    if (!selector) {
      if (container.parentElement) container.parentElement.scrollTop = 0;
      return;
    }
    // The destination and cards above it can arrive later. Follow the layout until the editor takes over.
    let match: HTMLElement | null = null;
    let timer: number | undefined;
    const reveal = () => {
      const card = container.querySelector<HTMLElement>(selector);
      if (!card) return;
      if (target && !match) {
        match = card;
        card.tabIndex = -1;
        card.focus({ preventScroll: true });
        card.dataset.settingsMatch = "";
        timer = window.setTimeout(() => { delete card.dataset.settingsMatch; }, 1800);
      }
      const tall = card.offsetHeight >= container.parentElement!.clientHeight;
      card.scrollIntoView({ block: target ? (tall ? "start" : "center") : "nearest" });
    };
    const observer = new ResizeObserver(reveal);
    const waiting = new MutationObserver(() => {
      reveal();
      if (match) waiting.disconnect();
    });
    const events = ["wheel", "pointerdown", "keydown"] as const;
    const stop = () => {
      observer.disconnect();
      waiting.disconnect();
      for (const event of events) window.removeEventListener(event, stop, true);
    };
    observer.observe(container);
    for (const event of events) window.addEventListener(event, stop, { capture: true, passive: true });
    reveal();
    if (target && !match) waiting.observe(container, { childList: true, subtree: true });
    return () => {
      stop();
      window.clearTimeout(timer);
      if (match) {
        delete match.dataset.settingsMatch;
        match.removeAttribute("tabindex");
      }
    };
  }, [hash, key, target]);
  // A section with something for the editor to do carries a dot, as the menus do.
  const ffmpegMissing = useFfmpegMissing();
  const skillConflict = useSkillConflict();
  const updates = useUpdateMenu();
  const attention: Record<string, { label: string; ok?: boolean } | undefined> = {
    media: ffmpegMissing ? { label: "FFmpeg isn’t installed" } : undefined,
    tools: skillConflict ? { label: skillConflict } : undefined,
    updates: updates.tone === "ok" ? { label: updates.title, ok: true }
      : updates.tone === "warn" ? { label: updates.title } : undefined,
  };
  const skillsUnread = useSkillsStore(s => s.status === "idle");
  useEffect(() => { if (skillsUnread) void useSkillsStore.getState().load(); }, [skillsUnread]);
  // Where this computer can't be linked to others, Linked computers would be an empty page, so it isn't listed.
  const { view: devices } = useDeviceList();
  const canLink = devicesAvailable && devices?.state !== "unavailable";
  const learnEnabled = useUiStore(s => !!s.alphaFeatures.learnFromVideos);
  const listed = (t: SettingsTab) => (t.id !== "connections" || canLink) && (t.id !== "learn" || learnEnabled);
  // Esc leaves Settings like the back link, unless a menu, dialog or text field is using it.
  // Leaving would drop a form's unsaved changes, so until they're saved Esc moves focus to its Save instead.
  useEscapeToLeave(() => {
    const unsaved = document.querySelector("form[data-unsaved]");
    if (unsaved) unsaved.querySelector<HTMLElement>('button[type="submit"]')?.focus();
    else navigate(returnTo ?? "/", { replace: !!returnTo });
  });
  if (movedTabs[hash]) return <Navigate replace to={movedTabs[hash]} />;
  const asked = skills ? "tools" : styleGuides ? "style-guides" : learn ? "learn" : tabs.find(t => t.to === `/settings${hash}`)?.id ?? cardTabs[hash];
  const current = tabs.find(t => t.id === asked && listed(t)) ?? tabs[0]!;
  const tab = current.id;
  const backLabel = returnTo ? "Back to project" : "Projects";
  return (
    <div className="settings-layout">
      <aside className="settings-sidebar">
        {/* On macOS the window moves by its top edge, over the sections as over the page. */}
        <div className="window-drag-strip" data-tauri-drag-region="deep" aria-hidden />
        <div className="settings-sidebar-body">
          <div className="settings-sidebar-head" data-tauri-drag-region="deep">
            <Link className="btn-quiet settings-back" to={returnTo ?? "/"} replace={!!returnTo} aria-label={backLabel} aria-keyshortcuts="Escape" title={`${backLabel} (Esc)`}>
              ← {backLabel}
            </Link>
            <h1>Settings</h1>
          </div>
          <SettingsSearch tabs={tabs.filter(listed)} options={transcriptionOptions}>
            <nav className="settings-nav" aria-label="Settings sections">
              {tabGroups.map((group, i) => (
                <div key={i} className="settings-nav-group">
                  {group.filter(listed).map(t => (
                    <Link key={t.id} to={t.to} aria-current={tab === t.id ? "page" : undefined} aria-description={attention[t.id]?.label} title={attention[t.id]?.label}>
                      {t.label}
                      {attention[t.id] && <span className={`settings-nav-dot${attention[t.id]!.ok ? " is-ok" : ""}`} aria-hidden />}
                    </Link>
                  ))}
                </div>
              ))}
            </nav>
          </SettingsSearch>
        </div>
      </aside>
      <div className="settings-main">
        {/* The window moves by its top edge here too, however far the page under it has scrolled. */}
        <div className="window-drag-strip" data-tauri-drag-region="deep" aria-hidden />
        <div className="settings-scroll">
          <div ref={page} className="page-wrap settings-page space-y-5" data-section={tab}>
            <header className="page-heading" data-tauri-drag-region="deep">
              <div className="section-title-with-sync flex-wrap">
                <h2 className="settings-section-title">{current.label}</h2>
                {tab === "tools" && <SyncStatus query={{ devices, kinds: ["skill"], subject: "Custom and edited skills" }} />}
                {tab === "style-guides" && <SyncStatus query={{ devices, kinds: ["style"] }} />}
              </div>
              {(tab === "tools" || tab === "style-guides" || tab === "learn") && (
                <div ref={setSectionActions} className="ml-auto flex flex-wrap items-center gap-2 empty:hidden" />
              )}
              <WindowActions inSettings updates={tab === "updates" ? null : <UpdateShortcut updates={updates} />} />
            </header>
            {tab === "general" && (
              <div className="general-settings">
                <InterfaceZoomSettings />
                <SettingsCards height={630}>
                  <SettingsRevision.Provider value={revision}>
                    <TalkingToYouSettings />
                    <PromptSuggestionsSettings />
                    <CheckInSettings />
                    <LearningSettings />
                  </SettingsRevision.Provider>
                </SettingsCards>
                <ReviewBarSettings />
                <ImportExportSettings onChanged={() => setRevision(n => n + 1)} />
              </div>
            )}
            {tab === "connections" && <LinkedDevicesSettings />}
            {tab === "models" && (
              <>
                <ModelSettings />
                <SettingsCards height={480}>
                  <SettingsRevision.Provider value={revision}><TaskModelsSettings /></SettingsRevision.Provider>
                </SettingsCards>
                <ProviderSettings />
                <YouTubeSettings />
              </>
            )}
            {tab === "connectors" && <><DriveConnection /><NarrationConnection /></>}
            {tab === "media" && (
              <>
                <FfmpegSetupCard />
                <SettingsCards height={310}>
                  <ServerSettingsForm section="general" />
                  <MediaStorageSettings />
                </SettingsCards>
                <VideoFoldersSettings />
                <MediaImportFolders />
                <AllMediaSettings />
              </>
            )}
            {tab === "tools" && (
              <>
                <Outlet context={sectionActions} />
                <EditingToolsSettings />
              </>
            )}
            {(tab === "style-guides" || tab === "learn") && <Outlet context={sectionActions} />}
            {tab === "shortcuts" && <ShortcutsSettings revealAction={target?.startsWith("[data-shortcut-id=") ? key : undefined} />}
            {tab === "usage" && (
              <div className="usage-page">
                <UsageSettings />
                <StorageSettings />
              </div>
            )}
            {tab === "updates" && <>
              <UpdateSettings />
              <Changelog />
            </>}
            {tab === "about" && <AboutSettings />}
            {tab === "advanced" && (
              <>
                <AlphaSettings />
                <ExportLogs />
                <ServerSettingsForm section="advanced" />
                <RequestsAtOnceSettings />
                <DesktopDiagnostics />
              </>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
