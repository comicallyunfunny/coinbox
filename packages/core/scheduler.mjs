import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { resolvePlatformCapabilities } from '../platforms/catalog.mjs';

function matchField(expr, value, min, max) {
  const s = String(expr || '*').trim();
  if (s === '*') return true;
  for (const part of s.split(',')) {
    const p = part.trim();
    if (!p) continue;
    const stepParts = p.split('/');
    const rangeExpr = stepParts[0];
    const step = stepParts[1] ? Number(stepParts[1]) : 1;
    if (!Number.isFinite(step) || step <= 0) continue;

    let start = min;
    let end = max;
    if (rangeExpr !== '*') {
      if (rangeExpr.includes('-')) {
        const [a, b] = rangeExpr.split('-').map(Number);
        if (!Number.isFinite(a) || !Number.isFinite(b)) continue;
        start = a;
        end = b;
      } else {
        const n = Number(rangeExpr);
        if (!Number.isFinite(n)) continue;
        start = n;
        end = stepParts[1] ? max : n;
      }
    }
    if (value >= start && value <= end && (value - start) % step === 0) {
      return true;
    }
  }
  return false;
}

function getDatePartsInTz(date, timeZone = 'UTC') {
  try {
    const fmt = new Intl.DateTimeFormat('en-US', {
      timeZone,
      hour12: false,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      weekday: 'short',
    });
    const parts = Object.fromEntries(fmt.formatToParts(date).map((p) => [p.type, p.value]));
    const dowMap = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
    return {
      minute: Number(parts.minute),
      hour: Number(parts.hour) % 24,
      day: Number(parts.day),
      month: Number(parts.month),
      dow: dowMap[parts.weekday] ?? date.getUTCDay(),
      key: `${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}`,
    };
  } catch {
    return {
      minute: date.getUTCMinutes(),
      hour: date.getUTCHours(),
      day: date.getUTCDate(),
      month: date.getUTCMonth() + 1,
      dow: date.getUTCDay(),
      key: date.toISOString().slice(0, 16),
    };
  }
}

export function matchesCron(cronExpr, date = new Date(), timeZone = 'UTC') {
  const cleaned = String(cronExpr || '')
    .replace(/^[A-Z_]+=\S+\s+/i, '')
    .trim();
  const fields = cleaned.split(/\s+/);
  if (fields.length !== 5) return false;
  const [minE, hourE, dayE, monE, dowE] = fields;
  const p = getDatePartsInTz(date, timeZone);
  return (
    matchField(minE, p.minute, 0, 59) &&
    matchField(hourE, p.hour, 0, 23) &&
    matchField(dayE, p.day, 1, 31) &&
    matchField(monE, p.month, 1, 12) &&
    matchField(dowE, p.dow, 0, 6)
  );
}

export function getNextRunPreview(cronExpr, timeZone = 'UTC', fromDate = new Date()) {
  const start = new Date(fromDate.getTime());
  start.setSeconds(0, 0);
  start.setMinutes(start.getMinutes() + 1);
  // Check up to 7 days of minutes (10080 iterations)
  for (let i = 0; i < 10080; i++) {
    const candidate = new Date(start.getTime() + i * 60_000);
    if (matchesCron(cronExpr, candidate, timeZone)) {
      return candidate.toISOString();
    }
  }
  return null;
}

export function getPreviousScheduledSlot(
  cronExpr,
  timeZone = 'UTC',
  fromDate = new Date(),
  maxLookbackMinutes = 7 * 1440
) {
  const start = new Date(fromDate.getTime());
  start.setSeconds(0, 0);
  const limit = Math.max(1, Number(maxLookbackMinutes) || 7 * 1440);
  for (let i = 0; i <= limit; i++) {
    const candidate = new Date(start.getTime() - i * 60_000);
    if (matchesCron(cronExpr, candidate, timeZone)) {
      return candidate.toISOString();
    }
  }
  return null;
}

function format12Hour(hour, minute) {
  const h = Number(hour) % 24;
  const m = Number(minute);
  const suffix = h >= 12 ? 'PM' : 'AM';
  const h12 = h % 12 === 0 ? 12 : h % 12;
  const mm = String(m).padStart(2, '0');
  return `${h12}:${mm} ${suffix}`;
}

export function formatScheduleHuman(cronExpr) {
  const cleaned = String(cronExpr || '').trim();
  const parts = cleaned.split(/\s+/);
  if (parts.length !== 5) return cleaned || 'Manual';
  const [minE, hourE, dayE, monE, dowE] = parts;
  if (/^\d+$/.test(minE) && /^\d+$/.test(hourE) && monE === '*' && dowE === '*') {
    const timeLabel = format12Hour(Number(hourE), Number(minE));
    if (dayE === '*') {
      return `Daily at ${timeLabel}`;
    }
    const stepMatch = dayE.match(/^\*\/(\d+)$/);
    if (stepMatch) {
      const n = Number(stepMatch[1]);
      return n === 1 ? `Daily at ${timeLabel}` : `Every ${n} days at ${timeLabel}`;
    }
  }
  if (/^\d+$/.test(minE) && hourE.startsWith('*/') && dayE === '*' && monE === '*' && dowE === '*') {
    const n = Number(hourE.slice(2));
    if (Number.isFinite(n) && n > 0) return n === 1 ? 'Every hour' : `Every ${n} hours`;
  }
  if (minE.startsWith('*/') && hourE === '*' && dayE === '*' && monE === '*' && dowE === '*') {
    const n = Number(minE.slice(2));
    if (Number.isFinite(n) && n > 0) return n === 1 ? 'Every minute' : `Every ${n} minutes`;
  }
  return cleaned;
}

function loadSchedulerState(statePath) {
  if (!statePath || !fs.existsSync(statePath)) {
    return { version: 1, lastTickAt: null, lastFiredAt: {} };
  }
  try {
    const raw = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    return {
      version: 1,
      lastTickAt: typeof raw?.lastTickAt === 'string' ? raw.lastTickAt : null,
      lastFiredAt: raw?.lastFiredAt && typeof raw.lastFiredAt === 'object' ? raw.lastFiredAt : {},
    };
  } catch {
    return { version: 1, lastTickAt: null, lastFiredAt: {} };
  }
}

function saveSchedulerState(statePath, state) {
  if (!statePath) return;
  try {
    fs.mkdirSync(path.dirname(statePath), { recursive: true, mode: 0o700 });
    const tmp = `${statePath}.tmp.${process.pid}.${crypto.randomBytes(2).toString('hex')}`;
    fs.writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
    fs.renameSync(tmp, statePath);
  } catch {
    // ignore state persistence errors
  }
}

export class CoinboxScheduler {
  constructor({
    loadGames,
    onRunIteration,
    onRunWatch,
    pollIntervalMs = 30_000,
    statePath = null,
    isGameBusy = null,
    wakeGraceMs = 60_000,
  }) {
    this.loadGames = loadGames;
    this.onRunIteration = onRunIteration;
    this.onRunWatch = onRunWatch;
    this.pollIntervalMs = pollIntervalMs;
    this.statePath = statePath ? path.resolve(statePath) : null;
    this.isGameBusy = typeof isGameBusy === 'function' ? isGameBusy : null;
    this.wakeGraceMs = Math.max(0, Number(wakeGraceMs) || 0);
    this.timer = null;
    this.lastFiredKeys = new Map();
    this.state = loadSchedulerState(this.statePath);
    this._lastTickMs = this.state.lastTickAt ? Date.parse(this.state.lastTickAt) || 0 : 0;
    this._wakeDeferUntilMs = 0;
  }

  getState() {
    return {
      running: Boolean(this.timer),
      lastTickAt: this.state.lastTickAt || null,
      lastFiredAt: { ...this.state.lastFiredAt },
      wakeDeferUntil: this._wakeDeferUntilMs > Date.now() ? new Date(this._wakeDeferUntilMs).toISOString() : null,
    };
  }

  start() {
    if (this.timer) return;
    this.timer = setInterval(() => {
      void this.tick();
    }, this.pollIntervalMs);
    this.timer.unref?.();
  }

  stop() {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  async tick(now = new Date()) {
    const nowMs = now.getTime();
    const sleepThresholdMs = Math.max(this.pollIntervalMs * 4, 180_000);
    if (this._lastTickMs > 0 && nowMs - this._lastTickMs > sleepThresholdMs && this.wakeGraceMs > 0) {
      this._wakeDeferUntilMs = nowMs + this.wakeGraceMs;
    }
    this._lastTickMs = nowMs;
    this.state.lastTickAt = now.toISOString();
    let stateDirty = false;

    if (this._wakeDeferUntilMs > nowMs) {
      saveSchedulerState(this.statePath, this.state);
      return { deferred: true, wakeDeferUntil: new Date(this._wakeDeferUntilMs).toISOString() };
    }

    const items = await this.loadGames();
    for (const { game, config } of items) {
      if (config?.schedule?.enabled && config.schedule.cron) {
        const tz = config.schedule.timezone || 'UTC';
        const parts = getDatePartsInTz(now, tz);
        const fireId = `iter:${game.id}`;
        const exactMatch =
          this.lastFiredKeys.get(fireId) !== parts.key && matchesCron(config.schedule.cron, now, tz);
        let catchUpMatch = false;

        if (!exactMatch && config.schedule.catchUpMissed !== false) {
          const lastIso = this.state.lastFiredAt[fireId];
          if (!lastIso) {
            // Baseline first time enabled so we never fire retroactively
            this.state.lastFiredAt[fireId] = now.toISOString();
            stateDirty = true;
          } else if (this.lastFiredKeys.get(fireId) !== parts.key) {
            const prevSlot = getPreviousScheduledSlot(config.schedule.cron, tz, now, 7 * 1440);
            if (prevSlot && Date.parse(prevSlot) > Date.parse(lastIso)) {
              catchUpMatch = true;
            }
          }
        }

        if ((exactMatch || catchUpMatch) && !this.isGameBusy?.(game.id)) {
          this.lastFiredKeys.set(fireId, parts.key);
          this.state.lastFiredAt[fireId] = now.toISOString();
          stateDirty = true;
          saveSchedulerState(this.statePath, this.state);
          try {
            await this.onRunIteration(game, config, { catchUp: catchUpMatch && !exactMatch });
          } catch {
            // handled by spawner/logger
          }
        }
      }

      for (const p of config?.platforms || []) {
        if (!p.enabled || p.watchEnabled === false) continue;
        const caps = resolvePlatformCapabilities(p.id, p);
        if (!caps.approvalWatch && !caps.rejectionWatch) continue;
        const cron = p.watchCron || caps.defaultWatchCron;
        if (!cron) continue;
        const tz = config.schedule?.timezone || 'UTC';
        const parts = getDatePartsInTz(now, tz);
        const fireId = `watch:${game.id}:${p.id}`;
        const exactMatch = this.lastFiredKeys.get(fireId) !== parts.key && matchesCron(cron, now, tz);
        let catchUpMatch = false;

        if (!exactMatch && config.schedule?.catchUpMissed !== false) {
          const lastIso = this.state.lastFiredAt[fireId];
          if (!lastIso) {
            this.state.lastFiredAt[fireId] = now.toISOString();
            stateDirty = true;
          } else if (this.lastFiredKeys.get(fireId) !== parts.key) {
            const prevSlot = getPreviousScheduledSlot(cron, tz, now, 24 * 60);
            if (prevSlot && Date.parse(prevSlot) > Date.parse(lastIso)) {
              catchUpMatch = true;
            }
          }
        }

        if (exactMatch || catchUpMatch) {
          this.lastFiredKeys.set(fireId, parts.key);
          this.state.lastFiredAt[fireId] = now.toISOString();
          stateDirty = true;
          saveSchedulerState(this.statePath, this.state);
          try {
            await this.onRunWatch?.(game, config, p, { catchUp: catchUpMatch && !exactMatch });
          } catch {
            // ignore
          }
        }
      }
    }

    if (stateDirty) {
      saveSchedulerState(this.statePath, this.state);
    }
    return { deferred: false };
  }
}
