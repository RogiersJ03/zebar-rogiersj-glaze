import { invoke } from '@tauri-apps/api/core';
import { createSignal, onCleanup, onMount } from 'solid-js';
import { currentWidget } from 'zebar';

// Zebar's own `shellExec` logs everything it's given, which could put a token in
// the console. Programs and arguments must match `shellCommands` in zpack.json.
function run(program, args, options = {}) {
  return invoke('shell_exec', { program, args, options });
}

export function packPath() {
  return currentWidget().htmlPath.replace(/[\\/]dist[\\/][^\\/]+$/, '');
}

// How to start the Rust helper. Zebar looks for a relative program in its own folder
// instead of in `cwd`, so let a shell start it. Never put anything from outside this
// pack in the arguments, as the shell could run it: use environment variables.
export function getHelperCommand(args) {
  return navigator.userAgent.includes('Windows')
    ? { program: 'cmd', args: ['/d', '/c', 'bin\\bar-helper.exe', ...args] }
    : { program: 'sh', args: ['-c', `exec ./bin/bar-helper ${args.join(' ')}`] };
}

// Run a command of the Rust helper and parse the JSON that it prints.
export async function runHelper(command, env = {}) {
  const { program, args } = getHelperCommand(command);
  const { stdout } = await run(program, args, { cwd: packPath(), env });
  return JSON.parse(stdout);
}

// Open a link in the browser. `kind` is `github`, `azure-devops` or `web`, and decides
// which links are allowed.
export function openLink(kind, url) {
  return runHelper(['open', kind], { ZEBAR_LINK: url });
}

// State that the bars on every monitor and the popups share, so that only one of
// them needs to load it.
export function createShared(key, load) {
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
      if (Date.now() - previous.fetchedAt < maxAge) return;
      const next = await load(previous);
      localStorage.setItem(key, JSON.stringify({ ...next, fetchedAt: Date.now() }));
      setState(read());
    });
  }

  return [state, refresh];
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
