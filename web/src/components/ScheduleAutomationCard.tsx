import React, { useCallback, useEffect, useState } from 'react';
import { CalendarClock, Cloud, Github, Loader2, Play, Power, Server, Square, Trash2 } from 'lucide-react';
import { api } from '../lib/api';
import type {
  CiWorkflowStatus,
  CloudflareTriggerStatus,
  DaemonStatus,
  GameStatePayload,
  SetupStatus,
} from '../types';

interface ScheduleAutomationCardProps {
  gameState: GameStatePayload;
  setup: SetupStatus;
  onRefreshAll: () => Promise<void>;
  onToast: (msg: string, isError?: boolean) => void;
}

const SCHEDULE_PRESETS = [
  { id: '0 22 * * *', label: 'Daily at 10:00 PM' },
  { id: '0 2 * * *', label: 'Daily at 2:00 AM' },
  { id: '0 22 */2 * *', label: 'Every 2 days at 10:00 PM' },
  { id: 'custom', label: 'Custom cron…' },
];

const CI_CLI_OPTIONS = [
  { id: 'claude', label: 'Claude Code' },
  { id: 'codex', label: 'OpenAI Codex' },
  { id: 'gemini', label: 'Gemini CLI' },
  { id: 'opencode', label: 'OpenCode' },
];

const CF_CRON_OPTIONS = [
  { value: '0 */6 * * *', label: 'Every 6 hours' },
  { value: '0 */12 * * *', label: 'Every 12 hours' },
  { value: '0 0 * * *', label: 'Daily (UTC)' },
];

function formatNextRun(iso?: string | null): string {
  if (!iso) return 'Not scheduled';
  try {
    return new Date(iso).toLocaleString(undefined, {
      weekday: 'short',
      month: 'short',
      day: 'numeric',
      hour: 'numeric',
      minute: '2-digit',
    });
  } catch {
    return iso;
  }
}

export function ScheduleAutomationCard({
  gameState,
  setup,
  onRefreshAll,
  onToast,
}: ScheduleAutomationCardProps) {
  const gameId = gameState.game.id;
  const sched = gameState.config?.schedule || {};

  const initialCron = String(sched.cron || '0 22 * * *');
  const isPreset = SCHEDULE_PRESETS.some((p) => p.id !== 'custom' && p.id === initialCron);

  const initialMinEffort = Number(
    gameState.config?.runner?.minEffortMinutes ?? gameState.config?.guardrails?.minEffortMinutes ?? 15
  );

  const [enabled, setEnabled] = useState(Boolean(sched.enabled));
  const [preset, setPreset] = useState(isPreset ? initialCron : 'custom');
  const [customCron, setCustomCron] = useState(initialCron);
  const [minEffortMinutes, setMinEffortMinutes] = useState(
    Number.isFinite(initialMinEffort) ? initialMinEffort : 15
  );
  const [catchUpMissed, setCatchUpMissed] = useState(sched.catchUpMissed !== false);
  const [nextRunAt, setNextRunAt] = useState<string | null>(null);
  const [savingSched, setSavingSched] = useState(false);

  const [daemon, setDaemon] = useState<DaemonStatus | null>(setup.daemon || null);
  const [daemonBusy, setDaemonBusy] = useState(false);

  const [ciStatus, setCiStatus] = useState<CiWorkflowStatus | null>(null);
  const [ciCli, setCiCli] = useState('claude');
  const [ciBusy, setCiBusy] = useState(false);

  const [cfTrigger, setCfTrigger] = useState<CloudflareTriggerStatus | null>(null);
  const [cfCron, setCfCron] = useState('0 */6 * * *');
  const [cfMinPlays, setCfMinPlays] = useState(10);
  const [cfMaxDays, setCfMaxDays] = useState(5);
  const [cfBusy, setCfBusy] = useState(false);

  useEffect(() => {
    const c = String(gameState.config?.schedule?.cron || '0 22 * * *');
    const eff = Number(
      gameState.config?.runner?.minEffortMinutes ?? gameState.config?.guardrails?.minEffortMinutes ?? 15
    );
    setEnabled(Boolean(gameState.config?.schedule?.enabled));
    setCatchUpMissed(gameState.config?.schedule?.catchUpMissed !== false);
    setCustomCron(c);
    setMinEffortMinutes(Number.isFinite(eff) ? eff : 15);
    setPreset(SCHEDULE_PRESETS.some((p) => p.id !== 'custom' && p.id === c) ? c : 'custom');
  }, [gameId, gameState.config?.schedule, gameState.config?.runner?.minEffortMinutes, gameState.config?.guardrails?.minEffortMinutes]);

  const loadStatuses = useCallback(async () => {
    const [dRes, cRes, tRes] = await Promise.all([
      api<DaemonStatus>('/api/daemon/status').catch(() => null),
      api<CiWorkflowStatus>(`/api/games/${encodeURIComponent(gameId)}/ci/status`).catch(() => null),
      api<CloudflareTriggerStatus>(`/api/games/${encodeURIComponent(gameId)}/cloudflare/trigger`).catch(() => null),
    ]);
    if (dRes) setDaemon(dRes);
    if (cRes) {
      setCiStatus(cRes);
      setCiCli(cRes.effectiveCli || 'claude');
    }
    if (tRes) {
      setCfTrigger(tRes);
      setCfCron(tRes.trigger?.cron || '0 */6 * * *');
      setCfMinPlays(tRes.trigger?.minPlays ?? 10);
      setCfMaxDays(tRes.trigger?.maxDays ?? 5);
    }
  }, [gameId]);

  useEffect(() => {
    void loadStatuses();
  }, [loadStatuses]);

  const handleSaveSchedule = async () => {
    const cron = preset === 'custom' ? customCron.trim() : preset;
    if (!cron) {
      onToast('Enter a valid 5-field cron expression.', true);
      return;
    }
    setSavingSched(true);
    try {
      const res = await api<{
        ok: boolean;
        nextRunAt: string | null;
      }>(`/api/games/${encodeURIComponent(gameId)}/schedule`, {
        method: 'PUT',
        body: JSON.stringify({
          enabled,
          cron,
          timezone: sched.timezone || Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC',
          catchUpMissed,
          minEffortMinutes: Math.max(0, Math.min(120, Math.round(Number(minEffortMinutes) || 0))),
        }),
      });
      setNextRunAt(res.nextRunAt || null);
      await onRefreshAll();
      onToast(enabled ? 'Schedule & effort settings saved.' : 'Agent effort settings saved.');
    } catch (err: any) {
      onToast(err.message, true);
    } finally {
      setSavingSched(false);
    }
  };

  const handleDaemonAction = async (action: 'install' | 'uninstall' | 'start' | 'stop') => {
    setDaemonBusy(true);
    try {
      const res = await api<DaemonStatus>(`/api/daemon/${action}`, { method: 'POST' });
      setDaemon(res);
      await onRefreshAll();
      onToast(
        action === 'install'
          ? 'Background service installed and started.'
          : action === 'uninstall'
          ? 'Background service removed.'
          : action === 'start'
          ? 'Background service started.'
          : 'Background service stopped.'
      );
    } catch (err: any) {
      onToast(err.message, true);
    } finally {
      setDaemonBusy(false);
    }
  };

  const handleInstallCi = async () => {
    setCiBusy(true);
    try {
      const res = await api<{
        ok: boolean;
        syncedSecrets: string[];
        missingSecrets: string[];
        warnings: string[];
      }>(`/api/games/${encodeURIComponent(gameId)}/ci/install`, {
        method: 'POST',
        body: JSON.stringify({
          cliId: ciCli,
          enableSchedule: true,
          enableCloudflareDispatch: true,
          syncSecrets: true,
        }),
      });
      await loadStatuses();
      await onRefreshAll();
      const warn = res.warnings?.length ? ` (${res.warnings[0]})` : '';
      onToast(
        `Saved .github/workflows/coinbox-nightly.yml${
          res.syncedSecrets?.length ? ` · synced ${res.syncedSecrets.length} secret(s)` : ''
        }${warn}`
      );
    } catch (err: any) {
      onToast(err.message, true);
    } finally {
      setCiBusy(false);
    }
  };

  const handleRemoveCi = async () => {
    setCiBusy(true);
    try {
      await api(`/api/games/${encodeURIComponent(gameId)}/ci`, { method: 'DELETE' });
      await loadStatuses();
      onToast('Removed GitHub Actions workflow.');
    } catch (err: any) {
      onToast(err.message, true);
    } finally {
      setCiBusy(false);
    }
  };

  const handleConfigureCfTrigger = async (enable: boolean) => {
    setCfBusy(true);
    try {
      await api(`/api/games/${encodeURIComponent(gameId)}/cloudflare/trigger`, {
        method: 'POST',
        body: JSON.stringify({
          enabled: enable,
          cron: cfCron,
          minPlays: Math.max(1, Number(cfMinPlays || 10)),
          maxDays: Math.max(1, Number(cfMaxDays || 5)),
        }),
      });
      await loadStatuses();
      await onRefreshAll();
      onToast(enable ? 'Cloudflare event-driven trigger enabled.' : 'Cloudflare trigger disabled.');
    } catch (err: any) {
      onToast(err.message, true);
    } finally {
      setCfBusy(false);
    }
  };

  return (
    <div className="crt-card rounded-xl p-5">
      <div className="flex flex-wrap items-center justify-between gap-2 pb-4">
        <div>
          <h2 className="flex items-center gap-2 font-display text-sm font-semibold text-white">
            <CalendarClock className="h-4 w-4 text-[#F5B700]" />
            Automatic Scheduling
          </h2>
          <p className="mt-0.5 text-xs text-[#8E99AF]">
            Run autonomous passes with zero external server — locally in the background or via free GitHub Actions.
          </p>
        </div>
        {enabled && (
          <span className="rounded-full bg-[#22C55E]/15 px-2.5 py-0.5 font-mono text-[11px] font-medium text-[#4ADE80]">
            Next: {formatNextRun(nextRunAt || null)}
          </span>
        )}
      </div>

      {/* Section 1: Game Schedule */}
      <div className="space-y-3 border-t border-[#1E2534] py-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <label className="flex items-center gap-2 text-xs font-medium text-white">
            <input
              type="checkbox"
              checked={enabled}
              onChange={(e) => setEnabled(e.target.checked)}
              className="rounded border-[#2B354A] bg-[#080B10]"
            />
            Enable scheduled runs for {gameState.game.name}
          </label>
          <span className="font-mono text-[11px] text-[#6B768C]">
            TZ: {sched.timezone || 'UTC'}
          </span>
        </div>

        <div className="flex flex-wrap items-end gap-2.5">
          <div>
            <label className="mb-1 block text-[11px] text-[#8E99AF]">Cadence</label>
            <select
              value={preset}
              onChange={(e) => {
                setPreset(e.target.value);
                if (e.target.value !== 'custom') setCustomCron(e.target.value);
              }}
              className="rounded-lg border border-[#242C3D] bg-[#080B10] px-2.5 py-1.5 text-xs text-white focus:border-[#F5B700] focus:outline-none"
            >
              {SCHEDULE_PRESETS.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.label}
                </option>
              ))}
            </select>
          </div>

          {preset === 'custom' && (
            <div>
              <label className="mb-1 block text-[11px] text-[#8E99AF]">Cron expression</label>
              <input
                value={customCron}
                onChange={(e) => setCustomCron(e.target.value)}
                placeholder="0 22 * * *"
                className="w-36 rounded-lg border border-[#242C3D] bg-[#080B10] px-2.5 py-1.5 font-mono text-xs text-white focus:border-[#F5B700] focus:outline-none"
              />
            </div>
          )}

          <div>
            <label className="mb-1 block text-[11px] text-[#8E99AF]">Min effort (min)</label>
            <input
              type="number"
              min={0}
              max={120}
              step={1}
              value={minEffortMinutes}
              onChange={(e) => setMinEffortMinutes(e.target.value === '' ? 0 : Math.max(0, Math.min(120, Number(e.target.value))))}
              className="w-20 rounded-lg border border-[#242C3D] bg-[#080B10] px-2.5 py-1.5 font-mono text-xs text-white focus:border-[#F5B700] focus:outline-none"
            />
          </div>

          <button
            type="button"
            disabled={savingSched}
            onClick={() => void handleSaveSchedule()}
            className="inline-flex items-center gap-1.5 rounded-lg bg-[#F5B700] px-3 py-1.5 text-xs font-semibold text-[#0B0E14] transition hover:bg-[#FFCA28] disabled:opacity-50"
          >
            {savingSched && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
            Save Settings
          </button>
        </div>

        <p className="text-[11px] text-[#6B768C]">
          Applies to both manual and scheduled runs. Set <code className="font-mono text-[#94A3B8]">0</code> for no minimum time floor (default <code className="font-mono text-[#94A3B8]">15</code> min).
        </p>

        <label className="flex items-center gap-2 text-xs text-[#94A3B8]">
          <input
            type="checkbox"
            checked={catchUpMissed}
            onChange={(e) => setCatchUpMissed(e.target.checked)}
            className="rounded border-[#2B354A] bg-[#080B10]"
          />
          Catch up missed runs automatically when this computer wakes from sleep
        </label>
      </div>

      {/* Section 2: Local Background Service */}
      <div className="flex flex-wrap items-center justify-between gap-3 border-t border-[#1E2534] py-4">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <Server className="h-3.5 w-3.5 text-[#CBD5E1]" />
            <span className="text-xs font-semibold text-white">Local Background Service</span>
            <span
              className={`rounded-full px-2 py-0.5 text-[10px] font-medium ${
                daemon?.running
                  ? 'bg-[#22C55E]/15 text-[#4ADE80]'
                  : daemon?.installed
                  ? 'bg-[#F5B700]/15 text-[#F5B700]'
                  : 'bg-[#1D2433] text-[#8E99AF]'
              }`}
            >
              {daemon?.running ? 'Running' : daemon?.installed ? 'Stopped' : 'Not installed'}
            </span>
          </div>
          <p className="mt-0.5 text-[11px] text-[#8E99AF]">
            {daemon?.detail || 'Keeps Coinbox running across terminal closes and reboots (all CLIs & portals).'}
          </p>
        </div>

        <div className="flex shrink-0 flex-wrap items-center gap-2">
          {daemon?.installed ? (
            <>
              {daemon.running ? (
                <button
                  type="button"
                  disabled={daemonBusy}
                  onClick={() => void handleDaemonAction('stop')}
                  className="inline-flex items-center gap-1 rounded-lg border border-[#2B354A] bg-[#181E2B] px-2.5 py-1.5 text-xs font-medium text-[#CBD5E1] hover:text-white disabled:opacity-50"
                >
                  <Square className="h-3 w-3" /> Stop
                </button>
              ) : (
                <button
                  type="button"
                  disabled={daemonBusy}
                  onClick={() => void handleDaemonAction('start')}
                  className="inline-flex items-center gap-1 rounded-lg bg-[#22C55E] px-2.5 py-1.5 text-xs font-semibold text-[#0B0E14] hover:bg-[#4ADE80] disabled:opacity-50"
                >
                  <Play className="h-3 w-3" /> Start
                </button>
              )}
              <button
                type="button"
                disabled={daemonBusy}
                onClick={() => void handleDaemonAction('uninstall')}
                className="inline-flex items-center gap-1 rounded-lg border border-rose-500/35 bg-rose-500/10 px-2.5 py-1.5 text-xs font-medium text-rose-300 hover:bg-rose-500/20 disabled:opacity-50"
              >
                <Trash2 className="h-3 w-3" /> Uninstall
              </button>
            </>
          ) : (
            <button
              type="button"
              disabled={daemonBusy || daemon?.supported === false}
              onClick={() => void handleDaemonAction('install')}
              className="inline-flex items-center gap-1.5 rounded-lg border border-[#2B354A] bg-[#181E2B] px-3 py-1.5 text-xs font-semibold text-white transition hover:border-[#F5B700]/60 disabled:opacity-50"
            >
              {daemonBusy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Power className="h-3.5 w-3.5 text-[#F5B700]" />}
              Install Background Service
            </button>
          )}
        </div>
      </div>

      {/* Section 3: Run While Laptop Is Off (Free GitHub Actions) */}
      <div className="space-y-3 border-t border-[#1E2534] pt-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <Github className="h-3.5 w-3.5 text-[#CBD5E1]" />
              <span className="text-xs font-semibold text-white">Run While Laptop Is Off (GitHub Actions)</span>
              <span
                className={`rounded-full px-2 py-0.5 text-[10px] font-medium ${
                  ciStatus?.installed ? 'bg-[#22C55E]/15 text-[#4ADE80]' : 'bg-[#1D2433] text-[#8E99AF]'
                }`}
              >
                {ciStatus?.installed ? 'Workflow active' : 'Free · 2,000 min/mo'}
              </span>
            </div>
            <p className="mt-0.5 text-[11px] text-[#8E99AF]">
              Generates <code className="font-mono text-[#CBD5E1]">.github/workflows/coinbox-nightly.yml</code> and pushes BYOK secrets via <code className="font-mono text-[#CBD5E1]">gh</code>.
              {ciStatus && !ciStatus.cliSupportedInCi && (
                <span className="text-[#FDE68A]">
                  {' '}Local CLI <code className="font-mono">{ciStatus.defaultCli}</code> requires the local background service; pick an API-key CLI for CI.
                </span>
              )}
            </p>
          </div>

          <div className="flex shrink-0 flex-wrap items-center gap-2">
            <select
              value={ciCli}
              onChange={(e) => setCiCli(e.target.value)}
              className="rounded-lg border border-[#242C3D] bg-[#080B10] px-2 py-1.5 text-xs text-white focus:border-[#F5B700] focus:outline-none"
            >
              {CI_CLI_OPTIONS.map((o) => (
                <option key={o.id} value={o.id}>
                  {o.label}
                </option>
              ))}
            </select>
            <button
              type="button"
              disabled={ciBusy}
              onClick={() => void handleInstallCi()}
              className="inline-flex items-center gap-1.5 rounded-lg border border-[#2B354A] bg-[#181E2B] px-3 py-1.5 text-xs font-semibold text-white transition hover:border-[#F5B700]/60 disabled:opacity-50"
            >
              {ciBusy && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
              {ciStatus?.installed ? 'Update Workflow' : 'Setup Nightly Workflow'}
            </button>
            {ciStatus?.installed && (
              <button
                type="button"
                disabled={ciBusy}
                onClick={() => void handleRemoveCi()}
                className="rounded-lg border border-rose-500/35 bg-rose-500/10 px-2.5 py-1.5 text-xs font-medium text-rose-300 hover:bg-rose-500/20 disabled:opacity-50"
              >
                Remove
              </button>
            )}
          </div>
        </div>

        {/* Sub-row: Cloudflare Event-Driven Trigger */}
        {cfTrigger?.workerConfigured && (
          <div className="flex flex-wrap items-center justify-between gap-3 border-t border-[#1E2534]/70 pt-3">
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-2">
                <Cloud className="h-3.5 w-3.5 text-[#F5B700]" />
                <span className="text-xs font-medium text-white">Cloudflare Event-Driven Trigger</span>
                <span
                  className={`rounded-full px-2 py-0.5 text-[10px] font-medium ${
                    cfTrigger.trigger?.enabled ? 'bg-[#22C55E]/15 text-[#4ADE80]' : 'bg-[#1D2433] text-[#8E99AF]'
                  }`}
                >
                  {cfTrigger.trigger?.enabled ? 'Enabled' : 'Off'}
                </span>
              </div>
              <p className="mt-0.5 text-[11px] text-[#8E99AF]">
                Only dispatches GitHub Actions once D1 records enough new plays — zero wasted CI minutes.
                {cfTrigger.live && (
                  <span className="ml-1 font-mono text-[#CBD5E1]">
                    ({cfTrigger.live.playsSinceLastDispatch} plays since last trigger)
                  </span>
                )}
              </p>
            </div>

            <div className="flex shrink-0 flex-wrap items-center gap-2 text-xs">
              <label className="inline-flex items-center gap-1 text-[11px] text-[#94A3B8]">
                Min plays
                <input
                  type="number"
                  min={1}
                  value={cfMinPlays}
                  onChange={(e) => setCfMinPlays(Number(e.target.value) || 1)}
                  className="w-14 rounded-md border border-[#242C3D] bg-[#080B10] px-1.5 py-1 font-mono text-xs text-white"
                />
              </label>
              <label className="inline-flex items-center gap-1 text-[11px] text-[#94A3B8]">
                Max days
                <input
                  type="number"
                  min={1}
                  value={cfMaxDays}
                  onChange={(e) => setCfMaxDays(Number(e.target.value) || 1)}
                  className="w-12 rounded-md border border-[#242C3D] bg-[#080B10] px-1.5 py-1 font-mono text-xs text-white"
                />
              </label>
              <select
                value={cfCron}
                onChange={(e) => setCfCron(e.target.value)}
                className="rounded-md border border-[#242C3D] bg-[#080B10] px-2 py-1 text-xs text-white"
              >
                {CF_CRON_OPTIONS.map((o) => (
                  <option key={o.value} value={o.value}>
                    {o.label}
                  </option>
                ))}
              </select>
              <button
                type="button"
                disabled={cfBusy}
                onClick={() => void handleConfigureCfTrigger(!cfTrigger.trigger?.enabled)}
                className="inline-flex items-center gap-1 rounded-lg bg-[#181E2B] px-3 py-1.5 text-xs font-semibold text-white ring-1 ring-[#2B354A] transition hover:ring-[#F5B700]/60 disabled:opacity-50"
              >
                {cfBusy && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                {cfTrigger.trigger?.enabled ? 'Disable Trigger' : 'Enable Trigger'}
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
