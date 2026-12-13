# Telemetry

Scarlet reports anonymous product usage so we can see which parts of the editor are used and where requests fail. The engine (`apps/server`) collects it. The interface reports setup progress, playback of an edit, explicit edit decisions and export actions to the engine. Only the engine sends events to PostHog.

Packaged releases send these events to the Scarlet project in PostHog US Cloud. Source builds report only when you supply a PostHog project token, and their events say `channel: dev`.

## Turning it off

In **Settings → About**, turn off **Send usage reports**. Scarlet saves this preference with the library and applies it immediately. Turning it off discards queued events, cancels sends in progress and retires the installation ID, even if the old file cannot be removed. Problem reports sent while reporting is off use only their own report reference. Turning it back on starts collecting new events under a new ID.

To disable reporting before the first launch, set `SCARLET_TELEMETRY_ENABLED=false` in the engine environment. `0`, `no` and `off` work too. This overrides the saved preference, prevents creation of the telemetry ID on a fresh installation and retires one left by an earlier launch. The desktop app passes its own environment to the engine, and on macOS an app opened from the Dock or Finder doesn't see variables set in a shell profile: use `launchctl setenv SCARLET_TELEMETRY_ENABLED false` and restart Scarlet. Each library keeps its own preference, so a separate library or review app starts with reporting on.

## The agent tools' own telemetry

Claude Code, Codex and Gemini each report usage to their makers by default. Scarlet always turns that off for every copy it starts, whatever the setting above: Claude Code gets `DISABLE_TELEMETRY=1` and `DISABLE_ERROR_REPORTING=1`, Codex `analytics.enabled=false`, and Gemini `--disable-telemetry`, including when signing in. Runs through Ollama, LM Studio, OpenRouter or a custom endpoint also turn off Claude Code's other background traffic. The headless Chrome Scarlet renders graphics with runs with crash reporting, pings, metrics and background networking off, in a fresh profile each time. The bundled speech model runs offline with Hugging Face telemetry off.

Some requests aren't usage reports and don't depend on the setting: checking GitHub for a Scarlet update, checking for new versions of the agent tools, the model price list, and downloading transcription models or FFmpeg when asked.

## What is sent

| Event | When | Properties |
| --- | --- | --- |
| `server.boot.heartbeat` | The engine starts | `projectCount` |
| `onboarding.progress` | A step in first-time setup or the move from the sample to the editor's own footage | `step` (listed below) |
| `feature.used` | A listed request succeeds | `feature` |
| `task.requested` | A request is queued | `kind`, `agent`, `fast` |
| `task.finished` | A request is done, failed or cancelled | `kind`, `agent`, `state`, `changeCount`, `interrupted`, `durationMs` (omitted if a queued transcription ended before starting), `failureReason` (failed only; clean pauses, project deletes and quits are reported as `cancelled` with `interrupted: true`) |
| `edit.reviewed` | An editor explicitly keeps or rejects an applied edit, or successfully submits a revision request about it | `decision` (keep, revise, undo), `editId` |
| `edit.previewed` | The working cut plays continuously after a completed editing request with changes | None |
| `export.opened` | Export opens without a file export or upload already in progress | None |
| `export.dismissed` | The editor closes that sheet without submitting an export | `route` selected at close |
| `export.destination_cancelled` | The editor cancels the system Save dialog | `route` |
| `export.started` | A file destination is confirmed and the edit is still current, or a valid upload is submitted | `route` |
| `export.saved` | The desktop app confirms the export file or folder was saved | `route` |
| `export.save_failed` | The file or folder save phase ends in an error after retries | `route` |
| `render.finished` | A video export (default or custom) is done, failed or cancelled | `kind`, `state`, `quality`, `failureReason` (failed only) |
| `export.finished` | An export succeeds: a rendered video, a handoff folder, a timeline, captions or a YouTube upload | `route` (render, handoff, otio, srt, vtt, youtube), `firstExport` |
| `youtube.upload_finished` | A YouTube upload is done, failed or cancelled | `state`, `visibility` (public, unlisted, private), `reusedRender`, `failureCode` (failed only: the engine's own code, such as `youtube_quota_exceeded`) |
| `media.added` | A file is added to a project and Scarlet has read its length | `kind` (video, audio, image, graphic), `durationBucket` (video and audio only), `addedBy` (editor, scarlet) |

Every event also carries its capture time, a random UUID for delivery deduplication, `installId`, `platform`, `arch`, `scarletVersion` and `channel`. The installation ID is also the PostHog distinct ID.

`channel` is `release` only in a public package: the desktop app built for a release feed, whose engine reports with the key built into it. Everything else is `dev`: a source build, `pnpm desktop:dev`, a local-main or review package, and any engine given its own `SCARLET_POSTHOG_KEY`. `SCARLET_TELEMETRY_CHANNEL=dev` marks a public package as the team's own.

`failureReason` is one fixed category the engine reads off the failure on the installation. The failure's own words, paths and names never leave it.

| `failureReason` | Meaning |
| --- | --- |
| `agent_not_installed` | The agent's command-line tool couldn't be found or started |
| `agent_not_signed_in` | The agent's tool isn't signed in, or its sign-in or key was refused |
| `agent_incompatible` | The agent's tool refused the options or settings Scarlet starts it with, as an older or much newer version does |
| `rate_limited` | A usage limit, quota, credit balance or rate limit |
| `model_unavailable` | The chosen model doesn't exist or this account can't use it |
| `provider_error` | The model provider answered with a server error, timed out or was overloaded |
| `request_rejected` | The model provider refused the request as sent, such as a prompt too long or a picture too large |
| `tools_unavailable` | Scarlet's editing tools didn't start for the agent |
| `timeout` | The host stopped a run at its time limit or after it went silent |
| `interrupted` | Scarlet quit, paused or stopped the run before it finished |
| `crashed` | The agent's tool, a worker or ffmpeg exited without finishing |
| `check_incomplete` | A picture check finished without saving the requested frame's area |
| `transcription_model_missing` | No transcription runtime or model was available |
| `media_unreadable` | A recording couldn't be found, read or decoded |
| `file_access` | A file operation was blocked by a lock or denied access |
| `ffmpeg_error` | FFmpeg returned an ordinary error code while exporting |
| `out_of_disk` | The disk was full |
| `network` | A connection, DNS or TLS failure, including a stalled or interrupted model download |
| `other` | Anything else |

A dropped connection during transcription counts as a failed attempt even when Scarlet schedules a retry. It reports `network` or `provider_error` with `interrupted: true` while a retry is pending. Pausing, quitting and deleting a project still count as cancellations.

`render.finished` uses the categories that apply to an export: `out_of_disk`, `interrupted`, `media_unreadable`, `file_access`, `ffmpeg_error`, `crashed` and `other`.

`export.finished` is sent alongside `render.finished` and the `timeline.export_*` names of `feature.used`, which stay as they were. `firstExport` is `true` for the first export this installation reports and `false` after it. The engine then writes an empty `telemetry-exported` file next to `telemetry-id`. An export the library finished before that file existed, by an earlier release or while reports were off, also makes later exports not the first. Exports made by Scarlet's agents count too.

`durationBucket` is `lt_1m`, `1_10m`, `10_30m`, `30_60m` or `gt_60m`. The exact length, the file's name and its path are not sent. `addedBy` is `scarlet` for footage, pictures and graphics an agent added.

`feature` is one of a fixed list of names such as `project.create` or `change.approve`. The list is in `packages/shared/src/telemetry.ts`. It covers things an editor or an agent chose to do. Polling, host housekeeping and agent tooling are not counted. A test in `apps/server/src/telemetry/featureUsage.test.ts` fails when a new request that changes something is neither counted nor listed as left out on purpose.

`task.requested` also counts transcriptions the engine starts on its own (`agent` is `api`) and runs that resume an earlier request.

An explicit Keep is counted once when it marks that version as reviewed. Revise includes typed or spoken requests submitted about an applied edit. Undo means the editor rejected the edit (Reject edit, or X) and Scarlet put it back or accepted the request to. A revision or reject request can still fail or be cancelled later. Opening Revise, discarding a draft, leaving an edit alone, approving a proposed cut and automatic retries do not produce review decisions.

The engine generates `editId` using HMAC-SHA-256 with the original local edit reference as input. Its private key comes from a random ID on this computer and changes when you turn reporting off and back on. The same edit then gets a different code, just as it would on another installation. The dashboard uses the most recent reported choice per reviewed edit in the reporting period. Edits without a decision are outside that denominator.

## Measuring setup and export drop-off

Use distinct installations on `channel=release` and versions that report these events. Allow each installation the same follow-up time, such as 24 hours after its first observed startup with no projects. Count an installation once at each step, in timestamp order. This measures observed behavior across projects. An installation can reopen a sheet, try several destinations, or finish a different project. On linked computers, setup, preview and export actions follow the local library’s reporting preference. The engine doing the editing or rendering can report its own work under a different installation.

- For setup, `onboarding.progress` reports only `shown`, `sample`, `look_around`, `sign_in_started`, `install_started`, `needs_node`, `install_failed`, `sign_in_waiting`, `sign_in_failed`, `signed_in`, `cancelled`, `video_tools_missing`, `video_tools_install_started`, `video_tools_installed`, `video_tools_install_failed`, `sample_import_clicked`, `sample_import_cancelled` or `sample_import_failed`. Check for `media.added` with `addedBy=editor` after the sample. The bundled sample footage bypasses import.
- `shown` refers to the sign-in screen in an empty library. `sign_in_waiting` means the local sign-in process started. `signed_in` requires that same process to finish successfully, even if the editor has opened the sample in the meantime. An account already configured at startup skips these steps.
- Start the editing cohort at `task.finished` with `kind` in `edit`, `note` or `revise`, `state=done` and `changeCount>0`. Compare the share that subsequently plays the working cut, requests a revision (`edit.reviewed` with `decision=revise`), or opens Export. These paths can overlap. A change can still be pending review.
- Playback requires five seconds of continuous timeline progress, or 80% of a shorter cut if that comes first. A seek, pause or stall resets progress. Raw files, drafts and the sample's prebuilt request are excluded. Each workspace visit reports at most one preview per latest completed request. No playback positions or request IDs are sent.
- After `export.opened`, look separately for dismissal, Save dialog cancellation and `export.started`. A person can cancel and retry. Closing the app can leave no dismissal event. A resumed job does not count as another start.
- Use `export.finished` with `route=render` for successful video renders. This includes both default (`kind=full`) and custom (`kind=export`) video exports. Use `render.finished` for their failures and cancellations. A completed render may still fail to save. Compare `export.saved` and `export.save_failed` for desktop file delivery. Use `youtube.upload_finished` for upload outcomes. Count by route and avoid adding the same success across event types.

## What is never sent

- Media, frames, audio or transcripts
- File paths, project names or skill names
- Prompts, instructions, notes, messages, summaries or error text
- Model names
- The raw IDs of projects, tasks, changes, media or hosts, edit titles, revision text or timeline positions
- Anything about the account or the machine beyond the operating system and processor type

The ingest host sees the source IP when it receives a request. Scarlet disables GeoIP enrichment on each event.

## Problem reports

Scarlet sends a problem report only when the editor asks, even if usage reporting is turned off or the engine has stopped. **Report this problem** below an error sends it immediately. To describe a problem, press **⌘⇧B** on Mac or **Ctrl+Shift+B** on Windows and Linux. The workspace ⋯ menu, a prompt when progress stalls, the Mac Help menu and Settings › About also open the form. The form waits for **Send report**.

**Include diagnostic logs** starts checked for each report. Beside an error the checkbox reads **Include logs**. With it off, Scarlet omits the page, recent on-screen errors, system report, recent warnings, logs and installation ID. The report keeps the description, selected error, reference, timestamp, report ID, app version, channel, platform and processor architecture. Follow-up details use the same report ID and omit the installation ID too. A ZIP saved after a failed send then contains only `report.txt` with the redacted words, selected error, app version and platform.

The team uses a private process to open a [public GitHub issue](https://github.com/Forward-Future/scarlet/issues) for each new release report. The issue describes the symptoms in fresh words and can include the app version and operating system. If the details cannot be safely summarized, the issue simply asks the team to review the report privately. The original text, logs, report reference, device and project identifiers and follow-up notes stay private. Follow-up notes do not open duplicate issues.

Reports go to the same PostHog project and host as usage reports (`SCARLET_POSTHOG_KEY` and `SCARLET_POSTHOG_HOST` apply). With logs enabled, the `bug.reported` event includes the following fields.

| Property | What it is |
| --- | --- |
| `reference` | A short code the editor is shown, such as `3F2A-91BC` |
| `description` | What the editor wrote, up to 5,000 characters |
| `about` | The error on screen the report was opened from, up to 2,000 characters |
| `page` | The page's path and the names of its query parameters |
| `onScreen` | Up to five errors the window showed in the last 15 minutes, as the log records them |
| `system` | The system report from Export logs: version, OS, engine and agent status, desktop settings. For each assistant it says whether it is installed and signed in, how (subscription or API key), its plan, its version, any newer version Scarlet can update it to and how many models it lists, never the models' names, an address or a key |
| `recentProblems` | The newest 12 warning and error lines from the cleaned log |
| `log` | The newest 300 KB of the cleaned log, and `logTruncated` when older lines were left out |

Words the editor adds afterwards with **Add details** go as a `bug.details` event with the report's `reportId` and `reference` and their `description`, and nothing else beyond the fields every report has.

Scarlet includes `installId` on the initial report only when logs are included and the running engine confirms an active usage ID. If the engine is unavailable, the report still goes through with its own reference. Follow-up notes use only that reference and report ID. The log is the one Export logs saves, with the same allowlist of operations and fields, with keys and tokens removed. Everything in a report, the words and the page included, goes through that cleaning, and a home folder reads as `~`. The log names the computer's processor and graphics chips as their makers do, how much room the library's disk has, the FFmpeg build and the decoding and transcription settings in use, and says how busy the computer was beside something slow. For each imported file it gives the format (codec, profile, pixel format, size, frame rate, bitrate, length, sound codec and container), never its name or contents. Unlike usage reports, a problem report can carry the editor's own words, the error text on screen and the raw IDs in the log. It never carries media, frames, audio, transcripts, prompts or sign-ins. If it can't be sent, the editor can save the same report as a `.zip` in Downloads.

## Identity

On first use the engine writes a random id to `telemetry-id` in the Scarlet data folder, next to `scarlet.db`. It is not derived from the machine, the account or the library. Events carry a hashed `installId`. The original random value stays on the computer. After a change in reporting preference, Scarlet uses the saved preference revision to derive fresh installation and edit IDs. It also tries to delete the file when reporting is turned off. The empty `telemetry-exported` file beside it only records that this install has exported.

No person profile is created for an install.

## Delivery

Events wait in memory and go out in batches of 20 every 10 seconds to `<host>/batch/`. A batch that fails is sent again, unchanged, with a delay that doubles from 2 seconds to 5 minutes. It is dropped after 30 minutes of failing, or at once when the host rejects it (400, 401 or 413). While the host can't be reached the engine keeps the newest 1,000 events.

When the engine quits it waits up to one second for the last batch. Nothing is written to disk, so events that did not go out are lost.

## Settings

| Variable | Default | Meaning |
| --- | --- | --- |
| `SCARLET_TELEMETRY_ENABLED` | on | `false`, `0`, `no` or `off` turns telemetry off |
| `SCARLET_POSTHOG_KEY` | the key built into the release | The project events are sent to |
| `SCARLET_POSTHOG_HOST` | `https://us.i.posthog.com` | Any PostHog-compatible host |
| `SCARLET_TELEMETRY_FLUSH_BATCH_SIZE` | 20 | Events per request |
| `SCARLET_TELEMETRY_MAX_BUFFERED_EVENTS` | 1000 | Events kept while the host can't be reached |
| `SCARLET_TELEMETRY_CHANNEL` | unset | `dev` reports a public package under the `dev` channel |

The key built into a release is `DEFAULT_POSTHOG_KEY` in `apps/server/src/telemetry/config.ts`. Only the packaged `serve` command uses this default. The packaged smoke test and playback benchmarks turn reporting off.

The desktop app passes `SCARLET_RELEASE_CHANNEL` to its engine only when it was built for a release feed (the public packages from `desktop-build.yml` and `linux-desktop.yml`). Together with the built-in key, that makes the channel `release`.
