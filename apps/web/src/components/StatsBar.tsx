import type { AuthUser } from '@jeelab/shared';
import { useState } from 'react';
import { useLeaderboard, useMyStats } from '../lib/hooks';
import type { AuthMode } from './AuthModal';

export interface StatsBarProps {
  user: AuthUser | null;
  onOpenAuth: (mode: AuthMode) => void;
}

export function StatsBar({ user, onOpenAuth }: StatsBarProps) {
  const [showLeaderboard, setShowLeaderboard] = useState(false);
  const statsQuery = useMyStats(Boolean(user));
  const leaderboardQuery = useLeaderboard(Boolean(user) && showLeaderboard, 15);

  if (!user) {
    return (
      <section
        aria-label="Student statistics"
        className="flex flex-wrap items-center justify-between gap-4 rounded-2xl border border-indigo-200/80 bg-gradient-to-r from-indigo-50/80 via-white to-slate-50 px-5 py-4 shadow-xs"
      >
        <div>
          <h2 className="text-sm font-semibold text-slate-900">
            Practice freely or sign in to save progress
          </h2>
          <p className="mt-0.5 text-xs text-slate-600">
            Sign in to submit answers for JEE Advanced grading, earn XP, climb the leaderboard,
            and reveal step-by-step solutions.
          </p>
        </div>
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => onOpenAuth('login')}
            className="rounded-lg bg-indigo-600 px-3.5 py-2 text-xs font-semibold text-white shadow-xs transition hover:bg-indigo-700"
          >
            Sign in to track XP
          </button>
        </div>
      </section>
    );
  }

  const stats = statsQuery.data;

  return (
    <section aria-label="Student statistics" className="space-y-3">
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-5">
        <div className="rounded-xl border border-slate-200 bg-white px-4 py-3 shadow-xs">
          <p className="text-xs font-medium uppercase tracking-wide text-slate-500">Global Rank</p>
          <p className="mt-1 text-xl font-bold text-slate-900">
            {stats ? `#${stats.global_rank}` : statsQuery.isLoading ? '…' : '—'}
          </p>
        </div>
        <div className="rounded-xl border border-slate-200 bg-white px-4 py-3 shadow-xs">
          <p className="text-xs font-medium uppercase tracking-wide text-slate-500">XP</p>
          <p className="mt-1 text-xl font-bold text-indigo-600">
            {stats ? stats.xp.toFixed(1).replace(/\.0$/, '') : statsQuery.isLoading ? '…' : '—'}
          </p>
        </div>
        <div className="rounded-xl border border-slate-200 bg-white px-4 py-3 shadow-xs">
          <p className="text-xs font-medium uppercase tracking-wide text-slate-500">Solved</p>
          <p className="mt-1 text-xl font-bold text-slate-900">
            {stats
              ? `${stats.correct_count} / ${stats.total_solved}`
              : statsQuery.isLoading
                ? '…'
                : '—'}
          </p>
        </div>
        <div className="rounded-xl border border-slate-200 bg-white px-4 py-3 shadow-xs">
          <p className="text-xs font-medium uppercase tracking-wide text-slate-500">Accuracy</p>
          <p className="mt-1 text-xl font-bold text-emerald-700">
            {stats ? `${stats.accuracy_pct.toFixed(1).replace(/\.0$/, '')}%` : statsQuery.isLoading ? '…' : '—'}
          </p>
        </div>
        <div className="col-span-2 flex items-center justify-between rounded-xl border border-slate-200 bg-white px-4 py-3 shadow-xs sm:col-span-1">
          <div>
            <p className="text-xs font-medium uppercase tracking-wide text-slate-500">Standings</p>
            <p className="mt-1 text-xs text-slate-600">Live MV rank</p>
          </div>
          <button
            type="button"
            aria-expanded={showLeaderboard}
            onClick={() => setShowLeaderboard((prev) => !prev)}
            className="rounded-lg border border-slate-300 bg-slate-50 px-3 py-1.5 text-xs font-semibold text-slate-800 transition hover:bg-slate-100"
          >
            {showLeaderboard ? 'Hide board' : 'Leaderboard'}
          </button>
        </div>
      </div>

      {showLeaderboard && (
        <div className="rounded-2xl border border-slate-200 bg-white p-4 shadow-xs">
          <div className="flex items-center justify-between gap-2 pb-3">
            <h2 className="text-sm font-semibold text-slate-900">Top Students Leaderboard</h2>
            <span className="text-xs text-slate-500">Ranked by XP &amp; accuracy</span>
          </div>

          {leaderboardQuery.isLoading ? (
            <p className="text-sm text-slate-500">Loading leaderboard…</p>
          ) : leaderboardQuery.isError ? (
            <p className="text-sm text-rose-700">Unable to load leaderboard right now.</p>
          ) : !leaderboardQuery.data || leaderboardQuery.data.entries.length === 0 ? (
            <p className="text-sm text-slate-500">No leaderboard entries yet.</p>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left text-sm">
                <thead>
                  <tr className="border-b border-slate-200 text-xs font-semibold uppercase tracking-wide text-slate-500">
                    <th className="py-2 pr-4">Rank</th>
                    <th className="py-2 pr-4">Student</th>
                    <th className="py-2 pr-4 text-right">XP</th>
                    <th className="py-2 pr-4 text-right">Solved</th>
                    <th className="py-2 text-right">Accuracy</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {leaderboardQuery.data.entries.map((entry) => {
                    const isCurrentUser = entry.user_id === user.id;
                    return (
                      <tr
                        key={entry.user_id}
                        className={isCurrentUser ? 'bg-indigo-50/70 font-medium' : undefined}
                      >
                        <td className="py-2 pr-4 font-mono text-xs text-slate-700">
                          #{entry.global_rank}
                        </td>
                        <td className="py-2 pr-4 text-slate-900">
                          {entry.display_name || `Student ${entry.user_id.slice(0, 8)}`}
                          {isCurrentUser && (
                            <span className="ml-2 rounded bg-indigo-100 px-1.5 py-0.5 text-[10px] font-semibold text-indigo-700">
                              You
                            </span>
                          )}
                        </td>
                        <td className="py-2 pr-4 text-right font-semibold text-indigo-700">
                          {entry.xp}
                        </td>
                        <td className="py-2 pr-4 text-right text-slate-600">
                          {entry.correct_count}/{entry.total_solved}
                        </td>
                        <td className="py-2 text-right text-slate-700">
                          {entry.accuracy_pct}%
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}
    </section>
  );
}
