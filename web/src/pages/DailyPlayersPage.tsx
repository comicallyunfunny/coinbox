import React, { useCallback, useEffect, useState } from 'react';
import { RefreshCw } from 'lucide-react';
import { StackedBarChart } from '../components/StackedBarChart';
import { api, formatRelativeTime, formatShortDate } from '../lib/api';
import { getPlatformMeta, type DailyPlayersPayload } from '../types';

export function DailyPlayersPage({ gameId }: { gameId: string }) {
  const [data, setData] = useState<DailyPlayersPayload | null>(null);
  const [metric, setMetric] = useState<'players' | 'sessions'>('players');
  const [windowDays, setWindowDays] = useState<'7' | '14' | '30' | 'all'>('14');
  const [autoRefresh, setAutoRefresh] = useState(true);

  const load = useCallback(
    async (refresh = false) => {
      const tzOffsetMin = new Date().getTimezoneOffset();
      const res = await api<DailyPlayersPayload>(
        `/api/games/${encodeURIComponent(gameId)}/daily-players?days=${windowDays}&tzOffsetMin=${tzOffsetMin}${refresh ? '&refresh=1' : ''}`
      );
      setData(res);
    },
    [gameId, windowDays]
  );

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    if (!autoRefresh) return;
    const id = setInterval(() => {
      if (document.visibilityState === 'visible') void load();
    }, 15_000);
    return () => clearInterval(id);
  }, [autoRefresh, load]);

  if (!data) {
    return <div className="p-6 text-xs text-[#8E99AF]">Loading players...</div>;
  }

  const s = data.summary;
  const platforms = data.platforms || [];
  const todayVal = metric === 'sessions' ? s.todaySessions : s.todayPlayers;
  const periodTotal = metric === 'sessions' ? s.periodSessions : s.periodPlayerDays;
  const avgDaily = data.windowDays > 0 ? Math.round((periodTotal / data.windowDays) * 10) / 10 : 0;

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-3">
          <h2 className="font-display text-base font-semibold text-white">Daily Players</h2>
          <span className="inline-flex items-center gap-1.5 text-xs text-[#8E99AF]">
            <span
              className={`h-1.5 w-1.5 rounded-full ${
                data.liveConnected ? 'dot-live bg-[#22C55E]' : 'bg-[#F5B700]'
              }`}
            />
            {data.liveConnected ? (
              <>
                Live
                <span className="text-[#4B5568]">·</span>
                {formatRelativeTime(s.lastEventAt)}
              </>
            ) : data.hasBaseline ? (
              'Baseline'
            ) : (
              'Offline'
            )}
          </span>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div className="flex rounded-lg border border-[#222B3C] bg-[#0E121B] p-0.5">
            {(['players', 'sessions'] as const).map((m) => (
              <button
                key={m}
                type="button"
                onClick={() => setMetric(m)}
                className={`rounded-md px-2.5 py-1 text-xs font-medium capitalize transition ${
                  metric === m ? 'bg-[#181E2B] text-white' : 'text-[#8E99AF] hover:text-white'
                }`}
              >
                {m}
              </button>
            ))}
          </div>
          <div className="flex rounded-lg border border-[#222B3C] bg-[#0E121B] p-0.5">
            {(['7', '14', '30', 'all'] as const).map((w) => (
              <button
                key={w}
                type="button"
                onClick={() => setWindowDays(w)}
                className={`rounded-md px-2.5 py-1 font-mono text-[11px] font-medium transition ${
                  windowDays === w ? 'bg-[#181E2B] text-white' : 'text-[#8E99AF] hover:text-white'
                }`}
              >
                {w === 'all' ? 'All' : `${w}d`}
              </button>
            ))}
          </div>
          <button
            type="button"
            onClick={() => setAutoRefresh((v) => !v)}
            className="rounded-lg border border-[#222B3C] bg-[#12161F] px-2.5 py-1 text-xs font-medium text-[#CBD5E1] hover:border-[#36435C]"
          >
            {autoRefresh ? 'Auto' : 'Paused'}
          </button>
          <button
            type="button"
            onClick={() => void load(true)}
            aria-label="Refresh player metrics"
            className="inline-flex items-center gap-1 rounded-lg border border-[#222B3C] bg-[#12161F] px-2.5 py-1 text-xs font-medium text-[#CBD5E1] hover:border-[#36435C]"
          >
            <RefreshCw className="h-3.5 w-3.5" />
          </button>
        </div>
      </div>

      {!data.liveConnected && !data.hasBaseline && data.telemetryError && (
        <div className="rounded-xl border border-[#F5B700]/35 bg-[#F5B700]/8 px-4 py-2.5 text-xs text-[#FDE68A]">
          Live telemetry unavailable ({data.telemetryError}). Configure telemetry in Setup.
        </div>
      )}

      {/* Single Unified Metric Rail */}
      <div className="crt-card grid grid-cols-2 divide-y divide-[#1E2534] rounded-xl sm:divide-y-0 lg:grid-cols-4 lg:divide-x">
        <div className="p-5">
          <div className="text-xs font-medium text-[#8E99AF]">Today ({metric})</div>
          <div className="highscore-num mt-1.5 text-3xl font-bold text-white">{todayVal}</div>
        </div>
        <div className="p-5">
          <div className="text-xs font-medium text-[#8E99AF]">Active (15m)</div>
          <div
            className={`highscore-num mt-1.5 text-3xl font-bold ${
              s.activeSessions15m > 0 ? 'text-[#22C55E]' : 'text-white'
            }`}
          >
            {s.activeSessions15m}
          </div>
        </div>
        <div className="p-5">
          <div className="text-xs font-medium text-[#8E99AF]">{data.windowDays}d total</div>
          <div className="highscore-num mt-1.5 text-3xl font-bold text-white">{periodTotal}</div>
          {s.peakDay && (
            <div className="mt-1 font-mono text-[11px] text-[#6B768C]">
              Peak {s.peakDay.players} ({formatShortDate(s.peakDay.date)})
            </div>
          )}
        </div>
        <div className="p-5">
          <div className="text-xs font-medium text-[#8E99AF]">Daily avg</div>
          <div className="highscore-num mt-1.5 text-3xl font-bold text-white">{avgDaily}</div>
        </div>
      </div>

      {/* Chart + Single Platform Share Bar & Legend */}
      <div className="crt-card rounded-xl p-5">
        <div className="mb-4 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <h3 className="font-display text-sm font-semibold text-white">
              {metric === 'sessions' ? 'Daily sessions' : 'Daily unique players'}
            </h3>
            {platforms.length > 0 && (
              <div className="flex flex-wrap items-center gap-4 text-xs">
                {platforms.map((p) => {
                  const meta = getPlatformMeta(p);
                  const val = s.platformTotals?.[p]?.[metric] ?? 0;
                  const pct = periodTotal > 0 ? Math.round((val / periodTotal) * 100) : 0;
                  return (
                    <span key={p} className="inline-flex items-center gap-1.5 text-[#CBD5E1]">
                      <span className="h-2.5 w-2.5 rounded-sm" style={{ background: meta.color }} />
                      <span>{meta.label}</span>
                      <span className="font-mono text-[11px] text-[#8E99AF]">
                        {val} ({pct}%)
                      </span>
                    </span>
                  );
                })}
              </div>
            )}
          </div>

          {platforms.length > 0 && periodTotal > 0 && (
            <div className="flex h-1.5 w-full overflow-hidden rounded-full bg-[#1E2534]">
              {platforms.map((p) => {
                const val = s.platformTotals?.[p]?.[metric] ?? 0;
                const pct = (val / periodTotal) * 100;
                if (pct <= 0) return null;
                return (
                  <div
                    key={p}
                    style={{ width: `${pct}%`, background: getPlatformMeta(p).color }}
                    title={`${getPlatformMeta(p).label}: ${val}`}
                  />
                );
              })}
            </div>
          )}
        </div>
        <StackedBarChart data={data} metric={metric} />
      </div>

      {/* Breakdown Table with Right-Aligned Numerals */}
      <div className="crt-card rounded-xl p-5">
        <div className="mb-3 flex items-center justify-between">
          <h3 className="font-display text-sm font-semibold text-white">Daily Breakdown</h3>
          <span className="font-mono text-[11px] text-[#6B768C]">{data.days.length} days</span>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full text-left text-xs">
            <thead className="border-b border-[#1E2534] text-[11px] font-medium text-[#8E99AF]">
              <tr>
                <th className="py-2 pr-4">Date</th>
                <th className="py-2 pr-4 text-right">Players</th>
                <th className="py-2 pr-4 text-right">Sessions</th>
                {platforms.map((p) => (
                  <th key={p} className="py-2 pr-4 text-right">
                    {getPlatformMeta(p).label}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody className="divide-y divide-[#1E2534]">
              {[...data.days].reverse().map((d) => (
                <tr key={d.date} className={d.isToday ? 'bg-[#F5B700]/5' : ''}>
                  <td className="py-2.5 pr-4 font-mono text-white">
                    {d.date}
                    {d.isToday && (
                      <span className="ml-2 rounded bg-[#F5B700] px-1.5 py-0.5 text-[9px] font-bold text-[#0B0E14]">
                        TODAY
                      </span>
                    )}
                    {!d.isToday && !d.isLive && d.totalPlayers > 0 && (
                      <span className="ml-2 rounded border border-[#2B354A] bg-[#181E2B] px-1.5 py-0.5 text-[9px] font-medium text-[#8E99AF]">
                        Baseline
                      </span>
                    )}
                  </td>
                  <td className="highscore-num py-2.5 pr-4 text-right font-semibold text-white">
                    {d.totalPlayers}
                  </td>
                  <td className="highscore-num py-2.5 pr-4 text-right text-[#CBD5E1]">
                    {d.totalSessions}
                  </td>
                  {platforms.map((p) => {
                    const c = d.byPlatform?.[p] || { players: 0, sessions: 0 };
                    return (
                      <td key={p} className="highscore-num py-2.5 pr-4 text-right text-[#CBD5E1]">
                        {c.players}
                      </td>
                    );
                  })}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}
