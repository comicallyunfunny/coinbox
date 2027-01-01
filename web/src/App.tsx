import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Loader2 } from 'lucide-react';
import { Sidebar } from './components/Sidebar';
import { SubagentDrawer } from './components/SubagentDrawer';
import { Topbar } from './components/Topbar';
import { api } from './lib/api';
import { DailyPlayersPage } from './pages/DailyPlayersPage';
import { ExperimentsPage } from './pages/ExperimentsPage';
import { HistoryPage } from './pages/HistoryPage';
import { InboxPage } from './pages/InboxPage';
import { MetricsPage } from './pages/MetricsPage';
import { PlatformsPage } from './pages/PlatformsPage';
import { ReplaysPage } from './pages/ReplaysPage';
import { SettingsAgentsPage } from './pages/SettingsAgentsPage';
import { SetupWizardPage } from './pages/SetupWizardPage';
import type { AgentJob, AgentStatus, GameEntry, GameStatePayload, PageId, SetupStatus } from './types';

export function App() {
  const [page, setPage] = useState<PageId>('inbox');
  const [setup, setSetup] = useState<SetupStatus | null>(null);
  const [games, setGames] = useState<GameEntry[]>([]);
  const [activeGameId, setActiveGameId] = useState<string | null>(null);
  const [gameState, setGameState] = useState<GameStatePayload | null>(null);
  const [agentStatus, setAgentStatus] = useState<AgentStatus | null>(null);
  const [jobs, setJobs] = useState<AgentJob[]>([]);
  const [liveLogs, setLiveLogs] = useState<Record<string, Array<{ ts: string; stream: string; line: string }>>>({});
  const [consoleOpen, setConsoleOpen] = useState(false);
  const [setupStepRequest, setSetupStepRequest] = useState<{ step: 1 | 2 | 3 | 4; nonce: number } | null>(null);
  const [toast, setToast] = useState<{ msg: string; isError: boolean } | null>(null);
  const [syncing, setSyncing] = useState(false);
  const [pushing, setPushing] = useState(false);
  const [workspaceLoading, setWorkspaceLoading] = useState(true);
  const [workspaceError, setWorkspaceError] = useState<string | null>(null);

  const agentFetchInFlightRef = useRef(false);
  const wasAgentActiveRef = useRef<{ gameId: string | null; active: boolean }>({
    gameId: null,
    active: false,
  });
  const syncInFlightRef = useRef(false);
  const lastGitSyncAtRef = useRef(0);
  const lastStateFetchAtRef = useRef(0);
  const sseConnectedOnceRef = useRef(false);
  const activeGameIdRef = useRef<string | null>(null);
  const gameStateRef = useRef<GameStatePayload | null>(null);
  const initialCleanSyncDoneRef = useRef<string | null>(null);

  useEffect(() => {
    activeGameIdRef.current = activeGameId;
  }, [activeGameId]);

  useEffect(() => {
    gameStateRef.current = gameState;
  }, [gameState]);

  const showToast = useCallback((msg: string, isError = false) => {
    setToast({ msg, isError });
    window.setTimeout(() => setToast(null), isError ? 6500 : 4200);
  }, []);

  const refreshActiveGame = useCallback(async (overrideGameId?: string) => {
    const targetId = overrideGameId || activeGameIdRef.current;
    if (!targetId) return;
    const [st, ast, jobsRes] = await Promise.all([
      api<GameStatePayload>(`/api/games/${encodeURIComponent(targetId)}/state`),
      api<AgentStatus>(`/api/agents/status/${encodeURIComponent(targetId)}`),
      api<{ jobs: AgentJob[] }>('/api/agents/jobs'),
    ]);
    if (activeGameIdRef.current && activeGameIdRef.current !== targetId) return;
    lastStateFetchAtRef.current = Date.now();
    wasAgentActiveRef.current = { gameId: targetId, active: Boolean(ast?.active) };
    setGameState(st);
    setAgentStatus(ast);
    setJobs(jobsRes.jobs || []);
  }, []);

  const autoSyncIfClean = useCallback(
    async (gameId: string, silent = true) => {
      const st = gameStateRef.current;
      if (
        !gameId ||
        !st ||
        st.game.id !== gameId ||
        !st.git?.hasRemote ||
        (st.git.dirty && !st.git.inboxOnlyDirty) ||
        syncInFlightRef.current
      ) {
        return;
      }
      syncInFlightRef.current = true;
      const prevHead = st.git.head || '';
      try {
        const res = await api<{ output?: string }>(`/api/games/${encodeURIComponent(gameId)}/git/sync`, {
          method: 'POST',
        });
        lastGitSyncAtRef.current = Date.now();
        const out = String(res?.output || '').trim();
        const changed = out !== '' && !/^already up to date\.?$/i.test(out);
        if (changed) {
          await refreshActiveGame(gameId);
          const nextHead = gameStateRef.current?.git?.head || '';
          if (nextHead !== prevHead || !silent) {
            showToast('Synced latest updates from remote.');
          }
        }
      } catch (err: any) {
        if (!silent) showToast(err.message, true);
      } finally {
        syncInFlightRef.current = false;
      }
    },
    [refreshActiveGame, showToast]
  );

  const loadAgentStatus = useCallback(
    async (gameId: string, { force = false, silent = true } = {}) => {
      if (!gameId) return;
      if (agentFetchInFlightRef.current && !force) return;
      agentFetchInFlightRef.current = true;
      try {
        const res = await api<AgentStatus>(
          `/api/agents/status/${encodeURIComponent(gameId)}${force ? '?refresh=1' : ''}`
        );
        if (activeGameIdRef.current && activeGameIdRef.current !== gameId) return;
        const justFinished =
          wasAgentActiveRef.current.gameId === gameId &&
          wasAgentActiveRef.current.active &&
          !res.active;
        wasAgentActiveRef.current = { gameId, active: Boolean(res.active) };
        setAgentStatus(res);
        if (justFinished) {
          await autoSyncIfClean(gameId, true);
          await refreshActiveGame(gameId);
          showToast('Agent run finished — synced latest inbox & history.');
        }
      } catch (err: any) {
        if (!silent) showToast(err.message, true);
      } finally {
        agentFetchInFlightRef.current = false;
      }
    },
    [autoSyncIfClean, refreshActiveGame, showToast]
  );

  const loadWorkspace = useCallback(async (selectId?: string) => {
    setWorkspaceError(null);
    try {
      const [setupRes, gamesRes, jobsRes] = await Promise.all([
        api<SetupStatus>('/api/setup/status'),
        api<{ games: GameEntry[]; activeGameId: string | null }>('/api/games'),
        api<{ jobs: AgentJob[] }>('/api/agents/jobs'),
      ]);
      setSetup(setupRes);
      setGames(gamesRes.games || []);
      setJobs(jobsRes.jobs || []);
      const targetId = selectId || gamesRes.activeGameId || gamesRes.games?.[0]?.id || null;
      if (wasAgentActiveRef.current.gameId !== targetId) {
        wasAgentActiveRef.current = { gameId: targetId, active: false };
      }
      setActiveGameId(targetId);
      activeGameIdRef.current = targetId;
      if (!targetId) {
        setGameState(null);
        setAgentStatus(null);
        setPage('setup');
        return;
      }
      const [st, ast] = await Promise.all([
        api<GameStatePayload>(`/api/games/${encodeURIComponent(targetId)}/state`),
        api<AgentStatus>(`/api/agents/status/${encodeURIComponent(targetId)}`),
      ]);
      lastStateFetchAtRef.current = Date.now();
      wasAgentActiveRef.current = { gameId: targetId, active: Boolean(ast?.active) };
      setGameState(st);
      gameStateRef.current = st;
      setAgentStatus(ast);
    } catch (err: any) {
      setWorkspaceError(err?.message || 'Failed to connect to Coinbox server.');
      throw err;
    } finally {
      setWorkspaceLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadWorkspace().catch((err) => showToast(err.message, true));
  }, [loadWorkspace, showToast]);

  // Run one non-blocking clean git auto-sync after initial game load
  useEffect(() => {
    if (!activeGameId || !gameState || gameState.game.id !== activeGameId) return;
    if (initialCleanSyncDoneRef.current === activeGameId) return;
    initialCleanSyncDoneRef.current = activeGameId;
    void autoSyncIfClean(activeGameId, true);
  }, [activeGameId, gameState, autoSyncIfClean]);

  // Adaptive status polling: 4s when active, 12s when idle, paused when hidden
  useEffect(() => {
    if (!activeGameId) return;
    const intervalMs = agentStatus?.active ? 4000 : 12000;
    const id = window.setInterval(() => {
      if (document.visibilityState !== 'visible') return;
      void loadAgentStatus(activeGameId, { silent: true });
    }, intervalMs);
    return () => window.clearInterval(id);
  }, [activeGameId, agentStatus?.active, loadAgentStatus]);

  // Immediate refresh when tab regains focus/visibility
  useEffect(() => {
    const onVis = () => {
      if (document.visibilityState !== 'visible') return;
      const gid = activeGameIdRef.current;
      if (!gid) return;
      void loadAgentStatus(gid, { silent: true });
      if (Date.now() - lastStateFetchAtRef.current > 60_000) {
        void refreshActiveGame(gid).catch(() => {});
      }
      if (Date.now() - lastGitSyncAtRef.current > 5 * 60_000) {
        void autoSyncIfClean(gid, true);
      }
    };
    document.addEventListener('visibilitychange', onVis);
    return () => document.removeEventListener('visibilitychange', onVis);
  }, [loadAgentStatus, refreshActiveGame, autoSyncIfClean]);

  // SSE live updates + reconnect resync
  useEffect(() => {
    const es = new EventSource('/api/agents/stream');
    es.addEventListener('connected', () => {
      if (sseConnectedOnceRef.current) {
        const gid = activeGameIdRef.current;
        if (gid) {
          void refreshActiveGame(gid).catch(() => {});
          void loadAgentStatus(gid, { force: true, silent: true });
        }
        void api<{ jobs: AgentJob[] }>('/api/agents/jobs')
          .then((res) => setJobs(res.jobs || []))
          .catch(() => {});
      }
      sseConnectedOnceRef.current = true;
    });
    es.addEventListener('job:update', (ev) => {
      try {
        const job = JSON.parse((ev as MessageEvent).data) as AgentJob;
        setJobs((prev) => {
          const rest = prev.filter((j) => j.id !== job.id);
          return [job, ...rest];
        });
        const isTerminal =
          job.status === 'succeeded' || job.status === 'failed' || job.status === 'cancelled';
        const isOnboarding =
          job.kind === 'cloudflare_setup' ||
          job.kind === 'onboard_game' ||
          job.kind === 'bootstrap_game';
        if (isTerminal) {
          if (isOnboarding) {
            void loadWorkspace(activeGameIdRef.current || undefined).catch(() => {});
          } else if (job.gameId === activeGameIdRef.current) {
            void refreshActiveGame(job.gameId).catch(() => {});
            void loadAgentStatus(job.gameId, { force: true, silent: true });
          }
        } else if (job.gameId === activeGameIdRef.current) {
          void loadAgentStatus(job.gameId, { force: true, silent: true });
        }
      } catch {}
    });
    es.addEventListener('job:log', (ev) => {
      try {
        const payload = JSON.parse((ev as MessageEvent).data);
        setLiveLogs((prev) => ({
          ...prev,
          [payload.jobId]: [...(prev[payload.jobId] || []), payload.entry].slice(-200),
        }));
      } catch {}
    });
    es.addEventListener('platform:watch', (ev) => {
      try {
        const payload = JSON.parse((ev as MessageEvent).data);
        if (payload?.gameId && payload.gameId === activeGameIdRef.current) {
          void refreshActiveGame(payload.gameId).catch(() => {});
        }
      } catch {}
    });
    return () => es.close();
  }, [loadWorkspace, refreshActiveGame, loadAgentStatus]);

  const handleSelectGame = async (id: string) => {
    try {
      await api(`/api/games/${encodeURIComponent(id)}/select`, { method: 'POST' });
      await loadWorkspace(id);
      if (page === 'setup') setPage('inbox');
    } catch (err: any) {
      showToast(err.message, true);
    }
  };

  const handleSync = async () => {
    if (!activeGameId || syncing || pushing) return;
    setSyncing(true);
    try {
      const res = await api<{ output: string }>(`/api/games/${encodeURIComponent(activeGameId)}/git/sync`, { method: 'POST' });
      lastGitSyncAtRef.current = Date.now();
      await refreshActiveGame(activeGameId);
      showToast(res.output || 'Synced!');
    } catch (err: any) {
      showToast(err.message, true);
    } finally {
      setSyncing(false);
    }
  };

  const handlePush = async () => {
    if (!activeGameId || pushing || syncing) return;
    setPushing(true);
    try {
      const res = await api<{ output: string }>(`/api/games/${encodeURIComponent(activeGameId)}/git/push-inbox`, { method: 'POST' });
      await refreshActiveGame(activeGameId);
      showToast(res.output || 'Inbox pushed!');
    } catch (err: any) {
      showToast(err.message, true);
    } finally {
      setPushing(false);
    }
  };

  const handleRunAgent = async (dryRun: boolean) => {
    if (!activeGameId) return;
    try {
      await api('/api/agents/run', {
        method: 'POST',
        body: JSON.stringify({ gameId: activeGameId, dryRun }),
      });
      showToast(dryRun ? 'Started read-only run — no files will be edited.' : 'Started agent run.');
      setConsoleOpen(true);
      void loadAgentStatus(activeGameId, { force: true, silent: true });
    } catch (err: any) {
      showToast(err.message, true);
    }
  };

  const handleCancelJob = async (jobId: string) => {
    try {
      await api(`/api/agents/jobs/${encodeURIComponent(jobId)}/cancel`, { method: 'POST' });
      showToast('Stopping agent run...');
      if (activeGameId) {
        void loadAgentStatus(activeGameId, { force: true, silent: true });
      }
    } catch (err: any) {
      showToast(err.message, true);
    }
  };

  const unreadCount = (gameState?.inbox?.alerts || []).filter((a) => !a.acknowledged).length;
  const activeJobsCount = jobs.filter((j) => j.status === 'running').length;

  if (workspaceLoading && !setup && !gameState) {
    return (
      <div className="flex h-screen flex-col items-center justify-center bg-[#0B0E14] px-6 text-[#F3F5F9]">
        <img
          src="/coinbox-wordmark.png"
          alt="Coinbox"
          className="h-10 w-auto select-none"
        />
        <div className="mt-6 flex items-center gap-2.5 text-sm font-medium text-[#CBD5E1]">
          <Loader2 className="h-4 w-4 animate-spin text-[#F5B700]" />
          <span>Loading your workspace…</span>
        </div>
        <p className="mt-1.5 text-xs text-[#6B768C]">
          Syncing agents, telemetry, and game history
        </p>
      </div>
    );
  }

  if (!workspaceLoading && workspaceError && !setup && !gameState) {
    return (
      <div className="flex h-screen flex-col items-center justify-center bg-[#0B0E14] px-6 text-center text-[#F3F5F9]">
        <img
          src="/coinbox-wordmark.png"
          alt="Coinbox"
          className="h-10 w-auto select-none"
        />
        <div className="mt-6 text-sm font-semibold text-white">Couldn’t connect to Coinbox</div>
        <p className="mt-1.5 max-w-sm text-xs text-[#8E99AF]">{workspaceError}</p>
        <button
          type="button"
          onClick={() => {
            setWorkspaceLoading(true);
            void loadWorkspace().catch((err) => showToast(err.message, true));
          }}
          className="mt-5 rounded-lg bg-[#F5B700] px-4 py-2 text-xs font-semibold text-[#0B0E14] transition hover:bg-[#FFCA28]"
        >
          Retry
        </button>
      </div>
    );
  }

  return (
    <div className="flex h-screen overflow-hidden bg-[#0B0E14] text-[#F3F5F9]">
      <Sidebar
        page={page}
        onSelectPage={(nextPage) => {
          if (nextPage === 'setup') setSetupStepRequest(null);
          setPage(nextPage);
          if (
            activeGameId &&
            (nextPage === 'metrics' || nextPage === 'inbox' || nextPage === 'history')
          ) {
            void refreshActiveGame(activeGameId).catch(() => {});
          }
        }}
        games={games}
        activeGameId={activeGameId}
        onSelectGame={(id) => void handleSelectGame(id)}
        onOpenAddGame={() => {
          setSetupStepRequest({ step: 4, nonce: Date.now() });
          setPage('setup');
        }}
        setup={setup}
        activeJobsCount={activeJobsCount}
        agentActive={Boolean(agentStatus?.active)}
        onOpenConsole={() => setConsoleOpen(true)}
        unreadCount={unreadCount}
      />

      <div className="flex min-w-0 flex-1 flex-col overflow-hidden">
        <Topbar
          gameState={gameState}
          onSync={() => void handleSync()}
          onPush={() => void handlePush()}
          syncing={syncing}
          pushing={pushing}
          onOpenGitSetup={() => setPage('settings')}
          onRunAgent={(d) => void handleRunAgent(d)}
          running={Boolean(agentStatus?.active)}
        />

        <main className="flex-1 overflow-y-auto px-6 py-6 lg:px-8 lg:py-7">
          <div className="mx-auto max-w-6xl">
          {page === 'setup' && setup && (
            <SetupWizardPage
              setup={setup}
              jobs={jobs}
              requestedStep={setupStepRequest}
              onRefreshAll={async (selId) => {
                await loadWorkspace(selId);
              }}
              onFinishSetup={() => setPage('inbox')}
              onToast={showToast}
              onOpenConsole={() => setConsoleOpen(true)}
            />
          )}

          {page !== 'setup' && !gameState && (
            workspaceLoading || activeGameId ? (
              <div className="flex items-center justify-center gap-2.5 py-20 text-sm text-[#8E99AF]">
                <Loader2 className="h-4 w-4 animate-spin text-[#F5B700]" />
                <span>Loading game workspace…</span>
              </div>
            ) : (
              <div className="crt-card rounded-xl p-8 text-center text-sm text-[#8E99AF]">
                Add a game in{' '}
                <button onClick={() => setPage('setup')} className="font-semibold text-[#F5B700] hover:underline">
                  Setup
                </button>{' '}
                to get started.
              </div>
            )
          )}

          {page === 'inbox' && gameState && (
            <InboxPage
              gameState={gameState}
              agentStatus={agentStatus}
              onRefresh={() => refreshActiveGame()}
              onRefreshAgentStatus={() =>
                activeGameId ? loadAgentStatus(activeGameId, { force: true, silent: false }) : Promise.resolve()
              }
              onCancelJob={handleCancelJob}
              onToast={showToast}
              onOpenConsole={() => setConsoleOpen(true)}
            />
          )}
          {page === 'metrics' && gameState && (
            <MetricsPage
              gameState={gameState}
              onRefresh={() => refreshActiveGame()}
              onToast={showToast}
            />
          )}
          {page === 'players' && gameState && <DailyPlayersPage gameId={gameState.game.id} />}
          {page === 'history' && gameState && <HistoryPage gameState={gameState} onToast={showToast} />}
          {page === 'platforms' && gameState && (
            <PlatformsPage
              gameId={gameState.game.id}
              onToast={showToast}
              onOpenConsole={() => setConsoleOpen(true)}
              onGameStateChanged={() => void refreshActiveGame()}
            />
          )}
          {page === 'experiments' && gameState && <ExperimentsPage gameId={gameState.game.id} onToast={showToast} />}
          {page === 'replays' && gameState && <ReplaysPage gameId={gameState.game.id} onToast={showToast} />}
          {page === 'settings' && gameState && setup && (
            <SettingsAgentsPage
              gameState={gameState}
              setup={setup}
              jobs={jobs.filter((j) => j.gameId === gameState.game.id)}
              onRefreshAll={() => loadWorkspace(gameState.game.id)}
              onToast={showToast}
              onOpenConsole={() => setConsoleOpen(true)}
            />
          )}
          </div>
        </main>
      </div>

      <SubagentDrawer
        open={consoleOpen}
        onClose={() => setConsoleOpen(false)}
        jobs={jobs}
        onRefreshJobs={() => void refreshActiveGame()}
        liveLogs={liveLogs}
      />

      {toast && (
        <div
          className={`fixed bottom-5 right-5 z-[70] flex max-w-md items-center gap-2.5 rounded-xl border px-4 py-2.5 text-xs font-medium shadow-2xl ${
            toast.isError
              ? 'border-rose-500/60 bg-rose-950/95 text-rose-200'
              : 'border-[#F5B700]/60 bg-[#12161F] text-[#F3F5F9]'
          }`}
        >
          <span
            className={`h-2 w-2 shrink-0 rounded-full ${
              toast.isError ? 'bg-rose-400' : 'bg-[#F5B700]'
            }`}
          />
          <span>{toast.msg}</span>
        </div>
      )}
    </div>
  );
}
