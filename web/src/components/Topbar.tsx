import React from 'react';
import { Eye, GitBranch, Loader2, Play, RefreshCw, Upload } from 'lucide-react';
import type { GameStatePayload } from '../types';

interface TopbarProps {
  gameState: GameStatePayload | null;
  onSync: () => void;
  onPush: () => void;
  syncing?: boolean;
  pushing?: boolean;
  onOpenGitSetup?: () => void;
  onRunAgent: (dryRun: boolean) => void;
  running: boolean;
}

export function Topbar({
  gameState,
  onSync,
  onPush,
  syncing = false,
  pushing = false,
  onOpenGitSetup,
  onRunAgent,
  running,
}: TopbarProps) {
  const game = gameState?.game;
  const git = gameState?.git;
  const schedule = gameState?.config?.schedule;

  return (
    <header className="flex flex-wrap items-center justify-between gap-3 border-b border-[#1E2534] bg-[#0B0E14] px-6 py-3.5">
      <div className="min-w-0">
        <h1
          className="truncate font-display text-lg font-bold tracking-tight text-white"
          title={game?.repoPath}
        >
          {game ? game.name : 'Setup'}
        </h1>
        <p className="text-xs text-[#8E99AF]">
          {game
            ? schedule?.enabled && schedule?.human
              ? `Scheduled: ${schedule.human}`
              : 'Manual runs'
            : 'Level up your AI-made web games—automatically.'}
        </p>
      </div>

      {game && (
        <div className="flex flex-wrap items-center gap-2">
          {git && git.isGit && (
            <span
              title={game.repoPath}
              className="hidden items-center gap-1.5 rounded-lg border border-[#1E2534] bg-[#12161F] px-2.5 py-1.5 font-mono text-[11px] text-[#8E99AF] sm:inline-flex"
            >
              <GitBranch className="h-3.5 w-3.5 text-[#6B768C]" />
              {git.branch}
              {git.head ? `@${git.head}` : ''}
              {git.dirty ? <span className="text-[#F5B700]">*</span> : null}
            </span>
          )}
          {git?.isGit && git?.hasRemote ? (
            <>
              <button
                type="button"
                disabled={syncing || pushing}
                onClick={onSync}
                title="Pull latest changes from Git"
                className="inline-flex items-center gap-1.5 rounded-lg border border-[#242C3D] bg-[#12161F] px-2.5 py-1.5 text-xs font-medium text-[#CBD5E1] transition hover:border-[#36435C] hover:text-white disabled:opacity-50"
              >
                <RefreshCw className={`h-3.5 w-3.5 ${syncing ? 'animate-spin' : ''}`} />
                {syncing ? 'Syncing…' : 'Sync'}
              </button>
              <button
                type="button"
                disabled={pushing || syncing}
                onClick={onPush}
                title="Push Inbox updates to Git remote"
                className="inline-flex items-center gap-1.5 rounded-lg border border-[#242C3D] bg-[#12161F] px-2.5 py-1.5 text-xs font-medium text-[#CBD5E1] transition hover:border-[#36435C] hover:text-white disabled:opacity-50"
              >
                {pushing ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <Upload className="h-3.5 w-3.5" />
                )}
                {pushing ? 'Pushing…' : 'Push'}
              </button>
            </>
          ) : onOpenGitSetup ? (
            <button
              type="button"
              onClick={onOpenGitSetup}
              title={git?.isGit ? 'Connect a GitHub remote for Sync & Push' : 'Initialize Git & optionally push to GitHub'}
              className="inline-flex items-center gap-1.5 rounded-lg border border-[#242C3D] bg-[#12161F] px-2.5 py-1.5 text-xs font-medium text-[#CBD5E1] transition hover:border-[#36435C] hover:text-white"
            >
              <GitBranch className="h-3.5 w-3.5" />
              {git?.isGit ? 'Connect GitHub' : 'Set up Git'}
            </button>
          ) : null}
          <button
            type="button"
            onClick={() => onRunAgent(true)}
            disabled={running}
            title="Read-only check: suggests changes without editing files or publishing."
            className="inline-flex items-center gap-1.5 rounded-lg border border-[#242C3D] bg-[#12161F] px-3 py-1.5 text-xs font-medium text-[#E2E8F0] transition hover:border-[#36435C] disabled:opacity-50"
          >
            <Eye className="h-3.5 w-3.5" /> Read-only run
          </button>
          <button
            type="button"
            onClick={() => onRunAgent(false)}
            disabled={running}
            title="Run an autonomous pass: edits code, runs tests, and posts patch notes to Inbox."
            className="inline-flex items-center gap-1.5 rounded-lg bg-[#F5B700] px-3.5 py-1.5 text-xs font-semibold text-[#0B0E14] transition hover:bg-[#FFCA28] disabled:opacity-50"
          >
            <Play className="h-3.5 w-3.5 fill-current" /> Run Agent
          </button>
        </div>
      )}
    </header>
  );
}
