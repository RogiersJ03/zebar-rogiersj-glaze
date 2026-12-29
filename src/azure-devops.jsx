import { createEffect, createMemo, createSignal, For, on, onMount, Show } from 'solid-js';
import { render } from 'solid-js/web';
import {
  countWaiting, createDevops, devopsErrors, fetchPage, getItemUrl, getOrganizationUrl, getTokenUrl,
  parseOrganization, removeOrganization, saveOrganization,
} from './azure-devops.js';
import { openLink, stopHelper } from './helper.js';
import { createPipelines, getPipelineRuns, getProjects, getRunningPipelines, pipelineErrors } from './pipelines.js';
import { PipelineManager } from './pipelines.jsx';
import { createSeenFailures, getNewFailures, sortRuns } from './runs.js';
import { RunList } from './runs.jsx';
import {
  button, buttonGroup, content, details, footer, formActions, header as headerStyle, heading, input, itemButton, itemIcon,
  itemTitle, manageRow, message, popup, primaryButton, refreshIcon, select, tabButton,
} from './ui-styles.js';
import { createSetting } from './settings.js';
import { createPopup, formatAge } from './shared.js';

const tabs = [
  { id: 'reviews', label: 'Reviews', empty: 'No pull requests to review.' },
  { id: 'mine', label: 'My PRs', empty: 'You have no pull requests.' },
  { id: 'work', label: 'Work items', empty: 'No work items are assigned to you.' },
  { id: 'pipelines', label: 'Pipelines' },
];

// What is in the tab for pipelines.
const views = [
  { id: 'runs', label: 'Runs' },
  { id: 'approvals', label: 'Approvals', empty: 'No approvals.' },
];

const icons = {
  pull: 'nf-oct-git_pull_request',
  work: 'nf-md-clipboard_check_outline',
  pipeline: 'nf-md-rocket_launch_outline',
  release: 'nf-md-rocket_launch_outline',
};

const manageOption = '_manage'; // Not a valid name for an organization.

const header = `${headerStyle} flex-wrap gap-1.5`;

const myVotes = {
  10: 'you approved',
  5: 'you approved with suggestions',
  0: 'waiting for your vote',
  [-5]: 'you wait for the author',
  [-10]: 'you rejected',
};

function describeVotes(votes) {
  if (votes.includes(-10)) return 'rejected';
  if (votes.includes(-5)) return 'waiting for you';
  const approvals = votes.filter(vote => vote > 0).length;
  return approvals ? `${approvals} approved` : 'no votes yet';
}

function getStatus(item, tab) {
  if (item.kind !== 'pull' || item.status !== 'active') return item.status;
  if (item.draft) return 'draft';
  if (tab === 'reviews') return myVotes[item.vote];
  return item.conflicts ? 'merge conflicts' : describeVotes(item.votes);
}

function getDetails(item, tab, showOrganization) {
  const place = [showOrganization && item.organization, item.project, item.repo !== item.project && item.repo];
  return [
    getStatus(item, tab),
    item.kind === 'work' && `${item.type} ${item.id}`,
    item.run,
    place.filter(Boolean).join(' / '),
  ].filter(Boolean).join(' · ');
}

function Organizations(props) {
  const [name, setName] = createSignal('');
  const [error, setError] = createSignal('');
  const [busy, setBusy] = createSignal(false);
  const [removing, setRemoving] = createSignal(null);
  let nameInput;
  let tokenInput;

  onMount(() => nameInput.focus());

  function getName() {
    const parsed = parseOrganization(name());
    if (!parsed) {
      setError('Enter the organization first, like "contoso" or its address.');
      nameInput.focus();
    }
    return parsed;
  }

  function createToken() {
    setError('');
    const organization = getName();
    if (organization) props.onOpen(getTokenUrl(organization));
  }

  async function run(change) {
    setError('');
    setBusy(true);
    const code = await change();
    if (code) setError(devopsErrors[code]);
    else await props.onChanged();
    setBusy(false);
    return !code;
  }

  async function submit(event) {
    event.preventDefault();
    if (busy()) return;
    const organization = getName();
    const token = tokenInput.value.trim();
    if (!organization) return;
    if (!token) {
      setError('Paste a token for this organization.');
      tokenInput.focus();
      return;
    }
    if (await run(() => saveOrganization(organization, token))) {
      setName('');
      tokenInput.value = '';
    }
  }

  function replaceToken(organization) {
    setError('');
    setName(organization);
    tokenInput.focus();
  }

  function remove(organization) {
    if (removing() !== organization) {
      setRemoving(organization);
      return;
    }
    setRemoving(null);
    void run(() => removeOrganization(organization));
  }

  return (
    <>
      <ul>
        <For each={props.organizations}>{organization => (
          <li class={manageRow}>
            <i class={`nf row-[1/3] text-[16px] ${organization.error ? 'nf-md-alert_circle text-danger' : 'nf-md-check_circle text-success'}`} aria-hidden="true"></i>
            <span class="truncate">{organization.name}</span>
            <span class={`col-[2] row-[2] truncate text-xs ${organization.error ? 'text-danger' : 'text-muted'}`}>{devopsErrors[organization.error] ?? 'Connected'}</span>
            <button type="button" class={`${button} row-[1/3] text-muted`} disabled={busy()} onClick={() => replaceToken(organization.name)}>New token</button>
            <button
              type="button"
              class={`${button} row-[1/3] text-muted`}
              aria-label={`${removing() === organization.name ? 'Confirm removing' : 'Remove'} ${organization.name}`}
              disabled={busy()}
              onClick={() => remove(organization.name)}
              onBlur={() => setRemoving(null)}
            >
              {removing() === organization.name ? 'Remove?' : '×'}
            </button>
          </li>
        )}</For>
      </ul>
      <form class="my-3 grid gap-2" onSubmit={submit}>
        <label for="organization">Organization</label>
        <input
          ref={nameInput}
          id="organization"
          class={input}
          value={name()}
          onInput={event => setName(event.currentTarget.value)}
          autocomplete="off"
          spellcheck={false}
          placeholder="contoso or https://dev.azure.com/contoso"
        />
        <label for="token">Token for this organization</label>
        <input ref={tokenInput} id="token" class={input} type="password" autocomplete="off" spellcheck={false} />
        <p class="text-xs text-muted">
          Read access to Code, Work Items, and Project and Team. For pipelines, also Build and Release.
        </p>
        <Show when={error()}><p class="text-danger" role="alert">{error()}</p></Show>
        <div class={formActions}>
          <button type="button" class={button} onClick={createToken}>Create token</button>
          <button type="submit" class={primaryButton} disabled={busy()}>{busy() ? 'Checking…' : 'Save'}</button>
        </div>
      </form>
    </>
  );
}

function AzureDevops() {
  const [devops, refreshDevops] = createDevops();
  const [organization, setOrganization] = createSignal('');
  const [pipelines, refreshPipelines] = createPipelines();
  const [tab, setTab] = createSignal('reviews');
  const [view, setView] = createSignal('runs');
  const [filter, setFilter] = createSignal('active');
  const [page, setPage] = createSignal(1);
  const [managing, setManaging] = createSignal(null); // 'organizations' or 'pipelines'.
  // The results of every page that was opened, by `getKey`.
  const [results, setResults] = createSignal({});
  const [refreshing, setRefreshing] = createSignal(false);
  const [openError, setOpenError] = createSignal(false);
  const closePopup = createPopup(stopHelper);
  const pageSize = createSetting(({ popups }) => popups.itemsPerPage);
  const pending = new Set();
  let generation = 0;

  const organizations = () => devops().organizations ?? [];
  const manager = () => devops().organizations?.length === 0 ? 'organizations' : managing();
  // The list that the helper is asked for. Runs are loaded for the bar too, so those aren't one.
  const list = () => tab() === 'pipelines' ? view() : tab();
  const isRuns = () => list() === 'runs';
  const runs = createMemo(() => sortRuns(getPipelineRuns(pipelines(), organization())));
  const running = () => getRunningPipelines(pipelines(), organization());
  const [seen, refreshSeen] = createSeenFailures('pipelines-seen', runs);
  const query = createMemo(() => ({ organization: organization(), tab: list(), filter: filter(), page: page() }));
  const getKey = ({ organization, tab, filter, page }) => [organization, tab, filter, page].join('|');
  const result = () => results()[getKey(query())];
  const loading = () => refreshing() || (!isRuns() && !result());
  const errors = () => result()?.errors ?? [];
  const selected = () => organizations().filter(({ name }) => !organization() || name === organization());

  const counts = {
    reviews: () => countWaiting(selected(), 'reviews'),
    pipelines: () => countWaiting(selected(), 'approvals'),
    approvals: () => countWaiting(selected(), 'approvals'),
    runs: () => running().length,
  };

  const getLabel = ({ id, label }) => {
    const count = counts[id]?.();
    return count ? `${label} (${count})` : label;
  };

  async function load(query) {
    const key = getKey(query);
    const id = `${generation}|${key}`;
    if (results()[key] || pending.has(id)) return;
    const started = generation;
    pending.add(id);
    const next = await fetchPage(query);
    pending.delete(id);
    // Something changed in the meantime, so this could be outdated.
    if (started === generation) setResults(all => ({ ...all, [key]: next }));
  }

  function clearResults() {
    generation += 1;
    setResults({});
  }

  createEffect(() => {
    if (organizations().length && !manager() && !isRuns() && !result()) void load(query());
  });

  // Failures that are on the screen are no longer news.
  createEffect(() => {
    if (isRuns() && !manager() && runs().length) void refreshSeen();
  });

  // Every other choice starts at the first page again.
  createEffect(on([organization, list, filter], () => setPage(1), { defer: true }));

  createEffect(on(pageSize, () => {
    setPage(1);
    clearResults();
  }, { defer: true }));

  async function refresh() {
    if (refreshing()) return;
    setRefreshing(true);
    setPage(1);
    clearResults();
    // These also update the icon in the bar.
    await Promise.all([refreshDevops(), isRuns() && refreshPipelines()]);
    setRefreshing(false);
  }

  async function handleChanged() {
    clearResults();
    await Promise.all([refreshDevops(), refreshPipelines()]);
    if (!organizations().some(({ name }) => name === organization())) setOrganization('');
  }

  function selectOrganization(event) {
    const { value } = event.currentTarget;
    if (value === manageOption) {
      event.currentTarget.value = organization();
      setManaging('organizations');
    } else {
      setOrganization(value);
    }
  }

  function fixOrganization() {
    setManaging('organizations');
    void refreshDevops(); // The list could have found a problem that the badge hasn't yet.
  }

  async function openPage(url) {
    setOpenError(false);
    try {
      await openLink('azure-devops', url);
      closePopup();
    } catch (error) {
      setOpenError(true);
      console.error('Could not open the browser.', error);
    }
  }

  onMount(() => {
    if (!devops().organizations || devops().error) void refresh();
    if (!pipelines().pipelines || pipelines().error) void refreshPipelines();
  });

  const getEmptyRuns = () => {
    if (!pipelines().pipelines) return pipelines().error ? '' : 'Loading…';
    if (!pipelines().pipelines.length) {
      return (
        <>
          <p class="mb-2">Choose the pipelines that you want to see.</p>
          <button type="button" class={primaryButton} onClick={() => setManaging('pipelines')}>Choose pipelines</button>
        </>
      );
    }
    return getProjects(pipelines(), organization()).some(project => !project.error) ? 'No pipelines have run yet.' : '';
  };

  const Runs = () => (
    <RunList
      // The name of the project is enough, unless it can be in more than one organization.
      runs={runs().map(run => ({ ...run, place: !organization() && organizations().length > 1 ? run.repo : run.project }))}
      source={organization()}
      empty={getEmptyRuns()}
      busy={refreshing()}
      onOpen={run => openPage(getItemUrl({ kind: 'pipeline', organization: run.organization, project: run.project, runId: run.id }))}
    >
      <Show when={openError()}><p class={message}>Could not open your browser.</p></Show>
      <For each={getProjects(pipelines(), organization()).filter(project => project.error)}>{({ name, error }) => (
        <p class="px-2 py-1 text-center text-danger">
          {name}: {pipelineErrors[error]}
          <Show when={error !== 'unavailable'}>
            {' '}<button type="button" class={button} onClick={() => error === 'not-found' ? setManaging('pipelines') : fixOrganization()}>Fix</button>
          </Show>
        </p>
      )}</For>
      <Show when={pipelines().error}><p class={message}>{pipelineErrors[pipelines().error]}</p></Show>
    </RunList>
  );

  return (
    <main class={popup} aria-label="Azure DevOps">
      <Show
        when={!manager()}
        fallback={(
          <>
            <header class={header}>
              <h1 class={heading}>{manager() === 'pipelines' ? 'Pipelines' : 'Organizations'}</h1>
              <Show when={organizations().length > 0}>
                <button type="button" class={button} onClick={() => setManaging(null)}>‹ Back</button>
              </Show>
            </header>
            <div class={content}>
              <Show when={openError()}><p class={message}>Could not open your browser.</p></Show>
              <Show
                when={manager() === 'pipelines'}
                fallback={<Organizations organizations={organizations()} onOpen={openPage} onChanged={handleChanged} />}
              >
                <PipelineManager pipelines={pipelines().pipelines ?? []} onChanged={refreshPipelines} />
              </Show>
            </div>
          </>
        )}
      >
        <header class={header}>
          <select class={`${select} min-w-0 flex-1`} aria-label="Organization" onChange={selectOrganization}>
            <option value="" selected={!organization()}>All orgs</option>
            <For each={organizations()}>{({ name }) => (
              <option value={name} selected={name === organization()}>{name}</option>
            )}</For>
            <option value={manageOption}>Manage organizations…</option>
          </select>
          <div class={buttonGroup}>
            <button type="button" class={button} title="Refresh" aria-label="Refresh" disabled={loading()} onClick={refresh}>
              <i class={`${refreshIcon} ${loading() ? 'motion-safe:animate-spin' : ''}`} aria-hidden="true"></i>
            </button>
            <button type="button" class={button} onClick={() => openPage(getOrganizationUrl(organization()))}>Open DevOps</button>
          </div>
          <div class={`${buttonGroup} basis-full`}>
            <For each={tabs}>{item => (
              <button type="button" class={tabButton} aria-pressed={tab() === item.id} onClick={() => setTab(item.id)}>
                {getLabel(item)}
                <Show when={item.id === 'pipelines' && !isRuns() && getNewFailures(runs(), seen()).length > 0}>
                  {' '}<i class="nf nf-md-close_circle text-danger" aria-hidden="true"></i>
                  <span class="sr-only">New failures</span>
                </Show>
              </button>
            )}</For>
          </div>
          <div class="flex basis-full justify-between">
            <Show when={tab() === 'pipelines'}>
              <div class={buttonGroup}>
                <For each={views}>{item => (
                  <button type="button" class={tabButton} aria-pressed={view() === item.id} onClick={() => setView(item.id)}>{getLabel(item)}</button>
                )}</For>
              </div>
            </Show>
            <Show
              when={!isRuns()}
              fallback={<button type="button" class={button} onClick={() => setManaging('pipelines')}>Manage</button>}
            >
              <div class={buttonGroup}>
                <button type="button" class={tabButton} aria-pressed={filter() === 'active'} onClick={() => setFilter('active')}>Active</button>
                <button type="button" class={tabButton} aria-pressed={filter() === 'all'} onClick={() => setFilter('all')}>All</button>
              </div>
            </Show>
          </div>
        </header>

        <Show when={!isRuns()} fallback={<Runs />}>
          <div class={content} aria-live="polite" aria-busy={loading()}>
            <Show when={openError()}><p class={message}>Could not open your browser.</p></Show>
            <For each={errors()}>{({ organization, error }) => (
              <p class="px-2 py-1 text-center text-danger">
                {organization}: {devopsErrors[error]}
                <Show when={error !== 'unavailable'}>
                  {' '}<button type="button" class={button} onClick={fixOrganization}>Fix</button>
                </Show>
              </p>
            )}</For>
            <Show when={result()?.error ?? (!result() && !refreshing() && devops().error)}>
              <p class={message}>{devopsErrors.unavailable}</p>
            </Show>
            <Show
              when={result()?.items}
              fallback={<Show when={!result() && (refreshing() || !devops().error)}><p class={message}>Loading…</p></Show>}
            >
              <Show
                when={result().items.length > 0}
                fallback={<Show when={!errors().length}><p class={message}>{[...tabs, ...views].find(({ id }) => id === list()).empty}</p></Show>}
              >
                <ul>
                  <For each={result().items}>{item => {
                    const isWaiting = () => list() === 'reviews' ? item.waiting : list() === 'approvals' && item.status === 'pending';
                    return (
                    <li>
                      <button
                        type="button"
                        class={`${itemButton} h-10.5 ${isWaiting() ? '' : 'text-muted'}`}
                        title={[item.title, item.author && `by ${item.author}`].filter(Boolean).join('\n')}
                        onClick={() => openPage(getItemUrl(item))}
                      >
                        <i class={`nf ${icons[item.kind]} ${itemIcon} ${isWaiting() ? 'text-accent' : ''}`} aria-hidden="true"></i>
                        <span class={`${itemTitle} ${isWaiting() ? 'font-semibold' : ''}`}>{item.title}</span>
                        <span class={details}>{getDetails(item, list(), !organization() && organizations().length > 1)}</span>
                        <span class="text-xs text-muted">{formatAge(item.date)}</span>
                      </button>
                    </li>
                    );
                  }}</For>
                </ul>
              </Show>
            </Show>
          </div>

          <footer class={footer}>
            <button type="button" class={button} disabled={loading() || page() === 1} onClick={() => setPage(page() - 1)}>‹ Previous</button>
            <span>Page {page()}{result()?.pageCount ? ` of ${result().pageCount}` : ''}</span>
            <button type="button" class={button} disabled={loading() || !result()?.hasMore} onClick={() => setPage(page() + 1)}>Next ›</button>
          </footer>
        </Show>
      </Show>
    </main>
  );
}

render(() => <AzureDevops />, document.getElementById('root'));
