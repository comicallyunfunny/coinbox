import React, { useState } from 'react';
import { ChevronDown, ChevronRight, Download, Pencil } from 'lucide-react';
import { KpiTrendChart } from '../components/KpiTrendChart';
import { api } from '../lib/api';
import type { GameStatePayload } from '../types';

interface MetricsPageProps {
  gameState: GameStatePayload;
  onRefresh: () => Promise<void>;
  onToast: (msg: string, isError?: boolean) => void;
}

function computeProgressPct(val: number | null, target: number, operator: '>' | '<'): number | null {
  if (val === null || !Number.isFinite(val) || !Number.isFinite(target) || target <= 0) return null;
  if (operator === '>') {
    return Math.max(0, Math.min(100, Math.round((val / target) * 100)));
  }
  if (val <= target) return 100;
  return Math.max(0, Math.min(100, Math.round((target / val) * 100)));
}

export function MetricsPage({ gameState, onRefresh, onToast }: MetricsPageProps) {
  const gameId = gameState.game.id;
  const runs = gameState.historyIndex.runs || [];
  const latest = runs.length ? runs[runs.length - 1] : null;
  const prog = gameState.targetProgression;
  const targets = prog.updatedTargets || {};
  const runSnapshots = prog.runSnapshots || {};
  const events = [...(prog.events || [])].reverse();
  const [showRules, setShowRules] = useState(events.length > 0);
  const [editingBaseline, setEditingBaseline] = useState(false);
  const [draft, setDraft] = useState<Record<string, string>>({});
  const [savingBaseline, setSavingBaseline] = useState(false);
  const [importingPlaygama, setImportingPlaygama] = useState(false);

  const baseline = gameState.baseline || null;
  const baselineMetrics = baseline?.metrics || null;
  const manualSet = new Set(baseline?.manualMetrics || []);
  const isPlaygamaSource = String(baseline?.source || '').toLowerCase().includes('playgama');

  const getBaselineValue = (key: string): number | null => {
    const raw = baselineMetrics?.[key];
    return typeof raw === 'number' && Number.isFinite(raw) ? raw : null;
  };

  const targetKeys = Object.keys(targets);
  const hasAnyBaselineValue = targetKeys.some((key) => getBaselineValue(key) !== null);
  const hasAnyMetricData = targetKeys.some(
    (key) =>
      runs.some((r) => r.metrics?.[key] !== null && r.metrics?.[key] !== undefined) ||
      getBaselineValue(key) !== null
  );

  const hasPlaygamaKeys =
    isPlaygamaSource &&
    targetKeys.some((key) => getBaselineValue(key) !== null && !manualSet.has(key));
  const hasManualKeys = targetKeys.some((key) => getBaselineValue(key) !== null && manualSet.has(key));
  const baselineBadge =
    hasPlaygamaKeys && hasManualKeys
      ? 'Baseline: Playgama + Manual'
      : hasPlaygamaKeys
      ? 'Baseline: Playgama'
      : hasManualKeys
      ? 'Baseline: Manual'
      : 'No baseline set';

  const openEditor = () => {
    const next: Record<string, string> = {};
    for (const key of targetKeys) {
      const val = getBaselineValue(key);
      next[key] = val !== null ? String(val) : '';
    }
    setDraft(next);
    setEditingBaseline(true);
  };

  const handleSaveBaseline = async (e: React.FormEvent) => {
    e.preventDefault();
    setSavingBaseline(true);
    try {
      const metricsPayload: Record<string, number | null> = {};
      for (const key of targetKeys) {
        const raw = String(draft[key] ?? '').trim();
        if (raw === '') {
          metricsPayload[key] = null;
        } else {
          const num = Number(raw);
          if (!Number.isFinite(num)) {
            onToast(`Enter a valid number for ${targets[key]?.label || key}.`, true);
            setSavingBaseline(false);
            return;
          }
          metricsPayload[key] = num;
        }
      }
      await api(`/api/games/${encodeURIComponent(gameId)}/baseline`, {
        method: 'PUT',
        body: JSON.stringify({ metrics: metricsPayload }),
      });
      await onRefresh();
      setEditingBaseline(false);
      onToast('Saved starting baseline metrics.');
    } catch (err: any) {
      onToast(err.message, true);
    } finally {
      setSavingBaseline(false);
    }
  };

  const handleImportPlaygama = async () => {
    setImportingPlaygama(true);
    try {
      const res = await api<{
        ok: boolean;
        imported?: boolean;
        skipped?: boolean;
        reason?: string;
        error?: string;
        baseline?: { metrics?: Record<string, number | null> };
      }>(`/api/games/${encodeURIComponent(gameId)}/playgama/import-baseline`, {
        method: 'POST',
        body: JSON.stringify({ force: true }),
      });
      if (!res.ok || res.error) {
        onToast(res.error || 'Could not import from Playgama.', true);
        return;
      }
      if (res.skipped && res.reason === 'no_application_id') {
        onToast('Match this game to a Playgama app in Platforms first.', true);
        return;
      }
      await onRefresh();
      if (res.baseline?.metrics) {
        const next: Record<string, string> = {};
        for (const key of targetKeys) {
          const val = res.baseline.metrics[key];
          next[key] = typeof val === 'number' && Number.isFinite(val) ? String(val) : '';
        }
        setDraft(next);
      }
      onToast('Imported starting baseline from Playgama.');
    } catch (err: any) {
      onToast(err.message, true);
    } finally {
      setImportingPlaygama(false);
    }
  };

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-2.5">
          <h2 className="font-display text-base font-semibold text-white">Metrics</h2>
          <span className="text-xs text-[#6B768C]">·</span>
          <span className="font-mono text-[11px] text-[#8E99AF]">{baselineBadge}</span>
        </div>
        <button
          type="button"
          onClick={() => (editingBaseline ? setEditingBaseline(false) : openEditor())}
          className="inline-flex items-center gap-1.5 rounded-lg border border-[#222B3C] bg-[#12161F] px-3 py-1.5 text-xs font-medium text-[#CBD5E1] transition hover:border-[#36435C] hover:text-white"
        >
          <Pencil className="h-3.5 w-3.5" />
          {hasAnyBaselineValue ? 'Edit baseline' : 'Set baseline'}
        </button>
      </div>

      {editingBaseline && (
        <form onSubmit={(e) => void handleSaveBaseline(e)} className="crt-card space-y-4 rounded-xl p-5">
          <div>
            <h3 className="font-display text-sm font-semibold text-white">Starting baseline metrics</h3>
            <p className="mt-0.5 text-xs text-[#8E99AF]">
              Enter your game&apos;s starting numbers before Coinbox runs, or import them from Playgama.
            </p>
          </div>

          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
            {Object.entries(targets).map(([key, t]) => (
              <label key={key} className="block space-y-1.5">
                <span className="block text-xs font-medium text-[#CBD5E1]">
                  {t.label}{' '}
                  <span className="font-mono text-[10px] text-[#6B768C]">({t.unit})</span>
                </span>
                <input
                  type="number"
                  step="any"
                  inputMode="decimal"
                  value={draft[key] ?? ''}
                  onChange={(e) => setDraft((prev) => ({ ...prev, [key]: e.target.value }))}
                  placeholder={`e.g. ${t.baselineValue}`}
                  className="w-full rounded-lg border border-[#242C3D] bg-[#080B10] px-3 py-2 font-mono text-xs text-white placeholder-[#4B5568] focus:border-[#F5B700] focus:outline-none"
                />
              </label>
            ))}
          </div>

          <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
            <div>
              {gameState.playgamaConnected && (
                <button
                  type="button"
                  disabled={importingPlaygama}
                  onClick={() => void handleImportPlaygama()}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-[#2B354A] bg-[#181E2B] px-3 py-1.5 text-xs font-medium text-[#CBD5E1] transition hover:border-[#3E4C66] hover:text-white disabled:opacity-50"
                >
                  <Download className="h-3.5 w-3.5" />
                  {importingPlaygama ? 'Importing…' : 'Import from Playgama'}
                </button>
              )}
            </div>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => setEditingBaseline(false)}
                className="rounded-lg border border-[#222B3C] bg-[#0E121B] px-3 py-1.5 text-xs font-medium text-[#8E99AF] hover:text-white"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={savingBaseline}
                className="rounded-lg bg-[#F5B700] px-3.5 py-1.5 text-xs font-semibold text-[#0B0E14] transition hover:bg-[#FFCA28] disabled:opacity-50"
              >
                {savingBaseline ? 'Saving…' : 'Save baseline'}
              </button>
            </div>
          </div>
        </form>
      )}

      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-4">
        {Object.entries(targets).map(([key, t]) => {
          const runVal = latest?.metrics?.[key] ?? null;
          const baseVal = getBaselineValue(key);
          const val = runVal !== null ? runVal : baseVal;
          const isFromBaseline = runVal === null && baseVal !== null;
          const met =
            val === null ? null : t.operator === '>' ? val > t.value : val < t.value;
          const unitSuffix = t.unit === '%' ? '%' : ` ${t.unit}`;
          const baselineVal = Number.isFinite(Number(t.baselineValue)) ? t.baselineValue : t.value;
          const ratcheted = Boolean(t.ratcheted || t.value !== baselineVal);
          const pct = computeProgressPct(val, t.value, t.operator);
          const sourceLabel = manualSet.has(key)
            ? 'Manual baseline'
            : isPlaygamaSource
            ? 'Playgama baseline'
            : 'Starting baseline';

          return (
            <div key={key} className="crt-card rounded-xl p-5">
              <div className="flex items-start justify-between gap-2">
                <span className="text-xs font-medium text-[#8E99AF]">{t.label}</span>
                {ratcheted && (
                  <span className="shrink-0 rounded bg-[#22C55E]/15 px-1.5 py-0.5 font-mono text-[9px] font-semibold text-[#4ADE80]">
                    {t.operator === '<' ? 'Tightened' : 'Raised'}
                  </span>
                )}
              </div>

              <div
                className={`highscore-num my-2.5 text-3xl font-bold ${
                  met === null ? 'text-[#CBD5E1]' : met ? 'text-[#22C55E]' : 'text-[#F5B700]'
                }`}
              >
                {val === null ? '—' : `${val}${t.unit === '%' ? '%' : ''}`}
              </div>

              {pct !== null && (
                <div className="mb-3 h-1 w-full overflow-hidden rounded-full bg-[#1E2534]">
                  <div
                    className={`h-full rounded-full transition-all ${met ? 'bg-[#22C55E]' : 'bg-[#F5B700]'}`}
                    style={{ width: `${pct}%` }}
                  />
                </div>
              )}

              <div className="truncate font-mono text-[11px] text-[#8E99AF]">
                Target {t.operator} {t.value}{unitSuffix}
              </div>
              {isFromBaseline && (
                <div className="mt-0.5 font-mono text-[10px] text-[#6B768C]">{sourceLabel}</div>
              )}
              {val === null && (
                <button
                  type="button"
                  onClick={openEditor}
                  className="mt-1 text-[11px] font-medium text-[#F5B700] hover:underline"
                >
                  Set baseline
                </button>
              )}
              {!isFromBaseline && val !== null && ratcheted && (
                <div className="mt-0.5 font-mono text-[10px] text-[#6B768C]">
                  Baseline {t.operator} {baselineVal}{unitSuffix}
                </div>
              )}
            </div>
          );
        })}
      </div>

      {hasAnyMetricData ? (
        <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
          {Object.entries(targets).map(([key, t]) => {
            const baseVal = getBaselineValue(key);
            const baselineTarget = Number.isFinite(Number(t.baselineValue)) ? t.baselineValue : t.value;
            const runPoints = runs.map((r) => ({
              label: r.version ? `v${r.version}` : r.runId,
              value: r.metrics?.[key] ?? null,
              target: runSnapshots[r.runId]?.[key] ?? r.targets?.[key] ?? t.value,
            }));
            const points =
              baseVal !== null
                ? [{ label: 'Baseline', value: baseVal, target: baselineTarget }, ...runPoints]
                : runPoints;
            return (
              <KpiTrendChart
                key={key}
                title={t.label}
                points={points}
                activeTarget={t.value}
                baselineTarget={baselineTarget}
                unit={t.unit}
                operator={t.operator}
              />
            );
          })}
        </div>
      ) : (
        <div className="crt-card rounded-xl p-8 text-center">
          <p className="text-sm text-[#8E99AF]">
            No baseline or run metrics yet. Enter your game&apos;s starting values or import from Playgama to populate trends.
          </p>
          <div className="mt-4 flex flex-wrap items-center justify-center gap-2.5">
            <button
              type="button"
              onClick={openEditor}
              className="rounded-lg bg-[#F5B700] px-4 py-2 text-xs font-semibold text-[#0B0E14] transition hover:bg-[#FFCA28]"
            >
              Set starting baseline
            </button>
            {gameState.playgamaConnected && (
              <button
                type="button"
                disabled={importingPlaygama}
                onClick={() => void handleImportPlaygama()}
                className="inline-flex items-center gap-1.5 rounded-lg border border-[#2B354A] bg-[#181E2B] px-4 py-2 text-xs font-medium text-[#CBD5E1] transition hover:border-[#3E4C66] hover:text-white disabled:opacity-50"
              >
                <Download className="h-3.5 w-3.5" />
                {importingPlaygama ? 'Importing…' : 'Import from Playgama'}
              </button>
            )}
          </div>
        </div>
      )}

      {events.length > 0 && (
        <div className="crt-card rounded-xl p-5">
          <div className="mb-3 flex items-center justify-between">
            <h2 className="font-display text-sm font-semibold text-white">Target Adjustments</h2>
            <span className="font-mono text-[11px] text-[#8E99AF]">
              {events.length} adjustment{events.length === 1 ? '' : 's'}
            </span>
          </div>
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead className="border-b border-[#1E2534] text-[11px] font-medium text-[#8E99AF]">
                <tr>
                  <th className="py-2 pr-4">Run</th>
                  <th className="py-2 pr-4">Metric</th>
                  <th className="py-2 pr-4">Change</th>
                  <th className="py-2 text-right">Triggered by</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#1E2534]">
                {events.map((e, i) => (
                  <tr key={i}>
                    <td className="py-2.5 pr-4 font-mono text-[#F5B700]">{e.runId}</td>
                    <td className="py-2.5 pr-4 text-white">{e.label}</td>
                    <td className="py-2.5 pr-4 font-mono text-[#4ADE80]">
                      {e.operator} {e.from} → {e.operator} {e.to} {e.unit}
                    </td>
                    <td className="py-2.5 text-right font-mono text-[#8E99AF]">
                      {e.triggeredByValue} {e.unit} ({e.sessions} sess)
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      <div>
        <button
          type="button"
          onClick={() => setShowRules((v) => !v)}
          className="inline-flex items-center gap-1.5 text-xs font-medium text-[#8E99AF] hover:text-white"
        >
          {showRules ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />}
          Target rules ({Object.keys(targets).length} metrics)
        </button>

        {showRules && (
          <div className="crt-card mt-3 overflow-x-auto rounded-xl p-5">
            <table className="w-full text-left text-xs">
              <thead className="border-b border-[#1E2534] text-[11px] font-medium text-[#8E99AF]">
                <tr>
                  <th className="py-2 pr-4">Metric</th>
                  <th className="py-2 pr-4">Baseline</th>
                  <th className="py-2 pr-4">Active target</th>
                  <th className="py-2 pr-4 text-right">Min sessions</th>
                  <th className="py-2 text-right">Bound</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#1E2534]">
                {Object.entries(targets).map(([key, t]) => (
                  <tr key={key}>
                    <td className="py-2.5 pr-4 font-medium text-white">{t.label}</td>
                    <td className="py-2.5 pr-4 font-mono text-[#8E99AF]">
                      {t.operator} {t.baselineValue} {t.unit}
                    </td>
                    <td className="py-2.5 pr-4 font-mono font-medium text-[#F5B700]">
                      {t.operator} {t.value} {t.unit}
                    </td>
                    <td className="highscore-num py-2.5 pr-4 text-right text-[#8E99AF]">
                      {t.adaptive?.minSessionsForRatchet ?? 20}
                    </td>
                    <td className="py-2.5 text-right font-mono text-[#8E99AF]">
                      {t.operator === '<'
                        ? `Floor ${t.adaptive?.hardFloor ?? 'none'}`
                        : `Ceiling ${t.adaptive?.hardCeiling ?? 'none'}`}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
}
