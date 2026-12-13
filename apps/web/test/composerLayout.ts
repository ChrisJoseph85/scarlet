import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { expect } from "vitest";
import baseCss from "../src/index.css?inline";
import workspaceCss from "../src/workspace.css?inline";
import conversationsCss from "../src/pages/simple/conversations.css?inline";
import simpleCss from "../src/simple.css?inline";
import railCss from "../src/pages/simple/simpleWorkspace.css?inline";
import sidebarCss from "../src/pages/simple/pictureFirstSidebar.css?inline";

/** Measure the sidebar after each click with the desktop renderer's styles. */
export function checkComposerLayout(states: string[]) {
  const html = `<!doctype html><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
    <style>${baseCss}\n${workspaceCss}\n${conversationsCss}\n${simpleCss}\n${railCss}\n${sidebarCss}</style>
    ${states.map(state => `<div data-workspace class="simple-workspace"><aside class="simple-rail" style="position:absolute;left:0;top:0;height:800px">${state}</aside></div>`).join("")}`;
  const measure = `[320, 510].map(width => Array.from(document.querySelectorAll(".simple-rail"), rail => {
    rail.style.width = width + "px";
    const rect = selector => rail.querySelector(selector).getBoundingClientRect();
    const box = rect(".composer-input"), field = rail.querySelector(".composer-input textarea"), send = rect(".composer-send");
    const text = field.getBoundingClientRect().top + parseFloat(getComputedStyle(field).paddingTop);
    const surface = rail.querySelector(".composer-box");
    const inset = text - surface.getBoundingClientRect().top - parseFloat(getComputedStyle(surface).borderTopWidth);
    return { top: box.top, bottom: box.bottom, left: box.left, width: box.width, inset, text, send: send.top };
  }))`;
  const result = execFileSync("xcrun", ["swift", join(import.meta.dirname, "measureLayout.swift")], {
    input: JSON.stringify({ html, measure }), encoding: "utf8", timeout: 60_000,
  });
  for (const [first, ...rest] of JSON.parse(result)) {
    expect(first.bottom).toBe(788);
    expect(first.inset).toBe(10);
    for (const position of rest) expect(position).toEqual(first);
  }
}
