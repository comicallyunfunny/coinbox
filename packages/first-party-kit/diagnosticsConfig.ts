export type DiagnosticsPlatform = string;

/**
 * First-party diagnostics endpoint (your own Cloudflare Worker or self-hosted server).
 * Overridable at build time via VITE_DIAGNOSTICS_URL or at runtime via
 * window.__DIAGNOSTICS_URL__ for automated tests.
 */
export const DIAGNOSTICS_INGEST_URL: string =
  (typeof import.meta !== 'undefined' &&
    (import.meta as unknown as { env?: Record<string, string | undefined> }).env?.VITE_DIAGNOSTICS_URL) ||
  '';

export const DIAGNOSTICS_APP_KEY = '';

export const DIAGNOSTICS_STORAGE_PREFIX = 'game_diag';

/**
 * Per-platform kill switch. Flip any platform to false to immediately disable
 * outbound first-party diagnostic beacons for that build target.
 */
export const DIAGNOSTICS_PLATFORM_ENABLED: Record<DiagnosticsPlatform, boolean> = {
  playgama: true,
  gamepix: true,
  gamedistribution: true,
  gxgames: true,
  web: true,
};
