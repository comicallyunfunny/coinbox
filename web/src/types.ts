export type PageId =
  | 'inbox'
  | 'metrics'
  | 'players'
  | 'history'
  | 'platforms'
  | 'experiments'
  | 'replays'
  | 'setup'
  | 'settings';

export interface GameEntry {
  id: string;
  name: string;
  slug: string;
  repoPath: string;
  automationDirName: string;
  appKey: string;
  addedAt: string;
  cloudflare?: {
    mode?: string;
    workerName?: string;
    serviceName?: string;
    workerUrl?: string;
    ingestUrl?: string;
    d1DatabaseName?: string;
    d1DatabaseId?: string;
    mcpUrl?: string;
    lastDeployedAt?: string | null;
  } | null;
  unreadAlerts?: number;
  pendingDirectives?: number;
  scheduleHuman?: string;
  scheduleEnabled?: boolean;
  nextRunAt?: string | null;
  activeJob?: AgentStatus | null;
}

export interface AgentCliInfo {
  id: string;
  name: string;
  binary: string;
  description: string;
  defaultModel: string;
  envKeys: string[];
  installed: boolean;
  path: string | null;
  version: string | null;
  keyConfigured: boolean;
}

export interface GithubAuthStatus {
  ghInstalled: boolean;
  connected: boolean;
  method: 'gh' | 'token' | null;
  username: string | null;
  inProgress: boolean;
  deviceCode: string | null;
  verificationUrl: string | null;
  error: string | null;
  lastCheckedAt: number | null;
}

export interface SetupStatus {
  coinboxHome: string;
  needsOnboarding: boolean;
  gamesCount: number;
  activeGameId: string | null;
  agent: {
    configured: boolean;
    configuredAt: string | null;
    verifiedInstalled: boolean;
    verifiedVersion: string | null;
    defaultCli: string;
    models: Record<string, string>;
    customCommand: string;
    yoloMode: boolean;
  };
  mcp?: {
    connected: boolean;
    connectedAt: string | null;
    connectedClients: string[];
  };
  agents: AgentCliInfo[];
  agentApiKeysConfigured: Record<string, boolean>;
  cloudflare: {
    mode: 'unconfigured' | 'cloudflare' | 'endpoint' | 'local-sqlite';
    authMode?: string;
    accountId: string;
    accountName: string;
    subdomain: string;
    workerName: string;
    serviceName: string;
    workerUrl: string;
    ingestUrl: string;
    d1DatabaseId: string;
    d1DatabaseName: string;
    mcpUrl: string;
    lastDeployedAt: string | null;
    apiTokenConfigured: boolean;
    mcpSecretConfigured: boolean;
  };
  scheduler: {
    enabled: boolean;
    pollIntervalSec: number;
  };
  github?: GithubAuthStatus;
  daemon?: DaemonStatus;
}

export interface DaemonStatus {
  ok: boolean;
  supported: boolean;
  backend: 'systemd' | 'launchd' | 'schtasks' | 'unsupported';
  installed: boolean;
  running: boolean;
  unitPath: string | null;
  logPath: string | null;
  port: number;
  detail: string;
  fallbackHint?: string | null;
}

export interface CiWorkflowStatus {
  ok: boolean;
  installed: boolean;
  workflowPath: string;
  relativePath: string;
  repoSlug: string | null;
  hasGithubRemote: boolean;
  defaultCli: string;
  cliSupportedInCi: boolean;
  effectiveCli: string;
  supportedClis: string[];
  cronUtc: string;
  hasCloudflareDispatchTrigger: boolean;
  availableSecrets: string[];
  missingSecrets: string[];
}

export interface CloudflareTriggerStatus {
  ok: boolean;
  workerConfigured: boolean;
  workerUrl: string | null;
  githubRepo: string | null;
  trigger: {
    enabled: boolean;
    cron: string;
    minPlays: number;
    maxDays: number;
    cooldownHours: number;
    githubRepo: string | null;
    updatedAt?: string;
  };
  live?: {
    configured: boolean;
    playsSinceLastDispatch: number;
    lastDispatchAt: string | null;
    daysSinceLastDispatch: number;
  } | null;
}

export interface AlertOutcome {
  id: string;
  recordedByRun: string;
  versionMeasured: string;
  kind: 'ab_test' | 'before_after';
  verdict: 'win' | 'loss' | 'mixed' | 'inconclusive';
  headline: string;
  details: string;
  recordedAt: string;
}

export interface InboxAlert {
  id: string;
  severity: 'major' | 'blocker' | 'info';
  title: string;
  summary: string;
  why: string;
  body: string;
  runId: string;
  version: string;
  commit: string;
  files: string[];
  screenshots: Array<{ label: string; path: string }>;
  outcomes: AlertOutcome[];
  revertCommand: string;
  acknowledged: boolean;
  createdAt: string;
}

export interface InboxDirective {
  id: string;
  text: string;
  relatedAlertId: string | null;
  status: 'pending' | 'resolved';
  createdAt: string;
  resolvedAt: string | null;
  resolution: string | null;
}

export interface HistoryRun {
  runId: string;
  date: string;
  version: string;
  classification: string;
  published: boolean;
  commit: string;
  archiveId: string;
  releaseId: string;
  sessionFile: string;
  summary: string;
  notes: string;
  sessions: number | null;
  users: number | null;
  errors: number | null;
  metrics: Record<string, number | null>;
  targets?: Record<string, number>;
}

export interface TargetDef {
  operator: '>' | '<';
  baselineValue: number;
  value: number;
  unit: string;
  label: string;
  ratcheted?: boolean;
  ratchetCount?: number;
  adaptive?: {
    enabled: boolean;
    minStep: number;
    relativeStep: number;
    triggerFraction: number;
    minSessionsForRatchet: number;
    hardCeiling?: number;
    hardFloor?: number;
    monotonic?: boolean;
  };
}

export interface GameBaselinePayload {
  source: string;
  applicationId: string | null;
  appTitle: string | null;
  importedAt: string | null;
  updatedAt?: string | null;
  fetchedThroughDate: string | null;
  liveStartDate: string;
  manualMetrics?: string[];
  metrics: {
    adShowsPerPlay: number | null;
    avgPlaytimeMinutes: number | null;
    bounceRatePercent: number | null;
    retentionPercent: number | null;
    users: number | null;
    sessions: number | null;
    errors: number | null;
    [key: string]: number | null;
  };
}

export interface GameStatePayload {
  game: GameEntry;
  config: Record<string, any>;
  inbox: { alerts: InboxAlert[]; directives: InboxDirective[] };
  historyIndex: { runs: HistoryRun[] };
  targetProgression: {
    updatedTargets: Record<string, TargetDef>;
    runSnapshots: Record<string, Record<string, number>>;
    events: Array<{
      runId: string;
      date: string;
      version: string;
      metricKey: string;
      label: string;
      operator: string;
      unit: string;
      from: number;
      to: number;
      triggeredByValue: number;
      sessions: number;
    }>;
  };
  git: {
    isGit: boolean;
    branch: string;
    head: string;
    remote: string;
    hasRemote: boolean;
    dirty: boolean;
    inboxOnlyDirty: boolean;
  };
  baseline?: GameBaselinePayload | null;
  playgamaConnected?: boolean;
  telemetryMode: { mode: string; source?: string; url?: string; message?: string };
}

export interface AgentStatus {
  ok: boolean;
  reachable: boolean;
  source?: 'coinbox' | 'process' | 'local' | 'ssh';
  host?: string | null;
  checkedAt?: string;
  active: boolean;
  kind: string;
  label: string;
  detail: string;
  cliId?: string | null;
  pid?: number | null;
  startedAt?: string | null;
  elapsedSec: number;
  currentAction: string | null;
  inProgressStep?: string | null;
  latestNote: string | null;
  waitingOnBackgroundTask?: boolean;
  stepCount?: number;
  lastActivityAt?: string | null;
  workingVersion?: string | null;
  modifiedFiles?: string[];
  activeRejection?: {
    platformId?: string;
    rejectionKey?: string | null;
    autoFixStatus?: string | null;
    autoFixAttempts?: number;
    versionCode?: string | null;
    phase?: string | null;
  } | null;
  rejectionKey?: string | null;
  nextSchedule?: string;
  error?: string;
  jobId: string | null;
  round?: number;
}

export interface AgentJob {
  id: string;
  gameId: string;
  kind: string;
  title: string;
  cliId: string;
  model: string;
  status: 'running' | 'succeeded' | 'failed' | 'cancelled';
  startedAt: string;
  finishedAt: string | null;
  pid: number | null;
  round: number;
  currentAction: string;
  latestNote: string;
  exitCode: number | null;
  logCount?: number;
  logs?: Array<{ ts: string; stream: string; line: string }>;
}

export interface DailyPlayersPayload {
  ok: boolean;
  liveConnected: boolean;
  telemetrySource: string | null;
  telemetryError: string | null;
  hasBaseline?: boolean;
  baselineSource?: string | null;
  generatedAt: string;
  today: string;
  tzOffsetMin: number;
  windowDays: number;
  platforms: string[];
  days: Array<{
    date: string;
    isToday: boolean;
    isLive: boolean;
    totalPlayers: number;
    totalSessions: number;
    activeSessions15m: number;
    adShows: number;
    avgPlaytimeMin: number | null;
    byPlatform: Record<string, { players: number; sessions: number }>;
  }>;
  summary: {
    todayPlayers: number;
    todaySessions: number;
    todayByPlatform: Record<string, number>;
    todaySessionsByPlatform: Record<string, number>;
    todayAdShows: number;
    todayAvgPlaytimeMin: number | null;
    activeSessions15m: number;
    lastEventAt: string | null;
    periodPlayerDays: number;
    periodSessions: number;
    avgDailyPlayers: number;
    peakDay: { date: string; players: number } | null;
    platformTotals: Record<string, { players: number; sessions: number }>;
  };
}

export interface PlaygamaApplicationItem {
  id: string;
  title: string;
  status: string;
  updatedAt: string | null;
}

export interface PlatformCapabilities {
  approvalWatch: boolean;
  rejectionWatch: boolean;
  multiPhaseApproval: boolean;
  phases: string[];
  defaultWatchCron: string | null;
  note: string;
}

export interface PlatformPhaseState {
  id: string;
  label: string;
  status: 'pending' | 'active' | 'passed' | 'rejected' | 'blocked' | 'skipped';
  detail?: string;
}

export interface PlatformActiveRejection {
  rejectionKey: string;
  phase?: string | null;
  code?: string | null;
  summary: string;
  fixable?: boolean;
  detectedAt?: string;
  status?: string;
  autoFixAttempts?: number;
  autoFixStatus?: string | null;
  lastAutoFixError?: string | null;
}

export interface PlatformWatchState {
  version?: number;
  platformId: string;
  status:
    | 'idle'
    | 'in_progress'
    | 'waiting_review'
    | 'approved'
    | 'rejected'
    | 'blocked'
    | 'auth_required'
    | 'captcha_blocked'
    | 'unconfigured'
    | 'error'
    | 'not_applicable';
  headline?: string;
  detail?: string;
  checkedAt?: string | null;
  currentPhase?: string | null;
  phases?: PlatformPhaseState[];
  approvedAt?: string | null;
  activeRejection?: PlatformActiveRejection | null;
}

export interface PlatformItem {
  id: string;
  name: string;
  color: string;
  authMethod: string;
  reviewType: string;
  description: string;
  fields: Array<{ key: string; label: string; placeholder?: string; type?: string }>;
  builtin: boolean;
  enabled: boolean;
  config: Record<string, any>;
  capabilities?: PlatformCapabilities;
  watchState?: PlatformWatchState | null;
  portalUrl?: string;
  authConfigured: boolean;
  queue: Record<string, any> | null;
}

export const PLATFORM_COLORS: Record<string, { label: string; color: string }> = {
  playgama: { label: 'Playgama', color: '#38bdf8' },
  gamepix: { label: 'GamePix', color: '#a855f7' },
  gxgames: { label: 'GX.games', color: '#f43f5e' },
  gamedistribution: { label: 'GameDistribution', color: '#06b6d4' },
  web: { label: 'Web / Direct', color: '#22c55e' },
};

export function getPlatformMeta(platform: string) {
  const key = String(platform || 'unknown').toLowerCase();
  if (PLATFORM_COLORS[key]) return PLATFORM_COLORS[key];
  return { label: key.charAt(0).toUpperCase() + key.slice(1), color: '#6366f1' };
}
