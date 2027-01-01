export interface ReplayRuntimeConfig {
  seed: number;
  stateSnapshot?: Record<string, unknown>;
  abMap?: Record<string, string>;
  isMobile: boolean;
  isCoarse: boolean;
  anonymizedUserId?: string;
  anonymizedSessionId?: string;
  totalDurationMs?: number;
  vw?: number;
  vh?: number;
}

export type ReplayActivityState =
  | 'active'
  | 'ad'
  | 'portal_paused'
  | 'tab_hidden'
  | 'unfocused'
  | 'cursor_out'
  | 'idle';

export interface ReplayPlayerApi {
  setCursor: (x: number, y: number, pointerType?: number, pressed?: boolean) => void;
  flashClick: (x: number, y: number, label?: string) => void;
  setKeyBadge: (code: string, down: boolean) => void;
  setHudStatus: (opts: { timeMs?: number; totalMs?: number; scene?: string; vw?: number; vh?: number; banner?: string }) => void;
  setActivityState: (state: ReplayActivityState, detail?: string, elapsedMs?: number) => void;
  applyScroll: (targetName: string, scrollTop: number) => void;
  flashOtherKey: () => void;
  reconcileState: (x: number, y: number) => number;
}

interface ReplayWindow extends Window {
  __REPLAY_CONFIG__?: ReplayRuntimeConfig;
  __replayPlayer?: ReplayPlayerApi;
}

export function getReplayConfig(): ReplayRuntimeConfig | null {
  if (typeof window === 'undefined') return null;
  const cfg = (window as ReplayWindow).__REPLAY_CONFIG__;
  if (!cfg || typeof cfg !== 'object' || typeof cfg.seed !== 'number') return null;
  return cfg;
}

export function isReplayMode(): boolean {
  return getReplayConfig() !== null;
}

function formatClock(ms: number): string {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  const m = Math.floor(totalSec / 60);
  const s = totalSec % 60;
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

export function mountReplayOverlay(opts?: {
  reconcileState?: (x: number, y: number) => number;
}): void {
  if (!isReplayMode() || typeof document === 'undefined') return;
  if ((window as ReplayWindow).__replayPlayer) return;

  const cfg = getReplayConfig()!;
  let hudState = {
    timeMs: 0,
    totalMs: Math.max(0, Math.round(cfg.totalDurationMs || 0)),
    scene: 'HOME',
    vw: Math.round(cfg.vw || window.innerWidth || 1280),
    vh: Math.round(cfg.vh || window.innerHeight || 720),
    banner: '',
  };

  const root = document.createElement('div');
  root.id = 'replay-overlay-root';
  root.style.cssText =
    'position:fixed;inset:0;pointer-events:none;z-index:999999;overflow:hidden;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;';

  const cursorEl = document.createElement('div');
  cursorEl.style.cssText =
    'position:fixed;left:0;top:0;transform:translate(-100px,-100px);pointer-events:none;transition:opacity 0.1s;';
  cursorEl.innerHTML = cfg.isMobile
    ? `<div style="width:26px;height:26px;border-radius:50%;border:3px solid #38bdf8;background:rgba(56,189,248,0.28);transform:translate(-50%,-50%);"></div>`
    : `<svg width="26" height="26" viewBox="0 0 24 24" style="filter:drop-shadow(0 2px 4px rgba(0,0,0,0.75));"><path d="M3 2L19 11L11.5 13L8.5 21L3 2Z" fill="#fde047" stroke="#0f172a" stroke-width="1.8" stroke-linejoin="round"/></svg>`;
  root.appendChild(cursorEl);

  const hudEl = document.createElement('div');
  hudEl.style.cssText =
    'position:fixed;top:8px;right:8px;padding:4px 10px;border-radius:999px;background:rgba(2,6,23,0.8);border:1px solid rgba(56,189,248,0.55);color:#e0f2fe;font-size:11px;font-weight:700;';
  root.appendChild(hudEl);

  const stateOverlay = document.createElement('div');
  stateOverlay.style.cssText =
    'display:none;position:fixed;inset:0;background:rgba(2,6,23,0.6);align-items:center;justify-content:center;';
  const stateBadge = document.createElement('div');
  stateBadge.style.cssText =
    'padding:10px 18px;border-radius:10px;background:rgba(15,23,42,0.92);border:2px solid #f59e0b;color:#fef3c7;font-size:13px;font-weight:800;';
  stateOverlay.appendChild(stateBadge);
  root.appendChild(stateOverlay);

  const statePill = document.createElement('div');
  statePill.style.cssText =
    'display:none;position:fixed;top:38px;left:50%;transform:translateX(-50%);padding:4px 12px;border-radius:999px;background:rgba(15,23,42,0.88);border:1px solid rgba(148,163,184,0.65);color:#e2e8f0;font-size:11px;font-weight:700;';
  root.appendChild(statePill);

  const keysEl = document.createElement('div');
  keysEl.style.cssText = 'position:fixed;bottom:10px;left:10px;display:flex;gap:5px;align-items:center;';
  root.appendChild(keysEl);

  const activeKeys = new Set<string>();
  const renderHud = () => {
    hudEl.textContent = `REPLAY • ${cfg.anonymizedUserId || 'anon'} • ${hudState.vw}x${hudState.vh} • ${formatClock(hudState.timeMs)} / ${formatClock(hudState.totalMs)} • ${hudState.scene.toUpperCase()}`;
  };
  const renderKeys = () => {
    keysEl.innerHTML = Array.from(activeKeys)
      .map(
        (k) =>
          `<span style="padding:3px 7px;border-radius:5px;background:rgba(15,23,42,0.85);border:1px solid #38bdf8;color:#f8fafc;font:700 11px monospace">${k}</span>`
      )
      .join('');
  };

  document.body.appendChild(root);
  renderHud();

  (window as ReplayWindow).__replayPlayer = {
    setCursor(x, y, _pt, pressed) {
      cursorEl.style.transform = `translate(${x}px, ${y}px) scale(${pressed ? 0.85 : 1})`;
    },
    flashClick(x, y, label) {
      const ring = document.createElement('div');
      ring.style.cssText = `position:fixed;left:${x}px;top:${y}px;width:12px;height:12px;border-radius:50%;border:3px solid #fde047;transform:translate(-50%,-50%) scale(1);opacity:1;transition:transform 0.4s ease-out,opacity 0.4s ease-out;`;
      root.appendChild(ring);
      requestAnimationFrame(() => {
        ring.style.transform = 'translate(-50%,-50%) scale(4)';
        ring.style.opacity = '0';
      });
      setTimeout(() => ring.remove(), 450);
      if (label && label !== 'other') {
        const tag = document.createElement('div');
        tag.textContent = label;
        tag.style.cssText = `position:fixed;left:${x + 12}px;top:${Math.max(8, y - 24)}px;padding:2px 6px;border-radius:4px;background:rgba(15,23,42,0.88);color:#fef08a;font-size:10px;font-weight:700;`;
        root.appendChild(tag);
        setTimeout(() => tag.remove(), 900);
      }
    },
    setKeyBadge(code, down) {
      if (down) activeKeys.add(code);
      else activeKeys.delete(code);
      renderKeys();
    },
    setHudStatus(patch) {
      hudState = { ...hudState, ...patch };
      renderHud();
    },
    setActivityState(state, detail, elapsedMs) {
      const secs = typeof elapsedMs === 'number' && elapsedMs >= 1000 ? ` • ${Math.floor(elapsedMs / 1000)}s` : '';
      cursorEl.style.opacity = state === 'active' ? '1' : '0.35';
      if (state === 'active') {
        stateOverlay.style.display = 'none';
        statePill.style.display = 'none';
      } else if (state === 'ad' || state === 'portal_paused' || state === 'tab_hidden') {
        statePill.style.display = 'none';
        stateOverlay.style.display = 'flex';
        stateBadge.textContent =
          state === 'ad'
            ? `AD PLAYING${detail ? ` (${detail})` : ''}${secs}`
            : state === 'portal_paused'
            ? `PORTAL PAUSED${secs}`
            : `TAB HIDDEN / SWITCHED AWAY${secs}`;
      } else {
        stateOverlay.style.display = 'none';
        statePill.style.display = 'block';
        statePill.textContent =
          state === 'unfocused'
            ? `WINDOW UNFOCUSED${secs}`
            : state === 'cursor_out'
            ? `CURSOR OUTSIDE FRAME${secs}`
            : `USER IDLE${secs}`;
      }
    },
    applyScroll(targetName, scrollTop) {
      const el =
        document.querySelector<HTMLElement>(`[data-replay-scroll="${targetName}"]`) ||
        document.getElementById(targetName);
      if (el) el.scrollTop = Math.max(0, Math.round(scrollTop));
    },
    flashOtherKey() {
      activeKeys.add('KEY');
      renderKeys();
      setTimeout(() => {
        activeKeys.delete('KEY');
        renderKeys();
      }, 350);
    },
    reconcileState(x, y) {
      return opts?.reconcileState ? opts.reconcileState(x, y) : 0;
    },
  };
}
