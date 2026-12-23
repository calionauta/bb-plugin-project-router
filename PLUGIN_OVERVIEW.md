## What you get

A card above the New thread composer names the project the prompt belongs to, shows the model's confidence, and sets the picker before you send; you still send the thread yourself.

- A confident pick sets the picker automatically while you type; the card shows why it was auto-selected (confidence vs threshold) and offers **Change project…** (opens BB's project picker) and **Clear project** (leaves no project).
- When the model is unsure, it shows its two closest projects with percentages, plus any matching local git repos.
- Optionally suggests recent local git repos that aren't BB projects yet (GitHub icon and Not in bb yet badges); adding one asks for a name and a click, never automatic.
- Runs when the composer has no real project selected (Personal/“Don’t work in a project” counts as none), and by default also when BB preselected the last used project; a confident pick can replace that preset, while a project you pick yourself stays authoritative. Turn `routeSelectedProject` off to skip when the composer already had a project selected. Automatically picked projects are rechecked on prompt edits and fall back to the preselected project (or no project) if no longer supported. Sending is never blocked while a pick is being decided.
- When the model is unset or failing, the card says why and links to the settings.

## How it works

The plugin describes each project to a TypeSafe System One decision model: name, README start, five recent thread titles, folder and git remote. With local repo suggestions enabled it also describes recent non-project git repos by name, remote and README start (never their path). Thread mentions are expanded to the human-visible labels before sending. Summaries are cached for ten minutes. The model returns a project and a confidence score; at or above the threshold the picker is set automatically with Change/Clear actions, below it the card offers the closest projects and local repos.

## Requirements

- A TypeSafe System One endpoint and an API key. The default is https://api.typesafe.ai/v1 with model `jev-latest`; any gateway that speaks the same API works. Endpoint, model and key live in Settings → Project Router.
- A metered endpoint needs its own account and may cost money; the plugin is free. Each decision sends your prompt and the project summaries above to that endpoint.
- The API key is stored as a mode-0600 file in the plugin's stored files folder, never in the database or sent to the UI.

## Settings and checks

Settings → Project Router is a tabbed form like Orchestrate's: **General** for switches and timing (typing debounce, routing throttle, local repo suggestions), and **Decision model** for connection status, endpoint, model, key, threshold and extra instructions, with a **Test decision model** button and reset. `bb project-router catalog` prints what the model sees; `bb project-router route "<prompt>"` dry-runs a pick.

Source: https://github.com/calionauta/bb-plugin-project-router
