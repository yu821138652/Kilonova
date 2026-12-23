# Contributing to Kilonova

Thank you for your interest in contributing to **Kilonova**!

## Core Engineering Principles

1. **Zero Runtime Dependencies**: Kilonova uses only Node.js built-in modules (`node:*`) and vanilla ES Modules. Do not add third-party runtime dependencies to `package.json`.
2. **Zero Project-Directory Intrusion**: Runtime state must live under `~/.kilonova/` (or `--data-dir`), never inside target user repositories.
3. **Cross-Platform & Safe Defaults**: Preserve compatibility across Windows, macOS, and Linux (keep `bin/*.js` and source files LF per `.gitattributes`). Never modify a user's real `~/.kilonova/`, `~/.codex/`, or `~/.gemini/` during tests.

## Development Setup

Requirements: **Node.js >= 22.0.0** (Node 24 LTS recommended).

```bash
git clone https://github.com/yu821138652/Kilonova.git
cd Kilonova

# Check CLI & local environment
node bin/kilonova.js --version
node bin/kilonova.js doctor

# Run the full test suite (uses built-in node:test)
npm test
```

## Verification Checklist Before Opening a PR

- All modified `.js` files pass `node --check <file>`.
- `npm test` passes completely with zero skipped/failing tests.
- New behavior (especially concurrency, protocol framing, hooks, installer, or security boundaries) includes focused unit or integration tests in `test/`.
- If changing CLI flags, MCP tools, or user-visible behavior, update both `README.md` and `README_EN.md` (plus `CHANGELOG.md` when appropriate).
- Run `npm pack --dry-run` to ensure no local/temporary artifacts leak into the published package.
