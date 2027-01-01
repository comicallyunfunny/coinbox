<p align="center">
  <img src="docs/assets/coinbox-banner.png" alt="Coinbox" width="100%" />
</p>

<h3 align="center">Level up your AI-made web games—automatically.</h3>

<p align="center">
  Open-source (MIT), BYOK autonomous game-tuning tool for web portals.<br />
  Free Cloudflare edge telemetry &amp; reconstructed replays · 15-min MCP tuning &amp; A/B tests against rising targets · Automated portal publishing &amp; rejection fixes · Visual before/after patch notes with one-click reverts.
</p>

---

<p align="center">
  <img src="docs/assets/screenshot-patch-reader.png" alt="Coinbox Before / After Patch Notes reader showing A/B winner, diff, side-by-side screenshots, and one-click revert" width="100%" />
</p>

<table>
  <tr>
    <td width="50%" valign="top">
      <p align="center"><strong>Inbox &amp; Directives</strong></p>
      <img src="docs/assets/screenshot-inbox.png" alt="Coinbox Inbox with patch notes feed and pending directives" width="100%" />
    </td>
    <td width="50%" valign="top">
      <p align="center"><strong>Metrics &amp; Rising Targets</strong></p>
      <img src="docs/assets/screenshot-metrics.png" alt="Coinbox Metrics dashboard with Playgama baseline and adaptive rising targets" width="100%" />
    </td>
  </tr>
</table>

<p align="center"><strong>Multi-Portal Publishing &amp; Approval Watchers</strong></p>
<p align="center">
  <img src="docs/assets/screenshot-platforms.png" alt="Coinbox Platforms page showing Playgama 4-phase approval tracker, GamePix review queue, GX.games direct publish, and GameDistribution" width="100%" />
</p>

<p align="center">
  <sub>Sample receipts: <a href="examples/star-hopper/patch-notes-sample.html">HTML</a> · <a href="examples/star-hopper/patch-notes-sample.md">Markdown</a></sub>
</p>

---

## Quickstart

Requires **Node.js 22+**. Works with `claude`, `codex`, `gemini`, `agy`, `opencode`, or any custom CLI.

```bash
git clone https://github.com/comicallyunfunny/coinbox.git
cd coinbox
npm install && npm run build && npm start
```

Opens locally at `http://127.0.0.1:4310` with a 4-step Setup wizard:
1. **AI Agent** — choose your installed CLI (BYOK).
2. **Coinbox MCP** — wire all 10 telemetry & replay tools in one click.
3. **Telemetry** — deploy an isolated Cloudflare Worker + D1 (free tier) or pick offline **Local SQLite**.
4. **Web Game** — point to any folder or repo to wire diagnostics, optional Git/GitHub publishing, and portals.

Try it on the included sample game:
```bash
node bin/coinbox.mjs init examples/star-hopper
node bin/coinbox.mjs targets --game star-hopper
```

---

## Zero-Server Scheduling

No VPS required—pick whichever fits your workflow:
- **Local Background Service** (`coinbox daemon install`) — user-level `systemd --user` / `launchd` / Windows Task Scheduler service with sleep-aware catch-up. Works with every CLI and browser-cookie portal.
- **GitHub Actions** (`coinbox ci init`) — runs unattended while your laptop is off on GitHub's free Linux runners (2,000 min/mo private, unlimited public) using BYOK API-key CLIs and stdin-synced secrets.
- **Cloudflare Event-Driven Trigger** (`coinbox cloudflare trigger`) — free Worker Cron checks D1 play counts and dispatches GitHub Actions only when `plays >= minPlays` (default `10`) or `maxDays` (default `5`) have passed.

---

## Telemetry, Security & Defaults

- **Isolated Cloudflare Free Tier** — each game gets its own Worker + D1 DB (100k Worker req/day, 5M D1 reads & 100k writes/day), or run offline via **Local SQLite**.
- **Playgama Baseline Import** — one-time MCP import seeds Metrics & Daily Players with historical numbers, then locks the cutoff date once live telemetry arrives (no double-counting).
- **Local-Only Secrets (`0600`)** — API keys, MCP secrets, and optional GitHub tokens stay in `~/.coinbox/secrets.json`; never embedded in `.git/config` or game repos.
- **Least-Privilege Cloudflare Scopes** — only `Workers Scripts: Edit`, `D1: Edit`, and `Account Settings: Read`.
- **Safe Defaults** — `preAuthorizedPublish: false`, read-only `--dry-run`, cross-portal SDK leak audits, and one-click reverts on every patch note.

<details>
<summary><strong>CLI Reference (14 commands)</strong></summary>

| Command | Purpose |
| --- | --- |
| `coinbox serve [--port 4310]` | Start the local dashboard, API server, and scheduler. |
| `coinbox init <path> [--name <name>]` | Register a game folder or repository. |
| `coinbox portals add <portalId> [--game <id>]` | Enable a built-in portal (`playgama`, `gamepix`, `gxgames`, `gamedistribution`, `web`) or add a custom portal + playbook. |
| `coinbox portals list [--game <id>]` | Show configured portals, capabilities, and watcher state. |
| `coinbox run [--game <id>] [--dry-run]` | Run an autonomous tuning pass (`--dry-run` is read-only). |
| `coinbox report [--game <id>] [--run <id>]` | Print a Markdown or JSON before/after patch notes receipt. |
| `coinbox revert <alertId\|commit> [--apply]` | Queue a revert directive, or `--apply` to run `git revert --no-edit`. |
| `coinbox targets [--game <id>] [--set key=val]` | View rising targets or set a metric target. |
| `coinbox watch [--game <id>] [--platform <id>]` | Run portal approval & rejection watchers. |
| `coinbox daemon [status\|install\|uninstall]` | Manage the user-level OS background service. |
| `coinbox ci [status\|init\|remove] [--game <id>]` | Manage `.github/workflows/coinbox-nightly.yml` and sync BYOK secrets. |
| `coinbox cloudflare trigger [--game <id>]` | Toggle the event-driven Cloudflare Cron Trigger. |
| `coinbox mcp [--test]` | Run or self-test the stdio MCP server. |
| `coinbox git publish [--game <id>]` | Initialize an isolated `.git` repo and optionally push to GitHub. |

</details>

<details>
<summary><strong>Built-In MCP Tools (10 read-only tools via stdio &amp; <code>/mcp</code>)</strong></summary>

| Tool | What It Returns |
| --- | --- |
| `list_coinbox_games` | Registered games, repo paths, active status, and Cloudflare endpoints. |
| `get_telemetry_overview` | Sessions, unique users, avg/p50/p90/p95 playtime, bounce breakdown, D1/D3/D7 retention, and ads/play. |
| `get_ab_experiment_report` | Per-arm A/B/N comparison across playtime, bounce, ads/play, errors, and conversions. |
| `get_event_analytics` | Field summaries, distributions, and `performance_sample` FPS / stutter percentiles. |
| `get_timeseries` | Daily (`1d`) or 30-minute (`30m`) session, user, ad, bounce, and error volume. |
| `get_session_facts` | Paginated anonymized session journeys with millisecond offsets and replay flags. |
| `get_game_errors` | Grouped client errors ranked by affected players and sessions. |
| `get_game_error` | Stack traces, source locations, and masked message variants for one fingerprint. |
| `get_replay_trace` | Anonymized `replay_init` + `replay_chunk` input trace for video replay reconstruction. |
| `run_readonly_sql` | Single-statement `SELECT` / `WITH` queries capped at 200 rows. |

</details>

---

<sub>
  <a href="examples/star-hopper/">Sample Game</a> ·
  <a href="docs/PORTAL_ADAPTERS.md">Portal Adapters</a> ·
  <a href="CONTRIBUTING.md">Contributing</a> ·
  <a href="SECURITY.md">Security</a> ·
  <a href=".env.example">.env.example</a> ·
  <a href="CHANGELOG.md">Changelog</a> ·
  <a href="LICENSE">MIT License</a>
</sub>
