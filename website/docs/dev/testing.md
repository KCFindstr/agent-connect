---
description: 每类改动需要跑哪些测试，CI 做什么，以及怎样测试驱动而不消耗额度。
---

# 测试

先跑和改动相关的测试，提交前再跑完整的一遍。

## 改了什么，就跑什么

| 改动 | 命令 |
| :--- | :--- |
| 前端代码或文案 | `pnpm typecheck` 和 `pnpm test:web` |
| `acr-core` 或数据库 | `cargo test -p acr-core --features sqlite` |
| CLI 驱动 | `cargo test -p acr-drivers` |
| 守护进程、房间工具、远程服务 | `cargo test -p acr-daemon` |
| `acr` 命令 | `cargo test -p acr-cli` |
| Tauri 命令或权限 | `cargo test -p acr-desktop` |
| 共享类型 | 以上两边都跑 |

只跑一个测试，把名字写在后面：

```bash
cargo test -p acr-daemon --test release_gates publisher
```

::: warning 正在用开发版工作？
`pnpm dev` 启动的应用会占用编译出的程序。这时不要构建或测试 `acr-desktop`，用 `cargo check -p acr-desktop --tests` 检查类型即可。
:::

## 几个特别的测试

| 测试 | 保护什么 |
| :--- | :--- |
| `acr-core` 里的 `compat_tests` | 迁移只能新增；破坏旧版本时必须提高 `min_app_version` |
| `m0_contract_lab.rs` | 审批模式的映射和 `docs/architecture.md` 里的表一致 |
| `cross_adapter_contract_replay` | 用录下的真实输出回放，确认各驱动给出相同的事件 |
| `release_gates.rs` | 大量输出、断线、重启和并发审批等极端情况 |
| `command_permissions` | 每个 Tauri 命令都写进了权限清单 |
| 前端文案检查 | 两种语言的键和占位符一致，`Token` 的写法统一 |

## 不消耗额度地测试驱动

- **回放**：`crates/acr-drivers/tests/fixtures/` 保存着真实 CLI 的输出，文件名里带有版本。CLI 更新了协议，就录一份新的。
- **FakeDriver**：`crates/acr-drivers/src/fake.rs` 可以模拟崩溃、断线、重复事件和同时到达的审批，适合测试守护进程。
- **真实 CLI**：`live_*.rs` 会启动你电脑上的 CLI，其中一些会真正发送提示词。它们默认被忽略，需要时加 `-- --ignored` 单独运行，例如 `cargo test -p acr-drivers --test live_claude -- --ignored --nocapture`。

## 前端

单元测试覆盖状态、几何计算和文案，不使用测试框架。新增的 `*.test.ts` 要在 `apps/web/scripts/run-tests.mjs` 里登记，否则不会运行。

涉及界面的改动，请另外在演示沙盒里看一遍：

- 三套主题，以及中文和英文；
- 桌面宽度和手机宽度；
- 只用键盘能否完成。

改了角色或骨骼，用[骨骼影片工具](./campus#检查动画)逐个查看动作。

## 持续集成

每次推送到 `main` 和每个 Pull Request 都会运行：

```mermaid
flowchart TB
  push[推送或 PR] --> web[Web 任务<br/>Ubuntu]
  push --> rust[Rust 任务<br/>Ubuntu 和 Windows]
  web --> w1[依赖安全审计] --> w2[类型检查] --> w3[测试] --> w4[构建]
  rust --> r1[依赖安全审计] --> r2[cargo check] --> r3[各 crate 的测试]
```

安全审计遇到高危漏洞会失败。`website/` 目前不在 CI 里，改动官网或文档后，请在本地运行 `pnpm build`。
