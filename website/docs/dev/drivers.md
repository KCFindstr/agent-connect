---
description: 驱动接口、四个 CLI 的协议和能力差别、审批映射、会话保留和错误处理。
---

# CLI 驱动

驱动把每个 CLI 自己的协议翻译成一套统一的请求和事件。守护进程和界面因此不需要知道对面是谁。

```mermaid
flowchart LR
  daemon[守护进程] -- DriverRequest --> driver[驱动]
  driver -- JSON 行 --> stdin[CLI 标准输入]
  stdout[CLI 标准输出] -- JSON 行 --> driver
  driver -- DriverEvent --> daemon
```

## 四个 CLI

| | Claude Code | Codex | Antigravity | Grok |
| :--- | :--- | :--- | :--- | :--- |
| 代码 | `claude/` | `codex/` | `acp/` | `acp/` |
| 启动 | `claude -p` | `codex app-server` | `agy acp --stdio` | `grok agent stdio` |
| 协议 | stream-json | 类 JSON-RPC | ACP（JSON-RPC 2.0） | ACP（JSON-RPC 2.0） |
| 插话 | 支持 | 支持 | 支持 | 默认关闭 |
| 继续会话 | 支持 | 支持 | 支持 | 支持 |
| 撤销对话 | 支持 | 支持 | 不支持 | 不支持 |
| 撤销文件 | 支持 | 不支持 | 不支持 | 不支持 |
| 额度事件 | 主动推送 | 主动推送 | 轮次后读取 | 轮次后读取 |
| 子代理 | 经由主代理 | 可直接对话 | 经由主代理 | 经由主代理 |

`acp/` 里还有 `gemini --acp` 和 `opencode acp` 的厂商配置，`byok/` 是不依赖 CLI 的 HTTPS 接口驱动。它们目前都没有在界面里提供。

### Claude Code

- 参数里带有 `--input-format stream-json --output-format stream-json --include-partial-messages --forward-subagent-text --permission-prompt-tool stdio`。
- 控制请求（初始化、换模型、停止、回退文件等）和普通消息走同一条管道，用 `request_id` 匹配，回答的顺序可能打乱。
- 未受信任的项目使用 `--setting-sources user`，只读用户自己的设置。
- 撤销文件依赖 CLI 的文件检查点。

### Codex

- 整个进程是一个服务端，双方都能发起请求。读取循环不能等待自己发出的请求，否则会死锁。
- 每一轮都明确传入推理强度、审批策略、审查者和沙盒，因为恢复会话时 CLI 不会记住它们。
- 命令和文件改动通过 `itemId` 与审批对应起来。
- 协作子代理是独立的线程，可以直接对话。

### Antigravity 与 Grok

- 使用标准的 [Agent Client Protocol](https://agentclientprotocol.com/)。能力在 `initialize` 时协商，不靠版本号猜测。
- 我们不声明 `fs` 和 `terminal` 能力，让 CLI 用它自己的编辑和命令工具。
- Antigravity 用后续的 `session/prompt` 插话。
- Grok 默认不请求审批，健康检查会读出它的配置并在界面上提示。

## 接口

两个 trait 都在 `crates/acr-drivers/src/trait_def.rs`。

| `AgentDriver` | 作用 |
| :--- | :--- |
| `manifest` | 名称、测试过的版本、能力 |
| `probe_health` | 是否安装、能否启动、是否登录 |
| `prepare_launch` | 检查请求，生成 `VerifiedLaunchPlan` |
| `spawn_session` | 启动 CLI，返回会话和事件通道 |
| `read_provider_usage` | 读取账户额度 |
| `open_btw_session`、`predict_next_prompt` | 顺便一问和预测 |
| `read_native_transcript` | 从 CLI 的历史里核对结果 |

| `DriverSession` | 作用 |
| :--- | :--- |
| `send_prompt_fenced`、`send_fenced` | 送出请求，围栏不匹配就拒绝 |
| `send_queued_steer` | 插话 |
| `rewind_conversation`、`rewind_files` | 撤销 |
| `supports_idle_reuse`、`can_switch_model`、`can_downgrade_live` | 能否不重启就继续使用 |
| `kill_process_tree` | 结束整棵进程树，并返回证明 |

没有默认实现的方法必须自己写，其他方法默认返回「不支持」，界面会据此隐藏对应的功能。

## 审批映射

应用的四种模式对应每个 CLI 的原生参数：

| 模式 | Codex 策略 | Codex 沙盒 | Codex 审查者 | Claude Code 模式 |
| :--- | :--- | :--- | :--- | :--- |
| 手动审批 | `untrusted` | `workspace-write` | `user` | `manual` |
| 工作区自动 | `on-request` | `workspace-write` | `user` | `acceptEdits` |
| 智能审批 | `on-request` | `workspace-write` | `auto_review` | `auto` |
| 完全控制 | `never` | `danger-full-access` | `user` | `bypassPermissions` |

ACP 的 CLI 会把请求发给我们，由驱动按模式决定自动回答还是交给你。智能审批在 CLI 提供 `auto` 模式时可用。

修改映射时，要同步更新 `docs/architecture.md` 里的同一张表，测试会比对。

## 事件通道

| 通道 | 保证 | 用于 |
| :--- | :--- | :--- |
| `control` | 必达，按顺序 | 审批、确认、轮次结束、错误 |
| `deltas` | 尽力而为 | 流式文字和进度 |
| `snapshots` | 尽力而为 | 完整的当前文字，用来补齐丢失的片段 |
| `fault` | 只保留最新的 | 连接已经不可用 |

界面跟不上时，`deltas` 会丢弃片段并做标记，随后由完整的文字补上，所以审批和停止不会被大量输出堵住。

## 错误处理的原则

- 解析不了的单行会记录并跳过，不会让整个会话失败。
- 一行最长 64 MiB，标准错误保存在有界的缓冲区里，用来给出原因。
- 管道断开时，根据是否已经得到确认，把轮次标为失败或未知，而不是自动重试。
- 错误信息写明原因：哪个 CLI、在哪一步出错，超出上限时也写明上限。
