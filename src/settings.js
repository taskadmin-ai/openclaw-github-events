// Host settings: how far rules may go on GitHub. What every event plugin has is the shared core's part.

import { commonSettings, settingsReader } from "openclaw-events-core";

/** An owner, a repository, or every repository of an owner. */
const ALLOWED_REPO = /^[a-z0-9][a-z0-9-]{0,38}(?:\/(?:\*|(?!\.{1,2}$)[a-z0-9._-]{1,100}))?$/;

/** @param {any} raw @param {Record<string, string | undefined>} env */
export function resolveSettings(raw = {}, env = {}) {
  const read = settingsReader(raw, env);
  const { problems } = read;
  // The environment is only used when the setting is left out, never in place of one that did not resolve.
  const githubToken = read.givenOrEnv("githubToken", "GH_TOKEN", "GITHUB_TOKEN");
  const common = commonSettings(read, raw);
  /** @type {string[]} */ let allowedRepos = [];
  if (raw.allowedRepos !== undefined) {
    const entries = Array.isArray(raw.allowedRepos) ? raw.allowedRepos : [raw.allowedRepos];
    allowedRepos = entries.map((/** @type {unknown} */ r) => (typeof r === "string" ? r.trim().toLowerCase() : ""));
    const bad = allowedRepos.filter((r) => !ALLOWED_REPO.test(r)).length;
    if (!Array.isArray(raw.allowedRepos) || bad > 0) {
      problems.push(`allowedRepos must be a list of owners ("acme") and repositories ("acme/web" or "acme/*"), and ${bad || "it"} ${bad > 1 ? "entries are" : "is"} not`);
      allowedRepos = allowedRepos.filter((r) => ALLOWED_REPO.test(r));
    }
  }

  const limits = { maxReviewRounds: read.int("maxReviewRounds", 12, 1), maxFixAttempts: read.int("maxFixAttempts", 3, 1) };
  return {
    ...common, ...limits, allowedRepos, githubToken,
    /** Workflows and branches have no limit of their own. @param {string} event */
    maxRounds: (event) => (event === "review_requested" ? limits.maxReviewRounds : event === "pr_checks_failed" ? limits.maxFixAttempts : Infinity),
    includeInternalRepos: read.flag("includeInternalRepos", false),
    reviewPollSeconds: read.int("reviewPollSeconds", 30, 5),
    reactOnPickup: read.flag("reactOnPickup", true),
    includeTeamRequests: read.flag("includeTeamRequests", false),
  };
}

/** The settings, and what the plugin cannot do without. @param {any} raw @param {Record<string, string | undefined>} env */
export function requireSettings(raw, env) {
  const settings = resolveSettings(raw, env);
  if (settings.problems.length === 0) {
    if (!settings.githubToken) settings.problems.push("no GitHub token. Provide GH_TOKEN in the Gateway environment");
    if (settings.allowedRepos.length === 0) settings.problems.push("allowedRepos is empty, so no rule can be used");
  }
  return settings;
}

/** @typedef {ReturnType<typeof resolveSettings>} Settings */
