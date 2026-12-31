# GitHub Events for OpenClaw

Starts an [OpenClaw](https://github.com/openclaw/openclaw) agent when something happens on GitHub, without anyone asking.

| Event | Starts when |
|---|---|
| `review_requested` | the agent's GitHub account is asked to review a pull request |
| `workflow_failed` | a workflow fails on a branch you name |
| `pr_checks_failed` | the checks on an open pull request fail |
| `branch_updated` | a branch you name gets new commits |

You write short rules in a YAML file: which event, which repositories, and what the agent should do. The plugin polls GitHub, so repositories need no webhook, app or workflow change, and the Gateway needs no public address. No model runs until there is work.

For every piece of work the plugin posts a tagged message in your channel, then the agent does its reporting in that message's thread:

> 👀 **[code-review]** acme/web#288: Add planning option, by octocat
>
> 🔴 **[nightly-e2e]** nightly.yml failed on `main` in acme/web
>
> 📦 **[dependency-fix]** acme/web#334: Bump the weekly group with 3 updates
>
> 🔄 **[docs-refresh]** `main` updated in acme/api
>
> ⏸️ **[code-review]** Paused on acme/api#42

Slack and Discord are supported.

The [announcement](https://www.taskadmin.ai/blog/github-events-for-openclaw) walks through complete rules, and the [overview](https://www.taskadmin.ai/software/github-events) sums the plugin up on one page.

## Two files, two owners

**The rules file** says what starts the agent and what it does. It belongs to the team, in a Git repository where changes are reviewed.

**The host config** (`openclaw.json`) says how far rules can go: which repositories, which model, how much at once. It belongs to the operator. A rule cannot go past it.

## Rules

A complete example is in [`examples/github.yml`](examples/github.yml).

```yaml
version: 1
report_to: slack:channel:C0123456789 # #agent-events

rules:
  - name: nightly-e2e
    event: workflow_failed
    repos: [acme/web]
    workflows: [nightly.yml]
    branches: [main]
    instructions: |
      Find the cause: a flaky test, a real bug or the environment?
      Flaky test: open a pull request that fixes the test. Anything else: report it and stop.
```

| Setting | Needed for | Meaning |
|---|---|---|
| `name` | every rule | Lower case letters, digits and hyphens. Shown in brackets in every message, so people can search for it. Each message is about one thing, so the singular reads best: `code-review`. |
| `event` | every rule | One of the four events above. |
| `repos` | every rule | `acme/web`. For `review_requested` also `acme/*`. |
| `instructions` | every rule | What the agent should do, in plain language. Name a skill if you have one. |
| `workflows` | `workflow_failed` | File names in `.github/workflows`, for example `nightly.yml`. Not display names. |
| `branches` | `workflow_failed`, `branch_updated` | Exact branch names. |
| `authors` | `pr_checks_failed` | Whose pull requests: logins such as `octocat` or `dependabot[bot]`, or `"*"` for everyone. |
| `icon` | optional | One emoji or a shortcode in quotes, `":rocket:"`. Each event has a default. ⏸️ is reserved. |
| `report_to` | optional | Another channel for this rule. `slack:channel:<id>` or `discord:channel:<id>`. |

A list can hold several repositories. When they need different workflows, branches or instructions, write one rule for each. Every setting is checked, and an unknown one is refused, so a typo cannot go unnoticed. A refused rule is announced in the channel at the top of the file. It keeps its place: work that waits for it goes on when the rule is repaired. The file itself can be up to 512 KiB.

Check a file before merging it. The names after the file are the owners or repositories the host allows:

    node bin/check-rules.js path/to/github.yml acme

Without a clone of this repository, for example in the CI of the repository that holds the rules, run the checker from a version tag:

    npx --yes github:taskadmin-ai/openclaw-github-events#v0.2.0 path/to/github.yml acme

The checker needs Node 24.16 or later, like the plugin.

There is also a [JSON schema](schema/github-events.schema.json). Editors that use the YAML language server load it from a first line like this:

    # yaml-language-server: $schema=https://raw.githubusercontent.com/taskadmin-ai/openclaw-github-events/v0.2.0/schema/github-events.schema.json

The schema catches most mistakes while you type. The checker is the same code the plugin runs, so it has the last word.

### When a change takes effect

The plugin reads the file on every pass, about every five seconds. A change applies to new work right away, with no reload. Work in progress finishes on the instructions it started with.

By default the file is used only when its content is exactly what the last commit in its checkout holds. If it cannot be used, the last good version stays active, also after a restart, and the channel is told.

That check catches a half-finished edit. It does not prove that a change was reviewed: a commit made on the host and never pushed passes too. What rules can reach is set by the host config, not by this check.

### What each event does exactly

**`review_requested`** The agent submits a formal review. A new request on the same pull request is the next round, in the same thread. The first rule that covers the repository takes the request, so put a rule for one repository before a rule for its whole owner. A rule that an earlier one leaves nothing for is refused. A repository that a rule names exactly is checked: when it does not exist or is not private, the channel is told. Requests to a team are ignored unless the host allows them.

The agent is told which round it is, so the instructions can use that. The example file tells it to hand over from round 4 on when its findings do not move, instead of asking for the same changes again.

**`workflow_failed`** Counts only when a step really failed. GitHub also reports a failure when a runner is shut down, and those are skipped. Failures that arrive while the agent is busy are handed over together. One thread per workflow, branch and day. Runs started by a pull request are ignored. Runs started by anything else count, also by a comment or a new issue, so do not watch a workflow that people without write access can start.

**`pr_checks_failed`** Waits until all checks have finished, or an hour if one never reports. Three runs per pull request, however many commits it gets. The count is kept for as long as the pull request stays open and failing. Two rules cannot cover the same author in the same repository: the second one is refused, so that the count cannot be doubled. `"*"` covers everyone, and there is no "everyone except". When two rules share a repository, list the authors by name in both. Drafts count too. Pull requests from forks are ignored.

**`branch_updated`** Hands over a link that compares the old and new commit. Several updates during one run become one follow-up. The agent's own pushes count, so do not point this at a branch the agent pushes to by itself.

Whatever had already failed when a rule went live is left alone. Review requests that are already open are picked up.

When a rule changes, work in progress finishes, but nothing is retried in a repository, branch or workflow that the rule no longer names.

## Limits, and how you hear about them

| Limit | Default | Host setting |
|---|---|---|
| Review rounds per pull request | 12 | `maxReviewRounds` |
| Fix runs per pull request | 3 | `maxFixAttempts` |
| Tries when a run crashes, is cut off by a restart of the Gateway or ends without a result | 3 | `maxAttempts` |
| Runs per rule and UTC day | 100 | `maxRunsPerRulePerDay` |
| Runs at once | 1 | `maxInFlight` |

Failed workflows and failing pull requests never take more than one of those slots, so they cannot crowd out reviews.

The daily limit is high on purpose. It is there to stop a runaway, not normal work. Work over it stays in line for the next day.

**When the plugin stops or skips work, it says so.** The message comes from the plugin's own code, not from a model, so it appears even when the agent is the problem. That covers limits, runs that keep failing, refused rules, a rules file that cannot be read, missing workflows and branches, and GitHub trouble that lasts ten minutes. Each is posted once. When it concerns one pull request, the plugin also comments there.

If a message cannot be delivered, the plugin keeps trying and reports a failed service in `openclaw health`.

## Safety

- **Private repositories only.** GitHub has to confirm it before anything starts. Internal repositories need a host setting. There is no setting for public ones.
- **Nothing from GitHub is put in the agent's task** except links and IDs that match a strict pattern. No titles, names, branch text or logs. The agent is told to treat what it reads on GitHub as untrusted.
- **Titles cannot ping people or add links** in the channel.
- **Rate limits are respected.** Everything except the search for review requests uses conditional requests, which GitHub does not count while the answer is unchanged. When GitHub asks for a pause, nothing is sent until it is over.

**What this does not do.** Instructions such as "never merge" are not a technical block. The agent has whatever GitHub access its account has, so protect your branches. And fixing a dependency update means installing and running code from outside: give that work an environment without credentials, or limit the rule to repositories where you accept the risk.

More in [SECURITY.md](SECURITY.md).

## Install

Needs OpenClaw 2026.12.18 or later, a GitHub token for the agent's own account in the Gateway environment as `GH_TOKEN`, and a Slack or Discord channel the agent can post in.

    openclaw plugins install git:github.com/taskadmin-ai/openclaw-github-events@v0.2.0 --no-enable --accept-capabilities

Always name a version. The plugin runs next to your agent's credentials, so an update should be a decision and not a surprise. All versions are on the [releases page](https://github.com/taskadmin-ai/openclaw-github-events/releases), with what changed in [`CHANGELOG.md`](CHANGELOG.md).

The package attached to a release can be installed without Git. It still downloads its dependencies, from GitHub's releases and the npm registry:

    openclaw plugins install npm-pack:/path/to/openclaw-github-events-0.2.0.tgz --no-enable --accept-capabilities

Then add the host config. If you use `plugins.allow`, add `github-events` to it. The change makes the Gateway reconnect its chat channels, so pick a quiet moment.

```json5
plugins: {
  entries: {
    "github-events": {
      enabled: true,
      config: {
        rulesFile: "/path/to/checkout/events/github.yml",
        allowedRepos: ["acme"],
      },
    },
  },
}
```

The Gateway log shows `github-events: loaded 4 rules, refused 0`.

### Upgrading

Read the changelog, then install the new version over the old one:

    openclaw plugins install git:github.com/taskadmin-ai/openclaw-github-events@v0.2.0 --force --no-enable --accept-capabilities

Config, rules and saved state stay. To go back, install the earlier version the same way. Going back from 0.2 to 0.1 needs one more step, because 0.2 keeps its state in another form. Stop the Gateway, install 0.1.5, copy `state.before-upgrade.json` over `state.json` in `<state dir>/github-events`, and start it. What was done since the upgrade is not in that file, so some of it can be done again. `openclaw plugins update` does not move a plugin past the version you named.

### Token permissions

Use a fine-grained token for the agent's own GitHub account, limited to the repositories in your rules. Every event also needs Metadata: read, which GitHub always adds.

| Event | Repository permissions |
|---|---|
| `review_requested` | Pull requests: write. Contents: read |
| `workflow_failed` | Actions: read |
| `pr_checks_failed` | Pull requests: write. Actions: read. Commit statuses: read |
| `branch_updated` | Contents: read |

Add these only when you use them:

| For | Repository permissions |
|---|---|
| An agent that pushes fixes and opens pull requests | Contents: write. Pull requests: write |
| An agent that edits workflow files | Workflows: write |
| The eyes reaction on pull requests (`reactOnPickup`) | Issues: write |

GitHub has no Checks permission for fine-grained tokens. The plugin reads workflow runs and commit statuses instead, so it only misses failures that another app reports through the Checks feature alone. A classic token with the `repo` scope can read those, but it reaches every repository the account can, so prefer the fine-grained one.

When GitHub refuses a call because of a missing permission, the plugin names that permission in the channel.

### Host settings

| Setting | Default | Meaning |
|---|---|---|
| `rulesFile` | required | Absolute path of the rules file. |
| `allowedRepos` | required | Owners (`acme`) or repositories (`acme/web`) that rules may use. |
| `includeInternalRepos` | `false` | Also allow GitHub Enterprise internal repositories. Review requests then take a second search, because GitHub's search treats internal repositories as a visibility of their own. |
| `requireCommittedRules` | `true` | Use the rules file only when it is committed. |
| `githubToken` | environment | Leave it out. The plugin uses `GH_TOKEN`, then `GITHUB_TOKEN`. When a token is set and its variable or secret does not resolve, the plugin stops: it does not fall back to the next one. |
| `agentId` | `main` | The agent that does the work. |
| `model` | the agent's own | An alias or `provider/model`. Also needs `subagent: { allowModelOverride: true }` beside `config`. |
| `reviewPollSeconds` | 30 | How often to look for review requests. Each look is one of GitHub's 30 searches a minute, or two with `includeInternalRepos`. |
| `pollSeconds` | 60 | How often to look for everything else. |
| `jobTimeoutSeconds` | 3600 | When a run that no longer answers counts as failed. One that still works gets three times as long. |
| `reactOnPickup` | `true` | Keep an eyes reaction on a pull request while the agent works on it. |
| `includeTeamRequests` | `false` | Also pick up review requests made to the agent's teams. |

The limits in the table above are host settings too.

A setting that is given but cannot be used is never replaced by its default without a word: a number below its minimum, text where a switch belongs, an `allowedRepos` entry that is neither an owner nor a repository, or a variable that did not resolve. The plugin then does not start, and `openclaw health` and the log say which setting it is.

## Known limits

- A review requested again within one poll of the last review counts as the same round.
- A run that fails and is rerun successfully before the next poll is not seen.
- A workflow stopped by its time limit counts as cancelled, not failed.
- A wrong owner in a rule for a whole owner, such as `acmee/*`, stays quiet when another review rule is fine: the search leaves out what it cannot find. The host's `allowedRepos` would need the same typo.
- Review requests are only searched in the owners and repositories that review rules name. Of those, at most 100 open ones are looked at, the ones that have gone longest without an update. The channel is told when there are more. A review in progress whose request moves off that list is asked for by pull request and is not taken as done. If GitHub gives no answer for an hour after the run has ended, the channel is told and the next request gets its turn.
- At most 500 check runs per commit are read.
- For `pr_checks_failed`, the 100 most recently updated open pull requests per repository are looked at. Each one that matches `authors` costs two requests per poll, one after another, and other work waits for them. `"*"` on a repository with many open pull requests slows everything down.
- A repository that was renamed or moved is not followed to its new name. The channel is told, and the rule needs the new name.
- Messages go to Slack and Discord channels only. Other chat platforms, and direct messages, are not supported.
- State is kept in `<state dir>/github-events/state.json`. An item is forgotten 30 days after its last run or after GitHub last showed it, whichever is later. For monitoring, its `lastPollAt` is the last time every GitHub call worked, in milliseconds, updated about once a minute. A state file of another version, or one whose content this plugin could not have written, stops the plugin instead of being overwritten.

## Development

The parts that are not about GitHub live in [openclaw-events-core](https://github.com/taskadmin-ai/openclaw-events-core).

Use the Node version in `.nvmrc`, for example with `nvm use`. CI and releases read the same file.

    npm ci
    npm test

Type checking needs the OpenClaw SDK types. `.github/workflows/ci.yml` shows how to get them.

## License

[MIT](LICENSE)
