import { createSignal, onCleanup, onMount } from 'solid-js';
import { currentWidget } from 'zebar';
import { name as packName } from '../zpack.json';

// State that the bars on every monitor and the popups share, so that only one of
// them needs to load it. Returns the state and a function to refresh it, unless it's
// newer than `maxAge` milliseconds. That can be a function of the state too.
export function createShared(name, load) {
  // All packs in Zebar share one storage, so the name of the pack keeps them apart.
  const key = `${packName}/${name}`;

  function read() {
    try {
      return JSON.parse(localStorage.getItem(key)) ?? { fetchedAt: 0 };
    } catch {
      return { fetchedAt: 0 };
    }
  }

  const [state, setState] = createSignal(read());

  function handleStorage(event) {
    if (event.key === key) setState(read());
  }
  window.addEventListener('storage', handleStorage);
  onCleanup(() => window.removeEventListener('storage', handleStorage));

  function refresh(maxAge = 0) {
    return navigator.locks.request(key, async () => {
      const previous = read();
      const allowed = typeof maxAge === 'function' ? maxAge(previous) : maxAge;
      if (Date.now() - previous.fetchedAt < allowed) return;
      const next = await load(previous);
      localStorage.setItem(key, JSON.stringify({ ...next, fetchedAt: Date.now() }));
      setState(read());
    });
  }

  return [state, refresh];
}

const relativeFormat = new Intl.RelativeTimeFormat(undefined, { numeric: 'auto', style: 'narrow' });

export function formatAge(date) {
  const minutes = Math.round((new Date(date) - Date.now()) / 60_000);
  if (minutes > -60) return relativeFormat.format(Math.min(minutes, 0), 'minute');
  if (minutes > -60 * 24) return relativeFormat.format(Math.round(minutes / 60), 'hour');
  return relativeFormat.format(Math.round(minutes / 60 / 24), 'day');
}

// Close this popup on Escape or when it loses focus. Returns a function to close it.
export function createPopup(beforeClose) {
  let widget;
  let closing = false;

  function close() {
    if (closing) return;
    closing = true;
    beforeClose?.();
    void widget.close().catch(error => {
      closing = false;
      console.error('Could not close the popup.', error);
    });
  }

  onMount(() => {
    widget = currentWidget();
    const handleKey = event => {
      if (event.key === 'Escape') close();
    };
    window.addEventListener('keydown', handleKey);
    onCleanup(() => window.removeEventListener('keydown', handleKey));
    void widget.tauriWindow.listen('tauri://blur', close)
      .catch(error => console.error('Could not watch the popup focus.', error));
  });

  return close;
}
