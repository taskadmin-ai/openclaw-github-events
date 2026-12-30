import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createRulesStore, parseRules } from "../src/rules.js";
import { reviewScopes } from "../src/sources.js";
import { DEPS, DOCS, NIGHTLY, REVIEWS, file } from "./helpers.js";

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

test("typos and wrong values are refused, not ignored", () => {
  refused(review("instruction: y"), /`instruction` is not a setting/);
  refused(review("workflows: [a.yml]"), /`workflows` is not a setting for review_requested/);
  refused("event: pushed\nrepos: [acme/web]\ninstructions: x", /event/);
  refused("event: review_requested\nrepos: [acme/web]", /instructions/);
  refused(review("report_to: C0123"), /report_to/);
  refused(review("report_to: slack:user:U1"), /report_to/);
});

test("an icon is one emoji or one shortcode, and never the pause sign", () => {
  for (const icon of ["📦", "👩‍💻", "🇳🇱", "':parrot:'", "🅰️"]) assert.equal(one(review(`icon: ${icon}`)).problems.length, 0, icon);
  for (const icon of ["📦📦", "x", "'<!channel>'", "''", "7", "⏸️", "⏸"]) refused(review(`icon: ${icon}`), /icon/);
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
  ]) assert.match(parseRules(source, ["acme"]).fatal ?? "", pattern);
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
