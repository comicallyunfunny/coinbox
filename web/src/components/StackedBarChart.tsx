import React from 'react';
import { formatShortDate } from '../lib/api';
import { getPlatformMeta, type DailyPlayersPayload } from '../types';

function computeNiceAxis(maxVal: number) {
  const raw = Math.max(1, Number(maxVal) || 1);
  const candidates = [1, 2, 5, 10, 20, 25, 50, 100, 200, 250, 500, 1000];
  let step = candidates[candidates.length - 1];
  for (const c of candidates) {
    if (c * 4 >= raw) {
      step = c;
      break;
    }
  }
  const yMax = Math.max(4, Math.ceil(raw / step) * step);
  const ticks: number[] = [];
  for (let v = 0; v <= yMax; v += step) ticks.push(v);
  return { yMax, ticks };
}

interface StackedBarChartProps {
  data: DailyPlayersPayload;
  metric: 'players' | 'sessions';
}

export function StackedBarChart({ data, metric }: StackedBarChartProps) {
  const [hovered, setHovered] = React.useState<number | null>(null);
  const days = data.days || [];
  const platforms = data.platforms || [];

  if (days.length === 0) {
    return <div className="py-10 text-center font-mono text-xs text-[#6B768C]">No player data available yet.</div>;
  }

  const w = 960;
  const h = 300;
  const padL = 44;
  const padR = 20;
  const padT = 24;
  const padB = 38;
  const plotW = w - padL - padR;
  const plotH = h - padT - padB;
  const baseY = padT + plotH;

  const totals = days.map((d) => (metric === 'sessions' ? d.totalSessions : d.totalPlayers));
  const maxVal = Math.max(0, ...totals);
  const { yMax, ticks } = computeNiceAxis(maxVal);
  const yAt = (v: number) => baseY - (v / yMax) * plotH;
  const slotW = plotW / days.length;
  const barW = Math.max(6, Math.min(46, slotW * 0.68));
  const labelEvery = days.length <= 16 ? 1 : days.length <= 32 ? 3 : Math.ceil(days.length / 10);

  const hoverDay = hovered !== null ? days[hovered] : null;

  return (
    <div className="relative w-full">
      <svg
        viewBox={`0 0 ${w} ${h}`}
        className="w-full overflow-visible"
        style={{ fontFamily: 'JetBrains Mono, ui-monospace, monospace' }}
      >
        {ticks.map((v) => {
          const y = yAt(v);
          return (
            <g key={v}>
              <line
                x1={padL}
                y1={y}
                x2={w - padR}
                y2={y}
                stroke={v === 0 ? '#303B52' : '#1E2534'}
                strokeWidth={v === 0 ? 1.2 : 1}
              />
              <text x={padL - 8} y={y + 4} textAnchor="end" fill="#8E99AF" fontSize="10.5">
                {v}
              </text>
            </g>
          );
        })}

        {days.map((d, i) => {
          const cx = padL + i * slotW + slotW / 2;
          const bx = cx - barW / 2;
          const total = totals[i];
          let curTopY = baseY;
          const nonZero = platforms.filter((p) => (d.byPlatform?.[p]?.[metric] ?? 0) > 0);
          const showX = d.isToday || i === 0 || i % labelEvery === 0;

          return (
            <g
              key={d.date}
              onMouseEnter={() => setHovered(i)}
              onMouseLeave={() => setHovered(null)}
              className="cursor-pointer"
            >
              {d.isToday && (
                <rect
                  x={padL + i * slotW + 1}
                  y={padT - 6}
                  width={Math.max(4, slotW - 2)}
                  height={plotH + 8}
                  rx="6"
                  fill="rgba(245, 183, 0, 0.08)"
                  stroke="rgba(245, 183, 0, 0.35)"
                  strokeDasharray="3 3"
                />
              )}
              {nonZero.map((p, idx) => {
                const val = d.byPlatform[p][metric];
                const segH = (val / yMax) * plotH;
                const y = curTopY - segH;
                curTopY = y;
                const meta = getPlatformMeta(p);
                return (
                  <rect
                    key={p}
                    x={bx}
                    y={y}
                    width={barW}
                    height={Math.max(1, segH)}
                    rx={idx === nonZero.length - 1 ? 3 : 0}
                    fill={meta.color}
                    stroke="#0B0E14"
                    strokeWidth={nonZero.length > 1 ? 0.7 : 0}
                  />
                );
              })}
              {total === 0 && (
                <rect
                  x={bx}
                  y={baseY - 2}
                  width={barW}
                  height={2}
                  rx={1}
                  fill={d.isToday ? '#F5B700' : '#2A3448'}
                  opacity={0.75}
                />
              )}
              {total > 0 && (days.length <= 20 || d.isToday || total === maxVal) && (
                <text
                  x={cx}
                  y={Math.max(12, curTopY - 6)}
                  textAnchor="middle"
                  fill={d.isToday ? '#F5B700' : '#CBD5E1'}
                  fontSize={d.isToday ? 11.5 : 10.5}
                  fontWeight={d.isToday ? 700 : 600}
                >
                  {total}
                </text>
              )}
              {showX && (
                <text
                  x={cx}
                  y={h - 12}
                  textAnchor="middle"
                  fill={d.isToday ? '#F5B700' : '#8E99AF'}
                  fontSize="10.5"
                  fontWeight={d.isToday ? 700 : 400}
                >
                  {d.isToday ? 'Today' : formatShortDate(d.date)}
                </text>
              )}
              <rect x={padL + i * slotW} y={padT - 8} width={slotW} height={plotH + 34} fill="transparent" />
            </g>
          );
        })}
      </svg>

      {hoverDay && (
        <div className="pointer-events-none absolute right-4 top-2 z-20 min-w-[220px] rounded-xl border border-[#F5B700]/50 bg-[#080B10]/95 p-3 text-xs shadow-2xl">
          <div className="mb-1 flex items-center justify-between gap-2">
            <strong className="font-display text-white">{formatShortDate(hoverDay.date)}</strong>
            <span className="font-mono text-[10px] text-[#8E99AF]">{hoverDay.date}</span>
          </div>
          <div className="mb-2 font-mono text-[11px] text-[#8E99AF]">
            {metric === 'sessions' ? hoverDay.totalSessions : hoverDay.totalPlayers} total {metric}
          </div>
          <div className="space-y-1">
            {platforms.map((p) => {
              const meta = getPlatformMeta(p);
              const c = hoverDay.byPlatform?.[p] || { players: 0, sessions: 0 };
              return (
                <div key={p} className="flex items-center justify-between gap-3">
                  <span className="inline-flex items-center gap-1.5 text-[#CBD5E1]">
                    <span className="h-2.5 w-2.5 rounded-sm" style={{ background: meta.color }} />
                    {meta.label}
                  </span>
                  <span className="font-mono font-semibold text-white">
                    {metric === 'sessions' ? c.sessions : c.players}
                    <span className="ml-1 font-normal text-[#6B768C]">
                      ({metric === 'sessions' ? `${c.players} plr` : `${c.sessions} sess`})
                    </span>
                  </span>
                </div>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
}
