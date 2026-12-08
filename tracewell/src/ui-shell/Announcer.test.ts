import { describe, expect, it } from 'vitest';
import { jobAnnouncement } from './Announcer';
import type { TrackedJob } from './store';

const job = (state: TrackedJob['state'], error?: string): TrackedJob => {
  const base: TrackedJob = {
    handle: { jobId: 'j1' } as TrackedJob['handle'],
    label: 'Run checks',
    progress: null,
    state,
  };
  if (error === undefined) return base;
  return {
    ...base,
    error: { code: 'INTERNAL', message: error, fix: 'Try again.' } as NonNullable<TrackedJob['error']>,
  };
};

describe('jobAnnouncement', () => {
  it('says how a job ended, and nothing while it runs', () => {
    expect(jobAnnouncement(job('running'))).toBeNull();
    expect(jobAnnouncement(job('done'))).toBe('Run checks: finished.');
    expect(jobAnnouncement(job('cancelled'))).toBe('Run checks: cancelled.');
    expect(jobAnnouncement(job('failed', 'The file is not a CSV.'))).toBe('Run checks: failed. The file is not a CSV.');
  });

  it('says when a job pauses and when it goes on again', () => {
    expect(jobAnnouncement(job('paused'), undefined, 'running')).toBe('Run checks: paused.');
    expect(jobAnnouncement(job('running'), undefined, 'paused')).toBe('Run checks: resumed.');
    expect(jobAnnouncement(job('cancelled'), undefined, 'paused')).toBe('Run checks: cancelled.');
  });
});
