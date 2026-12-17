---
name: project-router
description: Dry-run which BB project a prompt belongs to using the configured decision model (TypeSafe System One). Use when the user asks where a task/prompt belongs, wants to test the Project Router configuration, or asks which project a thread would start in.
---

# Project Router

The Project Router plugin picks a BB project from a prompt with the decision model configured in its settings (endpoint, model, key, confidence threshold, extra instructions).

## Command

| Command | Effect |
| --- | --- |
| `bb project-router route "<prompt>"` | Ask the decision model and print the pick, confidence, threshold verdict and all probabilities. |
| `bb project-router route --json "<prompt>"` | The same decision as JSON. |

The command is a dry run: it validates the endpoint, key, project list and confidence, and changes nothing.

## Reading a decision

- `sets the picker` means confidence reached the configured threshold; the New thread composer applies that project automatically when its Project Router toggle is on (or `autoPick` is enabled), and the composer started without a project or still holds the pick the plugin set.
- `NOT set: shown for the user to apply` means confidence is below the threshold; the composer banner shows the top two alternatives and a **Use <project>** button instead of changing the picker.
