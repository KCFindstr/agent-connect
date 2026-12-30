---
description: SQLite 的写入规则、主要的表和它们的关系、迁移规则与旧版本兼容。
---

# 数据库与迁移

全部状态都在一个 SQLite 文件里：`~/.agent-connect/guild.sqlite`。实现位于 `crates/acr-core/src/sqlite/`，按领域分文件。

## 写入规则

- **一个写入者。** 守护进程启动时独占锁住同目录的 `.lock`。`acr doctor --checkpoint` 和离线导入布局也要先拿到这把锁。
- **WAL 模式**，`synchronous = FULL`，并打开外键检查。突然断电不会损坏已提交的内容。
- **相关的写入放在同一个事务里。** 例如购买家具时，扣款、登记拥有和摆放要么都成功，要么都不发生。
- **时间存两份**：给人看的 RFC 3339 文本，和用来排序的 `*_ms` 整数。

## 主要的表

```mermaid
erDiagram
  direction LR
  projects ||--o{ seat_instances : "代理"
  projects ||--o{ town_objects : "工位和家具"
  projects ||--o{ whiteboard_posts : "留言"
  projects ||--o{ whiteboard_tasks : "任务"
  projects ||--o{ whiteboard_artifacts : "产物"
```

```mermaid
erDiagram
  direction LR
  seat_instances ||--o{ operations : "执行"
  operations ||--o{ turn_file_changes : "改动的文件"
  causal_roots ||--o{ operations : "一串协作"
  seat_instances ||--o{ harness_sessions : "连接 CLI"
  harness_sessions ||--o{ approvals : "请求审批"
  seat_instances ||--o{ chat_entries : "对话"
  seat_instances ||--o{ agent_inbox : "收到消息"
  seat_instances ||--o{ btw_chats : "顺便一问"
```

| 领域 | 表 |
| :--- | :--- |
| 小屋 | `town_tiles`、`town_objects`、`town_walls`、`build_undo_log` |
| 项目与代理 | `projects`、`seat_instances`、`agent_presets`、`seat_personas`、`custom_personas` |
| 执行 | `operations`、`harness_sessions`、`approvals`、`approval_decisions`、`causal_roots` |
| 对话 | `chat_entries`、`prompt_attachments`、`turn_file_changes`、`btw_chats`、`btw_entries` |
| 协作 | `agent_inbox`、`agent_mailbox_items`、`whiteboard_posts`、`whiteboard_tasks`、`whiteboard_artifacts`、`project_actions` |
| 工作区 | `managed_worktrees`、`worktree_bindings`、`workspace_trust_files` |
| 用量 | `account_quotas`、`quota_history`、`usage_samples`、`session_context_metrics`、`quota_resumes` |
| 金币 | `coin_accounts`、`coin_entries`、`coin_mint_tray`、`furniture_ownership`、`treats`、`arcade_scores` |
| 远程 | `device_grants`、`companion_sessions` |
| 其他 | `activity_log`、`room_events`、`daemon_meta`、`schema_migrations` |

三种用量分开保存，不要混在一起计算：

- `account_quotas`：服务商报告的账户额度，例如 5 小时窗口剩多少；
- `usage_samples`：每一轮用掉的 Token 和费用；
- `session_context_metrics`：当前会话的上下文占用。

## 新增一个迁移

结构变化写成 `MIGRATIONS`（`crates/acr-core/src/sqlite/mod.rs`）里新的编号步骤。**永远不要修改 `0001_init.sql` 或已经发布的步骤**，用户的数据库已经执行过它们了。

```rust
MigrationStep {
    version: 17,
    name: "0017_example",
    sql: include_str!("../../migrations/0017_example.sql"),
    min_app_version: "0.2.0", // 新增内容时，沿用上一步的值
},
```

```mermaid
flowchart TD
  change[需要改变结构] --> add{{只是新增表、索引或可为空的列吗}}
  add -- 是 --> safe[新增步骤<br/>min_app_version 不变]
  add -- 否 --> can{{能改成新增吗}}
  can -- 能 --> safe
  can -- 不能 --> breaking[破坏性步骤<br/>min_app_version 改为包含它的版本]
```

| 可以直接新增 | 属于破坏性改动 |
| :--- | :--- |
| 新表、新的普通索引 | 重命名或删除表和列 |
| 可为空或带默认值的列 | 必填且没有默认值的列 |
| | 在已有的表上加唯一索引或触发器 |
| | 改变已有值的含义 |

步骤：

1. 新建 SQL 文件，在 `MIGRATIONS` 末尾加一项。
2. 更新读写它的 Rust 代码。旧版应用不会填写新列，所以读取时要允许为空。
3. 运行 `cargo test -p acr-core --features sqlite`。`compat_tests` 会检查已发布的步骤有没有被改动，以及破坏性步骤有没有提高 `min_app_version`。
4. 改变已有值的含义无法自动发现，请在 Pull Request 里说明。

## 打开数据库时发生什么

```mermaid
flowchart TD
  open[打开数据库] --> min{{min_app_version<br/>高于当前应用吗}}
  min -- 是 --> refuse[拒绝打开，不改动任何数据]
  min -- 否 --> newer{{结构比应用新吗}}
  newer -- 是 --> asis[照常使用，不执行迁移]
  newer -- 否 --> steps{{有未执行的步骤吗}}
  steps -- 没有 --> ready[使用]
  steps -- 有 --> backup[先备份数据库] --> run[逐步执行] --> ready
```

## 历史步骤

当前的结构版本是 16。

| 版本 | 内容 | 最低应用版本 |
| ---: | :--- | :--- |
| 1 至 4 | 初始结构、索引、墙面、外观 | 0.1.0 |
| 5 | Grok | 0.1.2 |
| 6 至 9 | 金币、每位代理的定时唤醒、信箱、留言来源 | 0.1.3 |
| 10 至 16 | 小屋事件、额度恢复、产物版本、Worktree 分支、顺便一问、CLI 策略版本 | 0.2.0 |
