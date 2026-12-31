// The engine: decides what starts, when it counts as finished, and what is announced.
// All I/O is injected, so every rule here can be tested without GitHub or a Gateway.

import { code, count, errorText, followUpMessage, handoff, label, marked, openingMessage, pauseComment, pauseMessage, plain, plural } from "./messages.js";
import { isRepoAllowed, ruleCoversRepo } from "./rules.js";
import {
  GitHubError, RateLimited, createCheckReader, keepRealFailures, pollBranch, pollFailingPullRequests, pollReviewRequests, pollWorkflow,
  reviewScopes, reviewStillRequested, whoAmI,
} from "./sources.js";

/**
 * @typedef {import("./rules.js").Rule} Rule
 * @typedef {import("./rules.js").ReportTo} ReportTo
 * @typedef {import("./rules.js").Problem} Problem
 * @typedef {import("./sources.js").Candidate} Candidate
 * @typedef {Rule["event"]} EventName
 */

/**
 * The thread a piece of work reports in: the opening message the plugin posted.
 * @typedef {{ raw: string, channel: string, target: string, messageId: string }} Thread
 */

/**
 * One piece of work as it is saved: a review request, a failing pull request, a workflow on
 * a branch, or a branch. `round` counts the runs it has had, `attempt` the tries of the
 * current run. `handled` is the revision the last run was for, `skipped` a failure that was
 * looked at and found to be none. `yielded` says that the run went on under another ID, to
 * wait for its own subagents.
 *
 * @typedef {{
 *   key: string, event: EventName, rule: string, repo: string, label: string, url: string, revision: string,
 *   status: "active" | "retry" | "stuck" | "done", round: number, attempt: number,
 *   doneAt?: number, seenAt?: number, startedAt?: number, endedAt?: number, outcome?: "ok" | "error",
 *   runId?: string, sessionKey?: string, number?: number, covers?: string[], links?: string[],
 *   workflow?: string, branch?: string, reportTo?: ReportTo, thread?: Thread, openedFor?: string, threadDay?: string,
 *   handled?: string, skipped?: string, reactionId?: number, checkLimit?: boolean, answered?: boolean, yielded?: boolean,
 *   startFailures?: number, notBefore?: number, followUpAt?: number,
 * }} Item
 */

/**
 * A limit or failure to announce. `sent` and `commented` say where it has arrived.
 * @typedef {{ repo: string, number: number, body: string, marker: string }} NoticeComment
 * @typedef {{ text: string, log?: string, reportTo?: ReportTo, comment?: NoticeComment }} NewNotice
 * @typedef {NewNotice & { at: number, seenAt: number, tries: number, nextTry: number, sent: boolean, commented: boolean }} Notice
 */

/**
 * What is remembered about one watched workflow, branch or repository.
 * @typedef {{ since: number, handled: string[], head?: string, baseline?: Record<string, string> }} Watch
 */

/**
 * Everything in the state file.
 * @typedef {{
 *   version: 1, lastPollAt: number, watches: Record<string, Watch>, items: Record<string, Item>,
 *   waiting: Record<string, number>, notices: Record<string, Notice>,
 *   days: { date: string, runs: Record<string, number> },
 * }} State
 */

/**
 * @typedef {{ since: number, until: number, reason: string, rule: Rule }} Failing a GitHub call that fails at the moment
 * @typedef {{ reportTo?: ReportTo, rules: Rule[], problems: Problem[], changed: boolean, unreadable?: string }} LoadedRules
 */

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const KEEP_MS = 30 * 24 * HOUR;
/** GitHub trouble shorter than this is not announced. */
const OUTAGE_NOTICE_MS = 10 * MINUTE;
/** A run that still works after this many job timeouts is given up on. */
const STILL_RUNNING_FACTOR = 3;
/** How long a session is asked about a run from before a restart, while the host cannot say yet. A host takes seconds to start. */
const ASK_SESSION_MS = 5 * MINUTE;
const HANDLED_KEPT = 200;
/**
 * GitHub's list of open review requests can lag behind a submitted review. A request that
 * is still listed this long after its run has ended counts as not reviewed, and is retried.
 */
const SETTLE_MS = 2 * MINUTE;
/** @type {Record<EventName, number>} */
const PRIORITY = { branch_updated: 0, review_requested: 1, workflow_failed: 2, pr_checks_failed: 3 };

/** @param {number} ms */
const dayOf = (ms) => new Date(ms).toISOString().slice(0, 10);
/** @param {EventName} event */
const isCi = (event) => event === "workflow_failed" || event === "pr_checks_failed";

const SAVED_REPO = /^[a-z0-9][a-z0-9-]{0,38}\/(?!\.{1,2}$)[a-z0-9._-]{1,100}$/;
const SAVED_EVENTS = new Set(Object.keys(PRIORITY));

/**
 * Stops on a state file whose content could not have been written by this plugin. What is
 * saved is used later to build request paths, chat targets and the agent's task, so a value
 * of the wrong kind there must not be acted on. Throws with the place of the first problem.
 *
 * @param {any} state @returns {asserts state is State}
 */
export function assertState(state) {
  /** @param {boolean} ok @param {string} where */
  const need = (ok, where) => {
    if (!ok) throw new Error(`the saved state cannot be used: ${where} is not what this plugin writes. Repair or remove the state file`);
  };
  /** @param {unknown} v */
  const isMap = (v) => typeof v === "object" && v !== null && !Array.isArray(v);
  /** @param {unknown} v */
  const optionalCount = (v) => v === undefined || (Number.isSafeInteger(v) && /** @type {number} */ (v) >= 0);
  /** @param {any} to */
  const isReportTo = (to) => isMap(to) && ["slack", "discord"].includes(to.channel) && /^[A-Za-z0-9]{1,40}$/.test(String(to.id));
  for (const part of ["watches", "items", "waiting", "notices"]) need(isMap(state[part]), part);
  need(isMap(state.days) && isMap(state.days.runs), "days");
  for (const [key, item] of Object.entries(state.items)) {
    const at = `the item ${JSON.stringify(key).slice(0, 80)}`;
    need(isMap(item) && item.key === key && SAVED_EVENTS.has(item.event), at);
    need(typeof item.repo === "string" && SAVED_REPO.test(item.repo) && key.includes(item.repo), `the repository of ${at}`);
    // The link is as GitHub writes it, with the capital letters of the real name. The saved repository is in lower case.
    need(item.url === undefined || (typeof item.url === "string" && item.url.toLowerCase().startsWith(`https://github.com/${item.repo}/`) && !/[\s<>|]/.test(item.url)), `the link of ${at}`);
    need(optionalCount(item.number) && optionalCount(item.reactionId) && optionalCount(item.round) && optionalCount(item.attempt), `a number of ${at}`);
    need(item.links === undefined || (Array.isArray(item.links) && item.links.every((/** @type {unknown} */ l) => typeof l === "string" && !/[\s<>|]/.test(l))), `the links of ${at}`);
    need(item.reportTo === undefined || isReportTo(item.reportTo), `the channel of ${at}`);
    need(item.thread === undefined || (isMap(item.thread) && ["slack", "discord"].includes(item.thread.channel) && /^[\w.:-]{1,80}$/.test(String(item.thread.messageId)) && /^channel:[A-Za-z0-9]{1,40}$/.test(String(item.thread.target))), `the thread of ${at}`);
  }
  for (const [id, notice] of Object.entries(state.notices)) {
    const at = `the notice ${JSON.stringify(id).slice(0, 80)}`;
    need(isMap(notice) && typeof notice.text === "string", at);
    need(notice.reportTo === undefined || isReportTo(notice.reportTo), `the channel of ${at}`);
    const c = notice.comment;
    need(c === undefined || (isMap(c) && typeof c.repo === "string" && SAVED_REPO.test(c.repo) && Number.isSafeInteger(c.number) && typeof c.body === "string" && typeof c.marker === "string"), `the comment of ${at}`);
  }
}

/** @returns {State} */
export function emptyState() {
  return { version: 1, lastPollAt: 0, watches: {}, items: {}, waiting: {}, notices: {}, days: { date: "", runs: {} } };
}

/**
 * @param {{
 *   settings: import("./settings.js").Settings,
 *   rulesStore: { refresh(): Promise<LoadedRules> },
 *   github: import("./github.js").GitHub,
 *   isPrivate: (repo: string) => Promise<boolean>,
 *   store: { load(): Promise<Partial<State>>, save(state: State): Promise<void> },
 *   send: (message: { channel: string, target: string, text: string, threadId?: string }) => Promise<{ messageId: string }>,
 *   sessionKeyFor: (reportTo: { channel: string, id: string }, messageId: string) => string,
 *   startRun: (run: { sessionKey: string, message: string, idempotencyKey: string }) => Promise<{ runId?: string }>,
 *   checkRun: (run: { runId: string, sessionKey: string }) => Promise<"running" | "yielded" | "ok" | "error" | "unknown">,
 *   endedWell?: (run: { runId: string, sessionKey: string }) => Promise<boolean>,
 *   health: { failure(err: Error): void, ok(): void },
 *   logger: { info(m: string): void, warn(m: string): void, error(m: string): void },
 *   now?: () => number,
 *   settleMs?: number,
 *   stopping?: () => boolean,
 *   hostStartedAt?: number,
 * }} deps `hostStartedAt` is when the process started that carries the runs. A run from
 *   before that is over, and the host has forgotten how it ended. `endedWell` asks the run's
 *   session instead, and throws while it cannot say. `checkRun` answers "yielded" for a run
 *   that goes on under another ID
 */
export function createEngine(deps) {
  const { settings, github, logger, now = Date.now, settleMs = SETTLE_MS, hostStartedAt = 0 } = deps;
  /**
   * True once the plugin is asked to stop. The Gateway allows a few seconds for that, and a
   * pass can take longer. From then on a pass asks GitHub nothing more, decides nothing on
   * what it has, and begins no new work and no new notice. It saves and returns. Whatever
   * it left undone is still there on the first pass after the restart.
   *
   * Work that has already begun is finished: its opening message is posted and its run is
   * started, with the state saved in between, so that nothing is repeated after the restart.
   */
  const stopping = deps.stopping ?? (() => false);
  const readChecks = createCheckReader(github, now);
  /** Loaded on the first pass, before anything reads it. @type {State} */ let state;
  /** @type {Map<string, Candidate>} */
  const queue = new Map();
  const nextPoll = { review: 0, other: 0 };
  /** GitHub calls that fail at the moment, and since when. @type {Map<string, Failing>} */
  const failing = new Map();
  /** Work that could not start is left alone until then. @type {Map<string, number>} */
  const holdUntil = new Map();
  /** Why it could not start, by the same key. Gone as soon as the work starts or is no longer waiting. @type {Map<string, string>} */
  const startProblems = new Map();
  /** The pull requests that failed in the last good poll, by rule and repository. @type {Map<string, Set<string>>} */
  const failingNow = new Map();
  /** The open review requests of this pass, or undefined when they were not asked for. @type {Map<string, Candidate> | undefined} */
  let reviewList;
  /** Review requests that are missing from a partial list, and that could not be asked for one by one. @type {Set<string>} */
  let reviewUnknown = new Set();
  /** The login of the token's account, asked for once when it is first needed. @type {string | undefined} */
  let me;
  /** Repositories in review rules that are not there, or not private. They are announced and left out of the search. @type {Set<string>} */
  const unseen = new Set();
  /** Since when the session of a run from before a restart is asked without an answer, by key. @type {Map<string, number>} */
  const asking = new Map();
  let lastHealth = "";

  const save = () => deps.store.save(state);

  // ---- notices: every limit and failure is announced, each one once ----

  /** @param {string} id @param {NewNotice} notice */
  function announce(id, notice) {
    const known = state.notices[id];
    if (known) {
      known.seenAt = now();
      return;
    }
    logger.warn(`github-events: ${notice.log ?? notice.text.replace(/\n/g, " ")}`);
    state.notices[id] = { ...notice, at: now(), seenAt: now(), tries: 0, nextTry: 0, sent: !notice.reportTo, commented: !notice.comment };
  }

  /**
   * Forget a condition that is over, so it is announced again when it comes back.
   * @param {string} prefix @param {Set<string>} [except]
   */
  function resolve(prefix, except = new Set()) {
    for (const id of Object.keys(state.notices)) {
      if (id.startsWith(prefix) && !except.has(id)) delete state.notices[id];
    }
  }

  /** @param {Notice} notice */
  async function commentOnce(notice) {
    if (!notice.comment) return;
    const { repo, number, body, marker } = notice.comment;
    // A notice can be older than a change to the rules, the host config or the repository.
    // A comment is only written where a run could still start.
    if (!isRepoAllowed(repo, settings.allowedRepos) || !(await deps.isPrivate(repo))) {
      logger.warn(`github-events: not commenting on ${repo}#${number}: it is no longer a private repository that this host allows`);
      return;
    }
    const login = (me ??= await whoAmI(github));
    const recent = await github.get(`/repos/${repo}/issues/${number}/comments?per_page=100&since=${new Date(notice.at - 60 * MINUTE).toISOString()}`);
    // Only the plugin's own earlier comment counts. Anyone who may comment can write one that starts with the marker.
    const mine = (/** @type {any} */ c) => typeof c?.body === "string" && c.body.startsWith(marker) && String(c.user?.login).toLowerCase() === login;
    if (Array.isArray(recent) && recent.some(mine)) return;
    await github.post(`/repos/${repo}/issues/${number}/comments`, { body });
  }

  async function flushNotices() {
    /** @type {string[]} */ const problems = [];
    for (const [id, notice] of Object.entries(state.notices)) {
      if (notice.sent && notice.commented) continue;
      if (now() >= notice.nextTry && !stopping()) {
        const { reportTo } = notice;
        // Tracked apart, so a failure in one place does not repeat the message in the other.
        /** @type {Array<["sent" | "commented", () => Promise<unknown>]>} */
        const places = [
          ["sent", async () => reportTo && deps.send({ channel: reportTo.channel, target: `channel:${reportTo.id}`, text: notice.text })],
          ["commented", () => commentOnce(notice)],
        ];
        let cutShort = false;
        for (const [flag, act] of places) {
          if (notice[flag]) continue;
          // A stop before or during one place is no failed try: nothing is logged, and the
          // notice is not made to wait. It is delivered on the first pass after the restart.
          if (stopping()) {
            cutShort = true;
            break;
          }
          try {
            await act();
            notice[flag] = true;
          } catch (err) {
            if (stopping()) {
              cutShort = true;
              break;
            }
            // A pull request that is gone will not take the comment later either. A 403 can be a
            // lock, which lasts, or a passing limit or sign-on rule, which does not: it is given up
            // after a day. A missing permission is for the operator to fix, so it is tried on.
            const final = flag === "commented" && err instanceof GitHubError &&
              ([404, 410, 422].includes(err.status) || (err.status === 403 && !err.needs && now() - notice.at > 24 * HOUR));
            if (final) notice.commented = true;
            logger.warn(`github-events: ${final ? "gave up on the pull request comment for" : `could not ${flag === "sent" ? "post" : "comment"}`} notice ${id}: ${errorText(err)}`);
          }
          await save();
        }
        if (!cutShort) {
          notice.tries += 1;
          notice.nextTry = now() + Math.min(60, 2 ** notice.tries) * MINUTE;
        }
      }
      if (!notice.sent || !notice.commented) problems.push(`notice not delivered: ${id}`);
    }
    return problems;
  }

  /**
   * A limit or failure on one piece of work. On a pull request it is commented there too.
   * @param {string} id @param {Item} item @param {Rule | undefined} rule @param {string} reason @param {string} [title]
   */
  function pauseItem(id, item, rule, reason, title) {
    const marker = `<!-- openclaw-github-events ${id} -->`;
    announce(id, {
      reportTo: rule?.reportTo ?? item.reportTo,
      text: pauseMessage({
        rule: item.rule, where: label(item.label), url: item.url, reason, title,
        next: item.number ? "To continue, ask me here to take another look." : "To continue, ask me here to look at it.",
      }),
      log: `${item.rule}: ${item.label}: ${reason}`,
      ...(item.number
        ? { comment: { repo: item.repo, number: item.number, marker, body: pauseComment({ event: item.event, reason, marker }) } }
        : {}),
    });
  }

  // ---- polling ----

  /**
   * Run one GitHub poll. A failure leaves everything as it was.
   * @template T
   * @param {string} kind @param {Rule} rule @param {() => Promise<T>} work
   * @returns {Promise<{ ok: true, value: T } | { ok: false }>}
   */
  async function attempt(kind, rule, work) {
    try {
      const value = await work();
      failing.delete(kind);
      return { ok: true, value };
    } catch (err) {
      if (stopping()) return { ok: false }; // a read that was cut off is no trouble with GitHub
      const limited = err instanceof RateLimited;
      failing.set(kind, {
        since: failing.get(kind)?.since ?? now(), rule, until: limited ? err.until : 0,
        reason: limited ? "rate limit" : !(err instanceof GitHubError) || !err.status ? "no answer"
          : err.needs ? `the token has no permission for ${err.needs}`
          : err.status >= 300 && err.status < 400 ? "a repository was renamed or moved, so its rule needs the new name"
          : err.status === 422 ? "GitHub cannot search an owner or repository that a rule names: it does not exist, or the token cannot see it"
          : `HTTP ${err.status}`,
      });
      logger.warn(`github-events: poll failed (${kind}), nothing changed: ${errorText(err)}`);
      return { ok: false };
    }
  }

  /** One message per channel and cause, however many rules an outage touches. */
  function reportOutages() {
    /** @type {Map<string, Failing & { names: Set<string> }>} */ const groups = new Map();
    for (const f of failing.values()) {
      if (now() - f.since < OUTAGE_NOTICE_MS && f.until - now() < OUTAGE_NOTICE_MS) continue;
      const id = `github:${f.rule.reportTo.raw}:${f.reason}`;
      const group = groups.get(id) ?? { ...f, names: new Set() };
      group.names.add(f.rule.name);
      groups.set(id, group);
    }
    for (const [id, g] of groups) {
      const what = g.reason === "rate limit"
        ? `GitHub's rate limit is used up. I'll continue after ${new Date(g.until).toISOString().slice(11, 16)} UTC.`
        : `I can't get what I need from GitHub (${g.reason}). I'll keep trying.`;
      announce(id, { reportTo: g.rule.reportTo, text: pauseMessage({ title: "GitHub problem", reason: what, next: `Affected ${plural(g.names.size, "rule")}: ${[...g.names].sort().join(", ")}` }) });
    }
    resolve("github:", new Set(groups.keys()));
  }

  /** The state of one watched thing. `fresh` is true the first time a rule sees it. @param {string} id */
  function watchFor(id) {
    const fresh = !state.watches[id];
    const watch = (state.watches[id] ??= { since: now(), handled: [] });
    return { watch, fresh };
  }

  /** @param {Candidate} candidate */
  function queueCandidate(candidate) {
    queue.set(candidate.key, candidate);
  }

  /** GitHub still shows this piece of work, so its rounds and limits are kept. Stamped hourly at most. @param {string} key */
  function touch(key) {
    const item = state.items[key];
    if (item && now() - (item.seenAt ?? 0) >= HOUR) item.seenAt = now();
  }

  /** The notice for a repository in a review rule that no request can come from. @param {Rule} rule @param {string} repo */
  const reviewRepoId = (rule, repo) => `missing:review_requested:${rule.name}:${repo}`;

  /**
   * Review requests are found by a search, and a search says nothing about a repository it
   * does not find. Every repository that a review rule names exactly is asked for, so a
   * wrong name or a public repository is announced instead of staying quiet for good.
   * @param {Rule} rule
   */
  async function pollReviewRule(rule) {
    for (const repo of rule.repos) {
      if (stopping()) return;
      if (repo.endsWith("/*")) continue;
      const id = reviewRepoId(rule, repo);
      const polled = await attempt(id.slice("missing:".length), rule, () => deps.isPrivate(repo));
      if (!polled.ok) continue;
      if (polled.value) {
        unseen.delete(repo);
        delete state.notices[id];
      } else {
        unseen.add(repo);
        announce(id, { reportTo: rule.reportTo, text: pauseMessage({
          rule: rule.name, title: "Nothing to watch",
          reason: `${code(repo)} does not exist, is not private, or I can't see it, so no review request from it will reach me. Check the rule.`,
        }) });
      }
    }
  }

  /** @param {Rule} rule */
  async function pollWorkflowRule(rule) {
    for (const repo of rule.repos) for (const workflow of rule.workflows) for (const branch of rule.branches) {
      if (stopping()) return;
      const id = `workflow_failed:${rule.name}:${repo}:${workflow}:${branch}`;
      const polled = await attempt(id, rule, async () => {
        try {
          return await pollWorkflow(github, { repo, workflow, branch });
        } catch (err) {
          if (err instanceof GitHubError && err.status === 404) return null;
          throw err;
        }
      });
      if (!polled.ok) continue;
      const runs = polled.value;
      const missing = `missing:${id}`;
      if (runs === null) {
        announce(missing, { reportTo: rule.reportTo, text: pauseMessage({ rule: rule.name, title: "Nothing to watch", reason: `${code(workflow)} does not exist in ${code(repo)}, or I can't see that repository. Check the rule.` }) });
        continue;
      }
      delete state.notices[missing];
      const { watch } = watchFor(id);
      const open = runs.filter((r) => r.finishedAt > watch.since && !watch.handled.includes(r.revision));
      const latest = open.at(-1);
      if (!latest) {
        queue.delete(id);
        continue;
      }
      queueCandidate({
        key: id, event: "workflow_failed", rule, repo, revision: latest.revision, url: latest.url,
        label: `${repo} ${workflow}`, links: open.slice(-5).map((r) => r.url),
        workflow, branch,
        covers: open.map((r) => r.revision),
      });
    }
  }

  /** @param {Rule} rule */
  async function pollBranchRule(rule) {
    for (const repo of rule.repos) for (const branch of rule.branches) {
      if (stopping()) return;
      const id = `branch_updated:${rule.name}:${repo}:${branch}`;
      const polled = await attempt(id, rule, async () => {
        try {
          return await pollBranch(github, { repo, branch });
        } catch (err) {
          if (err instanceof GitHubError && err.status === 404) return null;
          throw err;
        }
      });
      if (!polled.ok) continue;
      const sha = polled.value;
      const missing = `missing:${id}`;
      if (sha === null) {
        announce(missing, { reportTo: rule.reportTo, text: pauseMessage({ rule: rule.name, title: "Nothing to watch", reason: `The branch ${code(branch)} does not exist in ${code(repo)}, or I can't see that repository. Check the rule.` }) });
        continue;
      }
      delete state.notices[missing];
      const { watch, fresh } = watchFor(id);
      if (fresh) watch.head = sha;
      if (watch.head === sha) {
        queue.delete(id);
        continue;
      }
      const url = `https://github.com/${repo}/compare/${watch.head}...${sha}`;
      queueCandidate({
        key: id, event: "branch_updated", rule, repo, revision: sha, url, label: `${repo} ${branch}`,
        branch,
      });
    }
  }

  /** @param {Rule} rule */
  async function pollFailingPrRule(rule) {
    for (const repo of rule.repos) {
      if (stopping()) return;
      const id = `pr_checks_failed:${rule.name}:${repo}`;
      const polled = await attempt(id, rule, () =>
        pollFailingPullRequests(github, readChecks, rule, repo, { now: now(), waiting: state.waiting }));
      if (!polled.ok) continue;
      const seen = new Set(polled.value.map((c) => c.key));
      failingNow.set(id, seen);
      for (const key of queue.keys()) if (key.startsWith(`${id}#`) && !seen.has(key)) queue.delete(key);
      queueFailing(rule, polled.value, watchFor(failingPrWatchId(rule, repo)));
    }
  }

  /** @param {Rule} rule @param {Candidate[]} failed @param {{ watch: Watch, fresh: boolean }} watched */
  function queueFailing(rule, failed, { watch, fresh }) {
    // Pull requests that already failed when the rule went live are left alone until they change.
    if (fresh) watch.baseline = Object.fromEntries(failed.map((c) => [c.key, c.revision]));
    for (const c of failed) {
      touch(c.key);
      if (watch.baseline?.[c.key] === c.revision) continue;
      const item = state.items[c.key];
      if (item?.status === "active" || item?.status === "retry") continue;
      if (item && item.round >= settings.maxFixAttempts) {
        announceFixLimit(item, rule);
        continue;
      }
      if (item?.handled === c.revision || item?.skipped === failureId(c)) continue;
      queueCandidate(c);
    }
  }

  /** Names what failed on a commit. A rerun on the same commit gives another name. @param {Candidate} c */
  const failureId = (c) => `${c.revision} ${[...(c.links ?? [])].sort().join(",")}`;

  /** @param {Item} item @param {Rule} rule */
  function announceFixLimit(item, rule) {
    pauseItem(`fixes:${item.key}:${settings.maxFixAttempts}`, item, rule,
      `I've had ${count(settings.maxFixAttempts, "attempt")} at this pull request and its checks still fail.`);
  }

  /** @param {Rule[]} rules */
  async function poll(rules) {
    const t = now();
    reviewList = undefined;
    const reviewRules = rules.filter((r) => r.event === "review_requested");
    const firstReviewRule = reviewRules[0]; // problems with the list are reported to its channel
    const scopes = reviewScopes(reviewRules, unseen);
    if (firstReviewRule && scopes.length === 0) {
      // Nothing can be searched, so no request can be open: the list is known, and it is
      // empty. Without a list, a review that is running would keep its slot for good.
      failing.delete("review_requested");
      reviewList = new Map();
      reviewUnknown = new Set();
      for (const key of queue.keys()) if (key.startsWith("review_requested:")) queue.delete(key);
    }
    if (t >= nextPoll.review && firstReviewRule && scopes.length > 0) {
      nextPoll.review = t + settings.reviewPollSeconds * 1000;
      const polled = await attempt("review_requested", firstReviewRule, () => pollReviewRequests(github, reviewRules, settings, scopes));
      if (polled.ok) {
        const { value } = polled;
        reviewList = new Map(value.candidates.map((c) => /** @type {[string, Candidate]} */ ([c.key, c])));
        reviewUnknown = new Set();
        if (value.left > 0) await findOffPage(reviewRules, reviewList);
        for (const key of queue.keys()) if (key.startsWith("review_requested:")) queue.delete(key);
        for (const c of value.candidates) {
          touch(c.key);
          const status = state.items[c.key]?.status;
          if (status !== "active" && status !== "stuck") queueCandidate(c);
        }
        if (value.left > 0) {
          announce("reviews:more", {
            reportTo: firstReviewRule.reportTo,
            text: pauseMessage({
              title: "Too many open review requests",
              reason: `GitHub lists ${count(value.read + value.left, "open review request")} for my account. I can look at ${value.read} at a time, starting with what has gone longest without an update.`,
              next: "The others wait until some of these are reviewed or withdrawn.",
            }),
          });
        } else {
          resolve("reviews:more");
        }
      }
    }
    if (t >= nextPoll.other) {
      nextPoll.other = t + settings.pollSeconds * 1000;
      for (const rule of rules) {
        if (stopping()) return;
        if (rule.event === "review_requested") await pollReviewRule(rule);
        else if (rule.event === "workflow_failed") await pollWorkflowRule(rule);
        else if (rule.event === "branch_updated") await pollBranchRule(rule);
        else if (rule.event === "pr_checks_failed") await pollFailingPrRule(rule);
      }
    }
  }

  /**
   * With more open requests than one page holds, a request that is missing from the page may
   * only have moved off it. Work that would be ended by that is asked for by pull request,
   * which gives an answer however many other requests are open. Only when a team is
   * requested does the search have to say, for that one repository, whether it is one of the
   * account's teams. Whatever cannot be told is marked as unknown and stays as it is.
   *
   * @param {Rule[]} reviewRules @param {Map<string, Candidate>} list this pass's `reviewList`, which is added to
   */
  async function findOffPage(reviewRules, list) {
    const open = Object.values(state.items).filter((i) =>
      i.event === "review_requested" && ["active", "stuck", "retry"].includes(i.status) && !list.has(i.key));
    /** @type {Map<string, Set<string> | undefined>} */ const searched = new Map();
    for (const item of open) {
      if (item.number === undefined) continue; // not a pull request, so there is nothing to ask for
      /** @type {boolean | undefined} true, false, or undefined when GitHub gives no answer */ let requested;
      try {
        const login = (me ??= await whoAmI(github));
        requested = await reviewStillRequested(github, { repo: item.repo, number: item.number }, login, settings);
        if (requested === undefined) {
          if (!searched.has(item.repo)) {
            const one = await pollReviewRequests(github, reviewRules, settings, [`repo:${item.repo}`]);
            searched.set(item.repo, one.left === 0 ? new Set(one.candidates.map((c) => c.key)) : undefined);
          }
          requested = searched.get(item.repo)?.has(item.key);
        }
      } catch (err) {
        if (!stopping()) logger.warn(`github-events: could not ask about the review request on ${item.label}, nothing changed: ${errorText(err)}`);
      }
      const rule = reviewRules.find((r) => ruleCoversRepo(r, item.repo));
      if (requested === undefined) reviewUnknown.add(item.key);
      else if (requested && rule) {
        list.set(item.key, {
          key: item.key, event: "review_requested", rule, repo: item.repo, number: item.number,
          url: item.url, label: item.label, revision: "requested",
        });
      }
    }
  }

  /** True when a fresh list shows that a review request is gone: reviewed, or withdrawn. @param {string} key */
  const requestGone = (key) => reviewList !== undefined && !reviewList.has(key) && !reviewUnknown.has(key);

  /** Whether a rule, as it is now, still watches what an item is about. @param {Rule} rule @param {Item} item */
  function stillCovers(rule, item) {
    if (rule.event !== item.event) return false;
    if (item.event === "review_requested") return ruleCoversRepo(rule, item.repo);
    if (item.event === "pr_checks_failed") return rule.repos.includes(item.repo);
    return watchIds(rule).includes(item.key);
  }

  /** @param {Rule} rule @param {string} repo */
  const failingPrWatchId = (rule, repo) => `pr_checks_failed:${rule.name}:${repo}:${[...rule.authors].sort().join(",")}`;

  /** @param {Rule} rule @returns {string[]} */
  function watchIds(rule) {
    if (rule.event === "pr_checks_failed") return rule.repos.map((repo) => failingPrWatchId(rule, repo));
    const files = rule.event === "workflow_failed" ? rule.workflows : rule.event === "branch_updated" ? [undefined] : [];
    return rule.repos.flatMap((repo) => files.flatMap((file) =>
      rule.branches.map((branch) => [rule.event, rule.name, repo, ...(file ? [file] : []), branch].join(":"))));
  }

  /** After a change: forget what no rule watches any more, so a rule that returns starts afresh. @param {Rule[]} rules */
  function pruneWatches(rules) {
    const ids = new Set(rules.flatMap(watchIds));
    for (const id of Object.keys(state.watches)) if (!ids.has(id)) delete state.watches[id];
    const reviewRepos = rules.filter((rule) => rule.event === "review_requested").flatMap((rule) => rule.repos.map((repo) => reviewRepoId(rule, repo)));
    resolve("missing:", new Set([...[...ids].map((id) => `missing:${id}`), ...reviewRepos]));
    failing.clear();
    failingNow.clear();
    unseen.clear();
    queue.clear();
    nextPoll.review = 0;
    nextPoll.other = 0;
  }

  // ---- finishing ----

  /** @param {Item} item */
  function markHandled(item) {
    item.handled = item.revision;
    if (item.event === "workflow_failed") {
      const watch = state.watches[item.key];
      if (watch) watch.handled = [...new Set([...watch.handled, ...(item.covers ?? [item.revision])])].slice(-HANDLED_KEPT);
    } else if (item.event === "branch_updated") {
      const watch = state.watches[item.key];
      if (watch) watch.head = item.revision;
    }
  }

  /** @param {Item} item @param {{ gaveUp?: boolean }} [how] */
  async function finish(item, { gaveUp = false } = {}) {
    item.status = "done";
    item.doneAt = now();
    item.attempt = 0;
    delete item.runId;
    delete item.answered;
    markHandled(item);
    queue.delete(item.key);
    if (item.event === "review_requested" && !gaveUp && item.round >= settings.maxReviewRounds) item.checkLimit = true;
    logger.info(`github-events: ${gaveUp ? "gave up on" : "done"} ${item.rule} ${item.label}`);
  }

  /** @param {Item} item */
  async function clearMarker(item) {
    if (item.reactionId == null || (item.followUpAt ?? 0) > now()) return;
    try {
      await github.delete(`/repos/${item.repo}/issues/${item.number}/reactions/${item.reactionId}`);
      delete item.reactionId;
    } catch (err) {
      // Moved, gone or not allowed: asking again changes nothing. Anything else is tried
      // again, but once a minute and not on every pass.
      if (err instanceof GitHubError && err.status >= 300 && err.status < 500) {
        delete item.reactionId;
      } else {
        item.followUpAt = now() + MINUTE;
        logger.warn(`github-events: could not remove the marker from ${item.label}, will retry`);
      }
    }
  }

  /**
   * How a run from before a restart of the host ended. A restart ends every run in it, and
   * OpenClaw does not take up one that a plugin started. It answers for such a run as for one
   * that still works, also when the run had ended well: a restart waits for running work and
   * follows within a second of its end, sooner than the next pass. The run's session still
   * knows. Undefined means that it cannot be asked yet.
   *
   * A run that went on under another ID is not asked about: its session shows how the first
   * part ended, not the whole. It counts as cut off.
   * @param {Item} item @param {string} runId @param {string} sessionKey @returns {Promise<"ok" | "error" | undefined>}
   */
  async function beforeRestart(item, runId, sessionKey) {
    let well = false;
    if (deps.endedWell && !item.yielded) {
      try {
        well = await deps.endedWell({ runId, sessionKey });
      } catch {
        // The host is still starting. That has an end, or the run would hold its slot for good.
        const since = asking.get(item.key) ?? now();
        asking.set(item.key, since);
        if (now() - since < ASK_SESSION_MS) return undefined;
      }
    }
    asking.delete(item.key);
    logger.info(`github-events: ${item.rule} ${item.label} ${well ? "had ended well before a restart" : "was cut off by a restart"}`);
    return well ? "ok" : "error";
  }

  /** @param {Map<string, Rule>} ruleByName */
  async function settle(ruleByName) {
    for (const item of Object.values(state.items)) {
      if (item.status !== "active") continue;
      const listed = reviewList?.has(item.key);
      const rule = reviewList?.get(item.key)?.rule ?? ruleByName.get(item.rule);
      // From before a restart of the host. See `beforeRestart`.
      const cutOff = (item.startedAt ?? 0) < hostStartedAt;
      if (item.outcome === undefined && !item.runId && (cutOff || now() - (item.startedAt ?? now()) >= settings.jobTimeoutSeconds * 1000)) {
        // The host started it without naming it, so nobody can ask how it went. It ends by time,
        // or with the restart.
        item.outcome = "error";
        item.endedAt = now();
      }
      if (item.outcome === undefined && item.runId && item.sessionKey) {
        let status = await deps.checkRun({ runId: item.runId, sessionKey: item.sessionKey }).catch(() => /** @type {const} */ ("unknown"));
        const age = now() - (item.startedAt ?? now());
        const timeout = settings.jobTimeoutSeconds * 1000;
        if (status === "yielded") {
          item.yielded = true; // saved, because a restart forgets under which ID it went on
          status = "running";
        }
        if (status === "running" && age >= timeout * STILL_RUNNING_FACTOR) status = "error";
        if (status === "unknown" && age >= timeout) status = "error";
        if (status !== "ok" && cutOff) {
          const ended = await beforeRestart(item, item.runId, item.sessionKey);
          if (ended === undefined) continue;
          status = ended;
        }
        if (status === "ok" || status === "error") {
          item.outcome = status;
          item.endedAt = now();
        }
      }
      // The review is in, or the request was withdrawn. That is remembered: the request can
      // be back before the run has ended, and it is then a new round, not a review that failed.
      if (item.event === "review_requested" && requestGone(item.key)) item.answered = true;
      if (item.event === "review_requested" && item.answered) {
        // A run that still works keeps its slot until it ends: closing and reopening a pull
        // request must not stack up runs.
        if (item.outcome === undefined && item.runId) continue;
        await finish(item);
        continue;
      }
      if (item.outcome === undefined) continue;
      const endedAt = item.endedAt ?? 0; // set together with the outcome
      if (!rule || !stillCovers(rule, item)) {
        // Its rule is gone or watches something else now, so there is nothing to retry or announce.
        await finish(item, { gaveUp: true });
        continue;
      }
      if (item.event === "review_requested") {
        // No answer about this request, or no list at all because the search keeps failing.
        if (reviewList ? reviewUnknown.has(item.key) : failing.has("review_requested")) {
          // The run is over and GitHub does not say whether its review went through. Waiting
          // without an end would hold a slot without an end, so after a while a person is told.
          if (now() - endedAt < settings.jobTimeoutSeconds * 1000) continue;
          pauseItem(`unknown:${item.key}:round-${item.round}`, item, rule,
            "My run has ended, but GitHub does not tell me whether my review went through. I've stopped waiting for an answer.");
          item.status = "stuck";
          await clearMarker(item);
          continue;
        }
        // GitHub's list can lag a submitted review. Only a fresh list after the wait counts.
        if (!listed || now() - endedAt < settleMs) continue;
      } else if (item.outcome === "ok") {
        await finish(item);
        continue;
      }
      if (item.attempt >= settings.maxAttempts) {
        const id = `failed:${item.key}:${item.event === "review_requested" ? `round-${item.round}` : item.revision}`;
        pauseItem(id, item, rule, item.event === "review_requested"
          ? `My review did not get done in ${count(item.attempt, "attempt")}.`
          : `My run failed ${count(item.attempt, "time")}.`, "Failed");
        if (item.event === "review_requested") item.status = "stuck";
        else await finish(item, { gaveUp: true });
        await clearMarker(item);
        continue;
      }
      item.status = "retry";
    }
    // A stuck review is over once the request is gone from GitHub's list, or its rule is gone.
    for (const item of Object.values(state.items)) {
      if (item.status !== "stuck") continue;
      if (reviewList ? requestGone(item.key) : !ruleByName.has(item.rule)) await finish(item, { gaveUp: true });
    }
    for (const item of Object.values(state.items)) {
      if (item.reactionId != null && item.status !== "active" && item.status !== "retry") await clearMarker(item);
      if (!item.checkLimit || (item.followUpAt ?? 0) > now()) continue;
      try {
        const pr = await github.get(`/repos/${item.repo}/pulls/${item.number}`);
        delete item.checkLimit;
        if (pr?.state === "open") announceReviewLimit(item, ruleByName.get(item.rule));
      } catch (err) {
        // Only an answer that will not change ends the lookup: moved or gone. A refusal can
        // pass, and giving up on it would lose the message that the limit is reached.
        const final = err instanceof GitHubError && ((err.status >= 300 && err.status < 400) || err.status === 404 || err.status === 410);
        if (final) delete item.checkLimit;
        else item.followUpAt = now() + MINUTE;
      }
    }
  }

  /** @param {Item} item @param {Rule | undefined} rule */
  function announceReviewLimit(item, rule) {
    pauseItem(`rounds:${item.key}:${settings.maxReviewRounds}`, item, rule,
      `I've reached the limit of ${count(settings.maxReviewRounds, "review round")}, so new commits and review requests won't be reviewed.`);
  }

  // ---- starting ----

  /** @param {string} rule the rule's name */
  function runsToday(rule) {
    const today = dayOf(now());
    if (state.days.date !== today) {
      state.days = { date: today, runs: {} };
      resolve("daily:");
    }
    // Only a count that was saved. A rule may be named like something every object has,
    // "constructor" for one, and that must not be taken for its count.
    return Object.hasOwn(state.days.runs, rule) ? Number(state.days.runs[rule]) || 0 : 0;
  }

  /**
   * The thread for this piece of work: the one it already has, or a new opening message.
   * @param {Candidate} candidate @param {Item | undefined} item @param {string} step
   * @returns {Promise<{ thread: Thread, isNew: boolean }>}
   */
  async function openThread(candidate, item, step) {
    const { rule } = candidate;
    const known = item?.thread?.raw === rule.reportTo.raw ? item.thread : undefined;
    const keeps = candidate.event === "workflow_failed" ? item?.threadDay === dayOf(now()) : candidate.event !== "branch_updated";
    if (known && (item?.openedFor === step || keeps)) return { thread: known, isNew: false };
    const target = `channel:${rule.reportTo.id}`;
    const { messageId } = await deps.send({ channel: rule.reportTo.channel, target, text: openingMessage(candidate) });
    return { thread: { raw: rule.reportTo.raw, channel: rule.reportTo.channel, target, messageId }, isNew: true };
  }

  /** @param {Thread} thread @param {Candidate} candidate @param {number} round */
  async function followUp(thread, candidate, round) {
    const target = thread.channel === "discord" ? `channel:${thread.messageId}` : thread.target;
    try {
      await deps.send({
        channel: thread.channel, target, text: followUpMessage(candidate, round),
        ...(thread.channel === "discord" ? {} : { threadId: thread.messageId }),
      });
    } catch (err) {
      logger.warn(`github-events: could not post the follow-up for ${candidate.label}: ${errorText(err)}`);
    }
  }

  /** @param {Candidate} found @returns {Promise<boolean>} true when a run started */
  async function start(found) {
    let candidate = found;
    const { rule } = candidate;
    const item = state.items[candidate.key];
    const retry = item?.status === "retry";
    const round = retry ? item.round : (item?.round ?? 0) + 1;
    const attemptNo = retry ? item.attempt + 1 : 1;

    if (item && candidate.event === "review_requested" && !retry && round > settings.maxReviewRounds) {
      announceReviewLimit(item, rule);
      queue.delete(candidate.key);
      return false;
    }
    const cap = settings.maxRunsPerDay;
    if (runsToday(rule.name) >= cap) {
      announce(`daily:${rule.name}`, {
        reportTo: rule.reportTo,
        text: pauseMessage({
          rule: rule.name, reason: `This rule has started ${count(cap, "run")} today, which is its daily limit.`,
          next: "It continues after 00:00 UTC. Work that is waiting stays in line.",
        }),
      });
      return false;
    }
    if (!(await deps.isPrivate(candidate.repo))) {
      announce(`public:${rule.name}:${candidate.repo}`, {
        reportTo: rule.reportTo,
        text: pauseMessage({ rule: rule.name, reason: `${code(candidate.repo)} is not a private repository that I'm allowed to use, so I skip its events.` }),
      });
      queue.delete(candidate.key);
      return false;
    }
    delete state.notices[`public:${rule.name}:${candidate.repo}`];
    const real = retry ? candidate : await keepRealFailures(github, candidate);
    if (!real) {
      logger.info(`github-events: ignoring ${candidate.label} ${candidate.revision}: no step failed`);
      /** @type {Item} */
      const ignored = { ...(item ?? { round: 0, attempt: 0, status: "done", doneAt: now() }), key: candidate.key, event: candidate.event, rule: rule.name, repo: candidate.repo, label: candidate.label, url: candidate.url, number: candidate.number, revision: candidate.revision, covers: candidate.covers };
      if (candidate.event === "pr_checks_failed") {
        // Not the whole commit: a rerun on it that really fails is new work.
        ignored.skipped = failureId(candidate);
        state.items[candidate.key] = ignored;
      } else {
        markHandled(ignored);
      }
      queue.delete(candidate.key);
      return false;
    }
    candidate = real;

    const step = candidate.event === "review_requested" ? `round-${round}` : candidate.revision;
    const { thread, isNew } = await openThread(candidate, item, step);
    const tellThread = !isNew && item?.openedFor !== step;
    const sessionKey = deps.sessionKeyFor({ channel: thread.channel, id: rule.reportTo.id }, thread.messageId);
    // Saved before the run starts: a crash here must not post a second opening message.
    /** @type {Item} */
    const next = {
      ...item,
      key: candidate.key, event: candidate.event, rule: rule.name, reportTo: rule.reportTo, repo: candidate.repo,
      label: candidate.label, url: candidate.url, revision: candidate.revision, covers: candidate.covers, links: candidate.links,
      ...(candidate.workflow ? { workflow: candidate.workflow } : {}), ...(candidate.branch ? { branch: candidate.branch } : {}),
      ...(candidate.number ? { number: candidate.number } : {}),
      thread, openedFor: step, threadDay: isNew ? dayOf(now()) : item?.threadDay,
      status: item?.status ?? "done", doneAt: item?.doneAt ?? now(), round: item?.round ?? 0, attempt: item?.attempt ?? 0,
    };
    state.items[candidate.key] = next;
    await save();
    if (tellThread) await followUp(thread, candidate, round);

    const message = handoff(candidate, { round, attempt: attemptNo, thread, isNew, settings });
    let started;
    try {
      started = await deps.startRun({
        sessionKey, message,
        idempotencyKey: `github-events:${candidate.key}:${candidate.revision}:r${round}:a${attemptNo}:${thread.messageId}`,
      });
    } catch (err) {
      next.startFailures = (next.startFailures ?? 0) + 1;
      next.notBefore = now() + Math.min(30, 2 ** (next.startFailures - 1)) * MINUTE;
      logger.warn(`github-events: could not start ${candidate.label}: ${errorText(err)}`);
      if (next.startFailures >= 3) {
        announce(`start:${candidate.key}:${candidate.revision}`, {
          reportTo: rule.reportTo,
          text: pauseMessage({ rule: rule.name, where: label(candidate.label), url: candidate.url, title: "Could not start", reason: "The agent run is refused by its host. I'll keep trying, but someone may need to check the setup." }),
        });
      }
      await save();
      return false;
    }
    delete next.startFailures;
    delete next.notBefore;
    delete next.outcome;
    delete next.endedAt;
    delete next.yielded;
    resolve(`start:${candidate.key}:`);
    Object.assign(next, { status: "active", round, attempt: attemptNo, startedAt: now(), runId: started.runId, sessionKey });
    state.days.runs[rule.name] = runsToday(rule.name) + 1;
    queue.delete(candidate.key);
    await save();
    logger.info(`github-events: started ${rule.name} ${candidate.label} (round ${round}, attempt ${attemptNo})`);
    if (settings.reactOnPickup && candidate.number && next.reactionId == null) {
      try {
        const reaction = await github.post(`/repos/${candidate.repo}/issues/${candidate.number}/reactions`, { content: "eyes" });
        if (Number.isInteger(reaction?.id)) next.reactionId = reaction.id;
      } catch (err) {
        logger.warn(`github-events: could not mark ${candidate.label} as picked up: ${errorText(err)}`);
      }
    }
    return true;
  }

  /** @param {Map<string, Rule>} ruleByName */
  async function startWaiting(ruleByName) {
    const active = () => Object.values(state.items).filter((i) => i.status === "active");
    // Work to retry goes through the same door. A rule that is gone, or that no longer watches
    // this repository, branch or workflow, retires its work: a retry must not reach further
    // than the rules do now.
    for (const item of Object.values(state.items)) {
      if (item.status !== "retry") continue;
      const rule = ruleByName.get(item.rule);
      if (!rule || !stillCovers(rule, item)) {
        await finish(item, { gaveUp: true });
        continue;
      }
      const waiting = queue.get(item.key);
      if (item.event === "review_requested" && requestGone(item.key)) {
        await finish(item); // reviewed after all, or withdrawn
        continue;
      }
      if (item.event === "review_requested" && !waiting && !reviewList?.has(item.key)) continue;
      const failsNow = failingNow.get(`pr_checks_failed:${item.rule}:${item.repo}`);
      if (item.event === "pr_checks_failed" && failsNow && !failsNow.has(item.key)) {
        // Closed, green or checking a new commit: nothing is left to retry. The commit is not
        // marked as handled, so if it shows up as failed again, that is a new run.
        await finish(item);
        delete item.handled;
        continue;
      }
      queue.set(item.key, {
        ...(waiting ?? {}), key: item.key, event: item.event, rule, repo: item.repo, revision: item.revision, url: item.url,
        label: item.label, number: item.number, covers: item.covers, links: item.links ?? [item.url],
        title: waiting?.title, author: waiting?.author, workflow: item.workflow, branch: item.branch,
      });
    }
    // A hold on work that no longer waits is over, and so is its problem.
    for (const key of holdUntil.keys()) {
      if (!queue.has(key)) {
        holdUntil.delete(key);
        startProblems.delete(key);
      }
    }
    // The same goes for a start that the host refused. The queue is only trusted while GitHub answers.
    if (failing.size === 0) {
      const waitingKeys = [...queue.keys()];
      for (const id of Object.keys(state.notices)) {
        if (id.startsWith("start:") && !waitingKeys.some((key) => id.startsWith(`start:${key}:`))) delete state.notices[id];
      }
    }
    const order = [...queue.values()].sort((a, b) => rank(a) - rank(b));
    for (const candidate of order) {
      if (stopping()) return;
      const running = active();
      if (running.length >= settings.maxInFlight) return;
      if (running.some((i) => i.key === candidate.key)) continue;
      if (isCi(candidate.event) && running.some((i) => isCi(i.event))) continue;
      if (Math.max(state.items[candidate.key]?.notBefore ?? 0, holdUntil.get(candidate.key) ?? 0) > now()) continue;
      try {
        await start(candidate);
      } catch (err) {
        // A read that the stop cut off: the work is still in line after the restart.
        if (stopping()) return;
        // GitHub or the chat channel failed before anything started. Try again next time.
        holdUntil.set(candidate.key, now() + MINUTE);
        startProblems.set(candidate.key, `${candidate.rule.name}: ${errorText(err)}`);
        logger.warn(`github-events: ${candidate.label} has to wait: ${errorText(err)}`);
        continue;
      }
      holdUntil.delete(candidate.key);
      startProblems.delete(candidate.key);
    }
  }

  /** Lower goes first: quick branch work, reviews already in progress, people before bots. @param {Candidate} c */
  function rank(c) {
    const again = c.event === "review_requested" && state.items[c.key] ? 0 : 0.2;
    return PRIORITY[c.event] + (c.event === "review_requested" ? again + (c.fromBot ? 0.2 : 0) : 0);
  }

  /** @param {LoadedRules} loaded */
  function reportRules(loaded) {
    if (loaded.unreadable) {
      announce("rules:file", {
        reportTo: loaded.reportTo,
        text: pauseMessage({
          title: "Rules file problem", reason: `I can't use the GitHub events rules file: ${loaded.unreadable}.`,
          next: loaded.rules.length ? "The last version that worked stays active." : "No rules are active.",
        }),
      });
    } else {
      resolve("rules:file");
    }
    /** @type {Set<string>} */ const current = new Set();
    for (const p of loaded.problems) {
      const id = `${p.id}:${p.text}`;
      current.add(id);
      announce(id, { reportTo: p.reportTo, text: pauseMessage({ rule: p.rule, title: "Rule refused", reason: `${marked(p.text)}.`, next: "The other rules keep running." }) });
    }
    resolve("rule:", current);
  }

  function prune() {
    for (const [key, item] of Object.entries(state.items)) {
      // Counted from the last run or the last time GitHub showed it, whichever is later. A pull
      // request that stays open at its limit keeps that limit.
      if (item.status === "done" && now() - Math.max(item.doneAt ?? 0, item.seenAt ?? 0) > KEEP_MS) delete state.items[key];
    }
    for (const [id, n] of Object.entries(state.notices)) {
      const lasting = /^(rule|rules|github|missing|daily|public|reviews):/.test(id);
      if (!lasting && n.sent && n.commented && now() - n.seenAt > KEEP_MS) delete state.notices[id];
    }
  }

  return {
    /** One pass. Never throws for GitHub, chat or agent trouble. */
    async tick() {
      if (state === undefined) {
        const loaded = { ...emptyState(), ...(await deps.store.load()) };
        assertState(loaded);
        state = loaded;
      }
      const loaded = await deps.rulesStore.refresh();
      reportRules(loaded);
      if (loaded.changed) pruneWatches(loaded.rules);
      const ruleByName = new Map(loaded.rules.map((r) => /** @type {[string, Rule]} */ ([r.name, r])));
      await poll(loaded.rules);
      if (stopping()) {
        // What this pass learned so far is kept. Nothing is decided on half a picture.
        await save();
        return;
      }
      reportOutages();
      // For monitoring: the last pass without a failing GitHub call, to the minute.
      if (failing.size === 0 && now() - state.lastPollAt >= MINUTE) state.lastPollAt = now();
      await settle(ruleByName);
      await startWaiting(ruleByName);
      const undelivered = await flushNotices();
      prune();
      await save();
      if (stopping()) return; // health is for a whole pass
      const problems = [
        ...(loaded.unreadable ? [`rules file: ${loaded.unreadable}`] : []),
        ...Object.keys(state.notices).filter((id) => /^(github|start):/.test(id)),
        ...Object.values(state.items).filter((i) => i.status === "stuck").map((i) => `stuck: ${i.label}`),
        ...new Set(startProblems.values()), ...undelivered,
      ].join("; ");
      if (problems && problems !== lastHealth) deps.health.failure(new Error(`github-events: ${problems.slice(0, 500)}`));
      else if (!problems) deps.health.ok();
      lastHealth = problems;
    },
    /** For tests. */
    get state() { return state; },
  };
}
