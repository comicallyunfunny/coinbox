# Security Policy

## Reporting a Vulnerability

Please **do not** open a public GitHub issue for security vulnerabilities, exposed credentials, unsafe portal actions, or MCP tool exploits.

Report privately using **GitHub Security Advisories** (**Security → Advisories → Report a vulnerability** in this repository). Include:

- Affected component (e.g., BYOK secret storage, Cloudflare provisioner, MCP tool, portal adapter, or dashboard server).
- Minimal reproduction steps or proof-of-concept.
- Potential impact (e.g., token leak, unintended portal publish, SQL/path traversal).

We aim to acknowledge reports within **48 hours** and ship a fix or mitigation guidance as quickly as possible.

---

## BYOK Secret Storage

- Coinbox stores all developer credentials (AI CLI API keys, Cloudflare API token, MCP secret, telemetry salt, and optional GitHub personal access token) inside `~/.coinbox/secrets.json` with file permissions set to **`0600`**.
- The local dashboard and API server bind strictly to **`127.0.0.1`** (never `0.0.0.0` by default).
- GitHub HTTPS pushes pass tokens via a transient `-c http.https://github.com/.extraheader=...` argument and **never** embed tokens inside `.git/config`.
- Portal browser sessions (`*-storage.json`) and OAuth tokens (`*-token.json`) are stored locally under `~/.coinbox/platform-auth/` or `<automationDir>/.runtime/` (both excluded by `.gitignore`).

## Least-Privilege Cloudflare Scopes

When deploying with a Cloudflare API token instead of Wrangler OAuth, use a **custom scoped token** limited to:

| Permission | Scope | Why It Is Needed |
| --- | --- | --- |
| `Workers Scripts` | `Edit` | Deploy your game's isolated telemetry Worker. |
| `D1` | `Edit` | Create and migrate your game's isolated D1 database. |
| `Account Settings` | `Read` | Resolve your account ID and `*.workers.dev` subdomain. |

Do **not** grant DNS, Billing, Zone Edit, or Global API Key access.

## Auto-Publish Blast Radius & Safety Controls

- **Dry-run / read-only mode**: `coinbox run --dry-run` (or **Read-only run** in the UI) runs telemetry analysis and suggests changes without editing files or publishing.
- **Explicit publish opt-in**: `preAuthorizedPublish` defaults to **`false`** for every portal. Unattended agents will not upload builds unless you explicitly enable it per portal.
- **Cross-portal build audits**: `build-release.mjs` scans outputs against `forbiddenFiles` and `forbiddenPatterns` to prevent accidentally shipping one portal's SDK inside another portal's build.
- **Read-only SQL MCP tool**: `run_readonly_sql` only permits single-statement `SELECT` / `WITH` queries capped at 200 rows.
- **No CAPTCHA / auth bypassing**: portal watchers stop cleanly with `auth_required` (`exit 3`) or `captcha_blocked` (`exit 4`) and alert your Inbox for manual sign-in.
- **One-click reverts**: every Inbox patch note carries its commit SHA / version and a revert button (or `coinbox revert <commit> --apply`).

## Keeping Your Repository Clean

Never commit `.env`, `secrets.json`, `*-token.json`, `*-storage.json`, `.dev.vars`, or portal cookies. See [`.env.example`](.env.example) and [`.gitignore`](.gitignore).
