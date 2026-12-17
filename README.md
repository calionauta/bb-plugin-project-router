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
| `apiKey` | — | Bearer key. Stored as a BB plugin secret (a mode-0600 file in the plugin's secrets folder, never in `bb.db` and never sent to the UI). |
| `threshold` | `0.8` | Confidence needed to set the project picker automatically; below it the top two projects (and up to two local repos) are offered as buttons. |
| `throttleMs` | `15000` | Minimum time between decision model calls while a prompt changes (`3000`–`120000` ms); the typing pause still applies, and the ring fills over the longer wait. |
| `autoPick` | `false` | The composer's toggle starts on, so routing runs without clicking the folder-search icon. |
| `holdSend` | `true` | While the draft's project is being decided (~1 s), Enter and the send button wait and the send button dims. |
| `includePersonal` | `true` | Offer “Personal” (Don't work in a project) as a choice. |
| `suggestLocalRepos` | `false` | Also consider recent git repos on this machine that aren't BB projects yet. Their name, remote and a short README excerpt go to the decision endpoint; the file path stays local. Never creates a project without a click. |
| `projectInstructions` | `""` | Extra sentences appended to the routing instructions. |

`bb plugin config project-router set <key> <value>` changes the same settings from a shell.

The plugin settings page also has a **Connection** section: Connected / Failing / Not set up / Not tested yet, the age of the last answer or failed attempt, the endpoint, model, whether a key is set, the threshold, the routing throttle, the auto-pick, hold-send and local-repo switches, plus a **Test decision model** button that probes the endpoint and reports latency or a typed error (`setup`, `auth`, `quota`, `timeout`, `network`, `endpoint`, `server`, `response`, `unknown`).

## Use

- **Toggle**: the folder-search icon in the New thread composer's action row. While a draft waits for the typing pause a ring around it fills; it then spins while the decision model is being asked, and the same state shows in the card above the composer. Its tooltip separates the toggle state/action from a **Now** block for the active wait or in-flight request; it is disabled with an explanation when the decision model is not set up. With `autoPick` on, it starts on.
- **As you type**: the card above the composer first says *Waiting for a typing pause…* (or *Waiting for the routing throttle…* while the `throttleMs` cooldown runs; sending waits), then *Asking the decision model which project fits…* with a spinner and a disabled send button explaining the wait. At or above the threshold the picker is set automatically and the card says *Project set to <project>* with *Selected automatically · <confidence> ≥ <threshold> threshold · <latency>* and **Change project…** / **Clear project** actions. Changing the picker yourself (or clicking **Clear project**) dismisses the card while the prompt stays the same; editing the prompt routes again. If the composer refuses the pick, the card falls back to *Looks like <project>* + **Use <project>**. Below the threshold it says *Not sure which project* and offers the top two projects as **Use …** buttons with percentage badges.
- **Repos not in BB yet** (with `suggestLocalRepos` on, in Settings or `bb plugin config project-router set suggestLocalRepos true`): when a prompt matches a recent git repo on the thread's machine that isn't a project, the card shows it with a **GitHub** badge and icon (when the remote is GitHub) and **Not in bb yet**. A candidate repo is never applied automatically: clicking **Add <repo> as a project…** opens an inline name field and **Create project & use**, which creates the project for that folder and sets the picker (retrying until the composer has the new project). At most two local candidates appear in the *Not sure* card.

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
