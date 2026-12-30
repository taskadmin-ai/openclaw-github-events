// The four event sources. Each turns GitHub answers into candidates: pieces of work with
// a stable key and a revision. No source starts anything, and none passes GitHub text on
// for anything but display.

import { GitHubError, RateLimited } from "./github.js";
import { ruleCoversRepo } from "./rules.js";

const PR_URL = /^https:\/\/github\.com\/([A-Za-z0-9-]{1,39})\/([A-Za-z0-9._-]{1,100})\/pull\/([0-9]{1,10})$/;
const SHA = /^[0-9a-f]{40,64}$/;
const FAILED = new Set(["failure", "timed_out", "startup_failure"]);
/** A check that never reports must not hide a failure for ever. */
const PENDING_GRACE_MS = 60 * 60 * 1000;
/** Check runs are read 100 at a time, up to this many pages for one commit. */
const CHECK_PAGES = 5;
/** After a refused check-runs call, workflow runs are used for this long before asking again. */
const CHECKS_RETRY_MS = 60 * 60 * 1000;

/**
 * @typedef {import("./rules.js").Rule} Rule
 * @typedef {{
 *   key: string, event: Rule["event"], rule: Rule, repo: string, revision: string,
 *   url: string, label: string, title?: string, author?: string, number?: number,
 *   workflow?: string, branch?: string, links?: string[], covers?: string[], fromBot?: boolean,
 * }} Candidate
 */

/** `{ repo, number, url }` for a well-formed pull request URL, otherwise undefined. @param {unknown} value */
export function parsePrUrl(value) {
  if (typeof value !== "string") return undefined;
  const m = PR_URL.exec(value);
  return m ? { repo: `${m[1]}/${m[2]}`.toLowerCase(), number: Number(m[3]), url: value } : undefined;
}

/** @param {string} q */
const search = (q) => `/search/issues?q=${encodeURIComponent(q)}&sort=updated&order=asc&per_page=100`;

/** One search query stays well below what a request line may hold. */
const MAX_SCOPE_LENGTH = 1500;

/**
 * The owners and repositories that review rules name, as search qualifiers, in as few
 * groups as fit. GitHub returns what matches any qualifier of a group. Without them, review
 * requests in repositories that no rule covers would fill the one page that is read.
 *
 * @param {Rule[]} rules @param {Set<string>} [skip] repositories that are known not to be there:
 *   a search that names only such ones is refused by GitHub
 * @returns {string[]}
 */
export function reviewScopes(rules, skip = new Set()) {
  const repos = new Set(rules.flatMap((rule) => rule.repos).filter((repo) => !skip.has(repo)));
  const owners = new Set([...repos].filter((repo) => repo.endsWith("/*")).map((repo) => repo.slice(0, -2)));
  const qualifiers = [
    ...[...owners].map((owner) => `user:${owner}`),
    // A repository under an owner that is searched as a whole needs no entry of its own.
    ...[...repos].filter((repo) => !repo.endsWith("/*") && !owners.has(repo.slice(0, repo.indexOf("/")))).map((repo) => `repo:${repo}`),
  ];
  /** @type {string[]} */ const groups = [];
  for (const qualifier of qualifiers) {
    const last = groups.at(-1);
    if (last !== undefined && last.length + 1 + qualifier.length <= MAX_SCOPE_LENGTH) groups[groups.length - 1] = `${last} ${qualifier}`;
    else groups.push(qualifier);
  }
  return groups;
}

/**
 * Open pull requests that wait for this account's review. The list is the queue: a pull
 * request leaves it when the review is submitted. The first rule that covers the
 * repository takes the request.
 *
 * GitHub's search treats internal repositories as a visibility of their own, so they get
 * their own query when the host allows them. Only the owners and repositories that the
 * rules name are searched: `scopes` holds them, see `reviewScopes`. A single `repo:` scope
 * asks for one repository, the way to find out whether a request through a team is gone.
 *
 * @param {import("./github.js").GitHub} github @param {Rule[]} rules
 * @param {{ includeTeamRequests: boolean, includeInternalRepos: boolean }} settings @param {string[]} scopes
 * @returns {Promise<{ candidates: Candidate[], read: number, left: number }>} `read` counts the
 *   open requests on the pages that were read, `left` the ones that did not fit on them
 */
export async function pollReviewRequests(github, rules, settings, scopes) {
  const who = settings.includeTeamRequests ? "review-requested:@me" : "user-review-requested:@me";
  /** @type {Map<string, Candidate>} */ const found = new Map();
  let read = 0;
  let left = 0;
  for (const visibility of settings.includeInternalRepos ? ["private", "internal"] : ["private"]) for (const scope of scopes) {
    const body = await github.get(search(`is:pr is:open is:${visibility} ${who} ${scope}`));
    if (!Array.isArray(body?.items)) throw new GitHubError("GitHub search returned no list", 200);
    // An incomplete list leaves requests out, and a request that is gone means "reviewed".
    if (body.incomplete_results === true) throw new GitHubError("GitHub search returned an incomplete list", 200);
    read += body.items.length;
    left += Math.max(0, (Number.isSafeInteger(body.total_count) ? body.total_count : 0) - body.items.length);
    for (const item of body.items) {
      const pr = parsePrUrl(item?.html_url);
      const rule = pr && rules.find((r) => ruleCoversRepo(r, pr.repo));
      if (!pr || !rule) continue;
      const key = `review_requested:${pr.repo}#${pr.number}`;
      found.set(key, {
        key, event: "review_requested", rule,
        repo: pr.repo, number: pr.number, url: pr.url, label: `${pr.repo}#${pr.number}`,
        revision: "requested", title: item.title, author: item.user?.login, fromBot: item.user?.type === "Bot",
      });
    }
  }
  return { candidates: [...found.values()], read, left };
}

/** The login of the account the token belongs to, in lower case. @param {import("./github.js").GitHub} github */
export async function whoAmI(github) {
  const body = await github.get("/user");
  if (typeof body?.login !== "string" || body.login === "") throw new GitHubError("GitHub did not say whose token this is", 200);
  return body.login.toLowerCase();
}

/**
 * Whether this account's review is still requested on one pull request. Unlike the search,
 * the answer does not depend on how many other requests are open. `undefined` means that
 * this call cannot tell: a team is requested, team requests count, and only the search
 * knows which teams the account is in.
 *
 * @param {import("./github.js").GitHub} github @param {{ repo: string, number: number }} pr
 * @param {string} login @param {{ includeTeamRequests: boolean }} settings
 * @returns {Promise<boolean | undefined>}
 */
export async function reviewStillRequested(github, { repo, number }, login, settings) {
  /** @type {any} */ let pr;
  try {
    pr = await github.get(`/repos/${repo}/pulls/${number}`);
  } catch (err) {
    if (err instanceof GitHubError && err.status === 404) return false; // gone, or out of the token's sight
    throw err;
  }
  if (pr?.state === "closed") return false;
  if (pr?.state !== "open" || !Array.isArray(pr.requested_reviewers)) throw new GitHubError("GitHub returned no pull request", 200);
  if (pr.requested_reviewers.some((/** @type {any} */ u) => String(u?.login).toLowerCase() === login)) return true;
  const teams = Array.isArray(pr.requested_teams) ? pr.requested_teams.length : 0;
  return settings.includeTeamRequests && teams > 0 ? undefined : false;
}

/**
 * Reads the checks of one commit. Fine-grained tokens cannot read check runs at all, so
 * without that access the workflow runs of the commit are used instead. Commit statuses
 * are read either way. A check counts as `running`, `failed` or neither.
 *
 * A refusal is remembered per repository and only for a while. A 403 can also be a passing
 * problem, and it must not turn check runs off everywhere until the next restart.
 *
 * @param {import("./github.js").GitHub} github @param {() => number} [now]
 */
export function createCheckReader(github, now = Date.now) {
  /** @type {Map<string, number>} Repositories whose check runs were refused, and when to ask again. */
  const refusedUntil = new Map();

  /** @param {string} repo @param {string} sha */
  async function checkRuns(repo, sha) {
    /** @type {any[]} */ const all = [];
    for (let page = 1; page <= CHECK_PAGES; page += 1) {
      const body = await github.poll(`/repos/${repo}/commits/${sha}/check-runs?per_page=100${page > 1 ? `&page=${page}` : ""}`);
      const runs = Array.isArray(body?.check_runs) ? body.check_runs : [];
      all.push(...runs);
      if (runs.length < 100) break;
    }
    return all.map((c) => ({
      running: c.status !== "completed", failed: FAILED.has(c.conclusion),
      link: c.app?.slug === "github-actions" && Number.isSafeInteger(c.id) ? `job:${c.id}` : "other",
    }));
  }

  /** @param {string} repo @param {string} sha */
  async function workflowRuns(repo, sha) {
    const body = await github.poll(`/repos/${repo}/actions/runs?head_sha=${sha}&per_page=100`);
    const latest = new Map(); // newest first, so the first one of each workflow and trigger counts
    for (const r of body?.workflow_runs ?? []) {
      const id = `${r.workflow_id}:${r.event}`;
      if (Number.isSafeInteger(r.id) && !latest.has(id)) latest.set(id, r);
    }
    // A rerun keeps the run ID, so the attempt belongs to the name of what failed.
    return [...latest.values()].map((r) => ({
      running: r.status !== "completed", failed: FAILED.has(r.conclusion),
      link: `run:${r.id}:${Number.isInteger(r.run_attempt) ? r.run_attempt : 1}`,
    }));
  }

  /** @param {string} repo @param {string} sha */
  return async function readChecks(repo, sha) {
    let checks;
    if ((refusedUntil.get(repo) ?? 0) <= now()) {
      try {
        checks = await checkRuns(repo, sha);
        refusedUntil.delete(repo);
      } catch (err) {
        if (!(err instanceof GitHubError) || err.status !== 403) throw err;
        refusedUntil.set(repo, now() + CHECKS_RETRY_MS);
      }
    }
    checks ??= await workflowRuns(repo, sha);
    const status = await github.poll(`/repos/${repo}/commits/${sha}/status?per_page=100`);
    for (const s of status?.statuses ?? []) checks.push({ running: s.state === "pending", failed: s.state === "failure" || s.state === "error", link: "other" });
    return checks;
  };
}

/**
 * Open pull requests in one repository whose checks have finished with at least one failure.
 * They are listed directly: GitHub's search can take long to notice a failed check.
 *
 * @param {import("./github.js").GitHub} github @param {ReturnType<typeof createCheckReader>} readChecks
 * @param {Rule} rule @param {string} repo
 * @param {{ now: number, waiting: Record<string, number> }} context `waiting` remembers since when a
 *   failing pull request has had unfinished checks
 * @returns {Promise<Candidate[]>}
 */
export async function pollFailingPullRequests(github, readChecks, rule, repo, { now, waiting }) {
  const prs = await github.poll(`/repos/${repo}/pulls?state=open&sort=updated&direction=desc&per_page=100`);
  if (!Array.isArray(prs)) throw new GitHubError("GitHub returned no list of pull requests", 200);
  /** @type {Candidate[]} */ const out = [];
  const stillWaiting = new Set();
  for (const item of prs) {
    const pr = parsePrUrl(item?.html_url);
    const sha = item?.head?.sha;
    const author = String(item?.user?.login ?? "").toLowerCase();
    if (!pr || pr.repo !== repo || typeof sha !== "string" || !SHA.test(sha)) continue;
    if (String(item.head?.repo?.full_name).toLowerCase() !== repo) continue; // a fork
    if (!author || !(rule.authors.includes("*") || rule.authors.includes(author))) continue;
    const checks = await readChecks(repo, sha);
    const failed = checks.filter((c) => c.failed);
    if (failed.length === 0) continue;
    if (checks.some((c) => c.running)) {
      const id = `${rule.name}:${repo}#${pr.number}@${sha}`;
      stillWaiting.add(id);
      waiting[id] ??= now;
      if (now - waiting[id] < PENDING_GRACE_MS) continue;
    }
    out.push({
      key: `pr_checks_failed:${rule.name}:${repo}#${pr.number}`, event: "pr_checks_failed", rule,
      repo, number: pr.number, url: pr.url, label: `${repo}#${pr.number}`,
      revision: sha, title: item.title, author: item.user.login, links: failed.map((c) => c.link),
    });
  }
  for (const id of Object.keys(waiting)) {
    if (id.startsWith(`${rule.name}:${repo}#`) && !stillWaiting.has(id)) delete waiting[id];
  }
  return out;
}

/** @param {any} job one job of a workflow run, as GitHub returned it */
const hasFailedStep = (job) =>
  job?.conclusion === "failure" && (!job.steps?.length || job.steps.some((/** @type {any} */ s) => s?.conclusion === "failure"));

/** Whether a step of a workflow run failed. @param {import("./github.js").GitHub} github @param {string} repo @param {string} runId */
async function runReallyFailed(github, repo, runId) {
  for (let page = 1; page <= 3; page += 1) {
    const body = await github.get(`/repos/${repo}/actions/runs/${runId}/jobs?filter=latest&per_page=100&page=${page}`);
    const jobs = Array.isArray(body?.jobs) ? body.jobs : [];
    if (jobs.some(hasFailedStep) || (page === 1 && jobs.length === 0)) return true;
    if (jobs.length < 100) return false;
  }
  return true;
}

/**
 * The part of a candidate that really failed, or undefined when none of it did. GitHub also
 * reports `failure` when a runner is shut down mid-job; then no step has failed. Asked once,
 * just before a run would start. Every workflow run is checked by itself, so a shutdown does
 * not hide a real failure next to it.
 *
 * @param {import("./github.js").GitHub} github @param {Candidate} candidate
 * @returns {Promise<Candidate | undefined>}
 */
export async function keepRealFailures(github, candidate) {
  if (candidate.event === "pr_checks_failed") {
    const links = candidate.links ?? [];
    if (links.length === 0 || links.length > 20 || links.includes("other")) return candidate;
    for (const link of links) {
      const [kind, id = ""] = link.split(":");
      if (kind === "run" ? await runReallyFailed(github, candidate.repo, id)
        : hasFailedStep(await github.get(`/repos/${candidate.repo}/actions/jobs/${id}`))) return candidate;
    }
    return undefined;
  }
  if (candidate.event !== "workflow_failed") return candidate;
  const real = [];
  for (const revision of candidate.covers ?? [candidate.revision]) {
    const runId = revision.split(":")[0] ?? "";
    if (await runReallyFailed(github, candidate.repo, runId)) real.push(`https://github.com/${candidate.repo}/actions/runs/${runId}`);
  }
  return real.length ? { ...candidate, url: real.at(-1) ?? candidate.url, links: real.slice(-5) } : undefined;
}

/**
 * Failed runs of one workflow file on one branch, oldest first. Runs from pull requests and
 * forks are left out: a fork's own `main` would otherwise look like the repository's.
 *
 * @param {import("./github.js").GitHub} github @param {{ repo: string, workflow: string, branch: string }} watch
 */
export async function pollWorkflow(github, { repo, workflow, branch }) {
  const body = await github.poll(
    `/repos/${repo}/actions/workflows/${workflow}/runs?branch=${encodeURIComponent(branch)}` +
      "&status=failure&exclude_pull_requests=true&per_page=30",
  );
  /** @type {any[]} */ const runs = Array.isArray(body?.workflow_runs) ? body.workflow_runs : [];
  return runs
    .filter((r) => Number.isSafeInteger(r?.id) && Number.isInteger(r.run_attempt) && r.head_branch === branch &&
      !String(r.event).startsWith("pull_request") && String(r.head_repository?.full_name).toLowerCase() === repo)
    .map((r) => ({
      revision: `${r.id}:${r.run_attempt}`,
      url: `https://github.com/${repo}/actions/runs/${r.id}`,
      finishedAt: Date.parse(r.updated_at) || 0,
    }))
    .reverse();
}

/** The commit a branch points at. @param {import("./github.js").GitHub} github @param {{ repo: string, branch: string }} watch */
export async function pollBranch(github, { repo, branch }) {
  const body = await github.poll(`/repos/${repo}/git/ref/heads/${branch.split("/").map(encodeURIComponent).join("/")}`);
  const sha = body?.object?.sha;
  if (body?.ref !== `refs/heads/${branch}` || typeof sha !== "string" || !SHA.test(sha)) throw new GitHubError("GitHub returned no commit for the branch", 200);
  return sha;
}

export { GitHubError, RateLimited };
