/**
 * Jobs report throttled progress, can be cancelled without a trace, pause and go on (NFR-05, SAD
 * decision D-33), and keep their outcomes.
 */
import { describe, expect, it } from 'vitest';
import { fixtureBytes } from '@tw/fixtures';
import type { EngineEvent } from '@tw/engine-api';
import { EngineError, type CheckSummary, type DatasetSummary, type JobId, type JobProgress } from '@tw/model';
import type { LocalEngine } from './engine';
import { JobManager } from './jobs';
import { fixedClock } from './testing';
import { PROFILE, START, awaitJob, importFixture, issuesOf, withProject } from './__fixtures__/session';

/** Waits, a task at a time, until `done` holds. */
async function until(done: () => boolean): Promise<void> {
  for (let i = 0; i < 1000 && !done(); i++) await new Promise((r) => setTimeout(r, 0));
  expect(done()).toBe(true);
}

/** The error `f` throws. */
function thrown(f: () => void): EngineError {
  try {
    f();
  } catch (e) {
    return EngineError.from(e);
  }
  throw new Error('nothing was thrown');
}

/** Resolves when the engine sends an event of `type` for the job. */
function eventOf(engine: LocalEngine, type: EngineEvent['type'], jobId: JobId): Promise<void> {
  return new Promise((resolve) => {
    const off = engine.on((e) => {
      if (e.type === type && 'jobId' in e && e.jobId === jobId) {
        off();
        resolve();
      }
    });
  });
}

describe('jobs', () => {
  it('throttles progress events to at most 11 per simulated second', async () => {
    const events: EngineEvent[] = [];
    // Every clock reading moves time on by 10 ms, so 1,000 progress calls span 10 simulated seconds.
    const jobs = new JobManager(fixedClock(START, 10), 100, (e) => events.push(e));
    const handle = jobs.start('check', async (ctx) => {
      for (let i = 0; i < 1000; i++) ctx.progress({ phase: 'Counting', done: i, total: 1000, unit: 'items' });
      return 'counted';
    });
    while (jobs.outcome(handle.jobId).state === 'running') await new Promise((r) => setTimeout(r, 0));
    const done = events.flatMap((e) => (e.type === 'job.progress' ? [e.progress.done] : []));
    expect(done.length).toBeGreaterThan(50);
    for (const start of done) {
      // done i was reported at simulated time i * 10 ms, so one second spans 100 calls.
      expect(done.filter((d) => d >= start && d < start + 100).length).toBeLessThanOrEqual(11);
    }
    expect(jobs.outcome(handle.jobId)).toEqual({ state: 'done', result: 'counted' });
    expect(events.at(-1)).toEqual({ type: 'job.done', jobId: handle.jobId });
  });

  it('cancelling an import gives job.cancelled and adds no dataset', async () => {
    const engine = await withProject();
    const before = await engine.getProject();
    const events: EngineEvent[] = [];
    let jobId = '';
    engine.on((e) => {
      events.push(e);
      if (e.type === 'job.progress' && e.jobId === jobId) void engine.cancelJob(jobId);
    });
    const handle = await engine.importFile({
      kind: 'bytes',
      bytes: fixtureBytes('csv_timeseries_gaps_dups_flatline_spike.csv'),
      name: 'series.csv',
    });
    jobId = handle.jobId;
    await expect(awaitJob(engine, handle)).rejects.toMatchObject({ code: 'CANCELLED' });
    expect(events.some((e) => e.type === 'job.cancelled' && e.jobId === jobId)).toBe(true);
    const after = await engine.getProject();
    expect(after.datasets).toEqual([]);
    expect(after.originals).toEqual([]);
    expect(after.auditHead).toEqual(before.auditHead);
    expect(await engine.jobOutcome(jobId)).toEqual({ state: 'cancelled' });
  });

  it('keeps the result of a finished job for jobOutcome', async () => {
    const engine = await withProject();
    const handle = await engine.importFile({
      kind: 'bytes',
      bytes: fixtureBytes('csv_pipe_delimited.csv'),
      name: 'pipe.csv',
    });
    const result = await awaitJob<DatasetSummary>(engine, handle);
    const outcome = await engine.jobOutcome(handle.jobId);
    expect(outcome).toEqual({ state: 'done', result });
    expect(result).toMatchObject({ id: 'd1', name: 'pipe' });
    // Cancelling a finished job changes nothing.
    await engine.cancelJob(handle.jobId);
    expect(await engine.jobOutcome(handle.jobId)).toEqual(outcome);
    await expect(engine.jobOutcome('j999')).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('reports a failed job with its error', async () => {
    const jobs = new JobManager(fixedClock(START), 100, () => undefined);
    const handle = jobs.start('export', async () => {
      throw new Error('disk full');
    });
    while (jobs.outcome(handle.jobId).state === 'running') await new Promise((r) => setTimeout(r, 0));
    expect(jobs.outcome(handle.jobId)).toMatchObject({ state: 'failed', error: { code: 'INTERNAL' } });
  });

  it('keeps the latest progress in the running outcome', async () => {
    let release = (): void => undefined;
    const gate = new Promise<void>((r) => (release = r));
    const jobs = new JobManager(fixedClock(START), 100, () => undefined);
    const p: JobProgress = { phase: 'Halfway', done: 5, total: 10, unit: 'rows' };
    const handle = jobs.start('step', async (ctx) => {
      ctx.progress(p);
      await gate;
      return null;
    });
    await new Promise((r) => setTimeout(r, 0));
    expect(jobs.outcome(handle.jobId)).toEqual({ state: 'running', progress: p });
    release();
  });

  describe('pausing', () => {
    it('pauses at the next pause point, keeps its progress, and goes on when resumed', async () => {
      const events: EngineEvent[] = [];
      const jobs = new JobManager(fixedClock(START), 100, (e) => events.push(e));
      const p: JobProgress = { phase: 'Counting', done: 1, total: 3, unit: 'items' };
      const handle = jobs.start('import', async (ctx) => {
        ctx.progress(p);
        await ctx.pausePoint();
        ctx.progress({ ...p, done: 3 });
        return 'counted';
      });
      jobs.pause(handle.jobId);
      expect(jobs.held()).toBe(handle.jobId);
      await until(() => jobs.outcome(handle.jobId).state === 'paused');
      expect(jobs.outcome(handle.jobId)).toEqual({ state: 'paused', progress: p });
      // Asking again changes nothing.
      jobs.pause(handle.jobId);
      jobs.resume(handle.jobId);
      await until(() => jobs.outcome(handle.jobId).state === 'done');
      expect(events.map((e) => e.type).filter((t) => t !== 'job.progress')).toEqual([
        'job.paused',
        'job.resumed',
        'job.done',
      ]);
      expect(events[0]?.type).toBe('job.progress');
      expect(jobs.outcome(handle.jobId)).toEqual({ state: 'done', result: 'counted' });
      expect(jobs.held()).toBeNull();
    });

    it('ends a paused job that is cancelled as cancelled, without going on', async () => {
      const events: EngineEvent[] = [];
      const jobs = new JobManager(fixedClock(START), 100, (e) => events.push(e));
      let ranOn = false;
      const handle = jobs.start('check', async (ctx) => {
        await ctx.pausePoint();
        ranOn = true;
        return null;
      });
      jobs.pause(handle.jobId);
      await until(() => jobs.outcome(handle.jobId).state === 'paused');
      jobs.cancel(handle.jobId);
      await until(() => jobs.outcome(handle.jobId).state === 'cancelled');
      expect(ranOn).toBe(false);
      expect(events.map((e) => e.type)).toEqual(['job.paused', 'job.cancelled']);
      expect(jobs.held()).toBeNull();
    });

    it('takes back a pause the job has not reached yet', async () => {
      const events: EngineEvent[] = [];
      const jobs = new JobManager(fixedClock(START), 100, (e) => events.push(e));
      const handle = jobs.start('export', async (ctx) => {
        await ctx.pausePoint();
        return 'written';
      });
      jobs.pause(handle.jobId);
      jobs.resume(handle.jobId);
      expect(jobs.held()).toBeNull();
      await until(() => jobs.outcome(handle.jobId).state === 'done');
      expect(events.map((e) => e.type)).toEqual(['job.done']);
    });

    it('refuses to pause a step, a recipe run or a comparison whatever its state, and leaves other ended jobs as they are', async () => {
      const jobs = new JobManager(fixedClock(START), 100, () => undefined);
      const words = {
        step: 'A step being applied cannot be paused.',
        recipe: 'A recipe run cannot be paused.',
        compare: 'A comparison cannot be paused.',
      };
      for (const kind of ['step', 'recipe', 'compare'] as const) {
        let release = (): void => undefined;
        const gate = new Promise<void>((r) => (release = r));
        const handle = jobs.start(kind, async () => {
          await gate;
          return null;
        });
        const e = thrown(() => jobs.pause(handle.jobId));
        expect(e).toMatchObject({ code: 'INVALID_INPUT', message: words[kind], fix: 'Let it finish, or cancel it.' });
        expect(e.detail).toEqual({ jobId: handle.jobId, kind });
        release();
        await until(() => jobs.outcome(handle.jobId).state === 'done');
        // Refused once it has ended too, so the answer does not depend on when the call came.
        expect(thrown(() => jobs.pause(handle.jobId)).message).toBe(words[kind]);
        jobs.resume(handle.jobId);
        expect(jobs.outcome(handle.jobId)).toEqual({ state: 'done', result: null });
      }
      const ended = jobs.start('import', async () => 'imported');
      await until(() => jobs.outcome(ended.jobId).state === 'done');
      jobs.pause(ended.jobId);
      expect(jobs.held()).toBeNull();
      expect(jobs.outcome(ended.jobId)).toEqual({ state: 'done', result: 'imported' });
      expect(thrown(() => jobs.resume('j999')).code).toBe('NOT_FOUND');
      expect(thrown(() => jobs.pause('j999')).code).toBe('NOT_FOUND');
    });

    it('a paused check run commits nothing and holds the project, then ends as an unpaused run does', async () => {
      const plain = await withProject();
      const first = await importFixture(plain, 'csv_well_daily_golden.csv');
      const expected = await awaitJob<CheckSummary>(plain, await plain.runChecks(first.id));

      const engine = await withProject();
      const ds = await importFixture(engine, 'csv_well_daily_golden.csv');
      const before = await engine.getProject();
      const issuesBefore = await issuesOf(engine, ds.id);
      const types: string[] = [];
      engine.on((e) => types.push(e.type));
      const handle = await engine.runChecks(ds.id);
      const paused = eventOf(engine, 'job.paused', handle.jobId);
      await engine.pauseJob(handle.jobId);
      await paused;
      const outcome = await engine.jobOutcome(handle.jobId);
      expect(outcome).toMatchObject({ state: 'paused', progress: { unit: 'items', phase: 'Running checks' } });

      // Reads go on; changes and new jobs are refused, naming the paused job; nothing was committed.
      expect((await engine.getProject()).auditHead).toEqual(before.auditHead);
      expect(await issuesOf(engine, ds.id)).toEqual(issuesBefore);
      await expect(engine.runChecks(ds.id)).rejects.toMatchObject({
        code: 'JOB_PAUSED',
        message:
          'A paused job holds the project: nothing else can change it or start until that job is resumed or cancelled.',
        fix: 'Resume or cancel the paused job in the Jobs panel, then try again.',
        detail: { jobId: handle.jobId },
      });
      await expect(engine.newProject({ name: 'Other', profile: PROFILE })).rejects.toMatchObject({
        code: 'JOB_PAUSED',
      });
      await expect(engine.saveProject()).rejects.toMatchObject({ code: 'JOB_PAUSED' });

      const resumed = eventOf(engine, 'job.resumed', handle.jobId);
      await engine.resumeJob(handle.jobId);
      await resumed;
      const summary = await awaitJob<CheckSummary>(engine, handle);
      expect({ ...summary, durationMs: 0 }).toEqual({ ...expected, durationMs: 0 });
      expect(types.filter((t) => t === 'job.paused' || t === 'job.resumed')).toEqual(['job.paused', 'job.resumed']);
      // Once the job has ended, changes are taken again.
      await awaitJob(engine, await engine.runChecks(ds.id));
    });

    it('a paused import adds nothing until it goes on, and nothing if it is cancelled', async () => {
      const engine = await withProject();
      const before = await engine.getProject();
      const handle = await engine.importFile({
        kind: 'bytes',
        bytes: fixtureBytes('csv_pipe_delimited.csv'),
        name: 'pipe.csv',
      });
      const paused = eventOf(engine, 'job.paused', handle.jobId);
      await engine.pauseJob(handle.jobId);
      await paused;
      expect(await engine.jobOutcome(handle.jobId)).toMatchObject({ state: 'paused', progress: { unit: 'bytes' } });
      expect((await engine.getProject()).datasets).toEqual([]);
      await engine.cancelJob(handle.jobId);
      await expect(awaitJob(engine, handle)).rejects.toMatchObject({ code: 'CANCELLED' });
      const after = await engine.getProject();
      expect(after.datasets).toEqual([]);
      expect(after.auditHead).toEqual(before.auditHead);

      const again = await engine.importFile({
        kind: 'bytes',
        bytes: fixtureBytes('csv_pipe_delimited.csv'),
        name: 'pipe.csv',
      });
      await engine.pauseJob(again.jobId);
      await eventOf(engine, 'job.paused', again.jobId);
      await engine.resumeJob(again.jobId);
      expect(await awaitJob<DatasetSummary>(engine, again)).toMatchObject({ id: 'd1', name: 'pipe' });
    });
  });
});
