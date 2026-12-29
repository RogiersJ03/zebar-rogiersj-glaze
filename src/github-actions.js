import { callHelper } from './helper.js';
import { settings } from './settings.js';
import { createShared } from './shared.js';

export const actionsErrors = {
  'no-token': 'Add a token to see the runs.',
  'needs-token': 'Not found. A private repository needs an Actions token.',
  'no-store': 'Could not use the password store of your system.',
  'bad-settings': 'The settings have a mistake. Fix that first.',
  'bad-token': 'GitHub rejected the token. It may have expired.',
  'no-repository': 'This is not a repository, like "owner/name".',
  'no-owner': 'This is not the name of a user or organization.',
  'other-owner': 'This token was made for another user or organization.',
  'not-found': 'Not found, or the token has no access to it.',
  'empty-token': 'Paste a token for this account.',
  'classic-token': 'That is a classic token. Only a fine-grained one can be read-only for Actions.',
  forbidden: 'The token has no read access to Actions.',
  moved: 'This repository has a new name. Add it again.',
  limited: 'GitHub is getting too many requests. Trying again later.',
  unavailable: 'Could not reach GitHub.',
};

// These pass by themselves, so there is nothing to fix.
const temporaryErrors = ['unavailable', 'limited'];
export const isTemporary = error => temporaryErrors.includes(error);

// A new token can fix these.
const tokenErrors = ['no-token', 'needs-token', 'bad-token', 'forbidden', 'not-found'];
export const needsToken = error => tokenErrors.includes(error);

const runningInterval = 15_000;
// GitHub allows 5000 requests per hour. This leaves half of them for everything else.
const intervalPerRequest = 1500;

async function callActions(githubActions) {
  try {
    return await callHelper({ githubActions });
  } catch (error) {
    console.error('Could not reach GitHub Actions.', error);
    return { error: 'unavailable' };
  }
}

// These return an error code, or undefined when it worked.
export async function saveRepository(repository) {
  return (await callActions({ action: 'save', repository })).error;
}

export async function removeRepository(repository) {
  return (await callActions({ action: 'remove', repository })).error;
}

// Without an owner, the helper finds out who the token was made for.
export async function saveToken(owner, token) {
  return (await callActions({ action: 'saveToken', owner, token })).error;
}

export async function removeToken(owner) {
  return (await callActions({ action: 'removeToken', owner })).error;
}

// The repositories that the tokens have access to, and whether the token of each owner works.
export function findRepositories() {
  return callActions({ action: 'find' });
}

const getVersion = () => JSON.stringify([settings().github.repositories, settings().github.tokenOwners]);

// The repositories with their latest runs, a function to refresh them, and one to do that
// when it's time.
export function createActions() {
  const [actions, refresh] = createShared('github-actions', async previous => {
    const version = getVersion();
    const { repositories, owners, error } = await callActions({ action: 'runs' });
    if (!repositories) return { ...previous, version, error };
    return {
      version,
      owners, // The ones that have a token.
      repositories: repositories.map(repository => {
        // Keep showing the last known runs while GitHub is unreachable.
        const last = previous.repositories?.find(({ name }) => name === repository.name);
        return isTemporary(repository.error) && last ? { ...repository, runs: last.runs } : repository;
      }),
    };
  });

  const refreshIfDue = () => refresh(state => {
    if (state.version !== getVersion()) return 0;
    const interval = settings().github.intervalSeconds * 1000;
    const running = getRunning(state).length;
    const requests = (state.repositories?.length ?? 0) + running;
    return Math.max(running ? Math.min(runningInterval, interval) : interval, requests * intervalPerRequest);
  });

  return [actions, refresh, refreshIfDue];
}

// The failures that were already on the screen, so that the bar only warns about new ones.
export function createSeenFailures(actions) {
  return createShared('github-actions-seen', async previous => {
    const keys = getFailures(actions()).map(getRunKey);
    return { keys: [...new Set([...keys, ...previous.keys ?? []])].slice(0, 500) };
  });
}

const getRunKey = ({ repo, id, attempt }) => `${repo}/${id}/${attempt}`;

export const isUnfinished = run => run.status !== 'completed';
// A run that waits for an approval can do so for days, so that isn't running.
export const isRunning = run => isUnfinished(run) && run.status !== 'waiting';
export const isFailed = run => ['failure', 'timed_out', 'startup_failure'].includes(run.conclusion);

function flatten(repositories) {
  return (repositories ?? []).flatMap(({ name, runs }) => runs.map(run => ({ ...run, repo: name })));
}

// What still runs comes first, and then the newest.
export function getRuns({ repositories }) {
  return flatten(repositories).sort((a, b) => (
    isUnfinished(b) - isUnfinished(a) || new Date(b.startedAt) - new Date(a.startedAt)
  ));
}

// What was running is no longer certain when a repository can't be reached.
export function getRunning({ repositories, error }) {
  if (error) return [];
  return flatten(repositories?.filter(repository => !repository.error)).filter(isRunning);
}

// Workflows that failed the last time that they finished on a branch.
export function getFailures(actions) {
  const latest = new Map();
  for (const run of getRuns(actions)) {
    const key = `${run.repo}/${run.workflowId}/${run.branch}`;
    if (!isUnfinished(run) && !latest.has(key)) latest.set(key, run);
  }
  return [...latest.values()].filter(isFailed);
}

export function getNewFailures(actions, seen) {
  const keys = new Set(seen.keys);
  return getFailures(actions).filter(run => !keys.has(getRunKey(run)));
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

// Accepts the name or the address of a repository. Returns null for anything else.
export function parseRepository(input) {
  const text = input.trim().replace(/^(https?:\/\/)?(www\.)?github\.com\//i, '');
  const [, owner, name] = text.match(/^([a-z0-9][\w-]*)\/([\w.-]+)(?:[/?#].*)?$/i) ?? [];
  const repository = name?.replace(/\.git$/i, '');
  return repository && !/^\.{1,2}$/.test(repository) ? `${owner}/${repository}` : null;
}

// Accepts the name or the address of a user or organization, or of one of its repositories.
export function parseOwner(input) {
  const text = input.trim().replace(/^(https?:\/\/)?(www\.)?github\.com\/(orgs\/)?/i, '');
  return text.match(/^([a-z0-9][\w-]*)(?:[/?#].*)?$/i)?.[1] ?? null;
}

export const getOwner = repository => repository.split('/')[0];
export const isSame = (a, b) => a.toLowerCase() === b.toLowerCase();

export function getRunUrl({ repo, id }) {
  return `https://github.com/${repo}/actions/runs/${id}`;
}

// Fills in everything but the repositories and the expiration date.
export function getTokenUrl(owner) {
  const query = new URLSearchParams({
    name: ['zebar-actions', owner].filter(Boolean).join('-').slice(0, 40),
    description: 'Shows GitHub Actions in Zebar. Read-only.',
    actions: 'read',
  });
  if (owner) query.set('target_name', owner); // Otherwise it's the user.
  return `https://github.com/settings/personal-access-tokens/new?${query}`;
}
