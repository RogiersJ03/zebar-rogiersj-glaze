import { callHelper } from './helper.js';
import { createShared } from './shared.js';

export const devopsErrors = {
  'no-token': 'Add a new token for this organization.',
  'no-store': 'Could not use the password store of your system.',
  'bad-settings': 'The settings have a mistake. Fix that first.',
  'bad-token': 'The token was rejected. It may have expired.',
  'no-organization': 'This organization was not found.',
  forbidden: 'The token does not have enough permissions.',
  unavailable: 'Could not reach Azure DevOps.',
};

async function callDevops(azureDevops) {
  try {
    return await callHelper({ azureDevops });
  } catch (error) {
    console.error('Could not reach Azure DevOps.', error);
    return { error: 'unavailable' };
  }
}

// With an empty organization, the helper uses all of them.
export function fetchPage({ tab, filter, page, organization }) {
  return callDevops({ action: 'list', tab, filter, page, organization });
}

// Both return an error code, or undefined when it worked.
export async function saveOrganization(organization, token) {
  return (await callDevops({ action: 'save', organization, token })).error;
}

export async function removeOrganization(organization) {
  return (await callDevops({ action: 'remove', organization })).error;
}

// The organizations, with how many reviews and approvals are waiting in each.
export function createDevops() {
  return createShared('azure-devops', async previous => {
    const { organizations, error } = await callDevops({ action: 'badge' });
    if (!organizations) return { organizations: previous.organizations, error };
    return {
      organizations: organizations.map(organization => {
        // Keep showing the last known counts while Azure DevOps is unreachable.
        const last = previous.organizations?.find(({ name }) => name === organization.name);
        return organization.error === 'unavailable' && last
          ? { ...last, error: organization.error }
          : organization;
      }),
    };
  });
}

export function countWaiting(organizations, key) {
  return (organizations ?? []).reduce((total, organization) => total + organization[key], 0);
}

// Accepts the name or the address of an organization. Returns null for anything else.
export function parseOrganization(input) {
  const text = input.trim().replace(/^https?:\/\//i, '');
  const name = text.match(/^dev\.azure\.com\/([^/?#]+)/i)?.[1]
    ?? text.match(/^([^./]+)\.visualstudio\.com(?:\/|$)/i)?.[1]
    ?? text;
  return /^[a-z0-9][a-z0-9-]*$/i.test(name) ? name : null;
}

// `encodeURIComponent` leaves some characters that can mean something in an address.
function encode(text) {
  return encodeURIComponent(text).replace(/[!'()*]/g, character => `%${character.charCodeAt(0).toString(16).toUpperCase()}`);
}

export function getOrganizationUrl(organization) {
  return `https://dev.azure.com/${organization}`;
}

export function getTokenUrl(organization) {
  return `${getOrganizationUrl(organization)}/_usersSettings/tokens`;
}

export function getItemUrl({ kind, organization, project, repo, id, runId }) {
  const base = `${getOrganizationUrl(organization)}/${encode(project)}`;
  if (kind === 'pull') return `${base}/_git/${encode(repo)}/pullrequest/${id}`;
  if (kind === 'work') return `${base}/_workitems/edit/${id}`;
  if (kind === 'release') return `${base}/_releaseProgress?_a=release-pipeline-progress&releaseId=${runId}`;
  return runId ? `${base}/_build/results?buildId=${runId}` : `${base}/_build`;
}
