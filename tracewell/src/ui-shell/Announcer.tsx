/**
 * Says when a job ends, pauses or goes on, so someone who cannot see the Jobs panel hears that an
 * import, a check run or an export has finished, failed, been cancelled or paused, without moving
 * the focus (WCAG 2.2 4.1.3, Status Messages). The message sits in a polite live region and is not
 * shown on screen.
 */
import { useEffect, useRef, useState } from 'react';
import { engineText, t as translateNow, type Translate } from './i18n';
import { useT, type TrackedJob } from './store';

/**
 * What is said when a job comes to its state from `before`: that it ended, paused or went on again.
 * Null while it runs on.
 */
export function jobAnnouncement(
  job: TrackedJob,
  t: Translate = translateNow,
  before?: TrackedJob['state'],
): string | null {
  switch (job.state) {
    case 'done':
      return t('{job}: finished.', { job: job.label });
    case 'failed':
      return t('{job}: failed. {error}', {
        job: job.label,
        error: job.error === undefined ? '' : engineText(job.error.message, job.error.messageText, t),
      }).trim();
    case 'cancelled':
      return t('{job}: cancelled.', { job: job.label });
    case 'paused':
      return t('{job}: paused.', { job: job.label });
    case 'running':
      return before === 'paused' ? t('{job}: resumed.', { job: job.label }) : null;
  }
}

export function Announcer(p: { jobs: Record<string, TrackedJob> }): React.JSX.Element {
  const [message, setMessage] = useState('');
  const t = useT();
  const seen = useRef(new Map<string, TrackedJob['state']>());
  useEffect(() => {
    for (const [id, job] of Object.entries(p.jobs)) {
      const before = seen.current.get(id);
      seen.current.set(id, job.state);
      // A job that has just started is not announced; any later change of state is.
      if (before === job.state || (before === undefined && job.state === 'running')) continue;
      const said = jobAnnouncement(job, t, before);
      if (said !== null) setMessage(said);
    }
  }, [p.jobs, t]);
  return (
    <div role="status" className="tw-visually-hidden" data-testid="tw-announcer">
      {message}
    </div>
  );
}
