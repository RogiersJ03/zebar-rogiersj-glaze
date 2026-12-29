import { createEffect, createSignal, For, on, onCleanup, Show } from 'solid-js';
import { formatDuration, getProgress, isFailed, isRunning, isUnfinished } from './runs.js';
import { createSetting } from './settings.js';
import { formatAge } from './shared.js';
import { button, content, details, footer, itemButton, itemIcon, itemTitle, message, spinner } from './ui-styles.js';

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

// The content and the footer of a popup with a list of runs. The children come above the
// list, and `empty` is shown when there is nothing in it. `source` is what the list is of.
export function RunList(props) {
  const [page, setPage] = createSignal(1);
  const [now, setNow] = createSignal(Date.now());
  const pageSize = createSetting(({ popups }) => popups.itemsPerPage);

  const pageCount = () => Math.max(1, Math.ceil(props.runs.length / pageSize()));
  // The list can shrink while the popup is open.
  const currentPage = () => Math.min(page(), pageCount());
  const items = () => props.runs.slice((currentPage() - 1) * pageSize(), currentPage() * pageSize());

  createEffect(on(() => props.source, () => setPage(1), { defer: true }));

  const timer = setInterval(() => setNow(Date.now()), 1000);
  onCleanup(() => clearInterval(timer));

  function getTime(run) {
    if (isRunning(run)) return formatDuration(now() - new Date(run.startedAt));
    if (isUnfinished(run)) return formatAge(run.startedAt);
    return `${formatDuration(new Date(run.updatedAt) - new Date(run.startedAt))} · ${formatAge(run.updatedAt)}`;
  }

  return (
    <>
      <div class={content} aria-busy={props.busy}>
        {props.children}
        <Show
          when={items().length > 0}
          fallback={<Show when={props.empty}><div class={message}>{props.empty}</div></Show>}
        >
          <ul>
            <For each={items()}>{run => (
              <li>
                <button
                  type="button"
                  class={`${itemButton} h-10.5 ${isUnfinished(run) ? '' : 'text-muted'}`}
                  title={getTooltip(run)}
                  onClick={() => props.onOpen(run)}
                >
                  <i
                    class={run.status === 'in_progress'
                      ? `${spinner} size-3.5 row-[1/3] justify-self-center text-accent`
                      : `nf ${getIcon(run)} ${itemIcon} text-center leading-none`}
                    aria-hidden="true"
                  ></i>
                  <span class={`${itemTitle} ${isUnfinished(run) ? 'font-semibold' : ''}`}>{run.title}</span>
                  <span class={details}>{[getProgress(run), run.workflow, run.place ?? run.repo].filter(Boolean).join(' · ')}</span>
                  <span class="text-xs text-muted tabular-nums">{getTime(run)}</span>
                </button>
              </li>
            )}</For>
          </ul>
        </Show>
      </div>

      <footer class={footer}>
        <button type="button" class={button} disabled={currentPage() === 1} onClick={() => setPage(currentPage() - 1)}>‹ Previous</button>
        <span>Page {currentPage()} of {pageCount()}</span>
        <button type="button" class={button} disabled={currentPage() === pageCount()} onClick={() => setPage(currentPage() + 1)}>Next ›</button>
      </footer>
    </>
  );
}
