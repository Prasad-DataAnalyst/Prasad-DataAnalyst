/**
 * Says when a job ends, so someone who cannot see the Jobs panel hears that an import, a check
 * run or an export has finished, failed or been cancelled, without moving the focus (WCAG 2.2
 * 4.1.3, Status Messages). The message sits in a polite live region and is not shown on screen.
 */
import { useEffect, useRef, useState } from 'react';
import type { TrackedJob } from './store';

/** What is said when a job ends; null while it runs. */
export function jobAnnouncement(job: TrackedJob): string | null {
  switch (job.state) {
    case 'done':
      return `${job.label}: finished.`;
    case 'failed':
      return `${job.label}: failed. ${job.error?.message ?? ''}`.trim();
    case 'cancelled':
      return `${job.label}: cancelled.`;
    case 'running':
      return null;
  }
}

export function Announcer(p: { jobs: Record<string, TrackedJob> }): React.JSX.Element {
  const [message, setMessage] = useState('');
  const seen = useRef(new Map<string, TrackedJob['state']>());
  useEffect(() => {
    for (const [id, job] of Object.entries(p.jobs)) {
      const before = seen.current.get(id);
      seen.current.set(id, job.state);
      if (before === 'running' || (before === undefined && job.state !== 'running')) {
        const said = jobAnnouncement(job);
        if (said !== null && before !== job.state) setMessage(said);
      }
    }
  }, [p.jobs]);
  return (
    <div role="status" className="tw-visually-hidden" data-testid="tw-announcer">
      {message}
    </div>
  );
}
