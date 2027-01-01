import React, { useEffect, useRef, useState } from 'react';
import { RefreshCw, RotateCcw, Send, Square, X } from 'lucide-react';
import { api, formatElapsed, formatRelativeTime, screenshotUrl } from '../lib/api';
import type { AgentStatus, GameStatePayload, InboxAlert } from '../types';

interface InboxPageProps {
  gameState: GameStatePayload;
  agentStatus: AgentStatus | null;
  onRefresh: () => Promise<void>;
  onRefreshAgentStatus?: () => Promise<void>;
  onCancelJob?: (jobId: string) => Promise<void>;
  onToast: (msg: string, isError?: boolean) => void;
  onOpenConsole: () => void;
}

function renderSafeInline(text: string): React.ReactNode[] {
  const tokens = String(text || '').split(/(`[^`]+`|\*\*[^*]+\*\*)/g);
  return tokens.map((tok, i) => {
    if (tok.startsWith('`') && tok.endsWith('`')) {
      return (
        <code
          key={i}
          className="rounded border border-[#222B3C] bg-[#080B10] px-1.5 py-0.5 font-mono text-[12px] text-[#F5B700]"
        >
          {tok.slice(1, -1)}
        </code>
      );
    }
    if (tok.startsWith('**') && tok.endsWith('**')) {
      return (
        <strong key={i} className="font-semibold text-white">
          {tok.slice(2, -2)}
        </strong>
      );
    }
    return <React.Fragment key={i}>{tok}</React.Fragment>;
  });
}

function SafeMarkdown({ md }: { md: string }) {
  const lines = String(md || '').split(/\r?\n/);
  const nodes: React.ReactNode[] = [];
  let inCode = false;
  let codeBuf: string[] = [];
  let listBuf: string[] = [];

  const flushList = (key: string) => {
    if (listBuf.length === 0) return;
    nodes.push(
      <ul key={key} className="my-2 list-disc space-y-1 pl-5 text-sm text-[#CBD5E1]">
        {listBuf.map((item, idx) => (
          <li key={idx}>{renderSafeInline(item)}</li>
        ))}
      </ul>
    );
    listBuf = [];
  };

  lines.forEach((line, idx) => {
    const t = line.trim();
    if (t.startsWith('```')) {
      flushList(`l-${idx}`);
      if (inCode) {
        nodes.push(
          <pre
            key={`c-${idx}`}
            className="my-2 overflow-x-auto rounded-lg border border-[#222B3C] bg-[#080B10] p-3 font-mono text-xs text-[#E2E8F0]"
          >
            {codeBuf.join('\n')}
          </pre>
        );
        codeBuf = [];
        inCode = false;
      } else {
        inCode = true;
      }
      return;
    }
    if (inCode) {
      codeBuf.push(line);
      return;
    }
    if (!t) {
      flushList(`l-${idx}`);
      return;
    }
    if (t.startsWith('### ')) {
      flushList(`l-${idx}`);
      nodes.push(
        <h4 key={idx} className="mt-4 mb-1 font-display text-sm font-semibold text-[#F5B700]">
          {renderSafeInline(t.slice(4))}
        </h4>
      );
    } else if (t.startsWith('## ') || t.startsWith('# ')) {
      flushList(`l-${idx}`);
      nodes.push(
        <h3
          key={idx}
          className="mt-5 mb-2 border-b border-[#1E2534] pb-1.5 font-display text-base font-semibold text-white"
        >
          {renderSafeInline(t.replace(/^#+\s+/, ''))}
        </h3>
      );
    } else if (/^[-*]\s+/.test(t) || /^\d+\.\s+/.test(t)) {
      listBuf.push(t.replace(/^([-*]|\d+\.)\s+/, ''));
    } else {
      flushList(`l-${idx}`);
      nodes.push(
        <p key={idx} className="my-1.5 text-sm leading-relaxed text-[#CBD5E1]">
          {renderSafeInline(t)}
        </p>
      );
    }
  });
  flushList('end');
  if (inCode && codeBuf.length) {
    nodes.push(
      <pre
        key="c-end"
        className="my-2 overflow-x-auto rounded-lg border border-[#222B3C] bg-[#080B10] p-3 font-mono text-xs text-[#E2E8F0]"
      >
        {codeBuf.join('\n')}
      </pre>
    );
  }
  return <div className="max-w-[68ch]">{nodes}</div>;
}

export function InboxPage({
  gameState,
  agentStatus,
  onRefresh,
  onRefreshAgentStatus,
  onCancelJob,
  onToast,
  onOpenConsole,
}: InboxPageProps) {
  const [filter, setFilter] = useState<'unread' | 'all'>('unread');
  const [directiveText, setDirectiveText] = useState('');
  const [readerAlert, setReaderAlert] = useState<InboxAlert | null>(null);
  const [lightbox, setLightbox] = useState<{ label: string; url: string } | null>(null);
  const [sessionModal, setSessionModal] = useState<{ title: string; content: string } | null>(null);
  const [refreshingStatus, setRefreshingStatus] = useState(false);
  const [nowTick, setNowTick] = useState(() => Date.now());
  const syncedAtRef = useRef<{ key: string; at: number; baseElapsed: number }>({
    key: '',
    at: Date.now(),
    baseElapsed: 0,
  });

  useEffect(() => {
    const syncKey = `${agentStatus?.jobId || ''}|${agentStatus?.checkedAt || ''}|${agentStatus?.elapsedSec ?? 0}`;
    if (syncedAtRef.current.key !== syncKey) {
      syncedAtRef.current = {
        key: syncKey,
        at: Date.now(),
        baseElapsed: Number(agentStatus?.elapsedSec || 0),
      };
      setNowTick(Date.now());
    }
  }, [agentStatus]);

  useEffect(() => {
    if (!agentStatus?.active) return;
    const id = window.setInterval(() => setNowTick(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [agentStatus?.active]);

  const liveElapsedSec = agentStatus?.active
    ? syncedAtRef.current.baseElapsed + Math.max(0, Math.floor((nowTick - syncedAtRef.current.at) / 1000))
    : 0;

  const handleManualStatusRefresh = async () => {
    if (!onRefreshAgentStatus || refreshingStatus) return;
    setRefreshingStatus(true);
    try {
      await onRefreshAgentStatus();
    } finally {
      setRefreshingStatus(false);
    }
  };

  const gameId = gameState.game.id;
  const allAlerts = gameState.inbox.alerts || [];
  const filtered = filter === 'unread' ? allAlerts.filter((a) => !a.acknowledged) : allAlerts;
  const directives = gameState.inbox.directives || [];

  const handleQueueDirective = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!directiveText.trim()) return;
    try {
      await api(`/api/games/${encodeURIComponent(gameId)}/directives`, {
        method: 'POST',
        body: JSON.stringify({ text: directiveText.trim() }),
      });
      setDirectiveText('');
      await onRefresh();
      onToast('Directive queued for next run.');
    } catch (err: any) {
      onToast(err.message, true);
    }
  };

  const handleAck = async (alert: InboxAlert) => {
    try {
      const res = await api<{ alert: InboxAlert }>(
        `/api/games/${encodeURIComponent(gameId)}/alerts/${encodeURIComponent(alert.id)}/ack`,
        { method: 'POST', body: JSON.stringify({ acknowledged: !alert.acknowledged }) }
      );
      await onRefresh();
      setReaderAlert(res.alert);
      onToast(res.alert.acknowledged ? 'Marked read.' : 'Marked unread.');
    } catch (err: any) {
      onToast(err.message, true);
    }
  };

  const handleRevert = async (alert: InboxAlert) => {
    const label = alert.commit || `v${alert.version}`;
    try {
      await api(`/api/games/${encodeURIComponent(gameId)}/directives`, {
        method: 'POST',
        body: JSON.stringify({
          text: `Revert change ${label} (verify tests & build, bump patch version, and republish).`,
          relatedAlertId: alert.id,
        }),
      });
      await onRefresh();
      onToast(`Queued revert directive for ${label}.`);
    } catch (err: any) {
      onToast(err.message, true);
    }
  };

  const handleResolveDirective = async (id: string) => {
    try {
      await api(`/api/games/${encodeURIComponent(gameId)}/directives/${encodeURIComponent(id)}/resolve`, {
        method: 'POST',
        body: JSON.stringify({ resolution: 'Resolved in Coinbox' }),
      });
      await onRefresh();
      onToast('Directive resolved.');
    } catch (err: any) {
      onToast(err.message, true);
    }
  };

  const openSession = async (runId: string) => {
    const run = (gameState.historyIndex.runs || []).find((r) => r.runId === runId);
    if (!run?.sessionFile) return;
    try {
      const res = await api<{ filename: string; content: string }>(
        `/api/games/${encodeURIComponent(gameId)}/sessions/${encodeURIComponent(run.sessionFile)}`
      );
      setSessionModal({ title: res.filename, content: res.content });
    } catch (err: any) {
      onToast(err.message, true);
    }
  };

  const sevBadge = (s: string) =>
    s === 'major'
      ? 'bg-[#F5B700]/15 text-[#F5B700]'
      : s === 'blocker'
      ? 'bg-rose-500/15 text-rose-300'
      : 'bg-[#22C55E]/15 text-[#4ADE80]';

  const formatMeta = (a: InboxAlert) =>
    [
      a.version ? `v${a.version}` : null,
      a.runId || null,
      a.commit || null,
    ].filter(Boolean);

  const runs = gameState.historyIndex?.runs || [];
  const latestRun = runs.length > 0 ? runs[runs.length - 1] : null;
  const checkedLabel = agentStatus?.checkedAt
    ? new Date(agentStatus.checkedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })
    : null;
  const modifiedFiles = Array.isArray(agentStatus?.modifiedFiles) ? agentStatus.modifiedFiles : [];
  const shownFiles = modifiedFiles.slice(0, 5);
  const extraFiles = Math.max(0, modifiedFiles.length - shownFiles.length);
  const nextScheduleLabel =
    agentStatus?.nextSchedule ||
    (gameState.config?.schedule?.enabled
      ? gameState.config.schedule.human || 'Scheduled'
      : 'Manual runs');

  return (
    <div className="space-y-6">
      {/* Live Agent Tracker Bar — clean, grounded, no side-tab accent stripe */}
      {agentStatus?.active ? (
        <div
          data-testid="agent-status-bar"
          className="space-y-2 rounded-xl border border-[#F5B700]/35 bg-[#F5B700]/8 px-4 py-3 text-xs"
        >
          <div className="flex flex-wrap items-center justify-between gap-2.5">
            <div className="flex min-w-0 flex-wrap items-center gap-2">
              <span className="dot-work h-2 w-2 shrink-0 rounded-full bg-[#F5B700]" />
              <span className="rounded bg-[#F5B700]/20 px-1.5 py-0.5 font-mono text-[10px] font-bold tracking-wide text-[#F5B700]">
                WORKING
              </span>
              <span className="font-semibold text-white">{agentStatus.label || 'Autonomous Agent'}</span>
              {agentStatus.detail && (
                <span className="text-[#9BA6BC]">{agentStatus.detail}</span>
              )}
              {agentStatus.workingVersion && (
                <span className="rounded border border-[#2B354A] bg-[#0E121B] px-1.5 py-0.5 font-mono text-[10px] text-[#CBD5E1]">
                  v{agentStatus.workingVersion}
                </span>
              )}
              {agentStatus.host && (
                <span className="font-mono text-[11px] text-[#8E99AF]">({agentStatus.host})</span>
              )}
            </div>
            <div className="flex flex-wrap items-center gap-2.5 text-[#9BA6BC]">
              <span data-testid="agent-elapsed" className="font-mono font-medium text-[#F5B700]">
                {formatElapsed(liveElapsedSec)}
              </span>
              {agentStatus.lastActivityAt && (
                <span className="hidden text-[11px] sm:inline">
                  · active {formatRelativeTime(agentStatus.lastActivityAt)}
                </span>
              )}
              {onRefreshAgentStatus && (
                <button
                  type="button"
                  onClick={() => void handleManualStatusRefresh()}
                  aria-label="Refresh agent status"
                  className="inline-flex items-center gap-1 rounded-md border border-[#2B354A] bg-[#0E121B]/80 px-2 py-1 text-[11px] font-medium text-[#CBD5E1] transition hover:border-[#3E4C66] hover:text-white"
                >
                  <RefreshCw className={`h-3 w-3 ${refreshingStatus ? 'animate-spin' : ''}`} />
                  Refresh
                </button>
              )}
              {agentStatus.jobId && onCancelJob && (
                <button
                  type="button"
                  onClick={() => void onCancelJob(agentStatus.jobId!)}
                  className="inline-flex items-center gap-1 rounded-md border border-rose-500/40 bg-rose-500/12 px-2 py-1 text-[11px] font-medium text-rose-200 transition hover:bg-rose-500/20"
                >
                  <Square className="h-2.5 w-2.5" />
                  Stop
                </button>
              )}
              <button
                type="button"
                onClick={onOpenConsole}
                className="text-[11px] font-medium text-[#CBD5E1] hover:text-white"
              >
                Console
              </button>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2 text-[12px]">
            <span className="text-[#F3F5F9]">
              <span className="mr-1.5 text-[#F5B700]">▸</span>
              {agentStatus.currentAction || agentStatus.inProgressStep || 'Working…'}
            </span>
            {agentStatus.inProgressStep &&
              agentStatus.currentAction &&
              agentStatus.inProgressStep !== agentStatus.currentAction && (
                <span className="text-[#8E99AF]">· {agentStatus.inProgressStep}</span>
              )}
            {Boolean(agentStatus.stepCount && agentStatus.stepCount > 0) && (
              <span className="rounded bg-[#0E121B]/80 px-1.5 py-0.5 font-mono text-[10px] text-[#9BA6BC]">
                Step {agentStatus.stepCount}
              </span>
            )}
            {agentStatus.waitingOnBackgroundTask && (
              <span className="rounded bg-[#F5B700]/15 px-1.5 py-0.5 font-mono text-[10px] font-medium text-[#F5B700]">
                Running task…
              </span>
            )}
          </div>

          {agentStatus.latestNote && (
            <p className="line-clamp-2 text-[12px] leading-snug text-[#9BA6BC]">
              {agentStatus.latestNote}
            </p>
          )}

          {shownFiles.length > 0 && (
            <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
              {shownFiles.map((f) => (
                <code
                  key={f}
                  className="rounded border border-[#222B3C] bg-[#0B0E14]/90 px-1.5 py-0.5 font-mono text-[10px] text-[#CBD5E1]"
                >
                  {f}
                </code>
              ))}
              {extraFiles > 0 && (
                <span className="text-[11px] text-[#8E99AF]">+{extraFiles} more</span>
              )}
            </div>
          )}

          {agentStatus.activeRejection?.rejectionKey && (
            <div className="text-[11px] text-rose-300">
              Active rejection: <code className="font-mono">{agentStatus.activeRejection.rejectionKey}</code>
              {agentStatus.activeRejection.platformId ? ` (${agentStatus.activeRejection.platformId})` : ''}
              {agentStatus.activeRejection.autoFixStatus ? ` · ${agentStatus.activeRejection.autoFixStatus}` : ''}
            </div>
          )}
        </div>
      ) : agentStatus?.reachable === false ? (
        <div
          data-testid="agent-status-bar"
          className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-rose-500/35 bg-rose-500/8 px-4 py-2.5 text-xs"
        >
          <div className="flex flex-wrap items-center gap-2">
            <span className="h-2 w-2 shrink-0 rounded-full bg-rose-400" />
            <span className="font-semibold text-rose-200">Runner offline</span>
            {agentStatus.host && <span className="font-mono text-[#9BA6BC]">({agentStatus.host})</span>}
            {agentStatus.error && <span className="text-[#9BA6BC]">· {agentStatus.error}</span>}
          </div>
          <div className="flex items-center gap-3 text-[#8E99AF]">
            {checkedLabel && <span className="font-mono text-[11px]">Checked {checkedLabel}</span>}
            {onRefreshAgentStatus && (
              <button
                type="button"
                onClick={() => void handleManualStatusRefresh()}
                className="inline-flex items-center gap-1 rounded-md border border-[#2B354A] bg-[#0E121B] px-2 py-1 text-[11px] font-medium text-[#CBD5E1] hover:text-white"
              >
                <RefreshCw className={`h-3 w-3 ${refreshingStatus ? 'animate-spin' : ''}`} />
                Retry
              </button>
            )}
          </div>
        </div>
      ) : (
        <div
          data-testid="agent-status-bar"
          className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-[#1E2534] bg-[#12161F]/70 px-4 py-2.5 text-xs"
        >
          <div className="flex flex-wrap items-center gap-2">
            <span className="h-2 w-2 shrink-0 rounded-full bg-[#4B5568]" />
            <span className="font-medium text-[#CBD5E1]">Agent idle</span>
            {agentStatus?.host && <span className="font-mono text-[#8E99AF]">({agentStatus.host})</span>}
            <span className="text-[#4B5568]">·</span>
            {latestRun ? (
              <span className="text-[#8E99AF]">
                Last run: <code className="font-mono text-[#CBD5E1]">{latestRun.runId}</code>
                {latestRun.version ? ` · v${latestRun.version}` : ''}
              </span>
            ) : (
              <span className="text-[#8E99AF]">No runs yet</span>
            )}
          </div>
          <div className="flex flex-wrap items-center gap-3 text-[#8E99AF]">
            <span>Next: {nextScheduleLabel}</span>
            {checkedLabel && (
              <span className="hidden font-mono text-[11px] md:inline">Checked {checkedLabel}</span>
            )}
            {onRefreshAgentStatus && (
              <button
                type="button"
                onClick={() => void handleManualStatusRefresh()}
                aria-label="Refresh agent status"
                className="inline-flex items-center gap-1 rounded-md border border-[#222B3C] bg-[#0E121B]/80 px-2 py-1 text-[11px] font-medium text-[#CBD5E1] transition hover:border-[#36435C] hover:text-white"
              >
                <RefreshCw className={`h-3 w-3 ${refreshingStatus ? 'animate-spin' : ''}`} />
                Refresh
              </button>
            )}
            <button
              type="button"
              onClick={onOpenConsole}
              className="text-[11px] font-medium text-[#CBD5E1] hover:text-white"
            >
              Console
            </button>
          </div>
        </div>
      )}

      <div className="grid grid-cols-1 gap-6 lg:grid-cols-[1.6fr_1fr]">
        {/* Patch Notes Column */}
        <div>
          <div className="mb-3.5 flex items-center justify-between">
            <h2 className="font-display text-base font-semibold text-white">Inbox</h2>
            <div className="flex rounded-lg border border-[#222B3C] bg-[#0E121B] p-0.5">
              {(['unread', 'all'] as const).map((f) => (
                <button
                  key={f}
                  type="button"
                  onClick={() => setFilter(f)}
                  className={`rounded-md px-2.5 py-1 text-xs font-medium capitalize transition ${
                    filter === f
                      ? 'bg-[#181E2B] text-white'
                      : 'text-[#8E99AF] hover:text-white'
                  }`}
                >
                  {f}
                </button>
              ))}
            </div>
          </div>

          <div className="space-y-3">
            {filtered.length === 0 ? (
              <div className="crt-card rounded-xl p-8 text-center text-sm text-[#8E99AF]">
                {filter === 'unread'
                  ? 'All caught up — no unread updates.'
                  : 'No patch notes yet. Run your agent to generate the first update.'}
              </div>
            ) : (
              filtered.map((a) => {
                const latestOutcome = a.outcomes?.length ? a.outcomes[a.outcomes.length - 1] : null;
                const metaParts = formatMeta(a);
                return (
                  <article
                    key={a.id}
                    onClick={() => setReaderAlert(a)}
                    className={`crt-card cursor-pointer rounded-xl p-5 transition hover:border-[#36435C] ${
                      a.acknowledged ? 'opacity-65' : ''
                    }`}
                  >
                    <div className="flex items-start justify-between gap-3">
                      <div className="flex min-w-0 flex-wrap items-center gap-2">
                        {!a.acknowledged && (
                          <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-[#F5B700]" aria-label="Unread" />
                        )}
                        <span
                          className={`rounded px-1.5 py-0.5 font-mono text-[10px] font-semibold uppercase ${sevBadge(a.severity)}`}
                        >
                          {a.severity}
                        </span>
                        <h3 className="font-display text-sm font-semibold text-white">{a.title}</h3>
                      </div>
                      <span className="shrink-0 font-mono text-[11px] text-[#6B768C]">
                        {(a.createdAt || '').slice(0, 10)}
                      </span>
                    </div>

                    {(a.summary || a.why) && (
                      <p className="mt-2 line-clamp-2 text-[13px] leading-relaxed text-[#CBD5E1]">
                        {a.summary || a.why}
                      </p>
                    )}

                    <div className="mt-3.5 flex flex-wrap items-center gap-2.5 text-xs">
                      {metaParts.length > 0 && (
                        <span className="font-mono text-[11px] text-[#8E99AF]">
                          {metaParts.join(' · ')}
                        </span>
                      )}
                      {latestOutcome && (
                        <span
                          className={`rounded-full px-2 py-0.5 font-mono text-[10px] font-semibold ${
                            latestOutcome.verdict === 'win'
                              ? 'bg-[#22C55E]/15 text-[#4ADE80]'
                              : latestOutcome.verdict === 'loss'
                              ? 'bg-rose-500/15 text-rose-300'
                              : 'bg-[#F5B700]/15 text-[#F5B700]'
                          }`}
                        >
                          {latestOutcome.verdict} · {latestOutcome.headline.slice(0, 50)}
                        </span>
                      )}
                      {a.screenshots?.length > 0 && (
                        <span className="text-[11px] text-[#8E99AF]">
                          {a.screenshots.length} screenshot{a.screenshots.length === 1 ? '' : 's'}
                        </span>
                      )}
                      <span className="ml-auto text-xs font-medium text-[#F5B700]">Open →</span>
                    </div>
                  </article>
                );
              })
            )}
          </div>
        </div>

        {/* Single Consolidated Directives Card (no nested cards) */}
        <div>
          <h2 className="mb-3.5 font-display text-base font-semibold text-white">Directives</h2>
          <div className="crt-card rounded-xl">
            <form onSubmit={handleQueueDirective} className="space-y-3 p-5">
              <label htmlFor="directive-input" className="block text-xs font-medium text-[#CBD5E1]">
                Instruct the next run
              </label>
              <textarea
                id="directive-input"
                rows={3}
                value={directiveText}
                onChange={(e) => setDirectiveText(e.target.value)}
                placeholder="e.g. Hold off on ad timing tweaks until weekend traffic lands..."
                className="w-full rounded-lg border border-[#242C3D] bg-[#080B10] p-2.5 text-xs text-[#F3F5F9] placeholder-[#6B768C] focus:border-[#F5B700] focus:outline-none"
                required
              />
              <button
                type="submit"
                className="inline-flex w-full items-center justify-center gap-1.5 rounded-lg bg-[#F5B700] px-3 py-2 text-xs font-semibold text-[#0B0E14] transition hover:bg-[#FFCA28]"
              >
                <Send className="h-3.5 w-3.5" /> Add Directive
              </button>
              <p className="text-[11px] text-[#6B768C]">
                Queued instructions run before the agent&apos;s next pass.
              </p>
            </form>

            <div className="border-t border-[#1E2534] px-5 py-4">
              {directives.length === 0 ? (
                <div className="text-xs text-[#6B768C]">No pending directives.</div>
              ) : (
                <div className="divide-y divide-[#1E2534]">
                  {directives.map((d) => (
                    <div
                      key={d.id}
                      className={`py-3 first:pt-0 last:pb-0 text-xs ${d.status === 'resolved' ? 'opacity-55' : ''}`}
                    >
                      <div className="flex items-center justify-between gap-2 text-[11px]">
                        <span
                          className={`font-medium ${
                            d.status === 'resolved' ? 'text-[#4ADE80]' : 'text-[#F5B700]'
                          }`}
                        >
                          {d.status === 'resolved' ? 'Resolved' : 'Pending'}
                        </span>
                        <span className="font-mono text-[10px] text-[#6B768C]">
                          {(d.createdAt || '').slice(0, 10)}
                        </span>
                      </div>
                      <p className="mt-1 leading-relaxed text-[#E2E8F0]">{d.text}</p>
                      {d.resolution && (
                        <div className="mt-1 text-[11px] text-[#8E99AF]">{d.resolution}</div>
                      )}
                      {d.status !== 'resolved' && (
                        <button
                          type="button"
                          onClick={() => handleResolveDirective(d.id)}
                          className="mt-2 text-[11px] font-medium text-[#8E99AF] hover:text-white"
                        >
                          Mark resolved
                        </button>
                      )}
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        </div>
      </div>

      {/* Full Patch Note Reader Modal */}
      {readerAlert && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
          <div className="absolute inset-0 bg-black/80" onClick={() => setReaderAlert(null)} />
          <div className="relative z-10 flex max-h-[90vh] w-full max-w-3xl flex-col rounded-2xl border border-[#2B354A] bg-[#12161F] shadow-2xl">
            <div className="flex items-start justify-between gap-4 border-b border-[#1E2534] px-6 py-4">
              <div className="min-w-0">
                <div className="mb-1.5 flex items-center gap-2">
                  <span className={`rounded px-1.5 py-0.5 font-mono text-[10px] font-semibold uppercase ${sevBadge(readerAlert.severity)}`}>
                    {readerAlert.severity}
                  </span>
                  <span className="text-[11px] text-[#8E99AF]">
                    {readerAlert.acknowledged ? 'Read' : 'Unread'}
                  </span>
                </div>
                <h2 className="font-display text-lg font-bold text-white">{readerAlert.title}</h2>
                {formatMeta(readerAlert).length > 0 && (
                  <div className="mt-1 font-mono text-xs text-[#8E99AF]">
                    {formatMeta(readerAlert).join(' · ')}
                  </div>
                )}
              </div>
              <button
                type="button"
                aria-label="Close patch note"
                onClick={() => setReaderAlert(null)}
                className="rounded-lg p-1.5 text-[#8E99AF] hover:bg-[#181E2B] hover:text-white"
              >
                <X className="h-5 w-5" />
              </button>
            </div>

            <div className="flex-1 overflow-y-auto px-6 py-5">
              {readerAlert.outcomes?.length > 0 && (
                <div className="mb-5 divide-y divide-[#1E2534] rounded-xl border border-[#222B3C] bg-[#0E121B]">
                  {readerAlert.outcomes.map((o) => (
                    <div key={o.id} className="p-3.5 text-xs">
                      <div className="mb-1 flex flex-wrap items-center gap-2">
                        <span
                          className={`rounded-full px-2 py-0.5 font-mono text-[10px] font-semibold uppercase ${
                            o.verdict === 'win'
                              ? 'bg-[#22C55E]/15 text-[#4ADE80]'
                              : o.verdict === 'loss'
                              ? 'bg-rose-500/15 text-rose-300'
                              : 'bg-[#F5B700]/15 text-[#F5B700]'
                          }`}
                        >
                          {o.verdict}
                        </span>
                        <strong className="font-medium text-white">
                          {o.kind === 'ab_test' ? 'A/B Test' : 'Before vs After'}
                        </strong>
                        {o.recordedByRun && (
                          <span className="font-mono text-[11px] text-[#6B768C]">{o.recordedByRun}</span>
                        )}
                      </div>
                      <div className="font-medium text-[#F3F5F9]">{o.headline}</div>
                      {o.details && <div className="mt-1 text-[#8E99AF]">{o.details}</div>}
                    </div>
                  ))}
                </div>
              )}

              <SafeMarkdown
                md={readerAlert.body || [readerAlert.summary, readerAlert.why].filter(Boolean).join('\n\n')}
              />

              {readerAlert.screenshots?.length > 0 && (
                <div className="mt-6">
                  <h3 className="mb-2.5 text-xs font-semibold text-[#CBD5E1]">Screenshots</h3>
                  <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                    {readerAlert.screenshots.map((s, idx) => {
                      const url = screenshotUrl(gameId, s.path);
                      if (!url) return null;
                      return (
                        <button
                          key={idx}
                          type="button"
                          onClick={() => setLightbox({ label: s.label, url })}
                          className="overflow-hidden rounded-xl border border-[#222B3C] bg-[#080B10] text-left transition hover:border-[#F5B700]/60"
                        >
                          <div className="flex items-center justify-between border-b border-[#1E2534] bg-[#0E121B] px-3 py-1.5 text-[11px] text-[#CBD5E1]">
                            <span>{s.label}</span>
                            <span className="text-[10px] font-medium text-[#F5B700]">Enlarge</span>
                          </div>
                          <div className="p-2">
                            <img src={url} alt={s.label} className="w-full rounded border border-[#1E2534]" />
                          </div>
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}

              {readerAlert.files?.length > 0 && (
                <div className="mt-6">
                  <h3 className="mb-2 text-xs font-semibold text-[#CBD5E1]">Changed files</h3>
                  <div className="flex flex-wrap gap-1.5">
                    {readerAlert.files.map((f) => (
                      <code
                        key={f}
                        className="rounded border border-[#222B3C] bg-[#080B10] px-2 py-0.5 font-mono text-[11px] text-[#E2E8F0]"
                      >
                        {f}
                      </code>
                    ))}
                  </div>
                </div>
              )}

              {readerAlert.revertCommand && (
                <div className="mt-6">
                  <h3 className="mb-1.5 text-xs font-semibold text-[#CBD5E1]">Revert command</h3>
                  <pre className="rounded-lg border border-[#222B3C] bg-[#080B10] p-3 font-mono text-xs text-[#E2E8F0]">
                    {readerAlert.revertCommand}
                  </pre>
                </div>
              )}
            </div>

            <div className="flex flex-wrap items-center gap-2 rounded-b-2xl border-t border-[#1E2534] bg-[#0E121B] px-6 py-3.5">
              <button
                type="button"
                onClick={() => handleAck(readerAlert)}
                className="rounded-lg border border-[#2B354A] bg-[#181E2B] px-3 py-1.5 text-xs font-medium text-[#E2E8F0] hover:border-[#3A465E]"
              >
                {readerAlert.acknowledged ? 'Mark unread' : 'Mark read'}
              </button>
              {readerAlert.runId && (
                <button
                  type="button"
                  onClick={() => openSession(readerAlert.runId)}
                  className="rounded-lg border border-[#2B354A] bg-[#181E2B] px-3 py-1.5 text-xs font-medium text-[#E2E8F0] hover:border-[#3A465E]"
                >
                  Session report
                </button>
              )}
              {(readerAlert.commit || readerAlert.version) && (
                <button
                  type="button"
                  onClick={() => handleRevert(readerAlert)}
                  className="ml-auto inline-flex items-center gap-1.5 rounded-lg border border-rose-500/40 bg-rose-500/12 px-3.5 py-1.5 text-xs font-medium text-rose-200 hover:bg-rose-500/20"
                >
                  <RotateCcw className="h-3.5 w-3.5" /> Queue revert
                </button>
              )}
            </div>
          </div>
        </div>
      )}

      {/* Screenshot Lightbox */}
      {lightbox && (
        <div className="fixed inset-0 z-[60] flex items-center justify-center p-4">
          <div className="absolute inset-0 bg-black/85" onClick={() => setLightbox(null)} />
          <div className="relative z-10 max-h-[92vh] max-w-5xl overflow-auto rounded-2xl border border-[#2B354A] bg-[#12161F] p-4">
            <div className="mb-2 flex items-center justify-between">
              <strong className="text-sm font-medium text-white">{lightbox.label}</strong>
              <button
                type="button"
                aria-label="Close screenshot"
                onClick={() => setLightbox(null)}
                className="rounded p-1 text-[#8E99AF] hover:text-white"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <img src={lightbox.url} alt={lightbox.label} className="max-w-full rounded-lg border border-[#222B3C]" />
          </div>
        </div>
      )}

      {/* Session Report Modal */}
      {sessionModal && (
        <div className="fixed inset-0 z-[60] flex items-center justify-center p-4">
          <div className="absolute inset-0 bg-black/80" onClick={() => setSessionModal(null)} />
          <div className="relative z-10 flex max-h-[88vh] w-full max-w-4xl flex-col rounded-2xl border border-[#2B354A] bg-[#12161F]">
            <div className="flex items-center justify-between border-b border-[#1E2534] px-5 py-3.5">
              <strong className="font-mono text-xs text-white">{sessionModal.title}</strong>
              <button
                type="button"
                aria-label="Close session report"
                onClick={() => setSessionModal(null)}
                className="rounded p-1 text-[#8E99AF] hover:text-white"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <pre className="flex-1 overflow-auto bg-[#080B10] p-5 font-mono text-xs whitespace-pre-wrap text-[#E2E8F0]">
              {sessionModal.content}
            </pre>
          </div>
        </div>
      )}
    </div>
  );
}
