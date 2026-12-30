---
description: 支持一个新 CLI 需要做的事：选择路线、实现驱动、登记、界面和测试。
---

# 接入新的 CLI

在动手之前，先确认这个 CLI 是否适合。

```mermaid
flowchart TD
  start[想支持一个新的 CLI] --> acp{{它支持 ACP 吗}}
  acp -- 支持 --> vendor[在 acp/ 里增加一个厂商<br/>大约几百行]
  acp -- 不支持 --> json{{有稳定的机器接口吗<br/>例如 JSON 输入输出}}
  json -- 有 --> own[写一个新的驱动]
  json -- 没有 --> no[暂时不适合<br/>不要解析终端画面]
```

## 必须具备的能力

| 能力 | 没有时的后果 |
| :--- | :--- |
| 通过标准输入输出交换结构化数据 | 无法接入 |
| 执行工具前请求许可，并等待回答 | 只能提供完全控制，不建议接入 |
| 停止当前轮次 | 停止按钮无法工作 |
| 恢复之前的会话 | 每次重启都会失去上下文 |
| 加载 MCP 服务器 | 代理不能使用小屋和白板 |

插话、撤销、额度和预测都是可选的，没有就如实声明不支持。

## 路线一：ACP

1. 在 `acr-drivers/src/acp/mod.rs` 的 `AcpVendor` 增加一项，写好启动参数、登录检查和最低版本。
2. 用真实的 CLI 录一段输出，放进 `crates/acr-drivers/tests/fixtures/`，文件名带上版本。
3. 对照[ACP 规范](https://agentclientprotocol.com/)检查它的差别，例如工具名称、计划和用量的格式。只为实际存在的差别写代码。

## 路线二：新的驱动

1. 新建模块，实现 `AgentDriver` 和 `DriverSession`。接口见 [CLI 驱动](./drivers#接口)。
2. 把协议的原始类型放在 `wire.rs`，翻译成 `DriverEvent`。原始类型不要离开驱动。
3. 使用现成的部件：`transport.rs` 的有界发布队列、`ndjson.rs` 的行读取、`process.rs` 的进程树。
4. 先从 `fake.rs` 和已有的驱动里找到最接近的一个作为参考。

## 登记

一种新的 CLI 会经过这些地方。编译器会指出大多数遗漏的 `match`：

| 位置 | 要做的事 |
| :--- | :--- |
| `acr-core/src/domain.rs` | 增加 `HarnessKind` |
| `acr-core/src/approval_modes.rs` | 每种模式的效果 |
| `acr-core/src/setting_specs.rs` | 它有哪些设置 |
| `acr-core/src/command_registry.rs` | 斜杠命令怎样分类 |
| `acr-core/migrations/` | 新的内置预设。旧版本读不懂新的 `HarnessKind`，所以这是[破坏性步骤](./storage#新增一个迁移) |
| `acr-drivers/src/lib.rs` | 加入内置驱动 |
| `acr-drivers/src/discovery.rs` | 安装位置和程序名 |
| `packages/shared-types/src/domain.ts` | 同样的类型 |
| `apps/web/src/features/harness/harnessModel.ts` | 名称、登录命令、安装链接 |
| `apps/web/src/features/settings/settingsLayout.ts` | 设置页 |
| `apps/web/src/ui/primitives/CliLogo.tsx` | 标志 |

角色形象不是必须的。新的 CLI 可以先使用已有的形象，见[增加一个角色](./campus#增加一个角色)。

## 测试清单

- [ ] 未安装、未登录、版本过旧时，状态和说明都正确
- [ ] 手动审批下，修改文件和运行命令都会询问
- [ ] 拒绝之后，代理能继续工作
- [ ] 同时到达的两条审批可以按任意顺序回答
- [ ] 停止之后，没有残留的进程
- [ ] 关闭应用再打开，能接着原来的会话
- [ ] 未受信任的仓库里，它的 Hook 和 MCP 没有被加载
- [ ] 小屋和白板工具可用，并且不需要审批
- [ ] 输出很多、行很长时，不会卡住也不会断开
- [ ] 回放测试覆盖一个普通轮次、一次审批、一次停止和一次子代理
