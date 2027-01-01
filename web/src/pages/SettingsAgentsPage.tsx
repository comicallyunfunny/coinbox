import React, { useEffect, useState } from 'react';
import { ChevronDown, ChevronRight, GitBranch, Github, Loader2, Save, Trash2 } from 'lucide-react';
import { GithubConnectCard } from '../components/GithubConnectCard';
import { api } from '../lib/api';
import type { AgentJob, GameStatePayload, GithubAuthStatus, SetupStatus } from '../types';

interface SettingsAgentsPageProps {
  gameState: GameStatePayload;
  setup: SetupStatus;
  jobs: AgentJob[];
  onRefreshAll: () => Promise<void>;
  onToast: (msg: string, isError?: boolean) => void;
  onOpenConsole: () => void;
}

export function SettingsAgentsPage({
  gameState,
  setup,
  jobs,
  onRefreshAll,
  onToast,
  onOpenConsole,
}: SettingsAgentsPageProps) {
  const [cfgText, setCfgText] = useState('');
  const [showRawConfig, setShowRawConfig] = useState(false);
  const [customPrompt, setCustomPrompt] = useState('');
  const [schedEnabled, setSchedEnabled] = useState(Boolean(setup.scheduler?.enabled));
  const [confirmUnregister, setConfirmUnregister] = useState(false);
  const [ghStatus, setGhStatus] = useState<GithubAuthStatus | null>(setup.github || null);
  const [privateRepo, setPrivateRepo] = useState(true);
  const [gitBusy, setGitBusy] = useState(false);
  const [gitError, setGitError] = useState<{ message: string; needsAuth: boolean } | null>(null);
  const [ghRefreshNonce, setGhRefreshNonce] = useState(0);
  const [ghLoginTriggerNonce, setGhLoginTriggerNonce] = useState(0);

  useEffect(() => {
    setCfgText(JSON.stringify(gameState.config, null, 2));
  }, [gameState.config]);

  useEffect(() => {
    if (ghStatus?.connected || ghStatus?.inProgress) {
      setGitError(null);
    }
  }, [ghStatus?.connected, ghStatus?.inProgress]);

  const handleGitSetup = async (createGithubRepo: boolean) => {
    setGitBusy(true);
    setGitError(null);
    try {
      const res = await api<{
        ok: boolean;
        initializedGit?: boolean;
        createdRemote?: boolean;
        remoteUrl?: string;
        branch?: string;
      }>(`/api/games/${encodeURIComponent(gameState.game.id)}/git/setup`, {
        method: 'POST',
        body: JSON.stringify({ createGithubRepo, privateRepo }),
      });
      await onRefreshAll();
      if (res.createdRemote && res.remoteUrl) {
        onToast(`Published to GitHub: ${res.remoteUrl}`);
      } else if (res.initializedGit) {
        onToast(`Initialized local Git repo (${res.branch || 'main'}).`);
      } else {
        onToast('Git repository is ready.');
      }
    } catch (err: any) {
      const msg = String(err?.message || 'Git setup failed.');
      const needsAuth = /sign in|not logged in|auth|401/i.test(msg);
      setGitError({ message: msg, needsAuth });
      if (needsAuth) {
        setGhRefreshNonce((n) => n + 1);
      }
      onToast(msg, true);
    } finally {
      setGitBusy(false);
    }
  };

  const saveConfig = async () => {
    try {
      const parsed = JSON.parse(cfgText);
      await api(`/api/games/${encodeURIComponent(gameState.game.id)}/config`, {
        method: 'PUT',
        body: JSON.stringify({ config: parsed }),
      });
      await onRefreshAll();
      onToast('Saved game configuration.');
    } catch (err: any) {
      onToast(err.message, true);
    }
  };

  const toggleScheduler = async (next: boolean) => {
    setSchedEnabled(next);
    try {
      await api('/api/setup/scheduler', { method: 'POST', body: JSON.stringify({ enabled: next }) });
      await onRefreshAll();
      onToast(next ? 'Scheduler enabled.' : 'Scheduler paused.');
    } catch (err: any) {
      onToast(err.message, true);
    }
  };

  const spawnCustom = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!customPrompt.trim()) return;
    try {
      await api('/api/agents/run', {
        method: 'POST',
        body: JSON.stringify({
          gameId: gameState.game.id,
          title: `Custom Task · ${gameState.game.name}`,
          prompt: customPrompt.trim(),
        }),
      });
      setCustomPrompt('');
      onToast('Started task in Agent Console.');
      onOpenConsole();
    } catch (err: any) {
      onToast(err.message, true);
    }
  };

  const handleRemoveGame = async () => {
    try {
      await api(`/api/games/${encodeURIComponent(gameState.game.id)}`, { method: 'DELETE' });
      setConfirmUnregister(false);
      await onRefreshAll();
      onToast(`Removed ${gameState.game.name} from Coinbox (repository files untouched).`);
    } catch (err: any) {
      onToast(err.message, true);
    }
  };

  const git = gameState.git;

  return (
    <div className="space-y-6">
      {/* Git & GitHub Card */}
      <div className="crt-card space-y-4 rounded-xl p-5">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <h2 className="flex items-center gap-2 font-display text-sm font-semibold text-white">
              <GitBranch className="h-4 w-4 text-[#F5B700]" />
              Git &amp; GitHub
            </h2>
            <p className="mt-0.5 text-xs text-[#8E99AF]">
              {!git?.isGit
                ? 'No Git repo yet. Initialize locally or publish straight to GitHub in one click.'
                : !git.hasRemote
                ? `Local Git repo (${git.branch}) · no remote connected yet.`
                : `Connected · ${git.branch}${git.head ? `@${git.head}` : ''} · ${git.remote}`}
            </p>
          </div>
          {!git?.hasRemote && (
            <label className="inline-flex items-center gap-1.5 text-xs text-[#CBD5E1]">
              <input
                type="checkbox"
                checked={privateRepo}
                onChange={(e) => setPrivateRepo(e.target.checked)}
              />
              Private repo
            </label>
          )}
        </div>

        <div className="border-t border-[#1E2534] pt-4">
          <GithubConnectCard
            refreshNonce={ghRefreshNonce}
            triggerLoginNonce={ghLoginTriggerNonce}
            onStatusChanged={setGhStatus}
            onToast={onToast}
          />
        </div>

        {gitError && (
          <div className="flex flex-wrap items-center justify-between gap-2.5 rounded-lg border border-rose-500/35 bg-rose-500/10 px-3 py-2 text-xs text-rose-200">
            <span>{gitError.message}</span>
            {gitError.needsAuth && (
              <button
                type="button"
                onClick={() => setGhLoginTriggerNonce((n) => n + 1)}
                className="inline-flex shrink-0 items-center gap-1.5 rounded-md bg-[#F5B700] px-2.5 py-1 text-[11px] font-semibold text-[#0B0E14] hover:bg-[#FFCA28]"
              >
                <Github className="h-3 w-3" />
                Sign in to GitHub
              </button>
            )}
          </div>
        )}

        {!git?.hasRemote && (
          <div className="flex flex-wrap items-center gap-2.5 pt-1">
            {ghStatus?.connected ? (
              <button
                type="button"
                disabled={gitBusy}
                onClick={() => void handleGitSetup(true)}
                className="inline-flex items-center gap-1.5 rounded-lg bg-[#F5B700] px-3.5 py-2 text-xs font-semibold text-[#0B0E14] transition hover:bg-[#FFCA28] disabled:opacity-50"
              >
                {gitBusy && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                {git?.isGit ? 'Push to New GitHub Repo' : 'Initialize Git & Push to GitHub'}
              </button>
            ) : !ghStatus?.inProgress ? (
              <button
                type="button"
                onClick={() => setGhLoginTriggerNonce((n) => n + 1)}
                className="inline-flex items-center gap-1.5 rounded-lg border border-[#2B354A] bg-[#181E2B] px-3.5 py-2 text-xs font-semibold text-white transition hover:border-[#F5B700]/60"
              >
                <Github className="h-3.5 w-3.5" />
                Sign in to GitHub to Push
              </button>
            ) : null}
            {!git?.isGit && (
              <button
                type="button"
                disabled={gitBusy}
                onClick={() => void handleGitSetup(false)}
                className="inline-flex items-center gap-1.5 rounded-lg border border-[#2B354A] bg-[#181E2B] px-3.5 py-2 text-xs font-medium text-[#CBD5E1] transition hover:border-[#3E4C66] hover:text-white disabled:opacity-50"
              >
                {gitBusy && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                Initialize Local Git
              </button>
            )}
          </div>
        )}
      </div>

      <div className="grid grid-cols-1 gap-5 lg:grid-cols-2">
        <div className="crt-card rounded-xl p-5">
          <h2 className="font-display text-sm font-semibold text-white">Automation &amp; One-Off Tasks</h2>
          <label className="mt-3 flex items-center gap-2 text-xs text-[#CBD5E1]">
            <input
              type="checkbox"
              checked={schedEnabled}
              onChange={(e) => void toggleScheduler(e.target.checked)}
            />
            Enable scheduled runs and platform watchers
          </label>
          <form onSubmit={spawnCustom} className="mt-4 space-y-2.5">
            <label htmlFor="custom-task" className="sr-only">
              One-off task prompt
            </label>
            <textarea
              id="custom-task"
              rows={3}
              value={customPrompt}
              onChange={(e) => setCustomPrompt(e.target.value)}
              placeholder="Run a one-off task in this game's repository..."
              className="w-full rounded-lg border border-[#242C3D] bg-[#080B10] p-2.5 text-xs text-white placeholder-[#6B768C] focus:border-[#F5B700] focus:outline-none"
            />
            <button
              type="submit"
              className="rounded-lg bg-[#F5B700] px-3.5 py-2 text-xs font-semibold text-[#0B0E14] transition hover:bg-[#FFCA28]"
            >
              Run Task
            </button>
          </form>
        </div>

        <div className="crt-card rounded-xl p-5">
          <div className="mb-3 flex items-center justify-between">
            <h2 className="font-display text-sm font-semibold text-white">Recent Runs</h2>
            <button
              type="button"
              onClick={onOpenConsole}
              className="text-xs font-medium text-[#F5B700] hover:underline"
            >
              Open Console
            </button>
          </div>
          {jobs.length === 0 ? (
            <div className="text-xs text-[#6B768C]">No runs yet.</div>
          ) : (
            <div className="divide-y divide-[#1E2534]">
              {jobs.slice(0, 6).map((j) => (
                <div key={j.id} className="flex items-center justify-between gap-2 py-2.5 first:pt-0 last:pb-0 text-xs">
                  <span className="truncate text-[#E2E8F0]">{j.title}</span>
                  <span
                    className={`shrink-0 font-mono text-[11px] ${
                      j.status === 'running'
                        ? 'text-[#F5B700]'
                        : j.status === 'succeeded'
                        ? 'text-[#4ADE80]'
                        : 'text-rose-400'
                    }`}
                  >
                    {j.status}
                  </span>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>

      {/* Collapsible Advanced JSON Config */}
      <div className="crt-card rounded-xl p-5">
        <button
          type="button"
          onClick={() => setShowRawConfig((v) => !v)}
          className="flex w-full items-center justify-between gap-2 text-left"
        >
          <span className="inline-flex items-center gap-1.5 text-sm font-semibold text-white">
            {showRawConfig ? <ChevronDown className="h-4 w-4 text-[#8E99AF]" /> : <ChevronRight className="h-4 w-4 text-[#8E99AF]" />}
            Advanced: Edit config.json
          </span>
          <span className="font-mono text-[11px] text-[#8E99AF]">
            App key: <code className="text-[#CBD5E1]">{gameState.game.appKey}</code>
          </span>
        </button>

        {showRawConfig && (
          <div className="mt-4 space-y-3 border-t border-[#1E2534] pt-4">
            <textarea
              rows={16}
              value={cfgText}
              onChange={(e) => setCfgText(e.target.value)}
              className="w-full rounded-lg border border-[#242C3D] bg-[#080B10] p-3 font-mono text-xs text-[#E2E8F0] focus:border-[#F5B700] focus:outline-none"
            />
            <div className="flex justify-end">
              <button
                type="button"
                onClick={() => void saveConfig()}
                className="inline-flex items-center gap-1.5 rounded-lg bg-[#F5B700] px-3.5 py-1.5 text-xs font-semibold text-[#0B0E14] hover:bg-[#FFCA28]"
              >
                <Save className="h-3.5 w-3.5" /> Save Config
              </button>
            </div>
          </div>
        )}
      </div>

      {/* Destructive Action with Explicit Two-Step Confirmation */}
      <div className="rounded-xl border border-rose-500/30 bg-rose-500/5 p-5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h3 className="font-display text-sm font-semibold text-rose-200">Unregister {gameState.game.name}</h3>
            <p className="mt-0.5 text-xs text-[#8E99AF]">
              Removes this game from Coinbox without deleting any repository files.
            </p>
          </div>
          {confirmUnregister ? (
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => setConfirmUnregister(false)}
                className="rounded-lg border border-[#2B354A] bg-[#181E2B] px-3 py-1.5 text-xs font-medium text-[#CBD5E1] hover:text-white"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={() => void handleRemoveGame()}
                className="inline-flex items-center gap-1.5 rounded-lg bg-rose-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-rose-500"
              >
                <Trash2 className="h-3.5 w-3.5" /> Confirm Unregister
              </button>
            </div>
          ) : (
            <button
              type="button"
              onClick={() => setConfirmUnregister(true)}
              className="inline-flex items-center gap-1.5 rounded-lg border border-rose-500/40 bg-rose-500/12 px-3 py-1.5 text-xs font-medium text-rose-200 hover:bg-rose-500/20"
            >
              <Trash2 className="h-3.5 w-3.5" /> Unregister
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
