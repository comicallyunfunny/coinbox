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

export class CoinboxScheduler {
  constructor({ loadGames, onRunIteration, onRunWatch, pollIntervalMs = 30_000 }) {
    this.loadGames = loadGames;
    this.onRunIteration = onRunIteration;
    this.onRunWatch = onRunWatch;
    this.pollIntervalMs = pollIntervalMs;
    this.timer = null;
    this.lastFiredKeys = new Map();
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
    const items = await this.loadGames();
    for (const { game, config } of items) {
      if (config?.schedule?.enabled && config.schedule.cron) {
        const tz = config.schedule.timezone || 'UTC';
        const parts = getDatePartsInTz(now, tz);
        const fireId = `iter:${game.id}`;
        if (this.lastFiredKeys.get(fireId) !== parts.key && matchesCron(config.schedule.cron, now, tz)) {
          this.lastFiredKeys.set(fireId, parts.key);
          try {
            await this.onRunIteration(game, config);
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
        if (this.lastFiredKeys.get(fireId) !== parts.key && matchesCron(cron, now, tz)) {
          this.lastFiredKeys.set(fireId, parts.key);
          try {
            await this.onRunWatch?.(game, config, p);
          } catch {
            // ignore
          }
        }
      }
    }
  }
}
