// This read-only check also runs just before submission. The publishing credential stays in the workflow.
import { appendFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const id = "ForwardFuture.Scarlet";
export const catalog = "manifests/f/ForwardFuture/Scarlet";
export const stable = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;

export async function github(path, optional = false) {
  const headers = process.env.GH_TOKEN ? { authorization: `Bearer ${process.env.GH_TOKEN}` } : {};
  const res = await fetch(`https://api.github.com/${path}`, { headers, signal: AbortSignal.timeout(30_000) });
  if (optional && res.status === 404) return null;
  if (!res.ok) throw new Error(`GitHub ${path} returned ${res.status}`);
  return res.json();
}

// Titles only find candidates. A submission has to change Scarlet's installer manifest in the community catalog.
async function conflict(version, api, publisher) {
  const scope = publisher ? `is:closed author:${publisher.login} "${version}"` : "is:open";
  const query = encodeURIComponent(`repo:microsoft/winget-pkgs is:pr in:title "${id}" ${scope}`);
  const result = await api(`search/issues?q=${query}&sort=updated&order=desc&per_page=100`);
  if (result.incomplete_results) throw new Error("Incomplete WinGet submission search");
  for (const pr of result.items) {
    if (pr.state !== (publisher ? "closed" : "open")) continue;
    if (publisher && pr.user?.id !== publisher.id) continue;
    if (!Number.isSafeInteger(pr.number) || pr.number < 1) throw new Error("Invalid WinGet pull request");
    // GitHub lists at most 3,000 changed files per pull request.
    for (let page = 1; page <= 30; page++) {
      const files = await api(`repos/microsoft/winget-pkgs/pulls/${pr.number}/files?per_page=100&page=${page}`);
      for (const { filename, status } of files) {
        if (status !== "added" && status !== "renamed" && status !== "modified") continue;
        const submitted = filename.split("/").at(-2);
        if (!stable.test(submitted) || filename !== `${catalog}/${submitted}/${id}.installer.yaml`) continue;
        if (!publisher || submitted === version) return pr.number;
      }
      if (files.length < 100) break;
    }
  }
}

// Check pending submissions from anyone. Only a prior submission by this publisher can keep a rejected version on hold.
export async function needsUpdate(version, api = github, publisher, warn = console.warn) {
  if (publisher && (!Number.isSafeInteger(publisher.id) || publisher.id < 1 ||
      typeof publisher.login !== "string" || !/^[a-zA-Z0-9-]+$/.test(publisher.login))) {
    throw new Error("Invalid WinGet publisher");
  }
  const versions = await api(`repos/microsoft/winget-pkgs/contents/${catalog}`, true);
  if (!versions?.some(entry => entry.type === "dir" && stable.test(entry.name))) return false;
  if (versions.some(entry => stable.test(entry.name) && entry.name.localeCompare(version, "en", { numeric: true }) >= 0)) return false;
  const pending = await conflict(version, api);
  const rejected = !pending && publisher && await conflict(version, api, publisher);
  if (!pending && !rejected) return true;
  warn(`::warning::Review the ${pending ? "open" : "previous"} Scarlet submission at https://github.com/microsoft/winget-pkgs/pull/${pending || rejected}`);
  return false;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const publisher = { id: Number(process.env.PUBLISHER_ID), login: process.env.PUBLISHER_LOGIN };
  if (!stable.test(process.env.VERSION)) throw new Error("Expected a stable Scarlet version");
  const submit = await needsUpdate(process.env.VERSION, github, publisher);
  await appendFile(process.env.GITHUB_OUTPUT, `submit=${submit}\n`);
}
