import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  ArrowLeft,
  ArrowRight,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Cloud,
  Copy,
  Database,
  ExternalLink,
  Folder,
  FolderGit2,
  FolderOpen,
  FolderPlus,
  KeyRound,
  Loader2,
  Plug,
  Sparkles,
  Terminal,
  X,
} from 'lucide-react';
import { GithubConnectCard } from '../components/GithubConnectCard';
import { api } from '../lib/api';
import type { AgentJob, GithubAuthStatus, SetupStatus } from '../types';

type StepNumber = 1 | 2 | 3 | 4;

interface McpClientStatus {
  id: string;
  name: string;
  installed: boolean;
  connected: boolean;
  installCommand: string;
}

interface McpStatusPayload {
  spec: {
    serverName: string;
    command: string;
    args: string[];
    env: Record<string, string>;
    universalJson: Record<string, any>;
    cliCommands: Record<string, string>;
  };
  detected: {
    serverName: string;
    connectedClients: string[];
    byClient: Record<string, McpClientStatus>;
  };
  workspaceMcp: {
    connected: boolean;
    connectedAt: string | null;
    connectedClients: string[];
  };
  tools: Array<{ name: string; description: string }>;
  telemetryMode: { mode: string; url?: string; source?: string };
}

interface WranglerLoginState {
  inProgress: boolean;
  authUrl: string | null;
  error: string | null;
  lastCheckedAt: number | null;
  wrangler: {
    loggedIn: boolean;
    email: string | null;
    authType: string | null;
    accounts: Array<{ id: string; name: string }>;
    permissions: string[];
    hasWorkersWrite: boolean;
    hasD1Write: boolean;
  };
}

interface BrowsePayload {
  currentPath: string;
  parentPath: string | null;
  homePath: string;
  dirs: Array<{ name: string; path: string; isGit: boolean; hasPackageJson: boolean }>;
}

interface SetupWizardPageProps {
  setup: SetupStatus;
  jobs?: AgentJob[];
  requestedStep?: { step: StepNumber; nonce: number } | null;
  onRefreshAll: (selectGameId?: string) => Promise<void>;
  onFinishSetup: () => void;
  onToast: (msg: string, isError?: boolean) => void;
  onOpenConsole: () => void;
}

function getInitialStep(setup: SetupStatus, requested?: StepNumber): StepNumber {
  if (requested) return requested;
  if (!setup.agent.configured) return 1;
  if (!setup.mcp?.connected) return 2;
  if (setup.cloudflare.mode === 'unconfigured') return 3;
  if (setup.gamesCount === 0) return 4;
  return 1;
}

function getTelemetryLabel(mode: SetupStatus['cloudflare']['mode']) {
  if (mode === 'cloudflare') return 'Cloudflare D1';
  if (mode === 'endpoint') return 'Custom Worker';
  if (mode === 'local-sqlite') return 'Local SQLite';
  return 'Cloudflare or SQLite';
}

export function SetupWizardPage({
  setup,
  jobs = [],
  requestedStep,
  onRefreshAll,
  onFinishSetup,
  onToast,
  onOpenConsole,
}: SetupWizardPageProps) {
  const [activeStep, setActiveStep] = useState<StepNumber>(() =>
    getInitialStep(setup, requestedStep?.step)
  );
  const [justConnected, setJustConnected] = useState<{
    step: 1 | 2 | 3;
    title: string;
    detail: string;
  } | null>(null);

  // Step 1: Agent state
  const [defaultCli, setDefaultCli] = useState(setup.agent.defaultCli || 'claude');
  const [models, setModels] = useState<Record<string, string>>({ ...(setup.agent.models || {}) });
  const [customCommand, setCustomCommand] = useState(setup.agent.customCommand || '');
  const [apiKeys, setApiKeys] = useState<Record<string, string>>({
    ANTHROPIC_API_KEY: '',
    OPENAI_API_KEY: '',
    GEMINI_API_KEY: '',
    OPENROUTER_API_KEY: '',
  });
  const [savingAgent, setSavingAgent] = useState(false);
  const [testingCli, setTestingCli] = useState(false);
  const [testResult, setTestResult] = useState<{ ok: boolean; text: string } | null>(null);
  const [agentError, setAgentError] = useState<string | null>(null);

  // Step 2: Coinbox MCP state
  const [mcpStatus, setMcpStatus] = useState<McpStatusPayload | null>(null);
  const [mcpBusyCli, setMcpBusyCli] = useState<string | null>(null);
  const [mcpTesting, setMcpTesting] = useState(false);
  const [mcpTestResult, setMcpTestResult] = useState<{
    ok: boolean;
    toolCount?: number;
    serverInfo?: { name?: string; version?: string };
    gamesCount?: number;
    error?: string;
  } | null>(null);
  const [mcpError, setMcpError] = useState<string | null>(null);
  const [showManualMcp, setShowManualMcp] = useState(false);
  const [showMcpTools, setShowMcpTools] = useState(false);
  const [copiedMcp, setCopiedMcp] = useState(false);

  // Step 3: Wrangler OAuth + Agent setup (default) + Advanced manual fallback
  const [wranglerState, setWranglerState] = useState<WranglerLoginState | null>(null);
  const [selectedCfAccountId, setSelectedCfAccountId] = useState(setup.cloudflare.accountId || '');
  const [cfAgentJobId, setCfAgentJobId] = useState<string | null>(null);
  const [showAdvancedCf, setShowAdvancedCf] = useState(false);
  const [cfTab, setCfTab] = useState<'provision' | 'endpoint'>('provision');
  const [cfToken, setCfToken] = useState('');
  const [cfAccounts, setCfAccounts] = useState<Array<{ id: string; name: string; subdomain: string }>>([]);
  const [cfAccountId, setCfAccountId] = useState(setup.cloudflare.accountId || '');
  const [workerName, setWorkerName] = useState(setup.cloudflare.workerName || 'game-diagnostics');
  const [serviceName, setServiceName] = useState(setup.cloudflare.serviceName || 'game-diagnostics-server');
  const [d1Name, setD1Name] = useState(setup.cloudflare.d1DatabaseName || 'game-diagnostics-db');
  const [endpointUrl, setEndpointUrl] = useState(setup.cloudflare.workerUrl || '');
  const [endpointSecret, setEndpointSecret] = useState('');
  const [cfBusy, setCfBusy] = useState(false);
  const [cfError, setCfError] = useState<string | null>(null);

  // Step 3: Game folder state (works with new folder, empty folder, non-git folder, or git repo)
  const [repoPath, setRepoPath] = useState('');
  const [inspecting, setInspecting] = useState(false);
  const [repoInfo, setRepoInfo] = useState<any>(null);
  const [gameName, setGameName] = useState('');
  const [gameIdea, setGameIdea] = useState('');
  const [createGithubRepo, setCreateGithubRepo] = useState(false);
  const [registeringGame, setRegisteringGame] = useState(false);
  const [lastCreatedGame, setLastCreatedGame] = useState<any>(null);
  const [setupJobId, setSetupJobId] = useState<string | null>(null);
  const [gameError, setGameError] = useState<string | null>(null);

  // Folder browser modal state
  const [browseOpen, setBrowseOpen] = useState(false);
  const [browseData, setBrowseData] = useState<BrowsePayload | null>(null);
  const [browseLoading, setBrowseLoading] = useState(false);
  const [pickingFolder, setPickingFolder] = useState(false);

  useEffect(() => {
    if (requestedStep?.step) {
      setActiveStep(requestedStep.step);
    }
  }, [requestedStep?.nonce, requestedStep?.step]);

  const fetchMcpStatus = useCallback(async () => {
    try {
      const res = await api<McpStatusPayload>('/api/setup/mcp/status');
      setMcpStatus(res);
    } catch {
      // ignore
    }
  }, []);

  useEffect(() => {
    if (activeStep !== 2) return;
    void fetchMcpStatus();
  }, [activeStep, fetchMcpStatus]);

  // Fetch Wrangler OAuth status when entering Step 3
  const fetchWranglerStatus = useCallback(async (refresh = false) => {
    try {
      const res = await api<WranglerLoginState>(
        `/api/setup/cloudflare/wrangler/status${refresh ? '?refresh=1' : ''}`
      );
      setWranglerState(res);
      if (res.wrangler?.accounts?.length) {
        setSelectedCfAccountId((prev) => prev || res.wrangler.accounts[0].id);
      }
    } catch {
      // ignore
    }
  }, []);

  useEffect(() => {
    if (activeStep !== 3) return;
    void fetchWranglerStatus(false);
  }, [activeStep, fetchWranglerStatus]);

  // Listen to SSE cloudflare:login events when on Step 3
  useEffect(() => {
    if (activeStep !== 3) return;
    const es = new EventSource('/api/agents/stream');
    es.addEventListener('cloudflare:login', (ev) => {
      try {
        const next = JSON.parse((ev as MessageEvent).data) as WranglerLoginState;
        setWranglerState(next);
        if (next.wrangler?.accounts?.length) {
          setSelectedCfAccountId((prev) => prev || next.wrangler.accounts[0].id);
        }
      } catch {
        // ignore
      }
    });
    return () => es.close();
  }, [activeStep]);

  // Poll Wrangler status only while login is actively in progress
  useEffect(() => {
    if (activeStep !== 3 || !wranglerState?.inProgress) return;
    const id = window.setInterval(() => {
      void fetchWranglerStatus(false);
    }, 2000);
    return () => window.clearInterval(id);
  }, [activeStep, wranglerState?.inProgress, fetchWranglerStatus]);

  const sortedAgents = useMemo(() => {
    const list = [...setup.agents];
    list.sort((a, b) => Number(b.installed) - Number(a.installed));
    return list;
  }, [setup.agents]);

  const connectedAgentInfo = useMemo(() => {
    if (setup.agent.defaultCli === 'custom') {
      return { id: 'custom', name: 'Custom CLI', model: '', envKeys: [] as string[] };
    }
    const found = setup.agents.find((a) => a.id === setup.agent.defaultCli);
    const model = setup.agent.models?.[setup.agent.defaultCli] || found?.defaultModel || '';
    return {
      id: setup.agent.defaultCli,
      name: found?.name || setup.agent.defaultCli,
      model,
      envKeys: found?.envKeys || [],
    };
  }, [setup.agent, setup.agents]);

  const selectedAgent =
    defaultCli === 'custom'
      ? null
      : setup.agents.find((a) => a.id === defaultCli) || null;

  const hasUnsavedAgentChanges = useMemo(() => {
    if (!setup.agent.configured) return true;
    if (defaultCli !== setup.agent.defaultCli) return true;
    if (defaultCli === 'custom') {
      return customCommand.trim() !== (setup.agent.customCommand || '').trim();
    }
    if ((models[defaultCli] ?? '') !== (setup.agent.models?.[defaultCli] ?? '')) return true;
    const relevantKeys = selectedAgent?.envKeys || [];
    if (relevantKeys.some((k) => apiKeys[k]?.trim())) return true;
    return false;
  }, [setup.agent, defaultCli, customCommand, models, selectedAgent, apiKeys]);

  const activeCfJob = useMemo(() => {
    if (cfAgentJobId) return jobs.find((j) => j.id === cfAgentJobId) || null;
    return jobs.find((j) => j.kind === 'cloudflare_setup' && j.status === 'running') || null;
  }, [jobs, cfAgentJobId]);

  const activeGameSetupJob = useMemo(() => {
    if (!setupJobId) return null;
    return jobs.find((j) => j.id === setupJobId) || null;
  }, [jobs, setupJobId]);

  // Step 1 handlers
  const handleSelectCli = (cliId: string) => {
    setDefaultCli(cliId);
    setTestResult(null);
    setAgentError(null);
  };

  const handleTestCli = async () => {
    if (defaultCli === 'custom') return;
    setTestingCli(true);
    setTestResult(null);
    try {
      const res = await api<{ ok: boolean; version?: string; error?: string }>('/api/setup/agents/test', {
        method: 'POST',
        body: JSON.stringify({ cliId: defaultCli }),
      });
      setTestResult({
        ok: Boolean(res.ok),
        text: res.ok ? res.version || 'CLI ready' : res.error || 'Not found',
      });
    } catch (err: any) {
      setTestResult({ ok: false, text: err.message });
    } finally {
      setTestingCli(false);
    }
  };

  const handleConnectAgent = async () => {
    if (setup.agent.configured && !hasUnsavedAgentChanges) {
      setActiveStep(2);
      return;
    }
    setSavingAgent(true);
    setAgentError(null);
    try {
      const res = await api<{
        ok: boolean;
        connectedAgent: {
          id: string;
          name: string;
          model: string;
          installed: boolean;
          version: string | null;
        };
      }>('/api/setup/agents', {
        method: 'POST',
        body: JSON.stringify({
          defaultCli,
          models,
          customCommand,
          agentApiKeys: apiKeys,
        }),
      });
      setApiKeys({
        ANTHROPIC_API_KEY: '',
        OPENAI_API_KEY: '',
        GEMINI_API_KEY: '',
        OPENROUTER_API_KEY: '',
      });
      await onRefreshAll();
      const parts = [];
      if (res.connectedAgent.model) parts.push(res.connectedAgent.model);
      if (res.connectedAgent.version) parts.push(res.connectedAgent.version);
      setJustConnected({
        step: 1,
        title: `Connected ${res.connectedAgent.name}`,
        detail: parts.length > 0 ? parts.join(' · ') : 'Saved as your default coding agent.',
      });
      setActiveStep(2);
    } catch (err: any) {
      setAgentError(err.message);
    } finally {
      setSavingAgent(false);
    }
  };

  // Step 2: Coinbox MCP handlers
  const handleConnectMcp = async (cliId: string, advance = false) => {
    setMcpBusyCli(cliId);
    setMcpError(null);
    try {
      await api('/api/setup/mcp/connect', {
        method: 'POST',
        body: JSON.stringify({ cliId }),
      });
      await Promise.all([onRefreshAll(), fetchMcpStatus()]);
      const name = setup.agents.find((a) => a.id === cliId)?.name || cliId;
      if (advance) {
        setJustConnected({
          step: 2,
          title: `Coinbox MCP connected to ${name}`,
          detail: '10 telemetry, replay & SQL tools ready',
        });
        setActiveStep(3);
      } else {
        onToast(`Connected Coinbox MCP to ${name}!`);
      }
    } catch (err: any) {
      setMcpError(err.message);
    } finally {
      setMcpBusyCli(null);
    }
  };

  const handleTestMcp = async () => {
    setMcpTesting(true);
    setMcpTestResult(null);
    setMcpError(null);
    try {
      const res = await api<any>('/api/setup/mcp/test', { method: 'POST' });
      setMcpTestResult(res);
    } catch (err: any) {
      setMcpTestResult({ ok: false, error: err.message });
    } finally {
      setMcpTesting(false);
    }
  };

  const handleCopyMcpJson = async () => {
    if (!mcpStatus?.spec?.universalJson) return;
    try {
      await navigator.clipboard.writeText(JSON.stringify(mcpStatus.spec.universalJson, null, 2));
      setCopiedMcp(true);
      window.setTimeout(() => setCopiedMcp(false), 1800);
    } catch {
      onToast('Could not copy automatically — select the snippet manually.', true);
    }
  };

  // Step 3 handlers
  const handleWranglerLogin = async () => {
    setCfError(null);
    try {
      const res = await api<WranglerLoginState>('/api/setup/cloudflare/wrangler/login', {
        method: 'POST',
      });
      setWranglerState(res);
    } catch (err: any) {
      setCfError(err.message);
    }
  };

  const handleCancelWranglerLogin = async () => {
    try {
      const res = await api<WranglerLoginState>('/api/setup/cloudflare/wrangler/cancel', {
        method: 'POST',
      });
      setWranglerState(res);
    } catch {
      // ignore
    }
  };

  const handleConnectWrangler = async () => {
    setCfBusy(true);
    setCfError(null);
    try {
      const accounts = wranglerState?.wrangler?.accounts || [];
      const acc = accounts.find((a) => a.id === selectedCfAccountId) || accounts[0] || null;
      await api('/api/setup/cloudflare/wrangler/connect', {
        method: 'POST',
        body: JSON.stringify({
          accountId: acc?.id || '',
          accountName: acc?.name || '',
        }),
      });
      await onRefreshAll();
      setJustConnected({
        step: 3,
        title: 'Cloudflare OAuth connected',
        detail: 'Each game will get its own separate Worker & D1 database in Step 4.',
      });
      setActiveStep(4);
    } catch (err: any) {
      setCfError(err.message);
    } finally {
      setCfBusy(false);
    }
  };

  const verifyCf = async () => {
    setCfBusy(true);
    setCfError(null);
    try {
      const res = await api<{ accounts: Array<{ id: string; name: string; subdomain: string }> }>(
        '/api/setup/cloudflare/verify',
        { method: 'POST', body: JSON.stringify({ apiToken: cfToken }) }
      );
      setCfAccounts(res.accounts || []);
      if (res.accounts?.[0]) setCfAccountId(res.accounts[0].id);
      onToast('Cloudflare token verified!');
    } catch (err: any) {
      setCfError(err.message);
    } finally {
      setCfBusy(false);
    }
  };

  const deployCf = async () => {
    setCfBusy(true);
    setCfError(null);
    try {
      const acc = cfAccounts.find((a) => a.id === cfAccountId);
      const res = await api<{ deployed: { workerUrl: string } }>('/api/setup/cloudflare/deploy', {
        method: 'POST',
        body: JSON.stringify({
          apiToken: cfToken,
          accountId: cfAccountId,
          accountName: acc?.name || '',
          workerName,
          serviceName,
          d1DatabaseName: d1Name,
        }),
      });
      await onRefreshAll();
      setJustConnected({
        step: 3,
        title: 'Cloudflare D1 telemetry connected',
        detail: res.deployed.workerUrl,
      });
      setActiveStep(4);
    } catch (err: any) {
      setCfError(err.message);
    } finally {
      setCfBusy(false);
    }
  };

  const saveEndpoint = async () => {
    setCfBusy(true);
    setCfError(null);
    try {
      const res = await api<{ healthOk: boolean }>('/api/setup/cloudflare/endpoint', {
        method: 'POST',
        body: JSON.stringify({ workerUrl: endpointUrl, mcpSecret: endpointSecret }),
      });
      await onRefreshAll();
      setJustConnected({
        step: 3,
        title: res.healthOk ? 'Worker endpoint connected' : 'Worker endpoint saved',
        detail: endpointUrl.trim(),
      });
      setActiveStep(4);
    } catch (err: any) {
      setCfError(err.message);
    } finally {
      setCfBusy(false);
    }
  };

  const enableLocalSqlite = async () => {
    setCfBusy(true);
    setCfError(null);
    try {
      await api('/api/setup/cloudflare/local', { method: 'POST' });
      await onRefreshAll();
      setJustConnected({
        step: 3,
        title: 'Local SQLite telemetry enabled',
        detail: '~/.coinbox/telemetry/telemetry.db',
      });
      setActiveStep(4);
    } catch (err: any) {
      setCfError(err.message);
    } finally {
      setCfBusy(false);
    }
  };

  // Step 3 handlers
  const inspectPath = useCallback(async (targetPath: string) => {
    const clean = targetPath.trim();
    if (!clean) return;
    setInspecting(true);
    setGameError(null);
    try {
      const info = await api('/api/games/inspect', {
        method: 'POST',
        body: JSON.stringify({ repoPath: clean }),
      });
      setRepoInfo(info);
      if (info.exists || info.canCreate) {
        setGameName(info.name || '');
      }
      setCreateGithubRepo(false);
    } catch (err: any) {
      setGameError(err.message);
    } finally {
      setInspecting(false);
    }
  }, []);

  const handleInspectRepo = async (e?: React.FormEvent) => {
    if (e) e.preventDefault();
    await inspectPath(repoPath);
  };

  const openBrowse = async (startPath = '') => {
    setBrowseOpen(true);
    setBrowseLoading(true);
    try {
      const res = await api<BrowsePayload>(
        `/api/fs/browse?path=${encodeURIComponent(startPath || repoPath || '')}`
      );
      setBrowseData(res);
    } catch (err: any) {
      setGameError(err.message);
      setBrowseOpen(false);
    } finally {
      setBrowseLoading(false);
    }
  };

  const handlePickFolder = async () => {
    setPickingFolder(true);
    setGameError(null);
    try {
      const res = await api<{
        ok: boolean;
        cancelled?: boolean;
        path?: string | null;
        unsupported?: boolean;
        error?: string;
      }>('/api/fs/pick-folder', {
        method: 'POST',
        body: JSON.stringify({ initialPath: repoPath }),
      });
      if (res.ok) {
        if (!res.cancelled && res.path) {
          setRepoPath(res.path);
          await inspectPath(res.path);
        }
      } else {
        await openBrowse();
      }
    } catch {
      await openBrowse();
    } finally {
      setPickingFolder(false);
    }
  };

  const navigateBrowse = async (dirPath: string) => {
    setBrowseLoading(true);
    try {
      const res = await api<BrowsePayload>(`/api/fs/browse?path=${encodeURIComponent(dirPath)}`);
      setBrowseData(res);
    } finally {
      setBrowseLoading(false);
    }
  };

  const selectBrowsedFolder = async (dirPath: string) => {
    setBrowseOpen(false);
    setRepoPath(dirPath);
    await inspectPath(dirPath);
  };

  const handleAddGame = async (autoSetupAgent: boolean) => {
    setRegisteringGame(true);
    setGameError(null);
    try {
      const res = await api<{
        ok: boolean;
        game: any;
        folderKind: string;
        job?: AgentJob | null;
      }>('/api/games', {
        method: 'POST',
        body: JSON.stringify({
          repoPath: repoPath.trim(),
          name: gameName.trim(),
          createIfMissing: Boolean(repoInfo?.canCreate),
          autoSetupAgent,
          gameIdea: gameIdea.trim(),
          createGithubRepo,
        }),
      });
      setLastCreatedGame(res);
      setSetupJobId(res.job?.id || null);
      await onRefreshAll(res.game.id);
      if (res.job) {
        onToast(`Registered "${res.game.name}" and started agent setup!`);
      }
    } catch (err: any) {
      setGameError(err.message);
    } finally {
      setRegisteringGame(false);
    }
  };

  const handleSpawnOnboard = async (gameId: string) => {
    try {
      const res = await api<{ ok: boolean; job: AgentJob }>(
        `/api/games/${encodeURIComponent(gameId)}/onboard`,
        { method: 'POST', body: JSON.stringify({}) }
      );
      setSetupJobId(res.job?.id || null);
      onToast('Started agent setup for this game.');
      onOpenConsole();
    } catch (err: any) {
      onToast(err.message, true);
    }
  };

  const mcpConnectedClients = Array.from(
    new Set([
      ...(setup.mcp?.connectedClients || []),
      ...(mcpStatus?.detected?.connectedClients || []),
    ])
  );
  const mcpDone = Boolean(setup.mcp?.connected || mcpConnectedClients.length > 0);
  const primaryMcpCli =
    setup.agent.defaultCli !== 'custom' ? setup.agent.defaultCli : null;
  const primaryMcpConnected = Boolean(
    primaryMcpCli && mcpConnectedClients.includes(primaryMcpCli)
  );
  const otherInstalledMcpClients = Object.values(mcpStatus?.detected?.byClient || {}).filter(
    (c) => c.installed && c.id !== primaryMcpCli
  );

  const steps: Array<{
    num: StepNumber;
    title: string;
    subtitle: string;
    done: boolean;
  }> = [
    {
      num: 1,
      title: 'AI Agent',
      subtitle: setup.agent.configured
        ? `${connectedAgentInfo.name}${connectedAgentInfo.model ? ` · ${connectedAgentInfo.model}` : ''}`
        : 'Choose CLI',
      done: Boolean(setup.agent.configured),
    },
    {
      num: 2,
      title: 'Coinbox MCP',
      subtitle: mcpDone
        ? `${mcpConnectedClients.length} client${mcpConnectedClients.length === 1 ? '' : 's'} linked`
        : '10 tools',
      done: mcpDone,
    },
    {
      num: 3,
      title: 'Telemetry',
      subtitle: getTelemetryLabel(setup.cloudflare.mode),
      done: setup.cloudflare.mode !== 'unconfigured',
    },
    {
      num: 4,
      title: 'Web Game',
      subtitle:
        setup.gamesCount > 0
          ? `${setup.gamesCount} connected`
          : 'Any folder',
      done: setup.gamesCount > 0,
    },
  ];

  const agentActionLabel = savingAgent
    ? 'Connecting...'
    : !setup.agent.configured
    ? 'Connect Agent & Continue'
    : hasUnsavedAgentChanges
    ? 'Save & Continue'
    : 'Continue to Coinbox MCP';

  const showJustConnectedBanner =
    justConnected &&
    justConnected.step === activeStep - 1 &&
    !(activeStep === 4 && lastCreatedGame?.game);

  const folderKind = repoInfo?.folderKind as
    | 'new_folder'
    | 'empty_folder'
    | 'project_folder'
    | 'git_repo'
    | 'invalid'
    | undefined;

  const primaryGameCta =
    folderKind === 'new_folder'
      ? 'Create & Let Agent Set Up Game + Git'
      : folderKind === 'empty_folder'
      ? 'Let Agent Build Starter Game + Git'
      : folderKind === 'project_folder'
      ? 'Connect & Set Up Git + Telemetry'
      : 'Connect & Set Up with Agent';

  return (
    <div className="mx-auto max-w-3xl space-y-5 py-2">
      {/* 4-Step Horizontal Stepper */}
      <nav aria-label="Setup progress" className="grid grid-cols-2 gap-2.5 sm:grid-cols-4">
        {steps.map((s) => {
          const isActive = activeStep === s.num;
          return (
            <button
              key={s.num}
              type="button"
              onClick={() => setActiveStep(s.num)}
              className={`flex items-center gap-2.5 rounded-xl border px-3 py-2.5 text-left transition ${
                isActive
                  ? 'border-[#F5B700]/65 bg-[#F5B700]/10'
                  : s.done
                  ? 'border-[#22C55E]/30 bg-[#12161F] hover:border-[#22C55E]/60'
                  : 'border-[#242C3D] bg-[#0E121B] hover:border-[#3A465E]'
              }`}
            >
              <span
                className={`flex h-6 w-6 shrink-0 items-center justify-center rounded-full font-mono text-[11px] font-bold ${
                  s.done
                    ? 'bg-[#22C55E] text-[#0B0E14]'
                    : isActive
                    ? 'bg-[#F5B700] text-[#0B0E14]'
                    : 'bg-[#1D2433] text-[#8E99AF]'
                }`}
              >
                {s.done ? <Check className="h-3.5 w-3.5 stroke-[3]" /> : s.num}
              </span>
              <div className="min-w-0">
                <div
                  className={`truncate font-display text-xs font-semibold ${
                    isActive ? 'text-white' : s.done ? 'text-[#F3F5F9]' : 'text-[#8E99AF]'
                  }`}
                >
                  {s.title}
                </div>
                <div
                  className={`truncate font-mono text-[10px] ${
                    s.done ? 'text-[#22C55E]' : 'text-[#6B768C]'
                  }`}
                >
                  {s.subtitle}
                </div>
              </div>
            </button>
          );
        })}
      </nav>

      {/* Post-action confirmation strip when advancing */}
      {showJustConnectedBanner && justConnected && (
        <div className="flex items-center justify-between gap-3 rounded-xl border border-[#22C55E]/40 bg-[#22C55E]/10 px-4 py-2.5 text-xs">
          <div className="flex min-w-0 items-center gap-2.5">
            <CheckCircle2 className="h-4 w-4 shrink-0 text-[#22C55E]" />
            <div className="min-w-0 truncate">
              <strong className="text-[#86EFAC]">{justConnected.title}</strong>
              <span className="ml-2 font-mono text-[11px] text-[#4ADE80]/85">{justConnected.detail}</span>
            </div>
          </div>
          <div className="flex shrink-0 items-center gap-2">
            <button
              type="button"
              onClick={() => setActiveStep(justConnected.step)}
              className="text-[11px] font-medium text-[#22C55E] hover:underline"
            >
              Change
            </button>
            <button
              type="button"
              onClick={() => setJustConnected(null)}
              aria-label="Dismiss confirmation"
              className="text-[#22C55E]/70 hover:text-[#22C55E]"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        </div>
      )}

      {/* Single Active Step Card */}
      <section className="crt-card rounded-2xl p-6 shadow-2xl">
        {/* ================= STEP 1: AI AGENT ================= */}
        {activeStep === 1 && (
          <div className="space-y-5">
            <div>
              <h2 className="font-display text-xl font-bold tracking-tight text-white">
                Connect an AI coding agent
              </h2>
              <p className="mt-1 text-xs leading-relaxed text-[#8E99AF]">
                Choose a coding CLI to use in Coinbox.
              </p>
            </div>

            {setup.agent.configured && (
              <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-[#22C55E]/40 bg-[#22C55E]/10 px-4 py-3 text-xs">
                <div className="flex min-w-0 items-center gap-2.5">
                  <CheckCircle2 className="h-5 w-5 shrink-0 text-[#22C55E]" />
                  <div className="min-w-0">
                    <div className="font-semibold text-[#86EFAC]">
                      Connected: {connectedAgentInfo.name}
                    </div>
                    <div className="truncate font-mono text-[11px] text-[#4ADE80]/85">
                      {[
                        connectedAgentInfo.model ? `model: ${connectedAgentInfo.model}` : null,
                        setup.agent.verifiedVersion,
                      ]
                        .filter(Boolean)
                        .join(' · ') || 'Ready to use'}
                    </div>
                    {!setup.agent.verifiedInstalled && (
                      <div className="mt-0.5 text-[11px] text-[#F5B700]">
                        Note: CLI binary was not detected in PATH when saved.
                      </div>
                    )}
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => setActiveStep(2)}
                  className="inline-flex shrink-0 items-center gap-1 rounded-lg bg-[#22C55E] px-3 py-1.5 text-[11px] font-semibold text-[#0B0E14] hover:bg-[#4ADE80]"
                >
                  Next: Coinbox MCP <ArrowRight className="h-3 w-3" />
                </button>
              </div>
            )}

            <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
              {sortedAgents.map((a) => {
                const selected = defaultCli === a.id;
                const isConnected = setup.agent.configured && setup.agent.defaultCli === a.id;
                return (
                  <button
                    key={a.id}
                    type="button"
                    onClick={() => handleSelectCli(a.id)}
                    className={`rounded-xl border p-3.5 text-left transition ${
                      selected
                        ? 'border-[#F5B700]/70 bg-[#F5B700]/10 ring-1 ring-inset ring-[#F5B700]/30'
                        : 'border-[#242C3D] bg-[#0E121B] hover:border-[#3A465E]'
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="truncate font-display text-xs font-semibold text-white">
                        {a.name}
                      </span>
                      {isConnected ? (
                        <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-[#22C55E]/20 px-2 py-0.5 font-mono text-[10px] font-semibold text-[#22C55E]">
                          <Check className="h-2.5 w-2.5 stroke-[3]" /> Connected
                        </span>
                      ) : a.installed ? (
                        <span className="inline-flex shrink-0 items-center gap-1.5 font-mono text-[10px] font-medium text-[#22C55E]">
                          <span className="h-1.5 w-1.5 rounded-full bg-[#22C55E]" />
                          Installed
                        </span>
                      ) : (
                        <span className="shrink-0 font-mono text-[10px] text-[#6B768C]">Not found</span>
                      )}
                    </div>
                    <div className="mt-1 truncate text-[11px] text-[#8E99AF]">
                      <code className="text-[#CBD5E1]">{a.binary}</code>
                      {' · '}
                      {a.version || a.description}
                    </div>
                  </button>
                );
              })}

              <button
                type="button"
                onClick={() => handleSelectCli('custom')}
                className={`rounded-xl border p-3.5 text-left transition ${
                  defaultCli === 'custom'
                    ? 'border-[#F5B700]/70 bg-[#F5B700]/10 ring-1 ring-inset ring-[#F5B700]/30'
                    : 'border-[#242C3D] bg-[#0E121B] hover:border-[#3A465E]'
                }`}
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="inline-flex items-center gap-1.5 font-display text-xs font-semibold text-white">
                    <Terminal className="h-3.5 w-3.5 text-[#8E99AF]" /> Custom CLI
                  </span>
                  {setup.agent.configured && setup.agent.defaultCli === 'custom' && (
                    <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-[#22C55E]/20 px-2 py-0.5 font-mono text-[10px] font-semibold text-[#22C55E]">
                      <Check className="h-2.5 w-2.5 stroke-[3]" /> Connected
                    </span>
                  )}
                </div>
                <div className="mt-1 truncate text-[11px] text-[#8E99AF]">
                  Run any local command with {'{{PROMPT}}'}
                </div>
              </button>
            </div>

            <div className="space-y-3.5 border-t border-[#1E2534] pt-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="min-w-0">
                  <div className="font-display text-xs font-semibold text-white">
                    {defaultCli === 'custom'
                      ? 'Custom CLI configuration'
                      : `${selectedAgent?.name} configuration`}
                  </div>
                  {selectedAgent && !selectedAgent.installed && (
                    <div className="mt-0.5 text-[11px] text-[#F5B700]">
                      <code>{selectedAgent.binary}</code> isn&apos;t in PATH yet — install it or pick an installed CLI above.
                    </div>
                  )}
                </div>

                {selectedAgent?.installed && (
                  <div className="flex items-center gap-2">
                    {testResult && (
                      <span
                        className={`max-w-[200px] truncate rounded-full px-2 py-0.5 font-mono text-[10px] font-medium ${
                          testResult.ok
                            ? 'bg-[#22C55E]/15 text-[#22C55E]'
                            : 'bg-rose-500/15 text-rose-300'
                        }`}
                        title={testResult.text}
                      >
                        {testResult.ok ? `✓ ${testResult.text}` : testResult.text}
                      </span>
                    )}
                    <button
                      type="button"
                      onClick={() => void handleTestCli()}
                      disabled={testingCli}
                      className="inline-flex items-center gap-1 rounded-lg border border-[#2B354A] bg-[#181E2B] px-2.5 py-1 font-mono text-[10px] font-semibold text-[#E2E8F0] hover:border-[#F5B700]/60 disabled:opacity-50"
                    >
                      {testingCli && <Loader2 className="h-3 w-3 animate-spin" />}
                      Test CLI
                    </button>
                  </div>
                )}
              </div>

              {defaultCli === 'custom' ? (
                <div>
                  <label className="mb-1 block text-[11px] font-medium text-[#CBD5E1]">Command</label>
                  <input
                    value={customCommand}
                    onChange={(e) => {
                      setCustomCommand(e.target.value);
                      setAgentError(null);
                    }}
                    placeholder="my-agent run '{{PROMPT}}'"
                    className="w-full rounded-lg border border-[#2B354A] bg-[#080B10] px-3 py-2 font-mono text-xs text-white placeholder:text-[#4B5568] focus:border-[#F5B700] focus:outline-none"
                  />
                  <p className="mt-1.5 text-[11px] text-[#6B768C]">
                    Use <code>{'{{PROMPT}}'}</code> where Coinbox should insert the task prompt.
                  </p>
                </div>
              ) : (
                selectedAgent && (
                  <>
                    <div>
                      <label className="mb-1 block text-[11px] font-medium text-[#CBD5E1]">Model</label>
                      <input
                        value={models[selectedAgent.id] ?? ''}
                        placeholder={selectedAgent.defaultModel || 'CLI default model'}
                        onChange={(e) =>
                          setModels({ ...models, [selectedAgent.id]: e.target.value })
                        }
                        className="w-full rounded-lg border border-[#2B354A] bg-[#080B10] px-3 py-2 font-mono text-xs text-white placeholder:text-[#4B5568] focus:border-[#F5B700] focus:outline-none"
                      />
                    </div>

                    {selectedAgent.envKeys.length > 0 && (
                      <div className="space-y-2">
                        <div className="flex items-center gap-1.5 text-[11px] font-medium text-[#CBD5E1]">
                          <KeyRound className="h-3 w-3 text-[#8E99AF]" />
                          API key{selectedAgent.envKeys.length > 1 ? 's' : ''}{' '}
                          <span className="font-normal text-[#6B768C]">(optional if already logged in)</span>
                        </div>
                        <div
                          className={`grid gap-2.5 ${
                            selectedAgent.envKeys.length > 1 ? 'grid-cols-1 sm:grid-cols-2' : 'grid-cols-1'
                          }`}
                        >
                          {selectedAgent.envKeys.map((k) => {
                            const saved = Boolean(setup.agentApiKeysConfigured[k]);
                            return (
                              <div key={k}>
                                <label className="mb-1 flex items-center justify-between text-[10px] text-[#8E99AF]">
                                  <span className="font-mono">{k}</span>
                                  {saved && (
                                    <span className="rounded bg-[#22C55E]/15 px-1.5 py-0.5 font-mono text-[9px] font-semibold text-[#22C55E]">
                                      SAVED
                                    </span>
                                  )}
                                </label>
                                <input
                                  type="password"
                                  placeholder={saved ? '•••••••• (leave blank to keep)' : 'Optional BYOK key'}
                                  value={apiKeys[k] || ''}
                                  onChange={(e) => setApiKeys({ ...apiKeys, [k]: e.target.value })}
                                  className="w-full rounded-lg border border-[#2B354A] bg-[#080B10] px-3 py-2 font-mono text-xs text-white placeholder:text-[#4B5568] focus:border-[#F5B700] focus:outline-none"
                                />
                              </div>
                            );
                          })}
                        </div>
                        <p className="text-[10px] text-[#6B768C]">
                          Stored locally in <code>~/.coinbox/secrets.json</code> (mode 0600).
                        </p>
                      </div>
                    )}
                  </>
                )
              )}
            </div>

            {agentError && (
              <div className="rounded-lg border border-rose-500/40 bg-rose-500/10 px-3 py-2 text-xs text-rose-300">
                {agentError}
              </div>
            )}

            <div className="flex items-center justify-end gap-3 border-t border-[#242C3D] pt-4">
              <button
                type="button"
                onClick={() => void handleConnectAgent()}
                disabled={savingAgent}
                className="inline-flex items-center gap-2 rounded-lg bg-[#F5B700] px-4 py-2 text-xs font-semibold text-[#0B0E14] transition hover:bg-[#FFCA28] disabled:opacity-50"
              >
                {savingAgent && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                {agentActionLabel}
                {!savingAgent && <ArrowRight className="h-3.5 w-3.5" />}
              </button>
            </div>
          </div>
        )}

        {/* ================= STEP 2: COINBOX MCP ================= */}
        {activeStep === 2 && (
          <div className="space-y-5">
            <div>
              <h2 className="flex items-center gap-2 font-display text-xl font-bold tracking-tight text-white">
                <Plug className="h-4.5 w-4.5 text-[#F5B700]" />
                Connect Coinbox MCP
              </h2>
              <p className="mt-1 text-xs leading-relaxed text-[#8E99AF]">
                Connect Coinbox&apos;s MCP server so your agent can read telemetry, A/B results, errors, and replays.
              </p>
            </div>

            {mcpDone && (
              <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-[#22C55E]/40 bg-[#22C55E]/10 px-4 py-3 text-xs">
                <div className="flex min-w-0 items-center gap-2.5">
                  <CheckCircle2 className="h-5 w-5 shrink-0 text-[#22C55E]" />
                  <div className="min-w-0">
                    <div className="font-semibold text-[#86EFAC]">
                      Coinbox MCP connected
                    </div>
                    <div className="truncate font-mono text-[11px] text-[#4ADE80]/85">
                      Linked: {mcpConnectedClients.join(', ')} · 10 tools ready
                    </div>
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => setActiveStep(3)}
                  className="inline-flex shrink-0 items-center gap-1 rounded-lg bg-[#22C55E] px-3 py-1.5 text-[11px] font-semibold text-[#0B0E14] hover:bg-[#4ADE80]"
                >
                  Next: Telemetry <ArrowRight className="h-3 w-3" />
                </button>
              </div>
            )}

            {/* Primary 1-Click MCP Registration Card */}
            <div className="space-y-4 rounded-xl border border-[#242C3D] bg-[#0E121B] p-5 text-xs">
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div className="min-w-0">
                  <div className="font-display text-sm font-bold text-white">
                    {primaryMcpCli
                      ? `Register with ${connectedAgentInfo.name}`
                      : 'Stdio MCP bridge'}
                  </div>
                  <p className="mt-1 text-[11px] text-[#8E99AF]">
                    Automatically routes queries to each game&apos;s telemetry database.
                  </p>
                </div>
                <div className="flex items-center gap-2">
                  {mcpTestResult && (
                    <span
                      className={`rounded-full px-2.5 py-0.5 font-mono text-[10px] font-semibold ${
                        mcpTestResult.ok
                          ? 'bg-[#22C55E]/15 text-[#22C55E]'
                          : 'bg-rose-500/15 text-rose-300'
                      }`}
                    >
                      {mcpTestResult.ok
                        ? `✓ ${mcpTestResult.toolCount} tools · ${mcpTestResult.serverInfo?.name || 'coinbox'} v${mcpTestResult.serverInfo?.version || '1.0.0'}`
                        : mcpTestResult.error || 'Test failed'}
                    </span>
                  )}
                  <button
                    type="button"
                    onClick={() => void handleTestMcp()}
                    disabled={mcpTesting}
                    className="inline-flex items-center gap-1 rounded-lg border border-[#2B354A] bg-[#181E2B] px-2.5 py-1 font-mono text-[10px] font-semibold text-[#E2E8F0] hover:border-[#F5B700]/60 disabled:opacity-50"
                  >
                    {mcpTesting && <Loader2 className="h-3 w-3 animate-spin" />}
                    Test MCP Server
                  </button>
                </div>
              </div>

              <pre className="overflow-x-auto rounded-lg border border-[#242C3D] bg-[#080B10] px-3 py-2 font-mono text-[11px] text-[#CBD5E1]">
                {mcpStatus?.spec
                  ? `${mcpStatus.spec.command} ${mcpStatus.spec.args.join(' ')}`
                  : 'node bin/coinbox.mjs mcp'}
              </pre>

              <div className="flex flex-wrap items-center justify-between gap-3">
                <span className="font-mono text-[10px] text-[#8E99AF]">
                  Server name: <span className="text-[#F5B700]">coinbox</span> · Transport: stdio
                </span>
                {primaryMcpCli && (
                  <button
                    type="button"
                    disabled={Boolean(mcpBusyCli)}
                    onClick={() =>
                      primaryMcpConnected
                        ? setActiveStep(3)
                        : void handleConnectMcp(primaryMcpCli, true)
                    }
                    className="inline-flex items-center gap-2 rounded-lg bg-[#F5B700] px-4 py-2 font-semibold text-[#0B0E14] shadow shadow-[#F5B700]/20 transition hover:bg-[#FFCA28] disabled:opacity-50"
                  >
                    {mcpBusyCli === primaryMcpCli ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    ) : primaryMcpConnected ? (
                      <Check className="h-3.5 w-3.5 stroke-[2.5]" />
                    ) : (
                      <Plug className="h-3.5 w-3.5" />
                    )}
                    {primaryMcpConnected
                      ? 'Continue to Telemetry'
                      : `Connect MCP to ${connectedAgentInfo.name}`}
                    <ArrowRight className="h-3.5 w-3.5" />
                  </button>
                )}
              </div>
            </div>

            {/* Other installed CLIs */}
            {otherInstalledMcpClients.length > 0 && (
              <div className="space-y-2">
                <div className="font-mono text-[10px] font-semibold uppercase tracking-wider text-[#6B768C]">
                  Other detected CLIs
                </div>
                <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                  {otherInstalledMcpClients.map((c) => {
                    const isConn = mcpConnectedClients.includes(c.id);
                    return (
                      <div
                        key={c.id}
                        className="flex items-center justify-between gap-2 rounded-lg border border-[#242C3D] bg-[#0E121B] px-3 py-2 text-xs"
                      >
                        <span className="truncate font-medium text-[#E2E8F0]">{c.name}</span>
                        {isConn ? (
                          <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-[#22C55E]/15 px-2 py-0.5 font-mono text-[10px] font-semibold text-[#22C55E]">
                            <Check className="h-2.5 w-2.5 stroke-[3]" /> Connected
                          </span>
                        ) : (
                          <button
                            type="button"
                            disabled={Boolean(mcpBusyCli)}
                            onClick={() => void handleConnectMcp(c.id, false)}
                            className="shrink-0 rounded border border-[#2B354A] bg-[#181E2B] px-2.5 py-0.5 font-mono text-[10px] font-semibold text-[#CBD5E1] hover:border-[#F5B700]/60 hover:text-white disabled:opacity-50"
                          >
                            {mcpBusyCli === c.id ? 'Linking...' : 'Connect'}
                          </button>
                        )}
                      </div>
                    );
                  })}
                </div>
              </div>
            )}

            {/* Included MCP Tools (collapsible) */}
            <div>
              <button
                type="button"
                onClick={() => setShowMcpTools((v) => !v)}
                className="inline-flex items-center gap-1.5 text-xs text-[#8E99AF] hover:text-white"
              >
                {showMcpTools ? (
                  <ChevronDown className="h-3.5 w-3.5" />
                ) : (
                  <ChevronRight className="h-3.5 w-3.5" />
                )}
                Included tools ({mcpStatus?.tools?.length || 10})
              </button>
              {showMcpTools && (
                <div className="mt-2 flex flex-wrap gap-1.5">
                  {(mcpStatus?.tools || [
                    { name: 'list_coinbox_games' },
                    { name: 'get_telemetry_overview' },
                    { name: 'get_ab_experiment_report' },
                    { name: 'get_event_analytics' },
                    { name: 'get_timeseries' },
                    { name: 'get_session_facts' },
                    { name: 'get_game_errors' },
                    { name: 'get_game_error' },
                    { name: 'get_replay_trace' },
                    { name: 'run_readonly_sql' },
                  ]).map((t) => (
                    <code
                      key={t.name}
                      className="rounded border border-[#222B3C] bg-[#080B10] px-2 py-0.5 font-mono text-[10px] text-[#CBD5E1]"
                    >
                      {t.name}
                    </code>
                  ))}
                </div>
              )}
            </div>

            {/* Collapsible Manual JSON snippet */}
            <div>
              <button
                type="button"
                onClick={() => setShowManualMcp((v) => !v)}
                className="inline-flex items-center gap-1.5 font-mono text-[11px] text-[#6B768C] hover:text-[#CBD5E1]"
              >
                {showManualMcp ? (
                  <ChevronDown className="h-3.5 w-3.5" />
                ) : (
                  <ChevronRight className="h-3.5 w-3.5" />
                )}
                Manual JSON / CLI snippet (Cursor, Windsurf, Custom CLI)
              </button>
              {showManualMcp && mcpStatus?.spec && (
                <div className="mt-2.5 space-y-2 rounded-xl border border-[#242C3D] bg-[#080B10] p-3.5 text-xs">
                  <div className="flex items-center justify-between">
                    <span className="font-mono text-[10px] text-[#8E99AF]">mcp_config.json</span>
                    <button
                      type="button"
                      onClick={() => void handleCopyMcpJson()}
                      className="inline-flex items-center gap-1 rounded border border-[#2B354A] bg-[#181E2B] px-2 py-0.5 font-mono text-[10px] text-[#E2E8F0] hover:border-[#F5B700]/60"
                    >
                      {copiedMcp ? <Check className="h-3 w-3 text-[#22C55E]" /> : <Copy className="h-3 w-3" />}
                      {copiedMcp ? 'Copied' : 'Copy JSON'}
                    </button>
                  </div>
                  <pre className="overflow-x-auto font-mono text-[11px] text-[#E2E8F0]">
                    {JSON.stringify(mcpStatus.spec.universalJson, null, 2)}
                  </pre>
                </div>
              )}
            </div>

            {mcpError && (
              <div className="rounded-lg border border-rose-500/40 bg-rose-500/10 px-3 py-2 text-xs text-rose-300">
                {mcpError}
              </div>
            )}

            <div className="flex items-center justify-between border-t border-[#242C3D] pt-4 text-xs">
              <button
                type="button"
                onClick={() => setActiveStep(1)}
                className="inline-flex items-center gap-1.5 font-medium text-[#8E99AF] hover:text-white"
              >
                <ArrowLeft className="h-3.5 w-3.5" /> Back
              </button>
              <button
                type="button"
                onClick={() => setActiveStep(3)}
                className="inline-flex items-center gap-1.5 font-medium text-[#CBD5E1] hover:text-white"
              >
                {mcpDone ? 'Continue' : 'Skip for now'}
                <ArrowRight className="h-3.5 w-3.5" />
              </button>
            </div>
          </div>
        )}

        {/* ================= STEP 3: CLOUDFLARE (SIMPLE 2-CLICK FLOW) ================= */}
        {activeStep === 3 && (
          <div className="space-y-5">
            <div>
              <h2 className="flex items-center gap-2 font-display text-xl font-bold tracking-tight text-white">
                <Cloud className="h-4.5 w-4.5 text-[#F5B700]" />
                Connect Cloudflare free tier
              </h2>
              <p className="mt-1 text-xs leading-relaxed text-[#8E99AF]">
                Sign in once with Cloudflare — Coinbox creates a separate Worker and D1 database for each game automatically.
              </p>
            </div>

            {setup.cloudflare.mode !== 'unconfigured' && (
              <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-[#22C55E]/40 bg-[#22C55E]/10 px-4 py-3 text-xs">
                <div className="flex min-w-0 items-center gap-2.5">
                  <CheckCircle2 className="h-5 w-5 shrink-0 text-[#22C55E]" />
                  <div className="min-w-0">
                    <div className="font-semibold text-[#86EFAC]">
                      Telemetry connected: {getTelemetryLabel(setup.cloudflare.mode)}
                    </div>
                    <div className="truncate font-mono text-[11px] text-[#4ADE80]/85">
                      {setup.cloudflare.mode === 'local-sqlite'
                        ? '~/.coinbox/telemetry/telemetry.db'
                        : setup.cloudflare.authMode === 'wrangler'
                        ? 'Per-game Workers & D1 databases will be created automatically'
                        : setup.cloudflare.workerUrl || 'Cloudflare ready'}
                    </div>
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => setActiveStep(4)}
                  className="inline-flex shrink-0 items-center gap-1 rounded-lg bg-[#22C55E] px-3 py-1.5 text-[11px] font-semibold text-[#0B0E14] hover:bg-[#4ADE80]"
                >
                  Next: Web Game <ArrowRight className="h-3 w-3" />
                </button>
              </div>
            )}

            {/* Primary 2-Click Wrangler OAuth + Agent Setup Card */}
            <div className="space-y-4 rounded-xl border border-[#242C3D] bg-[#0E121B] p-5 text-xs">
              {activeCfJob && activeCfJob.status === 'running' ? (
                <div className="space-y-3">
                  <div className="flex items-center justify-between gap-3">
                    <div className="flex items-center gap-2.5">
                      <span className="dot-work h-2.5 w-2.5 rounded-full bg-[#F5B700]" />
                      <div>
                        <div className="font-display text-sm font-bold text-white">
                          Agent is setting up Cloudflare...
                        </div>
                        <div className="font-mono text-[11px] text-[#8E99AF]">
                          {activeCfJob.currentAction || 'Provisioning D1 database and deploying Worker'}
                        </div>
                      </div>
                    </div>
                    <button
                      type="button"
                      onClick={onOpenConsole}
                      className="shrink-0 rounded-lg border border-[#2B354A] bg-[#181E2B] px-3 py-1.5 font-mono text-[11px] font-semibold text-[#F5B700] hover:border-[#F5B700]/60"
                    >
                      View Live Console
                    </button>
                  </div>
                </div>
              ) : wranglerState?.wrangler?.loggedIn ? (
                <div className="space-y-4">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-2.5">
                      <CheckCircle2 className="h-5 w-5 shrink-0 text-[#22C55E]" />
                      <div>
                        <div className="font-semibold text-[#86EFAC]">
                          Signed in to Cloudflare
                          {wranglerState.wrangler.email ? ` · ${wranglerState.wrangler.email}` : ''}
                        </div>
                        <div className="font-mono text-[11px] text-[#8E99AF]">
                          Wrangler OAuth ready — Workers &amp; D1 permissions granted.
                        </div>
                      </div>
                    </div>
                    <button
                      type="button"
                      onClick={() => void fetchWranglerStatus(true)}
                      className="font-mono text-[10px] text-[#8E99AF] hover:text-white"
                    >
                      Refresh
                    </button>
                  </div>

                  {wranglerState.wrangler.accounts.length > 1 && (
                    <div>
                      <label className="mb-1 block font-mono text-[10px] text-[#8E99AF]">
                        Cloudflare Account
                      </label>
                      <select
                        value={selectedCfAccountId}
                        onChange={(e) => setSelectedCfAccountId(e.target.value)}
                        className="w-full rounded-lg border border-[#2B354A] bg-[#080B10] px-3 py-2 text-white focus:border-[#F5B700] focus:outline-none"
                      >
                        {wranglerState.wrangler.accounts.map((a) => (
                          <option key={a.id} value={a.id}>
                            {a.name}
                          </option>
                        ))}
                      </select>
                    </div>
                  )}

                  <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
                    <span className="text-[11px] text-[#8E99AF]">
                      Each game gets its own Worker and D1 database automatically when added.
                    </span>
                    <button
                      type="button"
                      onClick={() => void handleConnectWrangler()}
                      disabled={cfBusy}
                      className="inline-flex shrink-0 items-center gap-2 rounded-lg bg-[#F5B700] px-4 py-2 font-semibold text-[#0B0E14] shadow shadow-[#F5B700]/20 transition hover:bg-[#FFCA28] disabled:opacity-50"
                    >
                      {cfBusy ? (
                        <Loader2 className="h-3.5 w-3.5 animate-spin" />
                      ) : (
                        <Sparkles className="h-3.5 w-3.5" />
                      )}
                      Connect Cloudflare &amp; Continue
                      {!cfBusy && <ArrowRight className="h-3.5 w-3.5" />}
                    </button>
                  </div>
                </div>
              ) : wranglerState?.inProgress ? (
                <div className="space-y-3">
                  <div className="flex items-center gap-2.5 text-[#F3F5F9]">
                    <Loader2 className="h-4 w-4 animate-spin text-[#F5B700]" />
                    <span className="font-medium">
                      Waiting for Cloudflare approval in your browser...
                    </span>
                  </div>
                  <div className="flex flex-wrap items-center gap-2.5">
                    {wranglerState.authUrl && (
                      <a
                        href={wranglerState.authUrl}
                        target="_blank"
                        rel="noreferrer"
                        className="inline-flex items-center gap-1.5 rounded-lg bg-[#F5B700] px-3.5 py-2 font-semibold text-[#0B0E14] hover:bg-[#FFCA28]"
                      >
                        Open Cloudflare Login <ExternalLink className="h-3.5 w-3.5" />
                      </a>
                    )}
                    <button
                      type="button"
                      onClick={() => void handleCancelWranglerLogin()}
                      className="rounded-lg border border-[#2B354A] px-3 py-2 text-[#CBD5E1] hover:text-white"
                    >
                      Cancel
                    </button>
                  </div>
                </div>
              ) : (
                <div className="flex flex-wrap items-center justify-between gap-4">
                  <div className="min-w-0">
                    <div className="font-display text-sm font-bold text-white">
                      1-click Cloudflare sign-in
                    </div>
                    <p className="mt-1 text-[11px] leading-relaxed text-[#8E99AF]">
                      Opens Cloudflare&apos;s login page — no API tokens to copy or paste.
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={() => void handleWranglerLogin()}
                    className="inline-flex shrink-0 items-center gap-2 rounded-lg bg-[#F5B700] px-4 py-2 font-semibold text-[#0B0E14] shadow shadow-[#F5B700]/20 transition hover:bg-[#FFCA28]"
                  >
                    Log in with Cloudflare <ArrowRight className="h-3.5 w-3.5" />
                  </button>
                </div>
              )}

              {wranglerState?.error && (
                <div className="rounded-lg border border-rose-500/40 bg-rose-500/10 px-3 py-2 text-[11px] text-rose-300">
                  {wranglerState.error}
                </div>
              )}
            </div>

            {/* Compact Local SQLite Option */}
            <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-[#242C3D] bg-[#0B0E14] px-4 py-3 text-xs">
              <div className="flex items-center gap-2 text-[#8E99AF]">
                <Database className="h-4 w-4 shrink-0 text-[#22C55E]" />
                <span>Prefer zero cloud setup for now?</span>
              </div>
              <button
                type="button"
                onClick={() => void enableLocalSqlite()}
                disabled={cfBusy}
                className="inline-flex items-center gap-1.5 rounded-lg border border-[#22C55E]/40 bg-[#22C55E]/10 px-3 py-1.5 font-semibold text-[#22C55E] transition hover:bg-[#22C55E]/20 disabled:opacity-50"
              >
                Use Local SQLite
              </button>
            </div>

            {/* Collapsed Advanced Manual Options */}
            <div>
              <button
                type="button"
                onClick={() => setShowAdvancedCf((v) => !v)}
                className="inline-flex items-center gap-1.5 font-mono text-[11px] text-[#6B768C] hover:text-[#CBD5E1]"
              >
                {showAdvancedCf ? (
                  <ChevronDown className="h-3.5 w-3.5" />
                ) : (
                  <ChevronRight className="h-3.5 w-3.5" />
                )}
                Advanced: Manual API token or existing Worker URL
              </button>

              {showAdvancedCf && (
                <div className="mt-3 space-y-3 rounded-xl border border-[#242C3D] bg-[#0E121B] p-4 text-xs">
                  <div className="grid grid-cols-2 gap-1.5 rounded-lg border border-[#242C3D] bg-[#080B10] p-1">
                    {([
                      ['provision', 'API Token'],
                      ['endpoint', 'Existing Worker URL'],
                    ] as const).map(([id, label]) => (
                      <button
                        key={id}
                        type="button"
                        onClick={() => {
                          setCfTab(id);
                          setCfError(null);
                        }}
                        className={`rounded-md py-1.5 font-semibold transition ${
                          cfTab === id
                            ? 'bg-[#F5B700]/15 text-[#F5B700]'
                            : 'text-[#8E99AF] hover:text-white'
                        }`}
                      >
                        {label}
                      </button>
                    ))}
                  </div>

                  {cfTab === 'provision' && (
                    <div className="space-y-3">
                      <div className="flex gap-2">
                        <input
                          type="password"
                          placeholder="Cloudflare API Token (Workers Scripts + D1 Edit)"
                          value={cfToken}
                          onChange={(e) => setCfToken(e.target.value)}
                          className="flex-1 rounded-lg border border-[#2B354A] bg-[#080B10] px-3 py-2 font-mono text-white placeholder:text-[#4B5568] focus:border-[#F5B700] focus:outline-none"
                        />
                        <button
                          type="button"
                          onClick={() => void verifyCf()}
                          disabled={cfBusy}
                          className="rounded-lg border border-[#2B354A] bg-[#181E2B] px-3.5 py-2 font-semibold text-white hover:border-[#F5B700]/60 disabled:opacity-50"
                        >
                          Verify
                        </button>
                      </div>
                      {cfAccounts.length > 0 && (
                        <select
                          value={cfAccountId}
                          onChange={(e) => setCfAccountId(e.target.value)}
                          className="w-full rounded-lg border border-[#2B354A] bg-[#080B10] px-3 py-2 text-white"
                        >
                          {cfAccounts.map((a) => (
                            <option key={a.id} value={a.id}>
                              {a.name} ({a.subdomain || 'no workers.dev subdomain'})
                            </option>
                          ))}
                        </select>
                      )}
                      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                        <div>
                          <label className="mb-1 block font-mono text-[10px] text-[#8E99AF]">Worker Name</label>
                          <input
                            value={workerName}
                            onChange={(e) => setWorkerName(e.target.value)}
                            className="w-full rounded-lg border border-[#2B354A] bg-[#080B10] px-3 py-2 font-mono text-white focus:border-[#F5B700] focus:outline-none"
                          />
                        </div>
                        <div>
                          <label className="mb-1 block font-mono text-[10px] text-[#8E99AF]">D1 Database</label>
                          <input
                            value={d1Name}
                            onChange={(e) => setD1Name(e.target.value)}
                            className="w-full rounded-lg border border-[#2B354A] bg-[#080B10] px-3 py-2 font-mono text-white focus:border-[#F5B700] focus:outline-none"
                          />
                        </div>
                        <div className="sm:col-span-2">
                          <label className="mb-1 block font-mono text-[10px] text-[#8E99AF]">Service Name</label>
                          <input
                            value={serviceName}
                            onChange={(e) => setServiceName(e.target.value)}
                            className="w-full rounded-lg border border-[#2B354A] bg-[#080B10] px-3 py-2 font-mono text-white focus:border-[#F5B700] focus:outline-none"
                          />
                        </div>
                      </div>
                      <div className="flex justify-end">
                        <button
                          type="button"
                          onClick={() => void deployCf()}
                          disabled={cfBusy || !cfAccountId}
                          className="rounded-lg bg-[#F5B700] px-4 py-2 font-semibold text-[#0B0E14] hover:bg-[#FFCA28] disabled:opacity-50"
                        >
                          {cfBusy ? 'Deploying...' : 'Provision via API Token'}
                        </button>
                      </div>
                    </div>
                  )}

                  {cfTab === 'endpoint' && (
                    <div className="space-y-3">
                      <input
                        placeholder="https://your-worker.your-subdomain.workers.dev"
                        value={endpointUrl}
                        onChange={(e) => setEndpointUrl(e.target.value)}
                        className="w-full rounded-lg border border-[#2B354A] bg-[#080B10] px-3 py-2 font-mono text-white placeholder:text-[#4B5568] focus:border-[#F5B700] focus:outline-none"
                      />
                      <input
                        type="password"
                        placeholder="MCP_SECRET token"
                        value={endpointSecret}
                        onChange={(e) => setEndpointSecret(e.target.value)}
                        className="w-full rounded-lg border border-[#2B354A] bg-[#080B10] px-3 py-2 font-mono text-white placeholder:text-[#4B5568] focus:border-[#F5B700] focus:outline-none"
                      />
                      <div className="flex justify-end">
                        <button
                          type="button"
                          onClick={() => void saveEndpoint()}
                          disabled={cfBusy || !endpointUrl.trim()}
                          className="rounded-lg bg-[#F5B700] px-4 py-2 font-semibold text-[#0B0E14] hover:bg-[#FFCA28] disabled:opacity-50"
                        >
                          Connect Endpoint
                        </button>
                      </div>
                    </div>
                  )}
                </div>
              )}
            </div>

            {cfError && (
              <div className="rounded-lg border border-rose-500/40 bg-rose-500/10 px-3 py-2 text-xs text-rose-300">
                {cfError}
              </div>
            )}

            <div className="flex items-center justify-between border-t border-[#242C3D] pt-4 text-xs">
              <button
                type="button"
                onClick={() => setActiveStep(2)}
                className="inline-flex items-center gap-1.5 font-medium text-[#8E99AF] hover:text-white"
              >
                <ArrowLeft className="h-3.5 w-3.5" /> Back
              </button>
              <button
                type="button"
                onClick={() => setActiveStep(4)}
                className="inline-flex items-center gap-1.5 font-medium text-[#CBD5E1] hover:text-white"
              >
                {setup.cloudflare.mode !== 'unconfigured' ? 'Continue' : 'Skip for now'}
                <ArrowRight className="h-3.5 w-3.5" />
              </button>
            </div>
          </div>
        )}

        {/* ================= STEP 4: WEB GAME (ANY FOLDER, ZERO GIT FRICTION) ================= */}
        {activeStep === 4 && (
          <div className="space-y-5">
            <div>
              <h2 className="flex items-center gap-2 font-display text-xl font-bold tracking-tight text-white">
                <FolderGit2 className="h-4.5 w-4.5 text-[#F5B700]" />
                Pick a game folder
              </h2>
              <p className="mt-1 text-xs leading-relaxed text-[#8E99AF]">
                Point to a new folder, an empty folder, an existing project, or a git repo — your agent handles Git setup and telemetry.
              </p>
            </div>

            {lastCreatedGame?.game ? (
              <div className="space-y-4 rounded-xl border border-[#22C55E]/40 bg-[#22C55E]/10 p-5 text-xs">
                <div className="flex items-start gap-3">
                  <CheckCircle2 className="mt-0.5 h-6 w-6 shrink-0 text-[#22C55E]" />
                  <div className="min-w-0 space-y-1">
                    <div className="font-display text-base font-bold text-white">
                      {lastCreatedGame.game.name} connected
                    </div>
                    <div className="truncate font-mono text-[11px] text-[#86EFAC]">
                      {lastCreatedGame.game.repoPath}
                    </div>
                    <div className="font-mono text-[11px] text-[#CBD5E1]">
                      appKey: <span className="text-white">{lastCreatedGame.game.appKey}</span>
                    </div>
                  </div>
                </div>

                {activeGameSetupJob && (
                  <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[#242C3D] bg-[#0B0E14]/90 px-3.5 py-2.5">
                    <div className="flex min-w-0 items-center gap-2">
                      {activeGameSetupJob.status === 'running' ? (
                        <span className="dot-work h-2 w-2 shrink-0 rounded-full bg-[#F5B700]" />
                      ) : activeGameSetupJob.status === 'succeeded' ? (
                        <CheckCircle2 className="h-4 w-4 shrink-0 text-[#22C55E]" />
                      ) : (
                        <span className="h-2 w-2 shrink-0 rounded-full bg-rose-400" />
                      )}
                      <div className="min-w-0 truncate">
                        <span
                          className={`mr-2 font-mono text-[10px] font-bold uppercase ${
                            activeGameSetupJob.status === 'running'
                              ? 'text-[#F5B700]'
                              : activeGameSetupJob.status === 'succeeded'
                              ? 'text-[#22C55E]'
                              : 'text-rose-400'
                          }`}
                        >
                          {activeGameSetupJob.status === 'running'
                            ? 'SETTING UP'
                            : activeGameSetupJob.status === 'succeeded'
                            ? 'SETUP COMPLETE'
                            : activeGameSetupJob.status}
                        </span>
                        <span className="font-mono text-[11px] text-[#CBD5E1]">
                          {activeGameSetupJob.currentAction || activeGameSetupJob.title}
                        </span>
                      </div>
                    </div>
                    <button
                      type="button"
                      onClick={onOpenConsole}
                      className="shrink-0 font-mono text-[11px] font-semibold text-[#F5B700] hover:underline"
                    >
                      View Live Console
                    </button>
                  </div>
                )}

                <div className="flex flex-wrap items-center gap-2.5 pt-1">
                  {!activeGameSetupJob && (
                    <button
                      type="button"
                      onClick={() => void handleSpawnOnboard(lastCreatedGame.game.id)}
                      className="rounded-lg bg-[#F5B700] px-3.5 py-2 font-semibold text-[#0B0E14] hover:bg-[#FFCA28]"
                    >
                      Set Up Game with Agent
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={onFinishSetup}
                    className="inline-flex items-center gap-1.5 rounded-lg bg-[#22C55E] px-3.5 py-2 font-semibold text-[#0B0E14] hover:bg-[#4ADE80]"
                  >
                    Open Dashboard <ArrowRight className="h-3.5 w-3.5" />
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setLastCreatedGame(null);
                      setSetupJobId(null);
                      setRepoInfo(null);
                      setRepoPath('');
                      setGameName('');
                      setGameIdea('');
                    }}
                    className="ml-auto text-[11px] font-medium text-[#CBD5E1] hover:text-white"
                  >
                    + Connect another game
                  </button>
                </div>
              </div>
            ) : (
              <>
                {setup.gamesCount > 0 && (
                  <div className="flex items-center justify-between gap-3 rounded-xl border border-[#22C55E]/35 bg-[#22C55E]/10 px-4 py-2.5 text-xs">
                    <span className="inline-flex items-center gap-2 text-[#86EFAC]">
                      <CheckCircle2 className="h-4 w-4 text-[#22C55E]" />
                      {setup.gamesCount} {setup.gamesCount === 1 ? 'game' : 'games'} already connected
                    </span>
                    <button
                      type="button"
                      onClick={onFinishSetup}
                      className="inline-flex items-center gap-1 font-semibold text-[#22C55E] hover:underline"
                    >
                      Open Dashboard <ArrowRight className="h-3 w-3" />
                    </button>
                  </div>
                )}

                <form onSubmit={(e) => void handleInspectRepo(e)} className="flex gap-2">
                  <input
                    placeholder="~/games/my-game or /path/to/folder"
                    value={repoPath}
                    onChange={(e) => {
                      setRepoPath(e.target.value);
                      setGameError(null);
                    }}
                    className="flex-1 rounded-lg border border-[#2B354A] bg-[#080B10] px-3 py-2 font-mono text-xs text-white placeholder:text-[#4B5568] focus:border-[#F5B700] focus:outline-none"
                  />
                  <button
                    type="button"
                    disabled={pickingFolder}
                    onClick={() => void handlePickFolder()}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-[#2B354A] bg-[#181E2B] px-3 py-2 text-xs font-semibold text-[#E2E8F0] hover:border-[#F5B700]/60 disabled:opacity-50"
                  >
                    {pickingFolder ? (
                      <>
                        <Loader2 className="h-3.5 w-3.5 animate-spin" /> Opening...
                      </>
                    ) : (
                      <>
                        <FolderOpen className="h-3.5 w-3.5" /> Browse
                      </>
                    )}
                  </button>
                  <button
                    type="submit"
                    disabled={inspecting || !repoPath.trim()}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-[#2B354A] bg-[#181E2B] px-3.5 py-2 text-xs font-semibold text-white hover:border-[#F5B700]/60 disabled:opacity-50"
                  >
                    {inspecting && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                    Check
                  </button>
                </form>

                {repoInfo && (
                  <div className="rounded-xl border border-[#242C3D] bg-[#0E121B] p-4 text-xs">
                    {!repoInfo.exists && !repoInfo.canCreate ? (
                      <div className="text-rose-400">{repoInfo.error || 'Invalid folder path.'}</div>
                    ) : (
                      <div className="space-y-3.5">
                        <div className="flex flex-wrap items-center gap-2 font-mono text-[11px] text-[#CBD5E1]">
                          {folderKind === 'new_folder' && (
                            <span className="inline-flex items-center gap-1 rounded-full bg-[#F5B700]/15 px-2.5 py-0.5 font-semibold text-[#F5B700]">
                              <FolderPlus className="h-3 w-3" /> New folder · Coinbox will create it
                            </span>
                          )}
                          {folderKind === 'empty_folder' && (
                            <span className="inline-flex items-center gap-1 rounded-full bg-[#F5B700]/15 px-2.5 py-0.5 font-semibold text-[#F5B700]">
                              <Folder className="h-3 w-3" /> Empty folder
                            </span>
                          )}
                          {folderKind === 'project_folder' && (
                            <>
                              <span className="inline-flex items-center gap-1 rounded-full bg-[#F5B700]/15 px-2.5 py-0.5 font-semibold text-[#F5B700]">
                                Existing folder · No Git yet
                              </span>
                              <span className="rounded-full bg-[#181E2B] px-2.5 py-0.5">
                                {repoInfo.fileCount} items · {repoInfo.framework}
                              </span>
                            </>
                          )}
                          {folderKind === 'git_repo' && (
                            <>
                              <span className="inline-flex items-center gap-1 rounded-full bg-[#22C55E]/15 px-2.5 py-0.5 font-semibold text-[#22C55E]">
                                <Check className="h-3 w-3" /> Git repo
                              </span>
                              <span className="rounded-full bg-[#181E2B] px-2.5 py-0.5">
                                {repoInfo.framework}
                              </span>
                              {repoInfo.git?.branch && (
                                <span className="rounded-full bg-[#181E2B] px-2.5 py-0.5">
                                  {repoInfo.git.branch}
                                </span>
                              )}
                            </>
                          )}
                        </div>

                        {folderKind === 'project_folder' && (
                          <p className="text-[11px] text-[#8E99AF]">
                            Your agent will initialize Git, save a baseline commit, and add telemetry.
                          </p>
                        )}

                        {repoInfo.git?.inheritedParentGit && (
                          <div className="rounded-lg border border-[#F5B700]/35 bg-[#F5B700]/10 px-3 py-2 text-[11px] text-[#FDE68A]">
                            Detected parent Git repo (<code>{repoInfo.git.inheritedParentGit}</code>). Coinbox will run <code>git init -b main</code> inside this folder so this game stays completely separate.
                          </div>
                        )}

                        {setup.cloudflare.mode === 'cloudflare' && (
                          <div className="rounded-lg border border-[#242C3D] bg-[#080B10] px-3 py-2 font-mono text-[10px] text-[#8E99AF]">
                            Will create a separate Worker (
                            <span className="text-[#CBD5E1]">
                              {repoInfo.slug || 'game'}-diagnostics
                            </span>
                            ) and database (
                            <span className="text-[#CBD5E1]">
                              {repoInfo.slug || 'game'}-diagnostics-db
                            </span>
                            ).
                          </div>
                        )}

                        <div>
                          <label className="mb-1 block text-[11px] font-medium text-[#CBD5E1]">
                            Game Name
                          </label>
                          <input
                            value={gameName}
                            onChange={(e) => setGameName(e.target.value)}
                            placeholder="Display name"
                            className="w-full rounded-lg border border-[#2B354A] bg-[#080B10] px-3 py-2 text-white focus:border-[#F5B700] focus:outline-none"
                          />
                        </div>

                        {(folderKind === 'new_folder' || folderKind === 'empty_folder') && (
                          <div>
                            <label className="mb-1 block text-[11px] font-medium text-[#CBD5E1]">
                              Game Idea <span className="font-normal text-[#6B768C]">(optional)</span>
                            </label>
                            <textarea
                              rows={2}
                              value={gameIdea}
                              onChange={(e) => setGameIdea(e.target.value)}
                              placeholder="e.g. Neon brick breaker with combo multipliers (leave blank for a starter arcade game)"
                              className="w-full rounded-lg border border-[#2B354A] bg-[#080B10] px-3 py-2 text-xs text-white placeholder:text-[#4B5568] focus:border-[#F5B700] focus:outline-none"
                            />
                          </div>
                        )}

                        {!repoInfo.git?.remoteUrl && (
                          <div className="space-y-2.5 rounded-lg border border-[#242C3D] bg-[#080B10] px-3 py-2.5">
                            <GithubConnectCard
                              compact
                              onToast={onToast}
                              onStatusChanged={(st: GithubAuthStatus) => {
                                if (st.connected) setCreateGithubRepo(true);
                              }}
                            />
                            <label className="flex items-center gap-2 text-[11px] text-[#CBD5E1]">
                              <input
                                type="checkbox"
                                checked={createGithubRepo}
                                onChange={(e) => setCreateGithubRepo(e.target.checked)}
                              />
                              Create a private GitHub repo &amp; push when setting up
                            </label>
                          </div>
                        )}

                        <div className="flex flex-wrap items-center gap-3 pt-1">
                          <button
                            type="button"
                            onClick={() => void handleAddGame(true)}
                            disabled={registeringGame}
                            className="inline-flex items-center gap-1.5 rounded-lg bg-[#F5B700] px-4 py-2 font-semibold text-[#0B0E14] shadow shadow-[#F5B700]/20 transition hover:bg-[#FFCA28] disabled:opacity-50"
                          >
                            {registeringGame ? (
                              <Loader2 className="h-3.5 w-3.5 animate-spin" />
                            ) : (
                              <Sparkles className="h-3.5 w-3.5" />
                            )}
                            {primaryGameCta}
                            {!registeringGame && <ArrowRight className="h-3.5 w-3.5" />}
                          </button>
                          <button
                            type="button"
                            onClick={() => void handleAddGame(false)}
                            disabled={registeringGame}
                            className="text-[11px] font-medium text-[#8E99AF] hover:text-white disabled:opacity-50"
                          >
                            Connect without agent
                          </button>
                        </div>
                      </div>
                    )}
                  </div>
                )}

                {gameError && (
                  <div className="rounded-lg border border-rose-500/40 bg-rose-500/10 px-3 py-2 text-xs text-rose-300">
                    {gameError}
                  </div>
                )}
              </>
            )}

            <div className="flex items-center justify-between border-t border-[#242C3D] pt-4 text-xs">
              <button
                type="button"
                onClick={() => setActiveStep(3)}
                className="inline-flex items-center gap-1.5 font-medium text-[#8E99AF] hover:text-white"
              >
                <ArrowLeft className="h-3.5 w-3.5" /> Back
              </button>
              {setup.gamesCount > 0 && !lastCreatedGame?.game && (
                <button
                  type="button"
                  onClick={onFinishSetup}
                  className="inline-flex items-center gap-1.5 font-semibold text-[#F5B700] hover:underline"
                >
                  Open Dashboard <ArrowRight className="h-3.5 w-3.5" />
                </button>
              )}
            </div>
          </div>
        )}
      </section>

      {/* Folder Browser Modal */}
      {browseOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
          <div className="absolute inset-0 bg-black/80" onClick={() => setBrowseOpen(false)} />
          <div className="relative z-10 flex max-h-[80vh] w-full max-w-lg flex-col rounded-2xl border border-[#2E384E] bg-[#12161F] shadow-2xl">
            <div className="flex items-center justify-between border-b border-[#242C3D] px-5 py-3.5">
              <div className="flex min-w-0 items-center gap-2">
                <FolderOpen className="h-4 w-4 shrink-0 text-[#F5B700]" />
                <h3 className="font-display text-sm font-bold text-white">Choose a folder</h3>
              </div>
              <button
                type="button"
                onClick={() => setBrowseOpen(false)}
                className="rounded p-1 text-[#8E99AF] hover:text-white"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <div className="flex items-center gap-2 border-b border-[#242C3D] bg-[#0E121B] px-4 py-2.5">
              <button
                type="button"
                disabled={!browseData?.parentPath || browseLoading}
                onClick={() => browseData?.parentPath && void navigateBrowse(browseData.parentPath)}
                className="rounded border border-[#2B354A] bg-[#181E2B] px-2 py-1 font-mono text-[10px] font-semibold text-[#CBD5E1] hover:border-[#F5B700]/60 disabled:opacity-40"
              >
                ↑ Up
              </button>
              <div className="min-w-0 flex-1 truncate font-mono text-[11px] text-[#E2E8F0]">
                {browseData?.currentPath || ''}
              </div>
            </div>

            <div className="flex-1 overflow-y-auto p-3">
              {browseLoading ? (
                <div className="flex items-center justify-center py-8 text-xs text-[#8E99AF]">
                  <Loader2 className="mr-2 h-4 w-4 animate-spin text-[#F5B700]" /> Loading folders...
                </div>
              ) : !browseData?.dirs.length ? (
                <div className="py-8 text-center font-mono text-xs text-[#6B768C]">
                  No subfolders here — you can select this folder directly.
                </div>
              ) : (
                <div className="space-y-1">
                  {browseData.dirs.map((d) => (
                    <button
                      key={d.path}
                      type="button"
                      onClick={() => void navigateBrowse(d.path)}
                      className="flex w-full items-center justify-between gap-2 rounded-lg border border-transparent px-3 py-2 text-left text-xs text-[#E2E8F0] transition hover:border-[#2B354A] hover:bg-[#181E2B]"
                    >
                      <span className="inline-flex min-w-0 items-center gap-2">
                        <Folder className="h-3.5 w-3.5 shrink-0 text-[#F5B700]" />
                        <span className="truncate font-mono">{d.name}</span>
                      </span>
                      <span className="flex shrink-0 items-center gap-1.5 font-mono text-[9px]">
                        {d.isGit && (
                          <span className="rounded bg-[#22C55E]/15 px-1.5 py-0.5 font-semibold text-[#22C55E]">
                            GIT
                          </span>
                        )}
                        {d.hasPackageJson && (
                          <span className="rounded bg-[#1D2433] px-1.5 py-0.5 text-[#CBD5E1]">
                            PKG
                          </span>
                        )}
                      </span>
                    </button>
                  ))}
                </div>
              )}
            </div>

            <div className="flex items-center justify-between border-t border-[#242C3D] bg-[#0E121B] px-4 py-3">
              <button
                type="button"
                onClick={() => setBrowseOpen(false)}
                className="rounded-lg border border-[#2B354A] px-3 py-1.5 text-xs text-[#CBD5E1] hover:text-white"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={!browseData?.currentPath}
                onClick={() => browseData?.currentPath && void selectBrowsedFolder(browseData.currentPath)}
                className="rounded-lg bg-[#F5B700] px-4 py-1.5 text-xs font-semibold text-[#0B0E14] hover:bg-[#FFCA28] disabled:opacity-50"
              >
                Select This Folder
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
