import { createMemo, createSignal, For, onMount, Show } from 'solid-js';
import { render } from 'solid-js/web';
import { addCheck, createHealth, editCheck, healthErrors, parseAddress, parseStatus, removeCheck } from './health.js';
import { openLink, stopHelper } from './helper.js';
import {
  button, buttonGroup, content, footer, formActions, header, heading, input, message, popup, primaryButton, refreshIcon,
} from './ui-styles.js';
import { editSettings, settings, settingsError } from './settings.js';
import { createPopup } from './shared.js';

// Adds a check, or edits `props.check` when that is given.
function CheckForm(props) {
  const { name = '', url = '', expectedStatus = [] } = props.check ?? {};
  const [address, setAddress] = createSignal(url);
  const [error, setError] = createSignal('');
  const isTcp = () => /^\s*tcp:/i.test(address());
  let urlInput;
  let nameInput;
  let statusInput;

  onMount(() => urlInput.focus());

  async function submit(event) {
    event.preventDefault();
    if (props.busy) return;
    const newUrl = parseAddress(address());
    const newStatus = isTcp() ? null : parseStatus(statusInput.value);
    if (!newUrl) {
      setError('Use a web address, or tcp://host:port.');
    } else if (newUrl !== url && props.checks.some(check => check.url === newUrl)) {
      setError('That address is already in the list.');
    } else if (newStatus === undefined) {
      setError('Use a status like 401, or several like 200, 401.');
    } else {
      setError('');
      const newName = nameInput.value.trim() || new URL(newUrl).host;
      const saved = await props.onSave({ name: newName, url: newUrl, expectedStatus: newStatus });
      if (!saved) setError('Could not save the check.');
    }
  }

  return (
    <form class="my-3 grid gap-2" onSubmit={submit}>
      <label for="address">Address</label>
      <input ref={urlInput} id="address" class={input} value={url} onInput={event => setAddress(event.currentTarget.value)} autocomplete="off" spellcheck={false} placeholder="https://example.com/health" />
      <p class="text-xs text-muted">For something that is not a web app, use its host and port, like tcp://localhost:5432.</p>
      <label for="name">Name (optional)</label>
      <input ref={nameInput} id="name" class={input} value={name} autocomplete="off" spellcheck={false} />
      <label for="status">Expected status (optional)</label>
      <input ref={statusInput} id="status" class={input} value={expectedStatus.join(', ')} disabled={isTcp()} autocomplete="off" spellcheck={false} placeholder="200-299" />
      <p class="text-xs text-muted">A status like 401, or several like 200, 401.</p>
      <Show when={error()}><p class="text-danger" role="alert">{error()}</p></Show>
      <div class={formActions}>
        <button type="submit" class={primaryButton} disabled={props.busy}>{props.busy ? 'Saving…' : 'Save'}</button>
      </div>
    </form>
  );
}

function HealthChecks() {
  const [health, refreshHealth] = createHealth();
  const [busy, setBusy] = createSignal(false);
  // The open form: null, or an object with the check to edit, if any.
  const [form, setForm] = createSignal(null);
  const [removing, setRemoving] = createSignal(null);
  const [actionError, setActionError] = createSignal('');
  const closePopup = createPopup(stopHelper);

  // Unhealthy checks first, then unknown ones, otherwise in the order of the settings.
  const order = check => check.healthy ? 2 : check.unknown ? 1 : 0;
  const checks = createMemo(() => [...health().checks ?? []].sort((a, b) => order(a) - order(b)));
  const summary = () => {
    if (!checks().length) return 'Health checks';
    const known = checks().filter(check => !check.unknown);
    const unknown = checks().length - known.length;
    return [
      known.length > 0 && `${known.filter(check => check.healthy).length} of ${known.length} healthy`,
      unknown > 0 && `${unknown} not checked`,
    ].filter(Boolean).join(' · ');
  };
  const getDetails = check => {
    if (check.unknown) return `Not checked: ${check.detail}`;
    return check.healthy ? `${check.detail} · ${check.milliseconds} ms` : `Unhealthy: ${check.detail}`;
  };
  const getIcon = check => {
    if (check.unknown) return 'nf-md-help_circle';
    return check.healthy ? 'nf-md-check_circle' : 'nf-md-alert_circle';
  };
  const getIconColor = check => check.unknown ? 'text-muted' : check.healthy ? 'text-success' : 'text-danger';

  // Run a change and check again. Returns whether it worked.
  async function update(change) {
    if (busy()) return false;
    setBusy(true);
    setActionError('');
    try {
      await change?.();
      await refreshHealth();
      return true;
    } catch (error) {
      console.error('Could not update the health checks.', error);
      return false;
    } finally {
      setBusy(false);
    }
  }

  async function save(changes) {
    const original = form().check;
    const saved = await update(() => original ? editCheck(original, changes) : addCheck(changes));
    if (saved) setForm(null);
    return saved;
  }

  async function remove(check) {
    if (removing() !== check) {
      setRemoving(check);
      return;
    }
    setRemoving(null);
    if (!await update(() => removeCheck(check))) setActionError('Could not remove the check.');
  }

  async function openAndClose(open, message) {
    setActionError('');
    try {
      await open();
      closePopup();
    } catch (error) {
      setActionError(message);
      console.error(message, error);
    }
  }

  onMount(() => {
    if (!health().checks || health().error) void update();
  });

  const SettingsProblem = () => (
    <Show when={settingsError()}>
      <p class={`${message} wrap-anywhere whitespace-pre-line`}>The settings have a mistake. Use "Edit JSON" to fix it.{'\n'}{settingsError()}</p>
    </Show>
  );

  const Checks = () => (
    <>
      <header class={header}>
        <h1 class={heading}>{summary()}</h1>
        <div class={buttonGroup}>
          <button type="button" class={button} title="Check now" aria-label="Check now" disabled={busy()} onClick={() => update()}>
            <i class={`${refreshIcon} ${busy() ? 'motion-safe:animate-spin' : ''}`} aria-hidden="true"></i>
          </button>
          <button type="button" class={button} onClick={() => openAndClose(editSettings, 'Could not open the settings.')}>Edit JSON</button>
        </div>
      </header>

      <div class={content} aria-live="polite" aria-busy={busy()}>
        <Show when={actionError()}><p class={message}>{actionError()}</p></Show>
        <SettingsProblem />
        <Show when={health().error && !busy()}><p class={message}>{healthErrors[health().error]}</p></Show>
        <Show
          when={checks().length > 0}
          fallback={(
            <Show when={!health().error}>
              <p class={message}>{health().checks ? 'Nothing to check yet. Add a web app or service below.' : 'Checking…'}</p>
            </Show>
          )}
        >
          <ul>
            <For each={checks()}>{check => (
              <li class="flex items-center gap-1">
                <button
                  type="button"
                  class={`${button} grid h-10.5 min-w-0 flex-1 grid-cols-[16px_minmax(0,1fr)] items-center gap-x-2 text-left disabled:opacity-100!`}
                  title={`${check.url}\n${check.detail}`}
                  disabled={!/^https?:/i.test(check.url)}
                  onClick={() => openAndClose(() => openLink('web', check.url), 'Could not open your browser.')}
                >
                  <i class={`nf ${getIcon(check)} row-[1/3] text-[16px] ${getIconColor(check)}`} aria-hidden="true"></i>
                  <span class="truncate">{check.name || check.url}</span>
                  <span class={`truncate text-xs ${check.healthy || check.unknown ? 'text-muted' : 'text-danger'}`}>{getDetails(check)}</span>
                </button>
                <button
                  type="button"
                  class={`${button} flex-none text-muted`}
                  title={`Edit ${check.name || check.url}`}
                  aria-label={`Edit ${check.name || check.url}`}
                  disabled={busy()}
                  onClick={() => setForm({ check })}
                >
                  <i class="nf nf-md-pencil" aria-hidden="true"></i>
                </button>
                <button
                  type="button"
                  class={`${button} flex-none text-muted`}
                  title={`Remove ${check.name || check.url}`}
                  aria-label={`${removing() === check ? 'Confirm removing' : 'Remove'} ${check.name || check.url}`}
                  disabled={busy()}
                  onClick={() => remove(check)}
                  onBlur={() => setRemoving(null)}
                >
                  {removing() === check ? 'Remove?' : '×'}
                </button>
              </li>
            )}</For>
          </ul>
        </Show>
      </div>

      <footer class={footer}>
        <span class="text-xs text-muted">Checked every {settings().health.intervalSeconds} s</span>
        <button type="button" class={button} onClick={() => setForm({})}>+ Add check</button>
      </footer>
    </>
  );

  return (
    <main class={popup} aria-label="Health checks">
      <Show when={form()} keyed fallback={<Checks />}>
        {({ check }) => (
          <>
            <header class={header}>
              <h1 class={heading}>{check ? 'Edit check' : 'Add check'}</h1>
              <button type="button" class={button} onClick={() => setForm(null)}>‹ Back</button>
            </header>
            <div class={content}>
              <SettingsProblem />
              <CheckForm check={check} busy={busy()} checks={checks()} onSave={save} />
            </div>
          </>
        )}
      </Show>
    </main>
  );
}

render(() => <HealthChecks />, document.getElementById('root'));
