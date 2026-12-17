## What you get

A card above the New thread composer names the project the prompt belongs to, shows the model's confidence, and sets the picker before you send; you still send the thread yourself.

- A confident pick sets the picker while you type; a project you chose yourself is never overwritten (the card offers **Use** for the suggested one).
- When the model is unsure, it shows its two closest projects with percentages.
- While a pick is being decided, Enter and the send button wait for it.
- When the model is unset or failing, the card says why and links to the settings.

## How it works

The plugin describes each project to a TypeSafe System One decision model: name, README start, five recent thread titles, folder and git remote. Summaries are cached for ten minutes. The model returns a project and a confidence score; at or above the threshold the picker is set, below it the card offers the top picks.

## Requirements

- A TypeSafe System One endpoint and an API key. The default is https://api.typesafe.ai/v1 with model `jev-latest`; any gateway that speaks the same API works. Endpoint, model and key live in Settings → Project Router.
- A metered endpoint needs its own account and may cost money; the plugin is free. Each decision sends your prompt and the project summaries above to that endpoint.
- The API key is stored as a BB plugin secret, not in the database or the UI.

## Settings and checks

Settings → Project Router holds the endpoint, model, key, threshold, and switches for auto-run, hold-send and offering "Don't work in a project". It shows reachability and has a **Test decision model** button. `bb project-router catalog` prints what the model sees; `bb project-router route "<prompt>"` dry-runs a pick.

Source: https://github.com/calionauta/bb-plugin-project-router
