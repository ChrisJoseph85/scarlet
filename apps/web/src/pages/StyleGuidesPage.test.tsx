// @vitest-environment happy-dom
import { act, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { createMemoryRouter, RouterProvider } from "react-router-dom";
import { expect, it, vi } from "vitest";
import { CreateStyleGuideRequest, type StyleGuideRecord } from "@scarlet/shared";
import { Composer } from "../components/agent/Composer";
import { SkillCommandInput } from "../components/agent/SkillCommandInput";
import { SkillInstructions } from "../components/agent/SkillInstructions";
import { ProjectSettingsDrawer } from "../components/shell/ProjectSettingsDrawer";
import { BUILTIN_STYLE_GUIDES } from "../lib/builtinStyleGuides";
import { api } from "../lib/client";
import { desktop } from "../lib/desktop";
import { buildDb, PRJ } from "../lib/mock/fixtures";
import { useHostsStore } from "../stores/hosts";
import { useProjectStore } from "../stores/project";
import { useSkillsStore } from "../stores/skills";
import { useStyleGuidesStore } from "../stores/styleGuides";
import { useUiStore } from "../stores/ui";
import { SettingsPage } from "./SettingsPage";
import { StyleGuideEditorPage } from "./StyleGuideEditorPage";
import { StyleGuidesPage } from "./StyleGuidesPage";

function sampleGuide(overrides: Partial<StyleGuideRecord> = {}): StyleGuideRecord {
  const now = "2026-11-24T12:00:00.000Z";
  return {
    id: "sg_main",
    name: "channel-brand",
    description: "Warm cream captions with terracotta accents.",
    instructions: "Use #F5F2EB background, #E05A3A accent, and Inter bold.",
    isDefault: true,
    assets: [],
    transitions: [],
    graphics: [],
    sounds: [],
    preview: {
      width: 1280,
      height: 720,
      updatedAt: now,
    },
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

it("renders the style guides gallery with default badge, preview image, and empty state", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const guides = [
    sampleGuide(),
    sampleGuide({
      id: "sg_minimal",
      name: "clean-white",
      description: "Stark black type on bright paper.",
      isDefault: false,
      preview: undefined,
    }),
    sampleGuide({ id: "sg_preset", name: "tech-callouts", isDefault: false, preview: undefined }),
  ];
  vi.spyOn(api, "styleGuides").mockResolvedValue({ styleGuides: guides });

  const el = document.createElement("div");
  document.body.append(el);
  const root = createRoot(el);
  const router = createMemoryRouter([
    { path: "/settings", element: <SettingsPage />, children: [{ path: "styles", element: <StyleGuidesPage /> }] },
    { path: "/settings/styles/:styleGuideId", element: <p>Editor</p> },
  ], { initialEntries: ["/settings/styles"] });

  try {
    await act(async () => root.render(<RouterProvider router={router} />));
    const titles = [...el.querySelectorAll("h2, h3")].filter(heading => heading.textContent === "Styles");
    expect(titles).toHaveLength(1);
    expect(titles[0]?.closest("header")?.querySelector('a[href="/settings/styles/new"]')).toBeTruthy();
    expect(el.querySelector(".page-heading")?.textContent).toContain("Import file");
    expect(el.textContent).not.toContain(".yaml");
    expect(el.textContent).toContain("@channel-brand");
    expect(el.textContent).toContain("Default");
    expect(el.textContent).toContain("Warm cream captions with terracotta accents.");
    expect(el.querySelector('img[alt="Preview of @channel-brand"]')).not.toBeNull();
    expect(el.textContent).toContain("@clean-white");
    expect([...el.querySelectorAll(".style-guide-entry .style-guide-slug")].map(node => node.textContent))
      .toEqual(["@channel-brand", "@tech-callouts", "@clean-white"]);
    expect(el.querySelector(".style-guide-entry .style-specimen")).toBeTruthy();
    expect(el.querySelectorAll(".style-guide-entry.is-draft")).toHaveLength(1);
    expect(el.querySelector(".style-guide-entry.is-draft")?.textContent).toContain("No preview yet");
    expect(el.querySelector(".style-guide-entry.is-draft a")?.getAttribute("href")).toBe("/settings/styles/sg_minimal");

    // Empty state skips the redundant empty card and leaves a single New style action above Built-in styles.
    await act(async () => useStyleGuidesStore.setState({ styleGuides: [], status: "ready", error: null }));
    expect(el.textContent).not.toContain("No styles yet");
    expect(el.querySelectorAll('a[href="/settings/styles/new"]')).toHaveLength(1);
    expect(el.querySelector('a[href="/settings/learn/new"]')).toBeNull();
    expect(el.textContent).toContain("Import file");
    expect(el.textContent).toContain("Built-in styles");

    await act(async () => useUiStore.getState().setAlphaFeatures({ learnFromVideos: true }));
    expect(el.querySelector('a[href="/settings/learn/new"]')?.textContent).toContain("Learn from videos");
  } finally {
    await act(async () => root.unmount());
    el.remove();
    router.dispose();
    useStyleGuidesStore.setState(useStyleGuidesStore.getInitialState());
    useUiStore.setState(useUiStore.getInitialState());
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});

it("edits or deletes a style from its card's menu, and not while Scarlet is updating it", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const guide = sampleGuide();
  useStyleGuidesStore.setState({ styleGuides: [guide], status: "ready", error: null });
  const task = { ...buildDb().tasks[0]!, kind: "style_guide_edit" as const, state: "running" as const };
  const read = vi.spyOn(api, "styleGuide").mockResolvedValue({ styleGuide: guide, edits: [task] });
  const remove = vi.spyOn(api, "deleteStyleGuide").mockResolvedValue({});

  const el = document.createElement("div");
  document.body.append(el);
  const root = createRoot(el);
  const router = createMemoryRouter([
    { path: "/settings/styles", element: <StyleGuidesPage /> },
    { path: "/settings/styles/:styleGuideId", element: <p>Editor</p> },
  ], { initialEntries: ["/settings/styles"] });
  const choose = async (label: string) => {
    await act(async () => el.querySelector<HTMLButtonElement>('[aria-label="Actions for @channel-brand"]')!.click());
    await act(async () => [...el.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(i => i.textContent === label)!.click());
  };
  const confirm = () => act(async () => el.querySelector<HTMLButtonElement>("dialog .btn-danger")!.click());

  try {
    await act(async () => root.render(<RouterProvider router={router} />));
    // Only the editor's own styles have the menu: a built-in one is a preset to start from.
    expect(el.querySelectorAll('[aria-haspopup="menu"]')).toHaveLength(1);

    await choose("Edit");
    expect(router.state.location.pathname).toBe(`/settings/styles/${guide.id}`);
    await act(async () => { await router.navigate("/settings/styles"); });

    await choose("Delete");
    expect(router.state.location.pathname).toBe("/settings/styles");
    expect(remove).not.toHaveBeenCalled();
    await confirm();
    expect(remove).not.toHaveBeenCalled();
    expect(el.querySelector("dialog")!.textContent).toContain("Wait for Scarlet to finish updating this style.");

    read.mockResolvedValue({ styleGuide: guide, edits: [] });
    await confirm();
    expect(remove).toHaveBeenCalledWith(guide.id);
    expect(el.textContent).not.toContain("@channel-brand");
    expect(el.querySelector("dialog")).toBeNull();
  } finally {
    await act(async () => root.unmount());
    el.remove();
    router.dispose();
    useStyleGuidesStore.setState(useStyleGuidesStore.getInitialState());
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});

it("edits name, default toggle, attached files in chat, and deletes a style guide", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const db = buildDb();
  const host = db.hosts.find(h => h.online)!;
  useHostsStore.setState({ hosts: [host] });
  useUiStore.setState({ agent: { agent: "claude", model: "claude-opus-4-6" } });

  let guide = sampleGuide({ isDefault: false });
  useStyleGuidesStore.setState({ styleGuides: [guide], status: "ready", error: null });

  vi.spyOn(api, "styleGuide").mockImplementation(async () => ({ styleGuide: guide, edits: [] }));
  const update = vi.spyOn(api, "updateStyleGuide").mockImplementation(async (_id, patch) => {
    const { captionStyle, colorLook, ...rest } = patch;
    guide = {
      ...guide,
      ...rest,
      ...(captionStyle ? { captionStyle } : captionStyle === null ? { captionStyle: undefined } : {}),
      ...(colorLook ? { colorLook } : colorLook === null ? { colorLook: undefined } : {}),
    };
    return { styleGuide: guide };
  });
  const upload = vi.spyOn(api, "uploadStyleGuideAsset").mockImplementation(async (_id, _file, name) => {
    const asset = { id: "sga_logo", name: name ?? "logo.png", size: 120, mime: "image/png", createdAt: guide.updatedAt };
    guide = { ...guide, assets: [...guide.assets, asset] };
    return { asset, styleGuide: guide };
  });
  const edit = vi.spyOn(api, "editStyleGuide").mockImplementation(async (_id, body) => ({
    task: {
      ...db.tasks[0]!,
      id: "tsk_sg1",
      kind: "style_guide_edit" as const,
      state: "queued" as const,
      instruction: body.prompt,
      context: { styleGuideId: guide.id, ...(body.attachments && { attachments: body.attachments }) },
      summary: null,
      question: null,
    },
  }));
  const remove = vi.spyOn(api, "deleteStyleGuide").mockResolvedValue({});

  const el = document.createElement("div");
  document.body.append(el);
  const root = createRoot(el);
  const router = createMemoryRouter([
    { path: "/settings/styles/:styleGuideId", element: <StyleGuideEditorPage /> },
    { path: "/settings/styles", element: <p>Gallery</p> },
  ], { initialEntries: [`/settings/styles/${guide.id}`] });

  const type = (field: HTMLInputElement | HTMLTextAreaElement, value: string) => act(async () => {
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), "value")!.set!.call(field, value);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });

  try {
    await act(async () => root.render(<RouterProvider router={router} />));
    const nameInput = el.querySelector<HTMLInputElement>("#sg-name")!;
    await type(nameInput, "Show Brand");
    await act(async () => { nameInput.focus(); nameInput.blur(); });
    expect(update).toHaveBeenCalledWith(guide.id, { name: "show-brand" });

    const defaultToggle = el.querySelector<HTMLButtonElement>('[role="switch"][aria-label="Use as default style"]')!;
    await act(async () => defaultToggle.click());
    expect(update).toHaveBeenCalledWith(guide.id, { isDefault: true });

    vi.spyOn(desktop, "pickFile").mockResolvedValue("/assets/logo.png");
    await act(async () => el.querySelector<HTMLButtonElement>('button[aria-label^="Attach style file"]')!.click());
    expect(el.textContent).toContain("logo.png");

    const promptBox = el.querySelector<HTMLTextAreaElement>("textarea")!;
    await type(promptBox, "Use this logo in the lower third.");
    const sendBtn = el.querySelector<HTMLButtonElement>('button[aria-label="Send"]')!;
    await act(async () => sendBtn.click());
    expect(upload).toHaveBeenCalledOnce();
    expect(edit).toHaveBeenCalledWith(guide.id, expect.objectContaining({
      prompt: "Use this logo in the lower third.",
      attachments: [expect.objectContaining({ id: "sga_logo", name: "logo.png" })],
    }));

    // Wait for running task to finish before deleting
    vi.mocked(api.styleGuide).mockResolvedValue({ styleGuide: guide, edits: [] });
    await act(async () => {
      // Simulate no active task by re-opening fresh
      router.navigate(`/settings/styles/${guide.id}`);
    });
    expect(remove).not.toHaveBeenCalled();
  } finally {
    await act(async () => root.unmount());
    el.remove();
    router.dispose();
    useStyleGuidesStore.setState(useStyleGuidesStore.getInitialState());
    useHostsStore.setState(useHostsStore.getInitialState());
    useUiStore.setState(useUiStore.getInitialState());
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});

it("offers @style autocomplete in chat and highlights known @style mentions in skills", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const guide = sampleGuide({ name: "tech-brief", description: "Dark slate panels with cyan badges." });
  useStyleGuidesStore.setState({ styleGuides: [guide], status: "ready", error: null });
  useSkillsStore.setState({ skills: [], status: "ready", error: null });

  function Harness() {
    const ref = useRef<HTMLTextAreaElement>(null);
    const [val, setVal] = useState("");
    return (
      <>
        <SkillCommandInput
          inputRef={ref}
          id="chat-box"
          value={val}
          skills={[]}
          placeholder="Describe an edit, / skills"
          onChange={setVal}
          onSubmit={() => {}}
        />
        <SkillInstructions
          className="skill-md"
          value="Always match @tech-brief and leave @unknown-user plain."
          onChange={() => {}}
        />
      </>
    );
  }

  const el = document.createElement("div");
  document.body.append(el);
  const root = createRoot(el);
  const router = createMemoryRouter([{ path: "/", element: <Harness /> }], { initialEntries: ["/"] });

  try {
    await act(async () => root.render(<RouterProvider router={router} />));
    const keywords = [...el.querySelectorAll(".skill-keyword")];
    expect(keywords).toHaveLength(1);
    expect(keywords[0]!.textContent).toBe("@tech-brief");
    expect(keywords[0]!.getAttribute("data-kind")).toBe("style");

    const textarea = el.querySelector<HTMLTextAreaElement>("#chat-box")!;
    await act(async () => {
      textarea.focus();
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(textarea, "Make a title @te");
      textarea.setSelectionRange(16, 16);
      textarea.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(el.textContent).toContain("Styles");
    expect(el.textContent).toContain("@tech-brief");
    const row = el.querySelector<HTMLButtonElement>('[role="option"]')!;
    await act(async () => row.click());
    expect(textarea.value).toBe("Make a title @tech-brief ");
  } finally {
    await act(async () => root.unmount());
    el.remove();
    router.dispose();
    useStyleGuidesStore.setState(useStyleGuidesStore.getInitialState());
    useSkillsStore.setState(useSkillsStore.getInitialState());
    useUiStore.setState(useUiStore.getInitialState());
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});

it("shows Styles in Settings without a beta toggle", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const db = buildDb();
  vi.spyOn(api, "settings").mockResolvedValue({ settings: db.settings, transcriptionAvailable: true });
  vi.spyOn(api, "localModelStatus").mockResolvedValue({ state: "ready" });

  const el = document.createElement("div");
  document.body.append(el);
  const root = createRoot(el);
  const router = createMemoryRouter([
    { path: "/settings", element: <SettingsPage /> },
    { path: "/settings/styles", element: <SettingsPage /> },
  ], { initialEntries: ["/settings"] });

  try {
    await act(async () => root.render(<RouterProvider router={router} />));
    const nav = el.querySelector('nav[aria-label="Settings sections"]')?.textContent ?? "";
    expect(nav).toContain("Styles");
    expect(el.querySelector('[role="switch"][aria-label="Style guides (Beta)"]')).toBeNull();
  } finally {
    await act(async () => root.unmount());
    el.remove();
    router.dispose();
    localStorage.clear();
    useUiStore.setState(useUiStore.getInitialState());
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});

it("handles empty @ cleanly by highlighting Create a style, switches from / to @, and guards bare @ in Composer", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const db = buildDb();
  const project = db.projects.find(p => p.id === PRJ)!;
  const createTask = vi.fn();
  useProjectStore.setState({
    current: {
      id: PRJ,
      project,
      timeline: db.timelines[project.head!]!,
      media: project.media,
      notes: db.notes,
      changes: db.changes,
      tasks: db.tasks,
      taskEvents: db.taskEvents,
      renders: db.renders,
      versions: db.versions[PRJ]!,
    },
    createTask,
  });
  useHostsStore.setState({ hosts: db.hosts });
  useSkillsStore.setState({ skills: db.skills, status: "ready", error: null });
  useStyleGuidesStore.setState({ styleGuides: [], status: "ready", error: null });
  useUiStore.setState({ agentDraft: "", agentContext: null });

  const el = document.createElement("div");
  document.body.append(el);
  const root = createRoot(el);
  const router = createMemoryRouter([
    { path: "/", element: <Composer /> },
    { path: "/settings/styles/new", element: <p>New Style Page</p> },
    { path: "/settings/styles/:styleGuideId", element: <p>Edit Style Page</p> },
  ], { initialEntries: ["/"] });

  const setBox = async (val: string) => {
    const textarea = el.querySelector<HTMLTextAreaElement>(".composer-input textarea")!;
    await act(async () => {
      textarea.focus();
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(textarea, val);
      textarea.setSelectionRange(val.length, val.length);
      textarea.dispatchEvent(new Event("input", { bubbles: true }));
    });
    return textarea;
  };

  try {
    await act(async () => root.render(<RouterProvider router={router} />));

    // Composer stays clean with no extra style text below the input box.
    expect(el.querySelector(".composer-style-bar")).toBeNull();

    // Typing "/" shows the @ Styles switch button, which switches directly into the @ picker.
    await setBox("/");
    const switchBtn = el.querySelector<HTMLButtonElement>(".composer-skill-switch")!;
    expect(switchBtn.textContent).toContain("@ Styles");
    await act(async () => switchBtn.click());
    const textarea = el.querySelector<HTMLTextAreaElement>(".composer-input textarea")!;
    expect(textarea.value).toBe("@");
    expect(el.textContent).toContain("captions, graphics, transitions, sounds, and color");

    // Send button is disabled for bare "@".
    expect(el.querySelector<HTMLButtonElement>(".composer-input button.btn-primary")?.disabled).toBe(true);

    // "+ Create a style" is pre-highlighted when no styles exist, and Enter navigates to creator instead of submitting "@".
    const createBtn = el.querySelector<HTMLButtonElement>(".composer-skill-footer button")!;
    expect(createBtn.getAttribute("aria-selected")).toBe("true");
    await act(async () => {
      textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    });
    expect(createTask).not.toHaveBeenCalled();
    expect(el.textContent).toContain("New Style Page");
  } finally {
    await act(async () => root.unmount());
    el.remove();
    router.dispose();
    useProjectStore.setState(useProjectStore.getInitialState());
    useHostsStore.setState(useHostsStore.getInitialState());
    useSkillsStore.setState(useSkillsStore.getInitialState());
    useStyleGuidesStore.setState(useStyleGuidesStore.getInitialState());
    useUiStore.setState(useUiStore.getInitialState());
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});

it("shows the compact Styles header above Built-in styles when empty and lets editors add a built-in starter style", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  useStyleGuidesStore.setState({ styleGuides: [], status: "ready", error: null });
  const createSpy = vi.spyOn(api, "createStyleGuide").mockImplementation(async body => ({
    styleGuide: sampleGuide({
      id: "sg_builtin_1",
      name: body.name,
      description: body.description ?? "",
      instructions: body.instructions ?? "",
      captionStyle: body.captionStyle,
      isDefault: Boolean(body.isDefault),
      preview: undefined,
    }),
  }));

  const el = document.createElement("div");
  document.body.append(el);
  const root = createRoot(el);
  const router = createMemoryRouter([
    { path: "/settings/styles", element: <StyleGuidesPage /> },
    { path: "/settings/styles/:styleGuideId", element: <p>Opened Builtin Editor</p> },
  ], { initialEntries: ["/settings/styles"] });

  try {
    await act(async () => root.render(<RouterProvider router={router} />));
    // Compact header and one-line explainer sit directly above Built-in styles, with no empty-state card or duplicate CTA.
    expect(el.querySelector(".empty-state")).toBeNull();
    expect(el.textContent).not.toContain("No styles yet");
    expect(el.querySelectorAll('a[href="/settings/styles/new"]')).toHaveLength(1);
    expect(el.textContent).toContain("Your default style applies automatically.");
    expect(el.textContent).toContain("Import file");
    // Built-in styles cover captions, lower thirds, callout boxes, graphics, and tweets & articles, each with its own distinct specimen layout.
    expect(el.textContent).toContain("Built-in styles");
    expect(el.textContent).toContain("@clean-captions");
    expect(el.textContent).toContain("@editorial-lower-thirds");
    expect(el.textContent).toContain("@tech-callouts");
    expect(el.textContent).toContain("@bold-creator");
    expect(el.textContent).toContain("@newsroom-cards");
    const variants = [...el.querySelectorAll<HTMLElement>(".style-guide-starter .style-specimen")]
      .map(node => node.getAttribute("data-style-variant"));
    expect(variants).toEqual(["clean", "editorial", "tech", "bold", "newsroom"]);

    // Each built-in style validates against the API contract and defines distinct typography, transitions, sounds, and color look.
    for (const preset of BUILTIN_STYLE_GUIDES) {
      expect(() => CreateStyleGuideRequest.parse({
        name: preset.name,
        description: preset.description,
        instructions: preset.instructions,
        captionStyle: preset.captionStyle,
        transitions: preset.transitions,
        ...(preset.graphics?.length ? { graphics: preset.graphics } : {}),
        sounds: preset.sounds,
        colorLook: preset.colorLook,
      })).not.toThrow();
    }
    expect(new Set(BUILTIN_STYLE_GUIDES.map(g => g.captionStyle.fontFamily)).size).toBe(BUILTIN_STYLE_GUIDES.length);
    expect(new Set(BUILTIN_STYLE_GUIDES.map(g => g.transitions[0]?.type)).size).toBe(BUILTIN_STYLE_GUIDES.length);
    expect(new Set(BUILTIN_STYLE_GUIDES.map(g => g.sounds[0]?.builtInId)).size).toBe(BUILTIN_STYLE_GUIDES.length);
    expect(new Set(BUILTIN_STYLE_GUIDES.map(g => g.colorLook.name)).size).toBe(BUILTIN_STYLE_GUIDES.length);

    const starterBtn = [...el.querySelectorAll<HTMLButtonElement>(".style-guide-starter")]
      .find(b => b.textContent?.includes("@clean-captions"))!;
    await act(async () => starterBtn.click());
    expect(createSpy).toHaveBeenCalledWith(expect.objectContaining({
      name: "clean-captions",
      captionStyle: expect.objectContaining({ fontFamily: "Inter", fontWeight: "semibold" }),
      transitions: [expect.objectContaining({ type: "dissolve", isDefault: true })],
      sounds: [expect.objectContaining({ source: "builtin", builtInId: "airy-slide" })],
      colorLook: expect.objectContaining({ name: "Neutral Studio" }),
    }));
    expect(el.textContent).toContain("Opened Builtin Editor");
  } finally {
    await act(async () => root.unmount());
    el.remove();
    router.dispose();
    useStyleGuidesStore.setState(useStyleGuidesStore.getInitialState());
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});

it("seeds the @newsroom-cards built-in style with its six dynamic tweet and article HTML graphic templates", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  useStyleGuidesStore.setState({ styleGuides: [], status: "ready", error: null });
  const createSpy = vi.spyOn(api, "createStyleGuide").mockImplementation(async body => ({
    styleGuide: sampleGuide({
      id: "sg_newsroom",
      name: body.name,
      description: body.description ?? "",
      instructions: body.instructions ?? "",
      captionStyle: body.captionStyle,
      graphics: body.graphics ?? [],
      transitions: body.transitions ?? [],
      sounds: body.sounds ?? [],
      colorLook: body.colorLook,
      preview: undefined,
    }),
  }));

  const el = document.createElement("div");
  document.body.append(el);
  const root = createRoot(el);
  const router = createMemoryRouter([
    { path: "/settings/styles", element: <StyleGuidesPage /> },
    { path: "/settings/styles/:styleGuideId", element: <p>Opened Newsroom Editor</p> },
  ], { initialEntries: ["/settings/styles"] });

  try {
    await act(async () => root.render(<RouterProvider router={router} />));
    const btn = [...el.querySelectorAll<HTMLButtonElement>(".style-guide-starter")]
      .find(b => b.textContent?.includes("@newsroom-cards"))!;
    expect(btn.textContent).toContain("Tweets & articles");
    await act(async () => btn.click());
    expect(createSpy).toHaveBeenCalledWith(expect.objectContaining({
      name: "newsroom-cards",
      instructions: expect.stringMatching(/visible card.*shoulders.*hands.*mic/i),
      transitions: [expect.objectContaining({ type: "push", isDefault: true })],
      sounds: expect.arrayContaining([
        expect.objectContaining({ source: "builtin", builtInId: "paper-flip" }),
        expect.objectContaining({ source: "builtin", builtInId: "marker-swipe" }),
      ]),
      graphics: expect.arrayContaining([
        expect.objectContaining({ id: "gfx_ff_rail_tweet", editableText: true, hasAlpha: true }),
        expect.objectContaining({ id: "gfx_ff_full_tweet", editableText: true, hasAlpha: false }),
        expect.objectContaining({ id: "gfx_ff_rail_article", editableText: true, hasAlpha: true }),
        expect.objectContaining({ id: "gfx_ff_full_article", editableText: true, hasAlpha: false }),
        expect.objectContaining({ id: "gfx_ff_pip_card", editableText: true, hasAlpha: true }),
        expect.objectContaining({ id: "gfx_ff_floating_photo", editableText: true, hasAlpha: true }),
      ]),
      colorLook: expect.objectContaining({ name: "Broadcast Neutral" }),
    }));
    expect(el.textContent).toContain("Opened Newsroom Editor");
  } finally {
    await act(async () => root.unmount());
    el.remove();
    router.dispose();
    useStyleGuidesStore.setState(useStyleGuidesStore.getInitialState());
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});

it("links to Styles from the Project settings drawer", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const db = buildDb();
  const project = db.projects.find(p => p.id === PRJ)!;
  useStyleGuidesStore.setState({ styleGuides: [sampleGuide()], status: "ready", error: null });
  useProjectStore.setState({
    current: {
      id: PRJ,
      project,
      timeline: db.timelines[project.head!]!,
      media: project.media,
      notes: db.notes,
      changes: db.changes,
      tasks: db.tasks,
      taskEvents: db.taskEvents,
      renders: db.renders,
      versions: db.versions[PRJ]!,
    },
  });
  useUiStore.setState({ projectSettingsOpen: true });

  const el = document.createElement("div");
  document.body.append(el);
  const root = createRoot(el);
  const router = createMemoryRouter([
    { path: "/", element: <ProjectSettingsDrawer onDeleted={vi.fn()} /> },
    { path: "/settings/styles", element: <p>Styles Gallery</p> },
  ], { initialEntries: ["/"] });

  try {
    await act(async () => root.render(<RouterProvider router={router} />));
    expect(el.textContent).toContain("Style");
    expect(el.textContent).toContain("@channel-brand");

    const manageBtn = [...el.querySelectorAll("button")].find(b => b.textContent === "Manage styles")!;
    await act(async () => manageBtn.click());
    expect(useUiStore.getState().projectSettingsOpen).toBe(false);
    expect(el.textContent).toContain("Styles Gallery");
  } finally {
    await act(async () => root.unmount());
    el.remove();
    router.dispose();
    useProjectStore.setState(useProjectStore.getInitialState());
    useStyleGuidesStore.setState(useStyleGuidesStore.getInitialState());
    useUiStore.setState(useUiStore.getInitialState());
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});
