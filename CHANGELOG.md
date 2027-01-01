# Changelog

All notable changes to **Coinbox** will be documented in this file.

## v0.1.0 — 2027-01-01

Initial open-source, BYOK release of Coinbox.

### What Works Today
- **Setup Wizard & BYOK Agent Runner**: Auto-detects installed AI coding CLIs (`claude`, `codex`, `gemini`, `agy`, `opencode`, or custom command), links the Coinbox MCP server in one click, provisions isolated per-game Cloudflare Workers + D1 databases (or local SQLite), and initializes Git/GitHub repositories via 1-click `gh` OAuth or scoped token.
- **10 Built-In MCP Tools**: Read-only telemetry overview, A/B experiment reports, event/FPS analytics, timeseries, session journeys, grouped browser errors, replay trace retrieval, read-only SQL (capped at 200 rows), and registered game listing.
- **Reconstructed Player Replays**: Anonymized `replay_init` + `replay_chunk` capture kit and Playwright video reconstructor for diagnosing drop-offs and crashes.
- **Unified Portal Watchers & Build Audits**: Multi-phase approval & rejection watching for Playgama, review/rejection watching for GamePix and GameDistribution, direct publish for GX.games and Direct Web, latest-only review queues, and cross-portal SDK leak audits.
- **One-Time Playgama Baseline Import & Manual Baselines**: Seeds historical metrics & daily players without double-counting once live telemetry arrives, plus inline manual baseline editing in the Metrics tab.
- **Live Agent Tracker & Inbox Dashboard**: Tracks Coinbox-spawned and external agent processes with live transcript steps, ticking elapsed time, auto-sync on completion, adaptive rising targets, before/after Patch Notes, and one-click reverts.
- **Complete CLI**: `serve`, `init`, `portals`, `run`, `report`, `revert`, `targets`, `watch`, `mcp`, `git`, `context`, `gate`, `inbox`, `record-session`, `release`, `screenshot`, `replay`, `cloudflare`, and `telemetry-server`.

### Roadmap Priorities
1. **More Built-In Portal Adapters**: Add community-contributed adapters for additional HTML5 web game portals using [`docs/PORTAL_ADAPTERS.md`](docs/PORTAL_ADAPTERS.md).
2. **Deeper Replay Timeline & Diff Visuals**: Inline frame scrubbing and automated before/after visual diff overlays inside Inbox patch notes.
3. **One-Command Hosted Sync & Team Alerts**: Optional webhook/Discord/Slack notifications for approval milestones, rejections, and daily patch receipts.
