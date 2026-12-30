---
description: 信任边界、威胁和对策，以及修改敏感代码时必须保持的不变量。
---

# 安全模型

代理能读写文件、运行命令，还会处理来自网页、仓库和同伴的内容。这一页说明我们信任谁、不信任谁，以及哪些规则不能破坏。

## 信任边界

```mermaid
flowchart TB
  subgraph untrusted [不信任]
    repo[仓库自带的配置]
    peer[同伴消息、网页内容]
    html[HTML 产物]
  end
  subgraph partial [受限]
    cli[CLI 和代理]
    phone[口袋随行]
    pc[远程电脑]
  end
  subgraph trusted [信任]
    you[你在桌面端的操作]
    daemon[守护进程]
  end
  repo -- 信任后才加载 --> cli
  peer -- 只是信息 --> cli
  html -- 沙盒 --> daemon
  cli -- 审批 --> daemon
  phone -- 权限范围 --> daemon
  pc -- 登录、来源和 CSRF 校验 --> daemon
  you --> daemon
```

| 来源 | 风险 | 对策 |
| :--- | :--- | :--- |
| 陌生仓库 | 自带的 Hook 或 MCP 自动运行 | 默认不加载，需要先检查再信任；变化后重新隔离 |
| 代理 | 误删、外传、越界修改 | CLI 自己的审批和沙盒，加上统一的审批界面 |
| 同伴消息 | 用提示词注入冒充你的指令 | 明确标记为来自代理，不能批准任何操作 |
| HTML 产物 | 读取应用数据、联网外传 | 独立来源、CSP 和沙盒 |
| 远程设备 | 被盗用或中间人 | 默认关闭、可撤销、口令哈希、权限范围 |
| 本机其他用户 | 连接守护进程或替换 CLI | IPC 校验身份；位置不安全的程序不启动 |

## 不变量

修改相关代码时，下面每一条都必须继续成立。

### Tauri 命令

- 每个 `#[tauri::command]` 都要写进 `build.rs` 和 `capabilities/default.json`，并且只授权给 `main` 窗口。`cargo test -p acr-desktop` 会检查。
- 预览窗口（`preview-*`）没有任何 Tauri 权限，只能停留在登记过的地址。

### HTML 产物

- 桌面端通过只读的 `acr-artifact://` 提供，附带 `connect-src 'none'`、`form-action 'none'`、`frame-src 'none'`、`object-src 'none'` 和 `nosniff`。
- 浏览器里使用 `<iframe sandbox="allow-scripts">`。**不要**加 `allow-same-origin`、`allow-top-navigation`、`allow-popups` 或 `allow-forms`。
- 允许外部资源只能通过受信任的 IPC 或项目信任，不能由网址参数决定。

### 启动进程

- 只启动绝对路径的原生程序。Windows 上拒绝 `.cmd`、`.bat` 和 `.ps1`。
- 每个 CLI 都在自己的 Job Object（Windows）或进程组（Linux、macOS）里，关闭时整棵进程树一起结束。
- 用户填写的启动参数会被过滤，涉及权限、沙盒和配置隔离的一律拒绝。

### Git

- 应用自己运行的 Git 命令会禁用 Hook 和 `fsmonitor`，并有超时。不受信任的仓库不能借此运行代码。
- 解析路径后再确认仍在工作区里，符号链接和重解析点不能带到外面。

### 远程

- 默认关闭。所有写请求都校验来源、CSRF、权限范围和 `expectedDaemonEpoch`。
- WebSocket 只读。收到客户端写入或设备被撤销时立即断开。
- 口袋随行看不到本机路径、人设原文和原始工具输出，也不能放宽审批模式。
- 设备管理、口令和审批策略只能在主机上修改。

### 机密

- 口令使用 Argon2id 哈希保存。用户填写的环境变量存进系统钥匙串，之后不再显示。
- 日志不记录消息正文和机密。代理对「机密」提问的回答不会进入聊天记录。
- 传给代理的环境会去掉已知的密钥变量。

### 显示给人看的内容

- 审批里的命令会标出双向控制字符，防止显示和实际执行不同。
- 外部链接只允许不含用户名和密码的 `https://` 地址。

## 报告漏洞

请不要通过公开的 Issue 报告。使用 [GitHub 的私密报告](https://github.com/KCFindstr/agent-connect/security/advisories/new)，写明受影响的部分、重现步骤和可能的影响。我们会尽量在 72 小时内回复，并在修复之后再公开细节。
