// Host settings: the limits an operator sets in the Gateway config.

/** @param {unknown} value @returns {string | undefined} */
function text(value) {
  // An unresolved SecretRef arrives as an object, an unresolved ${VAR} keeps its braces.
  return typeof value === "string" && value.trim() !== "" && !value.includes("${") ? value.trim() : undefined;
}

/** Runs per rule and day unless the host sets one number for every event. @type {Record<string, number>} */
const DAILY_DEFAULTS = { review_requested: 100, workflow_failed: 25, pr_checks_failed: 25, branch_updated: 25 };

/** An owner, a repository, or every repository of an owner. */
const ALLOWED_REPO = /^[a-z0-9][a-z0-9-]{0,38}(?:\/(?:\*|(?!\.{1,2}$)[a-z0-9._-]{1,100}))?$/;

/**
 * Reads the host settings. A setting that is given but cannot be used is never replaced by
 * its default without a word: it goes into `problems`, and the plugin does not start with
 * any. OpenClaw checks the config against the manifest first, so this is the second line.
 *
 * @param {any} raw @param {Record<string, string | undefined>} env
 */
export function resolveSettings(raw = {}, env = {}) {
  /** @type {string[]} */ const problems = [];
  /** @param {string} key @param {number} fallback @param {number} min */
  const int = (key, fallback, min) => {
    const value = raw[key];
    if (value === undefined) return fallback;
    if (typeof value === "number" && Number.isInteger(value) && value >= min) return value;
    problems.push(`${key} must be a whole number of at least ${min}`);
    return fallback;
  };
  /** @param {string} key @param {boolean} fallback */
  const flag = (key, fallback) => {
    const value = raw[key];
    if (value === undefined) return fallback;
    if (typeof value === "boolean") return value;
    problems.push(`${key} must be true or false`);
    return fallback;
  };
  /** Text that has to be usable when it is given: a variable or secret that did not resolve is not "left out". @param {string} key */
  const given = (key) => {
    if (raw[key] === undefined) return undefined;
    const value = text(raw[key]);
    if (value === undefined) problems.push(`${key} is set but has no usable value. A variable or secret that did not resolve?`);
    return value;
  };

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

  const daily = int("maxRunsPerRulePerDay", 0, 1);
  const githubToken = given("githubToken");
  return {
    problems,
    rulesFile: given("rulesFile"),
    allowedRepos,
    includeInternalRepos: flag("includeInternalRepos", false),
    requireCommittedRules: flag("requireCommittedRules", true),
    // The environment is only used when the setting is left out, never in place of one that did not resolve.
    githubToken: raw.githubToken === undefined ? text(env.GH_TOKEN) ?? text(env.GITHUB_TOKEN) : githubToken,
    agentId: raw.agentId === undefined ? "main" : given("agentId") ?? "main",
    model: typeof raw.model === "string" ? raw.model.trim() : "",
    maxInFlight: int("maxInFlight", 1, 1),
    /** @param {string} event */
    maxRunsPerDay: (event) => daily || DAILY_DEFAULTS[event] || 25,
    maxReviewRounds: int("maxReviewRounds", 12, 1),
    maxFixAttempts: int("maxFixAttempts", 3, 1),
    maxAttempts: int("maxAttempts", 3, 1),
    reviewPollSeconds: int("reviewPollSeconds", 30, 5),
    pollSeconds: int("pollSeconds", 60, 15),
    jobTimeoutSeconds: int("jobTimeoutSeconds", 3600, 60),
    reactOnPickup: flag("reactOnPickup", true),
    includeTeamRequests: flag("includeTeamRequests", false),
  };
}

/** @typedef {ReturnType<typeof resolveSettings>} Settings */

/** @param {string} value */
function parseModelRef(value) {
  const slash = value.indexOf("/");
  if (slash < 1 || slash === value.length - 1 || /\s/.test(value)) return undefined;
  return { provider: value.slice(0, slash), model: value.slice(slash + 1) };
}

/**
 * Resolve the `model` setting: a provider/model reference, or an alias from the Gateway
 * config (the agent's own model map wins over the defaults). A value that does not
 * resolve is an error, so a typo never moves work to another model unnoticed.
 *
 * @param {string} wanted @param {any} config @param {string} agentId
 * @returns {{ ref?: { provider: string, model: string }, error?: string }}
 */
export function resolveModel(wanted, config, agentId) {
  if (!wanted) return {};
  if (wanted.includes("/")) {
    const ref = parseModelRef(wanted);
    return ref ? { ref } : { error: `"${wanted}" is not a provider/model reference` };
  }
  for (const map of [config?.agents?.entries?.[agentId]?.models, config?.agents?.defaults?.models]) {
    for (const [key, entry] of Object.entries(map ?? {})) {
      const alias = typeof entry?.alias === "string" ? entry.alias.trim() : "";
      if (alias && alias.toLowerCase() === wanted.toLowerCase()) {
        const ref = parseModelRef(key);
        return ref ? { ref } : { error: `alias "${wanted}" points at "${key}", which is not a provider/model reference` };
      }
    }
  }
  return { error: `"${wanted}" is neither a provider/model reference nor a model alias in the Gateway config` };
}
