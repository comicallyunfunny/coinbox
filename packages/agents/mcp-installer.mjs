import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

function readJsonSafe(filePath) {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

export function getCoinboxMcpSpec({ coinboxRoot, coinboxHome }) {
  const resolvedRoot = path.resolve(coinboxRoot);
  const resolvedHome = path.resolve(coinboxHome);
  const binPath = path.join(resolvedRoot, 'bin', 'coinbox.mjs');
  const isCustomHome = resolvedHome !== path.resolve(os.homedir(), '.coinbox');
  const env = isCustomHome ? { COINBOX_HOME: resolvedHome } : {};
  const args = [binPath, 'mcp'];

  const serverEntry = {
    command: 'node',
    args,
    ...(isCustomHome ? { env } : {}),
  };

  const universalJson = {
    mcpServers: {
      coinbox: serverEntry,
    },
  };

  const cliArgs = {
    agy: [
      'mcp',
      'add',
      '--type',
      'stdio',
      ...(isCustomHome ? ['--env', `COINBOX_HOME=${resolvedHome}`] : []),
      'coinbox',
      'node',
      binPath,
      'mcp',
    ],
    claude: [
      'mcp',
      'add',
      '-s',
      'user',
      ...(isCustomHome ? ['-e', `COINBOX_HOME=${resolvedHome}`] : []),
      'coinbox',
      '--',
      'node',
      binPath,
      'mcp',
    ],
    gemini: [
      'mcp',
      'add',
      '-s',
      'user',
      '--trust',
      ...(isCustomHome ? ['-e', `COINBOX_HOME=${resolvedHome}`] : []),
      'coinbox',
      'node',
      binPath,
      'mcp',
    ],
    opencode: [
      'mcp',
      'add',
      '--global',
      ...(isCustomHome ? ['--env', `COINBOX_HOME=${resolvedHome}`] : []),
      'coinbox',
      '--',
      'node',
      binPath,
      'mcp',
    ],
    codex: [
      'mcp',
      'add',
      ...(isCustomHome ? ['--env', `COINBOX_HOME=${resolvedHome}`] : []),
      'coinbox',
      '--',
      'node',
      binPath,
      'mcp',
    ],
  };

  const cliCommands = Object.fromEntries(
    Object.entries(cliArgs).map(([id, a]) => [id, `${id} ${a.join(' ')}`])
  );

  return {
    serverName: 'coinbox',
    command: 'node',
    args,
    env,
    universalJson,
    cliArgs,
    cliCommands,
  };
}

export function detectMcpConnections({
  agents = [],
  coinboxRoot,
  coinboxHome,
  execImpl = execFileSync,
} = {}) {
  const spec = getCoinboxMcpSpec({ coinboxRoot, coinboxHome });
  const homeDir = os.homedir();
  const byClient = {};
  const connectedClients = [];

  const checkConnected = (id, installed) => {
    try {
      if (id === 'agy') {
        if (!installed) return false;
        const out = execImpl('agy', ['mcp', 'list'], {
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'ignore'],
          timeout: 3000,
        });
        return /^\s*coinbox\b/m.test(String(out || ''));
      }
      if (id === 'claude') {
        const cfg = readJsonSafe(path.join(homeDir, '.claude.json'));
        return Boolean(cfg?.mcpServers?.coinbox);
      }
      if (id === 'gemini') {
        const cfg = readJsonSafe(path.join(homeDir, '.gemini', 'settings.json'));
        return Boolean(cfg?.mcpServers?.coinbox);
      }
      if (id === 'opencode') {
        const cfg = readJsonSafe(path.join(homeDir, '.config', 'opencode', 'opencode.json'));
        return Boolean(cfg?.mcp?.coinbox || cfg?.mcpServers?.coinbox);
      }
      if (id === 'codex') {
        const tomlPath = path.join(homeDir, '.codex', 'config.toml');
        if (!fs.existsSync(tomlPath)) return false;
        const raw = fs.readFileSync(tomlPath, 'utf8');
        return /\[mcp_servers\.coinbox\]/.test(raw);
      }
    } catch {
      return false;
    }
    return false;
  };

  for (const agent of agents) {
    if (!spec.cliCommands[agent.id]) continue;
    const connected = checkConnected(agent.id, Boolean(agent.installed));
    if (connected) connectedClients.push(agent.id);
    byClient[agent.id] = {
      id: agent.id,
      name: agent.name,
      installed: Boolean(agent.installed),
      connected,
      installCommand: spec.cliCommands[agent.id],
    };
  }

  return { serverName: 'coinbox', connectedClients, byClient };
}

export function connectMcpToClient({
  cliId,
  coinboxRoot,
  coinboxHome,
  execImpl = execFileSync,
}) {
  const spec = getCoinboxMcpSpec({ coinboxRoot, coinboxHome });
  const args = spec.cliArgs[cliId];
  if (!args) {
    throw new Error(`Unsupported MCP client: ${cliId}`);
  }
  const output = execImpl(cliId, args, {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 15000,
  });
  return {
    ok: true,
    cliId,
    commandDisplay: spec.cliCommands[cliId],
    output: String(output || '').trim(),
  };
}

export function disconnectMcpFromClient({ cliId, execImpl = execFileSync }) {
  const removeMap = {
    agy: ['mcp', 'remove', 'coinbox'],
    claude: ['mcp', 'remove', '-s', 'user', 'coinbox'],
    gemini: ['mcp', 'remove', '-s', 'user', 'coinbox'],
    codex: ['mcp', 'remove', 'coinbox'],
  };
  const args = removeMap[cliId];
  if (!args) {
    throw new Error(`Automatic MCP removal is not supported for "${cliId}". Remove "coinbox" from its config manually.`);
  }
  const output = execImpl(cliId, args, {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 15000,
  });
  return { ok: true, cliId, output: String(output || '').trim() };
}

export function writeRepoMcpConfig({ repoPath, coinboxRoot, coinboxHome }) {
  const spec = getCoinboxMcpSpec({ coinboxRoot, coinboxHome });
  const filePath = path.join(path.resolve(repoPath), '.agents', 'mcp_config.json');
  const existing = readJsonSafe(filePath);
  const next = {
    ...(existing && typeof existing === 'object' ? existing : {}),
    mcpServers: {
      ...(existing?.mcpServers && typeof existing.mcpServers === 'object'
        ? existing.mcpServers
        : {}),
      coinbox: spec.universalJson.mcpServers.coinbox,
    },
  };
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp.${process.pid}.${crypto.randomBytes(2).toString('hex')}`;
  fs.writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`, 'utf8');
  fs.renameSync(tmp, filePath);
  return { ok: true, filePath };
}
