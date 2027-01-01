import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  DEFAULT_MAX_SQL_ROWS,
  addDays,
  isReadonlySqlSafe,
  maskMessage,
  parseAbPairs,
  parseDateRange,
  percentile,
  round,
  utcDay,
} from './shared.mjs';

export { isReadonlySqlSafe };

function ensureDir(dir, mode) {
  fs.mkdirSync(dir, { recursive: true });
  if (mode !== undefined) {
    try {
      fs.chmodSync(dir, mode);
    } catch {
      // ignore
    }
  }
}

function loadOrCreateSalt(dataDir) {
  const saltPath = path.join(dataDir, 'salt.hex');
  if (fs.existsSync(saltPath)) {
    const existing = fs.readFileSync(saltPath, 'utf8').trim();
    if (/^[0-9a-f]{32,}$/i.test(existing)) return existing;
  }
  const salt = crypto.randomBytes(32).toString('hex');
  fs.writeFileSync(saltPath, `${salt}\n`, { mode: 0o600 });
  return salt;
}

function hashRef(salt, raw) {
  const val = String(raw || '').trim();
  if (!val) return '';
  return crypto.createHash('sha256').update(`${salt}:${val}`).digest('hex');
}

function computeFingerprint(err) {
  const type = String(err.type || 'error').slice(0, 40);
  const maskedMsg = maskMessage(err.message || '');
  const source = String(err.source || '')
    .replace(/^https?:\/\/[^/]+/i, '')
    .replace(/-[A-Za-z0-9_-]{6,}\.(js|mjs|css)/, '-<hash>.$1')
    .slice(0, 180);
  const line = Number.isFinite(Number(err.line)) ? Number(err.line) : 0;
  const col = Number.isFinite(Number(err.col)) ? Number(err.col) : 0;
  const firstFrame = !source && err.stack ? String(err.stack).split('\n')[1] || '' : '';
  return crypto
    .createHash('sha256')
    .update(`${type}|${maskedMsg}|${source}:${line}:${col}|${firstFrame.slice(0, 120)}`)
    .digest('hex')
    .slice(0, 24);
}

export class TelemetryStore {
  constructor(dataDir) {
    this.dataDir = path.resolve(dataDir);
    ensureDir(this.dataDir, 0o700);
    this.salt = loadOrCreateSalt(this.dataDir);
    this.dbPath = path.join(this.dataDir, 'telemetry.db');
    this.db = new DatabaseSync(this.dbPath);
    this.db.exec('PRAGMA journal_mode = WAL;');
    this.db.exec('PRAGMA busy_timeout = 5000;');
    this.db.exec('PRAGMA synchronous = NORMAL;');
    this.initSchema();
    this.prepareStatements();
  }

  close() {
    try {
      this.db.close();
    } catch {
      // ignore
    }
  }

  initSchema() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS users (
        game_id TEXT NOT NULL DEFAULT 'default',
        user_ref TEXT NOT NULL,
        first_seen_at INTEGER NOT NULL,
        last_seen_at INTEGER NOT NULL,
        first_platform TEXT NOT NULL,
        first_version TEXT NOT NULL,
        first_day TEXT NOT NULL,
        device_type TEXT,
        device_os TEXT,
        PRIMARY KEY (game_id, user_ref)
      );

      CREATE TABLE IF NOT EXISTS sessions (
        session_ref TEXT PRIMARY KEY,
        game_id TEXT NOT NULL DEFAULT 'default',
        user_ref TEXT NOT NULL,
        platform TEXT NOT NULL,
        game_version TEXT NOT NULL,
        device_type TEXT,
        device_os TEXT,
        ab_group TEXT DEFAULT 'none',
        vw INTEGER DEFAULT 0,
        vh INTEGER DEFAULT 0,
        dpr REAL DEFAULT 1,
        started_at INTEGER NOT NULL,
        last_event_at INTEGER NOT NULL,
        ended_at INTEGER,
        duration_ms INTEGER DEFAULT 0,
        reached_game_ready INTEGER DEFAULT 0,
        reached_30s INTEGER DEFAULT 0,
        reached_60s INTEGER DEFAULT 0,
        has_error INTEGER DEFAULT 0,
        is_bounced INTEGER DEFAULT 1,
        ad_interstitials INTEGER DEFAULT 0,
        ad_rewarded INTEGER DEFAULT 0,
        ad_failed INTEGER DEFAULT 0,
        event_count INTEGER DEFAULT 0,
        has_replay INTEGER DEFAULT 0,
        day_utc TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_sessions_game_day ON sessions(game_id, day_utc);
      CREATE INDEX IF NOT EXISTS idx_sessions_game_user ON sessions(game_id, user_ref);
      CREATE INDEX IF NOT EXISTS idx_sessions_platform ON sessions(platform);
      CREATE INDEX IF NOT EXISTS idx_sessions_version ON sessions(game_version);

      CREATE TABLE IF NOT EXISTS events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        game_id TEXT NOT NULL DEFAULT 'default',
        session_ref TEXT NOT NULL,
        user_ref TEXT NOT NULL,
        platform TEXT NOT NULL,
        game_version TEXT NOT NULL,
        ab_group TEXT DEFAULT 'none',
        kind TEXT NOT NULL,
        name TEXT NOT NULL,
        ts_ms INTEGER NOT NULL,
        offset_ms INTEGER NOT NULL,
        day_utc TEXT NOT NULL,
        payload_json TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_events_session ON events(session_ref, offset_ms);
      CREATE INDEX IF NOT EXISTS idx_events_game_day_name ON events(game_id, day_utc, name);
      CREATE INDEX IF NOT EXISTS idx_events_name ON events(name);

      CREATE TABLE IF NOT EXISTS perf_samples (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        game_id TEXT NOT NULL DEFAULT 'default',
        session_ref TEXT NOT NULL,
        user_ref TEXT NOT NULL,
        platform TEXT NOT NULL,
        game_version TEXT NOT NULL,
        device_type TEXT,
        ab_group TEXT DEFAULT 'none',
        day_utc TEXT NOT NULL,
        ts_ms INTEGER NOT NULL,
        scene TEXT,
        context_id TEXT,
        window_ms INTEGER,
        active_ms INTEGER,
        frame_count INTEGER,
        fps_avg REAL,
        fps_p10 REAL,
        frame_time_p50_ms REAL,
        frame_time_p95_ms REAL,
        frame_time_p99_ms REAL,
        frame_time_max_ms REAL,
        frames_over_50ms INTEGER,
        frames_over_100ms INTEGER,
        frames_over_250ms INTEGER,
        frames_over_500ms INTEGER,
        frames_over_1000ms INTEGER,
        js_error_count INTEGER,
        unhandled_rejection_count INTEGER
      );
      CREATE INDEX IF NOT EXISTS idx_perf_game_day ON perf_samples(game_id, day_utc, game_version);

      CREATE TABLE IF NOT EXISTS error_groups (
        game_id TEXT NOT NULL DEFAULT 'default',
        fingerprint TEXT NOT NULL,
        type TEXT NOT NULL,
        sample_message TEXT NOT NULL,
        source TEXT,
        line INTEGER DEFAULT 0,
        col INTEGER DEFAULT 0,
        latest_stack TEXT,
        first_seen_at INTEGER NOT NULL,
        last_seen_at INTEGER NOT NULL,
        total_count INTEGER DEFAULT 0,
        PRIMARY KEY (game_id, fingerprint)
      );

      CREATE TABLE IF NOT EXISTS error_occurrences (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        game_id TEXT NOT NULL DEFAULT 'default',
        fingerprint TEXT NOT NULL,
        session_ref TEXT NOT NULL,
        user_ref TEXT NOT NULL,
        platform TEXT NOT NULL,
        game_version TEXT NOT NULL,
        device_type TEXT,
        day_utc TEXT NOT NULL,
        ts_ms INTEGER NOT NULL,
        message_masked TEXT NOT NULL,
        count INTEGER DEFAULT 1
      );
      CREATE INDEX IF NOT EXISTS idx_err_occ_game_day_fp ON error_occurrences(game_id, day_utc, fingerprint);

      CREATE TABLE IF NOT EXISTS replay_inits (
        session_ref TEXT PRIMARY KEY,
        game_id TEXT NOT NULL DEFAULT 'default',
        user_ref TEXT NOT NULL,
        platform TEXT NOT NULL,
        game_version TEXT NOT NULL,
        day_utc TEXT NOT NULL,
        rver INTEGER NOT NULL,
        seed INTEGER NOT NULL,
        vw INTEGER NOT NULL,
        vh INTEGER NOT NULL,
        dpr REAL DEFAULT 1,
        hydrated INTEGER DEFAULT 0,
        init_json TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS replay_chunks (
        session_ref TEXT NOT NULL,
        seq INTEGER NOT NULL,
        t0 INTEGER NOT NULL,
        ops_json TEXT NOT NULL,
        PRIMARY KEY (session_ref, seq)
      );
    `);
  }

  prepareStatements() {
    this.stmts = {
      upsertUser: this.db.prepare(`
        INSERT INTO users (game_id, user_ref, first_seen_at, last_seen_at, first_platform, first_version, first_day, device_type, device_os)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(game_id, user_ref) DO UPDATE SET
          last_seen_at = MAX(users.last_seen_at, excluded.last_seen_at),
          first_seen_at = MIN(users.first_seen_at, excluded.first_seen_at),
          first_day = CASE WHEN excluded.first_seen_at < users.first_seen_at THEN excluded.first_day ELSE users.first_day END
      `),
      getSession: this.db.prepare(`SELECT * FROM sessions WHERE session_ref = ?`),
      upsertSession: this.db.prepare(`
        INSERT INTO sessions (
          session_ref, game_id, user_ref, platform, game_version, device_type, device_os, ab_group,
          vw, vh, dpr, started_at, last_event_at, ended_at, duration_ms,
          reached_game_ready, reached_30s, reached_60s, has_error, is_bounced,
          ad_interstitials, ad_rewarded, ad_failed, event_count, has_replay, day_utc
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(session_ref) DO UPDATE SET
          platform = CASE WHEN excluded.platform != 'unknown' THEN excluded.platform ELSE sessions.platform END,
          game_version = CASE WHEN excluded.game_version != '' THEN excluded.game_version ELSE sessions.game_version END,
          device_type = COALESCE(excluded.device_type, sessions.device_type),
          device_os = COALESCE(excluded.device_os, sessions.device_os),
          ab_group = CASE WHEN excluded.ab_group != 'none' AND excluded.ab_group != '' THEN excluded.ab_group ELSE sessions.ab_group END,
          vw = CASE WHEN excluded.vw > 0 THEN excluded.vw ELSE sessions.vw END,
          vh = CASE WHEN excluded.vh > 0 THEN excluded.vh ELSE sessions.vh END,
          dpr = CASE WHEN excluded.dpr > 0 THEN excluded.dpr ELSE sessions.dpr END,
          started_at = MIN(sessions.started_at, excluded.started_at),
          last_event_at = MAX(sessions.last_event_at, excluded.last_event_at),
          ended_at = CASE
            WHEN excluded.ended_at IS NOT NULL THEN MAX(COALESCE(sessions.ended_at, 0), excluded.ended_at)
            ELSE sessions.ended_at
          END,
          duration_ms = MAX(
            sessions.duration_ms,
            MAX(sessions.last_event_at, excluded.last_event_at) - MIN(sessions.started_at, excluded.started_at)
          ),
          reached_game_ready = MAX(sessions.reached_game_ready, excluded.reached_game_ready),
          reached_30s = CASE
            WHEN MAX(sessions.last_event_at, excluded.last_event_at) - MIN(sessions.started_at, excluded.started_at) >= 30000 THEN 1
            ELSE MAX(sessions.reached_30s, excluded.reached_30s)
          END,
          reached_60s = CASE
            WHEN MAX(sessions.last_event_at, excluded.last_event_at) - MIN(sessions.started_at, excluded.started_at) >= 60000 THEN 1
            ELSE MAX(sessions.reached_60s, excluded.reached_60s)
          END,
          has_error = MAX(sessions.has_error, excluded.has_error),
          ad_interstitials = sessions.ad_interstitials + excluded.ad_interstitials,
          ad_rewarded = sessions.ad_rewarded + excluded.ad_rewarded,
          ad_failed = sessions.ad_failed + excluded.ad_failed,
          event_count = sessions.event_count + excluded.event_count,
          has_replay = MAX(sessions.has_replay, excluded.has_replay),
          is_bounced = CASE
            WHEN MAX(sessions.has_error, excluded.has_error) = 1 THEN 1
            WHEN MAX(sessions.reached_game_ready, excluded.reached_game_ready) = 0 THEN 1
            WHEN MAX(sessions.last_event_at, excluded.last_event_at) - MIN(sessions.started_at, excluded.started_at) < 30000 THEN 1
            ELSE 0
          END
      `),
      insertEvent: this.db.prepare(`
        INSERT INTO events (game_id, session_ref, user_ref, platform, game_version, ab_group, kind, name, ts_ms, offset_ms, day_utc, payload_json)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `),
      insertPerf: this.db.prepare(`
        INSERT INTO perf_samples (
          game_id, session_ref, user_ref, platform, game_version, device_type, ab_group, day_utc, ts_ms,
          scene, context_id, window_ms, active_ms, frame_count, fps_avg, fps_p10,
          frame_time_p50_ms, frame_time_p95_ms, frame_time_p99_ms, frame_time_max_ms,
          frames_over_50ms, frames_over_100ms, frames_over_250ms, frames_over_500ms, frames_over_1000ms,
          js_error_count, unhandled_rejection_count
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `),
      upsertErrorGroup: this.db.prepare(`
        INSERT INTO error_groups (game_id, fingerprint, type, sample_message, source, line, col, latest_stack, first_seen_at, last_seen_at, total_count)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(game_id, fingerprint) DO UPDATE SET
          last_seen_at = MAX(error_groups.last_seen_at, excluded.last_seen_at),
          latest_stack = CASE WHEN excluded.latest_stack IS NOT NULL AND excluded.latest_stack != '' THEN excluded.latest_stack ELSE error_groups.latest_stack END,
          total_count = error_groups.total_count + excluded.total_count
      `),
      insertErrorOcc: this.db.prepare(`
        INSERT INTO error_occurrences (game_id, fingerprint, session_ref, user_ref, platform, game_version, device_type, day_utc, ts_ms, message_masked, count)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `),
      upsertReplayInit: this.db.prepare(`
        INSERT INTO replay_inits (session_ref, game_id, user_ref, platform, game_version, day_utc, rver, seed, vw, vh, dpr, hydrated, init_json, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(session_ref) DO UPDATE SET
          hydrated = MAX(replay_inits.hydrated, excluded.hydrated),
          init_json = CASE
            WHEN excluded.hydrated >= replay_inits.hydrated THEN excluded.init_json
            ELSE replay_inits.init_json
          END,
          vw = CASE WHEN excluded.vw > 0 THEN excluded.vw ELSE replay_inits.vw END,
          vh = CASE WHEN excluded.vh > 0 THEN excluded.vh ELSE replay_inits.vh END
      `),
      insertReplayChunk: this.db.prepare(`
        INSERT OR REPLACE INTO replay_chunks (session_ref, seq, t0, ops_json)
        VALUES (?, ?, ?, ?)
      `),
    };
  }

  ingestBatch(batch, gameId = 'default') {
    const meta = batch?.meta || {};
    const resolvedGameId = String(gameId || 'default').slice(0, 64);
    const rawUserId = String(meta.anon_id || meta.user_id || meta.player_id || '').slice(0, 128);
    const rawSessionId = String(meta.session_id || '').slice(0, 128);
    if (!rawUserId || !rawSessionId) {
      throw new Error('Batch meta must include anon_id and session_id');
    }

    const userRef = hashRef(this.salt, `${resolvedGameId}:${rawUserId}`);
    const sessionRef = hashRef(this.salt, `${resolvedGameId}:${rawSessionId}`);
    const platform = String(meta.platform || meta.host_platform || 'unknown').toLowerCase().slice(0, 32);
    const gameVersion = String(meta.game_version || '').slice(0, 32);
    const deviceType = meta.device_type ? String(meta.device_type).slice(0, 24) : null;
    const deviceOs = meta.device_os ? String(meta.device_os).slice(0, 32) : null;
    const vw = Number.isFinite(Number(meta.vw)) ? Math.round(Number(meta.vw)) : 0;
    const vh = Number.isFinite(Number(meta.vh)) ? Math.round(Number(meta.vh)) : 0;
    const dpr = Number.isFinite(Number(meta.dpr)) ? Math.round(Number(meta.dpr) * 10) / 10 : 1;

    const events = Array.isArray(batch?.events) ? batch.events.slice(0, 500) : [];
    const errors = Array.isArray(batch?.errors) ? batch.errors.slice(0, 100) : [];
    const nowMs = Date.now();

    let minTs = Infinity;
    let maxTs = -Infinity;
    let endedAt = null;
    let reachedReady = 0;
    let adInterstitials = 0;
    let adRewarded = 0;
    let adFailed = 0;
    let hasReplay = 0;
    let hasError = errors.length > 0 ? 1 : 0;
    let abGroup = String(meta.ab_group || 'none').slice(0, 512);

    for (const ev of events) {
      const ts = Number.isFinite(Number(ev?.ts)) ? Math.round(Number(ev.ts)) : nowMs;
      if (ts < minTs) minTs = ts;
      if (ts > maxTs) maxTs = ts;
      const name = String(ev?.name || '');
      const data = ev?.data && typeof ev.data === 'object' ? ev.data : {};
      if (data.ab_group && String(data.ab_group) !== 'none') {
        abGroup = String(data.ab_group).slice(0, 512);
      }
      if (
        name === 'platform_message_game_ready' ||
        name === 'game_ready' ||
        (name === 'boot_funnel' && data.step === 'home_loaded')
      ) {
        reachedReady = 1;
      }
      if (name === 'core_session_end' || name === 'session_drop_off') {
        endedAt = endedAt === null ? ts : Math.max(endedAt, ts);
      }
      if (name === 'ad_interstitial' || name === 'interstitial_opened') adInterstitials += 1;
      if (name === 'ad_rewarded' || name === 'rewarded_opened') adRewarded += 1;
      if (
        name === 'ad_failed' ||
        name === 'advertisement_rewarded_failed' ||
        name === 'advertisement_interstitial_failed'
      ) {
        adFailed += 1;
      }
      if (name === 'gamepix_ad_completed') {
        if (data.success) {
          if (data.ad_type === 'interstitial') adInterstitials += 1;
          else if (data.ad_type === 'rewarded') adRewarded += 1;
        } else {
          adFailed += 1;
        }
      }
      if (name === 'replay_init') hasReplay = 1;
      if (
        name === 'performance_sample' &&
        (Number(data.js_error_count || 0) > 0 || Number(data.unhandled_rejection_count || 0) > 0)
      ) {
        hasError = 1;
      }
    }

    for (const err of errors) {
      const ts = Number.isFinite(Number(err?.ts)) ? Math.round(Number(err.ts)) : nowMs;
      if (ts < minTs) minTs = ts;
      if (ts > maxTs) maxTs = ts;
    }

    if (!Number.isFinite(minTs)) minTs = nowMs;
    if (!Number.isFinite(maxTs)) maxTs = minTs;

    const existing = this.stmts.getSession.get(sessionRef);
    const baseStart = existing ? Math.min(existing.started_at, minTs) : minTs;
    const dayUtc = existing ? existing.day_utc : utcDay(baseStart);
    const durMs = Math.max(0, maxTs - baseStart);
    const isBounced = hasError === 1 || reachedReady === 0 || durMs < 30_000 ? 1 : 0;

    this.db.exec('BEGIN IMMEDIATE;');
    try {
      this.stmts.upsertUser.run(
        resolvedGameId,
        userRef,
        minTs,
        maxTs,
        platform,
        gameVersion,
        utcDay(minTs),
        deviceType,
        deviceOs
      );
      this.stmts.upsertSession.run(
        sessionRef,
        resolvedGameId,
        userRef,
        platform,
        gameVersion,
        deviceType,
        deviceOs,
        abGroup,
        vw,
        vh,
        dpr,
        minTs,
        maxTs,
        endedAt,
        durMs,
        reachedReady,
        durMs >= 30_000 ? 1 : 0,
        durMs >= 60_000 ? 1 : 0,
        hasError,
        isBounced,
        adInterstitials,
        adRewarded,
        adFailed,
        events.length,
        hasReplay,
        dayUtc
      );

      for (const ev of events) {
        const name = String(ev?.name || '').slice(0, 128);
        if (!name) continue;
        const kind = ev?.kind === 'standard' || ev?.kind === 'system' ? ev.kind : 'custom';
        const ts = Number.isFinite(Number(ev?.ts)) ? Math.round(Number(ev.ts)) : nowMs;
        const offsetMs = Math.max(0, ts - baseStart);
        const data = ev?.data && typeof ev.data === 'object' ? ev.data : {};
        const evAb = data.ab_group ? String(data.ab_group).slice(0, 512) : abGroup;
        const evDay = utcDay(ts);

        if (name === 'replay_init' && typeof data.seed === 'number') {
          this.stmts.upsertReplayInit.run(
            sessionRef,
            resolvedGameId,
            userRef,
            platform,
            String(data.bv || gameVersion),
            evDay,
            Number(data.rver || 1),
            Math.floor(Number(data.seed)) >>> 0,
            Math.round(Number(data.vw || vw || 0)),
            Math.round(Number(data.vh || vh || 0)),
            Number(data.dpr || dpr || 1),
            data.hydrated ? 1 : 0,
            JSON.stringify(data),
            ts
          );
          continue;
        }

        if (name === 'replay_chunk' && Array.isArray(data.ops)) {
          const seq = Math.floor(Number(data.seq));
          if (Number.isFinite(seq) && seq >= 0) {
            this.stmts.insertReplayChunk.run(
              sessionRef,
              seq,
              Math.max(0, Math.round(Number(data.t0) || 0)),
              JSON.stringify(data.ops)
            );
          }
          continue;
        }

        if (name === 'performance_sample') {
          this.stmts.insertPerf.run(
            resolvedGameId,
            sessionRef,
            userRef,
            platform,
            String(data.build_version || gameVersion),
            deviceType,
            evAb,
            evDay,
            ts,
            data.scene ? String(data.scene) : null,
            data.context_id ? String(data.context_id) : data.map_id ? String(data.map_id) : null,
            Number(data.window_ms || 0),
            Number(data.active_ms || 0),
            Number(data.frame_count || 0),
            Number(data.fps_avg || 0),
            Number(data.fps_p10 || 0),
            Number(data.frame_time_p50_ms || 0),
            Number(data.frame_time_p95_ms || 0),
            Number(data.frame_time_p99_ms || 0),
            Number(data.frame_time_max_ms || 0),
            Number(data.frames_over_50ms || 0),
            Number(data.frames_over_100ms || 0),
            Number(data.frames_over_250ms || 0),
            Number(data.frames_over_500ms || 0),
            Number(data.frames_over_1000ms || 0),
            Number(data.js_error_count || 0),
            Number(data.unhandled_rejection_count || 0)
          );
          continue;
        }

        this.stmts.insertEvent.run(
          resolvedGameId,
          sessionRef,
          userRef,
          platform,
          gameVersion,
          evAb,
          kind,
          name,
          ts,
          offsetMs,
          evDay,
          JSON.stringify(data)
        );
      }

      for (const err of errors) {
        if (!err || !err.message) continue;
        const ts = Number.isFinite(Number(err.ts)) ? Math.round(Number(err.ts)) : nowMs;
        const fp = computeFingerprint(err);
        const type = String(err.type || 'error').slice(0, 40);
        const masked = maskMessage(err.message);
        const source = err.source ? String(err.source).replace(/^https?:\/\/[^/]+/i, '').slice(0, 200) : null;
        const line = Number.isFinite(Number(err.line)) ? Number(err.line) : 0;
        const col = Number.isFinite(Number(err.col)) ? Number(err.col) : 0;
        const stack = err.stack ? String(err.stack).slice(0, 2000) : null;
        const count = Math.max(1, Math.min(100, Math.floor(Number(err.count) || 1)));

        this.stmts.upsertErrorGroup.run(resolvedGameId, fp, type, masked, source, line, col, stack, ts, ts, count);
        this.stmts.insertErrorOcc.run(
          resolvedGameId,
          fp,
          sessionRef,
          userRef,
          platform,
          gameVersion,
          deviceType,
          utcDay(ts),
          ts,
          masked,
          count
        );
      }

      this.db.exec('COMMIT;');
      return { acceptedEvents: events.length, acceptedErrors: errors.length, gameId: resolvedGameId, userRef, sessionRef };
    } catch (err) {
      this.db.exec('ROLLBACK;');
      throw err;
    }
  }

  getHealthCounts() {
    const sessions = this.db.prepare('SELECT COUNT(*) AS n FROM sessions').get().n;
    const events = this.db.prepare('SELECT COUNT(*) AS n FROM events').get().n;
    const errors = this.db.prepare('SELECT COUNT(*) AS n FROM error_groups').get().n;
    const replays = this.db.prepare('SELECT COUNT(*) AS n FROM replay_inits').get().n;
    return { dbPath: this.dbPath, storage: 'sqlite', sessions, events, errors, replays };
  }

  buildSessionWhere({ gameId, dateFrom, dateTo, platform, gameVersion }, alias = '') {
    const p = alias ? `${alias}.` : '';
    const clauses = [`${p}day_utc >= ?`, `${p}day_utc <= ?`];
    const params = [dateFrom, dateTo];
    if (gameId) {
      clauses.push(`${p}game_id = ?`);
      params.push(String(gameId));
    }
    if (platform) {
      clauses.push(`${p}platform = ?`);
      params.push(String(platform).toLowerCase());
    }
    if (gameVersion) {
      clauses.push(`${p}game_version = ?`);
      params.push(String(gameVersion));
    }
    return { sql: clauses.join(' AND '), params };
  }

  getOverview(args = {}) {
    const { dateFrom, dateTo } = parseDateRange(args.dateFrom, args.dateTo);
    const { sql, params } = this.buildSessionWhere({
      gameId: args.gameId,
      dateFrom,
      dateTo,
      platform: args.platform,
      gameVersion: args.gameVersion,
    });
    const rows = this.db.prepare(`SELECT * FROM sessions WHERE ${sql}`).all(...params);
    const totalSessions = rows.length;
    const userSet = new Set(rows.map((r) => r.user_ref));
    const durationsMin = rows.map((r) => (r.duration_ms || 0) / 60_000).sort((a, b) => a - b);
    const avgPlayMin = totalSessions ? durationsMin.reduce((a, b) => a + b, 0) / totalSessions : 0;

    let bounced = 0;
    let loadDrop = 0;
    let early30 = 0;
    let errored = 0;
    let adInt = 0;
    let adRew = 0;
    let adFail = 0;
    let replaySessions = 0;
    const byPlatform = {};
    const byVersion = {};

    for (const r of rows) {
      if (r.is_bounced) bounced += 1;
      if (!r.reached_game_ready) loadDrop += 1;
      else if ((r.duration_ms || 0) < 30_000) early30 += 1;
      if (r.has_error) errored += 1;
      adInt += r.ad_interstitials || 0;
      adRew += r.ad_rewarded || 0;
      adFail += r.ad_failed || 0;
      if (r.has_replay) replaySessions += 1;

      const plat = (byPlatform[r.platform] ||= { sessions: 0, users: new Set(), bounced: 0, durMs: 0, ads: 0 });
      plat.sessions += 1;
      plat.users.add(r.user_ref);
      plat.bounced += r.is_bounced ? 1 : 0;
      plat.durMs += r.duration_ms || 0;
      plat.ads += (r.ad_interstitials || 0) + (r.ad_rewarded || 0);

      const ver = (byVersion[r.game_version || 'unknown'] ||= { sessions: 0, users: new Set(), bounced: 0, durMs: 0, ads: 0 });
      ver.sessions += 1;
      ver.users.add(r.user_ref);
      ver.bounced += r.is_bounced ? 1 : 0;
      ver.durMs += r.duration_ms || 0;
      ver.ads += (r.ad_interstitials || 0) + (r.ad_rewarded || 0);
    }

    const cohortClauses = ['first_day >= ?', 'first_day <= ?'];
    const cohortParams = [dateFrom, dateTo];
    const sessDayClauses = ['day_utc >= ?'];
    const sessDayParams = [dateFrom];
    if (args.gameId) {
      cohortClauses.push('game_id = ?');
      cohortParams.push(String(args.gameId));
      sessDayClauses.push('game_id = ?');
      sessDayParams.push(String(args.gameId));
    }
    if (args.platform) {
      const plat = String(args.platform).toLowerCase();
      cohortClauses.push('first_platform = ?');
      cohortParams.push(plat);
      sessDayClauses.push('platform = ?');
      sessDayParams.push(plat);
    }
    if (args.gameVersion) {
      cohortClauses.push('first_version = ?');
      cohortParams.push(String(args.gameVersion));
    }
    const cohortUsers = this.db
      .prepare(`SELECT user_ref, first_day FROM users WHERE ${cohortClauses.join(' AND ')}`)
      .all(...cohortParams);
    const activeDaysByUser = new Map();
    if (cohortUsers.length > 0) {
      const userDays = this.db
        .prepare(`SELECT DISTINCT user_ref, day_utc FROM sessions WHERE ${sessDayClauses.join(' AND ')}`)
        .all(...sessDayParams);
      for (const ud of userDays) {
        let s = activeDaysByUser.get(ud.user_ref);
        if (!s) {
          s = new Set();
          activeDaysByUser.set(ud.user_ref, s);
        }
        s.add(ud.day_utc);
      }
    }
    const calcCohort = (offsetDays) => {
      const cutoff = addDays(utcDay(Date.now()), -offsetDays);
      let eligible = 0;
      let retained = 0;
      for (const u of cohortUsers) {
        if (u.first_day > cutoff) continue;
        eligible += 1;
        const targetDay = addDays(u.first_day, offsetDays);
        if (activeDaysByUser.get(u.user_ref)?.has(targetDay)) retained += 1;
      }
      return { eligible_users: eligible, retained_users: retained, percent: eligible > 0 ? round((retained / eligible) * 100, 2) : null };
    };
    const calcAnyReturn = () => {
      const cutoff = addDays(utcDay(Date.now()), -1);
      let eligible = 0;
      let retained = 0;
      for (const u of cohortUsers) {
        if (u.first_day > cutoff) continue;
        eligible += 1;
        const days = activeDaysByUser.get(u.user_ref);
        if (days && [...days].some((d) => d > u.first_day)) retained += 1;
      }
      return { eligible_users: eligible, retained_users: retained, percent: eligible > 0 ? round((retained / eligible) * 100, 2) : null };
    };

    const eventInventory = this.db
      .prepare(
        `SELECT name, kind, COUNT(*) AS event_count, COUNT(DISTINCT session_ref) AS sessions, COUNT(DISTINCT user_ref) AS users
         FROM events WHERE ${sql}
         GROUP BY name, kind ORDER BY event_count DESC LIMIT 100`
      )
      .all(...params);

    const summarizeMap = (m) => {
      const out = {};
      for (const [k, v] of Object.entries(m)) {
        out[k] = {
          sessions: v.sessions,
          users: v.users.size,
          avg_playtime_min: v.sessions ? round(v.durMs / 60_000 / v.sessions, 2) : 0,
          bounce_rate_pct: v.sessions ? round((v.bounced / v.sessions) * 100, 2) : 0,
          ads_per_play: v.sessions ? round(v.ads / v.sessions, 2) : 0,
        };
      }
      return out;
    };

    const totalAds = adInt + adRew;
    const totalAdAttempts = totalAds + adFail;

    return {
      schema_version: '2',
      period: { from: dateFrom, to: dateTo },
      filters: { game_id: args.gameId || null, platform: args.platform || null, game_version: args.gameVersion || null },
      sessions: totalSessions,
      unique_users: userSet.size,
      replay_capable_sessions: replaySessions,
      playtime_minutes: {
        avg: round(avgPlayMin, 2),
        p50: round(percentile(durationsMin, 0.5), 2),
        p90: round(percentile(durationsMin, 0.9), 2),
        p95: round(percentile(durationsMin, 0.95), 2),
      },
      bounce_rate: {
        percent: totalSessions ? round((bounced / totalSessions) * 100, 2) : 0,
        bounced_sessions: bounced,
        load_drop_sessions: loadDrop,
        early_exit_30s_sessions: early30,
        error_sessions: errored,
      },
      ads: {
        interstitial_shows: adInt,
        rewarded_shows: adRew,
        total_shows: totalAds,
        failed_attempts: adFail,
        ads_per_play: totalSessions ? round(totalAds / totalSessions, 2) : 0,
        fill_rate_pct: totalAdAttempts > 0 ? round((totalAds / totalAdAttempts) * 100, 2) : null,
      },
      cohort_retention: {
        d1: calcCohort(1),
        d3: calcCohort(3),
        d7: calcCohort(7),
        any_return: calcAnyReturn(),
      },
      by_platform: summarizeMap(byPlatform),
      by_version: summarizeMap(byVersion),
      events: eventInventory,
    };
  }

  getAbExperimentReport(args = {}) {
    const { dateFrom, dateTo } = parseDateRange(args.dateFrom, args.dateTo);
    const { sql, params } = this.buildSessionWhere({
      gameId: args.gameId,
      dateFrom,
      dateTo,
      platform: args.platform,
      gameVersion: args.gameVersion,
    });
    const sessions = this.db.prepare(`SELECT * FROM sessions WHERE ${sql}`).all(...params);
    let conversionSet = null;
    if (args.conversionEvent) {
      const convClauses = ['day_utc >= ?', 'day_utc <= ?', 'name = ?'];
      const convParams = [dateFrom, dateTo, String(args.conversionEvent)];
      if (args.gameId) {
        convClauses.push('game_id = ?');
        convParams.push(String(args.gameId));
      }
      const rows = this.db
        .prepare(`SELECT DISTINCT session_ref FROM events WHERE ${convClauses.join(' AND ')}`)
        .all(...convParams);
      conversionSet = new Set(rows.map((r) => r.session_ref));
    }

    const targetExp = args.experimentId ? String(args.experimentId) : null;
    const experiments = {};
    for (const s of sessions) {
      const pairs = parseAbPairs(s.ab_group);
      for (const [expId, variant] of Object.entries(pairs)) {
        if (targetExp && expId !== targetExp) continue;
        const expObj = (experiments[expId] ||= {});
        const arm = (expObj[variant] ||= {
          sessions: 0,
          users: new Set(),
          bounced: 0,
          durationsMin: [],
          ads: 0,
          conversions: 0,
          errors: 0,
        });
        arm.sessions += 1;
        arm.users.add(s.user_ref);
        if (s.is_bounced) arm.bounced += 1;
        arm.durationsMin.push((s.duration_ms || 0) / 60_000);
        arm.ads += (s.ad_interstitials || 0) + (s.ad_rewarded || 0);
        if (conversionSet?.has(s.session_ref)) arm.conversions += 1;
        if (s.has_error) arm.errors += 1;
      }
    }

    const out = {};
    for (const [expId, arms] of Object.entries(experiments)) {
      out[expId] = {};
      for (const [variant, a] of Object.entries(arms)) {
        const sorted = [...a.durationsMin].sort((x, y) => x - y);
        const avg = a.sessions ? sorted.reduce((acc, v) => acc + v, 0) / a.sessions : 0;
        out[expId][variant] = {
          sessions: a.sessions,
          users: a.users.size,
          avg_playtime_min: round(avg, 2),
          p50_playtime_min: round(percentile(sorted, 0.5), 2),
          bounce_rate_pct: a.sessions ? round((a.bounced / a.sessions) * 100, 2) : 0,
          ads_per_play: a.sessions ? round(a.ads / a.sessions, 2) : 0,
          conversion_rate_pct:
            conversionSet !== null && a.sessions ? round((a.conversions / a.sessions) * 100, 2) : null,
          error_sessions: a.errors,
        };
      }
    }

    return {
      period: { from: dateFrom, to: dateTo },
      experiment_id: targetExp,
      conversion_event: args.conversionEvent || null,
      experiments: out,
    };
  }

  getEventAnalytics(args = {}) {
    const eventName = String(args.eventName || '').trim();
    if (!eventName) throw new Error('eventName is required');
    const { dateFrom, dateTo } = parseDateRange(args.dateFrom, args.dateTo);
    const clauses = ['day_utc >= ?', 'day_utc <= ?'];
    const params = [dateFrom, dateTo];
    if (args.gameId) {
      clauses.push('game_id = ?');
      params.push(String(args.gameId));
    }
    if (args.platform) {
      clauses.push('platform = ?');
      params.push(String(args.platform).toLowerCase());
    }
    if (args.gameVersion) {
      clauses.push('game_version = ?');
      params.push(String(args.gameVersion));
    }
    if (args.abGroup) {
      clauses.push('ab_group LIKE ?');
      params.push(`%${args.abGroup}%`);
    }

    if (eventName === 'performance_sample') {
      const rows = this.db.prepare(`SELECT * FROM perf_samples WHERE ${clauses.join(' AND ')}`).all(...params);
      const userSet = new Set(rows.map((r) => r.user_ref));
      const sessSet = new Set(rows.map((r) => r.session_ref));
      const summarize = (col) => {
        const vals = rows.map((r) => Number(r[col])).filter((v) => Number.isFinite(v)).sort((a, b) => a - b);
        if (!vals.length) return null;
        return {
          count: vals.length,
          avg: round(vals.reduce((a, b) => a + b, 0) / vals.length, 2),
          min: vals[0],
          p10: percentile(vals, 0.1),
          p50: percentile(vals, 0.5),
          p90: percentile(vals, 0.9),
          p95: percentile(vals, 0.95),
          p99: percentile(vals, 0.99),
          max: vals[vals.length - 1],
        };
      };
      return {
        period: { from: dateFrom, to: dateTo },
        event_name: 'performance_sample',
        sample_count: rows.length,
        unique_sessions: sessSet.size,
        unique_users: userSet.size,
        fields: {
          fps_avg: summarize('fps_avg'),
          fps_p10: summarize('fps_p10'),
          frame_time_p50_ms: summarize('frame_time_p50_ms'),
          frame_time_p95_ms: summarize('frame_time_p95_ms'),
          frame_time_p99_ms: summarize('frame_time_p99_ms'),
          frame_time_max_ms: summarize('frame_time_max_ms'),
          frames_over_50ms: summarize('frames_over_50ms'),
          frames_over_100ms: summarize('frames_over_100ms'),
          frames_over_250ms: summarize('frames_over_250ms'),
          frames_over_500ms: summarize('frames_over_500ms'),
          frames_over_1000ms: summarize('frames_over_1000ms'),
        },
      };
    }

    const rows = this.db
      .prepare(`SELECT session_ref, user_ref, payload_json FROM events WHERE ${clauses.join(' AND ')} AND name = ? LIMIT 10000`)
      .all(...params, eventName);
    const userSet = new Set(rows.map((r) => r.user_ref));
    const sessSet = new Set(rows.map((r) => r.session_ref));
    const fieldName = args.fieldName ? String(args.fieldName) : null;

    if (fieldName) {
      const counts = new Map();
      for (const r of rows) {
        let obj = {};
        try {
          obj = JSON.parse(r.payload_json || '{}');
        } catch {
          continue;
        }
        const rawVal = obj[fieldName];
        if (rawVal === undefined) continue;
        const key = typeof rawVal === 'object' ? JSON.stringify(rawVal) : String(rawVal);
        counts.set(key, (counts.get(key) || 0) + 1);
      }
      const sorted = Array.from(counts.entries()).sort((a, b) => b[1] - a[1]);
      return {
        period: { from: dateFrom, to: dateTo },
        event_name: eventName,
        field_name: fieldName,
        event_count: rows.length,
        unique_sessions: sessSet.size,
        unique_users: userSet.size,
        top_values: sorted.slice(0, 30).map(([value, count]) => ({ value, count })),
        other_event_count: sorted.slice(30).reduce((acc, x) => acc + x[1], 0),
      };
    }

    const fieldStats = {};
    for (const r of rows) {
      let obj = {};
      try {
        obj = JSON.parse(r.payload_json || '{}');
      } catch {
        continue;
      }
      for (const [k, v] of Object.entries(obj)) {
        const fsEntry = (fieldStats[k] ||= { count: 0, nums: [], distinct: new Set() });
        fsEntry.count += 1;
        if (typeof v === 'number' && Number.isFinite(v)) fsEntry.nums.push(v);
        if (fsEntry.distinct.size < 50) fsEntry.distinct.add(typeof v === 'object' ? JSON.stringify(v) : String(v));
      }
    }
    const fieldsSummary = {};
    for (const [k, st] of Object.entries(fieldStats)) {
      const nums = st.nums.sort((a, b) => a - b);
      fieldsSummary[k] = {
        coverage_pct: rows.length ? round((st.count / rows.length) * 100, 1) : 0,
        cardinality: st.distinct.size,
        numeric_summary: nums.length
          ? { min: nums[0], p50: percentile(nums, 0.5), avg: round(nums.reduce((a, b) => a + b, 0) / nums.length, 2), max: nums[nums.length - 1] }
          : null,
      };
    }

    return {
      period: { from: dateFrom, to: dateTo },
      event_name: eventName,
      event_count: rows.length,
      unique_sessions: sessSet.size,
      unique_users: userSet.size,
      fields: fieldsSummary,
    };
  }

  getTimeseries(args = {}) {
    const { dateFrom, dateTo } = parseDateRange(args.dateFrom, args.dateTo);
    const granularity = args.granularity === '30m' ? '30m' : '1d';
    const { sql, params } = this.buildSessionWhere({
      gameId: args.gameId,
      dateFrom,
      dateTo,
      platform: args.platform,
      gameVersion: args.gameVersion,
    });
    const rows = this.db.prepare(`SELECT * FROM sessions WHERE ${sql} ORDER BY started_at ASC`).all(...params);
    const buckets = new Map();
    for (const r of rows) {
      let key;
      if (granularity === '30m') {
        const d = new Date(r.started_at);
        const mins = d.getUTCMinutes() < 30 ? '00' : '30';
        key = `${d.toISOString().slice(0, 13)}:${mins}:00Z`;
      } else {
        key = `${r.day_utc}T00:00:00Z`;
      }
      let b = buckets.get(key);
      if (!b) {
        b = { bucket_start: key, sessions: 0, users: new Set(), events: 0, ads: 0, bounced: 0, errors: 0 };
        buckets.set(key, b);
      }
      b.sessions += 1;
      b.users.add(r.user_ref);
      b.events += r.event_count || 0;
      b.ads += (r.ad_interstitials || 0) + (r.ad_rewarded || 0);
      b.bounced += r.is_bounced ? 1 : 0;
      b.errors += r.has_error ? 1 : 0;
    }
    return {
      period: { from: dateFrom, to: dateTo },
      granularity,
      points: Array.from(buckets.values()).map((b) => ({
        bucket_start: b.bucket_start,
        unique_sessions: b.sessions,
        unique_users: b.users.size,
        event_count: b.events,
        ad_shows: b.ads,
        bounce_rate_pct: b.sessions ? round((b.bounced / b.sessions) * 100, 2) : 0,
        error_sessions: b.errors,
      })),
    };
  }

  getSessionFacts(args = {}) {
    const { dateFrom, dateTo } = parseDateRange(args.dateFrom, args.dateTo);
    const limit = Math.max(1, Math.min(100, Math.floor(Number(args.limit) || 20)));
    const offset = Math.max(0, Math.floor(Number(args.offset) || 0));
    const clauses = ['day_utc >= ?', 'day_utc <= ?'];
    const params = [dateFrom, dateTo];
    if (args.gameId) {
      clauses.push('game_id = ?');
      params.push(String(args.gameId));
    }
    if (args.platform) {
      clauses.push('platform = ?');
      params.push(String(args.platform).toLowerCase());
    }
    if (args.userRef) {
      clauses.push('user_ref LIKE ?');
      params.push(`${String(args.userRef).toLowerCase()}%`);
    }
    if (args.sessionRef) {
      clauses.push('session_ref LIKE ?');
      params.push(`${String(args.sessionRef).toLowerCase()}%`);
    }
    if (args.bouncedOnly) clauses.push('is_bounced = 1');
    if (args.hasReplayOnly) clauses.push('has_replay = 1');
    if (args.eventName) {
      clauses.push('session_ref IN (SELECT DISTINCT session_ref FROM events WHERE day_utc >= ? AND day_utc <= ? AND name = ?)');
      params.push(dateFrom, dateTo, String(args.eventName));
    }

    const rows = this.db
      .prepare(`SELECT * FROM sessions WHERE ${clauses.join(' AND ')} ORDER BY started_at DESC LIMIT ? OFFSET ?`)
      .all(...params, limit, offset);

    const sessions = rows.map((s) => {
      const evRows = this.db
        .prepare('SELECT kind, name, offset_ms, payload_json FROM events WHERE session_ref = ? ORDER BY offset_ms ASC, id ASC LIMIT 300')
        .all(s.session_ref);
      const facts = evRows.map((e) => {
        let fields = {};
        try {
          fields = JSON.parse(e.payload_json || '{}');
        } catch {
          fields = {};
        }
        return { kind: e.kind, name: e.name, offset_ms: e.offset_ms, fields };
      });
      return {
        game_id: s.game_id,
        session_ref: s.session_ref,
        user_ref: s.user_ref,
        platform_id: s.platform,
        game_version: s.game_version,
        device_type: s.device_type || 'unknown',
        device_os: s.device_os || 'unknown',
        viewport: s.vw && s.vh ? `${s.vw}x${s.vh}` : null,
        ab_group: s.ab_group,
        session_start: new Date(s.started_at).toISOString(),
        session_end: new Date(s.last_event_at).toISOString(),
        duration_seconds: round((s.duration_ms || 0) / 1000, 3),
        is_bounced: Boolean(s.is_bounced),
        has_error: Boolean(s.has_error),
        has_replay: Boolean(s.has_replay),
        ads_shown: (s.ad_interstitials || 0) + (s.ad_rewarded || 0),
        event_count: s.event_count,
        event_names: Array.from(new Set(facts.map((f) => f.name))).sort(),
        chunks: [{ chunk_index: 0, fact_count: facts.length, facts }],
      };
    });

    return { schema_version: '2', period: { from: dateFrom, to: dateTo }, sessions, page: { limit, offset, returned: sessions.length } };
  }

  getGameErrors(args = {}) {
    const { dateFrom, dateTo } = parseDateRange(args.dateFrom, args.dateTo);
    const limit = Math.max(1, Math.min(100, Math.floor(Number(args.limit) || 50)));
    const clauses = ['o.day_utc >= ?', 'o.day_utc <= ?'];
    const params = [dateFrom, dateTo];
    if (args.gameId) {
      clauses.push('o.game_id = ?');
      params.push(String(args.gameId));
    }
    if (args.platform) {
      clauses.push('o.platform = ?');
      params.push(String(args.platform).toLowerCase());
    }
    if (args.gameVersion) {
      clauses.push('o.game_version = ?');
      params.push(String(args.gameVersion));
    }
    if (args.type) {
      clauses.push('g.type = ?');
      params.push(String(args.type));
    }
    if (args.search) {
      clauses.push('LOWER(o.message_masked) LIKE ?');
      params.push(`%${String(args.search).toLowerCase()}%`);
    }

    const rows = this.db
      .prepare(
        `SELECT g.game_id, g.fingerprint, g.type, g.sample_message, g.source, g.line, g.col, g.last_seen_at,
                SUM(o.count) AS occurrences,
                COUNT(DISTINCT o.session_ref) AS sessions,
                COUNT(DISTINCT o.user_ref) AS players,
                GROUP_CONCAT(DISTINCT o.platform) AS platforms,
                GROUP_CONCAT(DISTINCT o.game_version) AS game_versions
         FROM error_occurrences o
         JOIN error_groups g ON g.game_id = o.game_id AND g.fingerprint = o.fingerprint
         WHERE ${clauses.join(' AND ')}
         GROUP BY g.game_id, g.fingerprint
         ORDER BY players DESC, sessions DESC, occurrences DESC
         LIMIT ?`
      )
      .all(...params, limit);

    return {
      period: { from: dateFrom, to: dateTo },
      groups: rows.map((r) => ({
        game_id: r.game_id,
        fingerprint: r.fingerprint,
        type: r.type,
        message: r.sample_message,
        source: r.source,
        line: r.line,
        col: r.col,
        occurrences: r.occurrences,
        sessions: r.sessions,
        players: r.players,
        platforms: r.platforms ? r.platforms.split(',') : [],
        game_versions: r.game_versions ? r.game_versions.split(',') : [],
        last_seen_at: new Date(r.last_seen_at).toISOString(),
      })),
    };
  }

  getGameError(args = {}) {
    const fp = String(args.fingerprint || '');
    if (!fp) throw new Error('fingerprint is required');
    const grp = args.gameId
      ? this.db.prepare('SELECT * FROM error_groups WHERE game_id = ? AND fingerprint = ?').get(String(args.gameId), fp)
      : this.db.prepare('SELECT * FROM error_groups WHERE fingerprint = ?').get(fp);
    if (!grp) return { ok: false, status: 'not_found', fingerprint: fp };
    const { dateFrom, dateTo } = parseDateRange(args.dateFrom, args.dateTo);
    const variants = this.db
      .prepare(
        `SELECT message_masked, SUM(count) AS count FROM error_occurrences
         WHERE game_id = ? AND fingerprint = ? AND day_utc >= ? AND day_utc <= ?
         GROUP BY message_masked ORDER BY count DESC LIMIT 10`
      )
      .all(grp.game_id, fp, dateFrom, dateTo);
    return {
      ok: true,
      game_id: grp.game_id,
      fingerprint: grp.fingerprint,
      type: grp.type,
      source: grp.source,
      line: grp.line,
      col: grp.col,
      stack: grp.latest_stack,
      first_seen_at: new Date(grp.first_seen_at).toISOString(),
      last_seen_at: new Date(grp.last_seen_at).toISOString(),
      total_count: grp.total_count,
      message_variants: variants,
    };
  }

  getReplayTrace(args = {}) {
    const userRef = args.userRef ? String(args.userRef).toLowerCase() : '';
    const sessionRef = args.sessionRef ? String(args.sessionRef).toLowerCase() : '';
    if (!userRef && !sessionRef) {
      throw new Error('Provide userRef or sessionRef');
    }
    const clauses = [];
    const params = [];
    if (args.gameId) {
      clauses.push('game_id = ?');
      params.push(String(args.gameId));
    }
    if (sessionRef) {
      if (sessionRef.length >= 64) {
        clauses.push('session_ref = ?');
        params.push(sessionRef);
      } else {
        clauses.push('substr(session_ref, 1, ?) = ?');
        params.push(sessionRef.length, sessionRef);
      }
    }
    if (userRef) {
      if (userRef.length >= 64) {
        clauses.push('user_ref = ?');
        params.push(userRef);
      } else {
        clauses.push('substr(user_ref, 1, ?) = ?');
        params.push(userRef.length, userRef);
      }
    }
    const matches = this.db
      .prepare(`SELECT * FROM sessions WHERE ${clauses.join(' AND ')} ORDER BY started_at DESC LIMIT 20`)
      .all(...params);
    if (matches.length === 0) {
      return { ok: false, status: 'not_found', message: 'No matching session found.' };
    }
    const withReplay = matches.find((s) => s.has_replay);
    if (!withReplay) {
      const latest = matches[0];
      return {
        ok: false,
        status: 'unsupported_no_replay',
        anonymizedUserId: `anon_${latest.user_ref.slice(0, 8)}`,
        anonymizedSessionId: `sess_${latest.session_ref.slice(0, 8)}`,
        detectedBuildVersion: latest.game_version || null,
        message: `This session (${latest.game_version || 'unknown'}) has no replay_init record.`,
      };
    }

    const initRow = this.db.prepare('SELECT * FROM replay_inits WHERE session_ref = ?').get(withReplay.session_ref);
    const chunkRows = this.db
      .prepare('SELECT seq, t0, ops_json FROM replay_chunks WHERE session_ref = ? ORDER BY seq ASC')
      .all(withReplay.session_ref);
    if (!initRow) {
      return { ok: false, status: 'unsupported_no_replay', message: 'replay_init missing for session.' };
    }
    return {
      ok: true,
      status: 'ready',
      gameId: withReplay.game_id,
      anonymizedUserId: `anon_${withReplay.user_ref.slice(0, 8)}`,
      anonymizedSessionId: `sess_${withReplay.session_ref.slice(0, 8)}`,
      platform: withReplay.platform,
      gameVersion: withReplay.game_version,
      init: JSON.parse(initRow.init_json),
      chunks: chunkRows.map((c) => ({ seq: c.seq, t0: c.t0, ops: JSON.parse(c.ops_json) })),
    };
  }

  runReadonlySql(args = {}) {
    const check = isReadonlySqlSafe(args.sql);
    if (!check.ok) {
      throw new Error(check.reason);
    }
    const limit = Math.max(1, Math.min(DEFAULT_MAX_SQL_ROWS, Math.floor(Number(args.limit) || DEFAULT_MAX_SQL_ROWS)));
    const rows = this.db.prepare(check.sql).all();
    return {
      ok: true,
      row_count: rows.length,
      truncated: rows.length > limit,
      rows: rows.slice(0, limit),
    };
  }
}
