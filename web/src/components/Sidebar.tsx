import React from 'react';
import {
  Activity,
  BarChart3,
  Coins,
  FlaskConical,
  History,
  Inbox,
  Layers,
  Plus,
  Settings,
  Sparkles,
  Terminal,
  Video,
} from 'lucide-react';
import type { GameEntry, PageId, SetupStatus } from '../types';

interface SidebarProps {
  page: PageId;
  onSelectPage: (p: PageId) => void;
  games: GameEntry[];
  activeGameId: string | null;
  onSelectGame: (id: string) => void;
  onOpenAddGame: () => void;
  setup: SetupStatus | null;
  activeJobsCount: number;
  agentActive?: boolean;
  onOpenConsole: () => void;
  unreadCount: number;
}

const PRIMARY_NAV: Array<{ id: PageId; label: string; icon: React.ComponentType<{ className?: string }> }> = [
  { id: 'inbox', label: 'Inbox', icon: Inbox },
  { id: 'metrics', label: 'Metrics', icon: BarChart3 },
  { id: 'players', label: 'Players', icon: Activity },
  { id: 'history', label: 'History', icon: History },
  { id: 'platforms', label: 'Platforms', icon: Layers },
  { id: 'experiments', label: 'Experiments', icon: FlaskConical },
  { id: 'replays', label: 'Replays', icon: Video },
];

const SECONDARY_NAV: Array<{ id: PageId; label: string; icon: React.ComponentType<{ className?: string }> }> = [
  { id: 'setup', label: 'Setup', icon: Sparkles },
  { id: 'settings', label: 'Settings', icon: Settings },
];

export function Sidebar({
  page,
  onSelectPage,
  games,
  activeGameId,
  onSelectGame,
  onOpenAddGame,
  setup,
  activeJobsCount,
  agentActive = false,
  onOpenConsole,
  unreadCount,
}: SidebarProps) {
  const agentConfigured = Boolean(setup?.agent?.configured);
  const agentName =
    setup?.agents?.find((a) => a.id === setup?.agent?.defaultCli)?.name ||
    (setup?.agent?.defaultCli === 'custom' ? 'Custom CLI' : setup?.agent?.defaultCli || 'Agent');

  const cfMode = setup?.cloudflare?.mode || 'unconfigured';
  const cfLabel =
    cfMode === 'cloudflare'
      ? 'Cloudflare'
      : cfMode === 'endpoint'
      ? 'Worker'
      : cfMode === 'local-sqlite'
      ? 'SQLite'
      : 'No telemetry';

  const renderItem = (item: { id: PageId; label: string; icon: React.ComponentType<{ className?: string }> }) => {
    const Icon = item.icon;
    const active = page === item.id;
    return (
      <button
        key={item.id}
        type="button"
        onClick={() => onSelectPage(item.id)}
        className={`flex w-full items-center gap-2.5 rounded-lg px-3 py-2 text-left text-[13px] font-medium transition ${
          active
            ? 'bg-[#F5B700]/12 text-[#F5B700]'
            : 'text-[#8E99AF] hover:bg-[#161C28] hover:text-[#F3F5F9]'
        }`}
      >
        <Icon className="h-4 w-4 shrink-0" />
        <span className="truncate">{item.label}</span>
        {item.id === 'inbox' && (agentActive || unreadCount > 0) && (
          <span className="ml-auto flex items-center gap-1.5">
            {agentActive && (
              <span
                className="dot-work h-1.5 w-1.5 shrink-0 rounded-full bg-[#F5B700]"
                title="Agent is actively working"
              />
            )}
            {unreadCount > 0 && (
              <span className="rounded-full bg-[#F5B700] px-1.5 py-0.5 font-mono text-[10px] font-bold leading-none text-[#0B0E14]">
                {unreadCount}
              </span>
            )}
          </span>
        )}
        {item.id === 'setup' && !agentConfigured && (
          <span className="ml-auto h-1.5 w-1.5 rounded-full bg-[#F5B700]" title="Connect an AI agent" />
        )}
      </button>
    );
  };

  return (
    <aside className="flex h-screen w-56 shrink-0 flex-col border-r border-[#1E2534] bg-[#0E121B]">
      <div className="flex items-center gap-2.5 px-4 py-4">
        <div className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md bg-[#F5B700] text-[#0B0E14]">
          <Coins className="h-4 w-4 stroke-[2.25]" />
        </div>
        <span className="font-display text-[15px] font-bold tracking-tight text-white">Coinbox</span>
      </div>

      <div className="px-3 pb-3">
        <div className="mb-1.5 flex items-center justify-between px-1">
          <span className="text-[11px] font-medium text-[#6B768C]">Game</span>
          <button
            type="button"
            onClick={onOpenAddGame}
            className="inline-flex items-center gap-0.5 rounded px-1.5 py-0.5 text-[11px] font-medium text-[#F5B700] hover:bg-[#F5B700]/10"
          >
            <Plus className="h-3 w-3" /> Add
          </button>
        </div>
        {games.length === 0 ? (
          <button
            type="button"
            onClick={onOpenAddGame}
            className="w-full rounded-lg border border-dashed border-[#2B354A] bg-[#12161F] px-3 py-2 text-left text-xs text-[#8E99AF] transition hover:border-[#F5B700]/60 hover:text-white"
          >
            Add a game
          </button>
        ) : (
          <select
            aria-label="Active game"
            value={activeGameId || games[0].id}
            onChange={(e) => onSelectGame(e.target.value)}
            className="w-full rounded-lg border border-[#242C3D] bg-[#12161F] px-2.5 py-1.5 text-xs font-medium text-[#F3F5F9] focus:border-[#F5B700] focus:outline-none"
          >
            {games.map((g) => (
              <option key={g.id} value={g.id}>
                {g.name}
              </option>
            ))}
          </select>
        )}
      </div>

      <nav aria-label="Primary" className="flex-1 space-y-0.5 overflow-y-auto px-2.5 py-2">
        {PRIMARY_NAV.map(renderItem)}
        <div className="my-3 border-t border-[#1E2534]" />
        {SECONDARY_NAV.map(renderItem)}
      </nav>

      <div className="space-y-2.5 border-t border-[#1E2534] p-3">
        <button
          type="button"
          onClick={onOpenConsole}
          className="flex w-full items-center justify-between rounded-lg border border-[#222B3C] bg-[#12161F] px-3 py-2 text-xs font-medium text-[#CBD5E1] transition hover:border-[#36435C] hover:text-white"
        >
          <span className="inline-flex items-center gap-2">
            <Terminal className="h-3.5 w-3.5 text-[#8E99AF]" />
            Agent Console
          </span>
          {activeJobsCount > 0 && (
            <span className="inline-flex items-center gap-1 font-mono text-[10px] font-semibold text-[#F5B700]">
              <span className="dot-work h-1.5 w-1.5 rounded-full bg-[#F5B700]" />
              {activeJobsCount}
            </span>
          )}
        </button>

        <button
          type="button"
          onClick={() => onSelectPage('setup')}
          className="flex w-full items-center gap-1.5 px-1 text-left text-[11px] text-[#8E99AF] transition hover:text-white"
          title={agentConfigured ? `Connected: ${agentName}` : 'Open Setup to connect an agent'}
        >
          <span
            className={`h-1.5 w-1.5 shrink-0 rounded-full ${
              agentConfigured && cfMode !== 'unconfigured' ? 'bg-[#22C55E]' : 'bg-[#F5B700]'
            }`}
          />
          <span className="truncate">{agentConfigured ? agentName : 'No agent'}</span>
          <span className="text-[#4B5568]">·</span>
          <span className="truncate">{cfLabel}</span>
        </button>
      </div>
    </aside>
  );
}
