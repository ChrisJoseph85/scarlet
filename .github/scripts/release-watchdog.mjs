import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

export const WATCHDOG_MARKER = "<!-- scarlet-release-watchdog -->";
export const WATCHDOG_TITLE = "Release publish blocked on main";
// The workflow creates alerts with GITHUB_TOKEN. Issue titles and bodies are public and can be copied.
const actionsBotId = 41898282;

const defaultSleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const isRetryableStatus = status => status === 408 || status === 429 || (status >= 500 && status <= 599);

function github(repository, token, fetchImpl, { maxAttempts = 4, retryDelayMs = 1500, sleep = defaultSleep } = {}) {
  return async function request(path, { method = "GET", body, optional = false } = {}) {
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      let response;
      try {
        const headers = {
          Authorization: `Bearer ${token}`,
          Accept: "application/vnd.github+json",
          "X-GitHub-Api-Version": "2022-11-28",
        };
        if (body !== undefined) headers["Content-Type"] = "application/json";
        response = await fetchImpl(`https://api.github.com/repos/${repository}${path}`, {
          method,
          headers,
          body: body === undefined ? undefined : JSON.stringify(body),
          redirect: "error",
        });
      } catch (cause) {
        if (attempt === maxAttempts) throw cause;
        await sleep(Math.min(retryDelayMs * 2 ** (attempt - 1), 15_000));
        continue;
      }
      if (optional && response.status === 404) return null;
      if (response.ok) {
        if (response.status === 204 || response.status === 201 && path.endsWith("/rerun-failed-jobs")) return null;
        const text = await response.text();
        return text ? JSON.parse(text) : null;
      }
      const message = `GitHub ${method} ${path} returned ${response.status}: ${await response.text()}`;
      if (!isRetryableStatus(response.status) || attempt === maxAttempts) throw new Error(message);
      await sleep(Math.min(retryDelayMs * 2 ** (attempt - 1), 15_000));
    }
  };
}

async function findWatchdogIssue(request) {
  for (let page = 1; page <= 5; page++) {
    const issues = await request(`/issues?state=open&per_page=100&page=${page}`);
    const match = issues.find(issue => !issue.pull_request && issue.user?.id === actionsBotId &&
      typeof issue.body === "string" && issue.body.includes(WATCHDOG_MARKER));
    if (match) return match;
    if (issues.length < 100) return null;
  }
  return null;
}

function formatIssueBody({ run, failedJobs, latestRelease }) {
  const shortSha = String(run.head_sha ?? "").slice(0, 9);
  const lines = [
    WATCHDOG_MARKER,
    ...(Number.isInteger(run.run_number) ? [`<!-- desktop-run ${run.run_number} attempt ${run.run_attempt ?? 1} -->`] : []),
    `Automatic Desktop release publishing on \`main\` failed even after an automatic retry (attempt ${run.run_attempt ?? 1}).`,
    "",
    `- **Commit:** \`${shortSha}\` — ${run.display_title || "(no title)"}`,
    `- **Failed run:** ${run.html_url}`,
    `- **Latest published release:** ${latestRelease ? `[${latestRelease.tag_name}](${latestRelease.html_url})` : "none found"}`,
    "",
    "### Failing jobs",
  ];
  if (failedJobs.length) {
    for (const job of failedJobs) lines.push(`- [${job.name}](${job.html_url}) (${job.conclusion})`);
  } else {
    lines.push("- See the failed workflow run above for details.");
  }
  lines.push("", "This issue closes automatically as soon as a newer Desktop release succeeds on `main`.");
  return lines.join("\n") + "\n";
}

async function reportRecovery(request, run) {
  const issue = await findWatchdogIssue(request);
  if (!issue) return { action: "noop", reason: "healthy" };
  // A late success from an older retry can arrive after a different main run opened the alert.
  const failedId = issue.body.match(/^- \*\*Failed run:\*\* https:\/\/[^\s]+\/actions\/runs\/(\d+)\s*$/m)?.[1];
  const recorded = issue.body.match(/<!-- desktop-run (\d+) attempt (\d+) -->/);
  if (recorded) {
    const number = Number(recorded[1]), attempt = Number(recorded[2]);
    if (run.run_number < number || (run.run_number === number && (run.run_attempt ?? 1) < attempt))
      return { action: "noop", reason: "newer-alert" };
  } else if (failedId && failedId !== String(run.id)) {
    const failed = await request(`/actions/runs/${failedId}`, { optional: true });
    if (failed && run.run_number <= failed.run_number) return { action: "noop", reason: "newer-alert" };
  }
  const latestRelease = await request("/releases/latest", { optional: true });
  const releaseLine = latestRelease ? ` Latest live release: [${latestRelease.tag_name}](${latestRelease.html_url}).` : "";
  await request(`/issues/${issue.number}/comments`, {
    method: "POST",
    body: { body: `Desktop publishing recovered on \`main\` at \`${String(run.head_sha).slice(0, 9)}\` (${run.html_url}).${releaseLine}` },
  });
  await request(`/issues/${issue.number}`, { method: "PATCH", body: { state: "closed" } });
  return { action: "closed-issue", issueNumber: issue.number };
}

export async function handleDesktopWorkflowRun({
  repository,
  token,
  run,
  fetchImpl = fetch,
  retryDelayMs = 1500,
  sleep = defaultSleep,
}) {
  if (!repository || !token || !run) throw new Error("Expected repository, token, and workflow_run payload");
  if (run.event !== "push" || run.head_branch !== "main") {
    return { action: "noop", reason: "not-main-push" };
  }

  const request = github(repository, token, fetchImpl, { retryDelayMs, sleep });

  if (run.conclusion === "success") return reportRecovery(request, run);

  if (run.conclusion !== "failure" && run.conclusion !== "timed_out") {
    return { action: "noop", reason: "ignored-conclusion" };
  }

  const recent = await request("/actions/workflows/desktop.yml/runs?branch=main&event=push&per_page=10");
  const newerSucceeded = (recent?.workflow_runs ?? []).find(other => other.conclusion === "success" &&
    (other.run_number > run.run_number || (other.id === run.id && other.run_attempt > run.run_attempt)));
  if (newerSucceeded) {
    const recovery = await reportRecovery(request, newerSucceeded);
    return recovery.reason === "healthy" ? { action: "noop", reason: "newer-run-succeeded" } : recovery;
  }

  const mainRef = await request("/git/ref/heads/main");
  const mainSha = mainRef?.object?.sha;
  if (mainSha && mainSha !== run.head_sha) {
    return { action: "noop", reason: "superseded" };
  }

  const attempt = Number(run.run_attempt ?? 1);
  if (attempt <= 1) {
    await request(`/actions/runs/${run.id}/rerun-failed-jobs`, { method: "POST" });
    return { action: "rerun-failed-jobs", runId: run.id };
  }

  const jobsPayload = await request(`/actions/runs/${run.id}/jobs?per_page=100`);
  const failedJobs = (jobsPayload?.jobs ?? []).filter(job => job.conclusion === "failure" || job.conclusion === "timed_out");
  const latestRelease = await request("/releases/latest", { optional: true });
  const body = formatIssueBody({ run, failedJobs, latestRelease });
  const existing = await findWatchdogIssue(request);
  if (existing) {
    await request(`/issues/${existing.number}`, { method: "PATCH", body: { title: WATCHDOG_TITLE, body } });
    return { action: "updated-issue", issueNumber: existing.number };
  }
  const created = await request("/issues", { method: "POST", body: { title: WATCHDOG_TITLE, body } });
  return { action: "opened-issue", issueNumber: created.number };
}

export async function checkLatestMainDesktopRun({
  repository,
  token,
  fetchImpl = fetch,
  retryDelayMs = 1500,
  sleep = defaultSleep,
}) {
  const request = github(repository, token, fetchImpl, { retryDelayMs, sleep });
  const recent = await request("/actions/workflows/desktop.yml/runs?branch=main&event=push&per_page=5");
  const latest = (recent?.workflow_runs ?? [])[0];
  if (!latest) return { action: "noop", reason: "no-runs" };
  if (latest.status !== "completed") return { action: "noop", reason: "in-progress" };
  return handleDesktopWorkflowRun({ repository, token, run: latest, fetchImpl, retryDelayMs, sleep });
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const eventPath = process.env.GITHUB_EVENT_PATH;
    const event = eventPath ? JSON.parse(readFileSync(eventPath, "utf8")) : {};
    const result = event.workflow_run
      ? await handleDesktopWorkflowRun({
          repository: process.env.GITHUB_REPOSITORY,
          token: process.env.GH_TOKEN,
          run: event.workflow_run,
        })
      : await checkLatestMainDesktopRun({
          repository: process.env.GITHUB_REPOSITORY,
          token: process.env.GH_TOKEN,
        });
    console.log(JSON.stringify(result));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
