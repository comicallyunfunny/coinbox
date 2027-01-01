import { execFileSync } from 'node:child_process';

export const AGENT_ADAPTERS = {
  claude: {
    id: 'claude',
    name: 'Claude Code',
    binary: 'claude',
    envKeys: ['ANTHROPIC_API_KEY'],
    defaultModel: 'sonnet',
    description: 'Claude Code CLI',
    buildArgs: ({ prompt, model, yoloMode = true }) => {
      const args = ['-p', prompt];
      if (yoloMode) args.push('--dangerously-skip-permissions');
      if (model) args.push('--model', model);
      args.push('--output-format', 'stream-json', '--verbose');
      return args;
    },
  },
  codex: {
    id: 'codex',
    name: 'OpenAI Codex CLI',
    binary: 'codex',
    envKeys: ['OPENAI_API_KEY'],
    defaultModel: 'o4-mini',
    description: 'OpenAI Codex CLI',
    buildArgs: ({ prompt, model, yoloMode = true }) => {
      const args = ['exec'];
      if (yoloMode) args.push('--full-auto');
      if (model) args.push('-m', model);
      args.push(prompt);
      return args;
    },
  },
  gemini: {
    id: 'gemini',
    name: 'Gemini CLI',
    binary: 'gemini',
    envKeys: ['GEMINI_API_KEY'],
    defaultModel: 'gemini-2.5-pro',
    description: 'Gemini CLI',
    buildArgs: ({ prompt, model, yoloMode = true }) => {
      const args = ['-p', prompt];
      if (yoloMode) args.push('--yolo');
      if (model) args.push('-m', model);
      return args;
    },
  },
  agy: {
    id: 'agy',
    name: 'Antigravity CLI',
    binary: 'agy',
    envKeys: [],
    defaultModel: 'gemini-pro-orchestrator-neon',
    description: 'Antigravity CLI',
    buildArgs: ({ prompt, model, yoloMode = true, conversationId = '' }) => {
      const args = ['-p', prompt];
      if (conversationId) args.push('--conversation', conversationId);
      if (model) args.push('--model', model);
      if (yoloMode) args.push('--dangerously-skip-permissions');
      args.push('--no-server', '--print-timeout', '0', '--output-format', 'json');
      return args;
    },
  },
  opencode: {
    id: 'opencode',
    name: 'OpenCode',
    binary: 'opencode',
    envKeys: ['OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'GEMINI_API_KEY', 'OPENROUTER_API_KEY'],
    defaultModel: '',
    description: 'OpenCode CLI',
    buildArgs: ({ prompt, model }) => {
      const args = ['run'];
      if (model) args.push('--model', model);
      args.push(prompt);
      return args;
    },
  },
};

function checkBinary(binary) {
  try {
    const resolved = execFileSync('which', [binary], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 2000,
    }).trim();
    if (!resolved) return { installed: false, path: null, version: null };
    let version = null;
    try {
      const out = execFileSync(resolved, ['--version'], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
        timeout: 2500,
      }).trim();
      version = out.split(/\r?\n/)[0]?.slice(0, 80) || null;
    } catch {
      version = null;
    }
    return { installed: true, path: resolved, version };
  } catch {
    return { installed: false, path: null, version: null };
  }
}

export function detectInstalledAgents(secrets = {}) {
  const apiKeys = secrets?.agentApiKeys || {};
  const results = [];
  for (const adapter of Object.values(AGENT_ADAPTERS)) {
    const bin = checkBinary(adapter.binary);
    const hasKey =
      adapter.envKeys.length === 0 ||
      adapter.envKeys.some((k) => Boolean(apiKeys[k] || process.env[k]));
    results.push({
      id: adapter.id,
      name: adapter.name,
      binary: adapter.binary,
      description: adapter.description,
      defaultModel: adapter.defaultModel,
      envKeys: adapter.envKeys,
      installed: bin.installed,
      path: bin.path,
      version: bin.version,
      keyConfigured: hasKey,
    });
  }
  return results;
}

export function testAgentCli(cliId) {
  const adapter = AGENT_ADAPTERS[cliId];
  if (!adapter) return { ok: false, error: `Unknown agent CLI: ${cliId}` };
  const bin = checkBinary(adapter.binary);
  if (!bin.installed) {
    return { ok: false, installed: false, error: `"${adapter.binary}" was not found in PATH.` };
  }
  return { ok: true, installed: true, path: bin.path, version: bin.version || 'installed' };
}
