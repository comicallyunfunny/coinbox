import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Check, Copy, ExternalLink, Github, Loader2, X } from 'lucide-react';
import { api } from '../lib/api';
import type { GithubAuthStatus } from '../types';

interface GithubConnectCardProps {
  compact?: boolean;
  refreshNonce?: number;
  triggerLoginNonce?: number;
  onStatusChanged?: (status: GithubAuthStatus) => void;
  onToast: (msg: string, isError?: boolean) => void;
}

export function GithubConnectCard({
  compact = false,
  refreshNonce = 0,
  triggerLoginNonce = 0,
  onStatusChanged,
  onToast,
}: GithubConnectCardProps) {
  const [status, setStatus] = useState<GithubAuthStatus | null>(null);
  const [showToken, setShowToken] = useState(false);
  const [tokenInput, setTokenInput] = useState('');
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState(false);
  const lastTriggerRef = useRef(triggerLoginNonce);
  const onStatusChangedRef = useRef(onStatusChanged);
  useEffect(() => {
    onStatusChangedRef.current = onStatusChanged;
  }, [onStatusChanged]);

  const applyStatus = useCallback((next: GithubAuthStatus) => {
    setStatus(next);
    onStatusChangedRef.current?.(next);
  }, []);

  const fetchStatus = useCallback(
    (forceRefresh = false) => {
      void api<GithubAuthStatus>(`/api/setup/github/status${forceRefresh ? '?refresh=1' : ''}`)
        .then((res) => {
          applyStatus(res);
          if (!res.ghInstalled && !res.connected) setShowToken(true);
        })
        .catch(() => {});
    },
    [applyStatus]
  );

  useEffect(() => {
    fetchStatus(refreshNonce > 0);
  }, [fetchStatus, refreshNonce]);

  useEffect(() => {
    const es = new EventSource('/api/agents/stream');
    es.addEventListener('github:auth', (ev) => {
      try {
        const next = JSON.parse((ev as MessageEvent).data) as GithubAuthStatus;
        applyStatus(next);
      } catch {
        // ignore
      }
    });
    return () => es.close();
  }, [applyStatus]);

  // Polling + focus/visibility fallback while device flow is active so deviceCode and completion update immediately
  useEffect(() => {
    if (!status?.inProgress) return;
    const poll = () => fetchStatus(false);
    const id = window.setInterval(poll, 1500);
    const onVis = () => {
      if (document.visibilityState === 'visible') poll();
    };
    window.addEventListener('focus', poll);
    document.addEventListener('visibilitychange', onVis);
    return () => {
      window.clearInterval(id);
      window.removeEventListener('focus', poll);
      document.removeEventListener('visibilitychange', onVis);
    };
  }, [status?.inProgress, fetchStatus]);

  const handleStartLogin = useCallback(async () => {
    setBusy(true);
    try {
      const next = await api<GithubAuthStatus>('/api/setup/github/login/start', { method: 'POST' });
      applyStatus(next);
      if (!next.ghInstalled) setShowToken(true);
    } catch (err: any) {
      onToast(err.message, true);
    } finally {
      setBusy(false);
    }
  }, [applyStatus, onToast]);

  useEffect(() => {
    if (triggerLoginNonce > 0 && triggerLoginNonce !== lastTriggerRef.current) {
      lastTriggerRef.current = triggerLoginNonce;
      if (status && !status.ghInstalled) {
        setShowToken(true);
      } else {
        void handleStartLogin();
      }
    }
  }, [triggerLoginNonce, status, handleStartLogin]);

  const handleCancelLogin = async () => {
    try {
      const next = await api<GithubAuthStatus>('/api/setup/github/login/cancel', { method: 'POST' });
      applyStatus(next);
    } catch {
      // ignore
    }
  };

  const handleSaveToken = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!tokenInput.trim()) return;
    setBusy(true);
    try {
      const res = await api<{ ok: boolean; github: GithubAuthStatus }>('/api/setup/github/token', {
        method: 'POST',
        body: JSON.stringify({ token: tokenInput.trim() }),
      });
      setTokenInput('');
      setShowToken(false);
      applyStatus(res.github);
      onToast(
        res.github.username
          ? `Connected to GitHub as @${res.github.username}.`
          : 'Connected to GitHub.'
      );
    } catch (err: any) {
      onToast(err.message, true);
    } finally {
      setBusy(false);
    }
  };

  const handleDisconnect = async () => {
    setBusy(true);
    try {
      const res = await api<{ ok: boolean; github: GithubAuthStatus }>('/api/setup/github/token', {
        method: 'DELETE',
      });
      applyStatus(res.github);
      onToast('Disconnected GitHub token.');
    } catch (err: any) {
      onToast(err.message, true);
    } finally {
      setBusy(false);
    }
  };

  const handleCopyCode = async (code: string) => {
    try {
      await navigator.clipboard.writeText(code);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1800);
    } catch {
      onToast(`Code: ${code}`);
    }
  };

  const handleCopyAndOpen = async (code: string, url: string) => {
    await handleCopyCode(code);
    window.open(url, '_blank', 'noopener,noreferrer');
  };

  if (!status) {
    return (
      <div className="flex items-center gap-2 text-xs text-[#8E99AF]">
        <Loader2 className="h-3.5 w-3.5 animate-spin" /> Checking GitHub…
      </div>
    );
  }

  if (status.inProgress) {
    const targetUrl = status.verificationUrl || 'https://github.com/login/device';
    return (
      <div className="space-y-2.5 rounded-lg border border-[#F5B700]/35 bg-[#F5B700]/8 p-3 text-xs">
        <div className="flex items-center justify-between gap-2">
          <span className="inline-flex items-center gap-2 font-medium text-[#FDE68A]">
            <Loader2 className="h-3.5 w-3.5 animate-spin text-[#F5B700]" />
            {status.deviceCode ? 'Waiting for GitHub authorization…' : 'Fetching one-time code from GitHub…'}
          </span>
          <button
            type="button"
            onClick={() => void handleCancelLogin()}
            aria-label="Cancel GitHub login"
            className="text-[#8E99AF] hover:text-white"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>

        {status.deviceCode && (
          <>
            <div className="flex flex-wrap items-center gap-2">
              <code className="rounded-md border border-[#2B354A] bg-[#0B0E14] px-2.5 py-1 font-mono text-sm font-bold tracking-widest text-white">
                {status.deviceCode}
              </code>
              <button
                type="button"
                onClick={() => void handleCopyAndOpen(status.deviceCode!, targetUrl)}
                className="inline-flex items-center gap-1.5 rounded-md bg-[#F5B700] px-2.5 py-1 text-[11px] font-semibold text-[#0B0E14] hover:bg-[#FFCA28]"
              >
                Copy code &amp; Open GitHub <ExternalLink className="h-3 w-3" />
              </button>
              <button
                type="button"
                onClick={() => void handleCopyCode(status.deviceCode!)}
                className="inline-flex items-center gap-1 rounded-md border border-[#2B354A] bg-[#181E2B] px-2 py-1 text-[11px] font-medium text-[#CBD5E1] hover:text-white"
              >
                {copied ? <Check className="h-3 w-3 text-[#22C55E]" /> : <Copy className="h-3 w-3" />}
                {copied ? 'Copied' : 'Copy'}
              </button>
            </div>
            <p className="text-[11px] text-[#CBD5E1]/80">
              Paste the code on GitHub and click Authorize — confirmation usually takes ~5 seconds.
            </p>
          </>
        )}
      </div>
    );
  }

  if (status.connected) {
    return (
      <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
        <div className="flex items-center gap-2">
          <span className="h-2 w-2 shrink-0 rounded-full bg-[#22C55E]" />
          <span className="font-medium text-white">
            GitHub connected{status.username ? ` (@${status.username})` : ''}
          </span>
          <span className="font-mono text-[10px] text-[#6B768C]">
            via {status.method === 'gh' ? 'gh' : 'token'}
          </span>
        </div>
        <div className="flex items-center gap-3">
          {status.ghInstalled && (
            <button
              type="button"
              disabled={busy}
              onClick={() => void handleStartLogin()}
              className="text-[11px] font-medium text-[#8E99AF] hover:text-white disabled:opacity-50"
            >
              Sign in again
            </button>
          )}
          {status.method === 'token' && (
            <button
              type="button"
              disabled={busy}
              onClick={() => void handleDisconnect()}
              className="text-[11px] font-medium text-[#8E99AF] hover:text-white disabled:opacity-50"
            >
              Disconnect
            </button>
          )}
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-2.5 text-xs">
      <div className="flex flex-wrap items-center gap-2.5">
        {status.ghInstalled ? (
          <button
            type="button"
            disabled={busy}
            onClick={() => void handleStartLogin()}
            className="inline-flex items-center gap-1.5 rounded-lg bg-[#F5B700] px-3 py-1.5 text-xs font-semibold text-[#0B0E14] transition hover:bg-[#FFCA28] disabled:opacity-50"
          >
            <Github className="h-3.5 w-3.5" />
            Sign in to GitHub
          </button>
        ) : (
          <span className="font-medium text-white">Connect with GitHub Token</span>
        )}
        {status.ghInstalled && (
          <button
            type="button"
            onClick={() => setShowToken((v) => !v)}
            className="text-[11px] font-medium text-[#8E99AF] hover:text-white"
          >
            {showToken ? 'Hide token input' : 'Use a token instead'}
          </button>
        )}
      </div>

      {status.error && (
        <div className="text-[11px] text-rose-300">{status.error}</div>
      )}

      {showToken && (
        <form onSubmit={(e) => void handleSaveToken(e)} className="space-y-2">
          <div className="flex flex-wrap items-center gap-2">
            <input
              type="password"
              value={tokenInput}
              onChange={(e) => setTokenInput(e.target.value)}
              placeholder="ghp_... personal access token"
              className={`min-w-[200px] flex-1 rounded-lg border border-[#242C3D] bg-[#080B10] px-2.5 py-1.5 font-mono text-xs text-white placeholder-[#4B5568] focus:border-[#F5B700] focus:outline-none ${compact ? 'py-1' : ''}`}
            />
            <button
              type="submit"
              disabled={busy || !tokenInput.trim()}
              className="rounded-lg bg-[#F5B700] px-3 py-1.5 text-xs font-semibold text-[#0B0E14] hover:bg-[#FFCA28] disabled:opacity-50"
            >
              Save
            </button>
          </div>
          <a
            href="https://github.com/settings/tokens/new?scopes=repo&description=Coinbox"
            target="_blank"
            rel="noreferrer"
            className="inline-flex items-center gap-1 text-[11px] text-[#8E99AF] hover:text-white"
          >
            Create token on GitHub (repo scope) <ExternalLink className="h-3 w-3" />
          </a>
        </form>
      )}
    </div>
  );
}
