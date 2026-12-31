---
description: 构建安装包、发布新版本的步骤、更新签名，以及旧版本兼容。
---

# 打包与发布

## 在本地构建安装包

```bash
pnpm package:desktop
```

这个脚本会编译 `acr`，构建前端，再用 Tauri 打包。

如果 `~/.tauri/agent-connect.key` 存在并且和 `tauri.conf.json` 里的公钥匹配，会顺便签署更新包。没有密钥时，得到的安装包可以正常使用，只是不能作为自动更新的来源。

Linux 上会额外运行 `finalize-deb.sh`，把 `0.2.0-rc.1` 这样的预发布版本写成 Debian 能正确排序的 `0.2.0~rc.1`。

## 发布一个版本

```mermaid
flowchart TD
  a[更新版本号和 CHANGELOG] --> b[推送到 main，等待 CI 通过]
  b --> c[推送标签 v0.3.0]
  c --> d{{版本号和标签一致吗}}
  d -- 否 --> stop[立即停止]
  d -- 是 --> e[构建 Windows 和 Linux 安装包]
  e --> f[签署更新包]
  f --> g[生成 latest.json 和 SHA256SUMS.txt]
  g --> h[校验清单里的每个签名]
  h --> i[发布到 GitHub Releases]
```

1. 把五处版本号改成相同的值：
   - `Cargo.toml` 的 `[workspace.package]`
   - `apps/desktop/src-tauri/tauri.conf.json`
   - 根目录、`apps/web` 和 `packages/shared-types` 的 `package.json`
2. 运行一次 `cargo check`，让 `Cargo.lock` 跟着更新。
3. 把 `CHANGELOG.md` 里的 `Unreleased` 改成版本号和日期。
4. 推送到 `main`，等 CI 全部通过。
5. 推送标签：`git tag v0.3.0`，然后 `git push origin v0.3.0`。

带有 `-rc.1` 这类后缀的标签会发布为预发布版本。

### 先演练一次

在 GitHub Actions 里手动运行 **Release**，勾选 `build_only`。它会构建所有安装包并作为工作流产物保存，但不会发布。

## 自动更新怎样保证安全

- 应用读取最新发布里的 `latest.json`，其中有版本号、下载地址和签名。
- 下载后用内置的公钥校验 minisign 签名，并核对签名里的版本号，防止用旧安装包冒充新版本。
- 安装前先关闭守护进程，让数据库完整写入磁盘。

::: danger 保管好私钥
签名私钥只存在于发布环境的机密里。丢失后，已安装的应用无法再验证新版本，用户只能手动重新安装。
:::

## 兼容旧版本

- 能不破坏旧版本就不破坏。规则见[数据库与迁移](./storage#新增一个迁移)。
- 必须破坏时，在更新日志的开头写清楚影响，以及怎样恢复备份。

## 发布官网

官网和文档是静态文件，部署在 Cloudflare Workers。版本号、日期和链接在 `website/src/config.ts`，改好后在 `website/` 里运行 `pnpm run deploy`，步骤见 `website/README.md`。
