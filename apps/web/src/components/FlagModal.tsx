import { FLAG_REASONS, type CreateFlagResponse, type FlagReason } from '@jeelab/shared';
import { useQueryClient } from '@tanstack/react-query';
import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { ApiClientError } from '../lib/api';
import { queryKeys, useFlagQuestion } from '../lib/hooks';

const FLAG_REASON_LABELS: Record<FlagReason, { title: string; hint: string }> = {
  wrong_answer: {
    title: 'Wrong answer or key',
    hint: 'The marked answer or numerical tolerance contradicts the derivation.',
  },
  diagram_error: {
    title: 'Diagram mismatch',
    hint: 'Labels, angles, circuit components, or stereocenters conflict with the text.',
  },
  typo: {
    title: 'Typo or broken LaTeX',
    hint: 'Unreadable math notation, missing units, or spelling error.',
  },
  ambiguous: {
    title: 'Ambiguous or underspecified',
    hint: 'Missing boundary condition, constant, or multiple valid interpretations.',
  },
};

export interface FlagModalProps {
  open: boolean;
  questionId: string;
  onClose: () => void;
  onAutoQuarantined?: (result: CreateFlagResponse) => void;
}

export function FlagModal({
  open,
  questionId,
  onClose,
  onAutoQuarantined,
}: FlagModalProps) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const [reason, setReason] = useState<FlagReason>('wrong_answer');
  const [details, setDetails] = useState('');
  const [submittedResult, setSubmittedResult] = useState<CreateFlagResponse | null>(null);

  const queryClient = useQueryClient();
  const flagMutation = useFlagQuestion(questionId);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) {
      return;
    }

    if (open) {
      if (!dialog.open) {
        dialog.showModal();
      }
    } else if (dialog.open) {
      dialog.close();
    }
  }, [open]);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog || 'closedBy' in HTMLDialogElement.prototype) {
      return;
    }

    const isOutside = (e: PointerEvent) => {
      const rect = dialog.getBoundingClientRect();
      return (
        e.clientX < rect.left ||
        e.clientX > rect.right ||
        e.clientY < rect.top ||
        e.clientY > rect.bottom
      );
    };

    let pressedOutside = false;
    const handlePointerDown = (e: PointerEvent) => {
      pressedOutside = isOutside(e);
    };
    const handlePointerUp = (e: PointerEvent) => {
      if (pressedOutside && isOutside(e)) {
        dialog.close();
      }
      pressedOutside = false;
    };

    dialog.addEventListener('pointerdown', handlePointerDown);
    dialog.addEventListener('pointerup', handlePointerUp);
    return () => {
      dialog.removeEventListener('pointerdown', handlePointerDown);
      dialog.removeEventListener('pointerup', handlePointerUp);
    };
  }, []);

  const handleClose = () => {
    const quarantinedResult = submittedResult?.auto_quarantined ? submittedResult : null;
    flagMutation.reset();
    setSubmittedResult(null);
    setDetails('');
    setReason('wrong_answer');
    onClose();
    if (quarantinedResult) {
      queryClient.removeQueries({ queryKey: queryKeys.questions.detail(questionId) });
      queryClient.removeQueries({ queryKey: queryKeys.questions.solution(questionId) });
      void queryClient.invalidateQueries({ queryKey: queryKeys.questions.all });
      onAutoQuarantined?.(quarantinedResult);
    }
  };

  const handleSubmit = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const res = await flagMutation.mutateAsync({
      reason,
      ...(details.trim() ? { details: details.trim() } : {}),
    });
    setSubmittedResult(res);
  };

  const errorMessage = flagMutation.error
    ? flagMutation.error instanceof ApiClientError
      ? flagMutation.error.message
      : flagMutation.error.message || 'Unable to submit flag'
    : null;

  return (
    <dialog
      ref={dialogRef}
      aria-labelledby={titleId}
      onClose={handleClose}
      {...({ closedby: 'any' } as Record<string, string>)}
      className="m-auto w-[min(92vw,30rem)] rounded-2xl border border-slate-200 bg-white p-0 text-slate-900 shadow-2xl dark:border-slate-800 dark:bg-slate-900 dark:text-slate-100"
    >
      <div className="p-6">
        <div className="flex items-start justify-between gap-4">
          <div>
            <h1 id={titleId} className="text-lg font-semibold text-slate-900 dark:text-slate-100">
              Flag question issue
            </h1>
            <p className="mt-1 text-sm text-slate-600 dark:text-slate-400">
              Reports go directly into the crowd-safety net. Questions with 2 active flags
              auto-quarantine immediately.
            </p>
          </div>
          <button
            type="button"
            onClick={handleClose}
            aria-label="Close flag dialog"
            className="rounded-lg p-1.5 text-slate-500 transition hover:bg-slate-100 hover:text-slate-800 dark:text-slate-400 dark:hover:bg-slate-800 dark:hover:text-slate-100"
          >
            <svg viewBox="0 0 20 20" fill="currentColor" className="size-5" aria-hidden="true">
              <path d="M6.28 5.22a.75.75 0 0 0-1.06 1.06L8.94 10l-3.72 3.72a.75.75 0 1 0 1.06 1.06L10 11.06l3.72 3.72a.75.75 0 1 0 1.06-1.06L11.06 10l3.72-3.72a.75.75 0 0 0-1.06-1.06L10 8.94 6.28 5.22Z" />
            </svg>
          </button>
        </div>

        {submittedResult ? (
          <div className="mt-5 space-y-4">
            <div
              role="status"
              className={`rounded-xl border px-4 py-3 text-sm ${
                submittedResult.auto_quarantined
                  ? 'border-amber-200 bg-amber-50 text-amber-900 dark:border-amber-800/70 dark:bg-amber-950/50 dark:text-amber-200'
                  : 'border-emerald-200 bg-emerald-50 text-emerald-900 dark:border-emerald-800/70 dark:bg-emerald-950/50 dark:text-emerald-200'
              }`}
            >
              <p className="font-semibold">
                {submittedResult.auto_quarantined
                  ? 'Issue reported — question auto-quarantined'
                  : 'Issue report submitted'}
              </p>
              <p className="mt-1">
                {submittedResult.auto_quarantined
                  ? 'This question reached the active flag threshold and has been removed from the live practice queue.'
                  : `Flag recorded (${submittedResult.flag_status}). Question remains ${submittedResult.question_status}.`}
              </p>
            </div>
            <div className="flex justify-end">
              <button
                type="button"
                onClick={handleClose}
                className="rounded-lg bg-slate-900 px-4 py-2 text-sm font-semibold text-white transition hover:bg-slate-800 dark:bg-indigo-500 dark:hover:bg-indigo-400"
              >
                Done
              </button>
            </div>
          </div>
        ) : (
          <form onSubmit={handleSubmit} className="mt-5 space-y-4">
            <fieldset className="space-y-2">
              <legend className="text-sm font-medium text-slate-800 dark:text-slate-200">
                Issue category
              </legend>
              <div className="space-y-2">
                {FLAG_REASONS.map((flagReason) => {
                  const meta = FLAG_REASON_LABELS[flagReason];
                  const selected = reason === flagReason;
                  return (
                    <label
                      key={flagReason}
                      className={`flex cursor-pointer items-start gap-3 rounded-xl border p-3 transition ${
                        selected
                          ? 'border-indigo-600 bg-indigo-50/60 dark:border-indigo-500 dark:bg-indigo-950/50'
                          : 'border-slate-200 hover:border-slate-300 dark:border-slate-800 dark:hover:border-slate-700'
                      }`}
                    >
                      <input
                        type="radio"
                        name="flag-reason"
                        value={flagReason}
                        checked={selected}
                        onChange={() => setReason(flagReason)}
                        className="mt-0.5 size-4 accent-indigo-600 dark:accent-indigo-400"
                      />
                      <span className="text-sm">
                        <span className="block font-medium text-slate-900 dark:text-slate-100">
                          {meta.title}
                        </span>
                        <span className="block text-xs text-slate-600 dark:text-slate-400">
                          {meta.hint}
                        </span>
                      </span>
                    </label>
                  );
                })}
              </div>
            </fieldset>

            <div>
              <label
                htmlFor="flag-details"
                className="block text-sm font-medium text-slate-700 dark:text-slate-300"
              >
                Details <span className="font-normal text-slate-400">(optional, max 1000 chars)</span>
              </label>
              <textarea
                id="flag-details"
                name="details"
                rows={3}
                maxLength={1000}
                value={details}
                onChange={(e) => setDetails(e.target.value)}
                placeholder="Describe the sign error, missing assumption, or diagram discrepancy…"
                className="mt-1.5 w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 placeholder:text-slate-400 focus:border-indigo-600 focus:outline-2 focus:outline-indigo-600/20 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-100 dark:placeholder:text-slate-500 dark:focus:border-indigo-400 dark:focus:outline-indigo-400/20"
              />
            </div>

            {errorMessage && (
              <div
                role="alert"
                className="rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-sm text-rose-800 dark:border-rose-800/70 dark:bg-rose-950/50 dark:text-rose-200"
              >
                {errorMessage}
              </div>
            )}

            <div className="flex items-center justify-end gap-2 pt-1">
              <button
                type="button"
                onClick={handleClose}
                className="rounded-lg border border-slate-300 bg-white px-4 py-2 text-sm font-medium text-slate-700 transition hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200 dark:hover:bg-slate-700"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={flagMutation.isPending}
                className="rounded-lg bg-rose-600 px-4 py-2 text-sm font-semibold text-white shadow-xs transition hover:bg-rose-700 disabled:cursor-not-allowed disabled:opacity-60 dark:bg-rose-600 dark:hover:bg-rose-500"
              >
                {flagMutation.isPending ? 'Submitting…' : 'Submit flag'}
              </button>
            </div>
          </form>
        )}
      </div>
    </dialog>
  );
}
