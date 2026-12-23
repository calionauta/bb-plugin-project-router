---
name: project-router
description: Pick a new BB thread's project from its prompt with the configured System One decision model — dry-run, inspect the criteria the model sees, or test the endpoint.
---

# Project Router

The `project-router` plugin fills the New thread composer's project picker from the prompt when its folder-search toggle in the composer is on (or `autoPick` makes it start on), when the composer has no real project selected (Personal/“Don’t work in a project” counts as none) or, with `routeSelectedProject` on (default), when BB preselected the last used project. A confident pick can replace that preset, while a project you pick yourself stays authoritative and skips the decision model; turning `routeSelectedProject` off makes a previously selected project skip it. An automatically picked project is provisional: editing the prompt rechecks it, and an unsure/error recheck returns the picker to the preselected project (or no project) instead of keeping a stale pick. While waiting for the typing pause the toggle ring fills, then spins while the decision model is asked; sending is never blocked. The composer card shows the waiting/asking states, and the toggle tooltip separates its own state/action from a **Now** block for the active wait or request. At or above the threshold the pick is applied automatically and the card offers **Change project…** and **Clear project**.

## Commands

- `bb project-router route "<prompt>" [--json]` — dry-run the decision; changes nothing. Prints pick, confidence vs threshold, all probabilities and latency.
- `bb project-router catalog [--json]` — the project options and descriptions the model sees (README summary, recent thread titles, paths, git remotes); with `suggestLocalRepos` on it also lists non-project local repos (no paths sent to the model).
- `bb project-router check` — probe the configured endpoint, model and API key; prints latency or a typed error.

## Settings

Settings → Project Router is a tabbed form like Orchestrate's: **General** holds the switches and timing fields, and **Decision model** holds the connection status, endpoint, model, key, test button, threshold, debounce, routing throttle and extra instructions. Save and reset apply from the page; settings live in plugin storage (`config:v1`) and the API key is a mode-0600 file in the plugin's stored files folder.

- `baseUrl` (`{baseUrl}/systemone` System One endpoint), `model`, `apiKey` (secret, never returned to the UI)
- `threshold` (confidence that sets the picker automatically, default 0.8), `debounceMs` (typing pause before routing starts, default 3000, 150–5000), `throttleMs` (minimum ms between decision calls while a prompt changes, default 15000, 3000–120000)
- `autoPick` (toggle starts on), `routeSelectedProject` (also route when a project is already selected, default on; a confident pick may replace the preselected project, a manual pick stays), `includePersonal` (offer "Don't work in a project"), `suggestLocalRepos` (also consider recent non-project git repos, default on), `projectInstructions`
