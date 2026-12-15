# 开发者指南

[English](./dev-guide.md) | **简体中文** | [返回 README](../README_zh.md)

本指南面向希望参与 **Agent Connect! Re: Code** 开发、测试、打包或贡献代码的开发者，涵盖本地环境搭建、仓库目录结构、开发与测试命令、桌面安装包构建、GitHub Actions 发布流水线、国际化规范及核心安全红线。

另请参阅：[系统架构与驱动协议](./architecture.zh-CN.md) | [用户指南](./user-guide.zh-CN.md)

---

## 1. 环境准备

- **Rust**：Stable 工具链（`rustup`、`cargo`、`rustc`），支持 Rust 2021 edition。
- **Node.js 与 pnpm**：Node.js `22+` 与 `pnpm`（`packageManager: pnpm@12.14.0`）。
- **Tauri v2 系统依赖**：
  - **Windows**：Visual Studio C++ Build Tools（MSVC）与 WebView2 Runtime（Windows 10/11 默认预装）。
  - **macOS**：Xcode Command Line Tools（`xcode-select --install`）。
  - **Linux**：WebKitGTK（`libwebkit2gtk-4.1-dev`）、`libayatana-appindicator3-dev`、`libxdo-dev`、`librsvg2-dev`、`pkg-config` 及基础编译工具链。
- **可选（桌面打包）**：`@tauri-apps/cli` 或 `cargo-tauri`。
- **可选（视觉工具）**：Google Chrome 或 Chromium（可通过 `CHROME_PATH` 指定路径），用于运行 `tools/docs/capture-screenshots.mjs` 和 `tools/rig-film/render.mjs`。

---

## 2. 仓库目录结构

```text
agent-connect/
├── apps/
│   ├── desktop/src-tauri/   # Tauri v2 桌面外壳、命令 ACL 权限、系统托盘、隔离预览 WebView
│   └── web/                 # Vite + React 19 + Tailwind CSS + Zustand + Three.js 前端应用
├── assets/
│   ├── pack-fantasy/        # 核心角色骨骼、头像、图标与奇幻公会场景（CC BY-NC-SA 4.0）
│   ├── pack-modern/         # 现代工作室 3D 场景美术包（CC BY-NC-SA 4.0）
│   └── pack-cyberpunk/      # 赛博霓虹阁楼 3D 场景美术包（CC BY-NC-SA 4.0）
├── crates/
│   ├── acr-core/            # 纯领域模型、五轴运行时契约、SQLite WAL 存储引擎
│   ├── acr-drivers/         # AgentDriver 抽象与 Codex / Claude Code / ACP / BYOK / Fake 驱动
│   ├── acr-daemon/          # 单写入器 Rust 守护进程、调度器、Worktree、本地 IPC、远程随行服务
│   └── acr-cli/             # `acr` 命令行与侧车：`mcp serve`、`companion`、`doctor`、`layout`、`world`、`board`、`stats`、`daemon`
├── docs/                    # 用户指南、开发者指南、架构与策略文档、文档截图
├── packages/
│   └── shared-types/        # 与 Rust 通信契约 1:1 对应的严格 TypeScript DTO
└── tools/
    ├── asset-pipeline/      # 美术资源处理与校验脚本
    ├── desktop/             # `dev.mjs`、`prepare-sidecar.mjs`、`verify-updater-manifest.mjs`
    ├── docs/                # `capture-screenshots.mjs`（无头 Chrome 文档截图工具）
    └── rig-film/            # 角色骨骼动画检查渲染器（无头 Chrome + Python Pillow）
```

---

## 3. 本地运行

### 完整桌面开发栈（推荐）

```bash
pnpm install
pnpm dev
```

`pnpm dev` 通过 `tools/desktop/dev.mjs` 依次执行以下步骤。

1. 在 `http://localhost:1420` 严格启动 Vite 前端开发服务器（`apps/web`）。
2. 运行 `cargo build -p acr-cli -p acr-desktop --bins`，一起构建 `acr` CLI 侧车程序和桌面应用，共用守护进程的编译产物。
3. 直接从 Cargo 返回的路径启动 `acr-desktop` 桌面应用。

### 仅前端演示沙盒

如果你只需要快速调试前端界面或 3D 公会小屋渲染，无需启动 Rust 守护进程：

```bash
pnpm dev:web
```

在浏览器打开 `http://localhost:1420`。当未检测到 Tauri IPC 环境时，`apps/web` 会自动启动内置的本地 **演示沙盒**，提供预置项目、伙伴、审批卡片、代码差异与置顶产物。

### 常用 `acr` CLI 命令

```bash
cargo run -p acr-cli -- doctor
cargo run -p acr-cli -- doctor --json
cargo run -p acr-cli -- layout export --out layout.json
cargo run -p acr-cli -- daemon run
cargo run -p acr-cli -- companion status
cargo run -p acr-cli -- companion pair --desktop --ttl 300
```

---

## 4. 测试与校验

提交 PR 或发布版本前，请运行以下完整校验：

### TypeScript 与前端

```bash
pnpm typecheck                  # 在 shared-types 与 web 上运行 `pnpm -r typecheck`
pnpm test:web                   # 前端单元测试、i18n 键值 100% 对齐及 zh-CN 术语检查
pnpm build:web                  # 类型检查并生成生产 Vite 构建产物（`apps/web/dist`）
```

### Rust Workspace

```bash
cargo check --workspace --tests
cargo test -p acr-core --features sqlite
cargo test -p acr-daemon
cargo test -p acr-drivers
cargo test -p acr-cli
cargo test -p acr-desktop       # 包含 `command_permissions` Tauri ACL 权限一致性测试
```

> **提示**：`crates/acr-drivers/tests/m0_contract_lab.rs` 会自动校验代码中的原生审批模式映射与 `docs/architecture.md` 中的对照表完全一致；如修改原生 CLI 策略参数，请同步更新该表（及中文版 `docs/architecture.zh-CN.md`）。

---

## 5. 桌面打包与 GitHub Actions 发布流程

### 本地构建桌面安装包

```bash
pnpm package:desktop
```

`tools/desktop/package-desktop.mjs` 会先调用 `tools/desktop/prepare-sidecar.mjs`（以 `--release --locked` 为目标平台三元组编译 `acr` 并复制到 `tauri.bundle.conf.json` 声明的 `externalBin` 位置），随后结合 Companion Web 静态资源构建 Tauri 安装包。本地未设置 `TAURI_SIGNING_PRIVATE_KEY` / `TAURI_SIGNING_PRIVATE_KEY_PATH` 时，若 `~/.tauri/agent-connect.key` 存在且与 `tauri.conf.json` 中的公钥匹配，会自动用于签署更新产物；在非 CI 环境下未找到密钥时则会回退为生成无更新签名的本地安装包。

### 自动化发布流水线（`.github/workflows/release.yml`）

项目通过 GitHub Actions 自动化构建与发布桌面安装包，工作流顶层权限为最小化的 `permissions: contents: read`（仅 `publish` 任务提升至 `contents: write`）：

- **发版前版本号与标签一致性校验**：打标签前需同步更新 `Cargo.toml`（`[workspace.package].version`）、`apps/desktop/src-tauri/tauri.conf.json`、`apps/web/package.json`、`packages/shared-types/package.json` 及根目录 `package.json` 的版本号。若任一清单版本与标签不一致，或远端已存在的同名标签指向其他提交，`prepare` 阶段会立即失败终止。
- **持续集成流水线（`.github/workflows/ci.yml`）**：对 `main` 的推送与 Pull Request 会自动运行 `pnpm typecheck`、`pnpm test:web`、`pnpm build:web` 以及 Rust 工作区校验（`cargo check --workspace --tests` 及 `acr-core`、`acr-drivers`、`acr-daemon` 单元测试）。
- **触发方式**：推送符合 SemVer 规范的 `v*` 标签（例如 `v0.2.0` 或 `v0.2.0-rc.1`），或在 GitHub Actions 页面通过 **`workflow_dispatch`** 手动触发（支持可选参数 `tag`、`prerelease`、`draft`、`build_only`）。
- **构建演练**：在默认分支上运行 **Release** 并勾选 `build_only`，会将安装包上传为本次工作流产物并预热 pnpm 与 Rust 缓存，同时跳过 GitHub Releases 发布。
- 发布前将包含 `Cargo.lock` 版本更新的提交推送到 `main`，等待该提交的 CI 全部通过。CI 会检查依赖安全公告和 Debian 软件包版本顺序。
- Linux 本地打包请使用 `pnpm package:desktop`。本地脚本和 CI 均调用 `tools/desktop/finalize-deb.sh`，通过 `dpkg-deb` 将预发布版本（例如 `0.1.1-rc.1`）转换为 Debian 元数据中的 `0.1.1~rc.1`，并重新签署有改动的已签名软件包。标签、文件名、二进制文件和更新签名仍使用 SemVer。可在 Debian 或 Ubuntu 上运行 `bash tools/desktop/test-deb.sh` 验证升级顺序。
- **多平台构建、签名与发布**：编译 `@acr/web`，运行 `node tools/desktop/prepare-sidecar.mjs <target>` 打包 `acr` 侧车，构建 **Windows x64**（多语言 NSIS `.exe`）、**Linux x64**（`.AppImage`、`.deb`、`.rpm`）与实验性的 **macOS arm64 + x64**（`.dmg` 安装镜像及 `.app.tar.gz` 自动更新包；macOS 构建失败不会阻断发布）安装包（`productName: "Agent Connect ReCode"`），使用 `TAURI_SIGNING_PRIVATE_KEY` 对更新产物执行 minisign 签名并生成 `latest.json`，随后运行 `node tools/desktop/verify-updater-manifest.mjs release-assets apps/desktop/src-tauri/tauri.conf.json` 校验所有平台签名与签名版本号，生成 `SHA256SUMS.txt` 并通过 `gh release` 发布。无系统代码签名构建可直接使用，可选的 Apple 公证与 Windows 签名密钥说明见 `.github/workflows/release.yml`。
- **原生应用内自动更新**：桌面端在 `apps/desktop/src-tauri/src/updater.rs` 中封装 `tauri-plugin-updater`，仅向主窗口暴露 `check_for_updates`、`download_update` 与 `install_update` 命令：拉取 `releases/latest/download/latest.json`，下载时强制验证 minisign 签名与版本号（`requireSignedVersion: true`）并通过 `acr://update-progress` 推送进度，安装前调用 `daemon.graceful_shutdown()` 安全关闭守护进程，联动顶部 `Update vX.Y.Z` 胶囊与 **设置 -> 关于 -> 应用更新**（`AppUpdateSection.tsx`，支持自动下载开关与检查间隔配置）。

---

## 6. 编码与国际化（i18n）规范

### TypeScript 与通信契约

- **单一类型来源**：所有 IPC、HTTP 与 WebSocket 结构均在 `packages/shared-types` 中与 `crates/acr-core` 及 `docs/architecture.md` 约定同步维护。
- **禁止不安全类型断言**：严禁使用 `as` 或 `as unknown as` 强转守护进程返回、JSON 载荷或通信帧。请使用泛型 IPC 封装与显式运行时守卫（`apps/web/src/services/wireGuards.ts`）。
- **禁止使用英文长破折号（`U+2014`）**：代码注释、i18n 文案、YAML 配置与 Markdown 文档中请使用普通连字符 `-`、冒号或括号（中文中使用 `：`、`，` 或全角括号）。

### 数据库变更

旧版应用必须能打开新版本的数据，因此每次数据库结构变更都要在 `MIGRATIONS`（`crates/acr-core/src/sqlite/mod.rs`）中新增一个编号步骤。不要修改 `0001_init.sql` 或任何已发布的步骤。

- **增量步骤（默认）**：只新增表、索引，以及可为空或带默认值的列，并沿用上一步的 `min_app_version`。旧版应用不会填写新列，读取时必须按可选值处理。
- **破坏性步骤（尽量避免）**：重命名、删除、修改类型、新增无默认值的必填列、在已有表上新增唯一索引或触发器，以及改变已有值的含义。必须将 `min_app_version` 提高到包含该步骤的发布版本。
- **自动检查**：如果修改了 `0001_init.sql`，或某个步骤破坏了结构却没有提高 `min_app_version`，`cargo test -p acr-core --features sqlite` 会失败。已有值含义的变化无法自动发现。

### 国际化（i18n）约定

前端文案按功能域拆分为 5 组文件，位于 `apps/web/src/i18n/`：

- `en.core.ts` / `zh-CN.core.ts`
- `en.campus.ts` / `zh-CN.campus.ts`
- `en.inspector.ts` / `zh-CN.inspector.ts`
- `en.settings.ts` / `zh-CN.settings.ts`
- `en.demo.ts` / `zh-CN.demo.ts`

以下规则由 TypeScript 类型系统与 `pnpm test:web` 强制校验：

1. `en` 是规范键集合（`TranslationKey`），`zh-CN` 必须与其保持 100% 键值一致。
2. 插值占位符使用 `{name}` 语法，中英文占位符名称必须一致。
3. 简体中文文案必须遵循项目术语表（由 `apps/web` 单元测试自动校验）：
   - 空间名称统一使用 **「公会小屋」**，避免其他非规范译法。
   - 界面与功能专词统一使用 **「远程随行」**、**「伙伴详情」**、**「项目对话」**、**「工作区自动」**。
   - 术语统一使用 **「轮次」**，并保留 **`Token`**、**`Worktree`**、**`Hook`** 英文原文不作译写。
   - 界面按钮、模式与专有概念优先使用直角引号 **「...」**。

---

## 7. 贡献者安全红线清单

任何涉及 IPC、驱动、产物预览、更新或远程随行的改动都必须满足以下不变量：

1. **Tauri 命令 ACL 一致性**：`apps/desktop/src-tauri/src/lib.rs` 中注册的每一个 `#[tauri::command]` 都必须出现在 `build.rs`（`AppManifest::commands`）与 `capabilities/default.json`（仅授权给 `main` 窗口）中，并通过 `cargo test -p acr-desktop`。
2. **HTML 产物与预览隔离**：
   - 桌面端 HTML 产物与对话内嵌预览经由专用只读 `acr-artifact://` 自定义协议提供（`apps/desktop/src-tauri/src/artifact_protocol.rs`），仅响应 `main` 主窗口的 `GET` 请求，附带权威 HTTP CSP（`connect-src 'none'`、`form-action 'none'`、`frame-src 'none'`、`object-src 'none'`）、`X-Content-Type-Options: nosniff` 与边界校验后的 `_ws` 子资源。外部 `https:` 资源开关（`allow_artifact_external_assets` / `register_inline_html_preview`）只能通过特权 Tauri IPC（或项目信任）授权，绝不可由 URL 查询参数控制。
   - 非桌面端/远程随行场景下的 HTML 产物预览（`apps/web/src/features/shared/artifactPreview.tsx`）必须使用 `<iframe sandbox="allow-scripts" referrerPolicy="no-referrer" srcDoc={...} />` 并注入纵深 `<meta http-equiv="Content-Security-Policy">`，**绝不可**启用 `allow-same-origin`、`allow-top-navigation`、`allow-popups` 或 `allow-forms`。
   - 二级 `preview-*` WebView 不具备任何 Tauri 能力，严格锁定至守护进程注册的精确源，禁用弹窗并运行于无痕模式。
3. **外链与更新校验**：外部链接（`open_external_url`）与回退发布页链接（`updater.rs` + `services/updater.ts`）必须通过无凭据 `https://` 校验（更新链接需匹配 `https://github.com/KCFindstr/agent-connect/releases/...`）；应用内自动更新包必须通过 minisign 签名与签名版本号校验（`requireSignedVersion: true`）。
4. **安全失效关闭默认项与审批完整性**：新仓库默认未信任（「手动审批」）；远程随行默认关闭；审批命令会标记双向控制字符（`bidiSafe.tsx`）。
5. **进程与路径隔离**：直接启动原生可执行文件而非 Shell 包装器（在 Windows 上拒绝 `.cmd` / `.bat` / `.ps1` 包装脚本），使用 Win32 Job Object / POSIX 进程组管控子进程树，工作区检查期间禁用 Git Hook 与 fsmonitor，读取产物和提供美术包静态文件时拒绝符号链接/重解析点穿越。
6. **凭据与隐私保护**：所有 Token 与口令使用 `RedactedSecret` 包装，远程随行口令经 Argon2id 哈希存储，绝不向日志或远程随行接口泄露宿主机路径、人设原文或密钥类用户回答。

---

## 8. 文档与视觉开发工具

### 重新生成文档截图

`tools/docs/capture-screenshots.mjs` 会通过 CDP 启动 Vite 与无头 Chrome，在 `en` 与 `zh-CN` 语言下自动驱动演示沙盒并输出 PNG 截图至 `docs/images/`，退出时自动清理临时 Chrome 配置目录：

```bash
# 一次性生成中英文全套截图至 docs/images/
node tools/docs/capture-screenshots.mjs

# 仅截取单一语言，或复用已启动的开发服务器
node tools/docs/capture-screenshots.mjs --locales zh-CN
node tools/docs/capture-screenshots.mjs --url http://127.0.0.1:1420
```

### 角色骨骼动画检查（`tools/rig-film`）

参考 [`tools/rig-film/README.md`](../tools/rig-film/README.md)，可使用应用自身的 `RigAnimator` 批量渲染角色动画循环帧以验证骨骼或美术改动。
