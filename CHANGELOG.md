# Changelog

Versions follow [Semantic Versioning](https://semver.org). Before 1.0, a breaking change raises the middle number and says here what to change.

## 0.1.4

- A name in a pull request title that looks like a domain, such as a Go module, is no longer a link on Slack. Slack makes those links itself, without `https://` in front.
- A rule may start 100 runs a day by default, whatever its event. It used to be 25 for everything but reviews, which normal work could reach. The limit is there to stop a runaway. `maxRunsPerRulePerDay` still sets another number.
- The examples name their rules in the singular. The name stands in brackets in front of every message, and each message is about one thing. Rules you already have keep working under any name.

## 0.1.3

- On Discord, the agent is told that a new opening message has no thread yet and that it has to create it before anything else. It used to be told to create one "if it has no thread yet", and sometimes posted first. Discord refused that message, and the agent then created the thread and posted again.

## 0.1.2

- Branch names in the opening lines are inline code, so they stand out: `main` updated in acme/web. So are the names in a "Nothing to watch" or "Rule refused" message, which showed their backticks as plain characters before. Only an ordinary name gets this. A name with any other character in it is plain text as before, and so is every pull request title.

## 0.1.1

- Stopping the plugin no longer takes over five seconds when a pass is running. Installing a new version, reloading the plugin or changing its config could fail with "plugin service stop timed out", and the Gateway then stayed on the old version. A pass that is asked to stop now ends within a moment: it reads nothing more from GitHub, starts nothing, saves and returns.

## 0.1.0

First version.

- Four events: `review_requested`, `workflow_failed`, `pr_checks_failed` and `branch_updated`.
- Rules in a reviewed YAML file, limits in the host config.
- A tagged opening message for each piece of work, with the agent reporting in its thread. Slack and Discord.
- Every limit and failure is announced by the plugin itself, and on the pull request when it concerns one.
- `lastPollAt` in the state file for monitoring.
