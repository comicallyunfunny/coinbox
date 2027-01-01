import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PLAYBOOKS_DIR = path.join(__dirname, 'playbooks');

export const BUILTIN_PLATFORMS = [
  {
    id: 'playgama',
    name: 'Playgama',
    color: '#38bdf8',
    authMethod: 'oauth-mcp',
    reviewType: 'MULTI_PHASE',
    description: '',
    capabilities: {
      approvalWatch: true,
      rejectionWatch: true,
      multiPhaseApproval: true,
      phases: ['archive_qa', 'qualification', 'moderation', 'catalog_live'],
      defaultWatchCron: '*/30 * * * *',
      note: '4-phase review: Archive QA → Qualification → Moderation → Live',
    },
    fields: [
      { key: 'applicationId', label: 'Application ID', placeholder: 'e.g. cmx0...' },
      { key: 'buildCommand', label: 'Build Command', placeholder: 'npm run build' },
      { key: 'archivePath', label: 'Archive Path', placeholder: 'dist.zip' },
      { key: 'preAuthorizedPublish', label: 'Pre-authorize autonomous publish', type: 'boolean' },
      { key: 'watchEnabled', label: 'Enable approval & rejection watcher', type: 'boolean' },
      { key: 'watchCron', label: 'Watch schedule (cron)', placeholder: '*/30 * * * *' },
      { key: 'autoFixRejections', label: 'Auto-fix code-fixable rejections via agent', type: 'boolean' },
    ],
    defaultConfig: {
      id: 'playgama',
      name: 'Playgama',
      enabled: true,
      applicationId: '',
      buildCommand: 'npm run build',
      buildDir: 'dist',
      archivePath: 'dist.zip',
      reviewType: 'MULTI_PHASE',
      queueEnabled: true,
      keepOnlyNewestInQueue: true,
      watchEnabled: true,
      watchCron: '*/30 * * * *',
      detectRejections: true,
      autoFixRejections: true,
      maxRejectionAutoFixAttempts: 2,
      rejectionAutoFixCooldownMinutes: 60,
      preAuthorizedPublish: false,
      playbook: '.coinbox/platforms/playgama.md',
      audit: {
        forbiddenFiles: ['gamepix'],
        forbiddenPatterns: ['integration\\.gamepix\\.com', 'gamedistribution\\.com'],
        requiredFiles: ['index.html'],
      },
    },
  },
  {
    id: 'gamepix',
    name: 'GamePix',
    color: '#a855f7',
    authMethod: 'playwright',
    reviewType: 'MANUAL',
    description: '',
    capabilities: {
      approvalWatch: true,
      rejectionWatch: true,
      multiPhaseApproval: false,
      phases: ['submitted', 'in_review', 'live'],
      defaultWatchCron: '*/30 * * * *',
      note: 'Manual review & rejection watcher',
    },
    fields: [
      { key: 'gameId', label: 'Game ID', placeholder: 'e.g. ABC123' },
      { key: 'gameSlug', label: 'Game Slug', placeholder: 'e.g. my-game' },
      { key: 'gameUrl', label: 'Portal Game URL', placeholder: 'https://my.gamepix.com/games/...' },
      { key: 'buildCommand', label: 'Build Command', placeholder: 'npm run build:gamepix' },
      { key: 'archivePath', label: 'Archive Path', placeholder: 'dist-gamepix.zip' },
      { key: 'preAuthorizedPublish', label: 'Pre-authorize autonomous submit', type: 'boolean' },
      { key: 'watchEnabled', label: 'Enable approval & rejection watcher', type: 'boolean' },
      { key: 'watchCron', label: 'Watch schedule (cron)', placeholder: '*/30 * * * *' },
      { key: 'autoFixRejections', label: 'Auto-fix rejections via agent', type: 'boolean' },
    ],
    defaultConfig: {
      id: 'gamepix',
      name: 'GamePix',
      enabled: true,
      gameId: '',
      gameSlug: '',
      gameUrl: '',
      dashboardUrl: 'https://my.gamepix.com/',
      buildCommand: 'npm run build:gamepix',
      buildDir: 'dist-gamepix',
      archivePath: 'dist-gamepix.zip',
      reviewType: 'MANUAL',
      watchEnabled: true,
      watchCron: '*/30 * * * *',
      queueEnabled: true,
      keepOnlyNewestInQueue: true,
      detectRejections: true,
      autoFixRejections: true,
      maxRejectionAutoFixAttempts: 2,
      rejectionAutoFixCooldownMinutes: 60,
      preAuthorizedPublish: false,
      playbook: '.coinbox/platforms/gamepix.md',
      audit: {
        forbiddenFiles: ['playgama'],
        forbiddenPatterns: ['playgama-bridge', 'playgama\\.(com|net|ai|dev)', 'gamedistribution\\.com'],
        requiredFiles: ['index.html'],
      },
    },
  },
  {
    id: 'gxgames',
    name: 'GX.games',
    color: '#f43f5e',
    authMethod: 'playwright',
    reviewType: 'DIRECT',
    description: '',
    capabilities: {
      approvalWatch: false,
      rejectionWatch: false,
      multiPhaseApproval: false,
      phases: [],
      defaultWatchCron: null,
      note: 'Direct publish — no approval or rejection gate',
    },
    fields: [
      { key: 'gameId', label: 'Game ID', placeholder: 'UUID from dev.gx.games' },
      { key: 'gameUrl', label: 'Publish & Updates URL', placeholder: 'https://dev.gx.games/games/.../publish-updates' },
      { key: 'internalTrackId', label: 'Internal / Unlisted Track ID', placeholder: 'UUID' },
      { key: 'publicTrackId', label: 'Public / Live Track ID', placeholder: 'UUID' },
      { key: 'buildCommand', label: 'Build Command', placeholder: 'npm run build:gxgames' },
      { key: 'archivePath', label: 'Archive Path', placeholder: 'dist-gxgames.zip' },
      { key: 'preAuthorizedPublish', label: 'Pre-authorize autonomous publish', type: 'boolean' },
    ],
    defaultConfig: {
      id: 'gxgames',
      name: 'GX.games',
      enabled: true,
      gameId: '',
      gameUrl: '',
      internalTrackId: '',
      publicTrackId: '',
      dashboardUrl: 'https://dev.gx.games/',
      buildCommand: 'npm run build:gxgames',
      buildDir: 'dist-gxgames',
      archivePath: 'dist-gxgames.zip',
      reviewType: 'DIRECT',
      queueEnabled: false,
      keepOnlyNewestInQueue: false,
      watchEnabled: false,
      watchCron: null,
      preAuthorizedPublish: false,
      playbook: '.coinbox/platforms/gxgames.md',
      audit: {
        forbiddenFiles: ['playgama', 'gamepix'],
        forbiddenPatterns: ['playgama-bridge', 'playgama\\.(com|net|ai|dev)', 'integration\\.gamepix\\.com', 'gamepix\\.(com|net|io)', 'gpx\\.io'],
        requiredFiles: ['index.html', 'runner.json', 'runner.js'],
      },
    },
  },
  {
    id: 'gamedistribution',
    name: 'GameDistribution',
    color: '#06b6d4',
    authMethod: 'playwright',
    reviewType: 'MANUAL',
    description: '',
    capabilities: {
      approvalWatch: true,
      rejectionWatch: true,
      multiPhaseApproval: false,
      phases: ['submitted', 'in_review', 'live'],
      defaultWatchCron: '30 9 * * *',
      note: 'Manual review & rejection watcher',
    },
    fields: [
      { key: 'gameId', label: '32-char Hex Game ID', placeholder: 'e.g. 0123abcd...' },
      { key: 'publicUrl', label: 'Public Game URL', placeholder: 'https://gamedistribution.com/games/...' },
      { key: 'buildCommand', label: 'Build Command', placeholder: 'npm run build:gamedistribution' },
      { key: 'archivePath', label: 'Archive Path', placeholder: 'dist-gamedistribution.zip' },
      { key: 'preAuthorizedPublish', label: 'Pre-authorize autonomous submit', type: 'boolean' },
      { key: 'watchEnabled', label: 'Enable approval & rejection watcher', type: 'boolean' },
      { key: 'watchCron', label: 'Watch schedule (cron)', placeholder: '30 9 * * *' },
      { key: 'autoFixRejections', label: 'Auto-fix rejections via agent', type: 'boolean' },
    ],
    defaultConfig: {
      id: 'gamedistribution',
      name: 'GameDistribution',
      enabled: true,
      gameId: '',
      publicUrl: '',
      dashboardUrl: 'https://developer.gamedistribution.com/',
      gamesUrl: 'https://developer.gamedistribution.com/games',
      buildCommand: 'npm run build:gamedistribution',
      buildDir: 'dist-gamedistribution',
      archivePath: 'dist-gamedistribution.zip',
      reviewType: 'MANUAL',
      queueEnabled: true,
      keepOnlyNewestInQueue: true,
      watchEnabled: true,
      watchCron: '30 9 * * *',
      detectRejections: true,
      autoFixRejections: true,
      maxRejectionAutoFixAttempts: 2,
      rejectionAutoFixCooldownMinutes: 60,
      preAuthorizedPublish: false,
      playbook: '.coinbox/platforms/gamedistribution.md',
      audit: {
        forbiddenFiles: ['playgama', 'gamepix'],
        forbiddenPatterns: ['playgama-bridge', 'playgama\\.(com|net|ai|dev)', 'integration\\.gamepix\\.com'],
        requiredFiles: ['index.html'],
      },
    },
  },
  {
    id: 'web',
    name: 'Direct Web',
    color: '#22c55e',
    authMethod: 'none',
    reviewType: 'NONE',
    description: '',
    capabilities: {
      approvalWatch: false,
      rejectionWatch: false,
      multiPhaseApproval: false,
      phases: [],
      defaultWatchCron: null,
      note: 'Direct hosting — no approval or rejection gate',
    },
    fields: [
      { key: 'publicUrl', label: 'Live URL', placeholder: 'https://mygame.example.com' },
      { key: 'buildCommand', label: 'Build Command', placeholder: 'npm run build' },
    ],
    defaultConfig: {
      id: 'web',
      name: 'Direct Web',
      enabled: true,
      publicUrl: '',
      buildCommand: 'npm run build',
      buildDir: 'dist',
      reviewType: 'NONE',
      queueEnabled: false,
      keepOnlyNewestInQueue: false,
      watchEnabled: false,
      watchCron: null,
      preAuthorizedPublish: false,
    },
  },
];

export function resolvePlatformCapabilities(platformId, cfg = {}) {
  const builtin = BUILTIN_PLATFORMS.find((b) => b.id === platformId);
  if (builtin) {
    const base = builtin.capabilities;
    const override = cfg?.capabilities || {};
    return {
      approvalWatch: typeof override.approvalWatch === 'boolean' ? override.approvalWatch : base.approvalWatch,
      rejectionWatch: typeof override.rejectionWatch === 'boolean' ? override.rejectionWatch : base.rejectionWatch,
      multiPhaseApproval:
        typeof override.multiPhaseApproval === 'boolean' ? override.multiPhaseApproval : base.multiPhaseApproval,
      phases: Array.isArray(override.phases) ? override.phases : [...base.phases],
      defaultWatchCron: override.defaultWatchCron !== undefined ? override.defaultWatchCron : base.defaultWatchCron,
      note: override.note || base.note || '',
    };
  }

  const reviewType = String(cfg?.reviewType || 'MANUAL').toUpperCase();
  const hasGate = reviewType !== 'NONE' && reviewType !== 'DIRECT';
  const override = cfg?.capabilities || {};
  const approvalWatch = typeof override.approvalWatch === 'boolean' ? override.approvalWatch : hasGate;
  const rejectionWatch = typeof override.rejectionWatch === 'boolean' ? override.rejectionWatch : hasGate;
  const multiPhaseApproval =
    typeof override.multiPhaseApproval === 'boolean'
      ? override.multiPhaseApproval
      : reviewType === 'MULTI_PHASE';
  const phases = Array.isArray(override.phases)
    ? override.phases
    : approvalWatch
    ? ['submitted', 'in_review', 'live']
    : [];
  const defaultWatchCron =
    override.defaultWatchCron !== undefined
      ? override.defaultWatchCron
      : approvalWatch || rejectionWatch
      ? cfg?.watchCron || '0 */2 * * *'
      : null;

  return {
    approvalWatch,
    rejectionWatch,
    multiPhaseApproval,
    phases,
    defaultWatchCron,
    note:
      override.note ||
      (approvalWatch || rejectionWatch
        ? 'Custom platform review watcher'
        : 'Direct publish — no approval or rejection gate'),
  };
}

export function renderPlatformPlaybook(platformId, gameName, cfg = {}) {
  const tmplPath = path.join(PLAYBOOKS_DIR, `${platformId}.md`);
  if (!fs.existsSync(tmplPath)) return null;
  let md = fs.readFileSync(tmplPath, 'utf8');
  const vars = {
    GAME_NAME: gameName || 'Web Game',
    GAME_ID: cfg.gameId || cfg.applicationId || '<SET_ID>',
    GAME_SLUG: cfg.gameSlug || '<SET_SLUG>',
    GAME_URL: cfg.gameUrl || cfg.publicUrl || '<SET_URL>',
    ARCHIVE_PATH: cfg.archivePath || `dist-${platformId}.zip`,
    BUILD_COMMAND: cfg.buildCommand || `npm run build:${platformId}`,
    INTERNAL_TRACK_ID: cfg.internalTrackId || '<SET_TRACK_ID>',
    PUBLIC_TRACK_ID: cfg.publicTrackId || '<SET_TRACK_ID>',
  };
  for (const [k, v] of Object.entries(vars)) {
    md = md.replaceAll(`{{${k}}}`, String(v));
  }
  return md;
}

export function discoverGamePlatforms(automationDir, config, coinboxHome = null) {
  const configured = Array.isArray(config?.platforms) ? config.platforms : [];
  const runtimeDir = path.join(automationDir, '.runtime');
  const sharedDir = coinboxHome ? path.join(path.resolve(coinboxHome), 'platform-auth') : null;
  const byId = new Map();

  const hasFile = (filename) =>
    fs.existsSync(path.join(runtimeDir, filename)) ||
    Boolean(sharedDir && fs.existsSync(path.join(sharedDir, filename)));

  const readWatchState = (platformId) => {
    const wsPath = path.join(runtimeDir, `${platformId}-watch-state.json`);
    if (!fs.existsSync(wsPath)) return null;
    try {
      return JSON.parse(fs.readFileSync(wsPath, 'utf8'));
    } catch {
      return null;
    }
  };

  for (const b of BUILTIN_PLATFORMS) {
    const match = configured.find((p) => p.id === b.id);
    const queuePath = path.join(runtimeDir, `${b.id}-queue.json`);
    let queue = null;
    if (fs.existsSync(queuePath)) {
      try {
        queue = JSON.parse(fs.readFileSync(queuePath, 'utf8'));
      } catch {
        queue = null;
      }
    }
    const mergedCfg = match ? { ...b.defaultConfig, ...match } : { ...b.defaultConfig };
    const capabilities = resolvePlatformCapabilities(b.id, mergedCfg);
    byId.set(b.id, {
      ...b,
      builtin: true,
      enabled: Boolean(match?.enabled),
      config: mergedCfg,
      capabilities,
      watchState: readWatchState(b.id),
      portalUrl: mergedCfg?.dashboardUrl || mergedCfg?.gameUrl || b.defaultConfig?.dashboardUrl || '',
      authConfigured:
        b.authMethod === 'none'
          ? true
          : b.id === 'playgama'
          ? hasFile(`${b.id}-token.json`) || Boolean(process.env.PLAYGAMA_REFRESH_TOKEN || process.env.PLAYGAMA_ACCESS_TOKEN)
          : hasFile(`${b.id}-storage.json`),
      queue,
    });
  }

  for (const c of configured) {
    if (byId.has(c.id)) continue;
    const capabilities = resolvePlatformCapabilities(c.id, c);
    const fields =
      capabilities.approvalWatch || capabilities.rejectionWatch
        ? [
            { key: 'watchEnabled', label: 'Enable approval & rejection watcher', type: 'boolean' },
            { key: 'watchCron', label: 'Watch schedule (cron)', placeholder: capabilities.defaultWatchCron || '0 */2 * * *' },
            { key: 'autoFixRejections', label: 'Auto-fix rejections via agent', type: 'boolean' },
          ]
        : [];
    const queuePath = path.join(runtimeDir, `${c.id}-queue.json`);
    let queue = null;
    if (fs.existsSync(queuePath)) {
      try {
        queue = JSON.parse(fs.readFileSync(queuePath, 'utf8'));
      } catch {
        queue = null;
      }
    }
    byId.set(c.id, {
      id: c.id,
      name: c.name || c.id,
      color: c.color || '#6366f1',
      authMethod: c.authMethod || 'custom',
      reviewType: c.reviewType || (capabilities.approvalWatch ? 'MANUAL' : 'DIRECT'),
      description: c.description || '',
      fields,
      builtin: false,
      enabled: Boolean(c.enabled),
      config: c,
      capabilities,
      watchState: readWatchState(c.id),
      portalUrl: c.dashboardUrl || c.portalUrl || c.gameUrl || '',
      authConfigured: hasFile(`${c.id}-storage.json`) || hasFile(`${c.id}-token.json`),
      queue,
    });
  }

  return Array.from(byId.values());
}
