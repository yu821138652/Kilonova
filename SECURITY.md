# Security Policy

## Local-First Security Model

Kilonova runs strictly on your local machine (`127.0.0.1` by default) and orchestrates your installed Antigravity (`agy`) and Codex (`codex`) CLIs. Because coding agents can inspect and modify files or run shell commands when approved (or in room-scoped `full-auto` mode), Kilonova enforces the following defense-in-depth boundaries:

- **Zero Project-Directory Intrusion**: All room data, transcripts, provider presets, and credentials are stored outside your project repositories under `~/.kilonova/` (or `--data-dir`).
- **Local HTTP CSRF & DNS Rebinding Protection**: The Web server (`src/server.js`) validates `Host` headers against allowed local hosts and rejects cross-origin (`Origin`) and `Sec-Fetch-Site: cross-site` requests with HTTP `403`.
- **Credential Isolation & Redaction**:
  - Custom API provider keys live only in `~/.kilonova/providers.json` (written atomically with `0o600` permissions on POSIX) and are never written into project workspaces or global `~/.codex` / `~/.gemini` login directories.
  - API keys are returned only in masked form to UI/MCP callers and automatically redacted from adapter output, logs, and `kilonova export` Markdown.
  - Local Antigravity host cache (`agy-host.json`) is written atomically with `0o600` permissions.
- **Path & Command Injection Guards**:
  - `RoomStore.getRoomDir()` validates `roomId` against path traversal (`..`, path separators, control characters).
  - Static asset and attachment serving verify canonical paths stay strictly inside their root directories.
  - Subprocess invocations avoid shell interpolation (`execFile` / `spawn` argument arrays; macOS `osascript` passes inputs via `on run argv`).
- **Room-Scoped Permissions**: `full-auto` applies strictly to the specific room where you enabled it; all other rooms default to `sandbox-approve`.

## Supported Versions

Security fixes are provided on the latest minor release (`1.2.x`).

## Reporting a Vulnerability

Please **do not** open a public GitHub issue for security vulnerabilities. Instead, report the issue privately via GitHub Security Advisories on this repository (or contact the maintainer directly) with:

1. Affected version, OS, and Node.js version.
2. Steps to reproduce or a minimal proof of concept.
3. Expected impact and any suggested mitigation.

We will acknowledge reports promptly and coordinate a fix before public disclosure.
