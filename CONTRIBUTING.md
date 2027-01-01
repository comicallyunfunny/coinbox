# Contributing to Coinbox

Thanks for contributing to **Coinbox**!

## Prerequisites

- **Node.js 22+** (uses native `node:sqlite` for local telemetry and `node:test` for tests)
- **Git**
- Optional: an AI coding CLI (`claude`, `codex`, `gemini`, `agy`, or `opencode`) for running tuning loops

## Local Development Setup

```bash
git clone https://github.com/your-org/coinbox.git
cd coinbox
npm install
npm run dev
```

This starts both the Coinbox API server (`http://127.0.0.1:4310`) and Vite UI (`http://127.0.0.1:5173`).

## Running the Local Telemetry & MCP Server

```bash
# Start the local SQLite ingest + HTTP MCP server
npm run telemetry:server

# Self-test the Coinbox stdio MCP bridge (initializes and lists all 10 tools)
node bin/coinbox.mjs mcp --test
```

## Verifying a Read-Only Tuning Loop

Use `--dry-run` (or **Read-only run** in the dashboard) so no game files are edited and nothing is published:

```bash
node bin/coinbox.mjs init examples/star-hopper --name "Star Hopper"
node bin/coinbox.mjs run --game star-hopper --dry-run
node bin/coinbox.mjs targets --game star-hopper
```

## Checks Before Opening a Pull Request

```bash
npm run typecheck
npm run build
npm test
```

- **Zero hardcoded secrets or game-specific data**: Never commit personal game names, account IDs, tokens, or `*.workers.dev` URLs.
- **Keep adapters generic**: Follow [`docs/PORTAL_ADAPTERS.md`](docs/PORTAL_ADAPTERS.md) when adding or updating a web game portal adapter.
- **No auth/CAPTCHA bypassing**: Portal scripts must stop cleanly and report `auth_required` or `captcha_blocked` for manual sign-in.
