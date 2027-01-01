import fs from 'node:fs';
import path from 'node:path';

export function createDefaultTargets() {
  return {
    adShowsPerPlay: {
      operator: '>',
      baselineValue: 3.0,
      value: 3.0,
      unit: 'ads/play',
      label: 'Ad Shows / Play',
      isBaselineNotLimit: true,
      adaptive: {
        enabled: true,
        minStep: 0.5,
        relativeStep: 0.15,
        triggerFraction: 0.5,
        minSessionsForRatchet: 20,
        hardCeiling: 25,
        monotonic: true,
      },
    },
    avgPlaytimeMinutes: {
      operator: '>',
      baselineValue: 8.0,
      value: 8.0,
      unit: 'min',
      label: 'Avg Playtime',
      isBaselineNotLimit: true,
      adaptive: {
        enabled: true,
        minStep: 2,
        relativeStep: 0.15,
        triggerFraction: 0.5,
        minSessionsForRatchet: 20,
        hardCeiling: 120,
        monotonic: true,
      },
    },
    bounceRatePercent: {
      operator: '<',
      baselineValue: 25.0,
      value: 25.0,
      unit: '%',
      label: 'Bounce Rate (incl. load & crash)',
      includes: ['load_drop_off', 'early_exit_30s', 'crash_or_error_sessions'],
      isBaselineNotLimit: true,
      adaptive: {
        enabled: true,
        minStep: 1.5,
        relativeStep: 0.18,
        triggerFraction: 0.5,
        minSessionsForRatchet: 20,
        hardFloor: 2,
        monotonic: true,
      },
    },
    retentionPercent: {
      operator: '>',
      baselineValue: 8.0,
      value: 8.0,
      unit: '%',
      label: 'Retention',
      isBaselineNotLimit: true,
      adaptive: {
        enabled: true,
        minStep: 2,
        relativeStep: 0.2,
        triggerFraction: 0.5,
        minSessionsForRatchet: 20,
        hardCeiling: 90,
        monotonic: true,
      },
    },
  };
}

export function createDefaultGameConfig({
  id = 'game',
  name = 'My Web Game',
  slug = 'my-web-game',
  packageName = slug,
  repoUrl = '',
  branch = 'main',
  detectedScripts = {},
  experimentsPath = 'src/data/experiments.ts',
} = {}) {
  const tz = (() => {
    try {
      return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
    } catch {
      return 'UTC';
    }
  })();

  return {
    game: { id, name, slug, packageName },
    repository: { url: repoUrl, branch },
    schedule: {
      enabled: false,
      cron: '0 22 * * *',
      timezone: tz,
      human: 'Daily at 10:00 PM',
      catchUpMissed: true,
    },
    commands: {
      test: detectedScripts.test ? 'npm test' : '',
      build: detectedScripts.build ? 'npm run build' : '',
      e2e: detectedScripts['test:e2e'] ? 'npm run test:e2e' : '',
      dev: detectedScripts.dev ? 'npm run dev' : '',
      preview: detectedScripts.preview ? 'npm run preview' : '',
      buildDir: 'dist',
    },
    versionFiles: [{ path: 'package.json', type: 'json', field: 'version' }],
    experiments: {
      registryPath: experimentsPath,
      maxActive: 5,
    },
    screenshots: {
      readySelector: 'canvas, #app, #root',
      scenes: [
        { id: 'home', label: 'Home (Desktop)', viewport: '1280x720', mobile: false, steps: [] },
        { id: 'home-mobile', label: 'Home (Mobile)', viewport: '390x844', mobile: true, steps: [] },
      ],
    },
    replays: {
      enabled: true,
      readySelector: 'canvas, #app, #root',
      buildDir: 'dist',
      minVersion: '0.1.0',
    },
    history: {
      inlineRecentSessions: 2,
      indexJsonPath: 'history/index.json',
      indexMarkdownPath: 'history/index.md',
      sessionsDir: 'history/sessions',
    },
    inbox: {
      jsonPath: 'inbox.json',
      markdownPath: 'INBOX.md',
    },
    targets: createDefaultTargets(),
    guardrails: {
      stopCondition: null,
      preventFeatureBloatAndUiClutter: true,
      checkHistoryForOscillation: true,
      requireAbTestForSignificantChanges: true,
      maxActiveExperiments: 5,
      supportsMultiVariantAbTests: true,
      lowTrafficMode: true,
      lowTrafficMinReadoutSessions: 10,
      requireIntenseEffort: true,
      minEffortMinutes: 15,
      requirePublishPlatforms: [],
      requireConservativeMajorChanges: true,
      alertInboxOnMajorChanges: true,
      postBriefInboxSummaryEveryRun: true,
      allowMajorChangesWithoutWaiting: true,
      requireTestsBeforePublish: true,
    },
    trafficGate: {
      enabled: true,
      minPlaysSinceLastRelease: 10,
      maxDaysWithoutRun: 5,
      bypassOnPendingDirective: true,
    },
    runner: {
      mode: 'local',
      host: '',
      repoPath: '',
      minEffortMinutes: 15,
      maxEffortRounds: 6,
    },
    git: {
      autoCommit: true,
      autoPush: true,
      branch,
      tagPrefix: 'v',
    },
    platforms: [],
  };
}

export function loadGameConfig(automationDir) {
  const p = path.join(automationDir, 'config.json');
  if (!fs.existsSync(p)) return createDefaultGameConfig();
  return JSON.parse(fs.readFileSync(p, 'utf8'));
}

export function saveGameConfig(config, automationDir) {
  fs.mkdirSync(automationDir, { recursive: true });
  const p = path.join(automationDir, 'config.json');
  fs.writeFileSync(p, `${JSON.stringify(config, null, 2)}\n`, 'utf8');
  return config;
}
