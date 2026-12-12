import type { AuthUser } from '@jeelab/shared';
import { Link, useLocation } from 'react-router-dom';
import { useHealth, useLogout } from '../lib/hooks';
import type { AuthMode } from './AuthModal';

export interface HeaderProps {
  user: AuthUser | null;
  isLoadingSession: boolean;
  onOpenAuth: (mode: AuthMode) => void;
}

export function Header({ user, isLoadingSession, onOpenAuth }: HeaderProps) {
  const location = useLocation();
  const healthQuery = useHealth();
  const logoutMutation = useLogout();

  const isArena = location.pathname === '/';
  const isReview = location.pathname === '/review';

  return (
    <header className="sticky top-0 z-30 border-b border-slate-200 bg-white/95 backdrop-blur">
      <div className="mx-auto flex max-w-7xl flex-wrap items-center justify-between gap-4 px-4 py-3 sm:px-6">
        <div className="flex items-center gap-6">
          <Link to="/" className="flex items-center gap-2.5 text-slate-900">
            <span className="inline-flex size-8 items-center justify-center rounded-lg bg-indigo-600 font-mono text-sm font-bold text-white shadow-xs">
              JL
            </span>
            <span>
              <span className="block text-sm font-bold tracking-tight text-slate-900">
                JEELab v2
              </span>
              <span className="block text-[11px] font-medium text-slate-500">
                Neuro-Symbolic JEE Advanced
              </span>
            </span>
          </Link>

          <nav aria-label="Primary" className="flex items-center gap-1">
            <Link
              to="/"
              aria-current={isArena ? 'page' : undefined}
              className={`rounded-lg px-3 py-1.5 text-sm font-medium transition ${
                isArena
                  ? 'bg-indigo-50 text-indigo-700 ring-1 ring-indigo-200'
                  : 'text-slate-600 hover:bg-slate-100 hover:text-slate-900'
              }`}
            >
              Practice Arena
            </Link>
            <Link
              to="/review"
              aria-current={isReview ? 'page' : undefined}
              className={`rounded-lg px-3 py-1.5 text-sm font-medium transition ${
                isReview
                  ? 'bg-indigo-50 text-indigo-700 ring-1 ring-indigo-200'
                  : 'text-slate-600 hover:bg-slate-100 hover:text-slate-900'
              }`}
            >
              Quarantine Review
            </Link>
          </nav>
        </div>

        <div className="flex items-center gap-3">
          {healthQuery.data && (
            <span
              className={`hidden items-center gap-1.5 rounded-full px-2.5 py-1 text-xs font-medium sm:inline-flex ${
                healthQuery.data.status === 'ok'
                  ? 'bg-emerald-50 text-emerald-700 ring-1 ring-emerald-200'
                  : 'bg-amber-50 text-amber-800 ring-1 ring-amber-200'
              }`}
              title={`API ${healthQuery.data.status} • DB ${healthQuery.data.database} (${healthQuery.data.latency_ms}ms)`}
            >
              <span
                className={`size-1.5 rounded-full ${
                  healthQuery.data.status === 'ok' ? 'bg-emerald-500' : 'bg-amber-500'
                }`}
                aria-hidden="true"
              />
              API {healthQuery.data.status === 'ok' ? 'Online' : 'Degraded'}
            </span>
          )}

          {isLoadingSession ? (
            <span className="text-xs text-slate-500">Checking session…</span>
          ) : user ? (
            <div className="flex items-center gap-2.5">
              <div className="text-right leading-tight">
                <span className="block text-sm font-medium text-slate-900">
                  {user.display_name || user.email}
                </span>
                {user.display_name && (
                  <span className="block text-xs text-slate-500">{user.email}</span>
                )}
              </div>
              <button
                type="button"
                onClick={() => logoutMutation.mutate()}
                disabled={logoutMutation.isPending}
                className="rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-semibold text-slate-700 transition hover:bg-slate-50 disabled:opacity-60"
              >
                {logoutMutation.isPending ? 'Signing out…' : 'Sign out'}
              </button>
            </div>
          ) : (
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => onOpenAuth('login')}
                className="rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-sm font-medium text-slate-700 transition hover:bg-slate-50"
              >
                Sign in
              </button>
              <button
                type="button"
                onClick={() => onOpenAuth('signup')}
                className="rounded-lg bg-indigo-600 px-3 py-1.5 text-sm font-semibold text-white shadow-xs transition hover:bg-indigo-700"
              >
                Sign up
              </button>
            </div>
          )}
        </div>
      </div>
    </header>
  );
}
