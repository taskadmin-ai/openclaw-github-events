// What a GitHub rule can say. The file, its channel and what every rule has are the shared core's part.

import { parseRulesFile, stringList } from "openclaw-events-core";

const MAX_WATCHES = 50;
/** "." and ".." are no repository names: in a request path they would point somewhere else. */
const REPO = /^([A-Za-z0-9](?:[A-Za-z0-9-]{0,38}))\/(\*|(?!\.{1,2}$)[A-Za-z0-9._-]{1,100})$/;
const WORKFLOW = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,120}\.ya?ml$/;
const BRANCH = /^(?!.*(?:\.\.|\/\/|@\{))[A-Za-z0-9_][A-Za-z0-9._\/+#@-]{0,200}$/;
const AUTHOR = /^(?:\*|[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})(?:\[bot\])?)$/;

/**
 * @typedef {"review_requested" | "workflow_failed" | "pr_checks_failed" | "branch_updated"} EventName
 * @typedef {{ event: EventName, repos: string[], workflows: string[], branches: string[], authors: string[] }} GitHubFields
 * @typedef {import("openclaw-events-core").Rule<GitHubFields>} Rule
 */

/**
 * Each event's icon, and the fields it needs besides repos and what every rule has.
 * @type {Record<EventName, { icon: string, extra: Array<"workflows" | "branches" | "authors"> }>}
 */
const EVENTS = {
  review_requested: { icon: "👀", extra: [] },
  workflow_failed: { icon: "🔴", extra: ["workflows", "branches"] },
  pr_checks_failed: { icon: "🔧", extra: ["authors"] },
  branch_updated: { icon: "🔄", extra: ["branches"] },
};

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
 * @param {any} raw @param {EventName} event @param {string[]} allowedRepos
 * @returns {{ fields: GitHubFields, error?: undefined } | { error: string, fields?: undefined }}
 */
function parseFields(raw, event, allowedRepos) {
  const { extra } = EVENTS[event];
  const repos = stringList(raw.repos, REPO, "repos", "acme/api");
  if (repos.error !== undefined) return { error: repos.error };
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
    if (parsed.error !== undefined) return { error: parsed.error };
    lists[field] = parsed.list;
  }

  // These apps open pull requests under a name that ends in "[bot]". Without it the rule
  // would load and never match anything.
  const app = lists.authors.find((author) => ["dependabot", "renovate", "github-actions"].includes(author.toLowerCase()));
  if (app) return { error: `\`authors\` has \`${app}\`, which opens no pull requests. The account is called \`${app.toLowerCase()}[bot]\`` };

  return { fields: {
    event, repos: [...new Set(repos.list.map((r) => r.toLowerCase()))],
    workflows: lists.workflows, branches: lists.branches, authors: [...new Set(lists.authors.map((a) => a.toLowerCase()))],
  } };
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

/** @param {Rule} rule @param {Rule[]} earlier @returns {string | undefined} why it cannot stand next to the rules before it */
function conflict(rule, earlier) {
  // The first review rule that covers a repository takes its requests. A later one that
  // has nothing left to take would load and never be used.
  const shadow = rule.event === "review_requested" ? shadowedBy(rule, earlier) : undefined;
  if (shadow) return `it is never used: the rule \`${shadow}\` comes first and already takes every repository it names. Put the more specific rule first`;
  if (earlier.reduce((sum, r) => sum + watchCount(r), watchCount(rule)) > MAX_WATCHES) return `the file watches more than ${MAX_WATCHES} workflows, branches and repositories`;
  const taken = rule.event === "pr_checks_failed" && earlier.find((other) => other.event === "pr_checks_failed" && sharePullRequests(other, rule));
  return taken ? `the rule \`${taken.name}\` already covers some of these pull requests. Give each rule its own repositories or authors` : undefined;
}

/** @param {string} source @param {string[]} allowedRepos */
export function parseRules(source, allowedRepos) {
  return parseRulesFile(source, /** @type {import("openclaw-events-core").RulesFormat<GitHubFields>} */ ({
    events: Object.fromEntries(Object.entries(EVENTS).map(([name, { icon, extra }]) => [name, { icon, fields: ["repos", ...extra] }])),
    parseFields: (raw, event) => parseFields(raw, /** @type {EventName} */ (event), allowedRepos),
    conflict,
  }));
}
