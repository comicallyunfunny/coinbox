import {
  DIAGNOSTICS_APP_KEY,
  DIAGNOSTICS_INGEST_URL,
  DIAGNOSTICS_PLATFORM_ENABLED,
  DIAGNOSTICS_STORAGE_PREFIX,
  DiagnosticsPlatform,
} from './diagnosticsConfig';
import { isReplayMode } from './ReplayPlayer';

const ANON_ID_KEY = `${DIAGNOSTICS_STORAGE_PREFIX}_anon_id`;
const FLUSH_INTERVAL_MS = 15_000;
const PING_INTERVAL_MS = 30_000;
const MAX_ERRORS_PER_SESSION = 50;
const MAX_BEACON_BYTES = 58_000;

export interface DiagnosticEventItem {
  kind: 'standard' | 'custom' | 'system';
  name: string;
  ts: number;
  data: Record<string, unknown>;
}

export interface DiagnosticErrorItem {
  type: 'error' | 'unhandledrejection' | 'console_error' | 'resource_error';
  message: string;
  source?: string;
  line?: number;
  col?: number;
  stack?: string;
  ts: number;
  count: number;
}

export interface DiagnosticsInitOpts {
  platform: DiagnosticsPlatform;
  gameVersion: string;
  deviceType?: string;
  deviceOs?: string;
  endpointOverride?: string;
  appKeyOverride?: string;
}

function generateId(): string {
  try {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
      return crypto.randomUUID();
    }
  } catch {
    // fallback
  }
  return `id-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

function getOrCreateAnonId(): string {
  try {
    const existing = localStorage.getItem(ANON_ID_KEY);
    if (existing && existing.length >= 8 && existing.length <= 128) return existing;
    const fresh = generateId();
    localStorage.setItem(ANON_ID_KEY, fresh);
    return fresh;
  } catch {
    return generateId();
  }
}

function maskSensitive(text: string): string {
  return String(text || '')
    .slice(0, 400)
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '<email>')
    .replace(/https?:\/\/[^\s/]+/gi, 'https://<host>')
    .replace(/\b\d{4,}\b/g, '#');
}

function detectDeviceOs(): string {
  if (typeof navigator === 'undefined') return 'unknown';
  const ua = navigator.userAgent || '';
  if (/android/i.test(ua)) return 'android';
  if (/iphone|ipad|ipod/i.test(ua)) return 'ios';
  if (/windows/i.test(ua)) return 'windows';
  if (/mac os x|macintosh/i.test(ua)) return 'macos';
  if (/linux/i.test(ua)) return 'linux';
  return 'unknown';
}

function detectDeviceType(): string {
  if (typeof navigator === 'undefined') return 'unknown';
  const ua = navigator.userAgent || '';
  if (/ipad|tablet/i.test(ua)) return 'tablet';
  if (/mobi|android|iphone|ipod/i.test(ua)) return 'mobile';
  return 'desktop';
}

class DiagnosticsClientImpl {
  private active = false;
  private initialized = false;
  private endpoint = '';
  private appKey = DIAGNOSTICS_APP_KEY;
  private platform: DiagnosticsPlatform = 'web';
  private gameVersion = '0.0.0';
  private deviceType = 'unknown';
  private deviceOs = 'unknown';
  private anonId = '';
  private sessionId = '';
  private eventQueue: DiagnosticEventItem[] = [];
  private errorQueue: DiagnosticErrorItem[] = [];
  private seenErrors = new Set<string>();
  private errorCount = 0;
  private flushTimer: ReturnType<typeof setInterval> | null = null;
  private pingTimer: ReturnType<typeof setInterval> | null = null;
  private sessionEndSent = false;
  private listenersBound = false;
  private origConsoleError: ((...args: unknown[]) => void) | null = null;
  private abGroupProvider: (() => string) | null = null;

  public setAbGroupProvider(fn: () => string): void {
    this.abGroupProvider = fn;
  }

  public init(opts: DiagnosticsInitOpts): void {
    if (this.initialized) return;
    this.initialized = true;
    this.platform = opts.platform;
    this.gameVersion = opts.gameVersion;
    this.deviceType = opts.deviceType || detectDeviceType();
    this.deviceOs = opts.deviceOs || detectDeviceOs();
    this.appKey = opts.appKeyOverride ?? DIAGNOSTICS_APP_KEY;

    if (isReplayMode()) return;
    if (!DIAGNOSTICS_PLATFORM_ENABLED[opts.platform]) return;

    const winOverride =
      typeof window !== 'undefined'
        ? (window as unknown as { __DIAGNOSTICS_URL__?: string }).__DIAGNOSTICS_URL__
        : undefined;
    const rawEndpoint =
      opts.endpointOverride !== undefined
        ? opts.endpointOverride
        : winOverride ?? DIAGNOSTICS_INGEST_URL;
    if (!rawEndpoint) return;

    if (!opts.endpointOverride && !winOverride) {
      if (typeof window === 'undefined') return;
      const host = (window.location?.hostname || '').toLowerCase();
      if (host === 'localhost' || host === '127.0.0.1' || window.location?.protocol === 'file:') {
        return;
      }
    }

    this.endpoint = rawEndpoint.replace(/\/+$/, '');
    this.anonId = getOrCreateAnonId();
    this.sessionId = generateId();
    this.active = true;
    this.sessionEndSent = false;

    this.sendEvent('system', 'core_initialization_started', {});
    this.bindLifecycleAndErrors();

    this.flushTimer = globalThis.setInterval(() => this.flush(false), FLUSH_INTERVAL_MS);
    this.pingTimer = globalThis.setInterval(() => {
      if (typeof document !== 'undefined' && document.visibilityState === 'visible') {
        this.sendEvent('system', 'core_ping', {});
      }
    }, PING_INTERVAL_MS);
  }

  public isActive(): boolean {
    return this.active;
  }

  public setPlatform(platform: DiagnosticsPlatform): void {
    this.platform = platform;
    if (!DIAGNOSTICS_PLATFORM_ENABLED[platform]) {
      this.disable();
    }
  }

  public disable(): void {
    this.active = false;
    if (this.flushTimer !== null) {
      globalThis.clearInterval(this.flushTimer);
      this.flushTimer = null;
    }
    if (this.pingTimer !== null) {
      globalThis.clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
    this.eventQueue = [];
    this.errorQueue = [];
  }

  public sendEvent(
    kind: 'standard' | 'custom' | 'system',
    name: string,
    data: Record<string, unknown> = {}
  ): void {
    if (!this.active || !name) return;
    const enriched =
      this.abGroupProvider && !('ab_group' in data)
        ? { ab_group: this.abGroupProvider(), ...data }
        : data;
    this.eventQueue.push({ kind, name, ts: Date.now(), data: enriched });
    if (this.eventQueue.length > 500) {
      this.eventQueue.shift();
    }
    if (this.eventQueue.length >= 40) {
      this.flush(false);
    }
  }

  public recordError(err: Omit<DiagnosticErrorItem, 'ts' | 'count'>): void {
    if (!this.active || this.errorCount >= MAX_ERRORS_PER_SESSION) return;
    const maskedMsg = maskSensitive(err.message);
    const key = `${err.type}|${maskedMsg}|${err.source || ''}:${err.line || 0}`;
    if (this.seenErrors.has(key)) return;
    this.seenErrors.add(key);
    this.errorCount += 1;
    this.errorQueue.push({
      type: err.type,
      message: maskedMsg,
      source: err.source ? maskSensitive(err.source).slice(0, 180) : undefined,
      line: err.line || 0,
      col: err.col || 0,
      stack: err.stack ? String(err.stack).slice(0, 1200) : undefined,
      ts: Date.now(),
      count: 1,
    });
  }

  private buildMeta(): Record<string, unknown> {
    const vw = typeof window !== 'undefined' ? Math.round(window.innerWidth || 0) : 0;
    const vh = typeof window !== 'undefined' ? Math.round(window.innerHeight || 0) : 0;
    const dpr =
      typeof window !== 'undefined'
        ? Math.round(Math.min(3, Math.max(1, window.devicePixelRatio || 1)) * 10) / 10
        : 1;
    return {
      app_key: this.appKey,
      anon_id: this.anonId,
      session_id: this.sessionId,
      platform: this.platform,
      game_version: this.gameVersion,
      device_type: this.deviceType,
      device_os: this.deviceOs,
      ab_group: this.abGroupProvider ? this.abGroupProvider() : 'none',
      vw,
      vh,
      dpr,
    };
  }

  public flush(useBeacon = false): void {
    if (!this.active || !this.endpoint) return;
    if (this.eventQueue.length === 0 && this.errorQueue.length === 0) return;

    const events = this.eventQueue.splice(0, this.eventQueue.length);
    const errors = this.errorQueue.splice(0, this.errorQueue.length);
    const meta = this.buildMeta();

    if (useBeacon && typeof navigator !== 'undefined' && typeof navigator.sendBeacon === 'function') {
      let idx = 0;
      let errSent = false;
      while (idx < events.length || (!errSent && errors.length > 0)) {
        const chunk: DiagnosticEventItem[] = [];
        let size = 300;
        while (idx < events.length && chunk.length < 40) {
          const ev = events[idx];
          const evLen = JSON.stringify(ev).length;
          if (chunk.length > 0 && size + evLen > MAX_BEACON_BYTES) break;
          chunk.push(ev);
          size += evLen;
          idx += 1;
        }
        const chunkErrors = !errSent && size < MAX_BEACON_BYTES - 4000 ? ((errSent = true), errors) : [];
        const body = JSON.stringify({ meta, events: chunk, errors: chunkErrors });
        try {
          navigator.sendBeacon(this.endpoint, new Blob([body], { type: 'application/json' }));
        } catch {
          // ignore
        }
        if (chunk.length === 0 && errSent) break;
      }
      return;
    }

    const bodyJson = JSON.stringify({ meta, events, errors });
    const sendPlain = () =>
      fetch(this.endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-App-Key': this.appKey,
        },
        body: bodyJson,
        keepalive: true,
      }).catch(() => {});

    if (typeof CompressionStream !== 'undefined' && typeof Blob !== 'undefined') {
      try {
        const stream = new Blob([bodyJson]).stream().pipeThrough(new CompressionStream('gzip'));
        void new Response(stream)
          .blob()
          .then((gz) =>
            fetch(this.endpoint, {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                'Content-Encoding': 'gzip',
                'X-App-Key': this.appKey,
              },
              body: gz,
              keepalive: true,
            })
          )
          .catch(() => sendPlain());
        return;
      } catch {
        // fallback to plain JSON
      }
    }
    void sendPlain();
  }

  private bindLifecycleAndErrors(): void {
    if (this.listenersBound || typeof window === 'undefined' || typeof window.addEventListener !== 'function') {
      return;
    }
    this.listenersBound = true;

    window.addEventListener(
      'error',
      (ev) => {
        const target = ev.target as HTMLElement | null;
        if (
          target &&
          target !== (window as unknown) &&
          (target.tagName === 'IMG' || target.tagName === 'SCRIPT' || target.tagName === 'LINK')
        ) {
          this.recordError({
            type: 'resource_error',
            message: `Failed to load ${target.tagName.toLowerCase()} resource`,
            source: target.getAttribute('src') || target.getAttribute('href') || '',
          });
          return;
        }
        this.recordError({
          type: 'error',
          message: ev.message || 'Unknown error',
          source: ev.filename || '',
          line: ev.lineno || 0,
          col: ev.colno || 0,
          stack: ev.error?.stack || '',
        });
      },
      true
    );

    window.addEventListener('unhandledrejection', (ev) => {
      const reason = ev.reason;
      this.recordError({
        type: 'unhandledrejection',
        message: reason?.message || String(reason || 'Unhandled rejection'),
        stack: reason?.stack || '',
      });
    });

    if (typeof console !== 'undefined' && typeof console.error === 'function') {
      this.origConsoleError = console.error.bind(console);
      console.error = (...args: unknown[]) => {
        this.origConsoleError?.(...args);
        const msg = args
          .map((a) => (a instanceof Error ? a.message : typeof a === 'string' ? a : '[obj]'))
          .join(' ');
        if (msg) this.recordError({ type: 'console_error', message: msg });
      };
    }

    const onEnd = () => {
      if (!this.sessionEndSent) {
        this.sessionEndSent = true;
        this.sendEvent('system', 'core_session_end', {});
      }
      this.flush(true);
    };

    window.addEventListener('pagehide', onEnd);
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'hidden') onEnd();
        else this.sessionEndSent = false;
      });
    }
  }
}

export const DiagnosticsClient = new DiagnosticsClientImpl();
