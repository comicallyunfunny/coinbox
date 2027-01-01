import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const TEMPLATE_DIR = path.join(__dirname, 'worker-template');
const TELEMETRY_DIR = path.resolve(__dirname, '..', 'telemetry');
const CF_API = 'https://api.cloudflare.com/client/v4';

async function cfRequest(endpoint, { token, method = 'GET', body, headers = {}, fetchImpl = fetch } = {}) {
  const res = await fetchImpl(`${CF_API}${endpoint}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      ...headers,
    },
    body,
  });
  const json = await res.json().catch(() => null);
  if (!res.ok || (json && json.success === false)) {
    const errMsg =
      json?.errors?.map((e) => e.message).filter(Boolean).join('; ') ||
      `Cloudflare API HTTP ${res.status} on ${endpoint}`;
    const err = new Error(errMsg);
    err.status = res.status;
    err.errors = json?.errors || [];
    throw err;
  }
  return json?.result;
}

export async function verifyCloudflareToken(apiToken, { fetchImpl = fetch } = {}) {
  const token = String(apiToken || '').trim();
  if (!token) throw new Error('Cloudflare API token is required');
  await cfRequest('/user/tokens/verify', { token, fetchImpl });
  const accounts = await cfRequest('/accounts', { token, fetchImpl });
  const enriched = [];
  for (const acc of Array.isArray(accounts) ? accounts : []) {
    let subdomain = '';
    try {
      const sub = await cfRequest(`/accounts/${acc.id}/workers/subdomain`, { token, fetchImpl });
      subdomain = sub?.subdomain || '';
    } catch {
      subdomain = '';
    }
    enriched.push({
      id: acc.id,
      name: acc.name || acc.id,
      subdomain,
    });
  }
  return { ok: true, accounts: enriched };
}

function splitSqlStatements(sql) {
  return String(sql || '')
    .split(/;\s*(?:\r?\n|$)/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0 && !s.startsWith('--'));
}

async function ensureD1Database({ token, accountId, d1DatabaseName, fetchImpl }) {
  const list = await cfRequest(`/accounts/${accountId}/d1/database`, { token, fetchImpl });
  const existing = (Array.isArray(list) ? list : []).find((db) => db.name === d1DatabaseName);
  if (existing) {
    return { uuid: existing.uuid, name: existing.name, created: false };
  }
  const created = await cfRequest(`/accounts/${accountId}/d1/database`, {
    token,
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: d1DatabaseName }),
    fetchImpl,
  });
  return { uuid: created.uuid, name: created.name || d1DatabaseName, created: true };
}

async function applySchema({ token, accountId, databaseId, fetchImpl }) {
  const schemaSql = fs.readFileSync(path.join(TEMPLATE_DIR, 'schema.sql'), 'utf8');
  const statements = splitSqlStatements(schemaSql);
  for (const sql of statements) {
    await cfRequest(`/accounts/${accountId}/d1/database/${databaseId}/query`, {
      token,
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sql }),
      fetchImpl,
    });
  }
  return statements.length;
}

function buildWorkerModules() {
  return {
    'worker.mjs': fs.readFileSync(path.join(TEMPLATE_DIR, 'worker.mjs'), 'utf8'),
    'db-d1.mjs': fs.readFileSync(path.join(TEMPLATE_DIR, 'db-d1.mjs'), 'utf8'),
    'mcp-tools.mjs': fs.readFileSync(path.join(TELEMETRY_DIR, 'mcp-tools.mjs'), 'utf8'),
    'shared.mjs': fs.readFileSync(path.join(TELEMETRY_DIR, 'shared.mjs'), 'utf8'),
  };
}

export async function uploadWorkerScript({
  token,
  accountId,
  workerName,
  serviceName,
  d1DatabaseId,
  gameKeys = {},
  telemetrySalt,
  mcpSecret,
  defaultIngestKey = '',
  fetchImpl = fetch,
}) {
  const bindings = [
    { type: 'd1', name: 'DB', id: d1DatabaseId },
    { type: 'plain_text', name: 'SERVICE_NAME', text: String(serviceName || 'game-diagnostics-server') },
    { type: 'plain_text', name: 'GAME_KEYS', text: JSON.stringify(gameKeys || {}) },
  ];
  if (defaultIngestKey) {
    bindings.push({ type: 'plain_text', name: 'INGEST_KEY', text: String(defaultIngestKey) });
  }
  if (telemetrySalt) {
    bindings.push({ type: 'secret_text', name: 'TELEMETRY_SALT', text: String(telemetrySalt) });
  }
  if (mcpSecret) {
    bindings.push({ type: 'secret_text', name: 'MCP_SECRET', text: String(mcpSecret) });
  }

  const metadata = {
    main_module: 'worker.mjs',
    compatibility_date: '2025-12-01',
    bindings,
  };

  const form = new FormData();
  form.append('metadata', new Blob([JSON.stringify(metadata)], { type: 'application/json' }), 'metadata.json');

  const modules = buildWorkerModules();
  for (const [filename, content] of Object.entries(modules)) {
    form.append(filename, new Blob([content], { type: 'application/javascript+module' }), filename);
  }

  await cfRequest(`/accounts/${accountId}/workers/scripts/${encodeURIComponent(workerName)}`, {
    token,
    method: 'PUT',
    body: form,
    fetchImpl,
  });

  await cfRequest(`/accounts/${accountId}/workers/scripts/${encodeURIComponent(workerName)}/subdomain`, {
    token,
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ enabled: true }),
    fetchImpl,
  });
}

export async function provisionAndDeployWorker({
  apiToken,
  accountId,
  workerName = 'game-diagnostics',
  serviceName = 'game-diagnostics-server',
  d1DatabaseName = 'game-diagnostics-db',
  gameKeys = {},
  telemetrySalt,
  mcpSecret,
  defaultIngestKey = '',
  fetchImpl = fetch,
}) {
  const token = String(apiToken || '').trim();
  if (!token) throw new Error('Cloudflare API token is required');
  if (!accountId) throw new Error('Cloudflare accountId is required');
  if (!telemetrySalt || !mcpSecret) throw new Error('telemetrySalt and mcpSecret are required');

  const subRes = await cfRequest(`/accounts/${accountId}/workers/subdomain`, { token, fetchImpl });
  const subdomain = subRes?.subdomain || '';
  if (!subdomain) {
    throw new Error('This Cloudflare account does not have a workers.dev subdomain configured yet.');
  }

  const db = await ensureD1Database({ token, accountId, d1DatabaseName, fetchImpl });
  const statementCount = await applySchema({ token, accountId, databaseId: db.uuid, fetchImpl });

  await uploadWorkerScript({
    token,
    accountId,
    workerName,
    serviceName,
    d1DatabaseId: db.uuid,
    gameKeys,
    telemetrySalt,
    mcpSecret,
    defaultIngestKey,
    fetchImpl,
  });

  const workerUrl = `https://${workerName}.${subdomain}.workers.dev`;
  let healthOk = false;
  try {
    const hRes = await fetchImpl(`${workerUrl}/health`);
    healthOk = hRes.ok;
  } catch {
    healthOk = false;
  }

  return {
    ok: true,
    workerName,
    serviceName,
    subdomain,
    d1DatabaseId: db.uuid,
    d1DatabaseName: db.name,
    d1Created: db.created,
    schemaStatementsApplied: statementCount,
    workerUrl,
    ingestUrl: `${workerUrl}/api/v1/ingest`,
    mcpUrl: `${workerUrl}/mcp`,
    healthOk,
    deployedAt: new Date().toISOString(),
  };
}

export async function updateWorkerGameKeys({
  apiToken,
  accountId,
  workerName,
  serviceName,
  d1DatabaseId,
  gameKeys,
  telemetrySalt,
  mcpSecret,
  defaultIngestKey = '',
  fetchImpl = fetch,
}) {
  await uploadWorkerScript({
    token: apiToken,
    accountId,
    workerName,
    serviceName,
    d1DatabaseId,
    gameKeys,
    telemetrySalt,
    mcpSecret,
    defaultIngestKey,
    fetchImpl,
  });
  return { ok: true, keyCount: Object.keys(gameKeys || {}).length };
}

export function detectWranglerCli() {
  try {
    const out = execFileSync('wrangler', ['--version'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 3000,
    }).trim();
    return { installed: true, version: out };
  } catch {
    return { installed: false, version: null };
  }
}

export function generateWranglerBundle(outDir, opts = {}) {
  const dir = path.resolve(outDir);
  fs.mkdirSync(dir, { recursive: true });
  const modules = buildWorkerModules();
  for (const [filename, content] of Object.entries(modules)) {
    fs.writeFileSync(path.join(dir, filename), content, 'utf8');
  }
  fs.copyFileSync(path.join(TEMPLATE_DIR, 'schema.sql'), path.join(dir, 'schema.sql'));
  const tmpl = fs.readFileSync(path.join(TEMPLATE_DIR, 'wrangler.toml.tmpl'), 'utf8');
  const rendered = tmpl
    .replace('{{WORKER_NAME}}', opts.workerName || 'game-diagnostics')
    .replace('{{SERVICE_NAME}}', opts.serviceName || 'game-diagnostics-server')
    .replace('{{INGEST_KEY}}', opts.defaultIngestKey || '')
    .replace('{{GAME_KEYS}}', JSON.stringify(opts.gameKeys || {}))
    .replace('{{D1_DATABASE_NAME}}', opts.d1DatabaseName || 'game-diagnostics-db')
    .replace('{{D1_DATABASE_ID}}', opts.d1DatabaseId || 'REPLACE_WITH_D1_DATABASE_ID');
  fs.writeFileSync(path.join(dir, 'wrangler.toml'), rendered, 'utf8');
  return { outDir: dir, files: [...Object.keys(modules), 'schema.sql', 'wrangler.toml'] };
}
