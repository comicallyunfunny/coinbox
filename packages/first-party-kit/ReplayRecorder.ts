import { isReplayMode } from './ReplayPlayer';

export const REPLAY_SCHEMA_VERSION = 1;

export const REPLAY_OP = {
  PM: 1, // pointermove [dt, 1, x, y, pointerType(0=mouse,1=touch)]
  PD: 2, // pointerdown [dt, 2, x, y, targetCode, pointerType, button]
  PU: 3, // pointerup   [dt, 3, x, y, pointerType]
  CL: 4, // click       [dt, 4, x, y, targetCode, subId?]
  KD: 5, // keydown     [dt, 5, keyCodeIdx]
  KU: 6, // keyup       [dt, 6, keyCodeIdx]
  RS: 7, // resize      [dt, 7, vw, vh, dprX10]
  SC: 8, // scene       [dt, 8, sceneCode, seq, seed, contextCode]
  AD: 9, // ad outcome  [dt, 9, adType(0=int,1=rew), placement, rewarded(0|1), durMs]
  ST: 10, // state sync [dt, 10, x, y, valueA, valueB, valueC]
  VS: 11, // visibility [dt, 11, visible(0|1)]
  FC: 13, // focus/frame[dt, 13, code(0=blur,1=focus,2=pointer_left,3=pointer_entered)]
  EP: 14, // ext pause  [dt, 14, paused(0|1), reasonCode]
  AS: 15, // ad started [dt, 15, adType(0=int,1=rew,2=portal), placement]
  WH: 16, // scroll     [dt, 16, scrollTargetCode, scrollTopPx]
  OK: 17, // other key  [dt, 17, 1] (anonymized non-whitelisted key tick)
} as const;

export const REPLAY_PAUSE_REASON = [
  'unknown',
  'portal_pause',
  'ad_open',
  'hidden',
  'focus_lost',
] as const;

export const REPLAY_KEY_TABLE = [
  'KeyW', 'KeyA', 'KeyS', 'KeyD',
  'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight',
  'Space', 'ShiftLeft', 'ShiftRight', 'Enter', 'Escape',
  'KeyE', 'KeyF', 'KeyM', 'KeyP', 'KeyQ', 'KeyR',
  'Digit0', 'Digit1', 'Digit2', 'Digit3', 'Digit4',
  'Digit5', 'Digit6', 'Digit7', 'Digit8', 'Digit9',
] as const;

const KEY_CODE_MAP = new Map<string, number>();
REPLAY_KEY_TABLE.forEach((code, idx) => KEY_CODE_MAP.set(code, idx));

export type ReplayOpTuple = Array<number | string>;

export interface ReplayInitPayload {
  rver: number;
  bv: string;
  seed: number;
  vw: number;
  vh: number;
  dpr: number;
  mob: number;
  coarse: number;
  t_boot: number;
  ab_map: Record<string, string>;
  returning: number;
  foc: number;
  vis: number;
  targets: string[];
  scroll_targets: string[];
  scenes: string[];
  state_s: Record<string, unknown>;
}

export interface ReplayStartOpts {
  gameVersion: string;
  seed: number;
  isMobile?: boolean;
  isCoarse?: boolean;
  bootLoadMs?: number;
  isReturning?: boolean;
  abMap?: Record<string, string>;
  targets?: string[];
  scrollTargets?: string[];
  scenes?: string[];
  getStateSnapshot?: () => Record<string, unknown>;
  sendEvent: (name: string, payload: Record<string, unknown>) => void;
  flush?: () => void;
}

const MAX_OPS_PER_CHUNK = 50;
const FLUSH_INTERVAL_MS = 4000;
const MAX_CHUNKS = 220;
const MAX_DURATION_MS = 15 * 60 * 1000;
const MAX_TABLE_SIZE = 64;

/**
 * Privacy-safe generic DOM/Canvas session replay recorder.
 * Never reads textContent, innerText, value, href, or typed strings.
 */
class ReplayRecorderImpl {
  private active = false;
  private startPerfMs = 0;
  private lastOpMs = 0;
  private chunkT0 = 0;
  private seq = 0;
  private ops: ReplayOpTuple[] = [];
  private flushTimer: ReturnType<typeof setTimeout> | null = null;
  private lastMoveAt = 0;
  private lastMoveX = -9999;
  private lastMoveY = -9999;
  private isDragging = false;
  private lastStateSyncAt = 0;
  private lastOtherKeyAt = 0;
  private lastScrollAt = 0;
  private lastScrollTop = new Map<number, number>();
  private lastPauseKey = '';
  private targetMap = new Map<string, number>();
  private scrollTargetMap = new Map<string, number>();
  private sceneMap = new Map<string, number>();
  private sendEventFn: ((name: string, payload: Record<string, unknown>) => void) | null = null;
  private flushFn: (() => void) | null = null;
  private cleanups: Array<() => void> = [];

  public startSession(opts: ReplayStartOpts): void {
    if (this.active || isReplayMode() || typeof window === 'undefined') return;
    this.active = true;
    this.sendEventFn = opts.sendEvent;
    this.flushFn = opts.flush || null;
    this.startPerfMs = typeof performance !== 'undefined' ? performance.now() : Date.now();
    this.lastOpMs = 0;
    this.chunkT0 = 0;
    this.seq = 0;
    this.ops = [];

    const targets = ['other', ...(opts.targets || ['canvas', 'button'])].slice(0, MAX_TABLE_SIZE);
    const scrollTargets = ['other', ...(opts.scrollTargets || [])].slice(0, MAX_TABLE_SIZE);
    const scenes = ['home', ...(opts.scenes || ['play', 'pause', 'gameover'])].slice(0, MAX_TABLE_SIZE);

    this.targetMap = new Map(targets.map((t, i) => [t, i]));
    this.scrollTargetMap = new Map(scrollTargets.map((t, i) => [t, i]));
    this.sceneMap = new Map(scenes.map((s, i) => [s, i]));

    const vw = Math.max(1, Math.round(window.innerWidth || 1280));
    const vh = Math.max(1, Math.round(window.innerHeight || 720));
    const dpr = Math.round(Math.min(3, Math.max(1, window.devicePixelRatio || 1)) * 10) / 10;

    const initPayload: ReplayInitPayload = {
      rver: REPLAY_SCHEMA_VERSION,
      bv: opts.gameVersion,
      seed: Math.floor(opts.seed) >>> 0,
      vw,
      vh,
      dpr,
      mob: opts.isMobile ? 1 : 0,
      coarse: opts.isCoarse ? 1 : 0,
      t_boot: Math.max(0, Math.round(opts.bootLoadMs ?? 0)),
      ab_map: { ...(opts.abMap || {}) },
      returning: opts.isReturning ? 1 : 0,
      foc: typeof document !== 'undefined' && typeof document.hasFocus === 'function' ? (document.hasFocus() ? 1 : 0) : 1,
      vis: typeof document !== 'undefined' && document.hidden ? 0 : 1,
      targets,
      scroll_targets: scrollTargets,
      scenes,
      state_s: opts.getStateSnapshot ? opts.getStateSnapshot() : {},
    };

    this.sendEventFn('replay_init', initPayload as unknown as Record<string, unknown>);
    this.bindListeners();
  }

  private classifyTarget(el: Element | null): { code: number; subId: string } {
    let cur: Element | null = el;
    for (let depth = 0; depth < 6 && cur; depth++) {
      const ds = (cur as HTMLElement).dataset;
      if (ds?.replayTarget) {
        const hit = this.targetMap.get(ds.replayTarget);
        if (hit !== undefined) {
          return { code: hit, subId: ds.replaySub ? String(ds.replaySub).slice(0, 24) : '' };
        }
      }
      if (cur.id) {
        const hit = this.targetMap.get(cur.id);
        if (hit !== undefined) return { code: hit, subId: '' };
      }
      const tag = cur.tagName.toLowerCase();
      if (tag === 'canvas') return { code: this.targetMap.get('canvas') ?? 0, subId: '' };
      if (tag === 'button') return { code: this.targetMap.get('button') ?? 0, subId: '' };
      cur = cur.parentElement;
    }
    return { code: 0, subId: '' };
  }

  private classifyScroll(el: Element | null): number {
    let cur: Element | null = el;
    for (let depth = 0; depth < 6 && cur; depth++) {
      const ds = (cur as HTMLElement).dataset;
      if (ds?.replayScroll) {
        const hit = this.scrollTargetMap.get(ds.replayScroll);
        if (hit !== undefined) return hit;
      }
      if (cur.id) {
        const hit = this.scrollTargetMap.get(cur.id);
        if (hit !== undefined) return hit;
      }
      cur = cur.parentElement;
    }
    return 0;
  }

  private nowOffsetMs(): number {
    const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
    return Math.max(0, Math.round(now - this.startPerfMs));
  }

  private canRecord(): boolean {
    return this.active && this.seq < MAX_CHUNKS && this.nowOffsetMs() <= MAX_DURATION_MS;
  }

  private pushOp(tAbs: number, body: ReplayOpTuple): void {
    if (!this.canRecord()) return;
    if (this.ops.length === 0) {
      this.chunkT0 = tAbs;
      this.lastOpMs = tAbs;
    }
    const dt = Math.max(0, tAbs - this.lastOpMs);
    this.lastOpMs = tAbs;
    this.ops.push([dt, ...body]);
    if (this.ops.length >= MAX_OPS_PER_CHUNK) {
      this.flush();
    } else if (this.flushTimer === null) {
      this.flushTimer = globalThis.setTimeout(() => this.flush(), FLUSH_INTERVAL_MS);
    }
  }

  private bindListeners(): void {
    const onPointerMove = (e: PointerEvent) => {
      if (!this.canRecord()) return;
      const t = this.nowOffsetMs();
      const x = Math.round(e.clientX);
      const y = Math.round(e.clientY);
      const dist = Math.hypot(x - this.lastMoveX, y - this.lastMoveY);
      const minInterval = this.isDragging ? 40 : 80;
      if (dist < (this.isDragging ? 4 : 6) || t - this.lastMoveAt < minInterval) return;
      this.lastMoveAt = t;
      this.lastMoveX = x;
      this.lastMoveY = y;
      this.pushOp(t, [REPLAY_OP.PM, x, y, e.pointerType === 'touch' ? 1 : 0]);
    };

    const onPointerDown = (e: PointerEvent) => {
      if (!this.canRecord()) return;
      this.isDragging = true;
      const { code } = this.classifyTarget(e.target as Element | null);
      this.pushOp(this.nowOffsetMs(), [
        REPLAY_OP.PD,
        Math.round(e.clientX),
        Math.round(e.clientY),
        code,
        e.pointerType === 'touch' ? 1 : 0,
        e.button ?? 0,
      ]);
    };

    const onPointerUp = (e: PointerEvent) => {
      if (!this.canRecord()) return;
      this.isDragging = false;
      this.pushOp(this.nowOffsetMs(), [
        REPLAY_OP.PU,
        Math.round(e.clientX),
        Math.round(e.clientY),
        e.pointerType === 'touch' ? 1 : 0,
      ]);
    };

    const onClick = (e: MouseEvent) => {
      if (!this.canRecord()) return;
      const { code, subId } = this.classifyTarget(e.target as Element | null);
      const tuple: ReplayOpTuple = [REPLAY_OP.CL, Math.round(e.clientX), Math.round(e.clientY), code];
      if (subId) tuple.push(subId);
      this.pushOp(this.nowOffsetMs(), tuple);
    };

    const onKeyDown = (e: KeyboardEvent) => {
      if (!this.canRecord() || e.repeat) return;
      const idx = KEY_CODE_MAP.get(e.code);
      if (idx === undefined) {
        const t = this.nowOffsetMs();
        if (t - this.lastOtherKeyAt >= 250) {
          this.lastOtherKeyAt = t;
          this.pushOp(t, [REPLAY_OP.OK, 1]);
        }
        return;
      }
      this.pushOp(this.nowOffsetMs(), [REPLAY_OP.KD, idx]);
    };

    const onKeyUp = (e: KeyboardEvent) => {
      if (!this.canRecord()) return;
      const idx = KEY_CODE_MAP.get(e.code);
      if (idx !== undefined) this.pushOp(this.nowOffsetMs(), [REPLAY_OP.KU, idx]);
    };

    const onResize = () => {
      if (!this.canRecord()) return;
      const vw = Math.max(1, Math.round(window.innerWidth || 1280));
      const vh = Math.max(1, Math.round(window.innerHeight || 720));
      const dprX10 = Math.round(Math.min(3, Math.max(1, window.devicePixelRatio || 1)) * 10);
      this.pushOp(this.nowOffsetMs(), [REPLAY_OP.RS, vw, vh, dprX10]);
    };

    const onVisibility = () => {
      if (!this.active) return;
      this.pushOp(this.nowOffsetMs(), [REPLAY_OP.VS, document.hidden ? 0 : 1]);
      if (document.hidden) {
        this.flush();
        this.flushFn?.();
      }
    };

    const onBlur = () => {
      this.pushOp(this.nowOffsetMs(), [REPLAY_OP.FC, 0]);
      this.flush();
    };
    const onFocus = () => this.pushOp(this.nowOffsetMs(), [REPLAY_OP.FC, 1]);
    const onLeave = () => this.pushOp(this.nowOffsetMs(), [REPLAY_OP.FC, 2]);
    const onEnter = () => this.pushOp(this.nowOffsetMs(), [REPLAY_OP.FC, 3]);
    const onPageHide = () => {
      this.flush();
      this.flushFn?.();
    };
    const onScroll = (e: Event) => {
      if (!this.canRecord()) return;
      const target = e.target as HTMLElement | null;
      if (!target || typeof target.scrollTop !== 'number') return;
      const t = this.nowOffsetMs();
      if (t - this.lastScrollAt < 120) return;
      const code = this.classifyScroll(target);
      const top = Math.round(target.scrollTop);
      const prev = this.lastScrollTop.get(code);
      if (prev !== undefined && Math.abs(top - prev) < 12) return;
      this.lastScrollAt = t;
      this.lastScrollTop.set(code, top);
      this.pushOp(t, [REPLAY_OP.WH, code, top]);
    };

    window.addEventListener('pointermove', onPointerMove, { capture: true, passive: true });
    window.addEventListener('pointerdown', onPointerDown, { capture: true, passive: true });
    window.addEventListener('pointerup', onPointerUp, { capture: true, passive: true });
    window.addEventListener('click', onClick, { capture: true, passive: true });
    window.addEventListener('keydown', onKeyDown, { capture: true, passive: true });
    window.addEventListener('keyup', onKeyUp, { capture: true, passive: true });
    window.addEventListener('resize', onResize, { passive: true });
    window.addEventListener('blur', onBlur, { passive: true });
    window.addEventListener('focus', onFocus, { passive: true });
    window.addEventListener('pagehide', onPageHide);
    document.addEventListener('visibilitychange', onVisibility);
    document.addEventListener('scroll', onScroll, { capture: true, passive: true });
    document.documentElement?.addEventListener('pointerleave', onLeave, { passive: true });
    document.documentElement?.addEventListener('pointerenter', onEnter, { passive: true });

    this.cleanups.push(
      () => window.removeEventListener('pointermove', onPointerMove, true),
      () => window.removeEventListener('pointerdown', onPointerDown, true),
      () => window.removeEventListener('pointerup', onPointerUp, true),
      () => window.removeEventListener('click', onClick, true),
      () => window.removeEventListener('keydown', onKeyDown, true),
      () => window.removeEventListener('keyup', onKeyUp, true),
      () => window.removeEventListener('resize', onResize),
      () => window.removeEventListener('blur', onBlur),
      () => window.removeEventListener('focus', onFocus),
      () => window.removeEventListener('pagehide', onPageHide),
      () => document.removeEventListener('visibilitychange', onVisibility),
      () => document.removeEventListener('scroll', onScroll, true),
      () => document.documentElement?.removeEventListener('pointerleave', onLeave),
      () => document.documentElement?.removeEventListener('pointerenter', onEnter)
    );
  }

  public recordSceneAnchor(scene: string, seq = 0, seed = 0, contextCode = 0): void {
    if (!this.canRecord()) return;
    const sc = this.sceneMap.get(scene) ?? 0;
    this.pushOp(this.nowOffsetMs(), [REPLAY_OP.SC, sc, Math.floor(seq), Math.floor(seed) >>> 0, Math.floor(contextCode)]);
    this.flush();
  }

  public recordAdStart(adType: 'interstitial' | 'rewarded' | 'portal', placement = 'unknown'): void {
    if (!this.canRecord()) return;
    const code = adType === 'rewarded' ? 1 : adType === 'portal' ? 2 : 0;
    this.pushOp(this.nowOffsetMs(), [REPLAY_OP.AS, code, String(placement).slice(0, 32)]);
    this.flush();
  }

  public recordAdOutcome(
    adType: 'interstitial' | 'rewarded',
    placement: string,
    rewarded: boolean,
    durationMs: number
  ): void {
    if (!this.canRecord()) return;
    this.pushOp(this.nowOffsetMs(), [
      REPLAY_OP.AD,
      adType === 'rewarded' ? 1 : 0,
      String(placement).slice(0, 32),
      rewarded ? 1 : 0,
      Math.max(0, Math.round(durationMs)),
    ]);
  }

  public recordExternalPause(paused: boolean, reason: (typeof REPLAY_PAUSE_REASON)[number] = 'unknown'): void {
    if (!this.canRecord()) return;
    const code = Math.max(0, REPLAY_PAUSE_REASON.indexOf(reason));
    const key = `${paused ? 1 : 0}:${code}`;
    if (key === this.lastPauseKey) return;
    this.lastPauseKey = key;
    this.pushOp(this.nowOffsetMs(), [REPLAY_OP.EP, paused ? 1 : 0, code]);
    if (paused) this.flush();
  }

  public recordStateSync(x: number, y: number, a = 0, b = 0, c = 0): void {
    if (!this.canRecord()) return;
    const t = this.nowOffsetMs();
    if (t - this.lastStateSyncAt < 2800) return;
    this.lastStateSyncAt = t;
    this.pushOp(t, [REPLAY_OP.ST, Math.round(x), Math.round(y), Math.round(a), Math.round(b), Math.round(c)]);
  }

  public flush(): void {
    if (this.flushTimer !== null) {
      globalThis.clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    if (!this.active || this.ops.length === 0 || !this.sendEventFn) return;
    const chunk = {
      rver: REPLAY_SCHEMA_VERSION,
      seq: this.seq++,
      t0: this.chunkT0,
      ops: this.ops.splice(0, this.ops.length),
    };
    this.sendEventFn('replay_chunk', chunk as unknown as Record<string, unknown>);
  }

  public stop(): void {
    this.flush();
    for (const fn of this.cleanups.splice(0)) fn();
    this.active = false;
  }
}

export const ReplayRecorder = new ReplayRecorderImpl();
