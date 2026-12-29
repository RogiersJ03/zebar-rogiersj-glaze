import { callHelper } from './helper.js';
import { settings } from './settings.js';
import { createShared } from './shared.js';

export const healthErrors = {
  unavailable: 'Could not run the health checks.',
};

// What the results depend on.
const getVersion = () => JSON.stringify(settings().health);

// Returns the results, a function to check now, and one to check when it's time.
export function createHealth() {
  const [health, refresh] = createShared('health', async previous => {
    try {
      const { checks } = await callHelper({ health: { action: 'check' } });
      return { checks, version: getVersion() };
    } catch (error) {
      console.error('Could not run the health checks.', error);
      return { checks: previous.checks, version: getVersion(), error: 'unavailable' };
    }
  });

  const refreshIfDue = () => refresh(({ checks, version }) => {
    if (version !== getVersion()) return 0;
    // While offline, check often so that the results are back soon after reconnecting.
    return checks?.some(check => check.unknown) ? 4000 : settings().health.intervalSeconds * 1000;
  });

  return [health, refresh, refreshIfDue];
}

export function addCheck(check) {
  return callHelper({ health: { action: 'add', check } });
}

// Keeps the position of the check and any other settings it has.
export function editCheck({ name, url }, changes) {
  return callHelper({ health: { action: 'edit', original: { name, url }, changes } });
}

export function removeCheck({ name, url }) {
  return callHelper({ health: { action: 'remove', original: { name, url } } });
}

// Returns null when nothing is filled in, which removes the setting, and undefined when
// it isn't a status or a list of them.
export function parseStatus(input) {
  const statuses = input.split(/[\s,]+/).filter(Boolean);
  if (!statuses.every(status => /^[1-5]\d\d$/.test(status))) return undefined;
  return statuses.length > 1 ? statuses.map(Number) : statuses.map(Number)[0] ?? null;
}

// Returns null when the address can't be checked.
export function parseAddress(input) {
  const text = input.trim();
  const isLocal = /^(localhost|127\.|\[::1\])/i.test(text);
  const address = text.includes('://') ? text : `${isLocal ? 'http' : 'https'}://${text}`;
  try {
    const { protocol, hostname, port } = new URL(address);
    const isValid = protocol === 'tcp:' ? port : ['http:', 'https:'].includes(protocol);
    return hostname && isValid && !/[\s"]/.test(address) ? address : null;
  } catch {
    return null;
  }
}
