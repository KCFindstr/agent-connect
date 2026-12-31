---
description: Which tests to run for each kind of change, what CI does, and how to test drivers without using up your limits.
---

# Testing

First run the tests for your change. Run all of them before you commit.

## Which tests for which change

| Change | Command |
| :--- | :--- |
| Front-end code or texts | `pnpm typecheck` and `pnpm test:web` |
| `acr-core` or the database | `cargo test -p acr-core --features sqlite` |
| CLI drivers | `cargo test -p acr-drivers` |
| Daemon, room tools, remote server | `cargo test -p acr-daemon` |
| The `acr` command | `cargo test -p acr-cli` |
| Tauri commands or permissions | `cargo test -p acr-desktop` |
| Shared types | Both sides |

To run a single test, add its name:

```bash
cargo test -p acr-daemon --test release_gates publisher
```

::: warning Do you work with the development app?
The app from `pnpm dev` keeps the compiled programs open. Do not build or test `acr-desktop` during that time. Use `cargo check -p acr-desktop --tests` to check the types.
:::

## Some special tests

| Test | What it protects |
| :--- | :--- |
| `compat_tests` in `acr-core` | Schema steps only add. A step that breaks older versions must raise `min_app_version`. |
| `m0_contract_lab.rs` | The approval modes match the table in `docs/architecture.md` |
| `cross_adapter_contract_replay` | Plays back real recorded output and checks that all drivers give the same events |
| `release_gates.rs` | Extreme cases: a flood of output, lost connections, restarts, approvals at the same time |
| `command_permissions` | Each Tauri command is in the permission list |
| Front-end text check | Same keys and placeholders in both languages, and one spelling of `Token` |

## Test drivers without using your limits

- **Playback**: `crates/acr-drivers/tests/fixtures/` has the output of real CLIs, with the version in the file name. Record a new one when a CLI changes its protocol.
- **FakeDriver**: `crates/acr-drivers/src/fake.rs` can act out crashes, lost connections, repeated events and approvals that arrive together. It is good for tests of the daemon.
- **Real CLIs**: `live_*.rs` starts the CLIs on your computer, and some of these tests send real prompts. They are ignored by default. To run one, add `-- --ignored`, for example `cargo test -p acr-drivers --test live_claude -- --ignored --nocapture`.

## Front end

The unit tests cover state, geometry and texts, without a test framework. Add each new `*.test.ts` to `apps/web/scripts/run-tests.mjs`. Otherwise it does not run.

If you change the interface, also look at it in the demo sandbox:

- all three themes, in Chinese and English;
- desktop and phone width;
- with only the keyboard.

After a change to a character or rig, look at each movement with the [rig film tool](./campus#check-the-animation).

## Continuous integration

Each push to `main` and each pull request runs:

```mermaid
flowchart TB
  push[Push or pull request] --> web[Web job<br/>Ubuntu]
  push --> rust[Rust job<br/>Ubuntu and Windows]
  web --> w1[Security audit] --> w2[Type check] --> w3[Tests] --> w4[Build]
  rust --> r1[Security audit] --> r2[cargo check] --> r3[Tests of each crate]
```

The audit fails if there is a serious vulnerability. `website/` is not part of CI at this time. After a change to the website or the docs, run `pnpm build` yourself.
