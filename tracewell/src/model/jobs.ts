/**
 * Long jobs (SAD section 8.2, NFR-05, decision D-33): the kinds of job, which of them can pause,
 * and the refusals both engines give about pausing, worded once for both.
 */
import type { JobHandle } from './dto';
import type { JobId } from './ids';
import { EngineError, tx, type Msg } from './errors';

export type JobKind = JobHandle['kind'];

/**
 * The kinds of job that pause where they report progress. A step, a recipe run, a comparison, a
 * report's figures, a reconciliation and an attribution report none: they are short next to an
 * import, or hold the project throughout.
 */
export const PAUSABLE_JOBS: readonly JobKind[] = ['import', 'check', 'export', 'save', 'open'];

export function isPausable(kind: JobKind): boolean {
  return PAUSABLE_JOBS.includes(kind);
}

const NOT_PAUSABLE: Readonly<Record<Exclude<JobKind, 'import' | 'check' | 'export' | 'save' | 'open'>, Msg>> = {
  step: tx`A step being applied cannot be paused.`,
  recipe: tx`A recipe run cannot be paused.`,
  compare: tx`A comparison cannot be paused.`,
  report: tx`A report being worked out cannot be paused.`,
  reconcile: tx`A reconciliation cannot be paused.`,
  attribute: tx`An attribution cannot be paused.`,
};

/** Why a running job of a kind that does not pause was not paused. */
export function notPausableError(jobId: JobId, kind: JobKind): EngineError {
  const message = (NOT_PAUSABLE as Readonly<Record<string, Msg>>)[kind] ?? tx`This job cannot be paused.`;
  return new EngineError('INVALID_INPUT', message, tx`Let it finish, or cancel it.`, { jobId, kind });
}

/** Why a change, or a new job, was refused while a job is paused or about to pause. */
export function jobPausedError(jobId: JobId): EngineError {
  return new EngineError(
    'JOB_PAUSED',
    tx`A paused job holds the project: nothing else can change it or start until that job is resumed or cancelled.`,
    tx`Resume or cancel the paused job in the Jobs panel, then try again.`,
    { jobId },
  );
}
