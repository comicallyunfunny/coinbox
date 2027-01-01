import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Square, Terminal, X } from 'lucide-react';
import { api } from '../lib/api';
import type { AgentJob } from '../types';

interface SubagentDrawerProps {
  open: boolean;
  onClose: () => void;
  jobs: AgentJob[];
  onRefreshJobs: () => void;
  liveLogs: Record<string, Array<{ ts: string; stream: string; line: string }>>;
}

export function SubagentDrawer({ open, onClose, jobs, onRefreshJobs, liveLogs }: SubagentDrawerProps) {
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [detailLogs, setDetailLogs] = useState<Array<{ ts: string; stream: string; line: string }>>([]);
  const logContainerRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (selectedId && !jobs.some((j) => j.id === selectedId)) {
      setSelectedId(jobs[0]?.id || null);
      return;
    }
    if (!selectedId && jobs.length > 0) {
      const running = jobs.find((j) => j.status === 'running');
      setSelectedId((running || jobs[0]).id);
    }
  }, [jobs, selectedId]);

  useEffect(() => {
    if (!open || !selectedId) return;
    api<{ job: AgentJob }>(`/api/agents/jobs/${encodeURIComponent(selectedId)}`)
      .then((res) => setDetailLogs(res.job.logs || []))
      .catch(() => setDetailLogs([]));
  }, [open, selectedId]);

  const selectedJob = jobs.find((j) => j.id === selectedId) || null;
  const combinedLogs = useMemo(() => {
    if (!selectedId) return [];
    const seen = new Set<string>();
    const merged: Array<{ ts: string; stream: string; line: string }> = [];
    for (const entry of [...detailLogs, ...(liveLogs[selectedId] || [])]) {
      const key = `${entry.ts}|${entry.stream}|${entry.line}`;
      if (seen.has(key)) continue;
      seen.add(key);
      merged.push(entry);
    }
    return merged.slice(-250);
  }, [selectedId, detailLogs, liveLogs]);

  useEffect(() => {
    if (!open || selectedJob?.status !== 'running') return;
    const el = logContainerRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [open, selectedJob?.status, combinedLogs.length]);

  if (!open) return null;

  const handleCancel = async (id: string) => {
    await api(`/api/agents/jobs/${encodeURIComponent(id)}/cancel`, { method: 'POST' });
    onRefreshJobs();
  };

  return (
    <div className="fixed inset-0 z-50 flex justify-end">
      <div className="absolute inset-0 bg-black/70" onClick={onClose} />
      <div className="relative z-10 flex h-full w-full max-w-2xl flex-col border-l border-[#222B3C] bg-[#0E121B] shadow-2xl">
        <div className="flex items-center justify-between border-b border-[#1E2534] bg-[#12161F] px-5 py-3.5">
          <div className="flex items-center gap-2">
            <Terminal className="h-4 w-4 text-[#F5B700]" />
            <h2 className="font-display text-sm font-semibold text-white">Agent Console</h2>
          </div>
          <button
            type="button"
            aria-label="Close Agent Console"
            onClick={onClose}
            className="rounded-lg p-1.5 text-[#8E99AF] hover:bg-[#181E2B] hover:text-white"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="grid flex-1 grid-cols-1 overflow-hidden md:grid-cols-[220px_1fr]">
          <div className="divide-y divide-[#1E2534] overflow-y-auto border-r border-[#1E2534]">
            {jobs.length === 0 ? (
              <div className="p-4 text-xs text-[#6B768C]">No runs yet.</div>
            ) : (
              jobs.map((j) => (
                <button
                  key={j.id}
                  type="button"
                  onClick={() => setSelectedId(j.id)}
                  className={`w-full px-3.5 py-3 text-left text-xs transition ${
                    selectedId === j.id
                      ? 'bg-[#F5B700]/10 text-white'
                      : 'text-[#CBD5E1] hover:bg-[#12161F]'
                  }`}
                >
                  <div className="truncate font-medium">{j.title}</div>
                  <div className="mt-1 flex items-center justify-between font-mono text-[10px] text-[#8E99AF]">
                    <span>{j.cliId}</span>
                    <span
                      className={
                        j.status === 'running'
                          ? 'text-[#F5B700]'
                          : j.status === 'succeeded'
                          ? 'text-[#22C55E]'
                          : j.status === 'failed'
                          ? 'text-rose-400'
                          : 'text-[#6B768C]'
                      }
                    >
                      {j.status}
                    </span>
                  </div>
                </button>
              ))
            )}
          </div>

          <div className="flex flex-col overflow-hidden">
            {selectedJob ? (
              <>
                <div className="flex items-center justify-between border-b border-[#1E2534] bg-[#12161F] px-4 py-3">
                  <div className="min-w-0">
                    <div className="truncate text-xs font-semibold text-white">{selectedJob.title}</div>
                    <div className="font-mono text-[11px] text-[#8E99AF]">
                      {selectedJob.cliId}
                      {selectedJob.model ? ` · ${selectedJob.model}` : ''}
                      {selectedJob.currentAction ? ` · ${selectedJob.currentAction}` : ''}
                    </div>
                  </div>
                  {selectedJob.status === 'running' && (
                    <button
                      type="button"
                      onClick={() => handleCancel(selectedJob.id)}
                      className="inline-flex items-center gap-1 rounded-lg border border-rose-500/40 bg-rose-500/10 px-2.5 py-1 text-[11px] font-medium text-rose-200 hover:bg-rose-500/20"
                    >
                      <Square className="h-3 w-3" /> Stop
                    </button>
                  )}
                </div>
                <div
                  ref={logContainerRef}
                  className="flex-1 overflow-y-auto bg-[#080B10] p-4 font-mono text-[11px] leading-relaxed"
                >
                  {combinedLogs.length === 0 ? (
                    <div className="font-sans text-xs text-[#6B768C]">Waiting for output...</div>
                  ) : (
                    combinedLogs.map((l, i) => (
                      <div
                        key={i}
                        className={
                          l.stream === 'stderr'
                            ? 'text-rose-300'
                            : l.stream === 'system'
                            ? 'text-[#F5B700]'
                            : 'text-[#CBD5E1]'
                        }
                      >
                        <span className="mr-2 text-[#4B5568]">{l.ts.slice(11, 19)}</span>
                        {l.line}
                      </div>
                    ))
                  )}
                </div>
              </>
            ) : (
              <div className="p-6 text-xs text-[#6B768C]">Select a run to view logs.</div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
