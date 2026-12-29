import { currentMonitor } from '@tauri-apps/api/window';
import { createEffect, createMemo, createSignal, Index, onCleanup, untrack } from 'solid-js';
import { render } from 'solid-js/web';
import { createProvider, startWidget, startWidgetPreset } from 'zebar';
import { countWaiting, createDevops, devopsErrors } from './azure-devops.js';
import { createUnread, errorMessages } from './github.js';
import { actionsErrors, createActions, getRunning, getRuns } from './github-actions.js';
import { createHealth, healthErrors } from './health.js';
import { internet } from './internet.js';
import { createTitleSetting, getMainMedia, mediaState, sendMedia } from './media.js';
import { createPipelines, getPipelineRuns, getProjects, getRunningPipelines, pipelineErrors } from './pipelines.js';
import { createSeenFailures, getNewFailures } from './runs.js';
import { focusRing, spinner } from './ui-styles.js';
import { createSetting, editSettings, settingsError } from './settings.js';
import pack from '../zpack.json';

const lowBatteryThreshold = 20;

const widget = `cursor-pointer rounded-sm px-1.5 py-[3px] hover:bg-current/12 ${focusRing}`;
const iconWidget = `${widget} flex items-center gap-[5px]`;
// A number on the top right corner of the icon before it. The ring keeps it apart from the icon.
const badge = 'relative -ml-[13px] -translate-y-[9px] min-w-3 rounded-full px-[3px] text-center text-xs leading-3 font-bold text-on-accent ring-[1.5px] ring-bar';
const smallButton = `grid min-h-5.5 min-w-5.5 cursor-pointer place-items-center rounded-sm ${focusRing}`;
const smallHover = 'hover:bg-current/14';
const modeButton = 'cursor-pointer rounded-xs bg-mode px-2 py-1 leading-none text-on-mode';
// The parts on the right would cover the icons next to the clock on a narrow bar. So below
// 1700px they move closer together, and below 1530px the network speed is only in the tooltip,
// which leaves enough space for the normal gap.
const statGap = 'mr-5 min-[1530px]:max-[1700px]:mr-2.5';
const stat = `${statGap} flex items-center gap-[3px] whitespace-nowrap`;
const statIcon = 'w-[15px] text-[15px]';
const statValue = 'w-[4ch] flex-none tabular-nums';

const internetProblems = {
  offline: 'No internet connection',
  intercepted: 'No internet connection: this network may ask you to sign in',
};

// Open a popup widget on the same monitor as this bar.
async function openPopup(name) {
  const { name: presetName, ...placement } = pack.widgets.find(widget => widget.name === name).presets[0];
  const monitor = await currentMonitor().catch(() => null);
  if (monitor?.name) {
    await startWidget(name, {
      ...placement,
      monitorSelection: { type: 'name', match: monitor.name },
    });
  } else {
    await startWidgetPreset(name, presetName);
  }
}

// Returns a function to open a popup and whether that failed.
function createOpener(name) {
  const [failed, setFailed] = createSignal(false);
  let opening = false;

  async function open() {
    if (opening) return;
    opening = true;
    setFailed(false);
    try {
      await openPopup(name);
    } catch (error) {
      setFailed(true);
      console.error(`Could not open the ${name} popup.`, error);
    } finally {
      opening = false;
    }
  }

  return [open, failed];
}

// The output of a provider of Zebar. `select` gets the settings and returns the config of
// the provider, or anything falsy to stop it.
function createOutput(select) {
  const config = createSetting(settings => select(settings) || null);
  const [output, setOutput] = createSignal(null);
  createEffect(() => {
    if (!config()) return;
    const provider = createProvider(config());
    setOutput(provider.output);
    provider.onOutput(value => setOutput(value));
    provider.onError(() => setOutput(null));
    onCleanup(() => {
      setOutput(null);
      void provider.stop();
    });
  });
  return output;
}

// Refreshes now, and then as often as the settings say, as long as the part is shown.
function refreshEvery(select, refresh) {
  const seconds = createSetting(settings => select(settings) || null);
  createEffect(() => {
    if (!seconds()) return;
    const interval = seconds() * 1000;
    // Slightly under the interval, so that a timer firing early still refreshes.
    const refreshIfStale = () => void untrack(() => refresh(interval - Math.min(5000, interval / 2)));
    refreshIfStale();
    const timer = setInterval(refreshIfStale, interval);
    onCleanup(() => clearInterval(timer));
  });
}

function formatNetworkRate(bytesPerSecond) {
  if (!Number.isFinite(bytesPerSecond)) return '—';

  const mbps = bytesPerSecond * 8 / 1_000_000;
  if (mbps >= 1000) return `${(mbps / 1000).toFixed(1)} Gbps`;
  if (mbps >= 1 || mbps === 0) return `${mbps.toFixed(1)} Mbps`;
  return `${Math.round(mbps * 1000)} kbps`;
}

function getNetworkSpeed({ traffic }) {
  return `Download ${formatNetworkRate(traffic?.received?.bytes)}\nUpload ${formatNetworkRate(traffic?.transmitted?.bytes)}`;
}

function getNetworkDetails({ defaultInterface, defaultGateway, interfaces = [] }) {
  const adapters = new Map(interfaces.map(adapter => [adapter.name, adapter]));
  if (defaultInterface && !adapters.has(defaultInterface.name)) {
    adapters.set(defaultInterface.name, defaultInterface);
  }

  const details = [];
  for (const adapter of adapters.values()) {
    const type = adapter.type ?? adapter.interfaceType;
    const isDefault = defaultInterface
      ? adapter.name === defaultInterface.name
      : adapter.isDefault;
    const ipv4 = adapter.ipv4Addresses?.join(', ');
    const ipv6 = adapter.ipv6Addresses?.join(', ');
    if (!isDefault && !ipv4 && !ipv6) continue;

    const name = adapter.friendlyName || adapter.name;
    const connection = type === 'wifi' ? 'Wi-Fi' : type === 'ethernet' ? 'Ethernet' : null;
    const heading = connection && connection !== name ? `${connection} · ${name}` : name;
    const wifi = isDefault && type === 'wifi' ? defaultGateway : null;
    const lines = [
      isDefault ? `${heading} (default)` : heading,
      wifi?.ssid && `Network ${wifi.ssid}`,
      Number.isFinite(wifi?.signalStrength) && `Signal ${wifi.signalStrength}%`,
      ipv4 && `IPv4 ${ipv4}`,
      ipv6 && `IPv6 ${ipv6}`,
    ];
    details.push({
      order: (connection ? 0 : 2) + (isDefault ? 0 : 1),
      text: lines.filter(Boolean).join('\n'),
    });
  }

  return details.sort((a, b) => a.order - b.order).map(adapter => adapter.text).join('\n\n')
    || 'No network adapter details available';
}

function getMemoryDetails({ usage, usedMemory, totalMemory }) {
  const gibibyte = 1024 ** 3;
  const lines = [`RAM ${Math.round(usage)}%`];
  if (Number.isFinite(usedMemory) && Number.isFinite(totalMemory) && totalMemory > 0) {
    lines.push(`${(usedMemory / gibibyte).toFixed(1)} / ${(totalMemory / gibibyte).toFixed(1)} GiB used`);
  }
  return lines.join('\n');
}

function getCpuDetails({ usage, physicalCoreCount, logicalCoreCount }) {
  return [
    `CPU ${Math.round(usage)}%`,
    physicalCoreCount > 0 && `Physical cores ${physicalCoreCount}`,
    logicalCoreCount > 0 && `Logical processors ${logicalCoreCount}`,
  ].filter(Boolean).join('\n');
}

function getBatteryDetails(percent, battery) {
  const state = {
    charging: 'Charging',
    discharging: 'Discharging',
    full: 'Fully charged',
    empty: 'Empty',
  }[battery?.state];
  const health = battery?.healthPercent;
  return [
    `Battery ${Math.round(percent)}%`,
    percent < lowBatteryThreshold && 'Low battery',
    state,
    Number.isFinite(health) && health > 0 && `Health ${Math.round(health)}%`,
  ].filter(Boolean).join('\n');
}

// The mark on an icon for its runs. One for both, as there is little space: red when something failed.
function getRunsMark(running, failed) {
  if (running.length > 0) return `${spinner} size-2.5 ${failed.length > 0 ? 'text-danger' : 'text-accent'}`;
  return failed.length > 0 && 'nf nf-md-close_circle text-sm leading-none text-danger';
}

const describeRuns = (running, failed) => [
  ...running.map(run => `Running: ${run.workflow} in ${run.repo}`),
  ...failed.map(run => `Failed: ${run.workflow} in ${run.repo}`),
];

// A button with an icon, and what is next to it.
// `mark` is a class for something small on the corner of the icon.
function IconWidget(props) {
  return (
    <button type="button" class={iconWidget} title={props.label} aria-label={props.label} onClick={props.onClick}>
      <span class="relative flex" aria-hidden="true">
        <i class={`nf ${props.icon} text-lg text-icon`}></i>
        {props.mark && (
          <span class="absolute -right-0.5 -bottom-1 grid size-3.5 place-items-center rounded-full bg-bar">
            <i class={props.mark}></i>
          </span>
        )}
      </span>
      {props.children}
    </button>
  );
}

function App() {
  const show = createSetting(({ bar }) => bar.show);
  const highCpuPercent = createSetting(({ bar }) => bar.highCpuPercent);
  const [webBatteryPercent, setWebBatteryPercent] = createSignal(null);
  const [isTrayOpen, setIsTrayOpen] = createSignal(false);
  const [openCalendar, calendarError] = createOpener('calendar');
  const [openGithub, githubError] = createOpener('github');
  const [openDevops, devopsOpenError] = createOpener('azure-devops');
  const [openHealth, healthOpenError] = createOpener('health');
  const [openMedia, mediaOpenError] = createOpener('media');
  const [editFailed, setEditFailed] = createSignal(false);
  const glazewm = createOutput(() => ({ type: 'glazewm' }));
  const systray = createOutput(({ bar }) => bar.show.systemTray && { type: 'systray' });
  const memory = createOutput(({ bar }) => bar.show.memory && { type: 'memory' });
  const cpu = createOutput(({ bar }) => bar.show.cpu && { type: 'cpu' });
  const battery = createOutput(({ bar }) => bar.show.battery && { type: 'battery' });
  const date = createOutput(({ bar }) => bar.show.clock && { type: 'date', formatting: bar.dateFormat });
  const network = createOutput(({ bar, network }) => (
    bar.show.network && { type: 'network', refreshInterval: network.intervalSeconds * 1000 }
  ));
  const hasZebarBattery = createMemo(() => Number.isFinite(battery()?.chargePercent));
  const batteryPercent = () => hasZebarBattery() ? battery().chargePercent : webBatteryPercent();
  const isBatteryLow = () => batteryPercent() < lowBatteryThreshold;
  const [unread, refreshUnread] = createUnread();
  const [actions, , refreshActionsIfDue] = createActions();
  const [seenFailures] = createSeenFailures('github-actions-seen', () => getRuns(actions()));
  const [devops, refreshDevops] = createDevops();
  const [pipelines, , refreshPipelinesIfDue] = createPipelines();
  const [seenPipelines] = createSeenFailures('pipelines-seen', () => getPipelineRuns(pipelines()));
  const [health, , refreshHealthIfDue] = createHealth();
  const [isTitleShown] = createTitleSetting();
  const media = createMemo(() => getMainMedia(mediaState()));
  const defaultOutput = () => mediaState()?.outputs.find(output => output.isDefault);
  const unhealthy = createMemo(() => (health().checks ?? []).filter(check => !check.healthy && !check.unknown));
  const unknown = createMemo(() => (health().checks ?? []).filter(check => check.unknown));

  refreshEvery(({ bar, github }) => bar.show.github && github.intervalSeconds, refreshUnread);
  // Like the health checks below: this is due sooner while something runs.
  refreshEvery(({ bar }) => bar.show.github && 5, refreshActionsIfDue);
  refreshEvery(({ bar, azureDevops }) => bar.show.azureDevops && azureDevops.intervalSeconds, refreshDevops);
  refreshEvery(({ bar }) => bar.show.azureDevops && 5, refreshPipelinesIfDue);
  // It can be due sooner than the interval, so look often. Changed settings are always due.
  refreshEvery(({ bar }) => bar.show.health && 5, refreshHealthIfDue);

  const runningActions = createMemo(() => getRunning(actions()));
  const failedActions = createMemo(() => getNewFailures(getRuns(actions()), seenFailures()));
  const actionsProblems = () => (actions().repositories ?? []).filter(repository => repository.error);

  function getGithubDetails() {
    if (githubError()) return 'Could not open GitHub';
    const { items, error } = unread();
    return [
      items && `${items.length} unread GitHub notification${items.length === 1 ? '' : 's'}`,
      error && errorMessages[error],
      ...describeRuns(runningActions(), failedActions()),
      actions().error && `Actions: ${actionsErrors[actions().error]}`,
      ...actionsProblems().map(repository => `Actions of ${repository.name}: ${actionsErrors[repository.error]}`),
    ].filter(Boolean).join('\n') || 'GitHub';
  }

  const waitingReviews = () => countWaiting(devops().organizations, 'reviews');
  const waitingApprovals = () => countWaiting(devops().organizations, 'approvals');
  const waiting = () => waitingReviews() + waitingApprovals();
  const runningPipelines = createMemo(() => getRunningPipelines(pipelines()));
  const failedPipelines = createMemo(() => getNewFailures(getPipelineRuns(pipelines()), seenPipelines()));
  const pipelineProblems = () => getProjects(pipelines()).filter(project => project.error);
  const devopsFailures = () => (devops().organizations ?? []).filter(organization => organization.error);

  function getDevopsDetails() {
    if (devopsOpenError()) return 'Could not open Azure DevOps';
    const { organizations, error } = devops();
    return [
      organizations?.length > 0 && `${waitingReviews()} Azure DevOps review${waitingReviews() === 1 ? '' : 's'} waiting`,
      waitingApprovals() > 0 && `${waitingApprovals()} approval${waitingApprovals() === 1 ? '' : 's'} waiting`,
      ...describeRuns(runningPipelines(), failedPipelines()),
      error && devopsErrors[error],
      ...devopsFailures().map(organization => `${organization.name}: ${devopsErrors[organization.error]}`),
      pipelines().error && `Pipelines: ${pipelineErrors[pipelines().error]}`,
      ...pipelineProblems().map(project => `Pipelines of ${project.name}: ${pipelineErrors[project.error]}`),
    ].filter(Boolean).join('\n') || 'Azure DevOps';
  }

  function getHealthDetails() {
    if (healthOpenError()) return 'Could not open the health checks';
    const { checks, error } = health();
    return [
      error && healthErrors[error],
      ...unhealthy().map(check => `${check.name || check.url}: ${check.detail}`),
      ...new Set(unknown().map(check => `Some checks were skipped: ${check.detail}`)),
      checks?.length > 0 && !unhealthy().length && !unknown().length && 'All health checks passed',
    ].filter(Boolean).join('\n') || 'Health checks';
  }

  function getMediaDetails() {
    if (mediaOpenError()) return 'Could not open media and audio';
    const output = defaultOutput();
    return [
      media()?.title,
      media()?.artist,
      media()?.app,
      output && `Output ${output.name}${output.muted ? ' (muted)' : Number.isFinite(output.volume) ? ` ${output.volume}%` : ''}`,
    ].filter(Boolean).join('\n') || 'Media and audio';
  }

  // Scroll over the media to change the volume of the default output.
  let wheelVolume = null;
  let wheelTimer;
  function changeVolume(event) {
    const output = defaultOutput();
    if (!event.deltaY || !Number.isFinite(output?.volume)) return;
    // Count from the last volume that was sent, as the helper reports it later.
    // One notch of a mouse wheel is about 100, and touchpads send many small steps.
    wheelVolume = Math.min(100, Math.max(0, (wheelVolume ?? output.volume) - event.deltaY / 50));
    sendMedia({ type: 'outputVolume', id: output.id, volume: Math.round(wheelVolume) });
    clearTimeout(wheelTimer);
    wheelTimer = setTimeout(() => { wheelVolume = null; }, 1500);
  }
  onCleanup(() => clearTimeout(wheelTimer));

  async function openSettings() {
    setEditFailed(false);
    try {
      await editSettings();
    } catch (error) {
      setEditFailed(true);
      console.error('Could not open the settings.', error);
    }
  }

  function getSettingsDetails() {
    if (editFailed()) return 'Could not open the settings';
    return `The settings have a mistake, so the last ones that worked are used. Click to fix it.\n\n${settingsError()}`;
  }

  createEffect(() => {
    if (!show().battery || hasZebarBattery() || typeof navigator.getBattery !== 'function') return;

    let active = true;
    let battery;
    function updateBatteryLevel() {
      setWebBatteryPercent(battery.level * 100);
    }

    navigator.getBattery().then(manager => {
      if (!active) return;
      battery = manager;
      updateBatteryLevel();
      battery.addEventListener('levelchange', updateBatteryLevel);
    }).catch(() => {
      if (active) setWebBatteryPercent(null);
    });

    onCleanup(() => {
      active = false;
      battery?.removeEventListener('levelchange', updateBatteryLevel);
    });
  });

  // Get icon to show for current network status.
  function getNetworkIcon(networkOutput) {
    const adapter = networkOutput.defaultInterface;
    if (adapter && internetProblems[internet()]) return 'nf-md-earth_off';
    switch (adapter?.type ?? adapter?.interfaceType) {
      case 'ethernet':
        return 'nf-md-ethernet_cable';
      case 'proprietary_virtual':
        return 'nf-md-shield_lock_outline';
      case 'wifi': {
        const signal = networkOutput.defaultGateway?.signalStrength;
        if (signal >= 80) return 'nf-md-wifi_strength_4';
        if (signal >= 65) return 'nf-md-wifi_strength_3';
        if (signal >= 40) return 'nf-md-wifi_strength_2';
        if (signal >= 25) return 'nf-md-wifi_strength_1';
        return 'nf-md-wifi_strength_outline';
      }
      default:
        return 'nf-md-wifi_strength_off_outline';
    }
  }

  // Get icon to show for how much of the battery is charged.
  function getBatteryIcon(chargePercent) {
    if (chargePercent > 90) return 'nf-fa-battery_full';
    if (chargePercent > 70) return 'nf-fa-battery_three_quarters';
    if (chargePercent > 40) return 'nf-fa-battery_half';
    if (chargePercent > 20) return 'nf-fa-battery_quarter';
    return 'nf-fa-battery_empty';
  }

  return (
    <div class="grid h-full grid-cols-[1fr_1fr_1fr] items-center px-[1.5vw] py-1">
      <div class="flex min-w-0 items-center gap-2">
        {show().logo && <i class="nf nf-fa-windows flex-none text-[15px] text-icon" aria-hidden="true"></i>}
        {show().tilingDirection && glazewm() && (
          <button
            type="button"
            class={`${smallButton} ${smallHover} nf flex-none px-1 ${
              glazewm().tilingDirection === 'horizontal'
                ? 'nf-md-swap_horizontal'
                : 'nf-md-swap_vertical'
            }`}
            title={`Tiling direction: ${glazewm().tilingDirection}`}
            aria-label="Toggle tiling direction"
            onClick={() =>
              glazewm().runCommand('toggle-tiling-direction')
            }
          ></button>
        )}
        {show().workspaces && glazewm() && (
          <div class="flex flex-none items-center gap-0.5 rounded-md border border-current/12 p-0.5">
            <Index each={glazewm().currentWorkspaces}>{workspace => (
              <button
                type="button"
                class={`${smallButton} px-1.5 ${
                  workspace().hasFocus ? 'bg-accent text-on-accent' : workspace().isDisplayed ? 'bg-current/14' : smallHover
                }`}
                aria-current={workspace().hasFocus ? 'true' : undefined}
                onClick={() =>
                  glazewm().runCommand(
                    `focus --workspace ${workspace().name}`,
                  )
                }
              >
                {workspace().displayName ?? workspace().name}
              </button>
            )}</Index>
          </div>
        )}
        {systray()?.icons.length > 0 && (
          <div class="flex min-w-0 items-center gap-1 border-l border-current/16 pl-1.5">
            <button
              type="button"
              class={`${smallButton} ${smallHover} flex-none`}
              aria-label="System tray"
              aria-controls="tray-icons"
              aria-expanded={isTrayOpen()}
              title={isTrayOpen() ? 'Hide system tray' : 'Show system tray'}
              onClick={() => setIsTrayOpen(open => !open)}
            >
              <span class={`size-[5px] border-t-[1.5px] border-r-[1.5px] ${isTrayOpen() ? 'ml-0.5 rotate-225' : 'mr-0.5 rotate-45'}`} aria-hidden="true"></span>
            </button>
            <div class="flex items-center gap-0.5 overflow-x-auto scrollbar-thin" id="tray-icons" hidden={!isTrayOpen()}>
              <Index each={systray().icons}>{icon => (
                <button
                  type="button"
                  class={`${smallButton} ${smallHover} flex-none`}
                  aria-label={icon().tooltip || 'Tray icon'}
                  title={icon().tooltip}
                  onClick={() => systray().onLeftClick(icon().id)}
                  onContextMenu={event => {
                    event.preventDefault();
                    systray().onRightClick(icon().id);
                  }}
                >
                  <img src={icon().iconUrl} alt="" class="block size-4 object-contain" />
                </button>
              )}</Index>
            </div>
          </div>
        )}
      </div>

      <div class="relative flex items-center justify-self-center">
        {show().media && (
          // Beside the clock without taking up space, so that the clock stays centered.
          <div class="absolute right-full mr-6 flex" onWheel={changeVolume}>
            <IconWidget icon="nf-md-music_note" label={getMediaDetails()} onClick={openMedia}>
              {isTitleShown() && media()?.title && <span class="max-w-[clamp(0px,50vw-900px,320px)] truncate">{media().title}</span>}
            </IconWidget>
            {media()?.canToggle && (
              <IconWidget
                icon={media().playing ? 'nf-md-pause' : 'nf-md-play'}
                label={media().playing ? 'Pause' : 'Play'}
                onClick={() => sendMedia({ type: 'toggle', id: media().id })}
              />
            )}
          </div>
        )}

        {show().clock && (
          <button
            type="button"
            class={widget}
            title={calendarError() ? 'Could not open calendar' : 'Open calendar'}
            onClick={openCalendar}
          >
            {date()?.formatted}
          </button>
        )}

        <div class="absolute left-full ml-6 flex gap-1.5">
          {show().github && (
            <IconWidget icon="nf-fa-github" mark={getRunsMark(runningActions(), failedActions())} label={getGithubDetails()} onClick={openGithub}>
              {unread().items?.length > 0 && (
                <span class={`${badge} bg-accent`}>{unread().items.length > 99 ? '99+' : unread().items.length}</span>
              )}
              {(unread().error || actions().error || actionsProblems().length > 0) && <span>!</span>}
            </IconWidget>
          )}

          {show().azureDevops && (
            <IconWidget icon="nf-md-microsoft_azure_devops" mark={getRunsMark(runningPipelines(), failedPipelines())} label={getDevopsDetails()} onClick={openDevops}>
              {waiting() > 0 && <span class={`${badge} bg-accent`}>{waiting() > 99 ? '99+' : waiting()}</span>}
              {(devops().error || devopsFailures().length > 0 || pipelines().error || pipelineProblems().length > 0) && <span>!</span>}
            </IconWidget>
          )}

          {show().health && (
            <IconWidget
              icon={`nf-md-heart_pulse ${unknown().length > 0 && !unhealthy().length ? 'opacity-50' : ''}`}
              label={getHealthDetails()}
              onClick={openHealth}
            >
              {unhealthy().length > 0 && <span class={`${badge} bg-danger`}>{unhealthy().length}</span>}
              {health().error && <span>!</span>}
            </IconWidget>
          )}
        </div>
      </div>

      <div class="flex items-center justify-self-end">
        {settingsError() && (
          <button
            type="button"
            class="mr-3.5 cursor-pointer px-1.5 py-[3px]"
            title={getSettingsDetails()}
            aria-label={getSettingsDetails()}
            onClick={openSettings}
          >
            <i class="nf nf-md-alert_circle text-lg text-danger" aria-hidden="true"></i>
          </button>
        )}

        {glazewm() && (
          <>
            {glazewm().isPaused && (
              <button
                class={`${modeButton} mr-5`}
                onClick={() =>
                  glazewm().runCommand('wm-toggle-pause')
                }
              >
                PAUSED
              </button>
            )}
            <Index each={glazewm().bindingModes}>{bindingMode => (
              <button
                class={`${modeButton} mr-1`}
                onClick={() =>
                  glazewm().runCommand(
                    `wm-disable-binding-mode --name ${bindingMode().name}`,
                  )
                }
              >
                {bindingMode().displayName ?? bindingMode().name}
              </button>
            )}</Index>
          </>
        )}

        {memory() && (
          <div class={stat} title={getMemoryDetails(memory())}>
            <i class={`nf nf-fae-chip ${statIcon} text-icon`}></i>
            <span class={statValue}>{Math.round(memory().usage)}%</span>
          </div>
        )}

        {cpu() && (
          <div class={stat} title={getCpuDetails(cpu())}>
            <i class={`nf nf-oct-cpu ${statIcon} text-icon`}></i>

            {/* Change the text color if the CPU usage is high. */}
            <span
              class={`${statValue} ${cpu().usage > highCpuPercent() ? 'text-high-usage' : ''}`}
            >
              {Math.round(cpu().usage)}%
            </span>
          </div>
        )}

        {network() && (
          <div
            class={`${statGap} grid grid-cols-[15px_auto] items-center gap-1.5 whitespace-nowrap tabular-nums max-[1530px]:gap-0`}
            title={[internetProblems[internet()], getNetworkSpeed(network()), getNetworkDetails(network())].filter(Boolean).join('\n\n')}
          >
            <i class={`nf ${getNetworkIcon(network())} text-[15px] ${internetProblems[internet()] ? 'text-danger' : 'text-icon'}`}></i>
            <div class="grid grid-flow-col gap-x-1 max-[1530px]:hidden">
              <span class="grid grid-cols-[2ch_10ch] gap-x-[0.5ch]">
                <span class="text-icon">DL</span>
                <span>{formatNetworkRate(network().traffic?.received?.bytes)}</span>
              </span>
              <span class="grid grid-cols-[2ch_10ch] gap-x-[0.5ch]">
                <span class="text-icon">UL</span>
                <span>{formatNetworkRate(network().traffic?.transmitted?.bytes)}</span>
              </span>
            </div>
          </div>
        )}

        {show().battery && Number.isFinite(batteryPercent()) && (
          <div
            class={`${stat} relative ${isBatteryLow() ? 'text-danger' : ''}`}
            title={getBatteryDetails(batteryPercent(), hasZebarBattery() ? battery() : null)}
          >
            {/* Show icon for whether battery is charging. */}
            {hasZebarBattery() && battery().isCharging && (
              <i class={`nf nf-md-power_plug absolute top-[3px] -left-2 text-[7px] ${isBatteryLow() ? '' : 'text-icon'}`}></i>
            )}
            <i class={`nf ${getBatteryIcon(batteryPercent())} ${statIcon} ${isBatteryLow() ? '' : 'text-icon'}`}></i>
            <span class={statValue}>{Math.round(batteryPercent())}%</span>
          </div>
        )}
      </div>
    </div>
  );
}

render(() => <App />, document.getElementById('root'));
