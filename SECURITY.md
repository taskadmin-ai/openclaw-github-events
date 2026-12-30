# Security

## Reporting a problem

Please do not open a public issue. Use **Report a vulnerability** on this repository's Security tab.

## What the plugin protects against

An agent that starts by itself reads text written by others. The plugin decides what may start it, and what it is told.

| Risk | What stops it |
|---|---|
| A stranger starts the agent from a public repository | Only repositories GitHub confirms as private, or internal when the host allows it |
| A rule reaches repositories it should not | The host's `allowedRepos`. The rule is refused and the channel is told |
| A change to the rules that nobody reviewed | The file must be committed. Branch protection on its repository decides who can merge |
| Text in a title, branch or log steers the agent's task | The task holds only the rule's instructions, and links and IDs that match a strict pattern |
| A title pings a whole channel or plants a link | GitHub text is reduced to one plain line before it is posted |
| A fork looks like the repository | Workflow runs and failing pull requests from forks are ignored |
| Endless loops or cost | Limits per pull request, per rule and day, and on runs at once |
| Silence after a failure | The plugin announces every limit and failure itself |

## What it does not protect against

- **The agent's own access.** Instructions are not a permission system. Give the agent's account only the access it needs, and require a person's approval on protected branches.
- **Text the agent reads while it works.** Pull requests, logs and artifacts are untrusted. The agent is told so, which helps but is not a guarantee.
- **Code the agent runs.** Installing or testing a dependency update executes outside code next to the agent's credentials. Use an isolated environment without credentials for that.
- **People who can change the rules or the host config.** Both are trusted.
