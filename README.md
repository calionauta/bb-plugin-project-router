# Project Router

A small BB plugin that asks a decision model which project a new thread's prompt belongs to, and fills the New thread composer's project picker for you.

## Settings

Settings → Installed plugins → Project Router, or `bb plugin config project-router set <key> <value>`:

| Setting | Default | Meaning |
| --- | --- | --- |
| `baseUrl` | `http://100.67.23.55:3000/typesafe/v1` | Any endpoint that speaks TypeSafe's System One API; the plugin POSTs to `{baseUrl}/systemone`. |
| `model` | `jev-latest` | Decision model id. |
| `apiKey` | — | Bearer key (stored as a secret). |
| `threshold` | `0.8` | Confidence needed to set the project picker automatically; below it the pick is shown with a **Use …** button. |
| `autoPick` | `false` | The composer's toggle starts on, so routing runs without clicking the folder-search icon. |
| `includePersonal` | `true` | Offer “Personal” (Don't work in a project) as a choice. |
| `projectInstructions` | `""` | Extra sentence appended to the routing instructions. |

## Use

- **Toggle**: the folder-search icon in the New thread composer's action row (English tooltip says whether it is on or off). With `autoPick` on, it starts on.
- **As you type**: after a pause the banner shows the pick and confidence. A confident pick sets the project picker — when the composer started without a project (Personal) or the picker still holds the previous pick this plugin set. A project you chose yourself is never overwritten: the banner says **suggests** and offers **Use <project>**.
- **Low confidence**: the banner lists the top two alternatives and a **Use <project>** button; the picker stays untouched until you click.

## Validate

```sh
bb project-router route "fix parse_duration in the gogogo endpoint"
bb project-router route --json "write release notes"
```

Dry run: prints pick, confidence vs threshold, all probabilities and latency; changes nothing.
