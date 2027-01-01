#!/usr/bin/env node
import crypto from 'node:crypto';
import http from 'node:http';
import { execFile } from 'node:child_process';

const AUTH_BASE = 'https://developer.playgama.com';
const REGISTER_URL = `${AUTH_BASE}/api/oauth/register`;
const AUTHORIZE_URL = `${AUTH_BASE}/api/oauth/authorize`;
const TOKEN_URL = `${AUTH_BASE}/api/oauth/token`;

function base64Url(buf) {
  return buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

async function registerClient(redirectUri) {
  const res = await fetch(REGISTER_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      client_name: 'coinbox-playgama-agent',
      redirect_uris: [redirectUri],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
      scope: 'mcp',
    }),
  });
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new Error(`Dynamic client registration failed (HTTP ${res.status}): ${body}`);
  }
  return res.json();
}

async function exchangeCode({ clientId, code, redirectUri, codeVerifier }) {
  const params = new URLSearchParams({
    grant_type: 'authorization_code',
    client_id: clientId,
    code,
    redirect_uri: redirectUri,
    code_verifier: codeVerifier,
  });
  const res = await fetch(TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: params.toString(),
  });
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new Error(`Token exchange failed (HTTP ${res.status}): ${body}`);
  }
  return res.json();
}

async function testRefresh({ clientId, refreshToken }) {
  const params = new URLSearchParams({
    grant_type: 'refresh_token',
    client_id: clientId,
    refresh_token: refreshToken,
  });
  const res = await fetch(TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: params.toString(),
  });
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new Error(`Test refresh failed (HTTP ${res.status}): ${body}`);
  }
  return res.json();
}

export async function runPlaygamaOAuthSetup() {
  const verifier = base64Url(crypto.randomBytes(32));
  const challenge = base64Url(crypto.createHash('sha256').update(verifier).digest());
  const state = base64Url(crypto.randomBytes(16));

  let resolveCode;
  let rejectCode;
  const codePromise = new Promise((res, rej) => {
    resolveCode = res;
    rejectCode = rej;
  });

  const server = http.createServer((req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    if (url.pathname !== '/callback') {
      res.writeHead(404);
      res.end('Not found');
      return;
    }
    const err = url.searchParams.get('error');
    const code = url.searchParams.get('code');
    const retState = url.searchParams.get('state');
    if (err) {
      res.writeHead(400, { 'Content-Type': 'text/plain' });
      res.end(`Authorization failed: ${err}`);
      rejectCode(new Error(`Authorization failed: ${err}`));
      return;
    }
    if (!code || retState !== state) {
      res.writeHead(400, { 'Content-Type': 'text/plain' });
      res.end('Invalid callback state or missing code.');
      rejectCode(new Error('Invalid callback state or missing code'));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/html' });
    res.end('<h2>Playgama authorization complete!</h2><p>You can close this tab.</p>');
    resolveCode(code);
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const redirectUri = `http://127.0.0.1:${server.address().port}/callback`;

  try {
    const reg = await registerClient(redirectUri);
    const clientId = reg.client_id;
    if (!clientId) throw new Error('Playgama registration did not return client_id');

    const authUrl = new URL(AUTHORIZE_URL);
    authUrl.searchParams.set('response_type', 'code');
    authUrl.searchParams.set('client_id', clientId);
    authUrl.searchParams.set('redirect_uri', redirectUri);
    authUrl.searchParams.set('scope', 'mcp');
    authUrl.searchParams.set('code_challenge', challenge);
    authUrl.searchParams.set('code_challenge_method', 'S256');
    authUrl.searchParams.set('state', state);

    process.stdout.write(`Open this URL to authorize Playgama:\n${authUrl.toString()}\n`);
    execFile('xdg-open', [authUrl.toString()], () => {});

    const code = await codePromise;
    const tokens = await exchangeCode({ clientId, code, redirectUri, codeVerifier: verifier });
    if (!tokens.refresh_token) throw new Error('Playgama did not return a refresh_token.');
    const refreshed = await testRefresh({ clientId, refreshToken: tokens.refresh_token });
    const finalRefresh = refreshed.refresh_token || tokens.refresh_token;
    return {
      ok: true,
      clientId,
      refreshToken: finalRefresh,
      rotated: Boolean(refreshed.refresh_token && refreshed.refresh_token !== tokens.refresh_token),
    };
  } finally {
    server.close();
  }
}

if (process.argv[1] && new URL(import.meta.url).pathname === process.argv[1]) {
  runPlaygamaOAuthSetup()
    .then((out) => {
      process.stdout.write(`PLAYGAMA_CLIENT_ID=${out.clientId}\nPLAYGAMA_REFRESH_TOKEN=${out.refreshToken}\n`);
    })
    .catch((err) => {
      process.stderr.write(`Error: ${err.message}\n`);
      process.exit(1);
    });
}
