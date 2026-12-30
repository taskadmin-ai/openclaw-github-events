// The rules file: what starts the agent. Parsing and validation only, no I/O except in
// createRulesStore. Every value that later reaches a GitHub path, a search query or a
// chat message is checked here against a narrow pattern.

import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { mkdir, open, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { isScalar, parseDocument, visit } from "yaml";
import { PAUSE_ICON, count, errorText } from "./messages.js";

export const DEFAULT_ICONS = {
  review_requested: "👀",
  workflow_failed: "🔴",
  pr_checks_failed: "🔧",
  branch_updated: "🔄",
};

const MAX_RULES = 50;
const MAX_WATCHES = 50;
const MAX_INSTRUCTIONS = 8000;
/** The largest rules file that is read. 50 rules with the longest instructions come to about 400 KiB. */
const MAX_FILE_BYTES = 512 * 1024;
/** An emoji can be several code points: a flag, a family, a skin tone. None is longer than this. */
const MAX_ICON_LENGTH = 20;

const NAME = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/;
/** "." and ".." are no repository names: in a request path they would point somewhere else. */
const REPO = /^([A-Za-z0-9](?:[A-Za-z0-9-]{0,38}))\/(\*|(?!\.{1,2}$)[A-Za-z0-9._-]{1,100})$/;
const WORKFLOW = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,120}\.ya?ml$/;
const BRANCH = /^(?!.*(?:\.\.|\/\/|@\{))[A-Za-z0-9_][A-Za-z0-9._\/+#@-]{0,200}$/;
const AUTHOR = /^(?:\*|[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})(?:\[bot\])?)$/;
const REPORT_TO = /^(slack|discord):channel:([A-Za-z0-9]{1,40})$/;
const SHORTCODE = /^:[a-z0-9_+-]{1,64}:$/;

/**
 * Fields each event needs besides name, event, repos and instructions.
 * @type {Record<keyof typeof DEFAULT_ICONS, Array<"workflows" | "branches" | "authors">>}
 */
const EVENT_FIELDS = {
  review_requested: [],
  workflow_failed: ["workflows", "branches"],
  pr_checks_failed: ["authors"],
  branch_updated: ["branches"],
};
const COMMON_FIELDS = ["name", "event", "repos", "instructions", "icon", "report_to"];

/**
 * @typedef {{ channel: string, id: string, raw: string }} ReportTo
 * @typedef {{
 *   name: string, event: keyof typeof DEFAULT_ICONS, icon: string, reportTo: ReportTo,
 *   repos: string[], workflows: string[], branches: string[], authors: string[], instructions: string,
 * }} Rule
 * @typedef {{ id: string, rule?: string, text: string, reportTo?: ReportTo }} Problem
 */

/** @param {string} value */
function isIcon(value) {
  if (SHORTCODE.test(value)) return true;
  const graphemes = [...new Intl.Segmenter("en", { granularity: "grapheme" }).segment(value)];
  return graphemes.length === 1 && /\p{Extended_Pictographic}|\p{Regional_Indicator}|\u20e3/u.test(value);
}

/** @param {unknown} value @returns {ReportTo | undefined} */
export function parseReportTo(value) {
  const m = typeof value === "string" ? REPORT_TO.exec(value.trim()) : null;
  if (!m) return undefined;
  const [raw = "", channel = "", id = ""] = m;
  return { channel, id, raw };
}

/**
 * True when `repo` ("acme/api" or "acme/*") lies inside the host's allowlist.
 * @param {string} repo @param {string[]} allowedRepos
 */
export function isRepoAllowed(repo, allowedRepos) {
  const lower = repo.toLowerCase();
  const owner = lower.split("/")[0] ?? "";
  return allowedRepos.includes(owner) || allowedRepos.includes(`${owner}/*`) ||
    (!lower.endsWith("/*") && allowedRepos.includes(lower));
}

/** True when a full repository name matches one of a rule's `repos`. @param {Pick<Rule, "repos">} rule @param {string} repo */
export function ruleCoversRepo(rule, repo) {
  const lower = repo.toLowerCase();
  return rule.repos.some((r) => r === lower || (r.endsWith("/*") && lower.startsWith(r.slice(0, -1))));
}

/**
 * @param {unknown} value @param {RegExp} pattern @param {string} field @param {string} example
 * @returns {{ list: string[] } | { error: string, list?: undefined }}
 */
function stringList(value, pattern, field, example) {
  if (!Array.isArray(value) || value.length === 0) return { error: `\`${field}\` must be a list with at least one entry` };
  const bad = value.find((v) => typeof v !== "string" || !pattern.test(v));
  if (bad !== undefined) return { error: `\`${field}\` has an entry that is not valid. Use exact names, for example ${example}` };
  return { list: [...new Set(value)] };
}

/**
 * @param {any} raw one entry of `rules`, as the YAML parser returned it
 * @param {ReportTo} fallback @param {string[]} allowedRepos
 * @returns {{ rule?: Rule, error?: string }}
 */
function parseRule(raw, fallback, allowedRepos) {
  if (typeof raw.event !== "string" || !Object.hasOwn(EVENT_FIELDS, raw.event)) {
    return { error: `\`event\` must be one of ${Object.keys(EVENT_FIELDS).map((name) => `\`${name}\``).join(", ")}` };
  }
  /** @type {keyof typeof EVENT_FIELDS} */ const event = raw.event;
  const extra = EVENT_FIELDS[event];
  const unknown = Object.keys(raw).find((k) => !COMMON_FIELDS.includes(k) && !(/** @type {string[]} */ (extra)).includes(k));
  if (unknown) return { error: `\`${String(unknown).replace(/[^\w-]/g, "?").slice(0, 40)}\` is not a setting for \`${raw.event}\`` };

  const repos = stringList(raw.repos, REPO, "repos", "acme/api");
  if (!repos.list) return { error: repos.error };
  for (const repo of repos.list) {
    if (raw.event !== "review_requested" && repo.endsWith("/*")) return { error: `\`${raw.event}\` needs exact repositories, not \`${repo}\`` };
    if (!isRepoAllowed(repo, allowedRepos)) return { error: `\`${repo}\` is not a repository this agent's host allows` };
  }

  /** @type {{ workflows: string[], branches: string[], authors: string[] }} */
  const lists = { workflows: [], branches: [], authors: [] };
  /** @type {Record<"workflows" | "branches" | "authors", [RegExp, string]>} */
  const checks = {
    workflows: [WORKFLOW, "ci.yml"], branches: [BRANCH, "main"], authors: [AUTHOR, "dependabot[bot]"],
  };
  for (const field of extra) {
    const parsed = stringList(raw[field], checks[field][0], field, checks[field][1]);
    if (!parsed.list) return { error: parsed.error };
    lists[field] = parsed.list;
  }

  // These apps open pull requests under a name that ends in "[bot]". Without it the rule
  // would load and never match anything.
  const app = lists.authors.find((author) => ["dependabot", "renovate", "github-actions"].includes(author.toLowerCase()));
  if (app) return { error: `\`authors\` has \`${app}\`, which opens no pull requests. The account is called \`${app.toLowerCase()}[bot]\`` };

  if (typeof raw.instructions !== "string" || raw.instructions.trim() === "") return { error: "`instructions` is missing" };
  if (raw.instructions.length > MAX_INSTRUCTIONS) return { error: `\`instructions\` is longer than ${MAX_INSTRUCTIONS} characters. Move the detail to a skill` };

  let icon = DEFAULT_ICONS[event];
  if (raw.icon !== undefined) {
    if (typeof raw.icon !== "string" || [...raw.icon.trim()].length > MAX_ICON_LENGTH || !isIcon(raw.icon.trim())) return { error: "`icon` must be one emoji or one :shortcode:" };
    icon = raw.icon.trim();
    // Whatever is added to it: the pause sign itself is never a rule's icon.
    if (icon.includes(PAUSE_ICON.replace("\ufe0f", ""))) return { error: `\`icon\` cannot be ${PAUSE_ICON}, which marks limits and failures` };
  }

  const reportTo = raw.report_to === undefined ? fallback : parseReportTo(raw.report_to);
  if (!reportTo) return { error: "`report_to` must look like slack:channel:C0123456789 or discord:channel:123456789" };

  return {
    rule: {
      name: raw.name, event, icon, reportTo,
      repos: [...new Set(repos.list.map((r) => r.toLowerCase()))],
      workflows: lists.workflows, branches: lists.branches,
      authors: [...new Set(lists.authors.map((a) => a.toLowerCase()))],
      instructions: raw.instructions.trim(),
    },
  };
}

/**
 * The name of an earlier review rule that leaves this one nothing to take, or undefined.
 * @param {Rule} rule @param {Rule[]} earlier
 */
function shadowedBy(rule, earlier) {
  const reviews = earlier.filter((other) => other.event === "review_requested");
  /** @param {string} repo */
  const takenBy = (repo) => reviews.find((other) => other.repos.includes(repo) || (!repo.endsWith("/*") && ruleCoversRepo(other, repo)));
  return rule.repos.every((repo) => takenBy(repo)) ? takenBy(rule.repos[0] ?? "")?.name : undefined;
}

/**
 * Whether two `pr_checks_failed` rules could both take the same pull request. Fix attempts
 * are counted per rule, so two such rules would give one pull request twice the host's limit.
 * @param {Rule} a @param {Rule} b
 */
function sharePullRequests(a, b) {
  return a.repos.some((repo) => b.repos.includes(repo)) &&
    (a.authors.includes("*") || b.authors.includes("*") || a.authors.some((author) => b.authors.includes(author)));
}

/** How many separate things a rule polls GitHub for. @param {Rule} rule */
function watchCount(rule) {
  if (rule.event === "workflow_failed") return rule.repos.length * rule.workflows.length * rule.branches.length;
  if (rule.event === "branch_updated") return rule.repos.length * rule.branches.length;
  return rule.event === "pr_checks_failed" ? rule.repos.length : 0;
}

/**
 * The first key that is written twice in one mapping, made safe to show, or undefined. One
 * pass over the document. @param {import("yaml").Document} doc
 */
function repeatedKey(doc) {
  /** @type {string | undefined} */ let found;
  visit(doc, {
    Map(_, map) {
      const seen = new Set();
      for (const pair of map.items) {
        const key = isScalar(pair.key) ? String(pair.key.value) : JSON.stringify(pair.key);
        if (seen.has(key)) {
          found = key.replace(/[^\w-]/g, "?").slice(0, 40);
          return visit.BREAK;
        }
        seen.add(key);
      }
      return undefined;
    },
  });
  return found;
}

/**
 * Parse a rules file. `fatal` means nothing in the file can be used. Otherwise the valid
 * rules are returned, with one problem per refused rule.
 *
 * @param {string} source @param {string[]} allowedRepos
 * @returns {{ fatal?: string, reportTo?: ReportTo, rules: Rule[], problems: Problem[] }}
 */
export function parseRules(source, allowedRepos) {
  /** @param {string} fatal */
  const none = (fatal) => ({ fatal, rules: [], problems: [] });
  /** @type {any} */ let data;
  try {
    // The parser's own check for repeated keys takes time that grows with the square of their
    // number, which a file with many keys turns into seconds. They are checked below instead.
    const doc = parseDocument(source, { uniqueKeys: false });
    const twice = doc.errors.length ? undefined : repeatedKey(doc);
    if (twice !== undefined) return none(`the setting \`${twice}\` is written twice in one place`);
    if (doc.errors.length) {
      const line = doc.errors[0]?.linePos?.[0]?.line;
      return none(`it is not valid YAML${line ? ` (line ${line})` : ""}`);
    }
    data = doc.toJS({ maxAliasCount: 0 });
  } catch {
    return none("it is not valid YAML");
  }
  if (!data || typeof data !== "object" || Array.isArray(data)) return none("it is empty or not a list of settings");
  if (data.version !== 1) return none("`version` must be 1");
  const unknown = Object.keys(data).find((k) => !["version", "report_to", "rules"].includes(k));
  if (unknown) return none("it has a top-level setting other than version, report_to and rules");
  const reportTo = parseReportTo(data.report_to);
  if (!reportTo) return none("the top-level `report_to` is missing or does not look like slack:channel:C0123456789");
  if (!Array.isArray(data.rules)) return none("`rules` must be a list");
  if (data.rules.length > MAX_RULES) return none(`it has more than ${MAX_RULES} rules`);

  /** @type {Rule[]} */ const rules = [];
  /** @type {Problem[]} */ const problems = [];
  const names = new Set();
  let watches = 0;
  data.rules.forEach((/** @type {any} */ raw, /** @type {number} */ index) => {
    const named = raw && typeof raw === "object" && typeof raw.name === "string" && NAME.test(raw.name) ? raw.name : undefined;
    /** @param {string} text */
    const refuse = (text) => problems.push({
      id: `rule:${named ?? index + 1}`, rule: named, text,
      reportTo, // the file's own channel: a rule that is refused does not choose who hears about it
    });
    if (!named) return refuse(`rule number ${index + 1} needs a \`name\` in lower case letters, digits and hyphens`);
    if (names.has(named)) return refuse("another rule already has this name");
    names.add(named);
    let rule, error;
    try {
      ({ rule, error } = parseRule(raw, reportTo, allowedRepos));
    } catch {
      error = "it has a value of a kind that no setting takes"; // nothing in a file may stop the others
    }
    if (!rule) return refuse(error ?? "it is not valid");
    // The first review rule that covers a repository takes its requests. A later one that
    // has nothing left to take would load and never be used.
    const shadow = rule.event === "review_requested" ? shadowedBy(rule, rules) : undefined;
    if (shadow) return refuse(`it is never used: the rule \`${shadow}\` comes first and already takes every repository it names. Put the more specific rule first`);
    if (watches + watchCount(rule) > MAX_WATCHES) return refuse(`the file watches more than ${MAX_WATCHES} workflows, branches and repositories`);
    const taken = rule.event === "pr_checks_failed" && rules.find((other) => other.event === "pr_checks_failed" && sharePullRequests(other, rule));
    if (taken) return refuse(`the rule \`${taken.name}\` already covers some of these pull requests. Give each rule its own repositories or authors`);
    watches += watchCount(rule);
    rules.push(rule);
  });
  return { reportTo, rules, problems };
}

/**
 * Keeps the current rules. Reads the file on every call, so a change applies on the next
 * poll. When the file cannot be used, the last good version stays active, also across a
 * restart.
 *
 * @param {{
 *   file: string, allowedRepos: string[], lastGoodFile: string,
 *   isCommitted?: (file: string, bytes: Uint8Array) => Promise<boolean>, logger: { info(m: string): void, warn(m: string): void },
 * }} options
 */
export function createRulesStore({ file, allowedRepos, lastGoodFile, isCommitted, logger }) {
  let hash = "";
  let failures = 0;
  /** @type {ReturnType<typeof parseRules>} */
  let current = { rules: [], problems: [] };
  /** The last content that was parsed and what came of it, so a refused file is not parsed again on every pass. */
  let tried = { hash: "", result: /** @type {ReturnType<typeof parseRules> | undefined} */ (undefined) };

  async function useLastGood() {
    if (current.reportTo) return;
    try {
      const saved = parseRules(await readFile(lastGoodFile, "utf8"), allowedRepos);
      if (!saved.fatal) current = saved;
    } catch { /* nothing saved yet */ }
  }

  /**
   * The bytes of the rules file, or why it is not read. The path is opened without waiting and
   * then checked through the open file, so a pipe or a device in its place can neither hang
   * the read nor flood it, also when the path is swapped in between.
   *
   * @returns {Promise<{ bytes: Buffer, fatal?: undefined } | { fatal: string, bytes?: undefined }>}
   */
  async function read() {
    let handle;
    try {
      handle = await open(file, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
      const info = await handle.stat();
      if (!info.isFile()) return { fatal: "it is not a regular file" };
      if (info.size > MAX_FILE_BYTES) return { fatal: `it is larger than ${MAX_FILE_BYTES / 1024} KiB` };
      const bytes = await handle.readFile();
      if (bytes.length > MAX_FILE_BYTES) return { fatal: `it is larger than ${MAX_FILE_BYTES / 1024} KiB` };
      return { bytes };
    } catch {
      return { fatal: "it cannot be read" };
    } finally {
      await handle?.close().catch(() => {});
    }
  }

  return {
    /** @returns {Promise<{ reportTo?: ReportTo, rules: Rule[], problems: Problem[], changed: boolean, unreadable?: string }>} */
    async refresh() {
      const got = await read();
      let fatal = got.fatal;
      const bytes = got.bytes ?? Buffer.alloc(0);
      const nextHash = createHash("sha256").update(bytes).digest("hex");
      if (!fatal && nextHash === hash) {
        failures = 0;
        return { ...current, changed: false };
      }
      let parsed;
      if (!fatal && isCommitted && !(await isCommitted(file, bytes))) fatal = "it has changes that are not committed to Git";
      if (!fatal) {
        if (tried.hash !== nextHash) {
          let result;
          try {
            result = parseRules(bytes.toString("utf8"), allowedRepos);
          } catch {
            result = { fatal: "it cannot be understood as a rules file", rules: [], problems: [] };
          }
          tried = { hash: nextHash, result };
        }
        parsed = tried.result;
        fatal = parsed?.fatal;
      }
      if (fatal || !parsed) {
        failures += 1;
        await useLastGood();
        // A checkout being updated can look broken for a moment, so report from the second time on.
        return { ...current, changed: false, ...(failures > 1 ? { unreadable: fatal } : {}) };
      }
      failures = 0;
      hash = nextHash;
      current = parsed;
      try {
        await mkdir(dirname(lastGoodFile), { recursive: true });
        await writeFile(`${lastGoodFile}.tmp`, bytes, { mode: 0o600 });
        await rename(`${lastGoodFile}.tmp`, lastGoodFile);
      } catch (err) {
        // The new rules are in use either way. Only the copy for the next restart is missing.
        logger.warn(`github-events: could not save the rules as the last good version: ${errorText(err)}`);
      }
      logger.info(`github-events: loaded ${count(parsed.rules.length, "rule")}, refused ${parsed.problems.length}`);
      return { ...current, changed: true };
    },
  };
}
