# Changelog

Versions follow [Semantic Versioning](https://semver.org). Before 1.0, a breaking change raises the middle number and says here what to change.

## 0.1.0

First version.

- Four events: `review_requested`, `workflow_failed`, `pr_checks_failed` and `branch_updated`.
- Rules in a reviewed YAML file, limits in the host config.
- A tagged opening message for each piece of work, with the agent reporting in its thread. Slack and Discord.
- Every limit and failure is announced by the plugin itself, and on the pull request when it concerns one.
- `lastPollAt` in the state file for monitoring.
