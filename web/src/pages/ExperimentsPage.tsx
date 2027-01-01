import React, { useCallback, useEffect, useState } from 'react';
import { FlaskConical } from 'lucide-react';
import { api } from '../lib/api';

interface ExperimentsPayload {
  registryPath: string;
  maxActive: number;
  definitions: Array<{
    id: string;
    description: string;
    defaultVariant: string;
    variants: Array<{ id: string; weight: number }>;
  }>;
  telemetryConnected: boolean;
  telemetryError: string | null;
  results: Record<string, Record<string, any>>;
}

function DeltaBadge({
  current,
  baseline,
  unit,
  higherIsBetter = true,
  decimals = 1,
}: {
  current: number | null | undefined;
  baseline: number | null | undefined;
  unit: string;
  higherIsBetter?: boolean;
  decimals?: number;
}) {
  if (
    typeof current !== 'number' ||
    !Number.isFinite(current) ||
    typeof baseline !== 'number' ||
    !Number.isFinite(baseline)
  ) {
    return null;
  }
  const diff = current - baseline;
  if (Math.abs(diff) < Math.pow(10, -decimals) / 2) return null;
  const good = higherIsBetter ? diff > 0 : diff < 0;
  const formatted = `${diff > 0 ? '+' : ''}${diff.toFixed(decimals)}${unit}`;
  return (
    <span
      className={`ml-1.5 rounded px-1.5 py-0.5 font-mono text-[10px] font-semibold ${
        good ? 'bg-[#22C55E]/15 text-[#22C55E]' : 'bg-rose-500/15 text-rose-300'
      }`}
    >
      {formatted}
    </span>
  );
}

export function ExperimentsPage({
  gameId,
  onToast,
}: {
  gameId: string;
  onToast: (m: string, e?: boolean) => void;
}) {
  const [data, setData] = useState<ExperimentsPayload | null>(null);

  const load = useCallback(async () => {
    const res = await api<ExperimentsPayload>(`/api/games/${encodeURIComponent(gameId)}/experiments`);
    setData(res);
  }, [gameId]);

  useEffect(() => {
    void load();
  }, [load]);

  const queueDirective = async (text: string) => {
    try {
      await api(`/api/games/${encodeURIComponent(gameId)}/directives`, {
        method: 'POST',
        body: JSON.stringify({ text }),
      });
      onToast('Directive queued in Inbox.');
    } catch (err: any) {
      onToast(err.message, true);
    }
  };

  if (!data) return <div className="p-6 font-mono text-xs text-[#8E99AF]">Loading experiments...</div>;

  const allExpIds = Array.from(
    new Set([...data.definitions.map((d) => d.id), ...Object.keys(data.results || {})])
  );

  return (
    <div className="space-y-5">
      <div>
        <h2 className="font-display text-base font-semibold text-white">Experiments</h2>
        <p className="mt-0.5 text-xs text-[#8E99AF]">
          {data.definitions.length}/{data.maxActive} active slots
        </p>
      </div>

      {allExpIds.length === 0 ? (
        <div className="crt-card rounded-xl p-8 text-center">
          <FlaskConical className="mx-auto mb-3 h-8 w-8 text-[#4B5568]" />
          <p className="font-display text-sm font-semibold text-[#CBD5E1]">
            No active experiments detected yet.
          </p>
          <p className="mt-1 text-xs text-[#6B768C]">
            Add experiments to your game or ask your agent to start an A/B test.
          </p>
        </div>
      ) : (
        <div className="space-y-4">
          {allExpIds.map((expId) => {
            const def = data.definitions.find((d) => d.id === expId);
            const arms = data.results?.[expId] || {};
            const armNames = Array.from(
              new Set([...(def?.variants.map((v) => v.id) || []), ...Object.keys(arms)])
            );
            const controlArm = def?.defaultVariant || armNames[0] || '';
            const controlStats = arms[controlArm] || {};
            const controlHasSessions = (controlStats.sessions ?? 0) > 0;

            return (
              <div key={expId} className="crt-card rounded-xl p-5">
                <div className="mb-3 flex flex-wrap items-start justify-between gap-3">
                  <div>
                    <h3 className="font-mono text-sm font-bold text-[#F5B700]">{expId}</h3>
                    {def?.description && (
                      <p className="mt-1 text-xs text-[#8E99AF]">{def.description}</p>
                    )}
                  </div>
                  <div className="flex gap-2">
                    <button
                      onClick={() =>
                        void queueDirective(
                          `Stop experiment "${expId}" and keep default variant cleanly.`
                        )
                      }
                      className="rounded-lg border border-[#2B354A] bg-[#181E2B] px-2.5 py-1 font-mono text-[11px] font-semibold text-[#E2E8F0] hover:border-rose-500/60"
                    >
                      Queue Stop
                    </button>
                  </div>
                </div>
                <div className="overflow-x-auto">
                  <table className="w-full text-left text-xs">
                    <thead className="border-b border-[#1E2534] text-[11px] font-medium text-[#8E99AF]">
                      <tr>
                        <th className="py-2 pr-4">Arm</th>
                        <th className="py-2 pr-4 text-right">Weight</th>
                        <th className="py-2 pr-4 text-right">Sessions</th>
                        <th className="py-2 pr-4 text-right">Users</th>
                        <th className="py-2 pr-4 text-right">Avg Min</th>
                        <th className="py-2 pr-4 text-right">p50 Min</th>
                        <th className="py-2 pr-4 text-right">Bounce %</th>
                        <th className="py-2 pr-4 text-right">Ads/Play</th>
                        <th className="py-2 text-right">Action</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-[#1E2534]">
                      {armNames.map((arm) => {
                        const isControl = arm === controlArm;
                        const weight = def?.variants.find((v) => v.id === arm)?.weight;
                        const stats = arms[arm] || {};
                        const showDelta = !isControl && controlHasSessions && (stats.sessions ?? 0) > 0;
                        return (
                          <tr key={arm}>
                            <td className="py-2.5 pr-4 font-mono font-semibold text-white">
                              {arm}
                              {isControl && (
                                <span className="ml-2 rounded border border-[#242C3D] bg-[#080B10] px-1.5 py-0.5 text-[9px] font-medium text-[#8E99AF]">
                                  control
                                </span>
                              )}
                            </td>
                            <td className="highscore-num py-2.5 pr-4 text-right text-[#8E99AF]">
                              {weight !== undefined ? `${weight}%` : '—'}
                            </td>
                            <td className="highscore-num py-2.5 pr-4 text-right text-[#E2E8F0]">
                              {stats.sessions ?? 0}
                            </td>
                            <td className="highscore-num py-2.5 pr-4 text-right text-[#E2E8F0]">
                              {stats.users ?? 0}
                            </td>
                            <td className="highscore-num py-2.5 pr-4 text-right text-[#E2E8F0]">
                              {stats.avg_playtime_min ?? '—'}
                              {showDelta && (
                                <DeltaBadge
                                  current={stats.avg_playtime_min}
                                  baseline={controlStats.avg_playtime_min}
                                  unit="m"
                                  higherIsBetter
                                  decimals={1}
                                />
                              )}
                            </td>
                            <td className="highscore-num py-2.5 pr-4 text-right text-[#E2E8F0]">
                              {stats.p50_playtime_min ?? '—'}
                            </td>
                            <td className="highscore-num py-2.5 pr-4 text-right text-[#E2E8F0]">
                              {stats.bounce_rate_pct != null ? `${stats.bounce_rate_pct}%` : '—'}
                              {showDelta && (
                                <DeltaBadge
                                  current={stats.bounce_rate_pct}
                                  baseline={controlStats.bounce_rate_pct}
                                  unit="%"
                                  higherIsBetter={false}
                                  decimals={1}
                                />
                              )}
                            </td>
                            <td className="highscore-num py-2.5 pr-4 text-right text-[#E2E8F0]">
                              {stats.ads_per_play ?? '—'}
                              {showDelta && (
                                <DeltaBadge
                                  current={stats.ads_per_play}
                                  baseline={controlStats.ads_per_play}
                                  unit=""
                                  higherIsBetter
                                  decimals={2}
                                />
                              )}
                            </td>
                            <td className="py-2.5 text-right">
                              <button
                                type="button"
                                onClick={() =>
                                  void queueDirective(
                                    `Graduate winning arm "${arm}" for experiment "${expId}" and remove losing branches.`
                                  )
                                }
                                className="text-xs font-medium text-[#4ADE80] hover:underline"
                              >
                                Graduate
                              </button>
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
