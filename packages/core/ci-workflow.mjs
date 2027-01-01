import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { getSharedPlatformAuthDir } from '../platforms/platform-auth.mjs';
import { resolveGhBinary } from './github-auth.mjs';
import { getCoinboxHome } from './workspace.mjs';

export const WORKFLOW_RELATIVE_PATH = '.github/workflows/coinbox-nightly.yml';

export const CI_CLI_META = {
  claude: {
    id: 'claude',
    label: 'Claude Code',
    npmPackage: '@anthropic-ai/claude-code',
    envKey: 'ANTHROPIC_API_KEY',
  },
  codex: {
    id: 'codex',
    label: 'OpenAI Codex CLI',
    npmPackage: '@openai/codex',
    envKey: 'OPENAI_API_KEY',
  },
  gemini: {
    id: 'gemini',
    label: 'Gemini CLI',
    npmPackage: '@google/gemini-cli',
    envKey: 'GEMINI_API_KEY',
  },
  opencode: {
    id: 'opencode',
    label: 'OpenCode',
    npmPackage: 'opencode-ai',
    envKey: 'OPENAI_API_KEY',
  },
};

export const CI_SUPPORTED_CLIS = Object.keys(CI_CLI_META);

export function parseGithubOwnerRepo(remoteUrl = '') {
  const s = String(remoteUrl || '').trim();
  if (!s) return null;
  const httpsMatch = s.match(/^https?:\/\/(?:[^@]+@)?github\.com\/([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/i);
  if (httpsMatch) {
    return { owner: httpsMatch[1], repo: httpsMatch[2], slug: `${httpsMatch[1]}/${httpsMatch[2]}` };
  }
  const sshMatch = s.match(/^(?:ssh:\/\/)?git@github\.com[:/]([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/i);
  if (sshMatch) {
    return { owner: sshMatch[1], repo: sshMatch[2], slug: `${sshMatch[1]}/${sshMatch[2]}` };
  }
  return null;
}

function getTzOffsetMinutes(timeZone, refDate = new Date()) {
  try {
    const utcStr = refDate.toLocaleString('en-US', { timeZone: 'UTC' });
    const tzStr = refDate.toLocaleString('en-US', { timeZone });
    const diffMs = Date.parse(tzStr) - Date.parse(utcStr);
    return Number.isFinite(diffMs) ? Math.round(diffMs / 60_000) : 0;
  } catch {
    return 0;
  }
}

export function convertLocalCronToUtc(cronExpr = '0 22 * * *', timeZone = 'UTC') {
  const parts = String(cronExpr || '').trim().split(/\s+/);
  if (parts.length !== 5) return '0 6 * * *';
  const [minE, hourE, dayE, monE, dowE] = parts;
  if (!/^\d+$/.test(minE) || !/^\d+$/.test(hourE)) {
    return String(cronExpr).trim();
  }
  const offsetMin = getTzOffsetMinutes(timeZone || 'UTC');
  const localTotalMin = Number(hourE) * 60 + Number(minE);
  let utcTotalMin = localTotalMin - offsetMin;
  while (utcTotalMin < 0) utcTotalMin += 1440;
  utcTotalMin = utcTotalMin % 1440;
  const utcH = Math.floor(utcTotalMin / 60);
  const utcM = utcTotalMin % 60;
  return `${utcM} ${utcH} ${dayE} ${monE} ${dowE}`;
}

export function renderGithubWorkflowYaml({
  gameId,
  gameName,
  cliId = 'claude',
  model = '',
  branch = 'main',
  cronUtc = '0 6 * * *',
  minEffortMinutes = 15,
  enableSchedule = true,
  enableCloudflareDispatch = true,
  coinboxRepo = 'comicallyunfunny/coinbox',
  coinboxRef = 'main',
}) {
  const meta = CI_CLI_META[cliId] || CI_CLI_META.claude;
  const resolvedCli = meta.id;
  const safeName = String(gameName || gameId || 'Game').replace(/"/g, '\\"');
  const safeBranch = String(branch || 'main').trim();
  const safeModelArg = model ? ` --model "${String(model).replace(/"/g, '')}"` : '';
  const safeMinEffort = Number.isFinite(Number(minEffortMinutes)) ? Math.max(0, Math.round(Number(minEffortMinutes))) : 15;

  const triggers = [];
  if (enableSchedule) {
    triggers.push('  schedule:', `    - cron: '${cronUtc}'`);
  }
  if (enableCloudflareDispatch) {
    triggers.push('  repository_dispatch:', '    types: [coinbox-run]');
  }
  triggers.push(
    '  workflow_dispatch:',
    '    inputs:',
    '      dry_run:',
    '        description: "Run read-only evaluation without editing or publishing"',
    '        required: false',
    '        default: "false"',
    '      force:',
    '        description: "Bypass traffic gate"',
    '        required: false',
    '        default: "false"'
  );

  return [
    `name: "Coinbox Autonomous Run — ${safeName}"`,
    '',
    'on:',
    ...triggers,
    '',
    'permissions:',
    '  contents: write',
    '',
    'concurrency:',
    '  group: coinbox-${{ github.ref }}',
    '  cancel-in-progress: false',
    '',
    'jobs:',
    '  iterate:',
    '    runs-on: ubuntu-latest',
    '    timeout-minutes: 45',
    '    env:',
    `      COINBOX_GAME_ID: "${gameId}"`,
    `      ${meta.envKey}: \${{ secrets.${meta.envKey} }}`,
    '      COINBOX_TELEMETRY_MCP_URL: ${{ secrets.COINBOX_TELEMETRY_MCP_URL }}',
    '      COINBOX_TELEMETRY_MCP_TOKEN: ${{ secrets.COINBOX_TELEMETRY_MCP_TOKEN }}',
    '      PLAYGAMA_OAUTH_JSON: ${{ secrets.PLAYGAMA_OAUTH_JSON }}',
    '    steps:',
    '      - name: Checkout game repository',
    '        uses: actions/checkout@v4',
    '        with:',
    '          fetch-depth: 0',
    '',
    '      - name: Setup Node.js 22',
    '        uses: actions/setup-node@v4',
    '        with:',
    "          node-version: '22'",
    '',
    '      - name: Install game dependencies',
    '        run: |',
    '          if [ -f package-lock.json ]; then npm ci; elif [ -f package.json ]; then npm install; fi',
    '',
    '      - name: Install Coinbox CLI',
    '        run: |',
    `          git clone --depth 1 --branch "${coinboxRef}" "https://github.com/${coinboxRepo}.git" /tmp/coinbox`,
    '          npm --prefix /tmp/coinbox ci --omit=dev',
    '',
    `      - name: Install ${meta.label} CLI`,
    '        run: |',
    `          npm install -g "${meta.npmPackage}"`,
    '',
    '      - name: Bootstrap Coinbox workspace',
    '        run: |',
    '          node -e "',
    "            const fs = require('fs');",
    "            const path = require('path');",
    '            const home = path.join(process.env.HOME, \'.coinbox\');',
    '            fs.mkdirSync(path.join(home, \'platform-auth\'), { recursive: true, mode: 0o700 });',
    `            const game = { id: '${gameId}', name: '${safeName}', slug: '${gameId}', repoPath: process.env.GITHUB_WORKSPACE, automationDirName: '.coinbox', cloudflare: { mcpUrl: process.env.COINBOX_TELEMETRY_MCP_URL || '' } };`,
    `            fs.writeFileSync(path.join(home, 'workspace.json'), JSON.stringify({ version: 1, activeGameId: '${gameId}', games: [game], agent: { defaultCli: '${resolvedCli}', yoloMode: true }, cloudflare: { mcpUrl: process.env.COINBOX_TELEMETRY_MCP_URL || '' } }, null, 2));`,
    `            const secrets = { version: 1, mcpSecret: process.env.COINBOX_TELEMETRY_MCP_TOKEN || '', agentApiKeys: { '${meta.envKey}': process.env.${meta.envKey} || '' } };`,
    "            fs.writeFileSync(path.join(home, 'secrets.json'), JSON.stringify(secrets, null, 2), { mode: 0o600 });",
    "            if (process.env.PLAYGAMA_OAUTH_JSON) { fs.writeFileSync(path.join(home, 'platform-auth', 'playgama-token.json'), process.env.PLAYGAMA_OAUTH_JSON, { mode: 0o600 }); }",
    '          "',
    '',
    '      - name: Check traffic gate',
    '        id: gate',
    '        run: |',
    '          if [ "${{ github.event_name }}" = "repository_dispatch" ] || [ "${{ github.event.inputs.force }}" = "true" ]; then',
    '            echo "allow=true" >> "$GITHUB_OUTPUT"',
    '            exit 0',
    '          fi',
    '          set +e',
    `          node /tmp/coinbox/bin/coinbox.mjs gate --game "${gameId}"`,
    '          rc=$?',
    '          set -e',
    '          if [ "$rc" -eq 0 ]; then',
    '            echo "allow=true" >> "$GITHUB_OUTPUT"',
    '          else',
    '            echo "allow=false" >> "$GITHUB_OUTPUT"',
    '            echo "Traffic gate skipped run (exit $rc)."',
    '          fi',
    '',
    '      - name: Run autonomous Coinbox iteration',
    '        if: steps.gate.outputs.allow == \'true\'',
    '        run: |',
    '          git config user.name "coinbox-bot"',
    '          git config user.email "coinbox-bot@users.noreply.github.com"',
    '          EXTRA_ARGS=""',
    '          if [ "${{ github.event.inputs.dry_run }}" = "true" ]; then EXTRA_ARGS="--dry-run"; fi',
    `          node /tmp/coinbox/bin/coinbox.mjs run --game "${gameId}" --cli "${resolvedCli}"${safeModelArg} --min-effort-minutes "${safeMinEffort}" $EXTRA_ARGS`,
    '',
    '      - name: Push commits and tags',
    '        if: steps.gate.outputs.allow == \'true\' && github.event.inputs.dry_run != \'true\'',
    '        run: |',
    `          git pull --rebase origin "${safeBranch}" || true`,
    `          git push origin "HEAD:${safeBranch}" --tags || true`,
    '',
  ].join('\n');
}

function findPlaygamaTokenPath(automationDir, coinboxHome) {
  const candidates = [
    automationDir ? path.join(path.resolve(automationDir), '.runtime', 'playgama-token.json') : '',
    path.join(getSharedPlatformAuthDir(coinboxHome), 'playgama-token.json'),
  ].filter(Boolean);
  return candidates.find((p) => fs.existsSync(p)) || null;
}

function resolveDesiredSecrets({ game, ws, secrets, automationDir, coinboxHome, cliId }) {
  const meta = CI_CLI_META[cliId] || CI_CLI_META.claude;
  const apiKey = secrets?.agentApiKeys?.[meta.envKey] || process.env[meta.envKey] || '';
  const mcpUrl = game?.cloudflare?.mcpUrl || ws?.cloudflare?.mcpUrl || '';
  const mcpToken = secrets?.mcpSecret || '';
  const pgPath = findPlaygamaTokenPath(automationDir, coinboxHome);
  let pgJson = '';
  if (pgPath) {
    try {
      pgJson = fs.readFileSync(pgPath, 'utf8').trim();
    } catch {
      pgJson = '';
    }
  }

  const desired = [
    { name: meta.envKey, value: apiKey, required: true },
    { name: 'COINBOX_TELEMETRY_MCP_URL', value: mcpUrl, required: false },
    { name: 'COINBOX_TELEMETRY_MCP_TOKEN', value: mcpToken, required: false },
    { name: 'PLAYGAMA_OAUTH_JSON', value: pgJson, required: false },
  ];
  return desired;
}

export function getCiWorkflowStatus({
  game,
  paths,
  config = {},
  ws = {},
  secrets = {},
  git = {},
  coinboxHome = getCoinboxHome(),
}) {
  const workflowPath = path.join(paths.repoRoot, WORKFLOW_RELATIVE_PATH);
  const installed = fs.existsSync(workflowPath);
  const repoInfo = parseGithubOwnerRepo(git?.remote || '');
  const defaultCli = ws?.agent?.defaultCli || 'claude';
  const cliSupportedInCi = Boolean(CI_CLI_META[defaultCli]);
  const effectiveCli = cliSupportedInCi ? defaultCli : 'claude';
  const desired = resolveDesiredSecrets({
    game,
    ws,
    secrets,
    automationDir: paths.automationDir,
    coinboxHome,
    cliId: effectiveCli,
  });
  const cronUtc = convertLocalCronToUtc(config?.schedule?.cron || '0 22 * * *', config?.schedule?.timezone || 'UTC');

  let content = '';
  if (installed) {
    try {
      content = fs.readFileSync(workflowPath, 'utf8');
    } catch {
      content = '';
    }
  }

  return {
    ok: true,
    installed,
    workflowPath,
    relativePath: WORKFLOW_RELATIVE_PATH,
    repoSlug: repoInfo?.slug || null,
    hasGithubRemote: Boolean(repoInfo),
    defaultCli,
    cliSupportedInCi,
    effectiveCli,
    supportedClis: CI_SUPPORTED_CLIS,
    cronUtc,
    hasCloudflareDispatchTrigger: content.includes('repository_dispatch'),
    availableSecrets: desired.filter((s) => Boolean(s.value)).map((s) => s.name),
    missingSecrets: desired.filter((s) => s.required && !s.value).map((s) => s.name),
  };
}

export function installCiWorkflow({
  game,
  paths,
  config = {},
  ws = {},
  secrets = {},
  git = {},
  coinboxHome = getCoinboxHome(),
  cliId = '',
  model = '',
  cronUtc = '',
  enableSchedule = true,
  enableCloudflareDispatch = true,
  syncSecrets = true,
  execImpl = execFileSync,
}) {
  const fallbackCli = CI_CLI_META[ws?.agent?.defaultCli] ? ws.agent.defaultCli : 'claude';
  const chosenCli = CI_CLI_META[cliId] ? cliId : fallbackCli;
  const resolvedModel = model || ws?.agent?.models?.[chosenCli] || '';
  const resolvedCronUtc =
    cronUtc || convertLocalCronToUtc(config?.schedule?.cron || '0 22 * * *', config?.schedule?.timezone || 'UTC');
  const branch = git?.branch || config?.git?.branch || 'main';
  const workflowPath = path.join(paths.repoRoot, WORKFLOW_RELATIVE_PATH);

  const yaml = renderGithubWorkflowYaml({
    gameId: game.id,
    gameName: game.name,
    cliId: chosenCli,
    model: resolvedModel,
    branch,
    cronUtc: resolvedCronUtc,
    minEffortMinutes: config?.runner?.minEffortMinutes ?? config?.guardrails?.minEffortMinutes ?? 15,
    enableSchedule,
    enableCloudflareDispatch,
  });

  fs.mkdirSync(path.dirname(workflowPath), { recursive: true });
  fs.writeFileSync(workflowPath, yaml, 'utf8');

  const repoInfo = parseGithubOwnerRepo(git?.remote || '');
  const desired = resolveDesiredSecrets({
    game,
    ws,
    secrets,
    automationDir: paths.automationDir,
    coinboxHome,
    cliId: chosenCli,
  });

  const syncedSecrets = [];
  const missingSecrets = [];
  const warnings = [];

  if (!repoInfo) {
    warnings.push('No GitHub remote found — connect GitHub first to sync workflow secrets.');
  }

  if (syncSecrets && repoInfo) {
    const ghBin = resolveGhBinary(execImpl);
    for (const s of desired) {
      if (!s.value) {
        if (s.required) missingSecrets.push(s.name);
        continue;
      }
      if (!ghBin) {
        warnings.push('GitHub CLI (gh) not found — set repository secrets manually in GitHub.');
        break;
      }
      try {
        execImpl(ghBin, ['secret', 'set', s.name, '--repo', repoInfo.slug], {
          input: String(s.value),
          encoding: 'utf8',
          stdio: ['pipe', 'pipe', 'pipe'],
          timeout: 15_000,
        });
        syncedSecrets.push(s.name);
      } catch (err) {
        warnings.push(`Failed to sync secret ${s.name}: ${err?.stderr?.toString().trim() || err.message}`);
      }
    }
  } else {
    for (const s of desired) {
      if (s.required && !s.value) missingSecrets.push(s.name);
    }
  }

  return {
    ok: true,
    workflowPath,
    relativePath: WORKFLOW_RELATIVE_PATH,
    repoSlug: repoInfo?.slug || null,
    cliId: chosenCli,
    cronUtc: resolvedCronUtc,
    syncedSecrets,
    missingSecrets,
    warnings,
  };
}

export function removeCiWorkflow({ repoRoot }) {
  const workflowPath = path.join(path.resolve(repoRoot), WORKFLOW_RELATIVE_PATH);
  if (fs.existsSync(workflowPath)) {
    fs.unlinkSync(workflowPath);
    return { ok: true, removed: true, relativePath: WORKFLOW_RELATIVE_PATH };
  }
  return { ok: true, removed: false, relativePath: WORKFLOW_RELATIVE_PATH };
}
