import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile, execFileSync } from 'node:child_process';
import { createDefaultGameConfig, saveGameConfig } from './game-config.mjs';
import { saveInbox } from './inbox.mjs';

export function getCoinboxHome(overrideHome) {
  if (overrideHome) return path.resolve(overrideHome);
  if (process.env.COINBOX_HOME) return path.resolve(process.env.COINBOX_HOME);
  return path.join(os.homedir(), '.coinbox');
}

function readJsonSafe(filePath, fallback) {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return fallback;
  }
}

function writeJsonAtomic(filePath, data, mode) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: mode === 0o600 ? 0o700 : undefined });
  const tmp = `${filePath}.tmp.${process.pid}.${crypto.randomBytes(2).toString('hex')}`;
  fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, mode !== undefined ? { mode } : undefined);
  fs.renameSync(tmp, filePath);
  if (mode !== undefined) {
    try {
      fs.chmodSync(filePath, mode);
    } catch {
      // ignore on unsupported filesystems
    }
  }
}

export function slugify(input, fallback = 'game') {
  const s = String(input || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);
  return s || fallback;
}

export function createDefaultWorkspace() {
  return {
    version: 1,
    games: [],
    activeGameId: null,
    agent: {
      configured: false,
      configuredAt: null,
      verifiedInstalled: false,
      verifiedVersion: null,
      defaultCli: 'claude',
      models: {
        claude: 'sonnet',
        codex: 'o4-mini',
        gemini: 'gemini-2.5-pro',
        agy: 'gemini-pro-orchestrator-neon',
        opencode: '',
      },
      customCommand: '',
      yoloMode: true,
    },
    mcp: {
      connected: false,
      connectedAt: null,
      connectedClients: [],
    },
    cloudflare: {
      mode: 'unconfigured',
      accountId: '',
      accountName: '',
      subdomain: '',
      workerName: 'game-diagnostics',
      serviceName: 'game-diagnostics-server',
      workerUrl: '',
      ingestUrl: '',
      d1DatabaseId: '',
      d1DatabaseName: 'game-diagnostics-db',
      mcpUrl: '',
      lastDeployedAt: null,
    },
    scheduler: {
      enabled: false,
      pollIntervalSec: 60,
    },
  };
}

export function createDefaultSecrets() {
  return {
    version: 1,
    cloudflareApiToken: '',
    mcpSecret: '',
    telemetrySalt: '',
    githubToken: '',
    githubUsername: '',
    agentApiKeys: {
      ANTHROPIC_API_KEY: '',
      OPENAI_API_KEY: '',
      GEMINI_API_KEY: '',
      OPENROUTER_API_KEY: '',
    },
    gameKeys: {},
  };
}

export function loadWorkspace(home = getCoinboxHome()) {
  const p = path.join(getCoinboxHome(home), 'workspace.json');
  const defaults = createDefaultWorkspace();
  const raw = readJsonSafe(p, null);
  if (!raw || typeof raw !== 'object') return defaults;
  return {
    ...defaults,
    ...raw,
    games: Array.isArray(raw.games) ? raw.games : [],
    agent: {
      ...defaults.agent,
      ...(raw.agent || {}),
      models: { ...defaults.agent.models, ...(raw.agent?.models || {}) },
    },
    mcp: {
      ...defaults.mcp,
      ...(raw.mcp || {}),
      connectedClients: Array.isArray(raw.mcp?.connectedClients) ? raw.mcp.connectedClients : [],
    },
    cloudflare: {
      ...defaults.cloudflare,
      ...(raw.cloudflare || {}),
    },
    scheduler: {
      ...defaults.scheduler,
      ...(raw.scheduler || {}),
    },
  };
}

export function saveWorkspace(data, home = getCoinboxHome()) {
  const p = path.join(getCoinboxHome(home), 'workspace.json');
  writeJsonAtomic(p, data);
  return data;
}

export function loadSecrets(home = getCoinboxHome()) {
  const p = path.join(getCoinboxHome(home), 'secrets.json');
  const defaults = createDefaultSecrets();
  const raw = readJsonSafe(p, null);
  if (!raw || typeof raw !== 'object') return defaults;
  return {
    ...defaults,
    ...raw,
    agentApiKeys: {
      ...defaults.agentApiKeys,
      ...(raw.agentApiKeys || {}),
    },
    gameKeys: raw.gameKeys && typeof raw.gameKeys === 'object' ? { ...raw.gameKeys } : {},
  };
}

export function saveSecrets(secrets, home = getCoinboxHome()) {
  const p = path.join(getCoinboxHome(home), 'secrets.json');
  writeJsonAtomic(p, secrets, 0o600);
  return secrets;
}

export function ensureTelemetrySecrets(home = getCoinboxHome()) {
  const secrets = loadSecrets(home);
  let changed = false;
  if (!secrets.telemetrySalt || secrets.telemetrySalt.length < 32) {
    secrets.telemetrySalt = crypto.randomBytes(32).toString('hex');
    changed = true;
  }
  if (!secrets.mcpSecret || secrets.mcpSecret.length < 24) {
    secrets.mcpSecret = crypto.randomBytes(24).toString('base64url');
    changed = true;
  }
  if (changed) saveSecrets(secrets, home);
  return secrets;
}

export function resolveGamePaths(game) {
  const repoRoot = path.resolve(String(game.repoPath));
  const automationDirName = game.automationDirName || '.coinbox';
  const automationDir = path.join(repoRoot, automationDirName);
  const historyDir = path.join(automationDir, 'history');
  return {
    repoRoot,
    automationDirName,
    automationDir,
    configPath: path.join(automationDir, 'config.json'),
    inboxPath: path.join(automationDir, 'inbox.json'),
    inboxMdPath: path.join(automationDir, 'INBOX.md'),
    historyDir,
    indexJsonPath: path.join(historyDir, 'index.json'),
    indexMdPath: path.join(historyDir, 'index.md'),
    baselinePlayersPath: path.join(historyDir, 'daily-players-baseline.json'),
    sessionsDir: path.join(historyDir, 'sessions'),
    mediaDir: path.join(historyDir, 'media'),
    platformsDir: path.join(automationDir, 'platforms'),
    runtimeDir: path.join(automationDir, '.runtime'),
    replaysDir: path.join(automationDir, '.runtime', 'replays'),
    logsDir: path.join(automationDir, 'logs'),
  };
}

export function buildGameCloudflareNames(slug) {
  const clean = slugify(slug, 'game');
  return {
    workerName: `${clean.slice(0, 44)}-diagnostics`,
    serviceName: `${clean.slice(0, 38)}-diagnostics-server`,
    d1DatabaseName: `${clean.slice(0, 41)}-diagnostics-db`,
  };
}

function getGitMeta(repoPath) {
  const hasOwnGit = fs.existsSync(path.join(repoPath, '.git'));
  if (!hasOwnGit) {
    let inheritedParentGit = null;
    try {
      const top = execFileSync('git', ['rev-parse', '--show-toplevel'], {
        cwd: repoPath,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      }).trim();
      if (top) inheritedParentGit = top;
    } catch {
      inheritedParentGit = null;
    }
    return { isGit: false, ownGit: false, inheritedParentGit, branch: 'main', remoteUrl: '' };
  }
  try {
    const branch = execFileSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], {
      cwd: repoPath,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    let remoteUrl = '';
    try {
      remoteUrl = execFileSync('git', ['remote', 'get-url', 'origin'], {
        cwd: repoPath,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      }).trim();
    } catch {
      remoteUrl = '';
    }
    return { isGit: true, ownGit: true, inheritedParentGit: null, branch, remoteUrl };
  } catch {
    return { isGit: false, ownGit: false, inheritedParentGit: null, branch: 'main', remoteUrl: '' };
  }
}

let cachedGhAuth = { checkedAt: 0, ok: false };

function detectGhAuth() {
  if (Date.now() - cachedGhAuth.checkedAt < 15000) return cachedGhAuth.ok;
  let ok = false;
  try {
    execFileSync('gh', ['auth', 'status'], {
      stdio: 'ignore',
      timeout: 1500,
    });
    ok = true;
  } catch {
    ok = false;
  }
  cachedGhAuth = { checkedAt: Date.now(), ok };
  return ok;
}

export function expandHomePath(rawPath) {
  const s = String(rawPath || '').trim();
  if (!s) return '';
  if (s === '~') return os.homedir();
  if (s.startsWith('~/')) return path.resolve(os.homedir(), s.slice(2));
  return path.resolve(s);
}

export function inspectRepoCandidate(rawPath) {
  const trimmed = String(rawPath || '').trim();
  if (!trimmed) {
    return { exists: false, canCreate: false, folderKind: 'invalid', repoPath: '', error: 'Enter a folder path.' };
  }
  const repoPath = expandHomePath(trimmed);
  if (!fs.existsSync(repoPath)) {
    if (path.parse(repoPath).root === repoPath) {
      return { exists: false, canCreate: false, folderKind: 'invalid', repoPath, error: 'Cannot use filesystem root.' };
    }
    return {
      exists: false,
      canCreate: true,
      folderKind: 'new_folder',
      repoPath,
      name: path.basename(repoPath),
      slug: slugify(path.basename(repoPath)),
      version: '0.1.0',
      framework: 'new',
      scripts: {},
      fileCount: 0,
      hasPackageJson: false,
      hasIndexHtml: false,
      hasCoinboxDir: false,
      hasAutomationDir: false,
      suggestedAutomationDir: '.coinbox',
      detectedExperiments: 'src/data/experiments.ts',
      git: { isGit: false, ownGit: false, inheritedParentGit: null, branch: 'main', remoteUrl: '' },
      ghAuthenticated: detectGhAuth(),
    };
  }
  if (!fs.statSync(repoPath).isDirectory()) {
    return { exists: false, canCreate: false, folderKind: 'invalid', repoPath, error: 'Path points to a file, not a folder.' };
  }
  const pkgPath = path.join(repoPath, 'package.json');
  const pkg = fs.existsSync(pkgPath) ? readJsonSafe(pkgPath, null) : null;
  const deps = { ...(pkg?.dependencies || {}), ...(pkg?.devDependencies || {}) };
  const scripts = pkg?.scripts && typeof pkg.scripts === 'object' ? pkg.scripts : {};

  let framework = 'vanilla';
  if (deps.vite) framework = 'vite';
  else if (deps.webpack) framework = 'webpack';
  else if (deps.next) framework = 'next';
  if (deps.phaser) framework += '+phaser';
  else if (deps['pixi.js']) framework += '+pixi';
  else if (deps.three) framework += '+three';
  else if (deps['matter-js']) framework += '+matter';

  let fileCount = 0;
  try {
    const entries = fs.readdirSync(repoPath);
    fileCount = entries.filter((name) => name !== '.coinbox' && name !== '.git' && name !== '.DS_Store').length;
  } catch {
    fileCount = 0;
  }
  const hasIndexHtml = fs.existsSync(path.join(repoPath, 'index.html'));
  const hasCoinboxDir = fs.existsSync(path.join(repoPath, '.coinbox'));
  const hasAutomationDir = fs.existsSync(path.join(repoPath, 'automation', 'config.json'));
  const git = getGitMeta(repoPath);
  const folderKind = git.isGit ? 'git_repo' : fileCount === 0 ? 'empty_folder' : 'project_folder';

  const detectedExperiments = ['src/data/experiments.ts', 'src/experiments.ts', 'src/config/experiments.ts'].find(
    (rel) => fs.existsSync(path.join(repoPath, rel))
  );

  return {
    exists: true,
    canCreate: false,
    folderKind,
    repoPath,
    name: pkg?.name ? String(pkg.name) : path.basename(repoPath),
    slug: slugify(pkg?.name || path.basename(repoPath)),
    version: pkg?.version ? String(pkg.version) : '0.1.0',
    framework,
    scripts,
    fileCount,
    hasPackageJson: Boolean(pkg),
    hasIndexHtml,
    hasCoinboxDir,
    hasAutomationDir,
    suggestedAutomationDir: hasCoinboxDir ? '.coinbox' : hasAutomationDir ? 'automation' : '.coinbox',
    detectedExperiments: detectedExperiments || 'src/data/experiments.ts',
    git,
    ghAuthenticated: detectGhAuth(),
  };
}

const isDirEntry = (dir, dirent) => {
  if (dirent.isDirectory()) return true;
  if (!dirent.isSymbolicLink()) return false;
  try {
    return fs.statSync(path.join(dir, dirent.name)).isDirectory();
  } catch {
    return false;
  }
};

export function browseDirectory(rawPath = '') {
  const homePath = os.homedir();
  let currentPath = rawPath ? expandHomePath(rawPath) : homePath;
  while (currentPath && (!fs.existsSync(currentPath) || !fs.statSync(currentPath).isDirectory())) {
    const parent = path.dirname(currentPath);
    if (parent === currentPath) {
      currentPath = homePath;
      break;
    }
    currentPath = parent;
  }
  const parent = path.dirname(currentPath);
  const parentPath = parent !== currentPath ? parent : null;
  let dirs = [];
  try {
    const entries = fs.readdirSync(currentPath, { withFileTypes: true });
    dirs = entries
      .filter((e) => isDirEntry(currentPath, e) && !e.name.startsWith('.') && e.name !== 'node_modules')
      .map((e) => {
        const full = path.join(currentPath, e.name);
        return {
          name: e.name,
          path: full,
          isGit: fs.existsSync(path.join(full, '.git')),
          hasPackageJson: fs.existsSync(path.join(full, 'package.json')),
        };
      })
      .sort((a, b) => a.name.localeCompare(b.name))
      .slice(0, 150);
  } catch {
    dirs = [];
  }
  return { currentPath, parentPath, homePath, dirs };
}

export async function pickDirectoryNative({
  initialPath = '',
  title = 'Choose a web game folder',
  platform = process.platform,
  execFileImpl = execFile,
} = {}) {
  const homePath = os.homedir();
  let startDir = initialPath ? expandHomePath(initialPath) : homePath;
  while (startDir && (!fs.existsSync(startDir) || !fs.statSync(startDir).isDirectory())) {
    const parent = path.dirname(startDir);
    if (parent === startDir) {
      startDir = homePath;
      break;
    }
    startDir = parent;
  }

  const runDialog = (cmd, args, extraEnv = {}) =>
    new Promise((resolve) => {
      execFileImpl(
        cmd,
        args,
        {
          timeout: 300_000,
          encoding: 'utf8',
          env: { ...process.env, ...extraEnv },
        },
        (err, stdout = '', stderr = '') => {
          if (err && err.code === 'ENOENT') {
            resolve({ code: -1, stdout: '', stderr: '', enoent: true });
            return;
          }
          const code = err ? (typeof err.code === 'number' ? err.code : 1) : 0;
          resolve({ code, stdout: String(stdout), stderr: String(stderr), enoent: false });
        }
      );
    });

  if (platform === 'darwin') {
    const res = await runDialog('osascript', [
      '-e', 'on run argv',
      '-e', 'POSIX path of (choose folder with prompt (item 1 of argv) default location (POSIX file (item 2 of argv)))',
      '-e', 'end run',
      '--',
      title,
      startDir,
    ]);
    if (res.enoent) {
      return { ok: false, unsupported: true, error: 'osascript not available.' };
    }
    if (res.code === 0 && res.stdout.trim()) {
      const trimmed = res.stdout.trim();
      const picked = trimmed.length > 1 ? trimmed.replace(/\/+$/, '') : trimmed;
      return { ok: true, cancelled: false, path: picked };
    }
    if (/User canceled|-128/i.test(res.stderr)) {
      return { ok: true, cancelled: true, path: null };
    }
    return { ok: false, unsupported: true, error: res.stderr.trim() || 'Folder dialog failed.' };
  }

  if (platform === 'win32') {
    const psScript = [
      'Add-Type -AssemblyName System.Windows.Forms;',
      '$d = New-Object System.Windows.Forms.FolderBrowserDialog;',
      '$d.Description = $env:COINBOX_PICK_TITLE;',
      '$d.SelectedPath = $env:COINBOX_PICK_START;',
      '$d.ShowNewFolderButton = $true;',
      'if ($d.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) { Write-Output $d.SelectedPath }',
    ].join(' ');
    const res = await runDialog(
      'powershell.exe',
      ['-NoProfile', '-STA', '-Command', psScript],
      { COINBOX_PICK_TITLE: title, COINBOX_PICK_START: startDir }
    );
    if (res.enoent) {
      return { ok: false, unsupported: true, error: 'PowerShell not available.' };
    }
    if (res.code === 0) {
      const picked = res.stdout.trim();
      if (!picked) return { ok: true, cancelled: true, path: null };
      return { ok: true, cancelled: false, path: picked };
    }
    return { ok: false, unsupported: true, error: res.stderr.trim() || 'Folder dialog failed.' };
  }

  // Linux / other Unix
  if (!process.env.DISPLAY && !process.env.WAYLAND_DISPLAY) {
    return { ok: false, unsupported: true, error: 'No desktop display session detected.' };
  }
  const dirArg = startDir.endsWith('/') ? startDir : `${startDir}/`;
  const candidates = [
    ['zenity', ['--file-selection', '--directory', `--title=${title}`, `--filename=${dirArg}`]],
    ['kdialog', ['--getexistingdirectory', startDir, '--title', title]],
    ['yad', ['--file', '--directory', `--title=${title}`, `--filename=${dirArg}`]],
  ];
  for (const [cmd, args] of candidates) {
    const res = await runDialog(cmd, args);
    if (res.enoent) continue;
    if (res.code === 0 && res.stdout.trim()) {
      return { ok: true, cancelled: false, path: path.resolve(res.stdout.trim()) };
    }
    if (res.code === 1 || res.code === 5) {
      return { ok: true, cancelled: true, path: null };
    }
    return { ok: false, unsupported: true, error: res.stderr.trim() || `Dialog exited with code ${res.code}` };
  }
  return { ok: false, unsupported: true, error: 'No native folder dialog found (zenity/kdialog/yad).' };
}

export function scaffoldGameAutomation(game, repoInfo) {
  const paths = resolveGamePaths(game);
  fs.mkdirSync(paths.sessionsDir, { recursive: true });
  fs.mkdirSync(paths.mediaDir, { recursive: true });
  fs.mkdirSync(paths.platformsDir, { recursive: true });
  fs.mkdirSync(paths.runtimeDir, { recursive: true });
  fs.mkdirSync(paths.logsDir, { recursive: true });

  const autoGitignore = path.join(paths.automationDir, '.gitignore');
  if (!fs.existsSync(autoGitignore)) {
    fs.writeFileSync(autoGitignore, '.runtime/\nlogs/\n*.lock\n', 'utf8');
  }

  if (!fs.existsSync(paths.configPath)) {
    const cfg = createDefaultGameConfig({
      id: game.id,
      name: game.name,
      slug: game.slug,
      packageName: repoInfo?.name || game.slug,
      repoUrl: repoInfo?.git?.remoteUrl || '',
      branch: repoInfo?.git?.branch || 'main',
      detectedScripts: repoInfo?.scripts || {},
      experimentsPath: repoInfo?.detectedExperiments || 'src/data/experiments.ts',
    });
    saveGameConfig(cfg, paths.automationDir);
  }

  if (!fs.existsSync(paths.inboxPath)) {
    saveInbox({ version: 1, alerts: [], directives: [] }, paths.automationDir, game.name);
  }

  if (!fs.existsSync(paths.indexJsonPath)) {
    fs.writeFileSync(paths.indexJsonPath, `${JSON.stringify({ version: 1, runs: [] }, null, 2)}\n`, 'utf8');
  }
  if (!fs.existsSync(paths.indexMdPath)) {
    fs.writeFileSync(
      paths.indexMdPath,
      '| Run | Date | Ver | Type | Published | Ads/Play | Avg Min | Bounce % | Ret % | Sess/Users | Err | Summary |\n| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |\n',
      'utf8'
    );
  }
  if (!fs.existsSync(paths.baselinePlayersPath)) {
    fs.writeFileSync(
      paths.baselinePlayersPath,
      `${JSON.stringify({ version: 1, source: 'baseline', liveStartDate: new Date().toISOString().slice(0, 10), days: [] }, null, 2)}\n`,
      'utf8'
    );
  }

  return paths;
}

export function registerGame({ repoPath, name, slug, automationDirName, initFiles = true, createIfMissing = false }, home = getCoinboxHome()) {
  const expanded = expandHomePath(repoPath);
  const preInfo = inspectRepoCandidate(expanded);
  if (!preInfo.exists) {
    if (createIfMissing && preInfo.canCreate) {
      fs.mkdirSync(preInfo.repoPath, { recursive: true });
    } else {
      throw new Error(`Repository directory does not exist: ${repoPath}`);
    }
  }
  const info = preInfo.exists ? preInfo : inspectRepoCandidate(preInfo.repoPath);
  const ws = loadWorkspace(home);
  const secrets = loadSecrets(home);

  const normalizedRepo = path.resolve(info.repoPath);
  const existing = ws.games.find((g) => path.resolve(g.repoPath) === normalizedRepo);
  if (existing) {
    ws.activeGameId = existing.id;
    saveWorkspace(ws, home);
    return { game: existing, alreadyRegistered: true, paths: resolveGamePaths(existing), folderKind: preInfo.folderKind };
  }

  const finalName = String(name || info.name || path.basename(normalizedRepo)).trim();
  const baseSlug = slugify(slug || info.slug || finalName);
  const uniqueSuffix = crypto.randomBytes(3).toString('hex');
  const id = ws.games.some((g) => g.id === baseSlug) ? `${baseSlug}-${uniqueSuffix}` : baseSlug;
  const appKey = `${baseSlug.replace(/-/g, '_')}_${crypto.randomBytes(4).toString('hex')}`;

  const game = {
    id,
    name: finalName,
    slug: baseSlug,
    repoPath: normalizedRepo,
    automationDirName: automationDirName || info.suggestedAutomationDir || '.coinbox',
    appKey,
    addedAt: new Date().toISOString(),
  };

  let paths;
  if (initFiles) {
    paths = scaffoldGameAutomation(game, info);
  } else {
    paths = resolveGamePaths(game);
  }

  ws.games.push(game);
  if (!ws.activeGameId) ws.activeGameId = game.id;
  secrets.gameKeys[appKey] = game.id;

  saveSecrets(secrets, home);
  saveWorkspace(ws, home);
  return { game, alreadyRegistered: false, paths, repoInfo: info, folderKind: preInfo.folderKind };
}

export function removeGame(gameId, home = getCoinboxHome()) {
  const ws = loadWorkspace(home);
  const secrets = loadSecrets(home);
  const idx = ws.games.findIndex((g) => g.id === gameId);
  if (idx === -1) throw new Error(`Game not found: ${gameId}`);
  const [removed] = ws.games.splice(idx, 1);
  if (removed.appKey && secrets.gameKeys[removed.appKey]) {
    delete secrets.gameKeys[removed.appKey];
  }
  if (ws.activeGameId === gameId) {
    ws.activeGameId = ws.games[0]?.id || null;
  }
  saveSecrets(secrets, home);
  saveWorkspace(ws, home);
  return { removed, activeGameId: ws.activeGameId };
}

export function getGameById(gameId, home = getCoinboxHome()) {
  const ws = loadWorkspace(home);
  if (!gameId) {
    return ws.games.find((g) => g.id === ws.activeGameId) || ws.games[0] || null;
  }
  return ws.games.find((g) => g.id === gameId || g.slug === gameId) || null;
}
