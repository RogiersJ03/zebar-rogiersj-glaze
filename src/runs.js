import { createShared } from './shared.js';

// What GitHub Actions and the pipelines of Azure DevOps have in common. The helper gives the
// runs of both the same shape. `repo` is where the workflow of a run is.

const runningInterval = 15_000;
// GitHub allows 5000 requests per hour. This leaves half of them for everything else.
const intervalPerRequest = 1500;

// The time until the next refresh in milliseconds: sooner while something runs.
export function getInterval(seconds, runningCount, sourceCount) {
  const interval = seconds * 1000;
  return Math.max(
    runningCount ? Math.min(runningInterval, interval) : interval,
    (runningCount + sourceCount) * intervalPerRequest,
  );
}

export const isUnfinished = run => run.status !== 'completed';
// A run that waits for an approval can do so for days, so that isn't running.
export const isRunning = run => isUnfinished(run) && run.status !== 'waiting';
export const isFailed = run => ['failure', 'timed_out', 'startup_failure'].includes(run.conclusion);

// What still runs comes first, and then the newest.
export function sortRuns(runs) {
  return runs.toSorted((a, b) => (
    isUnfinished(b) - isUnfinished(a) || new Date(b.startedAt) - new Date(a.startedAt)
  ));
}

const getRunKey = ({ repo, id, attempt }) => `${repo}/${id}/${attempt}`;

// Workflows that failed the last time that they finished on a branch.
function getFailures(runs) {
  const latest = new Map();
  for (const run of sortRuns(runs)) {
    const key = `${run.repo}/${run.workflowId}/${run.branch}`;
    if (!isUnfinished(run) && !latest.has(key)) latest.set(key, run);
  }
  return [...latest.values()].filter(isFailed);
}

// The failures that were already on the screen, so that the bar only warns about new ones.
export function createSeenFailures(name, runs) {
  return createShared(name, async previous => {
    const keys = getFailures(runs()).map(getRunKey);
    return { keys: [...new Set([...keys, ...previous.keys ?? []])].slice(0, 500) };
  });
}

export function getNewFailures(runs, seen) {
  const keys = new Set(seen.keys);
  return getFailures(runs).filter(run => !keys.has(getRunKey(run)));
}

export function getProgress(run) {
  if (run.status === 'waiting') return 'waiting for approval';
  if (run.status !== 'in_progress') return isUnfinished(run) ? 'queued' : (run.conclusion ?? 'finished').replaceAll('_', ' ');
  const { jobsDone, jobCount, step } = run.progress ?? {};
  const steps = step && `step ${step.number} of ${step.count}`;
  if (jobCount > 1) return [`${jobsDone} of ${jobCount} jobs done`, steps].filter(Boolean).join(', ');
  return steps ?? 'running';
}

export function formatDuration(milliseconds) {
  const seconds = Math.max(0, Math.round(milliseconds / 1000));
  const minutes = Math.floor(seconds / 60);
  if (minutes >= 60) return `${Math.floor(minutes / 60)} hr ${minutes % 60} min`;
  return minutes ? `${minutes} min ${seconds % 60} s` : `${seconds} s`;
}
