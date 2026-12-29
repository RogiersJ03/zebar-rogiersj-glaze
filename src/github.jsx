import { createEffect, createMemo, createSignal, For, on, onMount, Show } from 'solid-js';
import { render } from 'solid-js/web';
import { createActions, getRunning, getRuns } from './github-actions.js';
import { Actions } from './github-actions.jsx';
import { createUnread, errorMessages, fetchAllPage, getWebUrl, saveToken } from './github.js';
import { openLink, stopHelper } from './helper.js';
import { createSeenFailures, getNewFailures } from './runs.js';
import {
  button, buttonGroup, content, details, footer, formActions, header, input as inputStyle, itemButton, itemIcon,
  itemTitle, message, popup, primaryButton, refreshIcon, tabButton,
} from './ui-styles.js';
import { createSetting } from './settings.js';
import { createPopup, formatAge } from './shared.js';

const newTokenUrl = 'https://github.com/settings/tokens/new?scopes=notifications&description=zebar-github-notifications-only';

const sections = [
  { id: 'notifications', label: 'Notifications' },
  { id: 'actions', label: 'Actions' },
];

const typeIcons = {
  PullRequest: 'nf-oct-git_pull_request',
  Issue: 'nf-oct-issue_opened',
  Release: 'nf-oct-tag',
  Discussion: 'nf-oct-comment_discussion',
  Commit: 'nf-oct-git_commit',
};

function TokenForm(props) {
  const [error, setError] = createSignal('');
  const [saving, setSaving] = createSignal(false);
  let input;

  onMount(() => input.focus());

  async function submit(event) {
    event.preventDefault();
    const token = input.value.trim();
    if (!token || saving()) return;
    if (token.startsWith('github_pat_')) {
      setError('That is a fine-grained token. Notifications only work with a classic one.');
      return;
    }
    setError('');
    setSaving(true);
    try {
      const code = await saveToken(token);
      if (code) {
        setError(errorMessages[code]);
        return;
      }
      input.value = '';
      props.onSaved();
    } catch {
      setError('Could not save the token.');
    } finally {
      setSaving(false);
    }
  }

  return (
    <form class="my-3 grid gap-2" onSubmit={submit}>
      <label for="token">Classic token with the "notifications" scope</label>
      <input ref={input} id="token" class={inputStyle} type="password" autocomplete="off" spellcheck={false} placeholder="ghp_…" />
      <Show when={error()}><p class="mb-2 text-danger" role="alert">{error()}</p></Show>
      <div class={formActions}>
        <button type="button" class={button} onClick={props.onCreate}>Create token</button>
        <button type="submit" class={primaryButton} disabled={saving()}>{saving() ? 'Saving…' : 'Save'}</button>
      </div>
    </form>
  );
}

// The part of the popup for notifications. `sections` is the component to switch to another.
function Notifications(props) {
  const [unread, refreshUnread] = createUnread();
  const [tab, setTab] = createSignal('unread');
  const [unreadPage, setUnreadPage] = createSignal(1);
  const [allPage, setAllPage] = createSignal(1);
  const [allPages, setAllPages] = createSignal({});
  const [unreadLoading, setUnreadLoading] = createSignal(false);
  const [allLoading, setAllLoading] = createSignal(false);
  const pageSize = createSetting(({ popups }) => popups.itemsPerPage);

  const loading = () => tab() === 'all' ? allLoading() : unreadLoading();
  const unreadPageCount = createMemo(() => Math.max(1, Math.ceil((unread().items?.length ?? 0) / pageSize())));
  // The list can shrink while the popup is open.
  const currentUnreadPage = () => Math.min(unreadPage(), unreadPageCount());

  const view = createMemo(() => {
    if (tab() === 'all') {
      const result = allPages()[allPage()];
      return {
        items: result?.items,
        error: result?.error,
        page: allPage(),
        label: `Page ${allPage()}${result?.pageCount ? ` of ${result.pageCount}` : ''}`,
        hasMore: result?.hasMore ?? false,
      };
    }
    const page = currentUnreadPage();
    return {
      items: unread().items?.slice((page - 1) * pageSize(), page * pageSize()),
      error: unread().error,
      page,
      label: `Page ${page} of ${unreadPageCount()}`,
      hasMore: page < unreadPageCount(),
    };
  });

  async function loadAllPage(page) {
    setAllPage(page);
    const loaded = allPages()[page];
    if (allLoading() || (loaded && !loaded.error)) return;
    setAllLoading(true);
    const result = await fetchAllPage(page);
    setAllPages(pages => ({ ...pages, [page]: result }));
    setAllLoading(false);
  }

  // The newest items are on the first page, so start there again.
  async function refreshAll() {
    if (allLoading()) return;
    setAllPage(1);
    setAllLoading(true);
    const result = await fetchAllPage(1);
    setAllPages({ 1: result });
    setAllLoading(false);
  }

  async function retryUnread() {
    if (unreadLoading()) return;
    setUnreadLoading(true);
    await refreshUnread();
    setUnreadLoading(false);
  }

  function selectTab(name) {
    setTab(name);
    if (name === 'all') void loadAllPage(allPage());
  }

  function goToPage(page) {
    if (tab() === 'all') void loadAllPage(page);
    else setUnreadPage(page);
  }

  function retry() {
    if (tab() === 'all') void loadAllPage(allPage());
    else void retryUnread();
  }

  function reloadAll() {
    if (tab() === 'all') void refreshAll();
    else setAllPages({}); // Fetched again when the tab is opened.
  }

  function refresh() {
    void retryUnread(); // Also updates the badge in the bar.
    reloadAll();
  }

  function handleTokenSaved() {
    setAllPages({});
    void retryUnread();
    if (tab() === 'all') void loadAllPage(1);
  }

  createEffect(on(pageSize, reloadAll, { defer: true }));

  onMount(() => {
    // The bar already fetched the list, unless something went wrong.
    if (!unread().items || unread().error) void retryUnread();
  });

  return (
    <>
      <header class={`${header} flex-wrap gap-1.5`}>
        <props.sections />
        <div class={buttonGroup}>
          <button
            type="button"
            class={button}
            title="Refresh"
            aria-label="Refresh"
            disabled={unreadLoading() || allLoading()}
            onClick={refresh}
          >
            <i class={`${refreshIcon} ${unreadLoading() || allLoading() ? 'motion-safe:animate-spin' : ''}`} aria-hidden="true"></i>
          </button>
          <button type="button" class={button} onClick={() => props.onOpen('https://github.com/notifications')}>Open GitHub</button>
        </div>
        <div class={`${buttonGroup} basis-full`}>
          <button type="button" class={tabButton} aria-pressed={tab() === 'unread'} onClick={() => selectTab('unread')}>
            Unread{unread().items ? ` (${unread().items.length})` : ''}
          </button>
          <button type="button" class={tabButton} aria-pressed={tab() === 'all'} onClick={() => selectTab('all')}>All</button>
        </div>
      </header>

      <div class={content} aria-live="polite" aria-busy={loading()}>
        {props.children}
        <Show when={view().error && !loading()}>
          <div class={message}>
            <p class="mb-2">{errorMessages[view().error]}</p>
            <Show when={!['unavailable', 'no-store'].includes(view().error)}>
              <TokenForm onSaved={handleTokenSaved} onCreate={() => props.onOpen(newTokenUrl)} />
            </Show>
            <Show when={['unavailable', 'no-store', 'forbidden'].includes(view().error)}>
              <button type="button" class={button} onClick={retry}>Try again</button>
            </Show>
          </div>
        </Show>
        <Show
          when={view().items}
          fallback={<Show when={loading()}><p class={message}>Loading…</p></Show>}
        >
          <Show when={view().items.length > 0} fallback={<p class={message}>Nothing here.</p>}>
            <ul>
              <For each={view().items}>{item => (
                <li>
                  <button
                    type="button"
                    class={`${itemButton} h-10.5 ${item.unread ? '' : 'text-muted'}`}
                    title={item.title}
                    onClick={() => props.onOpen(getWebUrl(item))}
                  >
                    <i class={`nf ${typeIcons[item.type] ?? 'nf-oct-bell'} ${itemIcon} ${item.unread ? 'text-accent' : ''}`} aria-hidden="true"></i>
                    <span class={`${itemTitle} ${item.unread ? 'font-semibold' : ''}`}>{item.title}</span>
                    <span class={details}>{item.repo} · {item.reason.replaceAll('_', ' ')}</span>
                    <span class="text-xs text-muted">{formatAge(item.updatedAt)}</span>
                    <Show when={item.unread}><span class="sr-only">Unread</span></Show>
                  </button>
                </li>
              )}</For>
            </ul>
          </Show>
        </Show>
      </div>

      <footer class={footer}>
        <button type="button" class={button} disabled={loading() || view().page === 1} onClick={() => goToPage(view().page - 1)}>‹ Previous</button>
        <span>{view().label}</span>
        <button type="button" class={button} disabled={loading() || !view().hasMore} onClick={() => goToPage(view().page + 1)}>Next ›</button>
      </footer>
    </>
  );
}

function Github() {
  const [section, setSection] = createSignal('notifications');
  const [openError, setOpenError] = createSignal(false);
  const [actions, refreshActions] = createActions();
  const [seen, refreshSeen] = createSeenFailures('github-actions-seen', () => getRuns(actions()));
  const closePopup = createPopup(stopHelper);

  async function openPage(url) {
    setOpenError(false);
    try {
      await openLink('github', url);
      closePopup();
    } catch (error) {
      setOpenError(true);
      console.error('Could not open the browser.', error);
    }
  }

  const Sections = () => (
    <div class={buttonGroup}>
      <For each={sections}>{({ id, label }) => (
        <button type="button" class={tabButton} aria-pressed={section() === id} onClick={() => setSection(id)}>
          {label}
          <Show when={id === 'actions'}>
            {getRunning(actions()).length > 0 ? ` (${getRunning(actions()).length})` : ''}
            <Show when={section() !== id && getNewFailures(getRuns(actions()), seen()).length > 0}>
              {' '}<i class="nf nf-md-close_circle text-danger" aria-hidden="true"></i>
              <span class="sr-only">New failures</span>
            </Show>
          </Show>
        </button>
      )}</For>
    </div>
  );

  const OpenError = () => <Show when={openError()}><p class={message}>Could not open your browser.</p></Show>;

  return (
    <main class={popup} aria-label="GitHub">
      <Show
        when={section() === 'actions'}
        fallback={<Notifications sections={Sections} onOpen={openPage}><OpenError /></Notifications>}
      >
        <Actions sections={Sections} actions={actions()} onRefresh={refreshActions} onSeen={refreshSeen} onOpen={openPage}>
          <OpenError />
        </Actions>
      </Show>
    </main>
  );
}

render(() => <Github />, document.getElementById('root'));
