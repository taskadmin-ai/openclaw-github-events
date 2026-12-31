import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, symlink, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createRulesStore as createStore } from "openclaw-events-core";
import { parseRules } from "../src/rules.js";
import { reviewScopes } from "../src/sources.js";
import { DEPS, DOCS, NIGHTLY, REVIEWS, file } from "./helpers.js";

/** The shared store, with this plugin's rules. */
const createRulesStore = ({ allowedRepos, ...more }) => createStore({ id: "github-events", parse: (source) => parseRules(source, allowedRepos), ...more });
const one = (body, allowed = ["acme"]) => parseRules(file(`\n  - name: r\n${body.trim().split("\n").map((l) => `    ${l.trim()}`).join("\n")}`), allowed);
const review = (extra = "", repos = "[acme/web]") => `event: review_requested\nrepos: ${repos}\ninstructions: x\n${extra}`;
const refused = (body, pattern, allowed) => {
  const { fatal, rules, problems } = one(body, allowed);
  assert.equal(fatal, undefined);
  assert.equal(rules.length, 0, "must be refused");
  assert.match(problems[0].text, pattern);
};

test("the example file and all four events are valid", async () => {
  const example = parseRules(await readFile(new URL("../examples/github.yml", import.meta.url), "utf8"), ["acme"]);
  assert.deepEqual([example.fatal, example.problems.length, example.rules.length], [undefined, 0, 4]);
  assert.equal(example.rules[3].reportTo.id, "C9876543210");
  assert.equal(parseRules(file(REVIEWS, NIGHTLY, DEPS, DOCS), ["acme"]).problems.length, 0);
});

test("a rule outside the host's allowlist is refused, the others stay", () => {
  const { rules, problems } = parseRules(file(REVIEWS, `\n  - name: other\n    event: review_requested\n    repos: [elsewhere/web]\n    instructions: x`), ["acme"]);
  assert.deepEqual(rules.map((r) => r.name), ["code-reviews"]);
  assert.deepEqual([problems.length, problems[0].rule], [1, "other"]);
  refused(review("", "[acme/*]"), /not a repository this agent's host allows/, ["acme/web"]);
  assert.equal(one(review("", "[acme/web]"), ["acme/web"]).rules.length, 1);
});

test("workflow and branch rules take exact names only", () => {
  refused("event: workflow_failed\nrepos: [acme/*]\nworkflows: [ci.yml]\nbranches: [main]\ninstructions: x", /needs exact repositories/);
  refused("event: branch_updated\nrepos: [acme/*]\nbranches: [main]\ninstructions: x", /needs exact repositories/);
  refused("event: pr_checks_failed\nrepos: [acme/*]\nauthors: ['*']\ninstructions: x", /needs exact repositories/);
  refused("event: branch_updated\nrepos: [acme/web]\nbranches: ['*']\ninstructions: x", /branches/);
  refused("event: branch_updated\nrepos: [acme/web]\nbranches: ['release/*']\ninstructions: x", /branches/);
  refused("event: workflow_failed\nrepos: [acme/web]\nworkflows: [../../secrets.yml]\nbranches: [main]\ninstructions: x", /workflows/);
  for (const name of ["..", "."]) refused(review("", `[acme/${name}]`), /repos/);
  assert.equal(one(review("", "[acme/.github, acme/a..b]")).rules.length, 1, "dots inside a name are fine");
  refused("event: workflow_failed\nrepos: [acme/web]\nworkflows: [ci.yml]\ninstructions: x", /branches/);
});

test("an app's name without [bot] is refused, because it would never match", () => {
  for (const name of ["dependabot", "Renovate", "github-actions"]) {
    refused(`event: pr_checks_failed\nrepos: [acme/web]\nauthors: [${name}]\ninstructions: x`, new RegExp(`The account is called \`${name.toLowerCase()}\\[bot\\]\``));
  }
  assert.equal(one("event: pr_checks_failed\nrepos: [acme/web]\nauthors: ['dependabot[bot]', octocat]\ninstructions: x").rules.length, 1);
});

test("pull request rules need authors, and everyone has to be written out", () => {
  refused("event: pr_checks_failed\nrepos: [acme/web]\ninstructions: x", /authors/);
  assert.deepEqual(one("event: pr_checks_failed\nrepos: [acme/web]\nauthors: ['*']\ninstructions: x").rules[0].authors, ["*"]);
  refused("event: pr_checks_failed\nrepos: [acme/web]\nauthors: ['a b is:open']\ninstructions: x", /authors/);
});

test("a review rule that an earlier one leaves nothing for is refused, not loaded unused", () => {
  const rule = (name, repos) => `\n  - name: ${name}\n    event: review_requested\n    repos: ${repos}\n    instructions: x`;
  const load = (...rules) => {
    const got = parseRules(file(...rules), ["acme"]);
    return [got.rules.map((r) => r.name), got.problems.map((p) => p.text)];
  };
  for (const [first, second] of [["[acme/*]", "[acme/web]"], ["[acme/*]", "[acme/*]"], ["[acme/web, acme/api]", "[acme/api]"], ["[acme/*]", "[acme/web, acme/api]"]]) {
    const [kept, problems] = load(rule("a", first), rule("b", second));
    assert.deepEqual(kept, ["a"], `${first} then ${second}`);
    assert.match(problems[0], /it is never used: the rule `a` comes first/);
  }
  assert.deepEqual(load(rule("a", "[acme/web]"), rule("b", "[acme/*]"))[0], ["a", "b"], "the specific rule first, then the rest");
  assert.deepEqual(load(rule("a", "[acme/web]"), rule("b", "[acme/web, acme/api]"))[0], ["a", "b"], "something is left for the second");
});

test("the review search names the owners and repositories of the rules, in groups that fit", () => {
  const rules = (...repos) => repos.map((r) => ({ repos: r }));
  assert.deepEqual(reviewScopes(rules(["acme/*"], ["acme/web", "other/api"], ["other/api"])), ["user:acme repo:other/api"], "a repository under a searched owner needs no entry, and none is named twice");
  assert.deepEqual(reviewScopes(rules(["acme/web", "acme/gone"]), new Set(["acme/gone"])), ["repo:acme/web"]);
  assert.deepEqual(reviewScopes(rules(["acme/gone"]), new Set(["acme/gone"])), []);
  const many = reviewScopes(rules(Array.from({ length: 200 }, (_, i) => `acme/${"r".repeat(40)}${i}`)));
  assert.ok(many.length > 1 && many.every((group) => group.length <= 1500), `${many.length} groups`);
  assert.equal(many.join(" ").split(" ").length, 200, "every repository is in one of them");
});

test("two pull request rules cannot share a pull request, or its fix attempts would double", () => {
  const rule = (name, repos, authors) => `\n  - name: ${name}\n    event: pr_checks_failed\n    repos: ${repos}\n    authors: ${authors}\n    instructions: x`;
  const names = (...rules) => {
    const got = parseRules(file(...rules), ["acme"]);
    return [got.rules.map((r) => r.name), got.problems.map((p) => p.text)];
  };
  assert.deepEqual(names(rule("a", "[acme/web]", "[octocat]"), rule("b", "[acme/web]", "[hubot]"), rule("c", "[acme/api]", "[octocat]")), [["a", "b", "c"], []], "other authors or other repositories are fine");
  for (const second of [rule("b", "[acme/web]", "[Octocat]"), rule("b", "[acme/api, acme/web]", "['*']"), rule("b", "[acme/web]", "[hubot, octocat]")]) {
    const [kept, problems] = names(rule("a", "[acme/web]", "[octocat]"), second);
    assert.deepEqual(kept, ["a"]);
    assert.match(problems[0], /the rule `a` already covers some of these pull requests/);
  }
  const [kept] = names(rule("a", "[acme/web]", "['*']"), rule("b", "[acme/web]", "[octocat]"));
  assert.deepEqual(kept, ["a"], "everyone includes anyone");
});

test("typos and wrong values are refused, not ignored", () => {
  refused(review("instruction: y"), /`instruction` is not a setting/);
  refused(review("workflows: [a.yml]"), /`workflows` is not a setting for `review_requested`/);
  refused("event: pushed\nrepos: [acme/web]\ninstructions: x", /event/);
  refused("event: review_requested\nrepos: [acme/web]", /instructions/);
  refused(review("report_to: C0123"), /report_to/);
  refused(review("report_to: slack:user:U1"), /report_to/);
});

test("an icon is one emoji or one shortcode, and never the pause sign", () => {
  for (const icon of ["📦", "👩‍💻", "🇳🇱", "':parrot:'", "🅰️"]) assert.equal(one(review(`icon: ${icon}`)).problems.length, 0, icon);
  for (const icon of ["📦📦", "x", "'<!channel>'", "''", "7", "⏸️", "⏸"]) refused(review(`icon: ${icon}`), /icon/);
  // The pause sign with something added still looks like the pause sign.
  for (const extra of ["\ufe0f", "\ufe0e", "\u200d", "\u034f"]) refused(review(`icon: "⏸️${extra}"`), /icon/);
  refused(review(`icon: "🚀${"\u0301".repeat(5000)}"`), /icon/, undefined);
});

test("names are unique and plain", () => {
  const twice = parseRules(file(REVIEWS, REVIEWS), ["acme"]);
  assert.deepEqual([twice.rules.length, twice.problems.length], [1, 1]);
  assert.equal(parseRules(file("\n  - name: 'Bad <!here>'\n    event: review_requested\n    repos: [acme/web]\n    instructions: x"), ["acme"]).problems.length, 1);
});

test("files that cannot be used say why, without echoing content", () => {
  for (const [source, pattern] of [
    ["a: [", /not valid YAML/], ["", /empty/], ["version: 2\nreport_to: slack:channel:C1\nrules: []", /version/],
    ["version: 1\nrules: []", /report_to/], ["version: 1\nreport_to: slack:channel:C1\nrules: {}", /list/],
    ["version: 1\nreport_to: slack:channel:C1\nextra: 1\nrules: []", /top-level setting/],
    ["version: 1\nreport_to: slack:channel:C1\nx: &a [1]\nrules: *a", /not valid YAML|top-level/],
    ["version: 1\nreport_to: slack:channel:C1\nreport_to: slack:channel:C2\nrules: []", /`report_to` is written twice/],
    [file(REVIEWS) + "    instructions: Other.\n", /`instructions` is written twice/],
    ["version: 1\n<script>: 1\n<script>: 2\nreport_to: slack:channel:C1\nrules: []", /`\?script\?` is written twice/],
  ]) assert.match(parseRules(source, ["acme"]).fatal ?? "", pattern);
});

test("a value of the wrong kind refuses its rule and nothing else", () => {
  for (const event of ["[branch_updated]", "{toString: 1}", "{branch_updated: 1}", "7", "~", "true"]) {
    const got = parseRules(file(REVIEWS, `\n  - name: odd\n    event: ${event}\n    repos: [acme/web]\n    branches: [main]\n    instructions: x`), ["acme"]);
    assert.equal(got.fatal, undefined, event);
    assert.deepEqual(got.rules.map((r) => r.name), ["code-reviews"], `${event}: the good rule stays`);
    assert.match(got.problems[0].text, /`event` must be one of/, event);
  }
});

test("a file with very many settings is read in well under a second", () => {
  const many = Array.from({ length: 20_000 }, (_, i) => `k${i}: 1`).join("\n");
  const started = performance.now();
  const got = parseRules(`version: 1\nreport_to: slack:channel:C1\nrules: []\n${many}\n`, ["acme"]);
  assert.match(got.fatal, /top-level setting/);
  assert.ok(performance.now() - started < 1500, `took ${Math.round(performance.now() - started)} ms`);
});

test("a refused rule is reported where the file reports, not where that rule says", () => {
  const got = one("event: review_requested\nrepos: [elsewhere/web]\nreport_to: slack:channel:CQUIET\ninstructions: x");
  assert.equal(got.rules.length, 0);
  assert.equal(got.problems[0].reportTo.raw, "slack:channel:C1");
});

test("the same repository or author in two spellings is one entry", () => {
  const got = one("event: pr_checks_failed\nrepos: [acme/web, ACME/Web]\nauthors: [Octocat, octocat]\ninstructions: x");
  assert.deepEqual([got.rules[0].repos, got.rules[0].authors], [["acme/web"], ["octocat"]]);
});

test("the number of watched things is capped", () => {
  const branches = Array.from({ length: 51 }, (_, i) => `b${i}`).join(", ");
  refused(`event: branch_updated\nrepos: [acme/web]\nbranches: [${branches}]\ninstructions: x`, /more than 50/);
});

test("the store follows the file, and keeps the last good version across a restart", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ge-"));
  const path = join(dir, "github.yml");
  let committed = true;
  const make = () => createRulesStore({
    file: path, allowedRepos: ["acme"], lastGoodFile: join(dir, "state", "good.yml"),
    isCommitted: async () => committed, logger: { info() {}, warn() {} },
  });
  await writeFile(path, file(REVIEWS));
  let store = make();
  let got = await store.refresh();
  assert.deepEqual([got.changed, got.rules.length], [true, 1]);
  assert.equal((await store.refresh()).changed, false);

  await writeFile(path, file(REVIEWS, NIGHTLY));
  assert.deepEqual([(await store.refresh()).rules.length], [2], "a change applies on the next poll");

  await writeFile(path, "rules: [");
  got = await store.refresh();
  assert.deepEqual([got.rules.length, got.unreadable], [2, undefined], "one bad read is not reported yet");
  assert.match((await store.refresh()).unreadable, /not valid YAML/);

  store = make();
  assert.equal((await store.refresh()).rules.length, 2, "the last good rules survive a restart");

  committed = false;
  await writeFile(path, file(REVIEWS));
  await store.refresh();
  got = await store.refresh();
  assert.match(got.unreadable, /not committed/);
  assert.equal(got.rules.length, 2, "uncommitted rules are not used");
  committed = true;
  got = await store.refresh();
  assert.deepEqual([got.unreadable, got.rules.length], [undefined, 1]);
});

test("the rules path is only read when it is a regular file of a sane size", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ge-"));
  const path = join(dir, "github.yml");
  const store = createRulesStore({ file: path, allowedRepos: ["acme"], lastGoodFile: join(dir, "state", "good.yml"), logger: { info() {}, warn() {} } });
  await writeFile(path, file(REVIEWS));
  assert.equal((await store.refresh()).rules.length, 1);
  const refusal = async () => { await store.refresh(); return (await store.refresh()).unreadable; };

  await unlink(path);
  await new Promise((done) => { execFile("mkfifo", [path], done); });
  const pending = refusal();
  const answer = await Promise.race([pending, new Promise((done) => { setTimeout(() => done("still waiting"), 3000).unref(); })]);
  assert.match(String(answer), /not a regular file/, "a pipe must not hang the read");

  await unlink(path);
  await symlink("/dev/zero", path);
  assert.match(await refusal(), /not a regular file/, "a device must not flood it");

  await unlink(path);
  await writeFile(path, `version: 1\nreport_to: slack:channel:C1\nrules: []\n# ${"x".repeat(600 * 1024)}\n`);
  assert.match(await refusal(), /larger than 512 KiB/);

  await writeFile(path, file(REVIEWS, NIGHTLY));
  const back = await store.refresh();
  assert.deepEqual([back.unreadable, back.rules.length], [undefined, 2], "the last good rules stayed, and a good file is taken again");
});

test("a refused file is parsed once, not on every pass, and a failed save keeps the change", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ge-"));
  const path = join(dir, "github.yml");
  // The folder for the saved copy is a file, so saving it fails.
  await writeFile(join(dir, "state"), "in the way");
  const warned = [];
  const store = createRulesStore({ file: path, allowedRepos: ["acme"], lastGoodFile: join(dir, "state", "good.yml"), logger: { info() {}, warn: (m) => warned.push(m) } });
  await writeFile(path, file(REVIEWS));
  const first = await store.refresh();
  assert.deepEqual([first.changed, first.rules.length, warned.length], [true, 1, 1], "the rules are in use, and the failed save is logged");

  const many = Array.from({ length: 20_000 }, (_, i) => `k${i}: 1`).join("\n");
  await writeFile(path, `version: 1\nreport_to: slack:channel:C1\nrules: []\n${many}\n`);
  await store.refresh();
  const started = performance.now();
  for (let i = 0; i < 20; i += 1) assert.match((await store.refresh()).unreadable, /top-level setting/);
  assert.ok(performance.now() - started < 1000, `20 more passes took ${Math.round(performance.now() - started)} ms`);
});
