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
  dispatchConfig = null,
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
  if (dispatchConfig && dispatchConfig.githubRepo) {
    if (dispatchConfig.gameId) {
      bindings.push({ type: 'plain_text', name: 'DISPATCH_GAME_ID', text: String(dispatchConfig.gameId) });
    }
    bindings.push(
      { type: 'plain_text', name: 'GITHUB_DISPATCH_REPO', text: String(dispatchConfig.githubRepo) },
      { type: 'plain_text', name: 'DISPATCH_MIN_PLAYS', text: String(Math.max(1, Number(dispatchConfig.minPlays || 10))) },
      { type: 'plain_text', name: 'DISPATCH_MAX_DAYS', text: String(Math.max(1, Number(dispatchConfig.maxDays || 5))) },
      { type: 'plain_text', name: 'DISPATCH_COOLDOWN_HOURS', text: String(Math.max(1, Number(dispatchConfig.cooldownHours || 12))) }
    );
    if (dispatchConfig.githubToken) {
      bindings.push({ type: 'secret_text', name: 'GITHUB_DISPATCH_TOKEN', text: String(dispatchConfig.githubToken) });
    }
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
  const dispatchVars = opts.dispatchVars && typeof opts.dispatchVars === 'object'
    ? Object.entries(opts.dispatchVars)
        .filter(([, v]) => v !== undefined && v !== null && String(v) !== '')
        .map(([k, v]) => `\n${k} = ${JSON.stringify(String(v))}`)
        .join('')
    : '';
  const crons = Array.isArray(opts.crons) ? opts.crons.map((c) => String(c || '').trim()).filter(Boolean) : [];
  const cronSection = crons.length > 0 ? `\n\n[triggers]\ncrons = ${JSON.stringify(crons)}` : '';

  const tmpl = fs.readFileSync(path.join(TEMPLATE_DIR, 'wrangler.toml.tmpl'), 'utf8');
  const rendered = tmpl
    .replace('{{WORKER_NAME}}', opts.workerName || 'game-diagnostics')
    .replace('{{SERVICE_NAME}}', opts.serviceName || 'game-diagnostics-server')
    .replace('{{INGEST_KEY}}', opts.defaultIngestKey || '')
    .replace('{{GAME_KEYS}}', JSON.stringify(opts.gameKeys || {}))
    .replace('{{DISPATCH_VARS}}', dispatchVars)
    .replace('{{D1_DATABASE_NAME}}', opts.d1DatabaseName || 'game-diagnostics-db')
    .replace('{{D1_DATABASE_ID}}', opts.d1DatabaseId || 'REPLACE_WITH_D1_DATABASE_ID')
    .replace('{{CRON_TRIGGERS}}', cronSection);
  fs.writeFileSync(path.join(dir, 'wrangler.toml'), rendered, 'utf8');
  return { outDir: dir, files: [...Object.keys(modules), 'schema.sql', 'wrangler.toml'] };
}

export async function configureWorkerCronTrigger({
  apiToken,
  accountId,
  workerName,
  crons = ['0 */6 * * *'],
  fetchImpl = fetch,
}) {
  const token = String(apiToken || '').trim();
  if (!token) throw new Error('Cloudflare API token is required');
  if (!accountId) throw new Error('Cloudflare accountId is required');
  if (!workerName) throw new Error('Cloudflare workerName is required');
  const schedules = (Array.isArray(crons) ? crons : [])
    .map((c) => String(c || '').trim())
    .filter(Boolean)
    .map((cron) => ({ cron }));
  return cfRequest(`/accounts/${accountId}/workers/scripts/${encodeURIComponent(workerName)}/schedules`, {
    token,
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(schedules),
    fetchImpl,
  });
}

export async function configureGameCloudflareTrigger({
  game,
  ws = {},
  secrets = {},
  coinboxHome,
  enabled = true,
  cron = '0 */6 * * *',
  minPlays = 10,
  maxDays = 5,
  cooldownHours = 12,
  githubRepo = '',
  githubToken = '',
  fetchImpl = fetch,
  execImpl = execFileSync,
}) {
  const cf = game?.cloudflare || {};
  if (!cf.workerName || !cf.workerUrl) {
    throw new Error('Deploy a dedicated Cloudflare Worker for this game before enabling the event-driven trigger.');
  }
  const cleanCron = String(cron || '0 */6 * * *').trim();
  const cleanMinPlays = Math.max(1, Number(minPlays || 10));
  const cleanMaxDays = Math.max(1, Number(maxDays || 5));
  const cleanCooldownHours = Math.max(1, Number(cooldownHours || 12));
  const cleanRepo = String(githubRepo || '').trim();

  if (enabled && !cleanRepo) {
    throw new Error('A GitHub remote (owner/repo) is required for the Cloudflare dispatch trigger.');
  }

  const dispatchConfig = enabled
    ? {
        gameId: game.id,
        githubRepo: cleanRepo,
        githubToken: String(githubToken || '').trim(),
        minPlays: cleanMinPlays,
        maxDays: cleanMaxDays,
        cooldownHours: cleanCooldownHours,
      }
    : null;

  const accountId = cf.accountId || ws?.cloudflare?.accountId || '';
  const d1DatabaseId = cf.d1DatabaseId || '';
  const gameKeys = game?.appKey ? { [game.appKey]: game.id } : {};

  let mode = 'rest_api';
  if (secrets?.cloudflareApiToken && accountId && d1DatabaseId) {
    await uploadWorkerScript({
      token: secrets.cloudflareApiToken,
      accountId,
      workerName: cf.workerName,
      serviceName: cf.serviceName || `${cf.workerName}-server`,
      d1DatabaseId,
      gameKeys,
      telemetrySalt: secrets.telemetrySalt,
      mcpSecret: secrets.mcpSecret,
      dispatchConfig,
      fetchImpl,
    });
    await configureWorkerCronTrigger({
      apiToken: secrets.cloudflareApiToken,
      accountId,
      workerName: cf.workerName,
      crons: enabled ? [cleanCron] : [],
      fetchImpl,
    });
  } else {
    mode = 'wrangler';
    if (!coinboxHome) {
      throw new Error('No Cloudflare API token or coinboxHome directory available to deploy trigger.');
    }
    const workerDir = path.join(coinboxHome, 'cloudflare-workers', game.id);
    generateWranglerBundle(workerDir, {
      workerName: cf.workerName,
      serviceName: cf.serviceName || `${cf.workerName}-server`,
      d1DatabaseName: cf.d1DatabaseName || `${cf.workerName}-db`,
      d1DatabaseId: d1DatabaseId || 'REPLACE_WITH_D1_DATABASE_ID',
      gameKeys,
      dispatchVars: enabled
        ? {
            DISPATCH_GAME_ID: game.id,
            GITHUB_DISPATCH_REPO: cleanRepo,
            DISPATCH_MIN_PLAYS: cleanMinPlays,
            DISPATCH_MAX_DAYS: cleanMaxDays,
            DISPATCH_COOLDOWN_HOURS: cleanCooldownHours,
          }
        : null,
      crons: enabled ? [cleanCron] : [],
    });
    const env = {
      ...process.env,
      WRANGLER_HIDE_BANNER: 'true',
      ...(accountId ? { CLOUDFLARE_ACCOUNT_ID: accountId } : {}),
    };
    if (enabled && githubToken) {
      execImpl('npx', ['wrangler', 'secret', 'put', 'GITHUB_DISPATCH_TOKEN'], {
        cwd: workerDir,
        env,
        input: String(githubToken),
        encoding: 'utf8',
        stdio: ['pipe', 'pipe', 'pipe'],
        timeout: 30_000,
      });
    }
    execImpl('npx', ['wrangler', 'deploy'], {
      cwd: workerDir,
      env,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 60_000,
    });
  }

  return {
    ok: true,
    mode,
    trigger: {
      enabled: Boolean(enabled),
      cron: cleanCron,
      minPlays: cleanMinPlays,
      maxDays: cleanMaxDays,
      cooldownHours: cleanCooldownHours,
      githubRepo: enabled ? cleanRepo : null,
      updatedAt: new Date().toISOString(),
    },
  };
}
