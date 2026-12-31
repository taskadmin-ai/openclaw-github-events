// Saved work of version 0.1, from before the shared engine. test/state-0.1.json holds states that
// 0.1.5 has written in many situations, with made-up repositories.

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { upgradeState } from "../src/adapter.js";
import { SHA, harness } from "./helpers.js";

const states = JSON.parse(await readFile(new URL("state-0.1.json", import.meta.url), "utf8"));
const take = (name) => {
  const { rules, config, clock, state } = states[name];
  const h = harness(rules, config);
  Object.assign(h, { clock, saved: JSON.stringify(state) });
  h.boot();
  return Object.assign(h, { old: state });
};

test("every state of 0.1 loads, and keeps its rounds, tries, threads, limits and notices", async () => {
  assert.ok(Object.keys(states).length >= 18);
  for (const name of Object.keys(states)) {
    const h = take(name);
    h.gh.down = true; // nothing new is learned, so what is there afterwards is what was taken over
    await h.tick(1000);
    const now = h.engine.state;
    for (const [key, item] of Object.entries(h.old.items)) {
      for (const part of ["status", "round", "attempt", "handled", "thread", "openedFor", "runId", "sessionKey", "url", "label", "rule"]) assert.deepEqual(now.items[key][part], item[part], `${name}: ${part} of ${key}`);
      assert.equal(now.items[key].data.repo, item.repo);
      assert.equal(now.items[key].mark?.reactionId, item.reactionId);
    }
    assert.deepEqual(now.days, h.old.days, name);
    assert.equal(h.sent.length, Object.values(h.old.notices).filter((n) => !n.sent).length, `${name}: no notice is posted a second time`);
    assert.equal(h.started.length, 0, name);
  }
});

test("a review from before is finished in its thread, and its reaction is taken down", async () => {
  const h = take("a review that is running");
  h.runs.run1 = "ok";
  await h.tick(); await h.tick();
  assert.equal(h.engine.state.items["review_requested:acme/web#1"].status, "done");
  assert.ok(h.gh.calls.some((c) => c === "DELETE /repos/acme/web/issues/1/reactions/7"));
  h.gh.reviews = [{ n: 1 }]; await h.tick();
  assert.deepEqual([h.sent.length, h.sent[0].text, h.sent[0].threadId], [1, "Review requested again (round 2).", "m1"]);
});

test("fix runs from before count towards the limit, and what was handled is not done again", async () => {
  const h = take("a pull request with two of three fixes");
  for (const c of ["2", "3", "4"]) { h.gh.failing = [{ n: 1, sha: SHA(c), author: "dependabot[bot]" }]; await h.tick(); h.end(); await h.tick(); }
  assert.equal(h.started.length, 1, "only the third one is left");
  assert.match(h.paused()[0], /I've had 3 attempts at this pull request/);
  const b = take("a branch that moved");
  b.gh.heads.main = SHA("b"); await b.tick(); await b.tick();
  assert.equal(b.started.length, 0);
  b.gh.heads.main = SHA("c"); await b.tick();
  assert.match(b.started[0].message, new RegExp(`compare/${SHA("b")}\\.\\.\\.${SHA("c")}`));
});

test("a state of the new kind is returned as it is, and a damaged old one is not made to look good", async () => {
  const h = take("everything at once");
  await h.tick();
  const mine = JSON.parse(h.saved);
  assert.equal(upgradeState(mine), mine);
  for (const nothing of [{}, undefined]) assert.equal(upgradeState(nothing), nothing);
  for (const change of [(s) => { s.items = []; }, (s) => { Object.values(s.items)[0].repo = "../../user"; }, (s) => { Object.values(s.items)[0].url = "https://evil.example/x"; }, (s) => { s.watches.x = null; }]) {
    const d = take("everything at once");
    const state = structuredClone(d.old); change(state);
    d.saved = JSON.stringify(state); d.boot();
    await assert.rejects(d.tick(), /the saved state cannot be used/, String(change));
    assert.deepEqual([d.started.length, d.sent.length], [0, 0]);
  }
});
