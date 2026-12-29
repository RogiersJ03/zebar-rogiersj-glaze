# zebar-rogiersj-glaze

A top bar for [Zebar](https://github.com/glzr-io/zebar) and
[GlazeWM](https://github.com/glzr-io/glazewm), with media and audio controls, GitHub
notifications and Actions, Azure DevOps, health checks and a calendar.

![The bar with the media popup open](https://raw.githubusercontent.com/RogiersJ03/zebar-rogiersj-glaze/main/resources/preview-1-overview.png)

- **Clock**: click it to open the calendar.
- **GitHub**: click the icon to see your notifications and the progress of GitHub Actions.
- **Azure DevOps**: click the icon to see your pull requests, work items and pipelines.
- **Health checks**: click the heart to see whether your websites and services work.
- **Music**: click the icon to control media and audio.
- **Battery**: changes color below 20%.
- **Network**: changes color when there is [no internet](#internet-connection). On a bar
  narrower than 1530px, the network speed is only in the tooltip of the icon.

What the bar shows, and how often it refreshes, is in [one settings file](#settings).

### Only tested on Windows

This pack is made for Windows, macOS and Linux, but **only Windows is tested**:

- **Marketplace version**: only has the helper for Windows.
- **macOS**: the code has never been run.
- **Linux**: media and audio aren't built yet, and the rest has never been run.

See [Platform support](#platform-support) for the details.

## Install

You need [Zebar](https://github.com/glzr-io/zebar) 3.3.1 or later. GlazeWM is optional: without
it, the bar hides the workspaces and the tiling direction.

1. Click the tray icon of Zebar, open the marketplace, and install `zebar-rogiersj-glaze`.
2. In the menu of the tray icon, choose Widget packs > `zebar-rogiersj-glaze` > `topbar` >
   Run on startup.
3. In the `config.yaml` of GlazeWM, set `top` of `outer_gap` to the gap that you want below the bar,
   like `5px`.

The icons for GitHub, Azure DevOps and the health checks need some setup, which their popups
ask for. You can hide the ones that you don't use in the [settings](#settings).

### Space for the bar

On Windows, Zebar reserves the 40px of the bar, so that no window covers it, with or without
GlazeWM. The gap of GlazeWM is added to that. This is `dockToEdge` in `zpack.json`.

**Known issue:** windows can end up behind the bar after "Empty cache & reload configs" in the
menu of Zebar's tray icon. To fix it, **quit Zebar and start it again**. It doesn't happen
without the system tray: set `bar.show.systemTray` to `false` in the [settings](#settings) and
restart Zebar, if you don't need those icons.

We are aware of this. It is a bug in Zebar (seen in 3.3.1), not in this pack. To show the
system tray, Zebar puts a hidden window of its own in front of the taskbar of Windows. A bar
that opens after that can't reserve space, although Windows says that it worked. See Zebar
issues [#168](https://github.com/glzr-io/zebar/issues/168), about windows that overlap the bar,
and [#301](https://github.com/glzr-io/zebar/issues/301), about that hidden window.

Zebar can't do this on macOS and Linux. On macOS, set `top` of `outer_gap` to `45px` instead.

## Build from source

Clone this repository into a folder in `~/.glzr/zebar`. Zebar loads the built SolidJS bar from
`dist/topbar.html`. After editing the source, run `pnpm install` and `pnpm build`
with Node.js 20.19+ or 22.12+, then reopen the bar in Zebar. After a change to
`zpack.json`, quit Zebar and start it again.

`pnpm build` also builds the helper, for the system that you run it on. That needs
[Rust](https://rustup.rs), and `libssl-dev` and `pkg-config` on Linux. The built files
aren't in git, so **run `pnpm build` once after cloning**. `pnpm build:helper` only builds the helper.

### Release a new version

Work happens on `development`, and `main` has what is released. GitHub Actions builds and
tests every push to `development` and every pull request.

1. On `development`, raise the version in `zpack.json`, `package.json` and
   `helper/Cargo.toml`. Then run `cargo update --workspace --manifest-path helper/Cargo.toml`,
   which puts it in `helper/Cargo.lock` too.
2. Make a pull request to `main`. Its check fails if that version is already released.
3. Merge it. That publishes the pack to the Zebar marketplace, and makes a GitHub release
   with the tag `v<version>`.

This needs a token from [glzr.io/api-token](https://glzr.io/api-token), in a secret of the
repository with the name `ZEBAR_PUBLISH_TOKEN`.

## How it works

- **The widgets** (`src/`) are web pages made with SolidJS. Zebar gives them the date, CPU,
  memory, battery, network traffic, system tray and GlazeWM workspaces.
- **The helper** (`helper/`) is a Rust program for everything that a web page can't do or
  shouldn't know, like the tokens. It does media and audio, the internet check, GitHub,
  Azure DevOps, the health checks, and opening links.

### One helper

One helper runs as long as the bar is open. The bars on all monitors and all popups share
it, so everything is only fetched once, and nothing has to start when you click.

- `helper.js` connects the windows. The first window starts the helper and passes the
  messages on to the others. When that window closes, another one takes over with a new
  helper. After a crash, it starts again by itself after 2 seconds, or later if it keeps
  crashing.
- The widgets send one JSON request per line, like
  `{"id":"1","call":{"github":{"action":"unread"}}}`. The helper prints one JSON message
  per line: a reply with the same id, or something that changed.
- Every request has its own thread, so a slow website never holds up the volume buttons.
- It stops when its input closes, or when it hears nothing for 150 seconds. The widgets
  send a ping every 30 seconds. This is needed because Zebar 3.3.1 leaves the processes of
  a closed widget running ([zebar#318](https://github.com/glzr-io/zebar/pull/318)).
- `zpack.json` only allows the widgets to start this one program, without arguments.

Every part has its own file in `helper/src`: `github.rs`, `github_actions.rs`, `azure_devops.rs`,
`pipelines.rs`, `health.rs`,
`internet.rs`, `config.rs`, `open.rs`, and one for the media and audio of each system. To
add a part, make a file with an `Action` and a `run`, and add it to `Call` and `run` in
`main.rs`. Then call it from a widget with `callHelper`.

`cargo test --manifest-path helper/Cargo.toml` runs the tests.

### Icons

The icons come from a [Nerd Font](https://www.nerdfonts.com/cheat-sheet) of 1.2 MB. The
build (`icons.js`) looks for the icon names in `src/`, and puts only those icons in the
CSS, which takes a few kB. To use another icon, just write its full name in the source, like
`nf-md-music_note`. The build stops if the font doesn't have it. Don't put a name together
from parts, because the build can't find it then.

### Styling

The widgets are styled with [Tailwind CSS 4](https://tailwindcss.com/docs), with the classes
in the `.jsx` files. The build turns them into one small CSS file, so nothing is compiled
when the bar starts.

- `styles.css` has the colors for light and dark mode, the text sizes, and the few things
  that Tailwind has no classes for, like the volume sliders. Only the colors and text sizes
  in this file exist: `text-muted` works, `text-red-500` doesn't.
- `ui-styles.js` has the classes that the popups share, like those of a button. The bar
  only uses its focus ring.
- Write class names in full. Tailwind can't find a name that is put together from parts.
- Tailwind is imported without CSS layers. Zebar adds its own `normalize.css` to every page
  without a layer, and that would win from everything that is in one.

### Why there is no SSG

Static site generation (SSG) puts the HTML in the page when building, so that a browser can
show it before the JavaScript runs. That doesn't help here: the pages are already on this
PC, the JavaScript is done after about 0.1 second, and almost everything in the bar is only
known while it runs, like the time, workspaces and volume. It would show an empty bar
slightly sooner, for a more complicated build and two versions of the page that must match.
Most of the startup time is Windows, GlazeWM, and Zebar opening its browser engine.

## Settings

All settings are in one file, `~/.config/zebar/zebar-rogiersj-glaze.json`. On Windows, `~` is
`%USERPROFILE%`. The helper creates it with all the defaults. "Edit JSON" in the popup of
the health checks opens it.

Changes apply within about a second, without a restart. If there is a mistake in the file,
the bar shows a red warning icon that says what is wrong, and keeps using the last settings
that worked. Click the icon to open the file. A setting that you leave out has its default.

| Setting | Default | What it does |
| --- | --- | --- |
| `bar.dateFormat` | `"EEE d MMM t"` | [Format](https://moment.github.io/luxon/#/formatting?id=table-of-tokens) of the date and time |
| `bar.highCpuPercent` | `85` | The CPU usage turns red above this |
| `bar.show.…` | `true` | Shows or hides a part: `logo`, `tilingDirection`, `workspaces`, `systemTray`, `media`, `clock`, `github`, `azureDevops`, `health`, `memory`, `cpu`, `network` and `battery` |
| `popups.itemsPerPage` | `8` | Items per page in the GitHub and Azure DevOps popups, at most 50 |
| `github.intervalSeconds` | `60` | Time between two refreshes, at least 10 |
| `github.repositories` | `[]` | The repositories to show [GitHub Actions](#github-actions) of, like `"owner/name"`. The popup changes this list too |
| `github.tokenOwners` | `[]` | The users and organizations that have a token for GitHub Actions. The popup keeps this list |
| `azureDevops.intervalSeconds` | `120` | Time between two refreshes, at least 10 |
| `azureDevops.organizations` | `[]` | The names of your [organizations](#add-an-organization). The popup changes this list too |
| `azureDevops.pipelines` | `[]` | The [pipelines](#pipelines) to show the runs of. The popup changes this list too |
| `network.intervalSeconds` | `1` | Time between two measurements of the network speed |
| `internet.intervalSeconds` | `15` | Time between two [internet checks](#internet-connection), at least 2 |
| `internet.offlineIntervalSeconds` | `5` | The same while there is no internet, at least 2 |
| `health.intervalSeconds` | `60` | Time between two rounds of [health checks](#health-checks), at least 10 |
| `health.timeoutSeconds` | `10` | How long a health check waits for an answer, at most 300 |
| `health.checks` | `[]` | The [health checks](#health-checks) |

`config.schema.json` defines all of this, for the helper, the widgets and your editor. The
`$schema` line in the settings file lets editors like VS Code suggest and explain settings.
Comments aren't supported.

The tokens for GitHub and Azure DevOps aren't in this file, but in the
[password store](#tokens) of your system, so you can share or back up your settings safely.

## Tokens

The helper keeps the tokens in the password store of the system, with the
[`keyring`](https://crates.io/crates/keyring) library (`helper/src/secrets.rs`):

| System | Password store | To see or remove them |
| --- | --- | --- |
| Windows | Credential Manager | Control Panel > Credential Manager > Windows Credentials > Generic Credentials |
| macOS | Keychain | Keychain Access |
| Linux | The keyring: GNOME Keyring, KWallet, or another one with the Secret Service API | Seahorse or KWalletManager |

Look for `zebar-rogiersj-glaze`. The accounts are `github` for notifications, `github-actions-` with the
owner of the repositories, and `azure-devops-` with the name of the organization. Programs that run under your account may be able to read the tokens, so give
them only the permissions below and an expiration date.

Without a password store, for example on Linux without a keyring, tokens can't be saved. The
helper never saves them in a file instead. macOS may ask for permission again after building
the helper, because it isn't signed.

## Platform support

> **Important:** the bar has only been tested on **Windows**. The code for macOS and Linux is there,
> except for media and audio on Linux, but nobody has run it yet. A build only has the helper
> for the system that it was made on, so on macOS and Linux you have to
> [build it yourself](#build-from-source).

| Media and audio | Windows | macOS | Linux |
| --- | --- | --- | --- |
| Status | Works | **Written, but never run: needs to be tested** | Not built yet, see [Linux](#linux) |
| See and control media | Every app | Only the app that is "now playing" | Possible for every app |
| Outputs: volume, mute, default | Yes | Yes, if the output supports it | Possible |
| Apps: volume, mute, output | Yes | No, see [macOS](#macos) | Possible |

**To do, super high priority: macOS and Linux support**

- [ ] Test GitHub, Azure DevOps, the health checks and opening links on macOS and Linux.
- [ ] Test saving the [tokens](#tokens) on macOS and Linux. `cargo test` tries the real
      password store.
- [ ] Test the whole bar on macOS and Linux.
- [ ] Test media and audio on macOS, with the [checklist](#macos).
- [ ] Test the internet check on macOS and Linux. It uses the same code on every system.
- [ ] Add media and audio to the helper for Linux, once Zebar works there.

GlazeWM runs on Windows and macOS. Zebar's own `media`, `audio` and `systray`
providers only exist on Windows, which is why the helper has its own.

## Internet connection

The network icon becomes a red crossed-out globe when you are connected to a network,
but can't reach the internet. Its tooltip says so too, and whether something else
answered, which is usually a network that asks you to sign in.

The helper checks this for the bar (`helper/src/internet.rs`), on every system. It
requests <http://www.msftconnecttest.com/connecttest.txt>, the page that Windows itself
uses, and <http://cp.cloudflare.com/generate_204> if that fails. By default, it does so
every 15 seconds, or 5 seconds while there is no internet, so it can take up to about
25 seconds to notice an outage. You can change both in the [settings](#settings). On
Windows, it also checks again as soon as Windows notices a change.

What Windows reports isn't used as the answer: it can miss an outage behind the router,
and can say that there is no internet for a while after connecting.

Things that it doesn't notice, or gets wrong:

- An outage that is shorter than the time between two checks.
- A site or service that is down while the rest works. Add a [health check](#health-checks).
- Slow or unstable internet, as long as a check gets its answer within 5 seconds.
- HTTPS that is blocked while HTTP works, or a VPN that only breaks some addresses.
- A sign-in page that lets these two test pages through.
- IPv4 or IPv6 that is broken while the other works.
- A network that only allows internet through a proxy, or that blocks both pages, is
  shown as having no internet.
- Without the helper, the icon only shows whether there is a network.

## Media and audio

The music icon shows what is playing. Click it to open the popup, use the button next
to it to play or pause, or scroll over it to change the volume of the default output.
"Hide title in bar" in the popup leaves only the icons. The popup is as high as its content.
How many apps and outputs it shows at once is set at the top of `src/media.jsx`.

- **Media** has the controls of everything that is playing: previous, play or pause,
  next, and the position. A control that the app doesn't support is disabled.
- **Apps** has the volume of every app that uses audio, and the output it plays to.
  All tabs and web apps of a browser share one row, because they share their audio.
  Some older apps only move to another output when they start a new sound.
- **Outputs** has the volume of every output. "Set default" also moves the apps that
  use "System default".

### How media and audio work

[The helper](#one-helper) tells the bar and the popup when something changes.
`helper/src/main.rs` defines the messages and has the part that every system shares. Each
system only adds a `Backend`: `windows.rs` or `macos.rs`.

Windows has no documented way to choose the default output or the output of an app. The
helper uses the same internal interfaces as the settings of Windows, like
[EarTrumpet](https://github.com/File-New-Project/EarTrumpet) does. A Windows update can
break that. It needs Windows 10 21H2 or later.

### macOS

> **Warning: this needs to be tested.** The macOS code compiles, but nobody has run it yet.

1. Install Zebar and GlazeWM 3.10 or later:
   `brew install --cask glzr-io/tap/glazewm glzr-io/tap/zebar`.
2. Install [media-control](https://github.com/ungive/media-control):
   `brew install media-control`. Apple blocks other apps from reading what is playing
   since macOS 15.4, and this works around it. Without it, only the outputs are shown.
3. Install Rust and Node.js, and run `pnpm install` and `pnpm build` on the Mac.

To test:

- [ ] The bar starts the helper: the music icon shows the current track.
- [ ] The popup opens. Zebar 3.3.1 can crash when a `top_most` widget opens another
      way than at startup ([zebar#317](https://github.com/glzr-io/zebar/pull/317)).
- [ ] The first click on the bar works, instead of only focusing it
      ([zebar#315](https://github.com/glzr-io/zebar/pull/315)).
- [ ] Previous, play, pause, next, the position and the album art.
- [ ] The name of the app, instead of an id like `com.spotify.client`.
- [ ] Volume, mute and default of every output, and a monitor without volume control.
- [ ] Only one `bar-helper` runs, also with a popup open, and no `bar-helper` or
      `media-control` after quitting Zebar: `pgrep -fl "bar-helper|media-control"`.

The volume and output of each app are possible too, but a project of their own: macOS
has no setting for it, so the helper would have to capture the audio of each app and
play it again. [FineTune](https://github.com/ronitsingh10/FineTune) does this without a
driver, on macOS 15 and later: it creates a muted tap (`CATapDescription` with
`mutedWhenTapped`, `AudioHardwareCreateProcessTap`), and plays that to an aggregate
device. It needs the "Screen & System Audio Recording" permission.

### Linux

**Media and audio aren't built, because Zebar 3.3.1 itself doesn't work well enough
there.** The rest of the helper has code for Linux, but nobody has run it yet. Widgets aren't allowed to use providers: `listen_provider not allowed`
([zebar#311](https://github.com/glzr-io/zebar/issues/311)). The shell commands that start
the helper have the same problem. [zebar#312](https://github.com/glzr-io/zebar/pull/312)
fixes both. Check that it is released, or build Zebar with it. That fix doesn't list
`start_widget` for widgets, so opening the popups may need `allow-start-widget` and
`allow-start-widget-preset` in `packages/desktop/capabilities/widget.json` too.

Everything that works on Windows should be possible:

| Need | Use |
| --- | --- |
| List media | Names on the D-Bus session bus that start with `org.mpris.MediaPlayer2.` ([MPRIS](https://specifications.freedesktop.org/mpris-spec/latest/)) |
| Control media | `PlayPause`, `Next`, `Previous` and `SetPosition` of `org.mpris.MediaPlayer2.Player` |
| Title, artist, art, duration | `Metadata`: `xesam:title`, `xesam:artist` (a list), `mpris:artUrl`, `mpris:length` (microseconds) |
| What is allowed | `CanPlay`, `CanPause`, `CanGoNext`, `CanGoPrevious`, `CanSeek` |
| Media changes | The signals `PropertiesChanged`, `Seeked` and `NameOwnerChanged` |
| Outputs | PulseAudio sinks |
| Apps | PulseAudio sink inputs, grouped by `application.process.binary` or `application.name` |
| Volume, mute, output, default | `set-sink-input-volume`, `set-sink-input-mute`, `move-sink-input`, `set-sink-volume`, `set-sink-mute` and `set-default-sink` |
| Audio changes | `subscribe` |

PipeWire supports all of these PulseAudio commands through `pipewire-pulse`, so one
version covers both. Useful crates are [`mpris`](https://crates.io/crates/mpris) or
`zbus`, and [`libpulse-binding`](https://crates.io/crates/libpulse-binding). Running
`pactl -f json list sink-inputs` works as a simpler start.

Steps:

1. Fill in the `Backend` in `helper/src/linux.rs`: `new`, `state`, `take_art` and `run`,
   like in `windows.rs`.
2. Add its crates to `helper/Cargo.toml` under
   `[target.'cfg(target_os = "linux")'.dependencies]`.
3. The bar and the popup need no changes. They already start `bin/bar-helper` with
   `sh` on anything but Windows, and `zpack.json` allows that.

Things to know:

- `Position` never sends a change. Read it with the other properties, and report it with
  the current time as `updated_at`. `Seeked` tells when it jumps.
- `SetPosition` needs the `mpris:trackid` of the current track, and is ignored otherwise.
- `mpris:artUrl` is often a `file://` path that the popup can't open. Read the file and
  send it as a `data:` URL, like `windows.rs` does.
- PulseAudio has no "follow the default output" for an app. After `move-sink-input`,
  PulseAudio remembers that output. For "System default", move the app to the default
  sink; `output` can be none when it is on that sink.
- Sink inputs only exist while an app plays or has paused, and get a new number each
  time. Use the name of the app as the id.
- An MPRIS player and a sink input have no shared id. The popup keeps media and apps
  apart, so nothing has to be matched.
- The helper can be tested without Zebar: run `bin/bar-helper` in a terminal, and type
  requests like `{"call":{"media":{"type":"outputVolume","id":"…","volume":50}}}`.
- GlazeWM doesn't run on Linux, and Zebar has no system tray there. The bar hides both.
  [zebar#313](https://github.com/glzr-io/zebar/pull/313) adds workspaces for Sway.

## GitHub notifications

The GitHub icon shows your unread count, refreshed every minute by default. Click it to
browse unread or all notifications, or to refresh them right away. Click a
notification to open it on GitHub. This needs a GitHub token.

### Create the token

1. Open <https://github.com/settings/tokens/new?scopes=notifications&description=zebar-github-notifications-only>.
   To get there by hand: Settings > Developer settings > Personal access tokens >
   Tokens (classic) > Generate new token (classic).
2. Pick an expiration date.
3. Select only the `notifications` scope. Don't add `repo`: it gives write access
   to your code, and the widget doesn't need it.
4. Generate the token and copy it. GitHub shows it only once.

It must be a **classic** token. The notifications API doesn't accept fine-grained
tokens. If your organization uses SAML single sign-on, also choose
"Configure SSO" next to the token and authorize that organization.

### Store the token

Click the GitHub icon in the bar. Without a token, the popup asks for one: paste it
and click Save. "Create token" there opens the page from step 1.

The token is saved in the [password store](#tokens) of your system.

If the token expires or is rejected, the icon shows a `!` and the popup asks for a
new one. To remove the token, delete it there and revoke it on GitHub.

## GitHub Actions

The "Actions" tab of the GitHub popup shows the latest workflow runs of the repositories that
you choose. What still runs comes first, with its current step and how long it has been
running. Finished runs show how long they took. Click a run to open it on GitHub.

While something runs, a small circle spins on the corner of the GitHub icon in the bar. A red mark
there means that a workflow failed. It disappears when you open the tab.

### Add an account

**Private repositories need a second token**, next to the one for notifications. GitHub has no
token that can do both safely: the notifications API only accepts classic tokens, and those
can't be read-only for Actions. For public repositories, the first token is enough.

Open the "Actions" tab and click "Manage" > "Accounts". This works like the organizations of
[Azure DevOps](#azure-devops): every user or organization has its own token.

1. Enter the name of the user or organization that owns the repositories. For your own, you can
   leave it empty.
2. Click "Create token". This opens <https://github.com/settings/personal-access-tokens/new>
   with most of it filled in. To get there by hand: Settings > Developer settings > Personal
   access tokens > Fine-grained tokens.
3. Check that "Resource owner" is the owner of the repositories, and pick an expiration date.
4. Under "Repository access", choose "All repositories", or only the ones that you want to see.
5. Under "Permissions", the only ones should be **Actions** and Metadata, both **Read-only**.
   GitHub adds Metadata by itself.
6. Generate the token, paste it in the popup and click Save.

One token works for all repositories of that account, but not for another account. An
organization may have to approve the token first.

Click "New token" next to an account to replace its token, for example when it has expired. Click
the × to remove it from the password store, and revoke it on GitHub too.

### Add a repository

Click "Manage" > "Repositories". Click "Add" next to one of your repositories, or enter another
one, like `owner/name`. The list has the 100 of each account that were last pushed to.

If a token is missing, expired or has no access to Actions, the tab says so for that repository,
with a "Fix" button, and the icon in the bar shows a `!`. The other repositories keep working.

### Limits of the Actions tab

- It shows the last 20 runs of each repository.
- There is no percentage, because GitHub doesn't tell how long a step takes, and may leave out
  jobs that wait for others.
- It refreshes as often as the notifications, and every 15 seconds while something runs. With
  many repositories it does so less often, to stay within the 5000 requests per hour of GitHub.

## Azure DevOps

The Azure DevOps icon shows how many pull requests wait for your vote, plus how many
approvals wait for you, in all your organizations. It is refreshed every 2 minutes by
default. Click it to browse, and pick one organization or all of them:

- **Reviews**: pull requests that have you as a reviewer.
- **My PRs**: pull requests that you created.
- **Work items**: everything that is assigned to you, last changed first.
- **Pipelines**: the [runs of pipelines](#pipelines) that you choose, and "Approvals": the YAML
  pipelines and classic releases that need your approval.

"All" also shows what is completed, closed or already approved. Azure DevOps has no
notifications API, so there is no read or unread.

### Add an organization

Each organization needs its own token. Click the icon, or choose "Manage
organizations…" in the list of organizations.

1. Enter the name of the organization, and click "Create token". To get there by hand:
   User settings > Personal access tokens > New Token.
2. Pick an expiration date, and choose "Custom defined" scopes. Select only **Read** for:
   - Code
   - Work Items
   - Project and Team
   - Build and Release, only if you want to see pipelines and approvals
3. Create the token, paste it in the popup and click Save. The token is tested first.

The tokens are saved in the [password store](#tokens) of your system, and the names of the
organizations in the [settings](#settings). If a token expires, the icon shows a `!`; the
other organizations keep working. After removing an organization, also revoke its token in
Azure DevOps.

### Pipelines

"Pipelines" > "Runs" works like the [Actions tab](#github-actions) of GitHub. What still runs
comes first, with its current step and how long it has been running. Click a run to open it.

To choose the pipelines, click "Manage", and "Add" next to the ones that you want to see. The
search looks at the names of the pipelines and their projects. There is no second token: the one
of the organization works, if it has **Read** for Build.

While something runs, a small circle spins on the corner of the Azure DevOps icon in the bar. A
red mark there means that a pipeline failed. It disappears when you open "Runs".

### Limits

- Pull requests that only have your team as a reviewer may be missing, and so may
  approvals of YAML pipelines that are assigned to a group.
- "Active" work items leaves out the states Closed, Done, Completed, Inactive and Removed.
  Finished states with another name are still shown.
- At most 1000 work items per organization are listed.
- "Runs" shows the last 20 runs of each pipeline. It refreshes every 15 seconds while something
  runs. Classic releases are only in "Approvals".
- Only Azure DevOps Services (`dev.azure.com`) is supported, not Azure DevOps Server.

## Health checks

The heart icon shows how many of your web apps and services are unhealthy, and
no badge when everything is fine. Click it to see every check, or to add, edit and
remove them.

The checks are under `health` in the [settings file](#settings). You can edit them by hand;
"Edit JSON" in the popup opens the file. The popup only changes the checks, and leaves the
other settings alone.

```json
{
  "health": {
    "intervalSeconds": 60,
    "timeoutSeconds": 10,
    "checks": [
      { "name": "Website", "url": "https://example.com" },
      { "name": "Private API", "url": "https://api.example.com", "expectedStatus": 401 },
      { "name": "Postgres", "url": "tcp://localhost:5432" }
    ]
  }
}
```

- `http://` and `https://` checks pass on any 2xx status, after following redirects.
  Set `expectedStatus` to a status, or a list like `[200, 401]`, to expect something else.
- `tcp://host:port` checks pass when something accepts the connection.
- `intervalSeconds` is at least 10.

Health checks, GitHub and Azure DevOps quickly fall back to IPv4 on networks where IPv6
doesn't work. They use the proxy that is set in the system, or in the `HTTPS_PROXY`
environment variable.

Without a connection, checks that get no answer are shown as "Not checked" instead
of unhealthy, and are tried again every few seconds:

- `localhost` is always checked.
- Devices on your local network only need a network, not internet. These are private
  IP addresses, names without a dot like `nas`, and names ending in `.local`, `.lan`,
  `.home`, `.internal` or `.home.arpa`.
- Everything else needs internet.
