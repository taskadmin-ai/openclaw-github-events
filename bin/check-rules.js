#!/usr/bin/env node
// Checks a rules file without running anything. For a pre-merge check in the repository
// that holds the rules:
//   node bin/check-rules.js events/github.yml [allowed owner or repository ...]

import { readFile } from "node:fs/promises";
import { count } from "../src/messages.js";
import { parseRules } from "../src/rules.js";

const [file, ...allowed] = process.argv.slice(2);
if (!file) {
  console.error("usage: check-rules.js <rules.yml> [allowed owner or owner/repo ...]");
  process.exit(2);
}
const source = await readFile(file, "utf8").catch(() => undefined);
if (source === undefined) {
  console.error(`${file}: cannot be read`);
  process.exit(1);
}
// Without an allowlist every owner in the file counts as allowed. The host still has its own.
const owners = [...source.matchAll(/([A-Za-z0-9-]+)\/[A-Za-z0-9._*-]+/g)].map((m) => (m[1] ?? "").toLowerCase());
const { fatal, rules, problems } = parseRules(source, allowed.length ? allowed.map((a) => a.toLowerCase()) : owners);
if (fatal) console.error(`${file}: ${fatal}`);
for (const p of problems) console.error(`${file}: ${p.rule ?? "rule"}: ${p.text}`);
if (fatal || problems.length) process.exit(1);
console.log(`${file}: ${count(rules.length, "rule")} OK`);
