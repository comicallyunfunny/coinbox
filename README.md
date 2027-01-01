<p align="center">
  <img src="docs/assets/coinbox-hero.svg" alt="Coinbox — Level up your AI-made web games—automatically." width="100%" />
</p>

<h3 align="center">Level up your AI-made web games—automatically.</h3>

<p align="center">
  Open-source, BYOK autonomous game-tuning tool for web portals.<br />
  Connects to Cloudflare (free tier) for edge telemetry and reconstructed player replays, automates portal publishing and rejection fixes, runs daily 15-minute MCP-driven tuning and A/B tests against rising metric targets, and delivers visual before/after patch notes in your Inbox with one-click reverts.
</p>

---

## Sample Before / After Patch Notes Receipt

Every autonomous pass writes a concrete receipt to your Inbox — complete with the replay drop-off that triggered it, the measured A/B delta, and a one-click revert command.

> **Run:** `run-0014` · **Build:** `v0.4.2` · **Commit:** `a1b2c3d` · **Status:** A/B Winner
>
> **Reconstructed Replay Drop-Off**
> ```text
> 00:00.0  game_ready (viewport 390×844)
> 00:08.2  wave_1_cleared
> 00:14.0  wave_2_started  (burstCount: 6 enemies spawned simultaneously)
> 00:18.4  player_died → session_end  ← 24% of bounces occurred here
> ```
>
> **A/B Test Delta (`wave2_pacing`)** — *42 sessions measured*
>
> | Metric | `control` | `smooth_wave2` | Delta | Target |
> | --- | ---: | ---: | ---: | --- |
> | Bounce Rate | 29.4% | **20.1%** | **-9.3 pp** | `< 25%` |
> | Avg Playtime | 6.8 min | **8.9 min** | **+2.1 min** | `> 8 min` |
> | Ad Shows / Play | 2.6 | **3.2** | **+0.6** | `> 3.0` |
>
> **Diff**
> ```diff
> --- a/src/spawner.ts
> +++ b/src/spawner.ts
> -  wave2: { burstCount: 6, intervalMs: 900 },
> +  wave2: { burstCount: 3, intervalMs: 1200 },
> ```
>
> **Revert:** `coinbox revert a1b2c3d --game star-hopper` (or click **Revert** in the Inbox UI)

Open the full sample files in [`examples/star-hopper/patch-notes-sample.html`](examples/star-hopper/patch-notes-sample.html) and [`examples/star-hopper/patch-notes-sample.md`](examples/star-hopper/patch-notes-sample.md).

---

## Install & Quickstart

Requires **Node.js 22+**. Works with any AI coding CLI you already use (`claude`, `codex`, `gemini`, `agy`, `opencode`, or a custom command).

```bash
git clone https://github.com/your-org/coinbox.git
cd coinbox
npm install
npm run build
npm start
```

Coinbox launches locally on `http://127.0.0.1:4310` and opens the 4-step Setup wizard:

1. **AI Agent** — pick your installed CLI (BYOK).
2. **Coinbox MCP** — link all 10 telemetry & replay tools in one click.
3. **Telemetry** — deploy an isolated Cloudflare Worker + D1 database (free tier) or run local SQLite.
4. **Web Game** — point to any folder or repo; your agent wires diagnostics, optional Git/GitHub publishing, and portal configs.

Want to try it on the included sample game first?

```bash
node bin/coinbox.mjs init examples/star-hopper
node bin/coinbox.mjs targets --game star-hopper
```

---

## How It Works

```mermaid
flowchart LR
  A["Edge Telemetry & Replays (Cloudflare D1 / SQLite)"] --> B["MCP-Driven Agent Pass (15m + A/B Tests)"]
  B --> C["Portal Build Audits, Publish & Rejection Watchers"]
  C --> D["Inbox Patch Notes & 1-Click Reverts"]
  D --> A
```

### CLI Reference

| Command | Purpose |
| --- | --- |
| `coinbox serve [--port 4310]` | Start the local dashboard, API server, and scheduler. |
| `coinbox init <path> [--name <name>]` | Register a game folder or repository in Coinbox. |
| `coinbox portals add <portalId> [--game <id>]` | Enable a built-in portal (`playgama`, `gamepix`, `gxgames`, `gamedistribution`, `web`) or add a custom portal config + playbook. |
| `coinbox portals list [--game <id>]` | Show configured portals, capabilities, and watcher state. |
| `coinbox run [--game <id>] [--dry-run]` | Run an autonomous tuning pass (use `--dry-run` for a read-only check that edits no files and does not publish). |
| `coinbox report [--game <id>] [--run <id>]` | Print a Markdown or JSON before/after Patch Notes receipt. |
| `coinbox revert <alertId\|commit> [--apply]` | Queue a safe revert directive in Inbox, or pass `--apply` to run `git revert --no-edit`. |
| `coinbox targets [--game <id>] [--set key=val]` | View active rising targets or set a metric target. |
| `coinbox watch [--game <id>] [--platform <id>]` | Run portal approval & rejection watchers. |
| `coinbox mcp [--test]` | Run the Coinbox stdio MCP server (or self-test all tools). |
| `coinbox git publish [--game <id>]` | Initialize an isolated `.git` repo and optionally push to GitHub. |

---

## Built-In MCP Tools & Cloudflare Free Tier

Coinbox exposes **10 read-only MCP tools** over stdio (`coinbox mcp`) and HTTP (`/mcp`) so your agent inspects real player evidence before proposing changes:

| Tool | What It Returns |
| --- | --- |
| `list_coinbox_games` | Registered games, repo paths, active status, and dedicated Cloudflare endpoints. |
| `get_telemetry_overview` | Sessions, unique users, avg/p50/p90/p95 playtime, bounce breakdown, D1/D3/D7 retention, and ads/play. |
| `get_ab_experiment_report` | Per-arm A/B/N comparison across playtime, bounce rate, ads/play, errors, and conversion events. |
| `get_event_analytics` | Field summaries, distributions, and `performance_sample` FPS / stutter percentiles. |
| `get_timeseries` | Daily (`1d`) or 30-minute (`30m`) session, user, ad, bounce, and error volume. |
| `get_session_facts` | Paginated anonymized session journeys with millisecond offsets and replay flags. |
| `get_game_errors` | Grouped client error reports ranked by affected players and sessions. |
| `get_game_error` | Stack traces, source locations, and masked message variants for one fingerprint. |
| `get_replay_trace` | Anonymized `replay_init` + `replay_chunk` input trace for reconstructing player video replays. |
| `run_readonly_sql` | Safe single-statement `SELECT` / `WITH` queries capped at 200 rows. |

For **Playgama** games, Coinbox can also perform a **one-time baseline import** via Playgama's MCP so your Metrics and Daily Players tabs start with historical numbers, then automatically locks the cutoff date once live Coinbox telemetry arrives so users are never double-counted.

### Cloudflare Free-Tier Scope

Each game gets its own **isolated Worker and D1 database** (no cross-game data mixing). Typical indie web games fit comfortably inside Cloudflare's free tier (Workers: 100k requests/day; D1: 5M row reads & 100k writes/day). Prefer offline? Select **Local SQLite** during Setup — zero cloud account required.

---

## BYOK Storage & Security

- **Local-only secrets (`0600`)**: API keys, MCP secrets, and optional GitHub tokens live in `~/.coinbox/secrets.json` with `0600` permissions — never embedded in `.git/config` or committed to your game repo.
- **Least-privilege Cloudflare scopes**: only **Workers Scripts: Edit**, **D1: Edit**, and **Account Settings: Read** are needed.
- **Conservative defaults**: `preAuthorizedPublish` defaults to `false`; read-only `--dry-run` mode inspects without editing or publishing; build audits block cross-portal SDK leaks; and every patch note supports one-click revert.

See [`SECURITY.md`](SECURITY.md) for vulnerability reporting and full threat-model notes, and [`.env.example`](.env.example) for optional environment variables.

---

## Examples, Contributing & Portal Adapters

- **Sample game + replay + patch notes**: [`examples/star-hopper/`](examples/star-hopper/)
- **Contributing & local MCP testing**: [`CONTRIBUTING.md`](CONTRIBUTING.md)
- **Portal adapter plugin contract**: [`docs/PORTAL_ADAPTERS.md`](docs/PORTAL_ADAPTERS.md)
- **Changelog & roadmap**: [`CHANGELOG.md`](CHANGELOG.md)
- **License**: [MIT](LICENSE)
