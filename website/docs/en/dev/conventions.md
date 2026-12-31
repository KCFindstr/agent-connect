---
description: Code style, types across languages, TypeScript and Rust style, interface texts and terms, and commit messages.
---

# Code and wording rules

## Code style

Let the code explain itself: exact names, short functions, precise types and a clear structure. Write few comments. Add a short one only for a constraint that the code cannot express, such as a quirk of an external tool.

## Types across languages

Rust is the source of the types, and `packages/shared-types` is kept equal by hand. When you change one side, change the other in the same commit.

| Structure | Rust | TypeScript |
| :--- | :--- | :--- |
| Field names | `#[serde(rename_all = "camelCase")]` | `seatId` |
| Enum values | `#[serde(rename_all = "snake_case")]` | `"auto_workspace"` |
| Error codes | `SCREAMING_SNAKE_CASE` | `"IDEMPOTENCY_CONFLICT"` |
| Tagged unions | `#[serde(tag = "kind")]` | A union with `kind` |
| Times | `DateTime<Utc>`, RFC 3339 | `string`. SQLite also has a `*_ms` integer for sorting. |
| Counts | `i64`, up to 2^53 - 1 | `number` |

## TypeScript

- No `any`, and no `as` on external data. Data from the network or IPC goes through a guard first, for example `apps/web/src/services/wireGuards.ts`.
- Derive types from the real source. Do not write a similar one by hand.

## Rust

- Return errors to the caller and do not swallow them. In the daemon, do not use an `unwrap` that can bring down the whole process.
- Reading external content needs a limit: file size, line length, queue length.
- Start processes only through `process.rs`, so that the full process tree can be ended.
- Wrap secrets in `RedactedSecret` to keep them out of the logs.

## Interface texts

The texts are in `apps/web/src/i18n/`, one file for each area: `core`, `campus`, `inspector`, `settings`, `settingRows` and `demo`, each in `en` and `zh-CN`.

- `en` decides which keys there are. `zh-CN` must have exactly the same ones.
- Placeholders look like `{name}` and must have the same names in both languages.
- Keep texts short, and write only what the user needs to know.
- Punctuation in English is a hyphen, a colon or parentheses. Chinese uses 「」 for quotes, and a colon, a comma or parentheses.
- `pnpm test:web` checks the keys, the placeholders and the spelling of `Token`.

### Common terms

| English | Chinese |
| :--- | :--- |
| Guildhouse | 公会小屋 |
| Turn | 轮次 |
| Project Talk | 项目对话 |
| Remote Companion | 远程随行 |
| Pocket Companion | 口袋随行 |
| Auto Workspace | 工作区自动 |
| Token, Worktree, Hook, Fork | Stay in English |

## Settings

To add a setting:

1. Declare the key, type, scope, default and time of effect in `acr-core/src/setting_specs.rs`.
2. Add the name to `en.settingRows.ts` and `zh-CN.settingRows.ts`, with a hint if it needs one.
3. Put it on the right page in `apps/web/src/features/settings/settingsLayout.ts`.

The interface draws the control from the declaration. Choose a good default first, and add a setting only when users really need the choice.

## Commit messages

Use the format of [Conventional Commits](https://www.conventionalcommits.org/) and describe the result in English:

```text
feat(website): add the guild album
fix: keep the Codex connection when a tool result is large
```

If users notice the change, add it to the `Unreleased` part of `CHANGELOG.md`.
