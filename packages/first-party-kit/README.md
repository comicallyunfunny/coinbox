# First-Party Game Diagnostics, A/B & Replay Kit

Zero-dependency TypeScript source modules designed to be **copied directly into your game's `src/` folder** (no third-party npm packages, no external CDN scripts, no third-party tracker domains).

## Why Copy Into `src/`?
Many web game portals (GamePix, GX.games, Poki, CrazyGames, GameDistribution) strictly prohibit third-party analytics/ad SDKs. By bundling these small TypeScript modules directly with your game and posting exclusively to **your own Cloudflare Worker endpoint** (first-party diagnostics), your builds remain clean and portal-compliant.

## Files Included
- `diagnosticsConfig.ts` — Ingest URL, neutral app key, localStorage prefix, and per-platform kill switches.
- `DiagnosticsClient.ts` — Batched, gzip-compressed `fetch(keepalive)` / `<58KB` `sendBeacon` client with PII masking, error capture, localhost auto-disable, and GDPR/portal `disable()` kill switch.
- `ExperimentManager.ts` — Deterministic sticky FNV-1a multi-variant A/B/N testing with `?ab_<id>=<variant>` QA overrides.
- `PerformanceSampler.ts` — FPS, p50/p95/p99 frame-time, and stutter bucket sampling.
- `ReplayRecorder.ts` — Privacy-safe DOM/Canvas session replay recorder (never records text, inputs, URLs, or PII).
- `ReplayPlayer.ts` — Playback overlay & runtime bridge for Playwright `.webm`/`.mp4` video reconstruction.

## Quick Wire-Up
```ts
import { DiagnosticsClient } from './diagnostics/DiagnosticsClient';
import { ExperimentManager } from './diagnostics/ExperimentManager';
import { ReplayRecorder } from './diagnostics/ReplayRecorder';
import { EXPERIMENTS } from './data/experiments';

DiagnosticsClient.setAbGroupProvider(() => ExperimentManager.getActiveAbGroupTag());
DiagnosticsClient.init({ platform: 'web', gameVersion: '1.0.0' });

ExperimentManager.init(EXPERIMENTS, {
  onExposure: (expId, variant) =>
    DiagnosticsClient.sendEvent('custom', 'experiment_exposure', {
      exp_id: expId,
      variant,
      exp_arm: `${expId}:${variant}`,
    }),
});

ReplayRecorder.startSession({
  gameVersion: '1.0.0',
  seed: Date.now() >>> 0,
  abMap: ExperimentManager.getActiveAssignments(),
  sendEvent: (name, payload) => DiagnosticsClient.sendEvent('custom', name, payload),
  flush: () => DiagnosticsClient.flush(true),
});
```

## Portal Kill Switch
If a portal requests zero outbound diagnostic beacons for a build, flip its flag in `diagnosticsConfig.ts` to `false` or call `DiagnosticsClient.disable()` at runtime (e.g., on `SDK_GDPR_TRACKING`).
