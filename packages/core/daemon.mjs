import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getCoinboxHome } from './workspace.mjs';

const SYSTEMD_SERVICE = 'coinbox.service';
const LAUNCHD_LABEL = 'dev.coinbox.daemon';
const WINDOWS_TASK_NAME = 'CoinboxDaemon';

function xmlEscape(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export function renderDaemonSpec({
  platform = process.platform,
  homeDir = os.homedir(),
  coinboxRoot,
  coinboxHome = getCoinboxHome(),
  nodeBin = process.execPath,
  port = 4310,
} = {}) {
  const root = path.resolve(coinboxRoot || process.cwd());
  const entry = path.join(root, 'bin', 'coinbox.mjs');
  const resolvedHome = path.resolve(coinboxHome);
  const logPath = path.join(resolvedHome, 'logs', 'daemon.log');
  const envPath = process.env.PATH || '/usr/local/bin:/usr/bin:/bin';
  const safePort = Number.isFinite(Number(port)) && Number(port) > 0 ? Math.floor(Number(port)) : 4310;

  if (platform === 'linux') {
    const unitPath = path.join(homeDir, '.config', 'systemd', 'user', SYSTEMD_SERVICE);
    const content = [
      '[Unit]',
      'Description=Coinbox Local Background Service',
      'After=network-online.target',
      '',
      '[Service]',
      'Type=simple',
      `ExecStart="${nodeBin}" "${entry}" serve --no-open --port ${safePort}`,
      `WorkingDirectory=${root}`,
      `Environment=COINBOX_HOME=${resolvedHome}`,
      `Environment=PATH=${envPath}`,
      'Restart=on-failure',
      'RestartSec=5',
      `StandardOutput=append:${logPath}`,
      `StandardError=append:${logPath}`,
      '',
      '[Install]',
      'WantedBy=default.target',
      '',
    ].join('\n');
    return {
      backend: 'systemd',
      serviceName: SYSTEMD_SERVICE,
      unitPath,
      logPath,
      port: safePort,
      content,
    };
  }

  if (platform === 'darwin') {
    const unitPath = path.join(homeDir, 'Library', 'LaunchAgents', `${LAUNCHD_LABEL}.plist`);
    const content = [
      '<?xml version="1.0" encoding="UTF-8"?>',
      '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
      '<plist version="1.0">',
      '<dict>',
      '  <key>Label</key>',
      `  <string>${LAUNCHD_LABEL}</string>`,
      '  <key>ProgramArguments</key>',
      '  <array>',
      `    <string>${xmlEscape(nodeBin)}</string>`,
      `    <string>${xmlEscape(entry)}</string>`,
      '    <string>serve</string>',
      '    <string>--no-open</string>',
      '    <string>--port</string>',
      `    <string>${safePort}</string>`,
      '  </array>',
      '  <key>WorkingDirectory</key>',
      `  <string>${xmlEscape(root)}</string>`,
      '  <key>EnvironmentVariables</key>',
      '  <dict>',
      '    <key>COINBOX_HOME</key>',
      `    <string>${xmlEscape(resolvedHome)}</string>`,
      '    <key>PATH</key>',
      `    <string>${xmlEscape(envPath)}</string>`,
      '  </dict>',
      '  <key>RunAtLoad</key>',
      '  <true/>',
      '  <key>KeepAlive</key>',
      '  <true/>',
      '  <key>StandardOutPath</key>',
      `  <string>${xmlEscape(logPath)}</string>`,
      '  <key>StandardErrorPath</key>',
      `  <string>${xmlEscape(logPath)}</string>`,
      '</dict>',
      '</plist>',
      '',
    ].join('\n');
    return {
      backend: 'launchd',
      serviceName: LAUNCHD_LABEL,
      unitPath,
      logPath,
      port: safePort,
      content,
    };
  }

  if (platform === 'win32') {
    const unitPath = path.join(resolvedHome, 'coinbox-daemon.cmd');
    const content = [
      '@echo off',
      `set COINBOX_HOME=${resolvedHome}`,
      `"${nodeBin}" "${entry}" serve --no-open --port ${safePort} >> "${logPath}" 2>&1`,
      '',
    ].join('\r\n');
    return {
      backend: 'schtasks',
      serviceName: WINDOWS_TASK_NAME,
      taskName: WINDOWS_TASK_NAME,
      unitPath,
      logPath,
      port: safePort,
      content,
    };
  }

  return {
    backend: 'unsupported',
    serviceName: null,
    unitPath: null,
    logPath,
    port: safePort,
    content: '',
  };
}

function runSafe(execImpl, cmd, args, opts = {}) {
  try {
    const out = execImpl(cmd, args, {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 3000,
      ...opts,
    });
    return { ok: true, stdout: String(out || '').trim() };
  } catch (err) {
    return {
      ok: false,
      stdout: String(err?.stdout || '').trim(),
      stderr: String(err?.stderr || err?.message || '').trim(),
    };
  }
}

export function getDaemonStatus(opts = {}) {
  const platform = opts.platform || process.platform;
  const execImpl = opts.execImpl || execFileSync;
  const spec = renderDaemonSpec(opts);

  if (spec.backend === 'unsupported') {
    return {
      ok: true,
      supported: false,
      backend: 'unsupported',
      installed: false,
      running: false,
      unitPath: null,
      logPath: spec.logPath,
      port: spec.port,
      detail: `Background daemon setup is not supported on ${platform}.`,
      fallbackHint: `Run "coinbox serve --no-open --port ${spec.port}" manually or use GitHub Actions.`,
    };
  }

  const installed = Boolean(spec.unitPath && fs.existsSync(spec.unitPath));
  let supported = false;
  let running = false;
  let detail = '';

  if (spec.backend === 'systemd') {
    const check = runSafe(execImpl, 'systemctl', ['--user', '--version']);
    supported = check.ok;
    if (!supported) {
      detail = 'systemd user session not available.';
    } else if (installed) {
      const active = runSafe(execImpl, 'systemctl', ['--user', 'is-active', SYSTEMD_SERVICE]);
      running = active.ok && active.stdout === 'active';
      detail = running ? 'Running in background (systemd --user).' : 'Installed (stopped).';
    } else {
      detail = 'Ready to install as a user-level systemd service.';
    }
  } else if (spec.backend === 'launchd') {
    const check = runSafe(execImpl, 'which', ['launchctl']);
    supported = check.ok;
    if (!supported) {
      detail = 'launchctl is not available.';
    } else if (installed) {
      const list = runSafe(execImpl, 'launchctl', ['list', LAUNCHD_LABEL]);
      running = list.ok;
      detail = running ? 'Running in background (launchd).' : 'Installed (stopped).';
    } else {
      detail = 'Ready to install as a macOS LaunchAgent.';
    }
  } else if (spec.backend === 'schtasks') {
    const check = runSafe(execImpl, 'schtasks', ['/Query', '/TN', WINDOWS_TASK_NAME]);
    supported = true;
    running = check.ok && /Running/i.test(check.stdout);
    detail = installed
      ? running
        ? 'Running in background (Task Scheduler).'
        : 'Installed (starts on logon).'
      : 'Ready to install as a Windows Task Scheduler task.';
  }

  return {
    ok: true,
    supported,
    backend: spec.backend,
    installed,
    running,
    unitPath: spec.unitPath,
    logPath: spec.logPath,
    port: spec.port,
    detail,
    fallbackHint: supported
      ? null
      : `Run "coinbox serve --no-open --port ${spec.port}" or enable GitHub Actions.`,
  };
}

export function installDaemon(opts = {}) {
  const execImpl = opts.execImpl || execFileSync;
  const spec = renderDaemonSpec(opts);
  if (spec.backend === 'unsupported') {
    throw new Error(`Background daemon setup is not supported on ${opts.platform || process.platform}.`);
  }

  fs.mkdirSync(path.dirname(spec.unitPath), { recursive: true });
  fs.mkdirSync(path.dirname(spec.logPath), { recursive: true });
  fs.writeFileSync(spec.unitPath, spec.content, 'utf8');

  if (spec.backend === 'systemd') {
    const reload = runSafe(execImpl, 'systemctl', ['--user', 'daemon-reload']);
    if (!reload.ok) {
      throw new Error(`systemctl --user daemon-reload failed: ${reload.stderr || 'unknown error'}`);
    }
    const enable = runSafe(execImpl, 'systemctl', ['--user', 'enable', '--now', SYSTEMD_SERVICE]);
    if (!enable.ok) {
      throw new Error(`systemctl --user enable --now failed: ${enable.stderr || 'unknown error'}`);
    }
  } else if (spec.backend === 'launchd') {
    runSafe(execImpl, 'launchctl', ['unload', spec.unitPath]);
    const load = runSafe(execImpl, 'launchctl', ['load', '-w', spec.unitPath]);
    if (!load.ok) {
      throw new Error(`launchctl load failed: ${load.stderr || 'unknown error'}`);
    }
  } else if (spec.backend === 'schtasks') {
    const res = runSafe(execImpl, 'schtasks', [
      '/Create',
      '/TN',
      WINDOWS_TASK_NAME,
      '/SC',
      'ONLOGON',
      '/RL',
      'LIMITED',
      '/F',
      '/TR',
      `"${spec.unitPath}"`,
    ]);
    if (!res.ok) {
      throw new Error(`schtasks /Create failed: ${res.stderr || 'unknown error'}`);
    }
  }

  return getDaemonStatus(opts);
}

export function uninstallDaemon(opts = {}) {
  const execImpl = opts.execImpl || execFileSync;
  const spec = renderDaemonSpec(opts);

  if (spec.backend === 'systemd') {
    runSafe(execImpl, 'systemctl', ['--user', 'disable', '--now', SYSTEMD_SERVICE]);
  } else if (spec.backend === 'launchd' && spec.unitPath) {
    runSafe(execImpl, 'launchctl', ['unload', '-w', spec.unitPath]);
  } else if (spec.backend === 'schtasks') {
    runSafe(execImpl, 'schtasks', ['/Delete', '/TN', WINDOWS_TASK_NAME, '/F']);
  }

  if (spec.unitPath && fs.existsSync(spec.unitPath)) {
    fs.unlinkSync(spec.unitPath);
  }
  if (spec.backend === 'systemd') {
    runSafe(execImpl, 'systemctl', ['--user', 'daemon-reload']);
  }

  return getDaemonStatus(opts);
}

export function startDaemon(opts = {}) {
  const execImpl = opts.execImpl || execFileSync;
  const spec = renderDaemonSpec(opts);
  if (spec.backend === 'systemd') {
    const res = runSafe(execImpl, 'systemctl', ['--user', 'start', SYSTEMD_SERVICE]);
    if (!res.ok) throw new Error(`Failed to start daemon: ${res.stderr || 'unknown error'}`);
  } else if (spec.backend === 'launchd' && spec.unitPath) {
    const res = runSafe(execImpl, 'launchctl', ['load', '-w', spec.unitPath]);
    if (!res.ok) throw new Error(`Failed to start LaunchAgent: ${res.stderr || 'unknown error'}`);
  } else if (spec.backend === 'schtasks') {
    const res = runSafe(execImpl, 'schtasks', ['/Run', '/TN', WINDOWS_TASK_NAME]);
    if (!res.ok) throw new Error(`Failed to start scheduled task: ${res.stderr || 'unknown error'}`);
  }
  return getDaemonStatus(opts);
}

export function stopDaemon(opts = {}) {
  const execImpl = opts.execImpl || execFileSync;
  const spec = renderDaemonSpec(opts);
  if (spec.backend === 'systemd') {
    runSafe(execImpl, 'systemctl', ['--user', 'stop', SYSTEMD_SERVICE]);
  } else if (spec.backend === 'launchd' && spec.unitPath) {
    runSafe(execImpl, 'launchctl', ['unload', spec.unitPath]);
  } else if (spec.backend === 'schtasks') {
    runSafe(execImpl, 'schtasks', ['/End', '/TN', WINDOWS_TASK_NAME]);
  }
  return getDaemonStatus(opts);
}
