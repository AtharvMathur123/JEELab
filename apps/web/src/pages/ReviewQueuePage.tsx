import { Link } from 'react-router-dom';

export function ReviewQueuePage() {
  return (
    <section
      aria-labelledby="review-queue-heading"
      className="mx-auto max-w-3xl space-y-6 py-4"
    >
      <div className="rounded-2xl border border-amber-200 bg-white p-6 shadow-xs dark:border-amber-800/60 dark:bg-slate-900 sm:p-8">
        <div className="inline-flex items-center gap-2 rounded-full bg-amber-50 px-3 py-1 text-xs font-semibold text-amber-800 ring-1 ring-amber-200 dark:bg-amber-950/60 dark:text-amber-300 dark:ring-amber-800/60">
          Isolated from Student BFF (Rule 7)
        </div>

        <h1
          id="review-queue-heading"
          className="mt-4 text-2xl font-bold tracking-tight text-slate-900 dark:text-slate-100"
        >
          Admin Quarantine Review Queue Unavailable on BFF
        </h1>

        <p className="mt-3 text-sm leading-relaxed text-slate-600 dark:text-slate-400">
          The quarantine moderation queue (reading{' '}
          <code className="rounded bg-slate-100 px-1.5 py-0.5 font-mono text-xs text-slate-800 dark:bg-slate-800 dark:text-slate-200">
            quarantined
          </code>{' '}
          questions,{' '}
          <code className="rounded bg-slate-100 px-1.5 py-0.5 font-mono text-xs text-slate-800 dark:bg-slate-800 dark:text-slate-200">
            validation_disagreements
          </code>
          ,{' '}
          <code className="rounded bg-slate-100 px-1.5 py-0.5 font-mono text-xs text-slate-800 dark:bg-slate-800 dark:text-slate-200">
            validation_gate_logs
          </code>
          , and status transitions) is intentionally isolated from the student-facing{' '}
          <code className="rounded bg-slate-100 px-1.5 py-0.5 font-mono text-xs text-slate-800 dark:bg-slate-800 dark:text-slate-200">
            apps/api
          </code>{' '}
          service and its{' '}
          <code className="rounded bg-slate-100 px-1.5 py-0.5 font-mono text-xs text-slate-800 dark:bg-slate-800 dark:text-slate-200">
            jeelab_bff
          </code>{' '}
          PostgreSQL role.
        </p>

        <div className="mt-5 rounded-xl border border-slate-200 bg-slate-50 p-4 text-xs text-slate-700 dark:border-slate-800 dark:bg-slate-800/60 dark:text-slate-300">
          <h2 className="font-semibold uppercase tracking-wide text-slate-500 dark:text-slate-400">
            Enforced Boundary Guarantees
          </h2>
          <ul className="mt-2 list-disc space-y-1.5 pl-4">
            <li>
              <code className="font-mono">jeelab_bff</code> only holds{' '}
              <code className="font-mono">SELECT</code> on{' '}
              <code className="font-mono">public.questions</code> where{' '}
              <code className="font-mono">status = &apos;published&apos;</code>, and has zero grants on
              factory validation tables.
            </li>
            <li>
              Auto-quarantining happens atomically via the database trigger when a published
              question accumulates 2 active flags, immediately hiding it from all student API routes.
            </li>
            <li>
              No admin or moderation HTTP routes are exposed on{' '}
              <code className="font-mono">/api/v1/*</code> in this BFF deployment.
            </li>
          </ul>
        </div>

        <div className="mt-6">
          <Link
            to="/practice"
            className="inline-flex items-center rounded-xl bg-indigo-600 px-4 py-2.5 text-sm font-semibold text-white shadow-xs transition hover:bg-indigo-700 dark:bg-indigo-500 dark:hover:bg-indigo-400"
          >
            Back to Practice Arena
          </Link>
        </div>
      </div>
    </section>
  );
}
