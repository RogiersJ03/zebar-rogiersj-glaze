import { callHelper } from './helper.js';
import { createShared } from './shared.js';

export const errorMessages = {
  'no-token': 'Add a GitHub token to see your notifications.',
  'no-store': 'Could not use the password store of your system.',
  'bad-token': 'GitHub rejected the token. It may have expired.',
  forbidden: 'GitHub refused the request. Check the token\'s "notifications" scope, or try again later.',
  unavailable: 'Could not reach GitHub.',
};

async function callGithub(github) {
  try {
    return await callHelper({ github });
  } catch (error) {
    console.error('Could not load the GitHub notifications.', error);
    return { error: 'unavailable' };
  }
}

export function fetchAllPage(page) {
  return callGithub({ action: 'all', page });
}

// Returns an error code, or undefined when it worked.
export async function saveToken(token) {
  return (await callHelper({ github: { action: 'save', token } })).error;
}

export function createUnread() {
  return createShared('github-unread', async previous => {
    const { items, error } = await callGithub({ action: 'unread' });
    // Threads can move between pages while they are being fetched.
    if (items) return { items: [...new Map(items.map(item => [item.id, item])).values()] };
    // Keep showing the last known list while GitHub is unreachable.
    return { items: error === 'unavailable' ? previous.items : null, error };
  });
}

// The API only gives API URLs, so work out the matching page on github.com.
export function getWebUrl({ type, url, commentUrl, repoUrl }) {
  const [, kind, id] = url?.match(/\/(pulls|issues|commits)\/([^/]+)$/) ?? [];
  if (kind === 'commits') return `${repoUrl}/commit/${id}`;
  if (kind) {
    const comment = commentUrl?.match(/\/issues\/comments\/(\d+)$/)?.[1];
    return `${repoUrl}/${kind === 'pulls' ? 'pull' : 'issues'}/${id}${comment ? `#issuecomment-${comment}` : ''}`;
  }

  const section = { Release: 'releases', Discussion: 'discussions', CheckSuite: 'actions' }[type];
  return section ? `${repoUrl}/${section}` : repoUrl;
}
