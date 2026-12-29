// The connection to the Rust helper. All windows of this pack share one helper: the first
// window that asks for it becomes the host, which runs it and passes everything on over
// a channel. When that window closes, another one takes over with a new helper.
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { createSignal } from 'solid-js';
import { currentWidget } from 'zebar';
import { name as packName } from '../zpack.json';

const pingInterval = 30_000; // The helper stops when it hears nothing for 150 seconds.
const longestRetryDelay = 60_000;
const callTimeout = 6 * 60_000; // Only a last resort: the helper has its own timeouts.

// All packs in Zebar share these names, so the name of the pack keeps them apart.
const sharedName = `${packName}/bar-helper`;
const channel = new BroadcastChannel(sharedName);
const listeners = new Set();
const calls = new Map(); // The ones of this window that have no reply yet, by id.
let helper = null; // The id of the helper that runs now.
let hasFailed = false; // Whether it didn't even start.

const [isConnected, setIsConnected] = createSignal(false);
export { isConnected };

// Get every message that isn't a reply, and `stopped` when the helper is gone. A new
// window first gets the latest ones that it missed.
export function onHelperMessage(callback) {
  listeners.add(callback);
}

// Ask the helper for something, see `Call` in helper/src/main.rs. Waits for a helper that
// is still starting. A call isn't repeated when the helper stops halfway, because it
// could have been done already.
export function callHelper(call) {
  return new Promise((resolve, reject) => {
    if (hasFailed) {
      reject(new Error('The helper is not running.'));
      return;
    }
    const id = crypto.randomUUID();
    const timer = setTimeout(() => finish(id, { error: 'The helper did not answer.' }), callTimeout);
    calls.set(id, { call, resolve, reject, timer, isSent: false });
    sendCalls();
  });
}

// The same without an answer, and only when the helper runs now.
export function notifyHelper(call) {
  if (helper) publish({ type: 'call', helper, call });
}

// Open a link in the browser. `kind` is `github`, `azure-devops` or `web`, and decides
// which links are allowed.
export function openLink(kind, url) {
  return callHelper({ open: { kind, url } });
}

function sendCalls() {
  if (!helper) return;
  for (const [id, waiting] of calls) {
    if (waiting.isSent) continue;
    waiting.isSent = true;
    publish({ type: 'call', helper, id, call: waiting.call });
  }
}

function finish(id, { result, error }) {
  const waiting = calls.get(id);
  if (!waiting) return;
  calls.delete(id);
  clearTimeout(waiting.timer);
  if (error) waiting.reject(new Error(error));
  else waiting.resolve(result);
}

function handleMessage(message) {
  if (message.type === 'reply') finish(message.id, message);
  else listeners.forEach(callback => callback(message));
}

function handleStopped(failed) {
  hasFailed = failed;
  helper = null;
  setIsConnected(false);
  for (const [id, { isSent }] of calls) {
    if (isSent || failed) finish(id, { error: 'The helper stopped.' });
  }
  handleMessage({ type: 'stopped' });
}

function publish(data) {
  channel.postMessage(data);
  receive(data);
}

// Everything that goes over the channel, also from this window itself.
function receive(data) {
  if (data.type === 'hello') {
    if (isHost) announce();
  } else if (data.type === 'ready') {
    if (data.helper === helper) return;
    if (helper) handleStopped(false);
    hasFailed = false;
    helper = data.helper;
    setIsConnected(true);
    data.messages.forEach(handleMessage);
    sendCalls();
  } else if (data.type === 'stopped') {
    handleStopped(data.failed);
  } else if (data.type === 'message') {
    if (data.helper === helper) handleMessage(data.message);
  } else if (data.type === 'call') {
    if (data.helper === running?.id) write(data);
  }
}
channel.onmessage = ({ data }) => receive(data);

// The rest is only for the host.

let isHost = false;
let isStopping = false;
let running = null;
let retryTimer;
let retryDelay = 2000;
const early = []; // Output from before the process id is known.
const latest = new Map(); // The messages that a new window needs.

// Zebar looks for a relative program in its own folder instead of in `cwd`, so let a
// shell start it. zpack.json only allows exactly this.
function getCommand() {
  return navigator.userAgent.includes('Windows')
    ? { program: 'cmd', args: ['/d', '/c', 'bin\\bar-helper.exe'] }
    : { program: 'sh', args: ['-c', 'exec ./bin/bar-helper'] };
}

function announce() {
  if (running?.isReady) channel.postMessage({ type: 'ready', helper: running.id, messages: [...latest.values()] });
  else if (hasFailed) channel.postMessage({ type: 'stopped', failed: true });
}

function remember(message) {
  if (message.type === 'reply') return;
  if (message.type === 'state') {
    latest.delete('error');
    const used = new Set(message.media.map(item => `art ${item.art}`));
    for (const key of latest.keys()) {
      if (key.startsWith('art ') && !used.has(key)) latest.delete(key);
    }
  }
  // An error only matters to a new window when there is nothing else to show.
  if (message.type === 'error' && latest.has('state')) return;
  latest.set(message.type === 'art' ? `art ${message.id}` : message.type, message);
}

function handleOutput(text) {
  let message;
  try {
    message = JSON.parse(text);
  } catch (error) {
    console.error('Could not read a message of the helper.', error);
    return;
  }
  remember(message);
  if (running.isReady) {
    publish({ type: 'message', helper: running.id, message });
  } else {
    running.isReady = true;
    publish({ type: 'ready', helper: running.id, messages: [message] });
  }
}

function handleEvent({ type, data }) {
  if (type === 'stdout') handleOutput(data);
  else if (type === 'stderr') console.error('Helper:', data);
  else if (type === 'terminated') handleEnd();
}

function handleEnd() {
  const { isReady, startedAt } = running;
  running = null;
  latest.clear();
  publish({ type: 'stopped', failed: !isReady });
  if (isStopping) return;
  if (Date.now() - startedAt > longestRetryDelay) retryDelay = 2000;
  retryTimer = setTimeout(start, retryDelay);
  retryDelay = Math.min(retryDelay * 2, longestRetryDelay);
}

// Zebar's own `shellSpawn` and `shellWrite` log what they are given, which could put a
// token in the console. The second also sends another name than the `pid` that Zebar
// 3.3.1 expects.
async function start() {
  early.length = 0;
  running = { id: crypto.randomUUID(), pid: null, isReady: false, startedAt: Date.now() };
  const cwd = currentWidget().htmlPath.replace(/[\\/]dist[\\/][^\\/]+$/, '');
  try {
    const pid = await invoke('shell_spawn', { ...getCommand(), options: { cwd } });
    if (isStopping) {
      kill(pid);
      return;
    }
    running.pid = pid;
  } catch (error) {
    console.error('Could not start the helper.', error);
    handleEnd();
    return;
  }
  for (const payload of early.splice(0)) {
    if (payload.pid === running?.pid) handleEvent(payload.event);
  }
}

function write({ id, call }) {
  if (!running?.pid) return;
  const message = { type: 'reply', id, error: 'Could not reach the helper.' };
  invoke('shell_write', { pid: running.pid, buffer: `${JSON.stringify({ id, call })}\n` })
    .catch(() => id && publish({ type: 'message', helper, message }));
}

function kill(pid) {
  void invoke('shell_kill', { pid }).catch(() => {});
}

// Zebar keeps the helper running when the window closes, so call this before that.
export function stopHelper() {
  if (isStopping) return;
  isStopping = true;
  clearTimeout(retryTimer);
  if (!isHost) return;
  if (running?.pid) kill(running.pid);
  publish({ type: 'stopped', failed: false });
}
window.addEventListener('pagehide', stopHelper);

channel.postMessage({ type: 'hello' });
void navigator.locks.request(sharedName, async () => {
  isHost = true;
  // The previous host may have been closed without a word.
  publish({ type: 'stopped', failed: false });
  await listen('shell-emit', ({ payload }) => {
    if (!running || isStopping) return;
    if (running.pid === null) early.push(payload);
    else if (payload.pid === running.pid) handleEvent(payload.event);
  });
  if (!isStopping) void start();
  setInterval(() => notifyHelper('ping'), pingInterval);
  // Stay the host until this window closes.
  await new Promise(() => {});
}).catch(error => console.error('Could not connect to the helper.', error));
