// Host settings: the limits an operator sets in the Gateway config.

/** @param {unknown} value @param {number} fallback @param {number} min */
function int(value, fallback, min) {
  const n = Number(value);
  return Number.isInteger(n) && n >= min ? n : fallback;
}

/** @param {unknown} value @returns {string | undefined} */
function text(value) {
  // An unresolved SecretRef arrives as an object, an unresolved ${VAR} keeps its braces.
  return typeof value === "string" && value.trim() !== "" && !value.includes("${") ? value.trim() : undefined;
}

/** Runs per rule and day unless the host sets one number for every event. @type {Record<string, number>} */
const DAILY_DEFAULTS = { review_requested: 100, workflow_failed: 25, pr_checks_failed: 25, branch_updated: 25 };

/** @param {any} raw @param {Record<string, string | undefined>} env */
export function resolveSettings(raw = {}, env = {}) {
  const daily = int(raw.maxRunsPerRulePerDay, 0, 1);
  return {
    rulesFile: text(raw.rulesFile),
    allowedRepos: Array.isArray(raw.allowedRepos)
      ? raw.allowedRepos.map((/** @type {unknown} */ r) => (typeof r === "string" ? r.trim().toLowerCase() : "")).filter(Boolean)
      : [],
    includeInternalRepos: raw.includeInternalRepos === true,
    requireCommittedRules: raw.requireCommittedRules !== false,
    githubToken: text(raw.githubToken) ?? text(env.GH_TOKEN) ?? text(env.GITHUB_TOKEN),
    agentId: text(raw.agentId) ?? "main",
    model: typeof raw.model === "string" ? raw.model.trim() : "",
    maxInFlight: int(raw.maxInFlight, 1, 1),
    /** @param {string} event */
    maxRunsPerDay: (event) => daily || DAILY_DEFAULTS[event] || 25,
    maxReviewRounds: int(raw.maxReviewRounds, 12, 1),
    stalledReviewRound: int(raw.stalledReviewRound, 4, 0),
    maxFixAttempts: int(raw.maxFixAttempts, 3, 1),
    maxAttempts: int(raw.maxAttempts, 3, 1),
    reviewPollSeconds: int(raw.reviewPollSeconds, 30, 5),
    pollSeconds: int(raw.pollSeconds, 60, 15),
    jobTimeoutSeconds: int(raw.jobTimeoutSeconds, 3600, 60),
    settleSeconds: int(raw.settleSeconds, 120, 0),
    reactOnPickup: raw.reactOnPickup !== false,
    includeTeamRequests: raw.includeTeamRequests === true,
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
