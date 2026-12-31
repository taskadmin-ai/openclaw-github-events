# Working on this repository

An OpenClaw plugin that starts agent runs from GitHub events. Read `README.md` for what it does and `SECURITY.md` for what it protects.

## This repository is public

Write everything here for a stranger: code, comments, tests, docs, branch names, commit messages, issues and pull requests. The repository is public, and so is all of its history.

What belongs here:

- the plugin, its tests and its docs
- the technical reason for a change, described so that anyone can follow it
- public facts about OpenClaw and GitHub, with a link where it helps
- made-up examples: `acme/web`, `octocat`, `C0123456789`, `/path/to/checkout`

Anything else does not. When in doubt, leave it out and ask a maintainer. Read the whole outgoing diff and the commit messages before every push. If something slipped through, stop and tell a maintainer, because a later commit does not remove it.

Report a security problem the way `SECURITY.md` says.

## Layout

| File | Holds |
|---|---|
| `index.js` | Wiring to OpenClaw. No decisions |
| `src/adapter.js` | What GitHub adds to the shared engine: what counts as work, when it is settled, the reaction and the comment on a pull request, and saved state from 0.1 |
| `src/sources.js` | What is read from GitHub for each event |
| `src/github.js` | Requests, conditional requests, rate limits |
| `src/rules.js` | The settings of a rule, and what they may hold |
| `src/messages.js` | The opening lines, and what the agent's task says about GitHub |
| `src/settings.js` | Host settings and defaults |

Everything that is not about GitHub is in [openclaw-events-core](https://github.com/taskadmin-ai/openclaw-events-core): the rules file, threads, limits, retries, notices, run status and the state file. A function that is named below and is not in `src/` is there. A change to it goes there first, is released, and is then taken up here by its new version.

Plain JavaScript with JSDoc types and no build step, so people can read what runs. One runtime dependency, the core. Do not add another without a strong reason.

## Rules that must not break

1. Nothing starts for a public repository, and only for repositories in the host's `allowedRepos`.
2. The agent's task holds the rule's instructions, plus links and IDs that matched a strict pattern. Never a title, author, log line or other free text from GitHub.
3. GitHub text goes through `plain()` before it is posted anywhere.
4. When the plugin stops or skips work because of a limit or a failure, it says so itself, once. Silence is a bug.
5. A failed GitHub call changes nothing. It must never look like "the list is empty".
6. The opening message is saved before the run starts, so a restart repeats neither the message nor the run.
7. A rule cannot widen what the host allows. New limits belong in the host config, new choices in the rules file.

## Things learned the hard way

- GitHub's search can miss a failed check for a long time. List pull requests directly.
- GitHub's search can also answer with an incomplete list. That is a failed call, not a shorter list.
- A 403 is not always a missing permission. It can be a passing limit, so never let one switch something off for good.
- One page of a longer list proves nothing about what is missing from it. Ask for the missing thing itself before acting on its absence, with a call whose answer does not depend on the size of the list.
- "Unknown" needs an end. Once a run is over, waiting for an answer that never comes holds its slot for good, so put a time limit on it and tell a person.
- Saved work can outlive the reach of its rule. Check what the rule covers now before a retry, not only before a first start.
- A rerun keeps its commit, and a workflow rerun keeps its run ID. Name a failure by the check that failed, or by the run and its attempt.
- GitHub's search has `is:internal` next to `is:private`.
- After a restart OpenClaw does not take up a run that a plugin started, and answers for it as for one that still works. Compare the start of the run with the start of the process (`hostStartedAt`). A reload of the plugin is no restart: the run goes on.
- OpenClaw answers the same for a run that had ended well just before the restart. That is the usual case, not a rare one: a planned restart waits for running work and follows within a second of its end, and a pass comes every five seconds. By the time a service is asked to stop, the Gateway takes no more questions about runs, so a last look in `stop()` gets no answer. After the restart the run's session still knows: its last assistant message carries the ID of the run and the reason it stopped (`createEndCheck`). `__openclaw.runId` is not a documented field. Without it the answer is "not known to have ended well", and the run is tried again.
- A run that goes on under another ID, to wait for its own subagents, is remembered as `yielded`. After a restart it counts as cut off, because its session shows how the first part ended and not the whole. A restart in that state has not been tried on a real Gateway.
- Without a service manager OpenClaw restarts inside the same process, and `performance.timeOrigin` does not move. A run that such a restart cuts off is not recognized. A Gateway under systemd gets a new process and is not affected.
- The Gateway gives a service five seconds to stop. A pass can take longer, so a pass has to give up when it is asked to: `stopping()` in the engine, and the loop's signal on every read. Writes finish. Check `stopping()` in every new loop over rules or repositories.
- A listener that is added to an `AbortSignal` after it was aborted is never called. Check `signal.aborted` first.
- A default is for a setting that was left out, not for one that could not be used. Replacing a bad value by the default hides the mistake: the operator named a narrow token and got the wide one.
- What is saved is read again later and turned into request paths, chat targets and the agent's task. `assertState()` checks it on load. Add a check there for every new field that ends up in one of those.
- Never run `git status`, `git ls-files`, `git diff` or `git add` in a checkout that someone less trusted can write. Git runs programs that the checkout's own config names: a file system monitor, content filters. Look objects up with `git rev-parse` instead. A lookup becomes a fetch when an object is missing, and the checkout can allow a transport for itself, so set `GIT_ALLOW_PROTOCOL` to nothing and `GIT_NO_LAZY_FETCH=1` in the environment: no config overrides those.
- A path is not a file until the open file says so. Open without waiting, check the handle, then read: a pipe hangs a plain read, and a device never ends.
- The YAML parser's check for repeated keys is quadratic. Keep `uniqueKeys` off and use `repeatedKey()`.
- A YAML value can be a list or a map where text is expected. Check the type before using it as a key or comparing it.
- OpenClaw's Slack channel converts Markdown and decodes HTML entities on the way, so `&lt;!channel&gt;` in a title became a channel ping. `plain()` breaks every `&`. Test chat text against what the channel sends, not only against the Markdown.
- Text from GitHub goes into a chat message through `plain()`, or through `code()` when it is a name: a branch, a file, a repository, an account. `code()` falls back to `plain()` for anything but ordinary characters. Never widen its pattern for one case, and never use it for a title. The plugin's own sentences with backticks in them go through `marked()`.
- Slack makes a link of anything that looks like a domain, also without a scheme, after OpenClaw has sent it. So the text that is sent shows no link, and the posted message has one. `plain()` breaks those names. `label()` leaves them whole and is only for the label of a link.
- A marker in a comment proves nothing about who wrote it. Check the author.
- GitHub sends `x-accepted-github-permissions` on every answer to a fine-grained token, also on a 200. It lists what the call accepts, not what is missing. A permission is only missing when the message says "Resource not accessible". A 403 can also be a lock, a passing limit or a sign-on rule.
- Check again before a late write. A notice can wait for a retry while its repository turns public or leaves the allowlist.
- GitHub's search returns what is in any of several `repo:` and `user:` qualifiers, and `user:` works for an organization too. A name it cannot find is left out without a word, and a search that names only such ones is refused with a 422. So a search can never tell you that a repository is missing: ask for the repository.
- Fine-grained tokens cannot read check runs. Keep the fallback to workflow runs.
- A runner that is shut down also reports `failure`. Look for a failed step.
- A fork's own `main` also shows up as `head_branch: main`. Compare the head repository.
- Some YAML parsers read the key `on` as true, so the key is `event`.
- A service ID has to be unique over all plugins on the Gateway.
- The work runs in the session of its chat thread, so a person who replies there reaches the session that did it. Keep `threadSessionKey` in step with how OpenClaw names those sessions.
- A Discord thread made from a message has that message's ID. It does not exist until someone creates it, and Discord refuses a message to it until then. A Slack thread is named by its first message.
- Installing or reconfiguring the plugin makes the Gateway reconnect its chat channels, which can stop an agent's running turn. An agent that updates its own Gateway should do it from a separate process and check the result afterwards.

## Changing something

- Work on a branch and open a pull request. Do not push to `main`.
- Add a test for every behavior you change. For a safeguard, also remove it once and see the test fail.
- A new or changed rule setting also needs `schema/github-events.schema.json`, `README.md` and `examples/github.yml`. A new host setting needs `openclaw.plugin.json` and `README.md`. A new GitHub call may need the permissions table in `README.md`.
- Add settings when someone needs them, not before.
- Write docs and messages in short, plain sentences.
- A message that carries a number takes its word from `count()` or `plural()` in the core, so it reads right for one and for many. Check the whole sentence with 1, not only the noun.

## Releasing

Versions follow [Semantic Versioning](https://semver.org). A fix raises the last number, a new feature the middle one. While the version starts with 0, a breaking change also raises the middle one. Breaking means that someone has to change a rules file or a host config, or loses saved state. The `version` in the rules file is the format of that file, not the version of the plugin.

1. In a pull request, set the new version with `npm version <x.y.z> --no-git-tag-version` and add its section to `CHANGELOG.md`. Say what to change when it is breaking.
2. After the merge, a maintainer tags that commit on `main`: `git tag -s v<x.y.z> -m v<x.y.z>`, then `git push origin v<x.y.z>`.
3. The release workflow checks that the tag, the version and the changelog agree and that the commit is on `main`. It runs the tests and publishes a GitHub Release with the package.

Never move or reuse a tag. A bad release is fixed by a new one.

## Checks

Run them on the Node version in `.nvmrc`. CI and the release workflow read that file, so there is one place to change it.

    npm ci
    npm test
    npm run check-example
    npm run typecheck

`npm run typecheck` needs the OpenClaw SDK types in `.openclaw-sdk/`. `.github/workflows/ci.yml` shows how to get them. CI runs all of this against the oldest supported OpenClaw version and the latest one. It also runs the tests and the example check on Node 24.16.0, the exact lower bound of `engines` and the oldest Node that OpenClaw 2026.12.18 runs on. When you change `engines`, change that job with it.

The type check runs with `strict` on. Every parameter has a type comment, and the saved state has types of its own in the core (`State`, `Item`, `Notice`, `Watch`), so a misspelled field or a value that may be missing is reported. `noUncheckedIndexedAccess` is on as well: whatever is looked up by key, such as a saved item, counts as possibly missing until the code has checked. Keep it that way: type what you add, and prefer a real type over `any`. `any` is left only where something from outside is read field by field: GitHub's answers, the parsed rules file, saved state of an earlier version, and the host config in `src/settings.js`.

The types of the core are read from its JavaScript, which is what `maxNodeModuleJsDepth` in `tsconfig.json` is for. That setting also reads other packages it can find, so a `node_modules` in a folder above the checkout adds errors that have nothing to do with this code. Check from a checkout that has none above it.

The tests use a simulated GitHub in `test/helpers.js`. `test/state-0.1.json` holds state files that 0.1.5 wrote, with made-up repositories. Do not write them anew with a later version. For a real try, use a private repository of your own and a rule on a temporary branch, then remove both.
