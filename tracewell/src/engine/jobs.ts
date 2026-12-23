/**
 * Jobs (SAD section 8.2): every long operation runs as a job with its own AbortController, reports
 * progress no more often than the progress interval by the injected clock, and keeps its outcome so
 * the UI can fetch the result after the `job.done` event. A job commits its effect only at its end,
 * so a cancelled job leaves no trace.
 *
 * A job of a kind that can pause (NFR-05, decision D-33) waits at its next pause point once asked:
 * the places where it reports progress, and only before it commits anything. It keeps its hold on
 * the project while it waits, so the engine refuses other changes until the job goes on or is
 * cancelled.
 */
import type { EngineEvent } from '@tw/engine-api';
import {
  EngineError,
  isPausable,
  notPausableError,
  type Clock,
  type JobHandle,
  type JobId,
  type JobKind,
  type JobOutcome,
  type JobProgress,
  type Msg,
  tx,
} from '@tw/model';

export interface JobContext {
  signal: AbortSignal;
  progress(p: JobProgress): void;
  /** Throws CANCELLED when the job has been cancelled; call it before committing anything. */
  checkCancelled(): void;
  /**
   * Lets queued calls (a pause, a cancel) through, then waits while the job is paused, and throws
   * CANCELLED if it was cancelled. Call it only where nothing has been committed yet.
   */
  pausePoint(): Promise<void>;
}

interface Job {
  kind: JobKind;
  controller: AbortController;
  outcome: JobOutcome<unknown>;
  lastProgressAt: number | null;
  /** A pause asked for and not taken back; the job pauses at its next pause point. */
  pauseAsked: boolean;
  /** While the job waits at a pause point: lets it go on. */
  wake: (() => void) | null;
}

const CANCELLED: Readonly<Record<JobKind, Msg>> = {
  import: tx`The import was cancelled.`,
  check: tx`The check run was cancelled.`,
  step: tx`The step was cancelled.`,
  export: tx`The export was cancelled.`,
  save: tx`The save was cancelled.`,
  open: tx`The project opening was cancelled.`,
  recipe: tx`The recipe run was cancelled.`,
  compare: tx`The comparison was cancelled.`,
  report: tx`The report was cancelled.`,
  reconcile: tx`The reconciliation was cancelled.`,
  attribute: tx`The attribution was cancelled.`,
};

export function cancelledError(kind: JobKind): EngineError {
  return new EngineError('CANCELLED', CANCELLED[kind], tx`Run it again when you are ready.`);
}

/** A macrotask, so calls sent meanwhile (a pause, a cancel) are handled before the job goes on. */
function nextTask(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

export class JobManager {
  private nextId = 1;
  private readonly jobs = new Map<JobId, Job>();

  constructor(
    private readonly clock: Clock,
    private readonly intervalMs: number,
    private readonly emit: (e: EngineEvent) => void,
  ) {}

  /** Starts `run` on a later task and returns its handle at once. */
  start<T>(kind: JobHandle['kind'], run: (ctx: JobContext) => Promise<T>): JobHandle {
    const jobId = `j${this.nextId++}`;
    const job: Job = {
      kind,
      controller: new AbortController(),
      outcome: { state: 'running', progress: null },
      lastProgressAt: null,
      pauseAsked: false,
      wake: null,
    };
    this.jobs.set(jobId, job);
    void this.drive(jobId, job, kind, run);
    return { jobId, kind };
  }

  /** Asks a running or paused job to stop; a job that has already ended is left as it is. */
  cancel(jobId: JobId): void {
    const job = this.get(jobId);
    if (job.outcome.state !== 'running' && job.outcome.state !== 'paused') return;
    job.controller.abort();
    job.wake?.();
  }

  /**
   * Asks a running job to pause at its next pause point. A job of a kind that does not pause is
   * refused whatever its state, so the answer does not depend on whether it has just ended; a job
   * that has ended or is paused is left as it is.
   */
  pause(jobId: JobId): void {
    const job = this.get(jobId);
    if (!isPausable(job.kind)) throw notPausableError(jobId, job.kind);
    if (job.outcome.state !== 'running') return;
    job.pauseAsked = true;
  }

  /** Lets a paused job go on, or takes back a pause the job has not reached yet. */
  resume(jobId: JobId): void {
    const job = this.get(jobId);
    job.pauseAsked = false;
    job.wake?.();
  }

  /** The job that is paused, or asked to pause and still under way, if there is one. */
  held(): JobId | null {
    for (const [jobId, job] of this.jobs) {
      const underWay = job.outcome.state === 'running' || job.outcome.state === 'paused';
      if (underWay && job.pauseAsked) return jobId;
    }
    return null;
  }

  /** A copy, so a caller in the same thread cannot change the stored result. */
  outcome(jobId: JobId): JobOutcome<unknown> {
    return structuredClone(this.get(jobId).outcome);
  }

  private get(jobId: JobId): Job {
    const job = typeof jobId === 'string' ? this.jobs.get(jobId) : undefined;
    if (job === undefined) {
      throw new EngineError('NOT_FOUND', tx`There is no job ${String(jobId)}.`, tx`Choose a job from the Jobs panel.`);
    }
    return job;
  }

  private async drive<T>(
    jobId: JobId,
    job: Job,
    kind: JobHandle['kind'],
    run: (ctx: JobContext) => Promise<T>,
  ): Promise<void> {
    const signal = job.controller.signal;
    const ctx: JobContext = {
      signal,
      checkCancelled: () => {
        if (signal.aborted) throw cancelledError(kind);
      },
      progress: (p) => {
        if (job.outcome.state !== 'running') return;
        job.outcome = { state: 'running', progress: p };
        const now = this.clock.now().getTime();
        if (job.lastProgressAt !== null && now - job.lastProgressAt < this.intervalMs) return;
        job.lastProgressAt = now;
        this.emit({ type: 'job.progress', jobId, progress: { ...p } });
      },
      pausePoint: async () => {
        await nextTask();
        ctx.checkCancelled();
        if (!job.pauseAsked || job.outcome.state !== 'running') return;
        const progress = job.outcome.progress;
        job.outcome = { state: 'paused', progress };
        this.emit({ type: 'job.paused', jobId });
        while (job.pauseAsked && !signal.aborted) await new Promise<void>((resolve) => (job.wake = resolve));
        job.wake = null;
        ctx.checkCancelled();
        job.outcome = { state: 'running', progress };
        this.emit({ type: 'job.resumed', jobId });
      },
    };
    await Promise.resolve();
    try {
      ctx.checkCancelled();
      const result = await run(ctx);
      job.outcome = { state: 'done', result };
      this.emit({ type: 'job.done', jobId });
    } catch (e) {
      const error = EngineError.from(e);
      if (error.code === 'CANCELLED' && signal.aborted) {
        job.outcome = { state: 'cancelled' };
        this.emit({ type: 'job.cancelled', jobId });
        return;
      }
      const data = error.toData();
      job.outcome = { state: 'failed', error: data };
      this.emit({ type: 'job.failed', jobId, error: data });
    }
  }
}
