# Project Router

A BB plugin that picks the project for a new thread from the prompt you are typing. A card above the New thread composer shows the choice and its confidence, and the project picker is set before you send. The plugin never sends the thread for you: you still press Enter.

## Install

```sh
bb plugin install https://github.com/calionauta/bb-plugin-project-router
```

Then open Settings → Project Router and set the decision endpoint, model and API key.

## Requirements

- BB 0.52 or later.
- A TypeSafe System One endpoint and an API key. The default is `https://api.typesafe.ai/v1` with model `jev-latest`; any gateway that speaks the same API works.

## Setup

| Setting | Default | Meaning |
| --- | --- | --- |
| `baseUrl` | `https://api.typesafe.ai/v1` | Any endpoint that speaks TypeSafe's System One API, including your own gateway; the plugin POSTs to `{baseUrl}/systemone`. |
| `model` | `jev-latest` | Decision model id. |
| `apiKey` | — | Bearer key. Stored as a mode-0600 file in the plugin's stored files folder, never in `bb.db` and never sent to the UI. |
| `threshold` | `0.8` | Confidence needed to set the project picker automatically; below it the top two projects (and up to two local repos) are offered as buttons. |
| `debounceMs` | `3000` | Pause after you stop typing before checking the composer prompt (`150`–`5000` ms). Same default as Orchestrate's decision model. |
| `throttleMs` | `15000` | Minimum time between decision model calls while a prompt changes (`3000`–`120000` ms); the typing pause still applies, and the ring fills over the longer wait. |
| `autoPick` | `false` | The composer's toggle starts on, so routing runs without clicking the folder-search icon. |
| `routeSelectedProject` | `true` | Also route when the composer already has a project selected (BB opens New thread with the last used one). A confident pick can replace that preselected project; a project you pick yourself is never overwritten. Turn off to skip routing when the composer already had a project selected. |
| `includePersonal` | `true` | Offer “Personal” (Don't work in a project) as a choice. |
| `suggestLocalRepos` | `true` | Also consider recent git repos on this machine that aren't BB projects yet. Their name, remote and a short README excerpt go to the decision endpoint; the file path stays local. Never creates a project without a click. |
| `projectInstructions` | `""` | Extra sentences appended to the routing instructions. |

The plugin settings page is a custom tabbed form like Orchestrate's: **General** for switches and **Decision model** for the connection status, endpoint, model, key, threshold, debounce, routing throttle and extra instructions. Save and reset from there.

## Use

- **Toggle**: the folder-search icon in the New thread composer's action row. While a draft waits for the typing pause a ring around it fills; it then spins while the decision model is being asked, and the same state shows in the card above the composer. Its tooltip separates the toggle state/action from a **Now** block for the active wait or in-flight request; it is disabled with an explanation when the decision model is not set up. With `autoPick` on, it starts on.
- **As you type**: the router runs when the composer has no real project selected (“Don’t work in a project”/Personal counts as no project), and with `routeSelectedProject` on (default) also when the composer starts with a project preselected (BB opens New thread with the last used project selected). A composer opened from inside a project preselects it too; turn the setting off to skip the decision model for a project that was already selected (the toggle tooltip says so). A project you change the picker to yourself stays authoritative, so editing the prompt does not route again. The card above the composer first says *Waiting for a typing pause…* (or *Waiting for the routing throttle…* while the `throttleMs` cooldown runs), then *Asking the decision model which project fits…* with a spinner. Sending is never blocked; you can submit at any time. At or above the threshold the picker is set automatically and the card says *Project set to <project>* with *Selected automatically · <confidence> ≥ <threshold> threshold · <latency>* and **Change project…** / **Clear project** actions. Changing the picker yourself (or clicking **Clear project**) dismisses the card while the prompt stays the same. A project the router picked automatically stays provisional: editing the prompt rechecks it, and if the new decision is unsure or the call fails the picker returns to the preselected project (or no project when there was none) instead of keeping a stale pick. If the composer refuses the pick, the card falls back to *Looks like <project>* + **Use <project>**. Below the threshold it says *Not sure which project* and offers the top two projects as **Use …** buttons with percentage badges.
- **Repos not in BB yet** (with `suggestLocalRepos` on by default; turn it off in Settings): when a prompt matches a recent git repo on the thread's machine that isn't a project, the card shows it with a **GitHub** badge and icon (when the remote is GitHub) and **Not in bb yet**. A candidate repo is never applied automatically: clicking **Add <repo> as a project…** opens an inline name field and **Create project & use**, which creates the project for that folder and sets the picker (retrying until the composer has the new project). At most two local candidates appear in the *Not sure* card.

![Project Router suggesting notes-vault, a GitHub repo not in BB yet](screenshots/local-repo.png)
- **Failures**: the card explains what broke in plain words (e.g. *The decision endpoint rejected the API key*) with a hint, the technical message, **Retry** and, when it helps, **Open settings**.
- **Not set up**: a setup card links straight to the plugin settings page.

## What the model sees

Each project becomes one choice criterion built from cached project signals (rebuilt at most every 10 minutes):

- project name, default source folder path and git remote;
- the first ~260 readable characters of its `README.md` (markdown, badges, links and code blocks stripped);
- the titles of its 5 most recently updated threads;
- `Personal` is described as "no project fits the prompt" when `includePersonal` is on.

When `suggestLocalRepos` is on, recent git repos discovered on the thread's machine that are not projects are added as choices too: repo name, git remote and the first ~260 characters of its `README.md`. The machine is the composer's selected environment, else the selected project's host, else the first active host. The absolute file path is never sent to the model; it only appears locally in the confirm card. Discovery and READMEs are cached per host for 10 minutes and dropped after a project is created from that host; a failed scan just leaves normal project routing working.

Each decision sends your prompt and these summaries to the endpoint you configured. `bb project-router catalog` prints exactly what the model is given, so you can tune the signal.

## Validate

```sh
bb project-router route "fix parse_duration in the gogogo endpoint"   # dry run, changes nothing
bb project-router route --json "write release notes"
bb project-router catalog                                            # what the model is shown
bb project-router check                                              # probe endpoint + key
bb project-router catalog --json | jq -r '.[] | "\(.label): \(.description[0:90])"'
```
