export interface PerformanceSampleInput {
  framesMs: number[];
  windowMs: number;
  targetFps?: number;
  jsErrorCount?: number;
  unhandledRejectionCount?: number;
  scene: string;
  contextId?: string;
  buildVersion: string;
}

export interface PerformanceSamplePayload {
  target_fps: number;
  window_ms: number;
  active_ms: number;
  frame_count: number;
  fps_avg: number;
  fps_p10: number;
  frame_time_p50_ms: number;
  frame_time_p95_ms: number;
  frame_time_p99_ms: number;
  frame_time_max_ms: number;
  frames_over_50ms: number;
  frames_over_100ms: number;
  frames_over_250ms: number;
  frames_over_500ms: number;
  frames_over_1000ms: number;
  js_error_count: number;
  unhandled_rejection_count: number;
  build_version: string;
  scene: string;
  context_id: string;
}

export function computePerformanceSample(input: PerformanceSampleInput): PerformanceSamplePayload {
  const frames = input.framesMs.filter((v) => Number.isFinite(v) && v > 0);
  const frameCount = frames.length;
  const sorted = [...frames].sort((a, b) => a - b);
  const activeMs = Math.round(sorted.reduce((acc, v) => acc + v, 0));
  const windowMs = Math.max(activeMs, Math.round(input.windowMs));
  const pickPct = (p: number): number => {
    if (frameCount === 0) return 0;
    const idx = Math.min(frameCount - 1, Math.floor((frameCount - 1) * p));
    return Math.round(sorted[idx]);
  };
  const p90Ms = pickPct(0.9);
  const fpsAvg = frameCount > 0 ? Math.min(240, Math.round((frameCount * 1000) / Math.max(1, activeMs))) : 0;
  const fpsP10 = p90Ms > 0 ? Math.min(240, Math.round(1000 / p90Ms)) : 0;

  let over50 = 0;
  let over100 = 0;
  let over250 = 0;
  let over500 = 0;
  let over1000 = 0;
  for (const ms of sorted) {
    if (ms > 50) over50++;
    if (ms > 100) over100++;
    if (ms > 250) over250++;
    if (ms > 500) over500++;
    if (ms > 1000) over1000++;
  }

  return {
    target_fps: input.targetFps ?? 60,
    window_ms: windowMs,
    active_ms: activeMs,
    frame_count: frameCount,
    fps_avg: fpsAvg,
    fps_p10: fpsP10,
    frame_time_p50_ms: pickPct(0.5),
    frame_time_p95_ms: pickPct(0.95),
    frame_time_p99_ms: pickPct(0.99),
    frame_time_max_ms: frameCount > 0 ? Math.round(sorted[frameCount - 1]) : 0,
    frames_over_50ms: over50,
    frames_over_100ms: over100,
    frames_over_250ms: over250,
    frames_over_500ms: over500,
    frames_over_1000ms: over1000,
    js_error_count: input.jsErrorCount ?? 0,
    unhandled_rejection_count: input.unhandledRejectionCount ?? 0,
    build_version: input.buildVersion,
    scene: input.scene,
    context_id: input.contextId || 'default',
  };
}

export function bucketSessionSec(sec: number): string {
  if (sec < 15) return '<15s';
  if (sec < 30) return '15-30s';
  if (sec < 60) return '30-60s';
  if (sec < 180) return '1-3m';
  if (sec < 600) return '3-10m';
  return '10m+';
}

export function bucketLoadMs(ms: number): string {
  if (ms < 500) return '<500ms';
  if (ms < 1500) return '500-1500ms';
  if (ms < 3000) return '1.5-3s';
  if (ms < 6000) return '3-6s';
  return '>6s';
}

export function computeReturnDayBucket(
  firstInstallAtMs: number,
  nowMs = Date.now()
): { daysSinceInstall: number; returnBucket: string } {
  const utcDayMs = 86_400_000;
  const installDay = Math.floor(firstInstallAtMs / utcDayMs);
  const todayDay = Math.floor(nowMs / utcDayMs);
  const daysSinceInstall = Math.max(0, Math.min(365, todayDay - installDay));
  let returnBucket = 'd0_repeat';
  if (daysSinceInstall === 0) returnBucket = 'd0_repeat';
  else if (daysSinceInstall === 1) returnBucket = 'd1';
  else if (daysSinceInstall <= 3) returnBucket = 'd2_3';
  else if (daysSinceInstall <= 6) returnBucket = 'd4_6';
  else if (daysSinceInstall <= 13) returnBucket = 'd7_13';
  else returnBucket = 'd14_plus';
  return { daysSinceInstall, returnBucket };
}

export function startFrameLoopSampler(opts: {
  buildVersion: string;
  getScene: () => string;
  getContextId?: () => string;
  windowMs?: number;
  onSample: (sample: PerformanceSamplePayload) => void;
}): () => void {
  const windowMs = opts.windowMs ?? 15_000;
  let frames: number[] = [];
  let lastTs = performance.now();
  let windowStart = lastTs;
  let stopped = false;
  let rafId = 0;

  const tick = (now: number) => {
    if (stopped) return;
    const dt = now - lastTs;
    lastTs = now;
    if (typeof document === 'undefined' || document.visibilityState === 'visible') {
      if (dt > 0 && dt < 5000) frames.push(dt);
      if (now - windowStart >= windowMs && frames.length >= 10) {
        opts.onSample(
          computePerformanceSample({
            framesMs: frames,
            windowMs: now - windowStart,
            scene: opts.getScene(),
            contextId: opts.getContextId?.(),
            buildVersion: opts.buildVersion,
          })
        );
        frames = [];
        windowStart = now;
      }
    }
    rafId = requestAnimationFrame(tick);
  };

  rafId = requestAnimationFrame(tick);
  return () => {
    stopped = true;
    cancelAnimationFrame(rafId);
  };
}
