---
description: 远程服务的登录流程、权限范围、主要路由和事件推送，以及怎样在本机调试。
---

# 远程服务

远程访问由守护进程里的一个 `axum` 服务提供，代码在 `crates/acr-daemon/src/companion.rs`。它提供三样东西：前端的静态文件、HTTP 接口和一条只读的 WebSocket。

## 两种监听方式

| | 局域网直连 | HTTPS 源 |
| :--- | :--- | :--- |
| 地址 | `http://<私有 IPv4>:41732` | 你填写的 `https://…` |
| 监听 | 选中的网卡 | 仅本机回环 |
| 加密 | 没有 | 由你的代理提供 |

服务只接受预期的 `Host` 和 `Origin`，防止其他网站借用浏览器的登录状态。

## 登录

```mermaid
sequenceDiagram
  participant b as 浏览器
  participant s as 远程服务
  participant h as 主机上的你
  h->>s: 生成配对链接（默认 3 分钟有效）
  b->>s: POST /auth/enroll，带配对凭据或口令
  s->>s: 校验，建立设备和会话
  s-->>b: HttpOnly Cookie + CSRF 值 + 权限范围
  b->>s: GET /snapshot
  b->>s: GET /ws
  loop 有变化时
    s-->>b: 事件
  end
  b->>s: POST /operations，带 CSRF 和 expectedDaemonEpoch
```

- 数据库只保存会话编号的哈希。
- 每个写请求都要同时通过来源、CSRF、权限范围和 `expectedDaemonEpoch` 检查。
- 撤销设备会关闭它的 WebSocket，并让会话立刻失效。

## 权限范围

| 范围 | 用于 | 能做什么 |
| :--- | :--- | :--- |
| `companion:read` | 口袋随行 | 查看快照、聊天、改动、额度 |
| `companion:write` | 口袋随行 | 发送、停止、按策略审批 |
| `companion:desktop` | 远程电脑 | 桌面端的大部分功能 |

给口袋随行的数据会先去掉本机路径、人设原文和原始工具输出。新增一个字段时，先想清楚它能不能给手机看。

远程电脑读取工作区以外的文件时，会先解析出真实路径，再对照敏感目录名单（应用数据、系统和 CLI 的凭据、`.env*`、终端历史），打开之后还会再核对一次。

## 主要路由

都在 `/api/v1/` 之下。

| 路由 | 作用 |
| :--- | :--- |
| `auth/enroll`、`auth/session`、`auth/logout` | 登录、续期、退出 |
| `snapshot`、`ws` | 完整快照和后续事件 |
| `operations` | 发送提示词，停止，回答审批 |
| `chat/history`、`history/search` | 历史和搜索 |
| `seats/{id}/…` | 代理的设置、预测、犒劳 |
| `projects`、`build/…` | 项目和建造，仅远程电脑 |
| `btw`、`coins`、`ledgers`、`settings` | 顺便一问、金币、用量、设置 |

写操作和桌面端调用的是同一套守护进程方法，权限检查只在路由这一层不同。

## 事件与补齐

WebSocket 只发送，不接收。断线重连后，前端会重新取一次快照，而不是请求错过的事件。这样服务端不需要为每台设备保存进度，前端也不会漏掉变化。

事件的定义在 `acr-daemon/src/events.rs`，桌面端通过 `acr://event` 收到同样的内容。

## 在本机调试

```bash
pnpm build:web
cargo run -p acr-cli -- daemon run --companion-lan --web-dist apps/web/dist
```

在另一个终端设置口令，再打开输出的地址：

```bash
cargo run -p acr-cli -- companion set-passphrase
```

桌面应用正在运行时，请用 `--data-dir` 指定另一个数据目录，两边都要加。
