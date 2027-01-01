#!/usr/bin/env node
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');

const api = spawn(
  process.execPath,
  [
    '--watch',
    '--watch-preserve-output',
    `--watch-path=${path.join(ROOT, 'bin')}`,
    `--watch-path=${path.join(ROOT, 'packages')}`,
    path.join(ROOT, 'bin', 'coinbox.mjs'),
    'serve',
    '--no-open',
  ],
  {
    cwd: ROOT,
    stdio: 'inherit',
    env: { ...process.env, PORT: process.env.PORT || '4310' },
  }
);

const viteBin = path.join(ROOT, 'node_modules', '.bin', 'vite');
const ui = spawn(viteBin, [], {
  cwd: ROOT,
  stdio: 'inherit',
  env: process.env,
});

function shutdown(code = 0) {
  try { api.kill('SIGTERM'); } catch {}
  try { ui.kill('SIGTERM'); } catch {}
  process.exit(code);
}

api.on('exit', (code) => {
  if (code && code !== 0) shutdown(code);
});
ui.on('exit', (code) => {
  if (code && code !== 0) shutdown(code);
});
process.on('SIGINT', () => shutdown(0));
process.on('SIGTERM', () => shutdown(0));
