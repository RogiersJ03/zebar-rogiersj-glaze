// The settings of `~/.config/zebar/zebar-rogiersj-glaze.json`, which the helper reads.
import { createMemo, createSignal } from 'solid-js';
import schema from '../config.schema.json';
import { callHelper, onHelperMessage } from './helper.js';
import { name as packName } from '../zpack.json';

const key = `${packName}/settings`;

function getDefaults({ properties, default: value }) {
  if (!properties) return value;
  return Object.fromEntries(Object.entries(properties).map(([name, part]) => [name, getDefaults(part)]));
}

function merge(defaults, values) {
  const isObject = value => value && typeof value === 'object' && !Array.isArray(value);
  if (!isObject(defaults) || !isObject(values)) return values ?? defaults;
  const names = new Set([...Object.keys(defaults), ...Object.keys(values)]);
  return Object.fromEntries([...names].map(name => [name, merge(defaults[name], values[name])]));
}

// Start with the last known settings, as the helper needs a moment to start.
function readLast() {
  try {
    return JSON.parse(localStorage.getItem(key)) ?? {};
  } catch {
    return {};
  }
}

const [settings, setSettings] = createSignal(merge(getDefaults(schema), readLast()));
// What is wrong with the file, if anything. The last settings that worked stay in use.
const [settingsError, setSettingsError] = createSignal(null);
export { settings, settingsError };

onHelperMessage(message => {
  if (message.type !== 'config') return;
  localStorage.setItem(key, JSON.stringify(message.settings));
  setSettings(message.settings);
  setSettingsError(message.error);
});

// A part of the settings that only changes when its content does.
export function createSetting(select) {
  const text = createMemo(() => JSON.stringify(select(settings())));
  return createMemo(() => JSON.parse(text()));
}

// Opens the file in the editor.
export function editSettings() {
  return callHelper({ config: { action: 'edit' } });
}
