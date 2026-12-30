---
description: 从按下发送到回复落库：准入、调度、启动 CLI、事件流、收尾和恢复。
---

# 一条消息的旅程

这一页跟着一条提示词走完全程。读完之后，你会知道排队、插话、审批和重启恢复各自发生在哪里。

## 总览

```mermaid
sequenceDiagram
  participant ui as 前端
  participant adm as 准入
  participant q as 调度器
  participant sup as 席位监督者
  participant drv as 驱动
  participant cli as CLI
  ui->>adm: 提示词 + 请求编号
  adm->>adm: 校验、去重、保存为 queued
  adm-->>ui: 回执
  adm->>q: 通知有新工作
  q->>sup: 轮到这位代理
  sup->>drv: 打开或复用会话
  drv->>cli: StartTurn
  cli-->>drv: 确认、文字、工具调用
  drv-->>sup: 统一的事件
  sup-->>ui: 实时更新
  opt 需要审批
    cli-->>drv: 请求审批
    drv-->>ui: 审批卡片
    ui->>drv: 决定
    drv->>cli: 回答
  end
  cli-->>drv: 轮次结束
  sup->>sup: 保存结果，释放席位
```

## 1. 准入

代码在 `acr-core/src/sqlite/operations.rs`。在一个事务里：

1. 计算请求内容的 SHA-256。
2. 用请求编号查重。编号和内容都相同，返回原来的回执；内容不同，返回 `IDEMPOTENCY_CONFLICT`。
3. 检查队列长度，每位代理最多 32 条。
4. 保存一行 `operations`，状态为 `queued`，同时存下派发需要的全部信息。

提示词从这一刻起不会丢失，哪怕应用马上关闭。

## 2. 调度

每位代理同一时间只有一个轮次。等待的工作按优先级排序：

| 优先级 | 来源 |
| ---: | :--- |
| 0 | 你直接发给代理的消息 |
| 1 | 项目对话 |
| 2 | 代理唤醒：同伴消息、定时唤醒 |

开始之前还会检查项目的并行上限、代理是否打盹、CLI 是否就绪、额度是否用完，以及每分钟的唤醒次数。暂时不能开始时，操作留在队列里，并附上原因。

## 3. 派发

代码在 `acr-daemon/src/runtime_manager/dispatch.rs`：

| 步骤 | 函数 | 做什么 |
| :--- | :--- | :--- |
| 准备 | `prepare_dispatch` | 重新读取代理、项目、信任和设置，组成指令 |
| 打开会话 | `open_dispatch_session` | 复用常驻的 CLI，或用经过校验的参数启动新的 |
| 登记 | `register_dispatch` | 登记当前轮次，让停止、插话和审批能找到它 |
| 运行 | `run_managed_turn` | 送出提示词，处理事件，直到结束 |
| 收尾 | `finish_dispatch` | 保存结果和用量，决定保留还是关闭 CLI |

代理的锁从头持有到收尾结束，项目策略的锁只持有到登记完成。因此运行中的轮次不会挡住其他代理。

## 4. 操作的状态

```mermaid
stateDiagram-v2
  [*] --> queued
  queued --> dispatching: 轮到它
  queued --> interrupted: 被移除
  dispatching --> accepted: CLI 确认
  dispatching --> failed: 启动失败
  dispatching --> indeterminate: 送出后失去联系
  accepted --> completed: 正常结束
  accepted --> failed: 出错
  accepted --> cancelling: 你点了停止
  cancelling --> interrupted: 已停下
  accepted --> indeterminate: 进程崩溃
  indeterminate --> completed: 从历史确认
  indeterminate --> failed: 从历史确认
  completed --> [*]
  failed --> [*]
  interrupted --> [*]
```

`completed`、`failed` 和 `interrupted` 是终点。`indeterminate` 表示结果未知，驱动会尝试从 CLI 的历史里核对，核对不出就等你决定。允许的转换写在 `OperationState::can_transition_to`，其他转换都会被拒绝。

## 5. 事件流

驱动把 CLI 的输出翻译成统一的 `DriverEvent`，分两条通道送出：

| 通道 | 内容 | 满了怎么办 |
| :--- | :--- | :--- |
| 控制 | 审批、提问、轮次结束、错误、额度 | 等待，绝不丢弃 |
| 增量 | 流式文字、思考、进度 | 丢弃片段并做标记，随后用完整的文字补上 |

中间的发布队列有总量上限（16,384 批、64 MiB）。CLI 输出得比界面处理得快很多时，连接会带着明确的错误结束，而不会无限占用内存。

完整的文字、工具调用和文件改动写入 `chat_entries` 和 `turn_file_changes`。流式片段只推送给界面。

## 6. 插话

你在代理工作时点「插入」，或同伴发来提问，会走 `SteerTurn`：

1. 确认目标轮次仍在进行。
2. 用 CLI 自己的方式送入：Codex 的 `turn/steer`、Claude Code 的后续用户消息、Antigravity 的后续 `session/prompt`。
3. 等 CLI 确认。没有确认时，消息回到队列最前，留给下一轮。

## 7. 轮次结束之后

默认保留 CLI，放进 `pinned.rs` 管理的常驻会话：

- 下一条提示词直接复用，省去启动时间。
- 后台子代理和定时器在轮次之间继续工作，它们触发的唤醒会显示成新的回复。
- 审批模式、模型或环境发生变化而 CLI 不能当场切换时，先关闭再重新打开，并继续原来的会话。
- 打开「节省内存」后，空闲一段时间就关闭。有后台任务或待处理的审批时不会关闭。

## 8. 重启与恢复

守护进程启动时会检查上次没有结束的操作：

| 停在 | 处理 |
| :--- | :--- |
| `queued` | 继续排队 |
| `dispatching`、`accepted`、`cancelling` | 标为 `indeterminate`，再和 CLI 的历史核对 |
| 因用量上限等待 | 从 `quota_resumes` 读回，继续等待重置 |

旧的事件和审批带着旧的 `daemonEpoch`，不会影响新的运行。
