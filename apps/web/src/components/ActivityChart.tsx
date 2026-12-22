import type { StudentProgressResponse } from '@jeelab/shared';

const PLOT_HEIGHT = 128;

function parseDay(date: string): Date {
  return new Date(`${date}T00:00:00`);
}

const longDay = new Intl.DateTimeFormat('en-IN', { weekday: 'short', day: 'numeric', month: 'short' });
const shortDay = new Intl.DateTimeFormat('en-IN', { day: 'numeric', month: 'short' });

/** Answers given per day, stacked right over wrong. */
export function ActivityChart({ daily }: { daily: StudentProgressResponse['daily'] }) {
  const peak = Math.max(...daily.map((day) => day.correct + day.wrong), 0);
  const total = daily.reduce((sum, day) => sum + day.correct + day.wrong, 0);

  if (total === 0) {
    return (
      <p className="text-base text-slate-600 dark:text-slate-300">
        No answers in the last {daily.length} days. Your daily count shows up here.
      </p>
    );
  }

  // Tall enough that one answer on a busy fortnight is still visible.
  const heightOf = (count: number) =>
    count === 0 ? 0 : Math.max(4, Math.round((count / peak) * PLOT_HEIGHT));

  return (
    <div>
      <div className="flex gap-4 text-sm text-slate-600 dark:text-slate-300">
        <span className="flex items-center gap-1.5">
          <span aria-hidden="true" className="size-2.5 rounded-xs bg-pen" /> Right
        </span>
        <span className="flex items-center gap-1.5">
          <span aria-hidden="true" className="size-2.5 rounded-xs bg-miss" /> Wrong
        </span>
      </div>
      <ol className="mt-3 flex items-end border-b border-slate-300 dark:border-slate-700">
        {daily.map((day, index) => {
          const count = day.correct + day.wrong;
          const label = `${longDay.format(parseDay(day.date))}: ${day.correct} right, ${day.wrong} wrong`;
          const edge =
            index < 3 ? 'left-0' : index > daily.length - 4 ? 'right-0' : 'left-1/2 -translate-x-1/2';
          return (
            <li
              key={day.date}
              tabIndex={count > 0 ? 0 : undefined}
              aria-label={label}
              className="group relative flex flex-1 flex-col items-center justify-end gap-0.5 outline-none"
              style={{ height: PLOT_HEIGHT + 24 }}
            >
              {count > 0 && count === peak && (
                <span className="text-sm font-medium tabular-nums text-slate-900 dark:text-slate-100">
                  {count}
                </span>
              )}
              {day.wrong > 0 && (
                <span
                  className="w-3/5 max-w-5 rounded-t-sm bg-miss group-hover:opacity-80 group-focus-visible:outline-2 group-focus-visible:outline-offset-2 group-focus-visible:outline-pen"
                  style={{ height: heightOf(day.wrong) }}
                />
              )}
              {day.correct > 0 && (
                <span
                  className={`w-3/5 max-w-5 bg-pen group-hover:opacity-80 group-focus-visible:outline-2 group-focus-visible:outline-offset-2 group-focus-visible:outline-pen ${
                    day.wrong > 0 ? '' : 'rounded-t-sm'
                  }`}
                  style={{ height: heightOf(day.correct) }}
                />
              )}
              <span
                aria-hidden="true"
                className={`pointer-events-none absolute bottom-full z-10 mb-1 hidden whitespace-nowrap rounded bg-slate-900 px-2 py-1 text-sm text-white group-hover:block group-focus-visible:block dark:bg-slate-100 dark:text-slate-900 ${edge}`}
              >
                {label}
              </span>
            </li>
          );
        })}
      </ol>
      <div className="mt-1.5 flex justify-between text-sm text-slate-600 dark:text-slate-300">
        <span>{daily[0] && shortDay.format(parseDay(daily[0].date))}</span>
        <span>Today</span>
      </div>
    </div>
  );
}
