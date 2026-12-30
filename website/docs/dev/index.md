---
description: 准备工具链，在本机运行桌面应用或网页演示，以及常用命令。
---

# 开发环境

Agent Connect 由三部分组成：Rust 守护进程、Tauri 桌面外壳，以及 React + Three.js 前端。改哪一部分，就只需要运行哪一部分。

## 准备工具

| 工具 | 版本 | 备注 |
| :--- | :--- | :--- |
| Rust | stable | 通过 `rustup` 安装 |
| Node.js | 22 或更高 | |
| pnpm | 12（`packageManager` 指定 12.14.0） | 可以用 `corepack enable` |
| 编程 CLI | 任意一个，已登录 | 只改界面时不需要 |

再装好 Tauri v2 在各平台的依赖：

::: code-group

```text [Windows]
Visual Studio C++ Build Tools（MSVC）
WebView2 Runtime（Windows 10 和 11 通常已自带）
```

```bash [Debian / Ubuntu]
sudo apt-get install -y build-essential pkg-config \
  libwebkit2gtk-4.1-dev libjavascriptcoregtk-4.1-dev \
  libayatana-appindicator3-dev libgtk-3-dev libsoup-3.0-dev \
  librsvg2-dev libssl-dev libxdo-dev libdbus-1-dev
```

```bash [macOS]
xcode-select --install
```

:::

macOS 目前没有持续测试，欢迎反馈。

## 获取代码并运行

```bash
git clone https://github.com/KCFindstr/agent-connect.git
cd agent-connect
pnpm install
pnpm dev
```

`pnpm dev` 会做三件事：

1. 在 `http://localhost:1420` 启动前端开发服务器；
2. 编译 `acr` 命令行和桌面应用；
3. 启动桌面应用。

前端代码保存后会立即热更新。改了 Rust 代码，需要停止后重新运行。

::: tip 不想碰自己的数据
先设置 `ACR_DATA_DIR` 指向一个临时目录，再运行 `pnpm dev`，就会得到一个全新的公会。
:::

## 只改界面

```bash
pnpm dev:web
```

在浏览器打开 `http://localhost:1420`，会进入**演示沙盒**。它不需要 Rust，也不会启动任何 CLI，自带示例项目、代理、审批、差异和产物。演示的实现位于 `apps/web/src/services/demo/`。

## 常用命令

| 命令 | 作用 |
| :--- | :--- |
| `pnpm dev` | 完整的桌面应用 |
| `pnpm dev:web` | 浏览器里的演示沙盒 |
| `pnpm typecheck` | 全部 TypeScript 包的类型检查 |
| `pnpm test:web` | 前端测试和文案检查 |
| `pnpm build:web` | 构建前端到 `apps/web/dist` |
| `pnpm build:sidecar` | 编译 `acr`，放到打包需要的位置 |
| `pnpm package:desktop` | 构建安装包 |
| `cargo check --workspace --tests` | 检查全部 Rust 代码 |
| `cargo run -p acr-cli -- doctor` | 运行源码里的 `acr` |

## 按任务找到入口

| 想改的东西 | 从这里开始读 |
| :--- | :--- |
| 整体结构 | [系统架构](./architecture) |
| 提示词的发送、排队和恢复 | [一条消息的旅程](./turn) |
| 某个 CLI 的行为 | [CLI 驱动](./drivers) |
| 新增一个 CLI | [接入新的 CLI](./new-driver) |
| 代理能用的工具 | [房间工具与本地 IPC](./mcp) |
| 界面 | [前端](./frontend) |
| 家具、角色和渲染 | [3D 小屋引擎](./campus) |
| 数据库 | [数据库与迁移](./storage) |

## 提交改动

1. 先开一个 Issue 或在已有的里面留言，较大的改动更是如此。
2. 从 `main` 新建分支。
3. 遵守[编码与文案规范](./conventions)，并补上测试。
4. 运行[相关的检查](./testing)，然后提交 Pull Request。

代码采用 MIT 许可。美术资源采用 CC BY-NC-SA 4.0，改动前请先阅读仓库里的 `NOTICE.md`。
