import type { AuthUser } from '@jeelab/shared';
import { Link, useLocation } from 'react-router-dom';
import { useHealth, useLogout } from '../lib/hooks';
import { useTheme } from '../lib/theme';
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
  const { theme, toggleTheme } = useTheme();

  const isDashboard = location.pathname === '/';
  const isArena = location.pathname === '/practice';
  const isTests = location.pathname === '/tests' || location.pathname.startsWith('/tests/');
  const isReview = location.pathname === '/review';

  return (
    <header className="sticky top-0 z-30 border-b border-slate-200 bg-white/95 backdrop-blur dark:border-slate-800 dark:bg-slate-900/95">
      <div className="mx-auto flex max-w-7xl flex-wrap items-center justify-between gap-x-4 gap-y-2.5 px-4 py-3 sm:px-6">
        <div className="contents sm:flex sm:items-center sm:gap-6">
          <Link to="/" className="flex items-center gap-2.5 text-slate-900 dark:text-slate-100">
            <svg viewBox="0 0 32 32" className="size-8 shrink-0" aria-hidden="true">
              <circle cx="8" cy="8" r="6" className="fill-pen" />
              <circle cx="24" cy="8" r="5.25" className="fill-none stroke-print-line" strokeWidth="1.5" />
              <circle cx="8" cy="24" r="5.25" className="fill-none stroke-print-line" strokeWidth="1.5" />
              <circle cx="24" cy="24" r="6" className="fill-pen" />
            </svg>
            <span className="text-xl font-bold tracking-tight">JEELab</span>
          </Link>

          <nav aria-label="Primary" className="order-last -mx-1 flex w-full items-center gap-1 overflow-x-auto whitespace-nowrap p-px sm:order-none sm:w-auto sm:overflow-visible">
            <Link
              to="/"
              aria-current={isDashboard ? 'page' : undefined}
              className={`rounded-lg px-3 py-1.5 text-sm font-medium transition ${
                isDashboard
                  ? 'bg-indigo-50 text-indigo-700 ring-1 ring-indigo-200 dark:bg-indigo-950/70 dark:text-indigo-300 dark:ring-indigo-800/70'
                  : 'text-slate-600 hover:bg-slate-100 hover:text-slate-900 dark:text-slate-300 dark:hover:bg-slate-800 dark:hover:text-slate-100'
              }`}
            >
              Dashboard
            </Link>
            <Link
              to="/practice"
              aria-current={isArena ? 'page' : undefined}
              className={`rounded-lg px-3 py-1.5 text-sm font-medium transition ${
                isArena
                  ? 'bg-indigo-50 text-indigo-700 ring-1 ring-indigo-200 dark:bg-indigo-950/70 dark:text-indigo-300 dark:ring-indigo-800/70'
                  : 'text-slate-600 hover:bg-slate-100 hover:text-slate-900 dark:text-slate-300 dark:hover:bg-slate-800 dark:hover:text-slate-100'
              }`}
            >
              Practice
            </Link>
            <Link
              to="/tests"
              aria-current={isTests ? 'page' : undefined}
              className={`rounded-lg px-3 py-1.5 text-sm font-medium transition ${
                isTests
                  ? 'bg-indigo-50 text-indigo-700 ring-1 ring-indigo-200 dark:bg-indigo-950/70 dark:text-indigo-300 dark:ring-indigo-800/70'
                  : 'text-slate-600 hover:bg-slate-100 hover:text-slate-900 dark:text-slate-300 dark:hover:bg-slate-800 dark:hover:text-slate-100'
              }`}
            >
              Mock tests
            </Link>
            <Link
              to="/review"
              aria-current={isReview ? 'page' : undefined}
              className={`rounded-lg px-3 py-1.5 text-sm font-medium transition ${
                isReview
                  ? 'bg-indigo-50 text-indigo-700 ring-1 ring-indigo-200 dark:bg-indigo-950/70 dark:text-indigo-300 dark:ring-indigo-800/70'
                  : 'text-slate-600 hover:bg-slate-100 hover:text-slate-900 dark:text-slate-300 dark:hover:bg-slate-800 dark:hover:text-slate-100'
              }`}
            >
              Quarantine Review
            </Link>
          </nav>
        </div>

        <div className="flex items-center gap-3">
          {healthQuery.data && healthQuery.data.status !== 'ok' && (
            <span
              role="status"
              className="rounded-full bg-amber-50 px-2.5 py-1 text-xs font-medium text-amber-800 ring-1 ring-amber-200 dark:bg-amber-950/60 dark:text-amber-300 dark:ring-amber-800/60"
            >
              Database not responding
            </span>
          )}

          <button
            type="button"
            onClick={toggleTheme}
            aria-label={theme === 'dark' ? 'Switch to light mode' : 'Switch to dark mode'}
            aria-pressed={theme === 'dark'}
            title={theme === 'dark' ? 'Switch to light mode' : 'Switch to dark mode'}
            className="inline-flex size-8 items-center justify-center rounded-lg border border-slate-200 bg-white text-slate-600 transition hover:bg-slate-100 hover:text-slate-900 focus-visible:outline-2 focus-visible:outline-indigo-600 dark:border-slate-800 dark:bg-slate-800 dark:text-slate-300 dark:hover:bg-slate-700 dark:hover:text-slate-100 dark:focus-visible:outline-indigo-400"
          >
            {theme === 'dark' ? (
              <svg
                viewBox="0 0 20 20"
                fill="currentColor"
                className="size-4"
                aria-hidden="true"
              >
                <path d="M10 2a.75.75 0 0 1 .75.75v1.5a.75.75 0 0 1-1.5 0v-1.5A.75.75 0 0 1 10 2Zm0 13a.75.75 0 0 1 .75.75v1.5a.75.75 0 0 1-1.5 0v-1.5A.75.75 0 0 1 10 15Zm8-5a.75.75 0 0 1-.75.75h-1.5a.75.75 0 0 1 0-1.5h1.5A.75.75 0 0 1 18 10ZM5 10a.75.75 0 0 1-.75.75h-1.5a.75.75 0 0 1 0-1.5h1.5A.75.75 0 0 1 5 10Zm10.657-5.657a.75.75 0 0 1 0 1.06l-1.06 1.061a.75.75 0 1 1-1.061-1.06l1.06-1.061a.75.75 0 0 1 1.06 0Zm-9.193 9.193a.75.75 0 0 1 0 1.06l-1.06 1.061a.75.75 0 0 1-1.061-1.06l1.06-1.061a.75.75 0 0 1 1.061 0Zm9.193 2.121a.75.75 0 0 1-1.06 0l-1.061-1.06a.75.75 0 0 1 1.06-1.061l1.061 1.06a.75.75 0 0 1 0 1.061ZM6.464 6.464a.75.75 0 0 1-1.06 0L4.343 5.404a.75.75 0 0 1 1.06-1.061l1.061 1.06a.75.75 0 0 1 0 1.061ZM10 6.5a3.5 3.5 0 1 0 0 7 3.5 3.5 0 0 0 0-7Z" />
              </svg>
            ) : (
              <svg
                viewBox="0 0 20 20"
                fill="currentColor"
                className="size-4"
                aria-hidden="true"
              >
                <path
                  fillRule="evenodd"
                  d="M7.455 2.004a.75.75 0 0 1 .26.77 7 7 0 0 0 9.958 7.967.75.75 0 0 1 1.067.853A8.5 8.5 0 1 1 6.647 1.921a.75.75 0 0 1 .808.083Z"
                  clipRule="evenodd"
                />
              </svg>
            )}
          </button>

          {isLoadingSession ? (
            <span className="text-xs text-slate-500 dark:text-slate-400">Checking session…</span>
          ) : user ? (
            <div className="flex items-center gap-2.5">
              <div className="hidden text-right leading-tight sm:block">
                <span className="block text-sm font-medium text-slate-900 dark:text-slate-100">
                  {user.display_name || user.email}
                </span>
                {user.display_name && (
                  <span className="block text-xs text-slate-500 dark:text-slate-400">
                    {user.email}
                  </span>
                )}
              </div>
              <button
                type="button"
                onClick={() => logoutMutation.mutate()}
                disabled={logoutMutation.isPending}
                className="rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-semibold text-slate-700 transition hover:bg-slate-50 disabled:opacity-60 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200 dark:hover:bg-slate-700"
              >
                {logoutMutation.isPending ? 'Signing out…' : 'Sign out'}
              </button>
            </div>
          ) : (
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => onOpenAuth('login')}
                className="rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-sm font-medium text-slate-700 transition hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200 dark:hover:bg-slate-700"
              >
                Sign in
              </button>
              <button
                type="button"
                onClick={() => onOpenAuth('signup')}
                className="rounded-lg bg-indigo-600 px-3 py-1.5 text-sm font-semibold text-white shadow-xs transition hover:bg-indigo-700 dark:bg-indigo-500 dark:hover:bg-indigo-400"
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
