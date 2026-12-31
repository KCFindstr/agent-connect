---
description: Build installers, publish a new version, sign updates, and stay compatible with older versions.
---

# Packaging and releases

## Build the installers yourself

```bash
pnpm package:desktop
```

This script compiles `acr`, builds the front end, and packages everything with Tauri.

If `~/.tauri/agent-connect.key` exists and matches the public key in `tauri.conf.json`, the script also signs the update packages. Without the key, the installers work, but they cannot be the source of automatic updates.

On Linux, `finalize-deb.sh` also turns a pre-release version such as `0.2.0-rc.1` into `0.2.0~rc.1`, so that Debian sorts it correctly.

## Publish a version

```mermaid
flowchart TD
  a[Update version numbers and CHANGELOG] --> b[Push to main and wait for CI]
  b --> c[Push the tag v0.3.0]
  c --> d{{Do version and tag match?}}
  d -- No --> stop[Stop at once]
  d -- Yes --> e[Build for Windows and Linux]
  e --> f[Sign the update packages]
  f --> g[Make latest.json and SHA256SUMS.txt]
  g --> h[Verify each signature in the list]
  h --> i[Publish on GitHub Releases]
```

1. Set the same version in five places:
   - `[workspace.package]` in `Cargo.toml`
   - `apps/desktop/src-tauri/tauri.conf.json`
   - `package.json` in the root, in `apps/web` and in `packages/shared-types`
2. Run `cargo check` once, so that `Cargo.lock` follows.
3. In `CHANGELOG.md`, change `Unreleased` to the version and the date.
4. Push to `main` and wait until CI passes.
5. Push the tag: `git tag v0.3.0`, then `git push origin v0.3.0`.

A tag with a suffix such as `-rc.1` becomes a pre-release.

### Rehearse it first

Run **Release** by hand in GitHub Actions and select `build_only`. It builds all installers and keeps them as workflow artifacts, but publishes nothing.

## How automatic updates stay safe

- The app reads `latest.json` from the newest release, with the version, the download address and the signature.
- After the download, it verifies the minisign signature with its built-in public key, and compares the version inside the signature. An old installer cannot pose as a new version.
- Before the installation, it closes the daemon, so that the database is completely on the disk.

::: danger Keep the private key safe
The private signing key exists only in the secrets of the release environment. If it is lost, installed apps can no longer verify new versions, and users must install them by hand.
:::

## Compatibility with older versions

- If you can avoid breaking an older version, avoid it. The rules are in [Database and schema steps](./storage#add-a-schema-step).
- If you must break it, say so at the start of the changelog, with the effects and how to restore a backup.

## Publish the website

The website and the docs are static files on Cloudflare Workers. The version, the date and the links are in `website/src/config.ts`. After a change, run `pnpm run deploy` in `website/`. The steps are in `website/README.md`.
