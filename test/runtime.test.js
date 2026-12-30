import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { count, errorText, plain, plural } from "../src/messages.js";
import { createCommittedCheck, createRunCheck, createSender, createStateStore, threadSessionKey } from "../src/runtime.js";
import { resolveModel, resolveSettings } from "../src/settings.js";

const run = (argv) => new Promise((resolve) => {
  execFile(argv[0], argv.slice(1), (err, stdout) => resolve({ code: err ? (typeof err.code === "number" ? err.code : 1) : 0, stdout }));
});

test("only a committed, unmodified rules file passes", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ge-git-"));
  const path = join(dir, "github.yml");
  const check = createCommittedCheck(run);
  await writeFile(path, "a");
  assert.equal(await check(path), false, "not a repository");
  await run(["git", "-C", dir, "init", "-q"]);
  assert.equal(await check(path), false, "not tracked");
  await run(["git", "-C", dir, "add", "."]);
  assert.equal(await check(path), false, "only staged");
  await run(["git", "-C", dir, "-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", "commit", "-qm", "x"]);
  assert.equal(await check(path), true);
  await writeFile(path, "b");
  assert.equal(await check(path), false, "modified");
});

test("the state file: missing is a fresh start, damaged stops", async () => {
  const path = join(await mkdtemp(join(tmpdir(), "ge-state-")), "sub", "state.json");
  const store = createStateStore(path);
  assert.deepEqual(await store.load(), {});
  await store.save({ version: 1, items: {} });
  assert.deepEqual(await createStateStore(path).load(), { version: 1, items: {} });
  await writeFile(path, "{");
  await assert.rejects(createStateStore(path).load(), /state file cannot be used/);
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
  assert.equal(await ask(), "running");
  assert.equal(await ask(), "running");
  answers.r2 = { status: "ok" };
  assert.equal(await ask(), "ok");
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

test("settings: safe defaults, and a model that does not resolve is an error", () => {
  const s = resolveSettings({ maxInFlight: 0, pollSeconds: 1, githubToken: "${GH}" }, { GH_TOKEN: "env" });
  assert.deepEqual([s.maxInFlight, s.pollSeconds, s.githubToken, s.requireCommittedRules, s.includeInternalRepos], [1, 60, "env", true, false]);
  assert.deepEqual([s.maxRunsPerDay("review_requested"), s.maxRunsPerDay("workflow_failed")], [100, 25]);
  const config = { agents: { defaults: { models: { "p/m": { alias: "Fast" } } } } };
  assert.deepEqual(resolveModel("fast", config, "main").ref, { provider: "p", model: "m" });
  assert.match(resolveModel("slow", config, "main").error, /neither/);
  assert.deepEqual(resolveModel("", config, "main"), {});
});
