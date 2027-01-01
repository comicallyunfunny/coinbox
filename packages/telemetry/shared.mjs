export const DEFAULT_MAX_SQL_ROWS = 200;

export function utcDay(ms) {
  return new Date(Number.isFinite(ms) ? ms : Date.now()).toISOString().slice(0, 10);
}

export function maskMessage(msg) {
  return String(msg || '')
    .slice(0, 400)
    .replace(/https?:\/\/[^\s/]+/gi, 'https://<host>')
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '<email>')
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, '<uuid>')
    .replace(/\b\d{4,}\b/g, '#');
}

export function percentile(sortedArr, p) {
  if (!sortedArr.length) return null;
  const idx = Math.min(sortedArr.length - 1, Math.max(0, Math.floor((sortedArr.length - 1) * p)));
  return sortedArr[idx];
}

export function round(n, decimals = 2) {
  if (n === null || n === undefined || !Number.isFinite(Number(n))) return null;
  const f = Math.pow(10, decimals);
  return Math.round(Number(n) * f) / f;
}

export function addDays(dayStr, deltaDays) {
  const d = new Date(`${dayStr}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + deltaDays);
  return d.toISOString().slice(0, 10);
}

export function parseDateRange(dateFrom, dateTo) {
  const today = utcDay(Date.now());
  const to = /^\d{4}-\d{2}-\d{2}$/.test(String(dateTo || '')) ? String(dateTo) : today;
  const from = /^\d{4}-\d{2}-\d{2}$/.test(String(dateFrom || '')) ? String(dateFrom) : addDays(to, -13);
  return { dateFrom: from, dateTo: to };
}

export function parseAbPairs(abGroup) {
  const out = {};
  const s = String(abGroup || '');
  if (!s || s === 'none') return out;
  for (const part of s.split('|')) {
    const idx = part.indexOf(':');
    if (idx > 0) {
      out[part.slice(0, idx)] = part.slice(idx + 1);
    }
  }
  return out;
}

export function isReadonlySqlSafe(sql) {
  const cleaned = String(sql || '')
    .replace(/--[^\n]*/g, ' ')
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .trim();
  if (!cleaned) return { ok: false, reason: 'Empty SQL query.' };
  const withoutTrailingSemi = cleaned.replace(/;\s*$/, '');
  if (withoutTrailingSemi.includes(';')) {
    return { ok: false, reason: 'Only a single SQL statement is allowed.' };
  }
  if (!/^(SELECT|WITH)\b/i.test(withoutTrailingSemi)) {
    return { ok: false, reason: 'Only SELECT / WITH read-only queries are allowed.' };
  }
  if (
    /\b(INSERT|UPDATE|DELETE|DROP|ALTER|CREATE|PRAGMA|ATTACH|DETACH|REPLACE|VACUUM|REINDEX|BEGIN|COMMIT|ROLLBACK|SAVEPOINT)\b/i.test(
      withoutTrailingSemi
    )
  ) {
    return { ok: false, reason: 'Mutating or administrative SQL keywords are forbidden.' };
  }
  return { ok: true, sql: withoutTrailingSemi };
}
