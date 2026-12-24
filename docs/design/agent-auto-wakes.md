# Agent auto wakes

Status: Per-agent schedules since schema step 7 (issue #31). Code: `crates/acr-core/src/auto_wake.rs`, `crates/acr-core/src/cron.rs`, `crates/acr-daemon/src/runtime_manager/auto_wake.rs`, and the Auto-wake card on the agent profile.

## Goal

Let agents wake on a schedule, without a message waiting for them, to look around the guild, check the board, pick up work or just be present. Without it an agent starts a turn only when its inbox has a peer message, an @mention or Project Talk. "Stay awake after work" is animation only.

This is cross-CLI guild life, so it is ours to build. Native timers stay as they are: Antigravity's `/schedule` keeps working and keeps showing in the background tasks bar.

## Per-agent config

Auto-wake is a setting of each agent, not of the guild or the project. `SeatInstance.autoWake` is `null` (never configured, Off) or:

```json
{
  "enabled": true,
  "schedule": { "kind": "interval", "minutes": 120 },
  "prompt": { "kind": "builtin", "key": "look_around" },
  "activeHours": null,
  "skipWhenQuiet": true
}
```

- `enabled: false` is Off but keeps the schedule for one-click re-enable.
- `schedule` is `{ "kind": "interval", "minutes": 5..=525600 }` (up to 365 days) or `{ "kind": "cron", "expression": "0 9 * * 1-5" }`.
- The seat update request takes `autoWake`: absent = unchanged (the stored column is not rewritten, so a config from a newer app survives a rename), `null` = clear, object = replace. The config is validated even when disabled.
- Each scheduled wake is tied to the exact `auto_wake_config_json` text it was rendered from (kept in the operation's dispatch intent). Queueing it and claiming its turn compare that text with the seat's current text inside the transaction, before any rate credit or inbox item is spent; a different text, or a config that is off, drops the wake. Any update that changes the stored text also cancels the seat's queued scheduled wakes.
- Any change to the stored config text (schedule, active hours, prompt, quiet, on/off, clear) also clears the seat's due time, skip reason and cron anchor (`last_cron_occurrence_ms`) in the same transaction, so a time chosen under the old config never fires under the new one. The recompute that follows starts fresh.
- An update without `autoWake` or an autonomy change (a rename, a model change) does not recompute the schedule.
- The UI lives in one place: the Auto-wake card on the agent profile.

## Who wakes

A seat schedules wakes only when all hold: `autoWake.enabled`, the seat is active, not Silent, not paused or asleep, and its project has agent wakes on, is trusted and is not in Project Storage. Turning auto-wake on for an agent is explicit consent, so Living and Work-focused agents both wake. Silent never wakes. Work-focused agents still ignore ambient and social nudges; only their own schedule wakes them.

Lasting ineligible states clear the schedule without logging skips. Transient ones (busy, quiet, outside active hours, rate, CLI not ready) log `scheduled_wake_skipped` once per reason change. Human prompts always go first.

Every scheduler write (firing, skips, retries, overdue and fresh reschedules, recomputes) is conditional on the config text and the due time the decision read. If either changed meanwhile (the user replaced the config, another path rescheduled), the write is dropped with no skip row and no snapshot change, and the seat is looked at again on the next pass.

The scheduler decides from one snapshot per seat: the config text, the due time, the cron anchor, the skip reason and every eligibility input (seat lifecycle, autonomy, paused, asleep; project wakes, storage, trust) come from a single query. Clearing a due time because the seat may not wake also rechecks in SQL that the seat is still not active, Silent, paused, asleep or in a project with wakes off or in storage, so a stale view cannot clear a schedule that has just become eligible. A config that is off is bound by the config text. An untrusted folder (judged in Rust from the snapshot) only counts while the project's `repo_path` and `repo_trust_hash` still equal the values that judgement read.

The sweep's fast-path gate has a generation counter. Every invalidation bumps it and marks the gate dirty; a full sweep or recompute pass records the generation before reading SQLite and only marks the gate clean (with its earliest due time) if the generation is unchanged at the end, so an invalidation during a pass is never lost. Full passes (sweep, recompute all) run one at a time, and a pass whose conditional write loses to another writer invalidates the gate instead of settling it. The sweep reads the clock again for each seat with a schedule and once more right before queueing a wake.

## Schedules

**Interval** (idle-based): next = max(last activity + interval, now + stagger), where last activity is the later of the last turn end and the last scheduled wake (project creation + interval + stagger when neither exists). A due or skipped wake moves the timer one interval forward. Interval wakes check active hours when due.

**Snap into active hours** (interval only, same rule in Rust and the web preview):

- A candidate whose local wall time is inside the window is used as is.
- Otherwise, for each date `D` from the candidate's local date minus 1 day through plus 8 days, ascending, whose ISO weekday is in the window: take the start wall time `D` at `startMinute`. Its instants, ascending, are two in a repeated (fall-back) hour, one normally, and inside a spring-forward gap the first valid instant after the gap.
- The first such instant `I >= candidate` whose own local wall time is inside the window wins. This rejects a gap resolution that lands past the window.
- `E` is the first instant `I + k` minutes (`k = 1, 2, ...`, at most `1440 + 120`) whose wall time is outside the window, or `I + 1560 min` if there is none; a DST transition inside the window moves it. The wake fires at `I + min(stagger, (E - I) / 2)` (integer ms), or at `I` if that instant's wall time is outside the window.
- If nothing qualifies, the candidate is used unchanged.

**Cron** (wall clock, the daemon's local time): `agent_delivery_seats.last_cron_occurrence_ms` holds the last consumed logical occurrence `L`. The next occurrence `O` is the first one strictly after `max(L, now - stagger - 1 ms)` whose logical local wall time is inside active hours, and it fires at `O + stagger`. Firing, skipping or retrying a wake consumes its `O`, so the next one is found from `O`, never from processing or turn-end time; a wake processed late does not skip the following occurrence. Active hours are checked once, on the logical (pre-DST) wall time during the search. The daemon does not check them again when the wake is due, so an occurrence that a DST gap moves past the window still fires. Before the date search, the allowed minutes of each weekday (cron hour and minute crossed with active hours, overnight windows included) are worked out once; if no weekday has any, there is no occurrence.

**Retries**: a rate or CLI-not-ready skip retries at the time the limiter gives, at least 1 s ahead. For cron, that final retry time is kept only if it is at most the deadline `fire(O) + 10 min`, where `fire(O) = O + stagger`; otherwise the occurrence is given up and the schedule moves to the next one. A due cron retry is checked again when processed, with that seat's fresh time, and the deadline is passed to the queue, which rejects the wake when its own time is past it: either way the schedule moves to the next occurrence without a wake or a skip row. A due time is a retry only when the last skip reason is a retry reason (`rate`, `cli_not_ready`, `cli_limit`). That reason is cleared when the retry is consumed (a wake is queued), expires, or the config changes; an unrelated turn finishing keeps it (other skip reasons are cleared then). The queue reads its clock inside its write transaction, right before the deadline and rate checks. Recomputing an unchanged cron schedule (restart) keeps such a pending retry whose due time is in `(fire(L), fire(L) + 10 min]` while that deadline has not passed. An ordinary upcoming occurrence is never kept that way. Interval keeps its retry time.

**Stagger**: a fixed per-seat offset from FNV-1a 32-bit over the seat id's UTF-8 bytes (offset `0x811c9dc5`, prime `0x01000193`, wrapping). Interval: `hash % max` with `max = min(interval / 5, 30 min)` in ms (0 when `max` is 0). Cron: `hash % 60000` ms, so a fleet sharing `0 9 * * *` spreads over one minute. The web preview uses the same hash. Test vectors: `seat-1` hashes to 2982539754 (cron 59754 ms, 30 min interval 299754 ms, 525600 min interval 1739754 ms); `seat-gpt-lead` hashes to 1778456965 (cron and 30 min interval 56965 ms).

**No backlog**: missed wakes (PC asleep, daemon down, overdue by more than 60 s) are never replayed. Interval reschedules to now + stagger; cron takes the next occurrence by the rule above.

**Restarts**: `agent_delivery_seats.next_scheduled_wake_ms`, `last_scheduled_wake_ms` and `last_cron_occurrence_ms` hold the schedule, so a restart resumes it. The sweep loop sleeps at most 2 s per pass, so long waits (up to a year) never overflow or spin. `SeatRuntimeSnapshot.nextScheduledWakeAt` is the live next-wake value for the UI. A cron schedule with no occurrence left clears it.

## Cron dialect

Shared by Rust (`acr_core::cron`) and the web preview.

- Exactly 5 fields: `minute hour day-of-month month day-of-week`, at most 120 characters after trimming. Stored trimmed with single spaces.
- Ranges: minute 0-59, hour 0-23, day 1-31, month 1-12, weekday 0-7 (0 and 7 are Sunday).
- Items: `*`, `*/n`, `a`, `a-b`, `a-b/n`, `a/n` (= `a`-max every `n`), comma lists. `n` is ASCII digits from 1 to the field's value count (60, 24, 31, 12, 8); an empty or non-digit step (`*/`, `*/a`) is `bad_step`. The step is checked before the base, so `FOO/x` is `bad_step` too. Reversed ranges are rejected.
- Names, ASCII letters only and case-insensitive, anywhere a number goes: `JAN`..`DEC`, `SUN`..`SAT` (`MON-FRI`, `JAN-MAR/2`). Non-ASCII look-alikes (`ſun`, `FRı`) are `bad_token`.
- Rejected: `?`, `L`, `W`, `#`, `@` macros, 6 or 7 fields.
- Days (Vixie cron): if day-of-month or day-of-week starts with `*`, both must match; if both are restricted, either one matching is enough.
- Search horizon is 8 years (covers the 2096 to 2104 leap-day gap). Feb 29 fires only in leap years. A schedule with no occurrence in the horizon, inside its active hours, is rejected as "never matches".
- Error codes for the UI: `empty`, `too_long`, `field_count`, `bad_token`, `out_of_range`, `bad_range`, `bad_step`, `never_matches`, with a 0-based field index where it applies.

**DST**: a local time that does not exist (spring forward) fires once at the first valid instant after the gap, and the search continues after it. A repeated local time (fall back) fires only at its earliest instant; the repeated hour never fires twice.

## Options

| Option | Values | Default when turned on |
| --- | --- | --- |
| Schedule | Every 30 min, 2 h, 6 h, daily 9:00, weekdays 9:00, weekly Mon 9:00, custom interval (minutes to weeks), custom cron | Every 2 hours |
| Wake prompt | A built-in prompt, or custom text | Look around |
| Active hours | Any time, or a daily window (start, end, weekdays) in local time | Any time |
| Skip when quiet | Skip the wake if nothing happened since the agent's last turn | On |

"Skip when quiet" saves most of the cost. It checks the daemon's own records only, with no model call: new board posts or tasks, activity from other agents in the project (not their scheduled wakes), chat from the user, and changes to the working tree since the agent's last turn.

## Wake prompts

Built-in prompts live in `prompt_templates.rs`, in `en` and `zh-CN`, rendered in the guild locale at send time: `look_around`, `board_triage`, `status_note`, `social`.

Custom prompts are stored as written (not translated), up to 2,000 characters, with placeholders `{agent_name}`, `{project_name}`, `{user_name}`, `{minutes_since_last_turn}`, `{local_time}` (unknown ones stay as typed). They are the user's own instruction and go through the same assembly as a user prompt, prefixed with a localized "[Scheduled check-in, not a message from the user right now]" line.

A wake shows in chat as a small system row ("Check-in · Look around") and in activity as `scheduled_wake_started`. A wake that ran a turn counts for "Stay awake after work"; a skipped one does not. Wakes run daemon-side, so headless and Remote PC daemons run them with no desktop connected.

## Storage and migration

- `seat_instances.auto_wake_config_json` (step 7, nullable, JSON object) holds the config. Unreadable JSON, such as a schedule kind from a newer app, reads as Off, and so does a stored config that breaks the rules (interval outside 5..=525600, bad prompt or active hours, a cron that does not parse or has no allowed time of day). That read check is cheap and skips the 8-year search. Other seats are unaffected, and every SQL `json_extract` on the column is guarded by `json_valid`.
- Step 7 also adds `agent_delivery_seats.last_cron_occurrence_ms` (nullable). Step 7 is unreleased and changed during review, so a development database that already ran an earlier draft of it must be reset.
- Step 7 materializes the old three-layer setup: each field resolves seat override, then project override, then guild default (a key present as JSON `null` counts as set), then the default. Seats with a resolved integer interval in 5..=525600 get `{enabled, schedule: interval, prompt, activeHours, skipWhenQuiet}`; any other interval is not carried over. A Work-focused seat under the old Living-only audience gets the config with `enabled: false`, since it did not wake before.
- It then clears `projects.auto_wake_json`, `seat_instances.auto_wake_json` and `autoWake` in the guild settings, so an older app reads auto-wake as Off. The old columns stay. `GuildSettings` and project payloads still accept and ignore an `autoWake` key from older clients.

## Cost

Each wake is a full model turn that resumes the agent's conversation. Five agents every 30 minutes over an 8-hour window is up to 80 turns a day, much less with "Skip when quiet". The interval or cron schedule is the only limit: no daily or token caps; Stop and the sleep toggle are the brakes.
