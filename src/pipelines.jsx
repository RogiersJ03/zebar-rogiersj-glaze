import { createSignal, For, onMount, Show } from 'solid-js';
import { createChange, ManageRow, RemoveButton } from './manage.jsx';
import { findPipelines, isSamePipeline, pipelineErrors, removePipeline, savePipeline } from './pipelines.js';
import { button, input, message } from './ui-styles.js';

const maxChoices = 50;

const getPlace = ({ organization, project }) => `${organization} / ${project}`;

// Chooses the pipelines to show the runs of.
export function PipelineManager(props) {
  const [search, setSearch] = createSignal('');
  const [found, setFound] = createSignal(null);
  const { error, busy, run } = createChange(props.onChanged);
  let searchInput;

  // The ones that can still be added, and have every word that is typed.
  const choices = () => {
    const words = search().toLowerCase().split(/\s+/).filter(Boolean);
    return (found()?.pipelines ?? []).filter(pipeline => {
      const text = `${pipeline.name} ${getPlace(pipeline)}`.toLowerCase();
      return words.every(word => text.includes(word)) && !props.pipelines.some(other => isSamePipeline(other, pipeline));
    });
  };

  onMount(async () => {
    searchInput.focus();
    setFound(await findPipelines());
  });

  return (
    <>
      <ul>
        <For each={props.pipelines}>{pipeline => (
          <ManageRow name={pipeline.name} error={pipelineErrors[pipeline.error]} status={getPlace(pipeline)}>
            <RemoveButton name={pipeline.name} disabled={busy()} onRemove={() => run(() => removePipeline(pipeline))} />
          </ManageRow>
        )}</For>
      </ul>
      <div class="my-3 grid gap-2">
        <label for="pipeline">Add a pipeline</label>
        <input
          ref={searchInput}
          id="pipeline"
          class={input}
          value={search()}
          onInput={event => setSearch(event.currentTarget.value)}
          autocomplete="off"
          spellcheck={false}
          placeholder="Search by name or project"
        />
        <Show when={error()}><p class="text-danger" role="alert">{pipelineErrors[error()]}</p></Show>
      </div>
      <Show when={found()} fallback={<p class={message}>Loading…</p>}>
        <For each={found().errors}>{({ organization, error }) => (
          <p class="px-2 py-1 text-center text-danger">{organization}: {pipelineErrors[error]}</p>
        )}</For>
        <Show when={!found().error} fallback={<p class={message}>{pipelineErrors[found().error]}</p>}>
          <ul>
            <For each={choices().slice(0, maxChoices)} fallback={<li class={message}>Nothing to add.</li>}>{pipeline => (
              <li class="grid h-7 grid-cols-[minmax(0,1fr)_minmax(0,auto)_auto] items-center gap-x-2 pl-2">
                <span class="truncate" title={pipeline.name}>{pipeline.name}</span>
                <span class="max-w-32 truncate text-xs text-muted" title={getPlace(pipeline)}>{pipeline.project}</span>
                <button
                  type="button"
                  class={button}
                  aria-label={`Add ${pipeline.name}`}
                  disabled={busy()}
                  onClick={() => run(() => savePipeline(pipeline))}
                >
                  Add
                </button>
              </li>
            )}</For>
          </ul>
          <Show when={choices().length > maxChoices}>
            <p class={message}>And {choices().length - maxChoices} more. Search to find them.</p>
          </Show>
        </Show>
      </Show>
    </>
  );
}
