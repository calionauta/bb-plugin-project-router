## What you get

Project Router fills the New thread composer's project picker from the prompt you are typing, before you send it. A card above the composer shows the pick, how confident the decision model is, and one click to use a suggested project.

- A confident pick sets the project picker while you type.
- A project you chose yourself is never overwritten; the card offers a **Use** button for it instead.
- When the model is unsure, it shows the two most likely projects with percentages to pick from.
- Sending is held briefly while the pick is decided, so a thread is not created in the wrong project.
- If the decision model is missing or failing, the card says so in plain words and links to the plugin settings.

## How it works

The plugin describes every project to a TypeSafe System One decision model: its name, the start of its README, its five most recent thread titles, its folder and its git remote. Those signals are cached for ten minutes. The model answers with one project and a confidence score; the plugin applies it automatically when the score is at least the configured threshold.

## Requirements

- A TypeSafe System One endpoint and an API key. The default endpoint is https://api.typesafe.ai/v1 with model `jev-latest`; any gateway that speaks the same API works, and the endpoint, model and key are set in Settings → Project Router.
- Nothing else: no other plugin and no local service.

## Settings and checks

Settings → Project Router holds the endpoint, model, API key, confidence threshold, and switches for automatic start, holding send and offering "Don't work in a project". The same page shows whether the model is reachable, with a **Test decision model** button. From a shell, `bb project-router catalog` prints what the model sees, and `bb project-router route "<prompt>"` dry-runs a pick.

Source: https://github.com/calionauta/bb-plugin-project-router
