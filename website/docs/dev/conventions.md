---
description: 代码风格、跨语言的类型、TypeScript 与 Rust 的写法、界面文案和术语、提交说明。
---

# 编码与文案规范

## 代码风格

让代码自己说清楚：准确的命名、短小的函数、明确的类型和清晰的结构。注释尽量少写，只在代码无法表达某个约束时留一句，例如外部工具的特殊行为。

## 跨语言的类型

Rust 是类型的来源，`packages/shared-types` 手工保持一致。改了一边，就要在同一个提交里改另一边。

| 结构 | Rust | TypeScript |
| :--- | :--- | :--- |
| 字段名 | `#[serde(rename_all = "camelCase")]` | `seatId` |
| 枚举值 | `#[serde(rename_all = "snake_case")]` | `"auto_workspace"` |
| 错误码 | `SCREAMING_SNAKE_CASE` | `"IDEMPOTENCY_CONFLICT"` |
| 带标签的联合 | `#[serde(tag = "kind")]` | 用 `kind` 区分的联合类型 |
| 时间 | `DateTime<Utc>`，RFC 3339 | `string`；SQLite 里另存 `*_ms` 整数用于排序 |
| 计数 | `i64`，不超过 2^53 - 1 | `number` |

## TypeScript

- 不使用 `any`，也不用 `as` 强转外部数据。来自网络或 IPC 的数据先经过守卫，例如 `apps/web/src/services/wireGuards.ts`。
- 类型从真正的来源推导，不要手写一份相似的。

## Rust

- 出错时向上返回，不要吞掉。守护进程里不使用会让整个进程崩溃的 `unwrap`。
- 读取外部内容要有上限：文件大小、行长、队列长度。
- 启动进程必须经过 `process.rs`，这样进程树才能被完整结束。
- 机密值使用 `RedactedSecret` 包装，避免出现在日志里。

## 界面文案

文案在 `apps/web/src/i18n/`，按区域分文件：`core`、`campus`、`inspector`、`settings`、`settingRows`、`demo`，每份都有 `en` 和 `zh-CN`。

- `en` 决定有哪些键，`zh-CN` 必须完全对应。
- 占位符写成 `{name}`，两种语言必须使用相同的名字。
- 文案尽量简短，只写用户需要知道的内容。
- 中文标点用直角引号「」、冒号、逗号和括号，英文用连字符、冒号和括号。
- `pnpm test:web` 会检查键、占位符和 `Token` 的写法。

### 常用术语

| 英文 | 中文 |
| :--- | :--- |
| Guildhouse | 公会小屋 |
| Turn | 轮次 |
| Project Talk | 项目对话 |
| Remote Companion | 远程随行 |
| Pocket Companion | 口袋随行 |
| Auto Workspace | 工作区自动 |
| Token、Worktree、Hook、Fork | 保留英文 |

## 设置项

新增一个设置时：

1. 在 `acr-core/src/setting_specs.rs` 声明键、类型、范围、默认值和生效时机。
2. 在 `en.settingRows.ts` 和 `zh-CN.settingRows.ts` 加上名称，需要时加一句提示。
3. 在 `apps/web/src/features/settings/settingsLayout.ts` 放进合适的页面。

界面会根据声明自动画出控件。先选好默认值，用户确实需要选择时再增加设置。

## 提交说明

使用 [Conventional Commits](https://www.conventionalcommits.org/) 的格式，用英文描述结果：

```text
feat(website): add the guild album
fix: keep the Codex connection when a tool result is large
```

用户能感觉到的变化，要写进 `CHANGELOG.md` 的 `Unreleased` 部分。
