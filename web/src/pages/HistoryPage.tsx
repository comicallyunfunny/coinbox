import React, { useState } from 'react';
import { X } from 'lucide-react';
import { api } from '../lib/api';
import type { GameStatePayload } from '../types';

export function HistoryPage({
  gameState,
  onToast,
}: {
  gameState: GameStatePayload;
  onToast: (m: string, e?: boolean) => void;
}) {
  const [modal, setModal] = useState<{ title: string; content: string } | null>(null);
  const runs = [...(gameState.historyIndex.runs || [])].reverse();

  const openReport = async (filename: string) => {
    try {
      const res = await api<{ filename: string; content: string }>(
        `/api/games/${encodeURIComponent(gameState.game.id)}/sessions/${encodeURIComponent(filename)}`
      );
      setModal({ title: res.filename, content: res.content });
    } catch (err: any) {
      onToast(err.message, true);
    }
  };

  return (
    <div className="crt-card rounded-xl p-5">
      <div className="mb-4 flex items-center justify-between">
        <h2 className="font-display text-base font-semibold text-white">Run History</h2>
        <span className="font-mono text-xs text-[#8E99AF]">
          {runs.length} run{runs.length === 1 ? '' : 's'}
        </span>
      </div>
      <div className="overflow-x-auto">
        <table className="w-full text-left text-xs">
          <thead className="border-b border-[#1E2534] text-[11px] font-medium text-[#8E99AF]">
            <tr>
              <th className="py-2 pr-3">Run</th>
              <th className="py-2 pr-3">Date</th>
              <th className="py-2 pr-3">Version</th>
              <th className="py-2 pr-3">Type</th>
              <th className="py-2 pr-3">Published</th>
              <th className="py-2 pr-3 text-right">Ads/Play</th>
              <th className="py-2 pr-3 text-right">Avg Min</th>
              <th className="py-2 pr-3 text-right">Bounce</th>
              <th className="py-2 pr-3 text-right">Retention</th>
              <th className="py-2">Summary</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-[#1E2534]">
            {runs.length === 0 ? (
              <tr>
                <td colSpan={10} className="py-10 text-center text-xs text-[#6B768C]">
                  No runs yet. Click Run Agent to start your first pass.
                </td>
              </tr>
            ) : (
              runs.map((r) => (
                <tr
                  key={r.runId}
                  onClick={() => r.sessionFile && void openReport(r.sessionFile)}
                  className="cursor-pointer transition hover:bg-[#181E2B]/70"
                >
                  <td className="py-2.5 pr-3 font-mono text-[#F5B700]">{r.runId}</td>
                  <td className="py-2.5 pr-3 font-mono text-[#8E99AF]">{r.date}</td>
                  <td className="py-2.5 pr-3 font-mono text-[#E2E8F0]">
                    {r.version ? `v${r.version}` : '—'}
                  </td>
                  <td className="py-2.5 pr-3 capitalize text-[#CBD5E1]">{r.classification}</td>
                  <td className="py-2.5 pr-3">
                    <span className={r.published ? 'text-[#4ADE80]' : 'text-[#6B768C]'}>
                      {r.published ? 'Yes' : 'No'}
                    </span>
                  </td>
                  <td className="highscore-num py-2.5 pr-3 text-right">{r.metrics?.adShowsPerPlay ?? '—'}</td>
                  <td className="highscore-num py-2.5 pr-3 text-right">{r.metrics?.avgPlaytimeMinutes ?? '—'}</td>
                  <td className="highscore-num py-2.5 pr-3 text-right">
                    {r.metrics?.bounceRatePercent != null ? `${r.metrics.bounceRatePercent}%` : '—'}
                  </td>
                  <td className="highscore-num py-2.5 pr-3 text-right">
                    {r.metrics?.retentionPercent != null ? `${r.metrics.retentionPercent}%` : '—'}
                  </td>
                  <td className="py-2.5 text-[#CBD5E1]">{r.summary}</td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>

      {modal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
          <div className="absolute inset-0 bg-black/80" onClick={() => setModal(null)} />
          <div className="relative z-10 flex max-h-[88vh] w-full max-w-4xl flex-col rounded-2xl border border-[#2B354A] bg-[#12161F]">
            <div className="flex items-center justify-between border-b border-[#1E2534] px-5 py-3.5">
              <strong className="font-mono text-xs text-white">{modal.title}</strong>
              <button
                type="button"
                aria-label="Close session report"
                onClick={() => setModal(null)}
                className="rounded p-1 text-[#8E99AF] hover:text-white"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <pre className="flex-1 overflow-auto bg-[#080B10] p-5 font-mono text-xs whitespace-pre-wrap text-[#E2E8F0]">
              {modal.content}
            </pre>
          </div>
        </div>
      )}
    </div>
  );
}
