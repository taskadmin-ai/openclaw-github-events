import { createEngine, threadSessionKey } from "openclaw-events-core";
import { createGitHubAdapter } from "../src/adapter.js";
import { createGitHub, createPrivateCheck } from "../src/github.js";
import { parseRules } from "../src/rules.js";
import { resolveSettings } from "../src/settings.js";

export const SHA = (c) => c.repeat(40);
export const T0 = Date.UTC(2030, 0, 15, 12, 0, 0);

export const REVIEWS = `
  - name: code-reviews
    event: review_requested
    repos: [acme/*]
    instructions: Review it.`;
export const NIGHTLY = `
  - name: nightly
    event: workflow_failed
    repos: [acme/web]
    workflows: [nightly.yml]
    branches: [main]
    instructions: Find the cause.`;
export const DEPS = `
  - name: deps
    event: pr_checks_failed
    repos: [acme/web]
    authors: ["dependabot[bot]"]
    instructions: Fix it.`;
export const DOCS = `
  - name: docs
    event: branch_updated
    repos: [acme/web]
    branches: [main]
    instructions: Update docs.`;

export const file = (...rules) => `version: 1\nreport_to: slack:channel:C1\nrules:${rules.join("")}\n`;

/** A pretend GitHub. Tests change `gh` and look at `gh.calls`. */
export function fakeGitHub() {
  const gh = {
    calls: [], down: false, status: 0, headers: {}, visibility: { "acme/web": "private", "acme/api": "private" },
    reviews: [], failing: [], runs: [], jobs: {}, heads: { main: SHA("a") }, prState: "open", comments: [], commentsDown: false,
    missingWorkflow: false, noChecks: false, etagHits: 0, incomplete: false, reviewTotal: undefined,
    pageSize: 100, repoSearchDown: false, pullDown: false, otherTeams: false, commentStatus: 0, reactionStatus: 0, message: undefined, pullStatus: 0,
  };
  /** The repository of a pull request the way the API addresses it. Its link keeps the capital letters. */
  const nameOf = (p) => (p.repo ?? "acme/web").toLowerCase();
  const pr = (p) => ({
    html_url: `https://github.com/${p.repo ?? "acme/web"}/pull/${p.n}`, node_id: `N${p.n}`, title: p.title ?? "A title",
    user: { login: p.author ?? "octocat", type: p.bot ? "Bot" : "User" },
  });
  gh.fetch = async (url, init) => {
    const path = decodeURIComponent(String(url).replace("https://api.github.com", ""));
    gh.calls.push(`${init.method} ${path}`);
    if (gh.down) throw new TypeError("network");
    const reply = (body, status = 200, headers = {}) =>
      new Response(status === 204 || status === 304 ? null : JSON.stringify(body), { status, headers: { ...gh.headers, ...headers } });
    if (gh.status) return reply(gh.message ? { message: gh.message } : {}, gh.status);
    let m;
    if (path.startsWith("/search/issues")) {
      if (gh.incomplete) return reply({ total_count: gh.reviews.length, incomplete_results: true, items: [] });
      // `is:internal` finds internal repositories only. `is:private` finds the rest, public ones
      // included: a search that says too much, so that the check before every start is tested too.
      const internal = path.includes(" is:internal ");
      // As GitHub does: what is in any of the named owners and repositories. Ones it cannot
      // find are left out, and a search that names only such ones is refused.
      const repos = [...path.matchAll(/ repo:([^ &]+)/g)].map((q) => q[1]);
      const owners = [...path.matchAll(/ user:([^ &]+)/g)].map((q) => q[1]);
      const oneRepo = repos.length === 1 && owners.length === 0 ? repos[0] : undefined; // how the engine asks about a single request
      if (oneRepo && gh.repoSearchDown) return reply({}, 502);
      const known = Object.keys(gh.visibility);
      const scoped = repos.length + owners.length > 0;
      if (scoped && !repos.some((r) => known.includes(r)) && !owners.some((o) => known.some((r) => r.startsWith(`${o}/`)))) return reply({ message: "Validation Failed" }, 422);
      const inScope = (/** @type {string} */ r) => !scoped || repos.includes(r) || owners.includes(r.slice(0, r.indexOf("/")));
      const found = gh.reviews.filter((p) => (gh.visibility[nameOf(p)] === "internal") === internal && inScope(nameOf(p)));
      const total = oneRepo ? found.length : gh.reviewTotal ?? found.length;
      return reply({ total_count: total, incomplete_results: false, items: found.slice(0, gh.pageSize).map(pr) });
    }
    if ((m = /^\/repos\/([^/]+\/[^/]+)\/pulls\?/.exec(path))) {
      return reply(gh.failing.filter((p) => nameOf(p) === m[1]).map((p) => ({
        ...pr(p), head: { sha: p.sha, repo: { full_name: p.fork ? "stranger/web" : m[1] } },
      })));
    }
    const commit = (sha) => gh.failing.find((p) => p.sha === sha) ?? {};
    if ((m = /\/commits\/(\w+)\/check-runs/.exec(path))) {
      if (gh.noChecks) return reply({}, 403);
      const page = Number(/[?&]page=(\d+)/.exec(path)?.[1] ?? 1);
      const checks = commit(m[1]).checks ?? [];
      return reply({ total_count: checks.length, check_runs: checks.slice((page - 1) * 100, page * 100) });
    }
    if ((m = /\/commits\/(\w+)\/status/.exec(path))) return reply({ statuses: (commit(m[1]).statuses ?? (commit(m[1]).checks || commit(m[1]).runs ? [] : ["failure"])).map((state) => ({ state })) });
    if ((m = /\/actions\/runs\?head_sha=(\w+)/.exec(path))) return reply({ workflow_runs: commit(m[1]).runs ?? [] });
    if ((m = /^\/repos\/([^/]+\/[^/]+)$/.exec(path))) {
      const visibility = gh.visibility[m[1]];
      return visibility ? reply({ full_name: m[1], private: visibility !== "public", visibility }) : reply({}, 404);
    }
    if (/\/actions\/workflows\//.test(path)) {
      if (gh.missingWorkflow) return reply({}, 404);
      const etag = `"${JSON.stringify(gh.runs).length}-${gh.runs.map((r) => `${r.id}.${r.attempt ?? 1}`).join()}"`;
      if (init.headers["If-None-Match"] === etag) { gh.etagHits += 1; return reply(null, 304); }
      return reply({ workflow_runs: gh.runs.map((r) => ({
        id: r.id, run_attempt: r.attempt ?? 1, head_branch: r.branch ?? "main", event: r.event ?? "schedule",
        head_repository: { full_name: r.head ?? "acme/web" }, updated_at: new Date(r.at).toISOString(),
      })) }, 200, { etag });
    }
    if ((m = /\/actions\/runs\/(\d+)\/jobs/.exec(path))) return reply({ jobs: gh.jobs[m[1]] ?? [{ conclusion: "failure", steps: [{ conclusion: "failure" }] }] });
    if ((m = /\/actions\/jobs\/(\d+)/.exec(path))) return reply(gh.jobs[m[1]]);
    if ((m = /\/git\/ref\/heads\/(.+)$/.exec(path))) return gh.heads[m[1]] ? reply({ ref: `refs/heads/${m[1]}`, object: { sha: gh.heads[m[1]] } }) : reply({}, 404);
    if (path === "/user") return reply({ login: "Octobot" });
    if ((m = /^\/repos\/([^/]+\/[^/]+)\/pulls\/(\d+)$/.exec(path))) {
      if (gh.pullDown) return reply({}, 502);
      if (gh.pullStatus) return reply({}, gh.pullStatus);
      // `viaTeam` marks a request that reaches the account through one of its teams.
      const request = gh.reviews.find((p) => nameOf(p) === m[1] && String(p.n) === m[2]);
      return reply({
        state: gh.prState,
        requested_reviewers: request && !request.viaTeam ? [{ login: "Octobot" }] : [],
        requested_teams: [...(request?.viaTeam ? [{ slug: "reviewers" }] : []), ...(gh.otherTeams ? [{ slug: "others" }] : [])],
      });
    }
    if (/\/issues\/\d+\/comments/.test(path)) {
      if (init.method === "GET") return reply(gh.comments);
      if (gh.commentsDown) return reply({}, 502);
      if (gh.commentStatus) return reply(gh.message ? { message: gh.message } : {}, gh.commentStatus);
      gh.comments.push({ ...JSON.parse(init.body), user: { login: "Octobot" } }); // written by the token's account
      return reply({ id: gh.comments.length }, 201);
    }
    if (/\/reactions$/.test(path)) return reply({ id: 7 }, 201);
    if (/\/reactions\/7$/.test(path)) return gh.reactionStatus ? reply({}, gh.reactionStatus) : reply(null, 204);
    throw new Error(`unexpected call ${path}`);
  };
  return gh;
}

/** An engine with everything around it faked. `h.tick(ms)` moves the clock and runs one pass. */
export function harness(source, config = {}, deps = {}) {
  const h = {
    clock: T0, source, gh: fakeGitHub(), sent: [], started: [], runs: {}, saved: undefined, sendDown: false, startDown: false,
    failures: [], logs: [], unreadable: undefined, hostStartedAt: 0,
    sessions: {}, sessionDown: false, // what the session of each run says about its end, after a restart
  };
  const settings = resolveSettings({ allowedRepos: ["acme"], rulesFile: "/x", ...config }, { GH_TOKEN: "t" });
  let lastSource;
  const logger = { info: (m) => h.logs.push(m), warn: (m) => h.logs.push(m), error: (m) => h.logs.push(m) };
  h.settings = settings; // a test may change the host's limits and then call h.boot(), as a restart does
  h.boot = () => {
    const now = () => h.clock;
    const { signal, ...engineDeps } = deps; // `signal` is for the client: reads end when it is aborted, as in the plugin
    const github = createGitHub({ token: "t", fetchImpl: h.gh.fetch, now, signal });
    lastSource = undefined;
    h.engine = createEngine({
      settleMs: 60_000, ...engineDeps, // one tick is 61 seconds, so a finished run settles within one
      id: "github-events", settings, now, hostStartedAt: h.hostStartedAt,
      adapter: createGitHubAdapter({ github, settings, now, logger, isPrivate: createPrivateCheck(github, { allowInternal: settings.includeInternalRepos, now }) }),
      rulesStore: { async refresh() {
        const changed = lastSource !== h.source;
        lastSource = h.source;
        return { ...parseRules(h.source, settings.allowedRepos), changed, ...(h.unreadable ? { unreadable: h.unreadable } : {}) };
      } },
      store: { load: async () => (h.saved ? JSON.parse(h.saved) : {}), save: async (s) => { h.saved = JSON.stringify(s); } },
      send: async (m) => {
        if (h.sendDown) throw new Error("chat is down");
        h.sent.push(m);
        h.onSend?.(m); // a test may let something happen while a message is on its way
        return { messageId: `m${h.sent.length}` };
      },
      sessionKeyFor: (to, id) => threadSessionKey("main", to, id),
      startRun: async (r) => {
        if (h.startDown) throw new Error("refused");
        h.started.push(r);
        if (h.startRunWithoutId) return {}; // a host that starts the run and does not say which one it is
        const runId = `run${h.started.length}`;
        h.runs[runId] = "running";
        return { runId };
      },
      checkRun: async ({ runId }) => h.runs[runId] ?? "unknown",
      endedWell: async ({ runId }) => {
        if (h.sessionDown) throw new Error("the host is still starting");
        return h.sessions[runId] === "stop";
      },
      health: { failure: (e) => h.failures.push(e.message), ok: () => h.failures.push("ok") },
      logger,
    });
  };
  h.boot();
  // The Gateway restarts: every run in it is gone. OpenClaw goes on answering "running" for a
  // run it no longer has, also for one that had ended. The run's session keeps how it ended.
  // `h.boot()` alone is a reload of the plugin, where the process and its runs go on.
  h.restart = () => {
    h.clock += 1000; // it takes a moment
    h.hostStartedAt = h.clock;
    for (const id of Object.keys(h.runs)) {
      h.sessions[id] ??= h.runs[id] === "ok" ? "stop" : "aborted";
      h.runs[id] = "running";
    }
    h.boot();
  };
  h.tick = async (ms = 61_000) => { h.clock += ms; await h.engine.tick(); };
  h.end = (status = "ok") => { h.runs[`run${h.started.length}`] = status; };
  h.texts = () => h.sent.map((m) => m.text);
  h.paused = () => h.texts().filter((t) => t.startsWith("⏸️"));
  return h;
}
