import { createEffect, createMemo, createSignal, For, onCleanup, onMount, Show } from 'solid-js';
import {
  actionsErrors, findRepositories, formatDuration, getOwner, getProgress, getRuns, getRunUrl, getTokenUrl, isFailed,
  isRunning, isSame, isTemporary, isUnfinished, needsToken, parseOwner, parseRepository, removeRepository, removeToken,
  saveRepository, saveToken,
} from './github-actions.js';
import {
  button, buttonGroup, content, details, footer, formActions, header as headerStyle, input, itemButton, itemIcon,
  itemTitle, message, primaryButton, refreshIcon, spinner, tabButton,
} from './ui-styles.js';
import { createSetting } from './settings.js';
import { formatAge } from './shared.js';

const header = `${headerStyle} flex-wrap gap-1.5`;

function getIcon(run) {
  if (isUnfinished(run)) return 'nf-md-clock_outline text-accent';
  if (isFailed(run)) return 'nf-md-close_circle text-danger';
  if (run.conclusion === 'success') return 'nf-md-check_circle text-success';
  return 'nf-md-minus_circle_outline';
}

function getTooltip(run) {
  const { step } = run.progress ?? {};
  return [
    run.title,
    run.branch && `Branch ${run.branch}`,
    step?.name && `${step.job}: ${step.name}`,
  ].filter(Boolean).join('\n');
}

// Asks for a second click before it removes something.
function RemoveButton(props) {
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

// A repository or an account, with its buttons as children.
function Row(props) {
  return (
    <li class="grid h-10 grid-cols-[16px_minmax(0,1fr)_auto_auto] items-center gap-x-2">
      <i class={`nf row-[1/3] text-[16px] ${props.error ? 'nf-md-alert_circle text-danger' : 'nf-md-check_circle text-success'}`} aria-hidden="true"></i>
      <span class="truncate" title={props.name}>{props.name}</span>
      <span class={`col-[2] row-[2] truncate text-xs ${props.error ? 'text-danger' : 'text-muted'}`} title={actionsErrors[props.error]}>
        {actionsErrors[props.error] ?? props.status}
      </span>
      {props.children}
    </li>
  );
}

// Runs one change at a time, and remembers what went wrong.
function createChange(onChanged) {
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

// The users and organizations that have a token. `initial` is the one to ask a new token for.
function Accounts(props) {
  const [name, setName] = createSignal(props.initial);
  const { error, setError, busy, run } = createChange(props.onChanged);
  let nameInput;
  let tokenInput;

  onMount(() => (props.initial ? tokenInput : nameInput).focus());

  function getError(owner) {
    const { owners, error } = props.found ?? {};
    return error ?? owners?.find(other => isSame(other.name, owner))?.error
      ?? props.repositories.find(repository => (
        isSame(getOwner(repository.name), owner) && ['bad-token', 'forbidden'].includes(repository.error)
      ))?.error;
  }

  // The name can be left out. Returns null when there is one that can't be right.
  function getName() {
    const parsed = name().trim() ? parseOwner(name()) : '';
    if (parsed === null) {
      setError('no-owner');
      nameInput.focus();
    }
    return parsed;
  }

  function createToken() {
    setError(null);
    const owner = getName();
    if (owner !== null) props.onOpen(getTokenUrl(owner));
  }

  async function submit(event) {
    event.preventDefault();
    if (busy()) return;
    const owner = getName();
    const token = tokenInput.value.trim();
    if (owner === null) return;
    if (!token || token.startsWith('ghp_')) {
      setError(token ? 'classic-token' : 'empty-token');
      tokenInput.focus();
      return;
    }
    if (await run(() => saveToken(owner, token))) {
      setName('');
      tokenInput.value = '';
    }
  }

  function replaceToken(owner) {
    setError(null);
    setName(owner);
    tokenInput.focus();
  }

  return (
    <>
      <ul>
        <For each={props.owners}>{owner => (
          <Row name={owner} error={getError(owner)} status={props.found ? 'Connected' : 'Checking…'}>
            <button type="button" class={`${button} row-[1/3] text-muted`} disabled={busy()} onClick={() => replaceToken(owner)}>New token</button>
            <RemoveButton name={owner} disabled={busy()} onRemove={() => run(() => removeToken(owner))} />
          </Row>
        )}</For>
      </ul>
      <form class="my-3 grid gap-2" onSubmit={submit}>
        <label for="account">User or organization</label>
        <input
          ref={nameInput}
          id="account"
          class={input}
          value={name()}
          onInput={event => setName(event.currentTarget.value)}
          autocomplete="off"
          spellcheck={false}
          placeholder="Leave empty to get it from the token"
        />
        <label for="actions-token">Token for this account</label>
        <input ref={tokenInput} id="actions-token" class={input} type="password" autocomplete="off" spellcheck={false} placeholder="github_pat_…" />
        <p class="text-xs text-muted">
          A fine-grained token with read-only access to Actions. This is not the one for notifications.
        </p>
        <Show when={error()}><p class="text-danger" role="alert">{actionsErrors[error()]}</p></Show>
        <div class={formActions}>
          <button type="button" class={button} onClick={createToken}>Create token</button>
          <button type="submit" class={primaryButton} disabled={busy()}>{busy() ? 'Checking…' : 'Save'}</button>
        </div>
      </form>
    </>
  );
}

// The repositories to show the runs of.
function Repositories(props) {
  const [name, setName] = createSignal('');
  const { error, setError, busy, run } = createChange(props.onChanged);
  let nameInput;

  onMount(() => nameInput.focus());

  // The ones that can still be added, and match what is typed.
  const choices = () => (props.found?.repositories ?? []).filter(repository => (
    !props.repositories.some(other => isSame(other.name, repository.name))
    && repository.name.toLowerCase().includes((parseRepository(name()) ?? name().trim()).toLowerCase())
  ));

  async function submit(event) {
    event.preventDefault();
    if (busy()) return;
    const repository = parseRepository(name());
    if (!repository) setError('no-repository');
    else if (await run(() => saveRepository(repository))) setName('');
    nameInput.focus();
  }

  return (
    <>
      <ul>
        <For each={props.repositories}>{repository => (
          <Row name={repository.name} error={repository.error} status={repository.hasToken ? 'Connected' : 'Connected, public'}>
            <Show when={needsToken(repository.error)}>
              <button type="button" class={`${button} col-[3] row-[1/3] text-muted`} disabled={busy()} onClick={() => props.onFix(repository.name)}>New token</button>
            </Show>
            <RemoveButton name={repository.name} disabled={busy()} onRemove={() => run(() => removeRepository(repository.name))} />
          </Row>
        )}</For>
      </ul>
      <form class="my-3 grid gap-2" onSubmit={submit}>
        <label for="repository">Repository</label>
        <div class="flex items-center gap-2">
          <input
            ref={nameInput}
            id="repository"
            class={input}
            value={name()}
            onInput={event => setName(event.currentTarget.value)}
            autocomplete="off"
            spellcheck={false}
            placeholder="owner/name or its address"
          />
          <button type="submit" class={primaryButton} disabled={busy()}>{busy() ? 'Checking…' : 'Add'}</button>
        </div>
        <Show when={error()}>
          <p class="text-danger" role="alert">
            {actionsErrors[error()]}
            <Show when={needsToken(error()) && parseRepository(name())}>
              {' '}<button type="button" class={button} onClick={() => props.onFix(parseRepository(name()))}>New token</button>
            </Show>
          </p>
        </Show>
      </form>
      <Show
        when={props.owners.length > 0}
        fallback={<p class={message}>Add an account to pick from its repositories. Public ones also work without it.</p>}
      >
        <h2 class="font-semibold">Your repositories</h2>
        <Show when={props.found} fallback={<p class={message}>Loading…</p>}>
          <ul>
            <For each={choices()} fallback={<li class={message}>Nothing else to add.</li>}>{repository => (
              <li class="grid h-7 grid-cols-[minmax(0,1fr)_auto_auto] items-center gap-x-2">
                <span class="truncate" title={repository.name}>{repository.name}</span>
                <span class="text-xs text-muted">{repository.private ? 'private' : ''}</span>
                <button
                  type="button"
                  class={button}
                  aria-label={`Add ${repository.name}`}
                  disabled={busy()}
                  onClick={() => run(() => saveRepository(repository.name))}
                >
                  Add
                </button>
              </li>
            )}</For>
          </ul>
        </Show>
      </Show>
    </>
  );
}

const managers = [
  { id: 'repositories', label: 'Repositories' },
  { id: 'accounts', label: 'Accounts' },
];

// Chooses the repositories and the accounts. `fix` is a repository that needs another token.
function Manager(props) {
  const [chosen, setChosen] = createSignal(props.fix ? 'accounts' : null);
  const [initial, setInitial] = createSignal(props.fix ? getOwner(props.fix) : '');
  const [found, setFound] = createSignal(null);
  let checks = 0;

  // Without anything yet, start with a token. After that, its repositories can be chosen.
  const tab = () => chosen() ?? (props.owners.length || props.repositories.length ? 'repositories' : 'accounts');

  async function check() {
    checks += 1;
    const started = checks;
    setFound(null);
    const result = await findRepositories();
    if (started === checks) setFound(result);
  }

  function select(id, owner = '') {
    setInitial(owner);
    setChosen(id);
  }

  async function handleAccounts() {
    await props.onChanged();
    void check();
  }

  onMount(check);

  return (
    <>
      <header class={header}>
        <props.sections />
        <div class="flex basis-full items-center justify-between">
          <div class={buttonGroup}>
            <For each={managers}>{({ id, label }) => (
              <button type="button" class={tabButton} aria-pressed={tab() === id} onClick={() => select(id)}>{label}</button>
            )}</For>
          </div>
          <Show when={props.repositories.length > 0}>
            <button type="button" class={button} onClick={props.onBack}>‹ Back</button>
          </Show>
        </div>
      </header>
      <div class={content}>
        {props.children}
        <Show
          when={tab() === 'accounts'}
          fallback={(
            <Repositories
              repositories={props.repositories}
              owners={props.owners}
              found={found()}
              onFix={repository => select('accounts', getOwner(repository))}
              onChanged={props.onChanged}
            />
          )}
        >
          <Accounts
            repositories={props.repositories}
            owners={props.owners}
            found={found()}
            initial={initial()}
            onOpen={props.onOpen}
            onChanged={handleAccounts}
          />
        </Show>
      </div>
    </>
  );
}

// The part of the GitHub popup for Actions. `sections` is the component to switch to another.
export function Actions(props) {
  const [managing, setManaging] = createSignal(false);
  const [fix, setFix] = createSignal('');
  const [page, setPage] = createSignal(1);
  const [refreshing, setRefreshing] = createSignal(false);
  const [now, setNow] = createSignal(Date.now());
  const pageSize = createSetting(({ popups }) => popups.itemsPerPage);

  const actions = () => props.actions;
  const repositories = () => actions().repositories ?? [];
  const isManaging = () => managing() || actions().repositories?.length === 0;
  const failures = () => repositories().filter(repository => repository.error);
  const runs = createMemo(() => getRuns(actions()));
  const pageCount = () => Math.max(1, Math.ceil(runs().length / pageSize()));
  // The list can shrink while the popup is open.
  const currentPage = () => Math.min(page(), pageCount());
  const items = () => runs().slice((currentPage() - 1) * pageSize(), currentPage() * pageSize());

  const timer = setInterval(() => setNow(Date.now()), 1000);
  onCleanup(() => clearInterval(timer));

  function getTime(run) {
    if (isRunning(run)) return formatDuration(now() - new Date(run.startedAt));
    if (isUnfinished(run)) return formatAge(run.startedAt);
    return `${formatDuration(new Date(run.updatedAt) - new Date(run.startedAt))} · ${formatAge(run.updatedAt)}`;
  }

  async function refresh() {
    if (refreshing()) return;
    setRefreshing(true);
    await props.onRefresh();
    setRefreshing(false);
  }

  function manage(repository) {
    setFix(repository);
    setManaging(true);
  }

  async function handleChanged() {
    setManaging(true); // Also after adding the first one, to be able to add more.
    await props.onRefresh();
  }

  // Failures that are on the screen are no longer news.
  createEffect(() => {
    if (!isManaging() && runs().length) void props.onSeen();
  });

  onMount(() => {
    if (!actions().repositories || actions().error || failures().length) void refresh();
  });

  return (
    <Show
      when={!isManaging()}
      fallback={(
        <Manager
          sections={props.sections}
          repositories={repositories()}
          owners={actions().owners ?? []}
          fix={fix()}
          onOpen={props.onOpen}
          onChanged={handleChanged}
          onBack={() => setManaging(false)}
        >
          {props.children}
        </Manager>
      )}
    >
      <header class={header}>
        <props.sections />
        <div class={buttonGroup}>
          <button type="button" class={button} title="Refresh" aria-label="Refresh" disabled={refreshing()} onClick={refresh}>
            <i class={`${refreshIcon} ${refreshing() ? 'motion-safe:animate-spin' : ''}`} aria-hidden="true"></i>
          </button>
          <button type="button" class={button} onClick={() => manage('')}>Manage</button>
        </div>
      </header>

      <div class={content} aria-busy={refreshing()}>
        {props.children}
        <For each={failures()}>{({ name, error }) => (
          <p class="px-2 py-1 text-center text-danger">
            {name}: {actionsErrors[error]}
            <Show when={!isTemporary(error)}>
              {' '}<button type="button" class={button} onClick={() => manage(needsToken(error) ? name : '')}>Fix</button>
            </Show>
          </p>
        )}</For>
        <Show when={actions().error}><p class={message}>{actionsErrors[actions().error]}</p></Show>
        <Show
          when={actions().repositories}
          fallback={<Show when={!actions().error}><p class={message}>Loading…</p></Show>}
        >
          <Show
            when={items().length > 0}
            fallback={<Show when={failures().length < repositories().length}><p class={message}>No workflows have run yet.</p></Show>}
          >
            <ul>
              <For each={items()}>{run => (
                <li>
                  <button
                    type="button"
                    class={`${itemButton} h-10.5 ${isUnfinished(run) ? '' : 'text-muted'}`}
                    title={getTooltip(run)}
                    onClick={() => props.onOpen(getRunUrl(run))}
                  >
                    <i
                      class={run.status === 'in_progress'
                        ? `${spinner} size-3.5 row-[1/3] justify-self-center text-accent`
                        : `nf ${getIcon(run)} ${itemIcon} text-center leading-none`}
                      aria-hidden="true"
                    ></i>
                    <span class={`${itemTitle} ${isUnfinished(run) ? 'font-semibold' : ''}`}>{run.title}</span>
                    <span class={details}>{[getProgress(run), run.workflow, run.repo].filter(Boolean).join(' · ')}</span>
                    <span class="text-xs text-muted tabular-nums">{getTime(run)}</span>
                  </button>
                </li>
              )}</For>
            </ul>
          </Show>
        </Show>
      </div>

      <footer class={footer}>
        <button type="button" class={button} disabled={currentPage() === 1} onClick={() => setPage(currentPage() - 1)}>‹ Previous</button>
        <span>Page {currentPage()} of {pageCount()}</span>
        <button type="button" class={button} disabled={currentPage() === pageCount()} onClick={() => setPage(currentPage() + 1)}>Next ›</button>
      </footer>
    </Show>
  );
}
