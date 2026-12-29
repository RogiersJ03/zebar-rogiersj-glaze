import { LogicalSize } from '@tauri-apps/api/window';
import { createSignal, For, Index, onCleanup, onMount, Show } from 'solid-js';
import { render } from 'solid-js/web';
import { currentWidget } from 'zebar';
import { stopHelper } from './helper.js';
import {
  art as artUrls, createTitleSetting, formatTime, getPosition, getVolumeIcon, mediaError, mediaState as state, sendMedia,
  watchMedia,
} from './media.js';
import {
  button, details, flexiblePopup, footer, message, plainButton, primaryButton, select,
} from './popup-styles.js';
import { createPopup } from './shared.js';

const visibleRows = 3; // Of each list. The rest can be scrolled to.
const rowHeight = 48;
const mediaRowHeight = 68; // With the position below the track.
const rowGap = 10;

const iconButton = `${plainButton} grid w-6.5 flex-none place-items-center`;
const row = 'h-12 min-w-0';
const rowHeading = 'flex min-h-6 items-center justify-between gap-2';
const sectionHeading = 'text-[11px] font-semibold text-muted';
const section = 'pr-[11px]'; // Space for the scrollbars of the lists, so that every section lines up.
const art = 'grid size-12 place-items-center rounded-md bg-current/14 object-cover text-[22px] text-muted';

// A slider that follows `props.value`, except while it is being dragged. Reports the
// value while dragging with `onInput`, and when it's let go with `onChange`.
function Slider(props) {
  const [dragged, setDragged] = createSignal(null);
  let releaseTimer;
  onCleanup(() => clearTimeout(releaseTimer));

  function handleInput(event) {
    clearTimeout(releaseTimer);
    const value = event.currentTarget.valueAsNumber;
    setDragged(value);
    props.onInput?.(value);
  }

  function handleChange(event) {
    props.onChange?.(event.currentTarget.valueAsNumber);
    // Give the helper a moment to report the new value, so that it doesn't jump back.
    clearTimeout(releaseTimer);
    releaseTimer = setTimeout(() => setDragged(null), 700);
  }

  const value = () => dragged() ?? props.value;
  return (
    <>
      <input
        type="range"
        class="slider h-4 w-full min-w-0 flex-1 rounded-sm focus-visible:outline focus-visible:outline-focus"
        min="0"
        max={props.max}
        step="1"
        value={value()}
        disabled={props.disabled}
        aria-label={props.label}
        aria-valuetext={props.format(value())}
        style={{ '--filled': `${props.max > 0 ? value() / props.max * 100 : 0}%` }}
        onInput={handleInput}
        onChange={handleChange}
      />
      <span class="min-w-[4ch] flex-none text-right text-xs text-muted tabular-nums">{props.format(value())}</span>
    </>
  );
}

function VolumeControls(props) {
  let timer;
  let latest;
  onCleanup(() => clearTimeout(timer));

  // Dragging gives far more values than anyone can hear.
  function setVolume(value) {
    latest = value;
    timer ??= setTimeout(() => {
      timer = undefined;
      props.onVolume(latest);
    }, 50);
  }

  return (
    <div class="flex min-h-6 items-center gap-1.5">
      <button
        type="button"
        class={iconButton}
        title={props.muted ? 'Unmute' : 'Mute'}
        aria-label={`${props.muted ? 'Unmute' : 'Mute'} ${props.name}`}
        disabled={typeof props.muted !== 'boolean'}
        onClick={() => props.onMute(!props.muted)}
      >
        <i class={`nf ${getVolumeIcon(props.volume ?? 100, props.muted)} text-[17px]`} aria-hidden="true"></i>
      </button>
      <Show when={Number.isFinite(props.volume)} fallback={<span class={details}>No volume control</span>}>
        <Slider label={`Volume of ${props.name}`} max={100} value={props.volume} format={value => `${value}%`} onInput={setVolume} />
      </Show>
    </div>
  );
}

function MediaCard(props) {
  const item = () => props.item;
  const control = type => sendMedia({ type, id: item().id });

  return (
    <li class="grid min-w-0 grid-cols-[48px_minmax(0,1fr)_auto] items-center gap-x-2.5 gap-y-1">
      <Show when={props.art} fallback={<div class={art}><i class="nf nf-md-music_note" aria-hidden="true"></i></div>}>
        <img class={art} src={props.art} alt="" />
      </Show>
      <div class="grid gap-1">
        <span class="truncate" title={item().title}>{item().title || 'Unknown title'}</span>
        <span class={details}>{[item().artist, item().app].filter(Boolean).join(' · ')}</span>
      </div>
      <div class="flex items-center">
        <button type="button" class={iconButton} title="Previous" aria-label="Previous" disabled={!item().canPrevious} onClick={() => control('previous')}>
          <i class="nf nf-md-skip_previous text-[17px]" aria-hidden="true"></i>
        </button>
        <button
          type="button"
          class={iconButton}
          title={item().playing ? 'Pause' : 'Play'}
          aria-label={item().playing ? 'Pause' : 'Play'}
          disabled={!item().canToggle}
          onClick={() => control('toggle')}
        >
          <i class={`nf ${item().playing ? 'nf-md-pause' : 'nf-md-play'} text-[17px]`} aria-hidden="true"></i>
        </button>
        <button type="button" class={iconButton} title="Next" aria-label="Next" disabled={!item().canNext} onClick={() => control('next')}>
          <i class="nf nf-md-skip_next text-[17px]" aria-hidden="true"></i>
        </button>
      </div>
      <Show when={item().duration > 0}>
        <div class="col-span-full flex items-center gap-2">
          <Slider
            label={`Position of ${item().title || item().app}`}
            max={Math.floor(item().duration)}
            value={Math.floor(getPosition(item(), props.now))}
            disabled={!item().canSeek}
            format={value => `${formatTime(value)} / ${formatTime(item().duration)}`}
            onChange={position => sendMedia({ type: 'seek', id: item().id, position })}
          />
        </div>
      </Show>
    </li>
  );
}

function AppRow(props) {
  const app = () => props.app;
  const isMissing = () => app().output && !props.outputs.some(output => output.id === app().output);

  return (
    <li class={row}>
      <div class={rowHeading}>
        <span class={`truncate ${app().active ? '' : 'text-muted'}`} title={app().name}>{app().name}</span>
        <Show when={app().canRoute}>
          <select
            class={`${select} w-42.5 text-xs text-muted`}
            aria-label={`Output of ${app().name}`}
            title="Output"
            onChange={event => sendMedia({ type: 'appOutput', id: app().id, output: event.currentTarget.value || null })}
          >
            <option value="" selected={!app().output}>System default</option>
            <Index each={props.outputs}>{output => (
              <option value={output().id} selected={output().id === app().output}>{output().name}</option>
            )}</Index>
            <Show when={isMissing()}><option value={app().output} selected>Disconnected output</option></Show>
          </select>
        </Show>
      </div>
      <VolumeControls
        name={app().name}
        volume={app().volume}
        muted={app().muted}
        onVolume={volume => sendMedia({ type: 'appVolume', id: app().id, volume })}
        onMute={muted => sendMedia({ type: 'appMute', id: app().id, muted })}
      />
    </li>
  );
}

function OutputRow(props) {
  const output = () => props.output;

  return (
    <li class={row}>
      <div class={rowHeading}>
        <span class="truncate" title={output().name}>{output().name}</span>
        <button
          type="button"
          class={`${output().isDefault ? primaryButton : `${button} text-muted`} flex-none`}
          aria-pressed={output().isDefault}
          aria-label={`Use ${output().name} as the default output`}
          onClick={() => !output().isDefault && sendMedia({ type: 'defaultOutput', id: output().id })}
        >
          {output().isDefault ? 'Default' : 'Set default'}
        </button>
      </div>
      <VolumeControls
        name={output().name}
        volume={output().volume}
        muted={output().muted}
        onVolume={volume => sendMedia({ type: 'outputVolume', id: output().id, volume })}
        onMute={muted => sendMedia({ type: 'outputMute', id: output().id, muted })}
      />
    </li>
  );
}

// Keeps the row of an item, and so a slider that is being dragged, when others
// appear or disappear.
function Rows(props) {
  const ids = () => props.items.map(item => item.id);
  return (
    <ul
      class="-mr-[11px] grid grid-cols-1 gap-2.5 scrollbar-beside"
      style={{ 'max-height': `${visibleRows * (props.rowHeight + rowGap) - rowGap}px` }}
    >
      <For each={ids()}>{id => {
        let last;
        // The row still reads the item while it's being removed.
        const item = () => (last = props.items.find(item => item.id === id) ?? last);
        return props.children(item);
      }}</For>
    </ul>
  );
}

// Makes the window as high as the popup. Its "height" in zpack.json is only the start.
function fitWindow(popup) {
  const { tauriWindow } = currentWidget();
  // Stay on small screens: 44px is the "offsetY" in zpack.json, and 8px is a margin.
  popup.style.setProperty('--available-height', `${window.screen.availHeight - 52}px`);
  // One at a time: Tauri can finish calls out of order, which would leave the window at
  // the height of "Loading…".
  let resizing = Promise.resolve();
  const observer = new ResizeObserver(() => {
    const height = Math.ceil(popup.getBoundingClientRect().height);
    resizing = resizing
      .then(() => tauriWindow.setSize(new LogicalSize(window.innerWidth, height)))
      .catch(error => console.error('Could not resize the popup.', error));
  });
  observer.observe(popup);
  onCleanup(() => observer.disconnect());
}

function MediaPopup() {
  let popup;
  const [isTitleShown, showTitle] = createTitleSetting();
  const [now, setNow] = createSignal(Date.now());
  const [isSlow, setIsSlow] = createSignal(false);
  createPopup(stopHelper);
  watchMedia();
  onMount(() => fitWindow(popup));

  const clock = setInterval(() => setNow(Date.now()), 500);
  const slowTimer = setTimeout(() => setIsSlow(true), 3000);
  onCleanup(() => {
    clearInterval(clock);
    clearTimeout(slowTimer);
  });

  return (
    <main ref={popup} class={`${flexiblePopup} max-h-[min(720px,var(--available-height,720px))] grid-rows-[minmax(0,1fr)_auto]`} aria-label="Media and audio">
      <div class="grid grid-cols-1 content-start gap-3.5 overflow-y-auto scrollbar-thin">
        <Show
          when={state()}
          fallback={(
            <p class={message}>
              {mediaError() ? 'Media and audio are not available.'
                : isSlow() ? 'The helper is not running. Run "pnpm build" to build it.' : 'Loading…'}
            </p>
          )}
        >
          <section class={section}>
            <div class={`${rowHeading} mb-1.5`}>
              <h1 class={sectionHeading}>Media</h1>
              <button type="button" class={`${button} flex-none text-xs text-muted`} title="The title of the media in the top bar" onClick={() => showTitle(!isTitleShown())}>
                {isTitleShown() ? 'Hide title in bar' : 'Show title in bar'}
              </button>
            </div>
            <Show when={state().media.length > 0} fallback={<p class={message}>Nothing is playing.</p>}>
              <Rows items={state().media} rowHeight={mediaRowHeight}>{item => <MediaCard item={item()} art={artUrls()[item().art]} now={now()} />}</Rows>
            </Show>
          </section>
          <Show when={state().apps}>
            <section class={section}>
              <h1 class={`${sectionHeading} mb-1.5`}>Apps</h1>
              <Show when={state().apps.length > 0} fallback={<p class={message}>No app is using audio.</p>}>
                <Rows items={state().apps} rowHeight={rowHeight}>{app => <AppRow app={app()} outputs={state().outputs} />}</Rows>
              </Show>
            </section>
          </Show>
          <section class={section}>
            <h1 class={`${sectionHeading} mb-1.5`}>Outputs</h1>
            <Show when={state().outputs.length > 0} fallback={<p class={message}>No audio output is connected.</p>}>
              <Rows items={state().outputs} rowHeight={rowHeight}>{output => <OutputRow output={output()} />}</Rows>
            </Show>
          </section>
        </Show>
      </div>
      <Show when={mediaError()}><footer class={`${footer} text-danger`} role="alert">{mediaError()}</footer></Show>
    </main>
  );
}

render(() => <MediaPopup />, document.getElementById('root'));
