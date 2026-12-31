#!/usr/bin/env node
// Checks a rules file without running anything. For a pre-merge check in the repository
// that holds the rules:
//   node bin/check-rules.js events/github.yml [allowed owner or repository ...]

import { readFile } from "node:fs/promises";
import { checkRulesFile } from "openclaw-events-core";
import { parseRules } from "../src/rules.js";

const [file, ...allowed] = process.argv.slice(2);
if (!file) {
  console.error("usage: check-rules.js <rules.yml> [allowed owner or owner/repo ...]");
  process.exit(2);
}
// Without an allowlist every owner in the file counts as allowed. The host still has its own.
const source = await readFile(file, "utf8").catch(() => "");
const owners = [...source.matchAll(/([A-Za-z0-9-]+)\/[A-Za-z0-9._*-]+/g)].map((m) => (m[1] ?? "").toLowerCase());
process.exit(await checkRulesFile(file, (text) => parseRules(text, allowed.length ? allowed.map((a) => a.toLowerCase()) : owners)));
