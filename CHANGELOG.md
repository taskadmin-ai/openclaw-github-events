# Changelog

Versions follow [Semantic Versioning](https://semver.org). Before 1.0, a breaking change raises the middle number and says here what to change.

## 0.2.0

The parts that are not about GitHub now come from [openclaw-events-core](https://github.com/taskadmin-ai/openclaw-events-core), which other event plugins use as well. Rules files, the names and defaults of the host settings, and the opening messages stay as they were. Install it over 0.1.5 like any other version.

- The state file gets another form at the first start. Work in progress, rounds, tries, daily counts, threads and notices are taken over. The old file is kept next to it as `state.before-upgrade.json`.
- Going back to 0.1.5 needs that file. Stop the Gateway, install 0.1.5, copy `state.before-upgrade.json` over `state.json`, and start it. What was done since the upgrade is not in that file, so some of it can be done again. Without this step 0.1.5 does not start, and says that the saved state cannot be used.
- A rule that is refused keeps its place. Work that waits for it goes on when the rule is repaired, and the notice says so.
- Two mistakes in the host config now stop the plugin with a message. One is a `GH_TOKEN` that did not resolve while `GITHUB_TOKEN` is set: the plugin used the other token without a word. The other is a `model` that is not text.
- A run that ended well just before a restart is recognized in one more case: when the last message in its session belongs to no run.
- The package attached to a release now also downloads the shared part, from GitHub's releases. For 0.1.5 the npm registry was enough. A host that reaches the npm registry but not GitHub's releases can no longer install it that way.

## 0.1.5

- A run that ends well just before a restart of the Gateway is no longer started a second time. A planned restart waits for running work and follows within a second of its end, before the plugin has looked again. Afterwards OpenClaw answers for such a run as for one that still works, so 0.1.4 took it for one that the restart had cut off. This was so for failed workflows, failing pull requests and updated branches. A review was not repeated, because its request was gone. The plugin now asks the run's session how it ended. That also covers a process that was killed.
- A run that waits for its own subagents is still tried again after a restart, whatever its session says.

## 0.1.4

- A run that a restart of the Gateway cut off is tried again at once. OpenClaw does not take up such a run, and goes on answering for it as for one that still works. The plugin waited for it for three times `jobTimeoutSeconds`, three hours by default, and with one slot nothing else started in that time. A review that had already gone in before the restart counts as done and is not repeated. A reload of the plugin is no restart, and the run goes on.
- A new try is told that an earlier one did not finish, and to look at what is already done before it does it again.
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
