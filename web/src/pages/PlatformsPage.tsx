import React, { useCallback, useEffect, useState } from 'react';
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  ExternalLink,
  KeyRound,
  Loader2,
  Plus,
  RefreshCw,
  Settings2,
  X,
} from 'lucide-react';
import { api } from '../lib/api';
import type { PlatformItem, PlatformPhaseState, PlatformWatchState, PlaygamaApplicationItem } from '../types';

interface PlatformAuthSession {
  key: string;
  gameId: string;
  platformId: string;
  platformName: string;
  mode: 'oauth' | 'browser';
  status: 'starting' | 'waiting_browser' | 'waiting_user' | 'connected' | 'cancelled' | 'error';
  authUrl: string | null;
  portalUrl: string | null;
  googleSignInDetected?: boolean;
  authHint?: string | null;
  helpUrl?: string | null;
  helpLabel?: string | null;
  message: string;
  error: string | null;
  updatedAt: string;
}

const DEFAULT_PHASE_LABELS: Record<string, string> = {
  archive_qa: 'Archive QA',
  qualification: 'Qualification',
  moderation: 'Moderation',
  catalog_live: 'Live',
  submitted: 'Submitted',
  in_review: 'In Review',
  live: 'Live',
};

function formatReviewLabel(reviewType: string): string {
  const rt = String(reviewType || '').toUpperCase();
  if (rt === 'MULTI_PHASE') return 'Multi-phase review';
  if (rt === 'MANUAL') return 'Manual review';
  if (rt === 'DIRECT' || rt === 'NONE') return 'Direct publish';
  return reviewType || 'Custom';
}

function formatCheckedAgo(iso?: string | null): string {
  if (!iso) return '';
  const ms = Date.now() - Date.parse(iso);
  if (!Number.isFinite(ms) || ms < 0) return 'just now';
  const sec = Math.floor(ms / 1000);
  if (sec < 60) return `${sec}s ago`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}m ago`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr}h ago`;
  return `${Math.floor(hr / 24)}d ago`;
}

function getWatchBadge(status?: PlatformWatchState['status']) {
  switch (status) {
    case 'approved':
      return { label: 'Approved', cls: 'bg-[#22C55E]/15 text-[#4ADE80]' };
    case 'waiting_review':
      return { label: 'In review', cls: 'bg-[#F5B700]/15 text-[#F5B700]' };
    case 'in_progress':
      return { label: 'In progress', cls: 'bg-sky-500/15 text-sky-300' };
    case 'rejected':
      return { label: 'Rejected', cls: 'bg-rose-500/15 text-rose-300' };
    case 'blocked':
      return { label: 'Blocked', cls: 'bg-rose-500/20 text-rose-300' };
    case 'auth_required':
    case 'captcha_blocked':
      return { label: 'Auth needed', cls: 'bg-amber-500/15 text-amber-300' };
    case 'error':
      return { label: 'Error', cls: 'bg-rose-500/15 text-rose-300' };
    case 'unconfigured':
      return { label: 'Not signed in', cls: 'bg-[#1D2433] text-[#8E99AF]' };
    default:
      return { label: 'Idle', cls: 'bg-[#1D2433] text-[#8E99AF]' };
  }
}

interface PlatformsPageProps {
  gameId: string;
  onToast: (msg: string, isError?: boolean) => void;
  onOpenConsole: () => void;
  onGameStateChanged?: () => void;
}

export function PlatformsPage({ gameId, onToast, onOpenConsole, onGameStateChanged }: PlatformsPageProps) {
  const [platforms, setPlatforms] = useState<PlatformItem[]>([]);
  const [authSessions, setAuthSessions] = useState<PlatformAuthSession[]>([]);
  const [busyPlatform, setBusyPlatform] = useState<string | null>(null);
  const [checkingPlatform, setCheckingPlatform] = useState<string | null>(null);
  const [checkingAll, setCheckingAll] = useState(false);
  const [editing, setEditing] = useState<PlatformItem | null>(null);
  const [draftCfg, setDraftCfg] = useState<Record<string, any>>({});
  const [draftEnabled, setDraftEnabled] = useState(false);
  const [pgApps, setPgApps] = useState<PlaygamaApplicationItem[]>([]);

  const [showAddSubagent, setShowAddSubagent] = useState(false);
  const [newPlat, setNewPlat] = useState({
    platformName: '',
    platformId: '',
    portalUrl: '',
    docsUrl: '',
    gameId: '',
    notes: '',
  });

  const load = useCallback(async () => {
    const [platRes, authRes] = await Promise.all([
      api<{ platforms: PlatformItem[] }>(`/api/games/${encodeURIComponent(gameId)}/platforms`),
      api<{ sessions: PlatformAuthSession[] }>(`/api/games/${encodeURIComponent(gameId)}/platforms/auth/status`),
    ]);
    setPlatforms(platRes.platforms || []);
    setAuthSessions(authRes.sessions || []);
  }, [gameId]);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    const es = new EventSource('/api/agents/stream');
    es.addEventListener('platform:auth', (ev) => {
      try {
        const s = JSON.parse((ev as MessageEvent).data) as PlatformAuthSession;
        if (s.gameId !== gameId) return;
        setAuthSessions((prev) => [s, ...prev.filter((item) => item.platformId !== s.platformId)]);
        if (s.status === 'connected') {
          onToast(`${s.platformName} connected.`);
          void load();
          onGameStateChanged?.();
        } else if (s.status === 'error' && s.error) {
          onToast(s.error, true);
        }
      } catch {
        // ignore
      }
    });
    es.addEventListener('platform:watch', (ev) => {
      try {
        const data = JSON.parse((ev as MessageEvent).data) as { gameId?: string };
        if (data.gameId && data.gameId !== gameId) return;
        void load();
      } catch {
        // ignore
      }
    });
    return () => es.close();
  }, [gameId, load, onToast]);

  const activeSessions = authSessions.filter(
    (s) => s.status === 'starting' || s.status === 'waiting_browser' || s.status === 'waiting_user'
  );

  const handleCheckWatch = async (p: PlatformItem) => {
    setCheckingPlatform(p.id);
    try {
      const res = await api<{
        ok: boolean;
        result: { action?: string; skipped?: boolean; watchState?: PlatformWatchState };
        platforms: PlatformItem[];
      }>(`/api/games/${encodeURIComponent(gameId)}/platforms/${encodeURIComponent(p.id)}/watch`, {
        method: 'POST',
      });
      setPlatforms(res.platforms || []);
      const headline = res.result?.watchState?.headline || res.result?.action || 'Checked';
      onToast(`${p.name}: ${headline}`, !res.ok && !res.result?.skipped);
    } catch (err: any) {
      onToast(err.message, true);
    } finally {
      setCheckingPlatform(null);
    }
  };

  const handleCheckAllWatchers = async () => {
    setCheckingAll(true);
    try {
      const res = await api<{ ok: boolean; results: Record<string, any>; platforms: PlatformItem[] }>(
        `/api/games/${encodeURIComponent(gameId)}/platforms/watch-all`,
        { method: 'POST' }
      );
      setPlatforms(res.platforms || []);
      const checkedCount = Object.values(res.results || {}).filter((r: any) => !r?.skipped).length;
      onToast(`Checked ${checkedCount} portal${checkedCount === 1 ? '' : 's'}.`);
    } catch (err: any) {
      onToast(err.message, true);
    } finally {
      setCheckingAll(false);
    }
  };

  const handleStartAuth = async (p: PlatformItem) => {
    setBusyPlatform(p.id);
    try {
      const res = await api<{ ok: boolean; session: PlatformAuthSession }>(
        `/api/games/${encodeURIComponent(gameId)}/platforms/${encodeURIComponent(p.id)}/auth/start`,
        { method: 'POST' }
      );
      setAuthSessions((prev) => [res.session, ...prev.filter((item) => item.platformId !== p.id)]);
      if (!res.ok && res.session.error) onToast(res.session.error, true);
    } catch (err: any) {
      onToast(err.message, true);
    } finally {
      setBusyPlatform(null);
    }
  };

  const handleCompleteAuth = async (platformId: string) => {
    setBusyPlatform(platformId);
    try {
      const res = await api<{ ok: boolean; session: PlatformAuthSession; platforms: PlatformItem[] }>(
        `/api/games/${encodeURIComponent(gameId)}/platforms/${encodeURIComponent(platformId)}/auth/complete`,
        { method: 'POST' }
      );
      setPlatforms(res.platforms || []);
      setAuthSessions((prev) => [res.session, ...prev.filter((item) => item.platformId !== platformId)]);
      onToast(`${res.session.platformName} session saved.`);
      if (editing && editing.id === platformId) {
        const updated = (res.platforms || []).find((item) => item.id === platformId);
        if (updated) setEditing(updated);
      }
    } catch (err: any) {
      onToast(err.message, true);
    } finally {
      setBusyPlatform(null);
    }
  };

  const handleResetAuthPage = async (platformId: string) => {
    setBusyPlatform(platformId);
    try {
      const res = await api<{ ok: boolean; session: PlatformAuthSession }>(
        `/api/games/${encodeURIComponent(gameId)}/platforms/${encodeURIComponent(platformId)}/auth/reset`,
        { method: 'POST' }
      );
      setAuthSessions((prev) => [res.session, ...prev.filter((item) => item.platformId !== platformId)]);
    } catch (err: any) {
      onToast(err.message, true);
    } finally {
      setBusyPlatform(null);
    }
  };

  const handleCancelAuth = async (platformId: string) => {
    try {
      const res = await api<{ ok: boolean; session: PlatformAuthSession }>(
        `/api/games/${encodeURIComponent(gameId)}/platforms/${encodeURIComponent(platformId)}/auth/cancel`,
        { method: 'POST' }
      );
      setAuthSessions((prev) => [res.session, ...prev.filter((item) => item.platformId !== platformId)]);
    } catch (err: any) {
      onToast(err.message, true);
    }
  };

  const handleClearAuth = async (p: PlatformItem) => {
    setBusyPlatform(p.id);
    try {
      const res = await api<{ ok: boolean; platforms: PlatformItem[] }>(
        `/api/games/${encodeURIComponent(gameId)}/platforms/${encodeURIComponent(p.id)}/auth`,
        { method: 'DELETE' }
      );
      setPlatforms(res.platforms || []);
      const updated = (res.platforms || []).find((item) => item.id === p.id);
      if (editing && editing.id === p.id && updated) setEditing(updated);
      onToast(`Disconnected ${p.name}.`);
    } catch (err: any) {
      onToast(err.message, true);
    } finally {
      setBusyPlatform(null);
    }
  };

  const openConfig = (p: PlatformItem) => {
    setEditing(p);
    setDraftCfg({ ...(p.config || {}) });
    setDraftEnabled(p.enabled);
    setPgApps([]);
    if (p.id === 'playgama' && p.authConfigured) {
      api<{ ok: boolean; applications: PlaygamaApplicationItem[] }>(
        `/api/games/${encodeURIComponent(gameId)}/playgama/applications`
      )
        .then((res) => setPgApps(res.applications || []))
        .catch(() => setPgApps([]));
    }
  };

  const handleSaveConfig = async () => {
    if (!editing) return;
    try {
      await api(`/api/games/${encodeURIComponent(gameId)}/platforms/${encodeURIComponent(editing.id)}/configure`, {
        method: 'POST',
        body: JSON.stringify({ enabled: draftEnabled, config: draftCfg }),
      });
      setEditing(null);
      await load();
      onGameStateChanged?.();
      onToast(`Saved ${editing.name}.`);
    } catch (err: any) {
      onToast(err.message, true);
    }
  };

  const handleSpawnAddPlatform = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newPlat.platformName.trim()) return;
    try {
      await api(`/api/games/${encodeURIComponent(gameId)}/platforms/add-via-subagent`, {
        method: 'POST',
        body: JSON.stringify(newPlat),
      });
      setShowAddSubagent(false);
      setNewPlat({ platformName: '', platformId: '', portalUrl: '', docsUrl: '', gameId: '', notes: '' });
      onToast(`Started agent setup for ${newPlat.platformName}.`);
      onOpenConsole();
    } catch (err: any) {
      onToast(err.message, true);
    }
  };

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="font-display text-base font-semibold text-white">Platforms</h2>
          <p className="text-xs text-[#8E99AF]">
            Connect portals, track review status, or add a new portal with your agent.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            disabled={checkingAll}
            onClick={() => void handleCheckAllWatchers()}
            className="inline-flex items-center gap-1.5 rounded-lg border border-[#242C3D] bg-[#12161F] px-3 py-1.5 text-xs font-medium text-[#CBD5E1] transition hover:border-[#36435C] hover:text-white disabled:opacity-50"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${checkingAll ? 'animate-spin' : ''}`} />
            Check all
          </button>
          <button
            type="button"
            onClick={() => setShowAddSubagent(true)}
            className="inline-flex items-center gap-1.5 rounded-lg bg-[#F5B700] px-3.5 py-1.5 text-xs font-semibold text-[#0B0E14] transition hover:bg-[#FFCA28]"
          >
            <Plus className="h-3.5 w-3.5 stroke-[2.5]" /> Add Platform
          </button>
        </div>
      </div>

      {/* Active Authentication Banner(s) — full border, no side-tab bar */}
      {activeSessions.map((s) => {
        const googleBlocked = s.status === 'waiting_user' && Boolean(s.googleSignInDetected);
        return (
          <div
            key={s.key}
            className={`flex flex-wrap items-center justify-between gap-4 rounded-xl border px-5 py-4 text-xs ${
              googleBlocked
                ? 'border-rose-500/45 bg-rose-500/10'
                : 'border-[#F5B700]/40 bg-[#F5B700]/8'
            }`}
          >
            <div className="flex min-w-0 flex-1 items-start gap-3">
              {googleBlocked ? (
                <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-rose-400" />
              ) : (
                <span className="dot-work mt-1.5 h-2 w-2 shrink-0 rounded-full bg-[#F5B700]" />
              )}
              <div className="min-w-0 space-y-0.5">
                <div className="font-display text-sm font-semibold text-white">
                  {googleBlocked
                    ? 'Google Sign-In is blocked in this window'
                    : s.status === 'waiting_browser'
                    ? `Waiting for ${s.platformName} approval`
                    : s.status === 'waiting_user'
                    ? `Sign in to ${s.platformName} in Chrome`
                    : `Starting ${s.platformName} sign-in`}
                </div>
                {googleBlocked ? (
                  <div className="text-xs text-rose-100/90">
                    {s.authHint ||
                      `Google blocks "Continue with Google" inside automated browsers. Return to ${s.platformName} and use your email and password instead.`}
                  </div>
                ) : s.status === 'waiting_user' ? (
                  <>
                    <div className="text-xs text-[#CBD5E1]">
                      Finish signing in, then click Save Session.
                    </div>
                    <div className="mt-1 text-[11px] text-[#94A3B8]">
                      {s.authHint || 'Use email and password rather than "Continue with Google".'}
                      {s.helpUrl && (
                        <a
                          href={s.helpUrl}
                          target="_blank"
                          rel="noreferrer"
                          className="ml-1.5 inline-flex items-center gap-0.5 font-medium text-[#F5B700] underline-offset-2 hover:underline"
                        >
                          {s.helpLabel || 'Account security'}
                          <ExternalLink className="h-3 w-3" />
                        </a>
                      )}
                    </div>
                  </>
                ) : (
                  <div className="text-xs text-[#CBD5E1]">{s.message}</div>
                )}
              </div>
            </div>

            <div className="flex shrink-0 flex-wrap items-center gap-2">
              {googleBlocked && (
                <>
                  <button
                    type="button"
                    disabled={busyPlatform === s.platformId}
                    onClick={() => void handleResetAuthPage(s.platformId)}
                    className="inline-flex items-center gap-1.5 rounded-lg bg-[#F5B700] px-3.5 py-2 font-semibold text-[#0B0E14] hover:bg-[#FFCA28] disabled:opacity-50"
                  >
                    {busyPlatform === s.platformId && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                    Back to {s.platformName}
                  </button>
                  {s.helpUrl && (
                    <a
                      href={s.helpUrl}
                      target="_blank"
                      rel="noreferrer"
                      className="inline-flex items-center gap-1.5 rounded-lg border border-[#2B354A] bg-[#181E2B] px-3 py-2 font-medium text-[#CBD5E1] hover:text-white"
                    >
                      {s.helpLabel || 'Account Security'} <ExternalLink className="h-3.5 w-3.5" />
                    </a>
                  )}
                </>
              )}
              {s.status === 'waiting_browser' && s.authUrl && (
                <a
                  href={s.authUrl}
                  target="_blank"
                  rel="noreferrer"
                  className="inline-flex items-center gap-1.5 rounded-lg bg-[#F5B700] px-3.5 py-2 font-semibold text-[#0B0E14] hover:bg-[#FFCA28]"
                >
                  Open Sign-In <ExternalLink className="h-3.5 w-3.5" />
                </a>
              )}
              {s.status === 'waiting_user' && (
                <button
                  type="button"
                  disabled={busyPlatform === s.platformId}
                  onClick={() => void handleCompleteAuth(s.platformId)}
                  className="inline-flex items-center gap-1.5 rounded-lg bg-[#22C55E] px-3.5 py-2 font-semibold text-[#0B0E14] hover:bg-[#4ADE80] disabled:opacity-50"
                >
                  {busyPlatform === s.platformId && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                  Save Session
                </button>
              )}
              <button
                type="button"
                onClick={() => void handleCancelAuth(s.platformId)}
                className="rounded-lg border border-[#2B354A] bg-[#181E2B] px-3 py-2 font-medium text-[#CBD5E1] hover:text-white"
              >
                Cancel
              </button>
            </div>
          </div>
        );
      })}

      {/* Balanced 2-Column Grid — Flat Cards, Zero Nested Boxes */}
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        {platforms.map((p) => {
          const isBusy = busyPlatform === p.id;
          const isChecking = checkingPlatform === p.id;
          const caps = p.capabilities;
          const hasWatcher = Boolean(caps?.approvalWatch || caps?.rejectionWatch);
          const ws = p.watchState;
          const badge = getWatchBadge(ws?.status);
          const checkedAgo = formatCheckedAgo(ws?.checkedAt);
          const phases: PlatformPhaseState[] =
            ws?.phases && ws.phases.length > 0
              ? ws.phases
              : (caps?.phases || []).map((pid) => ({
                  id: pid,
                  label: DEFAULT_PHASE_LABELS[pid] || pid,
                  status: 'pending' as const,
                }));

          return (
            <div key={p.id} className="crt-card flex flex-col rounded-xl p-5">
              {/* Header */}
              <div className="flex items-start justify-between gap-3">
                <div className="flex items-center gap-2.5">
                  <span className="h-2.5 w-2.5 shrink-0 rounded-sm" style={{ background: p.color }} />
                  <div>
                    <h3 className="font-display text-[15px] font-semibold text-white">{p.name}</h3>
                    <div className="text-xs text-[#8E99AF]">{formatReviewLabel(p.reviewType)}</div>
                  </div>
                </div>
                <span
                  className={`rounded-full px-2 py-0.5 text-[11px] font-medium ${
                    p.enabled ? 'bg-[#22C55E]/15 text-[#4ADE80]' : 'bg-[#1D2433] text-[#8E99AF]'
                  }`}
                >
                  {p.enabled ? 'Enabled' : 'Off'}
                </span>
              </div>

              {/* Status Body — flat hairline divider, no nested card box */}
              <div className="mt-4 flex-1 border-t border-[#1E2534] pt-4">
                {hasWatcher ? (
                  <div className="space-y-3">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex min-w-0 items-center gap-2">
                        <span className={`shrink-0 rounded-full px-2 py-0.5 text-[11px] font-medium ${badge.cls}`}>
                          {badge.label}
                        </span>
                        <span className="truncate text-xs text-[#CBD5E1]">
                          {ws?.headline || 'No checks yet'}
                        </span>
                      </div>
                      {checkedAgo && (
                        <span className="shrink-0 font-mono text-[10px] text-[#6B768C]">{checkedAgo}</span>
                      )}
                    </div>

                    {/* Inline 4-step Horizontal Phase Bar for Multi-Phase Portals */}
                    {caps?.multiPhaseApproval && phases.length > 0 && (
                      <div className="flex flex-wrap items-center gap-x-2 gap-y-1.5 pt-0.5">
                        {phases.map((ph, idx) => (
                          <React.Fragment key={ph.id}>
                            <div
                              title={ph.detail || `${ph.label}: ${ph.status}`}
                              className="inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap text-[11px]"
                            >
                              <span
                                className={`flex h-4 w-4 shrink-0 items-center justify-center rounded-full ${
                                  ph.status === 'passed'
                                    ? 'bg-[#22C55E]/20 text-[#4ADE80]'
                                    : ph.status === 'active'
                                    ? 'bg-[#F5B700]/20 text-[#F5B700]'
                                    : ph.status === 'rejected' || ph.status === 'blocked'
                                    ? 'bg-rose-500/20 text-rose-400'
                                    : 'bg-[#1D2433] text-[#6B768C]'
                                }`}
                              >
                                {ph.status === 'passed' ? (
                                  <Check className="h-2.5 w-2.5 stroke-[3]" />
                                ) : (
                                  <span
                                    className={`h-1.5 w-1.5 rounded-full ${
                                      ph.status === 'active'
                                        ? 'bg-[#F5B700]'
                                        : ph.status === 'rejected' || ph.status === 'blocked'
                                        ? 'bg-rose-400'
                                        : 'bg-[#4B5568]'
                                    }`}
                                  />
                                )}
                              </span>
                              <span
                                className={
                                  ph.status === 'passed'
                                    ? 'text-[#CBD5E1]'
                                    : ph.status === 'active'
                                    ? 'font-medium text-white'
                                    : ph.status === 'rejected' || ph.status === 'blocked'
                                    ? 'font-medium text-rose-300'
                                    : 'text-[#6B768C]'
                                }
                              >
                                {ph.label}
                              </span>
                            </div>
                            {idx < phases.length - 1 && (
                              <span
                                className={`hidden h-px w-3 shrink-0 xl:inline-block ${
                                  ph.status === 'passed' ? 'bg-[#22C55E]/40' : 'bg-[#242C3D]'
                                }`}
                              />
                            )}
                          </React.Fragment>
                        ))}
                      </div>
                    )}

                    {p.queue?.pending && (
                      <div className="text-[11px] text-[#FDE68A]">
                        Queued build: <span className="font-mono">v{p.queue.pending.appVersion || 'latest'}</span>
                      </div>
                    )}

                    {ws?.activeRejection && (
                      <div className="flex items-start gap-2 rounded-lg border border-rose-500/25 bg-rose-500/8 px-3 py-2 text-xs text-rose-200">
                        <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-rose-400" />
                        <div className="min-w-0">
                          <div className="font-medium text-rose-200">{ws.activeRejection.summary}</div>
                          <div className="mt-0.5 text-[11px] text-rose-300/80">
                            {ws.activeRejection.fixable === false
                              ? 'Manual action required in portal console'
                              : ws.activeRejection.autoFixStatus
                              ? `Auto-fix: ${ws.activeRejection.autoFixStatus}`
                              : 'Auto-fix eligible'}
                          </div>
                        </div>
                      </div>
                    )}
                  </div>
                ) : (
                  <p className="text-xs text-[#6B768C]">
                    Direct publish — no approval or rejection gate.
                  </p>
                )}
              </div>

              {/* Clean Single-Row Footer */}
              <div className="mt-5 flex flex-wrap items-center justify-between gap-2 border-t border-[#1E2534] pt-3.5">
                <div className="flex shrink-0 items-center gap-2 whitespace-nowrap text-xs">
                  {p.authConfigured ? (
                    <span className="inline-flex items-center gap-1.5 text-[#4ADE80]">
                      <CheckCircle2 className="h-3.5 w-3.5" /> Connected
                    </span>
                  ) : p.authMethod !== 'none' ? (
                    <button
                      type="button"
                      disabled={isBusy}
                      onClick={() => void handleStartAuth(p)}
                      className="inline-flex items-center gap-1 whitespace-nowrap rounded-md bg-[#F5B700] px-2.5 py-1 text-[11px] font-semibold text-[#0B0E14] transition hover:bg-[#FFCA28] disabled:opacity-50"
                    >
                      {isBusy ? <Loader2 className="h-3 w-3 animate-spin" /> : <KeyRound className="h-3 w-3" />}
                      Sign In
                    </button>
                  ) : (
                    <span className="inline-flex items-center gap-1.5 text-[#F5B700]">
                      <span className="h-1.5 w-1.5 rounded-full bg-[#F5B700]" /> Auth needed
                    </span>
                  )}
                </div>

                <div className="flex shrink-0 items-center gap-1.5">
                  {hasWatcher && (
                    <button
                      type="button"
                      disabled={isChecking}
                      onClick={() => void handleCheckWatch(p)}
                      className="inline-flex items-center gap-1 rounded-lg border border-[#242C3D] bg-[#0E121B] px-2.5 py-1 text-xs font-medium text-[#CBD5E1] transition hover:border-[#36435C] hover:text-white disabled:opacity-50"
                    >
                      <RefreshCw className={`h-3 w-3 ${isChecking ? 'animate-spin' : ''}`} />
                      Check
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => openConfig(p)}
                    className="inline-flex items-center gap-1 rounded-lg border border-[#242C3D] bg-[#181E2B] px-2.5 py-1 text-xs font-medium text-[#E2E8F0] transition hover:border-[#36435C]"
                  >
                    <Settings2 className="h-3 w-3" /> Configure
                  </button>
                </div>
              </div>
            </div>
          );
        })}
      </div>

      {/* Configure Modal */}
      {editing && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
          <div className="absolute inset-0 bg-black/80" onClick={() => setEditing(null)} />
          <div className="relative z-10 w-full max-w-lg rounded-2xl border border-[#2B354A] bg-[#12161F] p-6 shadow-2xl">
            <div className="mb-4 flex items-center justify-between">
              <h3 className="font-display text-base font-semibold text-white">Configure {editing.name}</h3>
              <button
                type="button"
                aria-label="Close configure modal"
                onClick={() => setEditing(null)}
                className="text-[#8E99AF] hover:text-white"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            {editing.authMethod !== 'none' && (
              <div className="mb-4 flex flex-wrap items-center justify-between gap-2 border-b border-[#1E2534] pb-4 text-xs">
                <span className="inline-flex items-center gap-2">
                  {editing.authConfigured ? (
                    <>
                      <CheckCircle2 className="h-4 w-4 text-[#22C55E]" />
                      <span className="text-[#4ADE80]">Connected</span>
                    </>
                  ) : (
                    <>
                      <span className="h-2 w-2 rounded-full bg-[#F5B700]" />
                      <span className="text-[#F5B700]">Auth needed</span>
                    </>
                  )}
                </span>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    disabled={busyPlatform === editing.id}
                    onClick={() => void handleStartAuth(editing)}
                    className="inline-flex items-center gap-1 rounded-lg bg-[#F5B700] px-2.5 py-1 font-semibold text-[#0B0E14] hover:bg-[#FFCA28] disabled:opacity-50"
                  >
                    <KeyRound className="h-3 w-3" />
                    {editing.authConfigured ? 'Re-authenticate' : 'Sign In'}
                  </button>
                  {editing.authConfigured && (
                    <button
                      type="button"
                      disabled={busyPlatform === editing.id}
                      onClick={() => void handleClearAuth(editing)}
                      className="rounded-lg border border-rose-500/35 bg-rose-500/10 px-2.5 py-1 font-medium text-rose-300 hover:bg-rose-500/20 disabled:opacity-50"
                    >
                      Disconnect
                    </button>
                  )}
                </div>
              </div>
            )}

            <label className="mb-4 flex items-center gap-2 text-xs font-medium text-[#E2E8F0]">
              <input
                type="checkbox"
                checked={draftEnabled}
                onChange={(e) => setDraftEnabled(e.target.checked)}
                className="rounded border-[#2B354A] bg-[#080B10]"
              />
              Enable {editing.name} for this game
            </label>
            <div className="space-y-3">
              {editing.id === 'playgama' && pgApps.length > 0 && (
                <div>
                  <label className="mb-1 block text-xs text-[#8E99AF]">Link Playgama game</label>
                  <select
                    value={draftCfg.applicationId || ''}
                    onChange={(e) => setDraftCfg({ ...draftCfg, applicationId: e.target.value })}
                    className="w-full rounded-lg border border-[#242C3D] bg-[#080B10] px-3 py-2 text-xs text-white focus:border-[#F5B700] focus:outline-none"
                  >
                    <option value="">Select a game...</option>
                    {pgApps.map((a) => (
                      <option key={a.id} value={a.id}>
                        {a.title} ({a.status.toLowerCase()})
                      </option>
                    ))}
                  </select>
                </div>
              )}
              {editing.fields.map((f) =>
                f.type === 'boolean' ? (
                  <label key={f.key} className="flex items-center gap-2 text-xs text-[#CBD5E1]">
                    <input
                      type="checkbox"
                      checked={Boolean(draftCfg[f.key])}
                      onChange={(e) => setDraftCfg({ ...draftCfg, [f.key]: e.target.checked })}
                    />
                    {f.label}
                  </label>
                ) : (
                  <div key={f.key}>
                    <label className="mb-1 block text-xs text-[#8E99AF]">{f.label}</label>
                    <input
                      value={draftCfg[f.key] || ''}
                      placeholder={f.placeholder}
                      onChange={(e) => setDraftCfg({ ...draftCfg, [f.key]: e.target.value })}
                      className="w-full rounded-lg border border-[#242C3D] bg-[#080B10] px-3 py-2 font-mono text-xs text-white focus:border-[#F5B700] focus:outline-none"
                    />
                  </div>
                )
              )}
            </div>
            <div className="mt-5 flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setEditing(null)}
                className="rounded-lg border border-[#242C3D] px-3 py-1.5 text-xs text-[#CBD5E1] hover:text-white"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={() => void handleSaveConfig()}
                className="rounded-lg bg-[#F5B700] px-4 py-1.5 text-xs font-semibold text-[#0B0E14] hover:bg-[#FFCA28]"
              >
                Save
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Add Platform Modal */}
      {showAddSubagent && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
          <div className="absolute inset-0 bg-black/80" onClick={() => setShowAddSubagent(false)} />
          <form
            onSubmit={handleSpawnAddPlatform}
            className="relative z-10 w-full max-w-lg rounded-2xl border border-[#2B354A] bg-[#12161F] p-6 shadow-2xl"
          >
            <div className="mb-1 flex items-center justify-between">
              <h3 className="font-display text-base font-semibold text-white">Add Platform</h3>
              <button
                type="button"
                aria-label="Close add platform modal"
                onClick={() => setShowAddSubagent(false)}
                className="text-[#8E99AF] hover:text-white"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <p className="mb-4 text-xs text-[#8E99AF]">
              Your agent will configure builds, publishing, and review checks for this portal.
            </p>
            <div className="space-y-3">
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="mb-1 block text-xs text-[#8E99AF]">Platform Name *</label>
                  <input
                    required
                    placeholder="e.g. Poki"
                    value={newPlat.platformName}
                    onChange={(e) => setNewPlat({ ...newPlat, platformName: e.target.value })}
                    className="w-full rounded-lg border border-[#242C3D] bg-[#080B10] px-3 py-2 text-xs text-white focus:border-[#F5B700] focus:outline-none"
                  />
                </div>
                <div>
                  <label className="mb-1 block text-xs text-[#8E99AF]">Platform ID</label>
                  <input
                    placeholder="auto from name"
                    value={newPlat.platformId}
                    onChange={(e) => setNewPlat({ ...newPlat, platformId: e.target.value })}
                    className="w-full rounded-lg border border-[#242C3D] bg-[#080B10] px-3 py-2 font-mono text-xs text-white focus:border-[#F5B700] focus:outline-none"
                  />
                </div>
              </div>
              <div>
                <label className="mb-1 block text-xs text-[#8E99AF]">Developer Portal URL</label>
                <input
                  placeholder="Portal URL"
                  value={newPlat.portalUrl}
                  onChange={(e) => setNewPlat({ ...newPlat, portalUrl: e.target.value })}
                  className="w-full rounded-lg border border-[#242C3D] bg-[#080B10] px-3 py-2 font-mono text-xs text-white focus:border-[#F5B700] focus:outline-none"
                />
              </div>
              <div>
                <label className="mb-1 block text-xs text-[#8E99AF]">SDK / Docs URL</label>
                <input
                  placeholder="SDK or docs URL"
                  value={newPlat.docsUrl}
                  onChange={(e) => setNewPlat({ ...newPlat, docsUrl: e.target.value })}
                  className="w-full rounded-lg border border-[#242C3D] bg-[#080B10] px-3 py-2 font-mono text-xs text-white focus:border-[#F5B700] focus:outline-none"
                />
              </div>
              <div>
                <label className="mb-1 block text-xs text-[#8E99AF]">Game / App ID (optional)</label>
                <input
                  placeholder="Platform game identifier"
                  value={newPlat.gameId}
                  onChange={(e) => setNewPlat({ ...newPlat, gameId: e.target.value })}
                  className="w-full rounded-lg border border-[#242C3D] bg-[#080B10] px-3 py-2 font-mono text-xs text-white focus:border-[#F5B700] focus:outline-none"
                />
              </div>
              <div>
                <label className="mb-1 block text-xs text-[#8E99AF]">Notes</label>
                <textarea
                  rows={3}
                  placeholder="e.g. Ad SDK rules, build requirements, or review notes..."
                  value={newPlat.notes}
                  onChange={(e) => setNewPlat({ ...newPlat, notes: e.target.value })}
                  className="w-full rounded-lg border border-[#242C3D] bg-[#080B10] px-3 py-2 text-xs text-white focus:border-[#F5B700] focus:outline-none"
                />
              </div>
            </div>
            <div className="mt-5 flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setShowAddSubagent(false)}
                className="rounded-lg border border-[#242C3D] px-3 py-1.5 text-xs text-[#CBD5E1] hover:text-white"
              >
                Cancel
              </button>
              <button
                type="submit"
                className="rounded-lg bg-[#F5B700] px-4 py-1.5 text-xs font-semibold text-[#0B0E14] hover:bg-[#FFCA28]"
              >
                Add Platform
              </button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
}
