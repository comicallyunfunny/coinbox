# Portal Adapter Plugin Contract

Coinbox treats every web game portal as a generic adapter with explicit capabilities, build audits, and clean exit codes. Use this contract when adding a new portal under `packages/platforms/` or generating a game-local adapter via `coinbox portals add <portalId>`.

---

## 1. Catalog Definition (`packages/platforms/catalog.mjs`)

Each built-in adapter entry declares:

```js
{
  id: 'exampleportal',
  name: 'Example Portal',
  color: '#38bdf8',
  authMethod: 'playwright', // 'oauth-mcp' | 'playwright' | 'none'
  reviewType: 'MANUAL',     // 'DIRECT' | 'MANUAL' | 'MULTI_PHASE' | 'NONE'
  capabilities: {
    approvalWatch: true,
    rejectionWatch: true,
    multiPhaseApproval: false,
    phases: ['submitted', 'in_review', 'live'],
    defaultWatchCron: '*/30 * * * *',
    note: 'Manual review & rejection watcher',
  },
  fields: [
    { key: 'gameId', label: 'Game ID', placeholder: 'e.g. ABC123' },
    { key: 'buildCommand', label: 'Build Command', placeholder: 'npm run build:exampleportal' },
    { key: 'archivePath', label: 'Archive Path', placeholder: 'dist-exampleportal.zip' },
    { key: 'preAuthorizedPublish', label: 'Pre-authorize autonomous submit', type: 'boolean' },
    { key: 'watchEnabled', label: 'Enable approval & rejection watcher', type: 'boolean' },
    { key: 'watchCron', label: 'Watch schedule (cron)', placeholder: '*/30 * * * *' },
    { key: 'autoFixRejections', label: 'Auto-fix rejections via agent', type: 'boolean' },
  ],
  defaultConfig: {
    id: 'exampleportal',
    name: 'Example Portal',
    enabled: true,
    queueEnabled: true,          // true for review-gated portals
    keepOnlyNewestInQueue: true, // keep only the newest pending build
    watchEnabled: true,
    watchCron: '*/30 * * * *',
    detectRejections: true,
    autoFixRejections: true,
    maxRejectionAutoFixAttempts: 2,
    rejectionAutoFixCooldownMinutes: 60,
    preAuthorizedPublish: false, // always false by default
    playbook: '.coinbox/platforms/exampleportal.md',
    audit: {
      forbiddenFiles: ['playgama', 'gamepix'],
      forbiddenPatterns: ['playgama-bridge', 'integration\\.gamepix\\.com'],
      requiredFiles: ['index.html'],
    },
  },
}
```

## 2. Script CLI Contract (`<portalId>-publish.mjs` / `<portalId>-watch.mjs`)

Adapters implement these subcommands:

| Subcommand | Purpose |
| --- | --- |
| `status` | Verify session/auth health without mutating portal state. |
| `login` | Open a visible browser or OAuth flow for the developer to sign in manually. |
| `inspect` | Read current review phase, live release ID, and any rejection notes. |
| `upload` | Upload the audited build archive (only after `build-release.mjs` passes). |
| `watch` | Print a **single JSON line** on stdout describing current status. |

### Exit Codes

| Code | Meaning | Coinbox Action |
| ---: | --- | --- |
| `0` | OK (idle, waiting, or approved) | Update `*-watch-state.json`; alert Inbox on approval milestone. |
| `1` | Unexpected error | Record error state without retrying aggressively. |
| `2` | Unconfigured (missing game/app ID) | Mark `unconfigured`. |
| `3` | `auth_required` | Alert Inbox once and prompt user to click **Sign In**. |
| `4` | `captcha_blocked` | Stop immediately and alert Inbox for manual sign-in. |
| `5` | `rejected_needs_fix` | Deduplicate by `rejectionKey` and queue auto-fix if `fixable: true`. |

## 3. Single-Line JSON `watch` Output

```json
{
  "ok": true,
  "status": "rejected",
  "headline": "Rejected during moderation",
  "phase": "moderation",
  "rejection": {
    "rejectionKey": "mod-2027-01-01-abc",
    "code": "AUDIO_UNMUTED_DURING_AD",
    "summary": "Mute background audio while interstitial ads play.",
    "fixable": true
  }
}
```

- Set `fixable: false` for policy/account blocks that code edits cannot solve (alerts Inbox without spawning an agent).
- Always deduplicate rejections by a stable `rejectionKey` via `packages/platforms/watch-state.mjs`.
- **Never** attempt to solve or bypass CAPTCHAs, anti-bot gates, or login walls.

## 4. Build Queue & Isolation

- Review-gated portals (`MANUAL` / `MULTI_PHASE`) use `packages/platforms/build-queue.mjs` with `keepOnlyNewestInQueue: true` so newer tuning passes supersede stale queued builds instead of flooding review queues.
- Always isolate portal SDKs in `build:<portalId>` -> `dist-<portalId>/` and configure `audit.forbiddenFiles` / `audit.forbiddenPatterns`.
