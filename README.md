# Project Router

A BB plugin that fills the New thread composer's project picker from the prompt you are typing. It asks a configurable TypeSafe System One decision model which project the prompt belongs to, shows the pick and its confidence above the composer, and sets the project before you send.

## Install

```sh
bb plugin install https://github.com/calionauta/bb-plugin-project-router
```

Then open Settings → Project Router and set the decision endpoint, model and API key (see below).

## Setup

| Setting | Default | Meaning |
| --- | --- | --- |
| `baseUrl` | `https://api.typesafe.ai/v1` | Any endpoint that speaks TypeSafe's System One API, including your own gateway; the plugin POSTs to `{baseUrl}/systemone`. |
| `model` | `jev-latest` | Decision model id. |
| `apiKey` | — | Bearer key (stored as a secret). |
| `threshold` | `0.8` | Confidence needed to set the project picker automatically; below it the top two picks are offered as **Use …** buttons. |
| `autoPick` | `false` | The composer's toggle starts on, so routing runs without clicking the folder-search icon. |
| `holdSend` | `true` | While the draft's project is being decided (~1 s), Enter and the send button wait and the send button dims. |
| `includePersonal` | `true` | Offer “Personal” (Don't work in a project) as a choice. |
| `projectInstructions` | `""` | Extra sentence appended to the routing instructions. |

`bb plugin config project-router set <key> <value>` changes the same settings from a shell.

The plugin settings page also shows a **Decision model status** section: Connected / Failing / Not set up / Not tested yet, last attempt age, the effective endpoint, model, threshold and switches, and a **Test decision model** button that probes the endpoint and reports latency or a typed error (`auth`, `quota`, `timeout`, `network`, `endpoint`, `server`, `response`, `setup`).

## Use

- **Toggle**: the folder-search icon in the New thread composer's action row (English tooltip says whether it is on or off; disabled with an explanation when the decision model is not set up). With `autoPick` on, it starts on.
- **As you type**: the card above the composer says *Matching your prompt to a project…*, then either *Project set to <project>* (with confidence and latency), *Looks like <project>* + **Use <project>** when you already picked a project (never overwritten), or *Not sure which project* with the top two options as **Use …** buttons with percentage badges.
- **Failures**: the card explains what broke in plain words (e.g. *The decision endpoint rejected the API key*) with a hint, the technical message, **Retry** and, when it helps, **Open settings**.
- **Not set up**: a setup card links straight to the plugin settings page.

## What the model sees

Each project becomes one choice criterion built from cached project signals (rebuilt at most every 10 minutes):

- project name, default source folder path and git remote;
- the first ~260 readable characters of its `README.md` (markdown, badges, links and code blocks stripped);
- the titles of its 5 most recently updated threads;
- `Personal` is described as "no project fits the prompt" when `includePersonal` is on.

`bb project-router catalog` prints exactly what the model is given, so you can tune the signal.

## Validate

```sh
bb project-router route "fix parse_duration in the gogogo endpoint"   # dry run, changes nothing
bb project-router route --json "write release notes"
bb project-router catalog                                            # what the model is shown
bb project-router check                                              # probe endpoint + key
bb project-router catalog --json | jq -r '.[] | "\(.label): \(.description[0:90])"'
```
