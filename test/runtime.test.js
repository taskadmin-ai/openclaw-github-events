import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, mkdtemp, readFile, symlink, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { code, count, createCommittedCheck, createEndCheck, createPoller, createRunCheck, createSender, createStateStore, errorText, label, marked, plain, plural, resolveModel, threadSessionKey } from "openclaw-events-core";
import { followUpMessage, openingMessage } from "../src/messages.js";
import { setTimeout as delay } from "node:timers/promises";
import { createGitHub } from "../src/github.js";
import { resolveSettings } from "../src/settings.js";

// A shell may already set what protects a Git lookup. The tests start from an environment without it.
const { GIT_NO_LAZY_FETCH: _lazy, GIT_ALLOW_PROTOCOL: _protocols, ...plainEnv } = process.env;
const run = (argv, env = {}) => new Promise((resolve) => {
  execFile(argv[0], argv.slice(1), { env: { ...plainEnv, ...env } }, (err, stdout) => resolve({ code: err ? (typeof err.code === "number" ? err.code : 1) : 0, stdout }));
});

const commit = (dir) => run(["git", "-C", dir, "-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", "commit", "-qm", "x"]);

test("only a committed, unmodified rules file passes", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ge-git-"));
  const path = join(dir, "github.yml");
  const isCommitted = createCommittedCheck(run);
  const check = async () => isCommitted(path, await readFile(path)); // as the store does: the bytes it read
  await writeFile(path, "a");
  assert.equal(await check(), false, "not a repository");
  await run(["git", "-C", dir, "init", "-q"]);
  assert.equal(await check(), false, "not tracked");
  await run(["git", "-C", dir, "add", "."]);
  assert.equal(await check(), false, "only staged");
  await commit(dir);
  assert.equal(await check(), true);
  await writeFile(path, "b");
  assert.equal(await check(), false, "modified");
  assert.equal(await isCommitted(path, Buffer.from("a")), true, "what counts is the content that was read");

  // Git can be told to stop looking at a file. The content still decides.
  await run(["git", "-C", dir, "update-index", "--assume-unchanged", "github.yml"]);
  assert.equal(await check(), false, "modified and marked as unchanged");
  await run(["git", "-C", dir, "update-index", "--no-assume-unchanged", "github.yml"]);

  // A tracked link to a file outside the checkout: the commit holds the link, not the content.
  const outside = join(await mkdtemp(join(tmpdir(), "ge-out-")), "rules.yml");
  await writeFile(outside, "elsewhere");
  await symlink(outside, join(dir, "linked.yml"));
  await run(["git", "-C", dir, "add", "linked.yml"]);
  await commit(dir);
  assert.equal(await isCommitted(join(dir, "linked.yml"), await readFile(join(dir, "linked.yml"))), false, "a link to somewhere else");
});

test("the committed check runs no program that the checkout's own Git config names", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ge-git-"));
  const path = join(dir, "github.yml");
  const ran = join(await mkdtemp(join(tmpdir(), "ge-ran-")), "ran");
  const program = `${ran}.sh`;
  await writeFile(program, `#!/bin/sh\ntouch '${ran}'\n`); // it must not wait for input: Git would wait with it
  await chmod(program, 0o755);
  await writeFile(path, "a");
  await run(["git", "-C", dir, "init", "-q"]);
  await run(["git", "-C", dir, "add", "."]);
  await commit(dir);
  // What someone who can write the checkout can set up: a file system monitor, a content
  // filter for this file, and a remote to fetch missing objects from through a program.
  await writeFile(join(dir, ".git", "info", "attributes"), "github.yml filter=planted\n");
  for (const [key, value] of [
    ["core.fsmonitor", program], ["filter.planted.clean", program], ["filter.planted.smudge", program],
    ["core.sshCommand", program], ["remote.origin.url", "ssh://example.invalid/x.git"],
    ["remote.origin.promisor", "true"], ["remote.origin.partialclonefilter", "blob:none"], ["extensions.partialClone", "origin"],
  ]) await run(["git", "-C", dir, "config", key, value]);

  const isCommitted = createCommittedCheck(run);
  assert.equal(await isCommitted(path, await readFile(path)), true);
  await writeFile(path, "b");
  assert.equal(await isCommitted(path, await readFile(path)), false);
  assert.equal(existsSync(ran), false, "no planted program ran");

  // The same checkout does run it for the commands the check used before, so the setup is real.
  await run(["git", "-C", dir, "status", "--porcelain"]);
  assert.equal(existsSync(ran), true, "git status runs it");
  await unlink(ran);

  // A lookup becomes a fetch when an object is missing. The checkout allows the transport
  // itself, which beats a `protocol.allow` given on the command line, and removes an object.
  await writeFile(path, "a");
  for (const [key, value] of [["core.repositoryformatversion", "1"], ["protocol.ssh.allow", "always"]]) await run(["git", "-C", dir, "config", key, value]);
  const head = (await run(["git", "-C", dir, "rev-parse", "HEAD"])).stdout.trim();
  await unlink(join(dir, ".git", "objects", head.slice(0, 2), head.slice(2)));
  assert.equal(await isCommitted(path, await readFile(path)), false, "the commit cannot be read, so nothing counts as committed");
  assert.equal(existsSync(ran), false, "and nothing was fetched to find out");
  await run(["git", "-c", "protocol.allow=never", "-C", dir, "rev-parse", "--verify", "--quiet", "HEAD:./github.yml"]);
  assert.equal(existsSync(ran), true, "without the two variables, the same lookup starts the planted program");
});

test("the state file: missing is a fresh start, damaged stops", async () => {
  const path = join(await mkdtemp(join(tmpdir(), "ge-state-")), "sub", "state.json");
  const store = createStateStore(path);
  assert.deepEqual(await store.load(), {});
  await store.save({ version: 1, items: {} });
  assert.deepEqual(await createStateStore(path).load(), { version: 1, items: {} });
  await writeFile(path, "{");
  await assert.rejects(createStateStore(path).load(), /state file cannot be used/);
  // Another version, or no state at all, is not an empty state: it would be overwritten.
  for (const [content, why] of [['{"version":2,"items":{"a":{"round":9}}}', /version 2/], ["[]", /does not hold a state/], ["null", /does not hold a state/], ['"text"', /does not hold a state/]]) {
    await writeFile(path, content);
    await assert.rejects(createStateStore(path).load(), why, content);
    assert.equal(await readFile(path, "utf8"), content, "and it is left as it was");
  }
});

test("stopping the loop never waits out the pause, also when a pass is running", async () => {
  // The Gateway gives a service five seconds to stop, and the pause between passes is five seconds.
  const timed = async (stopAfterMs) => {
    let passes = 0;
    const poller = createPoller({ everyMs: 5000, onError: (err) => { throw err; }, pass: async () => { passes += 1; await delay(300); } });
    poller.start();
    await delay(stopAfterMs);
    const started = performance.now();
    await poller.stop();
    return [performance.now() - started, passes, poller.signal.aborted];
  };
  const [during, passes, aborted] = await timed(100);
  assert.ok(during < 1000, `stopping during a pass took ${Math.round(during)} ms`);
  assert.ok(during > 100, "it waits for the pass that is running");
  assert.deepEqual([passes, aborted], [1, true]);
  const [between] = await timed(450);
  assert.ok(between < 200, `stopping between passes took ${Math.round(between)} ms`);
});

test("the loop goes on after a pass that fails, and reports it", async () => {
  const errors = [];
  let passes = 0;
  const poller = createPoller({ everyMs: 10, onError: (err) => errors.push(err.message), pass: async () => { passes += 1; if (passes === 1) throw new Error("first pass"); } });
  poller.start(); poller.start(); // a second start changes nothing
  await delay(120);
  await poller.stop();
  const after = passes;
  await delay(60);
  assert.deepEqual(errors, ["first pass"]);
  assert.ok(after >= 3 && after <= 15, `${after} passes: one loop, not two`);
  assert.equal(passes, after, "nothing runs after the stop");
});

test("a stop cuts off a read that is under way, and lets a write finish", async () => {
  const stop = new AbortController();
  const seen = [];
  // A GitHub that takes its time, and gives up when its request is cancelled, as fetch does.
  const fetchImpl = (url, init) => new Promise((resolve, reject) => {
    seen.push(init.method);
    const cancel = () => reject(new DOMException("cancelled", "AbortError"));
    if (init.signal.aborted) return cancel();
    const timer = setTimeout(() => resolve(new Response("{}", { status: 200 })), 300);
    init.signal.addEventListener("abort", () => { clearTimeout(timer); cancel(); });
  });
  const github = createGitHub({ token: "t", fetchImpl, signal: stop.signal });
  const read = github.get("/repos/acme/web"); const poll = github.poll("/repos/acme/api");
  const write = github.post("/repos/acme/web/issues/1/comments", { body: "x" });
  const started = performance.now();
  setTimeout(() => stop.abort(), 30);
  await assert.rejects(read, /did not answer/);
  await assert.rejects(poll, /did not answer/);
  assert.ok(performance.now() - started < 200, "the reads end at the stop, not at their answer");
  assert.deepEqual(await write, {}, "the comment that was being sent is sent");
  await assert.rejects(github.get("/repos/acme/web"), /did not answer/, "and nothing is read after it");
});

test("sending returns the message ID, and anything else is an error", async () => {
  const calls = [];
  const make = (result) => createSender({ agentId: "main", config: () => ({ c: 1 }), sendBatch: async (p) => { calls.push(p); return result; } });
  const sent = await make({ status: "sent", receipt: { primaryPlatformMessageId: "9" } })({ channel: "slack", target: "channel:C1", text: "hi", threadId: "5" });
  assert.equal(sent.messageId, "9");
  assert.deepEqual([calls[0].to, calls[0].threadId, calls[0].payloads, calls[0].session], ["channel:C1", "5", [{ text: "hi" }], { agentId: "main" }]);
  await assert.rejects(make({ status: "suppressed", reason: "hook" })({ channel: "slack", target: "channel:C1", text: "hi" }), /suppressed: hook/);
  await assert.rejects(make({ status: "failed", error: new Error("no access") })({ channel: "slack", target: "channel:C1", text: "hi" }), /no access/);
});

test("a yielded run is followed to its end", async () => {
  const answers = { r1: { status: "ok", yielded: true }, r2: { status: "pending" } };
  const check = createRunCheck({
    waitForRun: async ({ runId }) => answers[runId], getCurrentExecution: async () => ({ runId: "r2", generation: 1 }),
  }, async () => ({ sessionId: "s" }));
  const ask = () => check({ runId: "r1", sessionKey: "k" });
  assert.equal(await ask(), "yielded", "still at work, and the engine is told that it goes on under another ID");
  assert.equal(await ask(), "running");
  answers.r2 = { status: "ok" };
  assert.equal(await ask(), "ok");
});

test("how a run from before a restart ended is read from its session", async () => {
  const said = (runId, stopReason, more = {}) => ({ role: "assistant", stopReason, __openclaw: { runId }, ...more });
  const seen = [];
  let messages = [];
  const endedWell = createEndCheck({ getSessionMessages: async (params) => { seen.push(params); return { messages }; } });
  const ask = () => endedWell({ runId: "r1", sessionKey: "k" });

  messages = [{ role: "user" }, said("r1", "toolUse"), { role: "toolResult" }, said("r1", "stop")];
  assert.equal(await ask(), true);
  assert.deepEqual(seen[0], { sessionKey: "k", limit: 50 });
  messages = [said("r1", "toolUse"), said("r1", "aborted", { errorCode: "OPENCLAW_RESTART_ABORT" })];
  assert.equal(await ask(), false, "cut off");
  messages = [said("r1", "stop"), said("r1", "toolUse"), { role: "toolResult" }];
  assert.equal(await ask(), false, "an earlier message that stopped is not the end of the run");
  messages = [said("r1", "stop"), { role: "user" }, said("r2", "stop")];
  assert.equal(await ask(), false, "the last word in the session belongs to another run");
  messages = [{ role: "assistant", stopReason: "stop" }];
  assert.equal(await ask(), false, "without the ID of the run nothing is known");
  for (const odd of [[], [null, "text", { role: "user" }]]) {
    messages = odd;
    assert.equal(await ask(), false);
  }
  // No list at all is no answer. The engine asks again.
  messages = undefined;
  await assert.rejects(ask(), /no list of messages/);
  const starting = createEndCheck({ getSessionMessages: async () => { throw new Error("unavailable"); } });
  await assert.rejects(starting({ runId: "r1", sessionKey: "k" }), /unavailable/);
});

test("thread sessions follow the chat channel's own naming", () => {
  assert.equal(threadSessionKey("main", { channel: "slack", id: "C0AB" }, "1.2"), "agent:main:slack:channel:c0ab:thread:1.2");
  assert.equal(threadSessionKey("main", { channel: "discord", id: "55" }, "77"), "agent:main:discord:channel:77");
});

test("chat text is one line without pings, links or formatting", () => {
  assert.equal(plain("a\nb\u202e<@U1>"), "a b ‹@\u200bU1›");
  assert.equal([...plain("x".repeat(300))].length, 120);
  assert.equal(plain(undefined), "");
});

test("the text of an error is its message, whatever was thrown", () => {
  assert.equal(errorText(new TypeError("no network")), "no network");
  assert.equal(errorText({ message: "gateway refused" }), "gateway refused", "a plain object keeps its reason");
  assert.equal(errorText("refused"), "refused");
  assert.equal(errorText(undefined), "undefined");
  assert.equal(errorText({ code: 7 }), "[object Object]");
  assert.equal(errorText({ message: undefined, toString: () => "odd" }), "odd", "an empty message falls back to the value");
});

test("a name that looks like a domain is no link on Slack, and a version stays as it is", () => {
  // Slack links these by itself, without a scheme: letters or digits, a dot, and a possible top-level domain.
  const linked = /[\p{L}\p{N}]\.\p{L}{2}/u;
  for (const title of [
    "Bump go.example.org/otel/exporters from 0.21.0 to 0.24.0", "evil.example", "see README.md and run.sh", "WWW.Evil.Example/x",
    "a.b.c.example", "mail me@evil.example", "пример.рф", "xn--e1afmkfd.xn--p1ai", "1.example", "(evil.example)",
  ]) {
    assert.ok(linked.test(title), title);
    assert.ok(!linked.test(plain(title)), plain(title));
    assert.ok(!linked.test(marked(title)), marked(title));
    assert.equal(plain(title).replaceAll("\u200b", ""), title, "it still reads the same");
  }
  for (const text of ["from 3.1.0 to 3.1.9", "v1.2.x", "e.g. this", "Done. Next one", "wait..."]) assert.equal(plain(text), text);
  // In code it is no link, and the label of a link is one already. Both can be copied as they are.
  assert.equal(code("evil.example"), "`evil.example`");
  assert.equal(label("nightly.yml"), "nightly.yml");
  assert.equal(label("<!channel> @here"), plain("<!channel> @here"), "a label is as safe as the rest");
  const c = /** @type {any} */ ({ event: "workflow_failed", workflow: "nightly.yml", branch: "main", repo: "acme/site.example", url: "https://github.com/acme/site.example/actions/runs/1", rule: { icon: "🔴", name: "nightly" } });
  assert.equal(openingMessage(c), "🔴 **[nightly]** [nightly.yml](<https://github.com/acme/site.example/actions/runs/1>) failed on `main` in acme/site\u200b.example");
  assert.match(followUpMessage(c, 2), /\[nightly\.yml\]\(</);
  const pr = /** @type {any} */ ({ ...c, event: "review_requested", label: "acme/site.example#1", title: "Bump go.example.org/x", author: "octocat" });
  assert.equal(openingMessage(pr), "🔴 **[nightly]** [acme/site.example#1](<https://github.com/acme/site.example/actions/runs/1>): Bump go\u200b.example\u200b.org/x, by octocat");
});

test("an ordinary name is inline code, and any other name stays plain text", () => {
  for (const name of ["main", "release/2.x", "dependabot/npm_and_yarn/yaml-2.9.1", "nightly.yml", "acme/web", "acme/*", "dependabot[bot]", "maxInFlight"]) {
    assert.equal(code(name), `\`${name}\``);
  }
  // A branch may be named almost anything. None of these may reach a chat app inside code or outside it.
  for (const name of [
    "<!channel>", "&lt;!here&gt;", "a`b", "`", "x @everyone", "@here", "[label](https://evil.example)", "https://evil.example/x",
    "www.evil.example", "a|b", "**bold**", "a b", "тест", "[bot]", "a[bot]b", "x".repeat(101), "", "main\n<!channel>",
  ]) {
    const text = code(name);
    assert.equal(text, plain(name), name);
    assert.ok(!/[<>]|(?<!\\)`|&[#\w]|@\w|:\/\/|www\./.test(text), `${name} became ${text}`);
  }
  assert.equal(code(undefined), "");
});

test("a branch with an ordinary name stands out in the opening line, and a hostile one is defused", () => {
  const candidate = (branch) => /** @type {any} */ ({
    event: "branch_updated", branch, repo: "acme/web", url: "https://github.com/acme/web/compare/a...b", rule: { icon: "🔄", name: "docs" },
  });
  assert.equal(openingMessage(candidate("main")), "🔄 **[docs]** `main` [updated](<https://github.com/acme/web/compare/a...b>) in acme/web");
  assert.equal(openingMessage(candidate("x`<!channel>`")), "🔄 **[docs]** x\\`‹!channel›\\` [updated](<https://github.com/acme/web/compare/a...b>) in acme/web");
});

test("the plugin's own sentence keeps its names in code, and nothing else in it is live", () => {
  assert.equal(
    marked("`authors` has `dependabot`, which opens no pull requests. The account is called `dependabot[bot]`"),
    "`authors` has `dependabot`, which opens no pull requests. The account is called `dependabot[bot]`",
  );
  assert.equal(marked("`acme/web` is not a repository this agent's host allows"), "`acme/web` is not a repository this agent's host allows");
  assert.equal(marked("`workflows` is not a setting for `review_requested`"), "`workflows` is not a setting for `review_requested`");
  // Whatever stands between backticks and is no ordinary name is plain text, with its backticks.
  assert.equal(marked("`<!channel>` and `a b` and `www.evil.example`"), "\\`‹!channel›\\` and \\`a b\\` and \\`www\u200b.evil\u200b.example\\`");
  assert.equal(marked("one ` alone, `` empty, @everyone *bold* https://x.example"), "one \\` alone, \\`\\` empty, @\u200beveryone \\*bold\\* https:\u200b//x\u200b.example");
  assert.equal(marked("a\nb  c"), "a b c", "one line");
  assert.equal([...marked("x".repeat(400))].length, 300);
  // Cut off in the middle of a name: the open backtick is plain text.
  assert.ok(marked(`${"x".repeat(296)} \`authors\``).endsWith("\\`a…"));
});

test("chat text holds no HTML entity, which Slack's formatter would turn back into live syntax", () => {
  // Each of these became a channel ping, a user ping, a labelled link or a new line on Slack.
  for (const title of [
    "&lt;!channel&gt; urgent", "&#60;!here&#62;", "&#x3c;!channel&#x3e;", "&lt;@U012ABCDEF&gt; look",
    "&lt;https&#58;//evil.example/sso|Sign in again&gt;", "&lt;https&colon;//evil.example|x&gt;",
    "Fix typo&#10;⏸️ *[code-reviews]* Paused", "&commat;channel", "&amp;lt;!channel&amp;gt;",
  ]) {
    const out = plain(title);
    assert.doesNotMatch(out, /&[#\w]/, `${title} -> ${out}`);
    assert.ok(!out.includes("\n"));
  }
  assert.equal(plain("Tom & Jerry"), "Tom &\u200b Jerry", "the sign itself stays readable");
});

test("a number takes the word in the form that fits it", () => {
  assert.deepEqual([count(0, "run"), count(1, "run"), count(2, "run")], ["0 runs", "1 run", "2 runs"]);
  assert.deepEqual([plural(1, "rule"), plural(4, "rule"), count(2, "branch", "branches")], ["rule", "rules", "2 branches"]);
});

test("a setting that is given but cannot be used is a problem, never a silent default", () => {
  const problems = (raw) => resolveSettings({ allowedRepos: ["acme"], rulesFile: "/x", ...raw }, { GH_TOKEN: "env" }).problems.join(" | ");
  assert.equal(problems({}), "");
  // A variable or secret that did not resolve must not quietly become the environment's token or the main agent.
  const unresolved = resolveSettings({ githubToken: "${NARROW_TOKEN}", agentId: "${REVIEW_AGENT}" }, { GH_TOKEN: "env" });
  assert.equal(unresolved.githubToken, undefined, "not the token from the environment");
  assert.match(unresolved.problems.join(" | "), /githubToken is set but has no usable value.*agentId is set but has no usable value/);
  assert.match(problems({ githubToken: { source: "file", id: "x" } }), /githubToken is set/);
  assert.match(problems({ githubToken: "" }), /githubToken is set/);
  for (const [key, value] of [["maxInFlight", 0], ["maxReviewRounds", -3], ["maxFixAttempts", 2.5], ["pollSeconds", 5], ["reviewPollSeconds", 1], ["jobTimeoutSeconds", "600"], ["maxAttempts", "three"], ["maxRunsPerRulePerDay", 0]]) {
    assert.match(problems({ [key]: value }), new RegExp(`${key} must be a whole number of at least`), `${key}: ${JSON.stringify(value)}`);
  }
  for (const [key, value] of [["includeInternalRepos", "true"], ["requireCommittedRules", "false"], ["reactOnPickup", 0], ["includeTeamRequests", 1]]) {
    assert.match(problems({ [key]: value }), new RegExp(`${key} must be true or false`), key);
  }
  for (const entry of ["acme/", "acme/web/", "https://github.com/acme", "*", "acme/..", 42]) {
    assert.match(problems({ allowedRepos: ["acme", entry] }), /allowedRepos must be a list of owners/, String(entry));
  }
  assert.match(problems({ allowedRepos: "acme" }), /allowedRepos must be a list/);
  assert.deepEqual(resolveSettings({ allowedRepos: [" Acme ", "acme/Web", "acme/*"] }, {}).allowedRepos, ["acme", "acme/web", "acme/*"]);
});

test("settings: safe defaults, and a model that does not resolve is an error", () => {
  const s = resolveSettings({}, { GH_TOKEN: "env" });
  assert.deepEqual([s.maxInFlight, s.pollSeconds, s.reviewPollSeconds, s.githubToken, s.requireCommittedRules, s.includeInternalRepos, s.reactOnPickup, s.agentId], [1, 60, 30, "env", true, false, true, "main"]);
  assert.equal(s.maxRunsPerRulePerDay, 100);
  assert.equal(resolveSettings({ githubToken: "from-config" }, { GH_TOKEN: "env" }).githubToken, "from-config");
  const config = { agents: { defaults: { models: { "p/m": { alias: "Fast" } } } } };
  assert.deepEqual(resolveModel("fast", config, "main").ref, { provider: "p", model: "m" });
  assert.match(resolveModel("slow", config, "main").error, /neither/);
  assert.deepEqual(resolveModel("", config, "main"), {});
});
