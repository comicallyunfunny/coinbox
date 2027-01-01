# Star Hopper — Patch Notes (`run-0014` · `v0.4.2`)

- **Date:** 2027-01-01
- **Commit:** `a1b2c3d`
- **Experiment:** `wave2_pacing` (`control` vs `smooth_wave2`, 42 sessions)
- **Verdict:** **WIN** — promoted `smooth_wave2`

## Reconstructed Replay Drop-Off

```text
00:00.0  game_ready (viewport 390×844)
00:08.2  wave_1_cleared
00:14.0  wave_2_started  (burstCount: 6, intervalMs: 900)
00:18.4  player_died     ← 24% of bounces occurred here
00:18.6  session_end
```

## A/B Test Delta

| Metric | `control` | `smooth_wave2` | Delta | Target |
| --- | ---: | ---: | ---: | --- |
| Bounce Rate | 29.4% | **20.1%** | **-9.3 pp** | `< 25%` |
| Avg Playtime | 6.8 min | **8.9 min** | **+2.1 min** | `> 8 min` |
| Ad Shows / Play | 2.6 | **3.2** | **+0.6** | `> 3.0` |

## Code Diff

```diff
--- a/index.html
+++ b/index.html
@@ -30,3 +30,3 @@
       const WAVE_CONFIG = {
         wave1: { burstCount: 2, intervalMs: 1400 },
-        wave2: { burstCount: 6, intervalMs: 900 },
+        wave2: { burstCount: 3, intervalMs: 1200 }, // smooth_wave2 tuning
       };
```

## Revert

```bash
coinbox revert a1b2c3d --game star-hopper
```
