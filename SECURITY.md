# Security Policy

## Supported Versions

| Version | Supported |
| :--- | :--- |
| `0.1.x` | Yes |

## Reporting a Vulnerability

Please **do not** report security vulnerabilities through public GitHub issues.

Instead, report vulnerabilities privately through [GitHub Security Advisories](https://github.com/KCFindstr/agent-connect/security/advisories/new) on this repository. Include:

- Affected component (desktop shell, `acr-daemon`, `acr-drivers`, `acr-cli`, or web UI).
- Clear reproduction steps or a minimal proof of concept.
- Potential impact and any suggested mitigation.

We aim to acknowledge reports within 72 hours and coordinate a fix before public disclosure.

## Security Model & Trust Boundaries

Agent Connect! Re: Code runs locally on the user's machine and orchestrates official local coding CLIs without any third-party cloud relay:

- **Untrusted Workspaces by Default:** Newly added folders start in `Untrusted · Manual` mode, disabling repository-provided hooks, MCP servers, external diff/filter drivers, and automatic approval escalation until explicitly trusted by the user.
- **Process & Credential Isolation:** Agent child processes are spawned directly (without shell wrappers) under OS process-tree isolation (Win32 Job Objects / POSIX process groups). Sensitive host credentials (`vault.json`, local IPC tokens) are written with owner-only permissions and excluded from Remote PC file reads.
- **Remote Companion & Remote PC:** Disabled by default. Pocket Companion uses single-use desktop-issued pairing codes (`challenge` + `code`) with restricted scopes and redacted tool output; full Remote PC (`companion:desktop`) requires an Argon2id-hashed strong passphrase (8+ mixed letters and numbers) and enforces a canonical sensitive-path blocklist for out-of-workspace reads.
- **Sandboxed Previews & Signed Updates:** HTML artifacts render inside strict `sandbox="allow-scripts"` frames (without `allow-same-origin`) behind authoritative CSP headers; in-app updates verify Tauri `minisign` signatures and signed versions before applying.
