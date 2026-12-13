// @vitest-environment happy-dom
import type { FileSend } from "@scarlet/shared";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import baseCss from "../../index.css?inline";
import studioCss from "../../studio.css?inline";
import { api } from "../../lib/client";
import { buildDb, PRJ } from "../../lib/mock/fixtures";
import { useProjectStore } from "../../stores/project";
import { ProjectsPage } from "../ProjectsPage";
import { ProjectCard } from "./ProjectCard";
import type { LibraryProject } from "./deviceProjects";

let el: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  el = document.createElement("div");
  document.body.append(el);
  root = createRoot(el);
});

afterEach(async () => {
  await act(async () => root.unmount());
  el.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function measureProjects(markup: string, measure: string) {
  const html = `<!doctype html><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
    <style>${baseCss}\n${studioCss}
      body { margin: 0; background: var(--color-bg); color: var(--color-fg); font-family: var(--font-sans); font-size: 13px; }
    </style>${markup}`;

  return execFileSync("xcrun", ["swift", join(import.meta.dirname, "../../../test/measureLayout.swift")], {
    input: JSON.stringify({ html, measure }), encoding: "utf8", timeout: 90_000,
  });
}

it.runIf(process.platform === "darwin")("wraps grid actions below the title and tools only when they no longer fit", async () => {
  const previous = useProjectStore.getState();
  const db = buildDb();
  const projects = [false, true].map(archived => ({ ...db.summaries[PRJ]!, id: String(archived), archived, poster: null }));
  vi.spyOn(api, "projects").mockResolvedValue({ projects });
  vi.spyOn(api, "settings").mockResolvedValue({ settings: db.settings });
  vi.spyOn(api, "trash").mockResolvedValue({ projects: [] });
  useProjectStore.setState({ list: projects, listStatus: "ready", current: null });
  localStorage.setItem("scarlet.projectView", "grid");
  try {
    await act(async () => root.render(<MemoryRouter><ProjectsPage /></MemoryRouter>));
    await act(async () => el.querySelector<HTMLInputElement>(".library-select-all input")!.click());
    const header = el.querySelector(".library-heading")!;
    // WebKit can reuse the previous layout for synchronous resizes of an offscreen view.
    // Lay out both widths together: a minimum-width window with 5% padding per side at 100% and 140%.
    const markup = [1, 1.4].map(zoom =>
      `<section style="width: ${1100 * .9 / zoom}px; padding-block: 8px">${header.outerHTML}</section>`,
    ).join("");
    const output = measureProjects(markup, `[...document.querySelectorAll(".library-heading")].map(header => {
      const bounds = selector => header.querySelector(selector).getBoundingClientRect();
      const row = header.getBoundingClientRect();
      const bar = bounds(".library-selection-bar");
      const tools = bounds(".library-tools");
      const title = bounds("h1");
      const controls = header.querySelectorAll(".library-select-all input, .library-selection-bar button");
      const reachable = controls.length === 4 && [...controls].every(el => {
        const b = el.getBoundingClientRect();
        return b.left >= row.left && b.right <= row.right
          && el.contains(document.elementFromPoint(b.x + b.width / 2, b.y + b.height / 2));
      });
      return {
        width: row.width,
        reachable,
        inline: bar.right <= tools.left && bar.top < tools.bottom && bar.bottom > tools.top,
        below: bar.top >= tools.bottom && bar.top >= title.bottom && title.right <= tools.left,
      };
    })`);
    const [wide, zoomed] = JSON.parse(output);
    expect(wide.width).toBeCloseTo(990, 1);
    expect(zoomed.width).toBeCloseTo(990 / 1.4, 1);
    expect(wide).toMatchObject({ reachable: true, inline: true, below: false });
    expect(zoomed).toMatchObject({ reachable: true, inline: false, below: true });
  } finally {
    localStorage.removeItem("scarlet.projectView");
    await act(async () => useProjectStore.setState(previous, true));
  }
}, 120_000);

it("aligns Format, Size, and Last edited columns in list view, avoids transfer overlap, and stacks cleanly in grid view", async () => {
  const db = buildDb();
  const base = db.summaries[PRJ]!;
  const here = { id: "11111111-1111-4111-8111-111111111111", name: "Matthew’s MacBook Pro", kind: "laptop" as const };
  const studio = { id: "22222222-2222-4222-8222-222222222222", name: "Matthew’s Mac Studio", kind: "mac-studio" as const };

  const projects: LibraryProject[] = [
    {
      ...base, id: "prj_a", name: "Reimann2222", poster: null, duration: undefined, mediaCount: 2, pendingChanges: 0,
      settings: { ...base.settings, width: 3840, height: 2160, fps: 30, aspect: "16:9" },
      sizeBytes: Math.round(2.41 * 1024 ** 3), cacheBytes: 0, device: studio,
    },
    {
      ...base, id: "prj_b", name: "reimann mbs", poster: null, duration: 736, mediaCount: 2, pendingChanges: 47,
      settings: { ...base.settings, width: 3840, height: 2160, fps: 29.97, aspect: "16:9" },
      sizeBytes: Math.round(4.86 * 1024 ** 3), cacheBytes: Math.round(1.42 * 1024 ** 3), device: studio,
    },
    {
      ...base, id: "prj_c", name: "Sending cut", poster: null, duration: 120, mediaCount: 3, pendingChanges: 2,
      settings: { ...base.settings, width: 1920, height: 1080, fps: 60, aspect: "16:9" },
      sizeBytes: Math.round(1.1 * 1024 ** 3), cacheBytes: 0, device: studio,
    },
  ];
  const activeSend: FileSend = {
    id: "send_1", projectId: "prj_c", destination: studio.id, state: "sending",
    name: "A-cam.mov", file: 1, files: 3, sent: 400, total: 1000,
  };

  await act(async () => root.render(
    <MemoryRouter>
      <div id="list-fixture" className="library-page">
        <div className="project-collection list">
          <div className="project-columns">
            <label className="project-selector"><input type="checkbox" readOnly /></label>
            <span aria-hidden>Project</span>
            <span aria-hidden />
            <span className="project-col-format" aria-hidden>Format</span>
            <span className="project-col-size" aria-hidden>Size</span>
            <span aria-hidden>Last edited</span>
          </div>
          {projects.map(p => (
            <ProjectCard
              key={p.id}
              p={p}
              here={here}
              homes={[here, studio]}
              notice=""
              selected={false}
              selecting={false}
              onSelect={() => {}}
              sends={p.id === "prj_c" ? [activeSend] : undefined}
            />
          ))}
        </div>
      </div>
      <div id="grid-fixture" className="library-page">
        <div className="project-collection grid">
          {projects.slice(0, 2).map(p => (
            <ProjectCard
              key={p.id}
              p={p}
              here={here}
              homes={[here, studio]}
              notice=""
              selected={false}
              selecting={false}
              onSelect={() => {}}
            />
          ))}
        </div>
      </div>
    </MemoryRouter>,
  ));

  if (process.platform !== "darwin") return;

  const measure = `(() => {
    const r = el => {
      if (!el) return null;
      const b = el.getBoundingClientRect();
      return { left: b.left, right: b.right, top: b.top, bottom: b.bottom, width: b.width, height: b.height };
    };
    const cols = [...document.querySelectorAll("#list-fixture .project-columns > span")].map(s => ({
      text: s.textContent, ...r(s),
    }));
    const listRows = [...document.querySelectorAll("#list-fixture .project-card")].map(card => ({
      still: r(card.querySelector(".project-still")),
      link: r(card.querySelector(".project-link")),
      caption: r(card.querySelector(".project-caption")),
      review: r(card.querySelector(".project-review")),
      format: r(card.querySelector(".project-format")),
      size: r(card.querySelector(".project-size")),
      date: r(card.querySelector(".project-date")),
      actions: r(card.querySelector(".project-actions")),
      sends: r(card.querySelector(".project-sends")),
    }));
    const gridCards = [...document.querySelectorAll("#grid-fixture .project-card")].map(card => ({
      still: r(card.querySelector(".project-still")),
      caption: r(card.querySelector(".project-caption")),
      format: r(card.querySelector(".project-format")),
      size: r(card.querySelector(".project-size")),
      cache: r(card.querySelector(".project-size-cache")),
      review: r(card.querySelector(".project-review")),
      date: r(card.querySelector(".project-date")),
    }));
    return { cols, listRows, gridCards };
  })()`;

  const output = measureProjects(el.innerHTML, measure);

  type Box = { left: number; right: number; top: number; bottom: number; width: number; height: number };
  const m = JSON.parse(output) as {
    cols: Array<{ text: string } & Box>;
    listRows: Array<{ still: Box; link: Box; caption: Box; review: Box; format: Box; size: Box; date: Box; actions: Box; sends: Box | null }>;
    gridCards: Array<{ still: Box; caption: Box; format: Box; size: Box; cache: Box | null; review: Box; date: Box }>;
  };

  const formatCol = m.cols.find(c => c.text === "Format")!;
  const sizeCol = m.cols.find(c => c.text === "Size")!;
  const dateCol = m.cols.find(c => c.text === "Last edited")!;

  for (const row of m.listRows.slice(0, 2)) {
    expect(row.still.width).toBe(128);
    expect(row.still.height).toBe(72);
    expect(row.link.height).toBe(90);
    expect(Math.abs(row.format.left - formatCol.left), "format cell aligns with Format header").toBeLessThanOrEqual(0.5);
    expect(Math.abs(row.size.left - sizeCol.left), "size cell aligns with Size header").toBeLessThanOrEqual(0.5);
    expect(Math.abs(row.date.left - dateCol.left), "date cell aligns with Last edited header").toBeLessThanOrEqual(0.5);
    expect(row.caption.right).toBeLessThan(row.review.left);
    expect(row.review.right).toBeLessThan(row.format.left);
    expect(row.format.right).toBeLessThan(row.size.left);
    expect(row.size.right).toBeLessThan(row.date.left);
    expect(row.date.right).toBeLessThan(row.actions.left);
  }

  // Row with active file transfer hides Format & Size so SendProgress owns the middle without overlap.
  const sending = m.listRows[2]!;
  expect(sending.format.width).toBe(0);
  expect(sending.size.width).toBe(0);
  expect(sending.sends).not.toBeNull();
  expect(sending.caption.right).toBeLessThan(sending.sends!.left);
  expect(sending.sends!.right).toBeLessThan(sending.review.left);
  expect(sending.review.right).toBeLessThan(sending.date.left);

  // Grid view puts Format + Size cleanly on row 3 above Review + Date on row 4, hiding the cache sub-line.
  for (const card of m.gridCards) {
    expect(card.still.height).toBeCloseTo(card.still.width * 9 / 16, 0);
    expect(card.format.top).toBeGreaterThanOrEqual(card.caption.bottom - 6);
    expect(card.format.right).toBeLessThan(card.size.left);
    expect(card.review.top).toBeGreaterThan(card.format.bottom);
    expect(card.date.top).toBeGreaterThan(card.size.bottom);
    if (card.cache) expect(card.cache.width).toBe(0);
  }
}, 120_000);
