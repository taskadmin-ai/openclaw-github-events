import { RateLimited, SourceError } from "openclaw-events-core";

// A small GitHub client: conditional requests, rate limit handling, and nothing else.

const API = "https://api.github.com";

export { RateLimited };

/**
 * Thrown for any other unusable answer. `status` is 0 when no answer arrived. `needs` is the
 * permission GitHub names when it refuses a call, for example "actions: read".
 */
export class GitHubError extends SourceError {
  /** @param {string} message @param {number} status @param {string} [needs] */
  constructor(message, status, needs) {
    super(needs ? `${message}, the token has no permission for ${needs}` : message, {
      status,
      reason: needs ? `the token has no permission for ${needs}`
        : status >= 300 && status < 400 ? "a repository was renamed or moved, so its rule needs the new name"
        : status === 422 ? "GitHub cannot search an owner or repository that a rule names: it does not exist, or the token cannot see it" : undefined,
    });
    this.name = "GitHubError";
    this.needs = needs;
  }
}

/**
 * The permission a refused call would have needed. GitHub sends the header that names it on
 * every answer to a fine-grained token, also on a 200, so the header alone says nothing: it
 * lists what the call accepts, not what is missing. Only the message tells a missing
 * permission from a lock, a passing limit or a sign-on rule, which answer 403 as well.
 *
 * @param {Response} res @param {string} message the `message` of GitHub's answer
 */
function missingPermission(res, message) {
  if (res.status !== 403 || !message.startsWith("Resource not accessible")) return undefined;
  const m = /^([a-z_]{2,40})=(read|write)/.exec(res.headers.get("x-accepted-github-permissions") ?? "");
  if (!m) return undefined;
  const [, name = "", access = ""] = m;
  return `${name.replaceAll("_", " ")}: ${access}`;
}

/** @param {string} path */
const resourceFor = (path) => (path.startsWith("/search/") ? "search" : "core");

/**
 * @param {{ token: string, fetchImpl?: typeof fetch, now?: () => number, signal?: AbortSignal }} options
 *   `signal` is aborted when the plugin is stopped. A read that is under way then ends at
 *   once, so that stopping does not wait for an answer. A write is left to finish: a comment
 *   that was sent must not be sent again after the restart.
 */
export function createGitHub({ token, fetchImpl = fetch, now = Date.now, signal: stopped }) {
  /** @type {Map<string, { etag: string, body: any }>} */
  const cache = new Map();
  /** @type {Map<string, number>} */
  const blockedUntil = new Map();

  /** @param {string} resource @param {Response} res */
  function noteLimits(resource, res) {
    const retryAfter = Number(res.headers.get("retry-after"));
    const remaining = res.headers.get("x-ratelimit-remaining");
    const reset = Number(res.headers.get("x-ratelimit-reset")) * 1000;
    const limited = res.status === 429 || (res.status === 403 && (retryAfter > 0 || remaining === "0"));
    if (retryAfter > 0 && limited) {
      // A secondary limit applies to the whole account, not to one resource.
      for (const r of ["core", "search"]) blockedUntil.set(r, now() + retryAfter * 1000);
    } else if (remaining === "0" && reset > now()) {
      blockedUntil.set(resource, reset);
    } else if (limited) {
      blockedUntil.set(resource, now() + 60_000);
    }
    return limited;
  }

  /** @param {string} method @param {string} path @param {{ body?: any, conditional?: boolean }} [options] */
  async function request(method, path, { body, conditional = false } = {}) {
    const resource = resourceFor(path);
    const until = blockedUntil.get(resource) ?? 0;
    if (until > now()) throw new RateLimited("GitHub", until);
    const known = conditional ? cache.get(path) : undefined;
    let res;
    try {
      res = await fetchImpl(`${API}${path}`, {
        method,
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: "application/vnd.github+json",
          "X-GitHub-Api-Version": "2022-11-28",
          "User-Agent": "openclaw-github-events",
          ...(body ? { "Content-Type": "application/json" } : {}),
          ...(known ? { "If-None-Match": known.etag } : {}),
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
        redirect: "manual", // a renamed or moved repository must not pass as the one in the rule
        signal: method === "GET" && stopped ? AbortSignal.any([AbortSignal.timeout(30_000), stopped]) : AbortSignal.timeout(30_000),
      });
    } catch (err) {
      throw new GitHubError(`GitHub did not answer (${err instanceof Error ? err.name : "error"})`, 0);
    }
    if (noteLimits(resource, res)) throw new RateLimited("GitHub", blockedUntil.get(resource) ?? now() + 60_000);
    if (res.status === 304 && known) return known.body;
    // Never followed. The engine says that the rule needs the new name.
    if (res.status >= 300 && res.status < 400) throw new GitHubError(`GitHub answered with a redirect (HTTP ${res.status})`, res.status);
    if (!res.ok) {
      /** @type {any} */ const answer = await res.json().catch(() => undefined);
      const message = typeof answer?.message === "string" ? answer.message : "";
      throw new GitHubError(`GitHub returned HTTP ${res.status}`, res.status, missingPermission(res, message));
    }
    if (res.status === 204) return undefined;
    const json = await res.json();
    const etag = res.headers.get("etag");
    if (conditional && etag) {
      cache.delete(path);
      cache.set(path, { etag, body: json });
      if (cache.size > 2000) cache.delete(cache.keys().next().value ?? "");
    }
    return json;
  }

  return {
    /** @param {string} path */
    get: (path) => request("GET", path),
    /** A GET that costs nothing against the core limit while the answer is unchanged. @param {string} path */
    poll: (path) => request("GET", path, { conditional: true }),
    /** @param {string} path @param {unknown} body */
    post: (path, body) => request("POST", path, { body }),
    /** @param {string} path */
    delete: (path) => request("DELETE", path),
  };
}

/** @typedef {ReturnType<typeof createGitHub>} GitHub */

/**
 * `isPrivate("acme/api")`: true only when GitHub itself says the repository is private, or
 * internal when the host allows that. A repository the token cannot see is not private.
 * Any other failure throws, so nothing starts on an unclear answer.
 *
 * @param {GitHub} github @param {{ allowInternal: boolean, now?: () => number, ttlMs?: number }} options
 */
export function createPrivateCheck(github, { allowInternal, now = Date.now, ttlMs = 60_000 }) {
  /** @type {Map<string, { ok: boolean, at: number }>} */
  const seen = new Map();
  /** @param {string} repo @returns {Promise<boolean>} */
  return async function isPrivate(repo) {
    const hit = seen.get(repo);
    if (hit && now() - hit.at < ttlMs) return hit.ok;
    let ok = false;
    try {
      const body = await github.poll(`/repos/${repo}`);
      const visibility = body?.visibility ?? (body?.private === true ? "private" : "public");
      ok = body?.private === true && String(body.full_name).toLowerCase() === repo &&
        (visibility === "private" || (allowInternal && visibility === "internal"));
    } catch (err) {
      if (!(err instanceof GitHubError) || err.status !== 404) throw err;
    }
    seen.set(repo, { ok, at: now() });
    return ok;
  };
}
