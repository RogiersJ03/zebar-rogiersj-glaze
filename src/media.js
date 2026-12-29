import { createEffect, createSignal, onCleanup } from 'solid-js';
import { isConnected, notifyHelper, onHelperMessage } from './helper.js';
import { name as packName } from '../zpack.json';

const [mediaState, setMediaState] = createSignal(null);
// The album art as an address by id, of what is in the state now.
const [art, setArt] = createSignal({});
const [mediaError, setMediaError] = createSignal('');
export { art, mediaError, mediaState };

let errorTimer;
onHelperMessage(message => {
  if (message.type === 'state') {
    if (!mediaState()) setMediaError('');
    setMediaState(message);
    const used = new Set(message.media.map(item => item.art));
    setArt(all => Object.fromEntries(Object.entries(all).filter(([id]) => used.has(id))));
  } else if (message.type === 'art') {
    setArt(all => ({ ...all, [message.id]: message.url }));
  } else if (message.type === 'error') {
    setMediaError(message.message);
    clearTimeout(errorTimer);
    // Without a state, the error is all there is to show.
    if (mediaState()) errorTimer = setTimeout(() => setMediaError(''), 5000);
  } else if (message.type === 'stopped') {
    setMediaState(null);
    setMediaError('');
  }
});

// Control media or audio, see `Command` in helper/src/main.rs.
export function sendMedia(command) {
  notifyHelper({ media: command });
}

// Lets the helper look for changes more often, as long as this widget is open.
export function watchMedia() {
  createEffect(() => {
    if (!isConnected()) return;
    notifyHelper('watchMedia');
    const timer = setInterval(() => notifyHelper('watchMedia'), 5000);
    onCleanup(() => clearInterval(timer));
  });
}

// Whether the bar shows the title of the media. The popup changes it, and the bars on
// every monitor follow. Returns the setting and a function to change it.
export function createTitleSetting() {
  const key = `${packName}/media-title-hidden`;
  const read = () => localStorage.getItem(key) !== 'true';
  const [isShown, setIsShown] = createSignal(read());

  function handleStorage(event) {
    if (event.key === key) setIsShown(read());
  }
  window.addEventListener('storage', handleStorage);
  onCleanup(() => window.removeEventListener('storage', handleStorage));

  function change(shown) {
    localStorage.setItem(key, String(!shown));
    setIsShown(shown);
  }

  return [isShown, change];
}

// The media to show in the bar: what is playing, or else what was paused.
export function getMainMedia(state) {
  return state?.media.find(item => item.playing) ?? state?.media[0];
}

// The position in seconds at `now`, because the helper only reports changes.
export function getPosition({ position, updatedAt, playing, rate, duration }, now) {
  const elapsed = playing && updatedAt > 0 ? Math.max(0, now - updatedAt) / 1000 * rate : 0;
  return Math.min(Math.max(0, position + elapsed), duration);
}

export function formatTime(seconds) {
  const total = Math.floor(seconds);
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor(total / 60) % 60;
  const rest = String(total % 60).padStart(2, '0');
  return hours ? `${hours}:${String(minutes).padStart(2, '0')}:${rest}` : `${minutes}:${rest}`;
}

export function getVolumeIcon(volume, muted) {
  if (muted) return 'nf-md-volume_off';
  if (volume > 60) return 'nf-md-volume_high';
  return volume > 20 ? 'nf-md-volume_medium' : 'nf-md-volume_low';
}
