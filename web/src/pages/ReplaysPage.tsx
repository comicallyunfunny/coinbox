import React, { useCallback, useEffect, useState } from 'react';
import { Film, Play, Video } from 'lucide-react';
import { api } from '../lib/api';

interface ReplaysPayload {
  telemetryConnected: boolean;
  telemetryError: string | null;
  sessions: Array<{
    session_ref: string;
    user_ref: string;
    platform_id: string;
    game_version: string;
    viewport: string | null;
    duration_seconds: number;
    is_bounced: boolean;
    has_error: boolean;
    session_start: string;
  }>;
  rendered: Array<{ file: string; size: number; mtime: string }>;
}

export function ReplaysPage({ gameId, onToast }: { gameId: string; onToast: (m: string, e?: boolean) => void }) {
  const [data, setData] = useState<ReplaysPayload | null>(null);
  const [renderingRef, setRenderingRef] = useState<string | null>(null);
  const [activeFile, setActiveFile] = useState<string | null>(null);
  const [speed, setSpeed] = useState(1);

  const load = useCallback(async () => {
    const res = await api<ReplaysPayload>(`/api/games/${encodeURIComponent(gameId)}/replays`);
    setData(res);
    if (!activeFile && res.rendered?.length) setActiveFile(res.rendered[0].file);
  }, [gameId, activeFile]);

  useEffect(() => {
    void load();
  }, [load]);

  const handleRender = async (sessionRef: string) => {
    setRenderingRef(sessionRef);
    try {
      const res = await api<{ videoFile: string }>(`/api/games/${encodeURIComponent(gameId)}/replays/render`, {
        method: 'POST',
        body: JSON.stringify({ sessionRef, speed }),
      });
      await load();
      if (res.videoFile) setActiveFile(res.videoFile);
      onToast('Replay video rendered!');
    } catch (err: any) {
      onToast(err.message, true);
    } finally {
      setRenderingRef(null);
    }
  };

  if (!data) return <div className="p-6 font-mono text-xs text-[#8E99AF]">Loading replays...</div>;

  const matchedSession = activeFile
    ? data.sessions.find((s) => activeFile.includes(s.session_ref.slice(0, 8))) || null
    : null;

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="font-display text-base font-semibold text-white">Player Replays</h2>
          <p className="text-xs text-[#8E99AF]">
            Watch recorded player sessions to spot bugs, drop-offs, and UX issues.
          </p>
        </div>
        <label className="flex items-center gap-2 font-mono text-xs text-[#CBD5E1]">
          Render speed
          <select
            value={speed}
            onChange={(e) => setSpeed(Number(e.target.value))}
            className="rounded-lg border border-[#2B354A] bg-[#080B10] px-2.5 py-1.5 font-mono text-xs text-white focus:border-[#F5B700] focus:outline-none"
          >
            <option value={1}>1x (real-time)</option>
            <option value={2}>2x</option>
            <option value={4}>4x</option>
          </select>
        </label>
      </div>

      {activeFile && (
        <div className="crt-card overflow-hidden rounded-xl">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#1E2534] bg-[#0E121B] px-4 py-2.5">
            <div className="flex items-center gap-2 font-mono text-xs">
              <span className="dot-live h-1.5 w-1.5 rounded-full bg-[#22C55E]" />
              <Film className="h-3.5 w-3.5 text-[#F5B700]" />
              <span className="text-white">{activeFile}</span>
            </div>
            <div className="flex items-center gap-2 font-mono text-[10px] text-[#8E99AF]">
              <span className="rounded border border-[#2B354A] bg-[#080B10] px-2 py-0.5 text-[#F5B700]">
                {speed}x
              </span>
              {matchedSession && (
                <>
                  <span>{matchedSession.platform_id}</span>
                  {matchedSession.viewport && <span>· {matchedSession.viewport}</span>}
                  <span>· {Math.round(matchedSession.duration_seconds)}s</span>
                  {matchedSession.has_error && (
                    <span className="rounded bg-rose-500/20 px-1.5 py-0.5 text-rose-300">ERR</span>
                  )}
                </>
              )}
            </div>
          </div>
          <div className="bg-[#080B10] p-4">
            <video
              key={activeFile}
              controls
              src={`/api/games/${encodeURIComponent(gameId)}/replays/file/${encodeURIComponent(activeFile)}`}
              className="max-h-[480px] w-full rounded-lg border border-[#1E2534] bg-black"
            />
          </div>
        </div>
      )}

      <div className="grid grid-cols-1 gap-4 lg:grid-cols-[1.5fr_1fr]">
        <div className="crt-card rounded-xl p-5">
          <h3 className="mb-3 font-display text-sm font-bold text-white">Replay-Capable Sessions</h3>
          {data.sessions.length === 0 ? (
            <div className="py-8 text-center text-xs text-[#6B768C]">
              <Video className="mx-auto mb-2 h-7 w-7 text-[#4B5568]" />
              No replay-enabled sessions recorded yet.
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead className="border-b border-[#242C3D] font-mono text-[10px] uppercase tracking-wider text-[#6B768C]">
                  <tr>
                    <th className="py-2 pr-3">Session</th>
                    <th className="py-2 pr-3">Platform</th>
                    <th className="py-2 pr-3">Viewport</th>
                    <th className="py-2 pr-3">Duration</th>
                    <th className="py-2">Action</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[#1E2534]">
                  {data.sessions.map((s) => (
                    <tr key={s.session_ref}>
                      <td className="py-2.5 pr-3 font-mono text-[#F5B700]">
                        sess_{s.session_ref.slice(0, 8)}
                        {s.has_error && (
                          <span className="ml-1.5 rounded bg-rose-500/20 px-1 py-0.5 text-[9px] font-bold text-rose-300">
                            ERR
                          </span>
                        )}
                      </td>
                      <td className="py-2.5 pr-3 text-[#CBD5E1]">{s.platform_id}</td>
                      <td className="py-2.5 pr-3 font-mono text-[#8E99AF]">{s.viewport || '-'}</td>
                      <td className="highscore-num py-2.5 pr-3 text-[#CBD5E1]">
                        {Math.round(s.duration_seconds)}s
                      </td>
                      <td className="py-2.5">
                        <button
                          onClick={() => void handleRender(s.session_ref)}
                          disabled={renderingRef === s.session_ref}
                          className="inline-flex items-center gap-1 rounded bg-[#F5B700] px-2.5 py-1 text-[11px] font-semibold text-[#0B0E14] transition hover:bg-[#FFCA28] disabled:opacity-50"
                        >
                          <Play className="h-3 w-3 fill-current" />{' '}
                          {renderingRef === s.session_ref ? 'Rendering...' : 'Render'}
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>

        <div className="crt-card rounded-xl p-5">
          <h3 className="mb-3 font-display text-sm font-bold text-white">Rendered Videos</h3>
          {data.rendered.length === 0 ? (
            <div className="font-mono text-xs text-[#6B768C]">No rendered videos yet.</div>
          ) : (
            <div className="space-y-2">
              {data.rendered.map((r) => (
                <button
                  key={r.file}
                  onClick={() => setActiveFile(r.file)}
                  className={`w-full rounded-lg border px-3 py-2.5 text-left text-xs transition ${
                    activeFile === r.file
                      ? 'border-[#F5B700]/60 bg-[#F5B700]/10 text-white'
                      : 'border-[#242C3D] bg-[#0E121B] text-[#CBD5E1] hover:border-[#3A465E]'
                  }`}
                >
                  <div className="truncate font-mono font-semibold">{r.file}</div>
                  <div className="mt-0.5 font-mono text-[10px] text-[#6B768C]">
                    {Math.round(r.size / 1024)} KB · {r.mtime.slice(0, 16).replace('T', ' ')}
                  </div>
                </button>
              ))}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
