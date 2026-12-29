import { createSignal } from 'solid-js';
import { button, manageRow } from './ui-styles.js';

// Asks for a second click before it removes something.
export function RemoveButton(props) {
  const [asked, setAsked] = createSignal(false);

  function handleClick() {
    if (asked()) props.onRemove();
    setAsked(!asked());
  }

  return (
    <button
      type="button"
      class={`${button} col-[4] row-[1/3] text-muted`}
      aria-label={`${asked() ? 'Confirm removing' : 'Remove'} ${props.name}`}
      disabled={props.disabled}
      onClick={handleClick}
      onBlur={() => setAsked(false)}
    >
      {asked() ? 'Remove?' : '×'}
    </button>
  );
}

// Something that was added, with its buttons as children. `error` is what is wrong with it.
export function ManageRow(props) {
  return (
    <li class={manageRow}>
      <i class={`nf row-[1/3] text-[16px] ${props.error ? 'nf-md-alert_circle text-danger' : 'nf-md-check_circle text-success'}`} aria-hidden="true"></i>
      <span class="truncate" title={props.name}>{props.name}</span>
      <span class={`col-[2] row-[2] truncate text-xs ${props.error ? 'text-danger' : 'text-muted'}`} title={props.error}>
        {props.error ?? props.status}
      </span>
      {props.children}
    </li>
  );
}

// Runs one change at a time, and remembers the code of what went wrong.
export function createChange(onChanged) {
  const [error, setError] = createSignal(null);
  const [busy, setBusy] = createSignal(false);

  async function run(change) {
    setError(null);
    setBusy(true);
    const code = await change();
    if (code) setError(code);
    else await onChanged();
    setBusy(false);
    return !code;
  }

  return { error, setError, busy, run };
}
