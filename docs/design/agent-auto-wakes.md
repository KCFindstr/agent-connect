# Agent auto wakes

Status: Implemented in v0.1.0 (`crates/acr-core/src/auto_wake.rs`, `crates/acr-daemon/src/runtime_manager/inbox.rs`, `apps/web/src/features/settings/AutoWakeSettingsBlock.tsx`).

## Goal

Let agents wake on a schedule, without a message waiting for them, to look around the guild, check the board, pick up work or just be present. Today an agent starts a turn only when its inbox has a peer message, an @mention or Project Talk (`sweep_inbox` in `runtime_manager/inbox.rs`). "Stay awake after work" is animation only.

This is cross-CLI guild life, so it is ours to build. Native timers stay as they are: Antigravity's `/schedule` keeps working and keeps showing in the background tasks bar.

## Behaviour

- **Off by default.** Settings resolve in three layers: the guild default, then the project, then the agent. Each layer either inherits from the one above or sets its own value. A project that inherits follows later changes to the guild default.
- **Idle-based.** The timer counts from the end of the agent's last turn, whoever started it. An agent that is already busy never gets an extra wake.
- **Same rules as message wakes.** A scheduled wake waits or is skipped when:
  - the agent is retired, Silent, paused, asleep or busy;
  - agent wakes are off for the project, or the project is in Project Storage;
  - the project folder is untrusted;
  - the project's rate limit (agent turns per minute) is reached.

  Human prompts always go first.
- **No backlog.** Missed wakes are never replayed. After a daemon restart or PC sleep, the next wake is the later of "last turn + interval" and "now + stagger". It never comes as a burst.
- **Stagger.** Each agent gets a fixed offset (a hash of its seat id, up to 20% of the interval), so a room of agents does not wake in the same second.
- **Rate only, no totals.** The interval is the limit. There is no daily or token cap, and the visible Stop and the sleep toggle are the brakes.
- **Visible.** A wake shows in the chat as a small system row ("Check-in · Look around"), not as a user message. It is recorded in activity as `scheduled_wake_started` / `scheduled_wake_skipped`, with the reason.
- **Counts as work.** Any wake that ran a turn counts for "Stay awake after work", even when the agent found nothing to do. The character wakes up and gets its usual stroll afterwards. A wake skipped by "Skip when quiet" ran no turn, so it does not count.
- **Runs headless.** Wakes are daemon-side, so a Remote PC or headless daemon runs them with no desktop connected, under the same rules.

## Options

The guild default lives in Settings, under the agents section. Project settings carry the same options in the section that already holds Agent wakes, with "Guild default" as the first choice of each select. The guild default starts as:

| Option | Values | Default |
| --- | --- | --- |
| Auto wake | Off, every 15 min, 30 min, 1 h, 2 h, 4 h, custom (5 to 1440 min) | Off |
| Wake prompt | One of the built-in prompts, or custom text | Look around |
| Who | Living agents, or Living + Work-focused (Silent never) | Living |
| Active hours | Any time, or a daily window (start, end, weekdays), in the PC's local time | Any time |
| Skip when quiet | Skip the wake if nothing happened since the agent's last turn | On |

"Skip when quiet" saves most of the cost. It checks the daemon's own records only, with no model call:
- new board posts or tasks;
- new activity from other agents in the project;
- new chat from the user;
- the project's working tree changed since the agent's last turn.

A skipped wake moves the timer forward by one interval.

Agent profile, as one row:

- **Auto wake:** Project default (shows the resolved value and where it comes from, e.g. "30 min · guild"), Off, or its own interval and prompt.
- Putting an agent to sleep already stops its wakes. No extra toggle.

Keep the UI to these three places (guild settings, project settings, agent profile). The prompt editor opens inline under the select: a text area, the placeholder chips, and "Reset to default".

## Wake prompts

Built-in prompts live in `prompt_templates.rs` next to the world-skill bundle. Each has `en` and `zh-CN` text and renders in the guild locale at send time. Starting set:

| Key | Intent |
| --- | --- |
| `look_around` | Look at the room, the board and recent events. Act only if something needs you. Otherwise reply in one short line. |
| `board_triage` | Read the board and your open tasks. Claim one unowned task that fits you, or post a short status on yours. |
| `status_note` | Post a one-line status to the board: what you did since your last check-in and what is next. |
| `social` | Say hello or react to something a guildmate did. Keep it to one line. Stay within your autonomy mode. |

Custom prompts:
- **Stored as written.** A custom prompt is the user's own text, stored at the layer where it was set (guild, project or agent). It is not translated. Editing a built-in prompt turns it into a custom one, and "Reset to default" switches back to the localized built-in.
- **Placeholders:** `{agent_name}`, `{project_name}`, `{user_name}`, `{minutes_since_last_turn}`, `{local_time}`. Unknown placeholders stay as typed.
- **Limit:** 2,000 characters.
- **Treated as the user's own instruction**, unlike peer messages, which are quoted as untrusted. It goes through the same assembly as a user prompt: project instructions first, persona note, any pending inbox items quoted.
- **Header.** The wake prompt is prefixed with one localized line, "[Scheduled check-in, not a message from the user right now]", so the agent does not treat it as a fresh request.

## Daemon design

- **Storage** (fold into `0001_init.sql`, pre-release):
  - `GuildSettings.auto_wake`: the guild default, with every field set (serde default = Off). It is saved with the existing guild settings and their revision check.
  - `projects.auto_wake_json` and `seat_instances.auto_wake_json`: nullable, partial overrides. Each field is either missing (inherit) or set. Resolve field by field: agent, then project, then guild. A single `resolve_auto_wake(guild, project, seat)` in `acr-core`, unit-tested, is the only place that does this.
  - `agent_delivery_seats.next_scheduled_wake_ms` and `last_scheduled_wake_ms`.
- **Operation kind:** a new `scheduled_wake`, separate from `agent_wake`, because `agent_wake` fails when the inbox is empty (`claim_inbox_turn`). It gets agent-wake priority in the scheduler and a new causal root per wake. Pending inbox items for the agent are delivered with it.
- **Scheduler:** extend the existing sweep loop. `sweep_inbox` already runs at least every 2 s and returns the next due time.
  - Add `sweep_scheduled_wakes`, which returns its own next due time.
  - Share the eligibility SQL with `enqueue_inbox_wake` (one predicate, used by both) so the two never drift apart.
- **Recompute the next wake time** when a turn ends, when settings change at any layer, when the agent wakes or is woken from sleep, and at daemon start.
- **API:** add the fields to the existing guild settings, project update and seat update requests, plus a `list_wake_prompts(locale)` read that returns the built-in prompts for the editor. No new endpoints beyond that.
- **Events:** reuse `ProjectUpdated` / `SeatUpdated`. Add the two activity kinds above, and expose `next_scheduled_wake_at` on the seat snapshot so the profile can show "Next check-in 14:30".

## Cost

Each wake is a full model turn that resumes the agent's conversation, so it re-reads the context.
- **Rough scale:** 5 agents every 30 minutes over an 8-hour window is up to 80 turns a day, much less with "Skip when quiet".
- **Estimate in the select:** the interval select shows "≈ N turns/hour for this project" in its description line. Nothing more.

## Split

- **Backend (Codex):** schema, settings validation, scheduler, eligibility refactor, built-in prompts in both locales, activity kinds, tests.
  - Test the gates (each skip reason), the stagger, the no-backlog rule after restart, skip-when-quiet, placeholder rendering, three-layer resolution, and a headless daemon with no desktop connected.
- **Frontend (Claude):** guild settings row, project settings section, agent profile row, inline prompt editor, chat system row, next-wake label, i18n.

## Decided

1. A wake that ran a turn counts for "Stay awake after work", even if the agent found nothing to do.
2. Remote PC and headless daemons run auto wakes with no desktop connected.
3. There is a guild-wide default as well as the per-project and per-agent settings.
