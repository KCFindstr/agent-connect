---
description: Write rules for SQLite, the main tables and their relations, schema steps, and compatibility with older versions.
---

# Database and schema steps

All state is in one SQLite file: `~/.agent-connect/guild.sqlite`. The code is in `crates/acr-core/src/sqlite/`, one file for each area.

## Write rules

- **One writer.** The daemon locks `.lock` in the same folder when it starts. `acr doctor --checkpoint` and an offline layout import need this lock too.
- **WAL mode** with `synchronous = FULL` and foreign keys. A power cut does not damage what was committed.
- **Writes that belong together are in one transaction.** For example, a furniture purchase takes the coins, records the owner and places the furniture. Either all of it happens, or nothing.
- **Times are saved twice**: as RFC 3339 text for people, and as a `*_ms` integer for sorting.

## Main tables

```mermaid
erDiagram
  direction LR
  projects ||--o{ seat_instances : "agents"
  projects ||--o{ town_objects : "desks, furniture"
  projects ||--o{ whiteboard_posts : "posts"
  projects ||--o{ whiteboard_tasks : "tasks"
  projects ||--o{ whiteboard_artifacts : "artifacts"
```

```mermaid
erDiagram
  direction LR
  seat_instances ||--o{ operations : "runs"
  operations ||--o{ turn_file_changes : "changed files"
  causal_roots ||--o{ operations : "one chain"
  seat_instances ||--o{ harness_sessions : "connects"
  harness_sessions ||--o{ approvals : "asks"
  seat_instances ||--o{ chat_entries : "chat"
  seat_instances ||--o{ agent_inbox : "receives"
  seat_instances ||--o{ btw_chats : "side chats"
```

| Area | Tables |
| :--- | :--- |
| Guildhouse | `town_tiles`, `town_objects`, `town_walls`, `build_undo_log` |
| Projects and agents | `projects`, `seat_instances`, `agent_presets`, `seat_personas`, `custom_personas` |
| Execution | `operations`, `harness_sessions`, `approvals`, `approval_decisions`, `causal_roots` |
| Chat | `chat_entries`, `prompt_attachments`, `turn_file_changes`, `btw_chats`, `btw_entries` |
| Teamwork | `agent_inbox`, `agent_mailbox_items`, `whiteboard_posts`, `whiteboard_tasks`, `whiteboard_artifacts`, `project_actions` |
| Workspace | `managed_worktrees`, `worktree_bindings`, `workspace_trust_files` |
| Usage | `account_quotas`, `quota_history`, `usage_samples`, `session_context_metrics`, `quota_resumes` |
| Coins | `coin_accounts`, `coin_entries`, `coin_mint_tray`, `furniture_ownership`, `treats`, `arcade_scores` |
| Remote | `device_grants`, `companion_sessions` |
| Other | `activity_log`, `room_events`, `daemon_meta`, `schema_migrations` |

There are three kinds of usage. Do not mix them:

- `account_quotas`: what the provider reports for the account, for example what is left of the 5-hour window;
- `usage_samples`: Tokens and costs of each turn;
- `session_context_metrics`: how full the context of the current session is.

## Add a schema step

A change to the structure is a new numbered step in `MIGRATIONS` (`crates/acr-core/src/sqlite/mod.rs`). **Never change `0001_init.sql` or a step that was released.** The databases of users already ran them.

```rust
MigrationStep {
    version: 17,
    name: "0017_example",
    sql: include_str!("../../migrations/0017_example.sql"),
    min_app_version: "0.2.0", // For additions, keep the value of the step before
},
```

```mermaid
flowchart TD
  change[The structure must change] --> add{{Only new tables, indexes,<br/>or columns that may be empty?}}
  add -- Yes --> safe[Additive step<br/>Keep min_app_version]
  add -- No --> can{{Can it become an addition?}}
  can -- Yes --> safe
  can -- No --> breaking[Breaking step<br/>Set min_app_version to the version that has it]
```

| Additions | Breaking changes |
| :--- | :--- |
| New tables, new normal indexes | Renaming or deleting tables and columns |
| Columns that may be empty or have a default | Required columns without a default |
| | Unique indexes or triggers on existing tables |
| | A new meaning for existing values |

Steps:

1. Add the SQL file, and an entry at the end of `MIGRATIONS`.
2. Update the Rust code that reads and writes it. Older versions do not fill new columns, so reading must accept empty values.
3. Run `cargo test -p acr-core --features sqlite`. `compat_tests` checks that released steps did not change, and that breaking steps raise `min_app_version`.
4. No test can find a new meaning for existing values. Say it in the pull request.

## What happens when the database opens

```mermaid
flowchart TD
  open[Open the database] --> min{{Is min_app_version<br/>above this app?}}
  min -- Yes --> refuse[Refuse, change nothing]
  min -- No --> newer{{Is the schema newer<br/>than this app?}}
  newer -- Yes --> asis[Use it, run no steps]
  newer -- No --> steps{{Are there steps to run?}}
  steps -- No --> ready[Use it]
  steps -- Yes --> backup[Back up the database] --> run[Run each step] --> ready
```

## Steps so far

The current schema version is 16.

| Version | Content | Oldest app version |
| ---: | :--- | :--- |
| 1 to 4 | First structure, indexes, walls, looks | 0.1.0 |
| 5 | Grok | 0.1.2 |
| 6 to 9 | Coins, schedules per agent, mailbox, source of posts | 0.1.3 |
| 10 to 16 | Guildhouse events, waiting for limits, artifact versions, Worktree branches, side chats, CLI policy versions | 0.2.0 |
